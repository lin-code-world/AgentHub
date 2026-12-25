/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-20
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · WorkBuddy 国内版会话在线保活（对齐官方客户端 5.13.2 SessionPresenceService）
// 登录后先上报一次设备（sessions/report），随后按服务端下发的 next_heartbeat_seconds 周期
// 心跳。周期下限不跟官方的 10s/30s——2.4.1 起上游对插件凭据家族做批量吊销（社区 12153 风暴），
// 「无账号级设备令牌 + 30s 级心跳」正是最像机器的形态，而 presence 对对话链路没有实际收益：
// 缺省与下限统一抬到 300s（rules 的 presenceMinIntervalSec 可调），保留「在线」语义又不形成秒级特征。
// 失败退避 30s→300s；404/501 停 30min。
// 只对在线账号发（disabled/relogin 不发，避免失效凭证反复试探）；关闭的渠道不发。
"use strict";
const store = require("./store.cjs");
const adapters = require("./adapters.cjs");
const wakeGuard = require("../wakeGuard.cjs");

const CHANNEL = "workbuddy";
const TICK_MS = 10000;
const FIRST_DELAY_MS = 5000;
const MAX_INTERVAL_S = 3600;
const FALLBACK_MIN_INTERVAL_S = 300; // rules 读不到 workbuddy.presenceMinIntervalSec 时的兜底下限
const BACKOFF_BASE_MS = 30000;
const BACKOFF_MAX_MS = 300000;
const NOT_FOUND_DELAY_MS = 1800000;

let timer = null;
let ticking = false;
/** 账号 id → { nextAt, reported, failures } */
const states = new Map();
const inflight = new Set();

/** 心跳周期下限（秒）：取 rules workbuddy.presenceMinIntervalSec，读不到回落 300s（理由见文件头注） */
function minIntervalSec() {
  try {
    const c = adapters.get(CHANNEL).cfg();
    const v = Number(c && c.presenceMinIntervalSec);
    if (Number.isFinite(v) && v > 0) return v;
  } catch {
    /* 规则不可读不拦保活：走兜底下限 */
  }
  return FALLBACK_MIN_INTERVAL_S;
}

function clampIntervalMs(sec) {
  const s = Number(sec);
  const floor = minIntervalSec();
  if (!Number.isFinite(s) || s <= 0) return floor * 1000;
  return Math.min(MAX_INTERVAL_S, Math.max(floor, s)) * 1000;
}

function stateOf(id) {
  let st = states.get(id);
  if (!st) {
    st = { nextAt: Date.now() + FIRST_DELAY_MS, reported: false, failures: 0 };
    states.set(id, st);
  }
  return st;
}

/** 单账号一次保活：必要时先设备上报，再心跳；401 先单飞刷新凭证后重试一次 */
async function keepOne(acc, ad, st) {
  const raw = store.getAccount(acc.id);
  if (!raw) return;
  let secrets = store.accountSecrets(raw);
  if (!secrets.token) {
    st.nextAt = Date.now() + BACKOFF_MAX_MS;
    return;
  }
  const refreshOnce = async () => {
    const rr = await adapters.refreshTokenLocked(CHANNEL, acc, secrets).catch(() => ({ ok: false }));
    if (!rr.ok) return false;
    store.updateAccount(acc.id, { token: rr.token, refreshToken: rr.refreshToken });
    secrets = { ...secrets, token: rr.token, refreshToken: rr.refreshToken };
    return true;
  };
  if (!st.reported) {
    let r = await ad.presenceReport(acc, secrets).catch(() => ({ ok: false, status: 0 }));
    if (r.status === 401 && (await refreshOnce())) r = await ad.presenceReport(acc, secrets).catch(() => ({ ok: false, status: 0 }));
    // 成功 / 跳过（无设备令牌）/ 4xx 业务拒绝都算「本账号已处理过」，不再每轮重试；
    // 仅网络错误与 5xx 留待下一轮重试
    if (r.ok || r.skipped || (r.status >= 400 && r.status < 500 && r.status !== 401)) st.reported = true;
  }
  let r = await ad.presenceHeartbeat(acc, secrets).catch(() => ({ ok: false, status: 0 }));
  if (r.status === 401 && (await refreshOnce())) r = await ad.presenceHeartbeat(acc, secrets).catch(() => ({ ok: false, status: 0 }));
  const now = Date.now();
  if (r.ok) {
    st.failures = 0;
    st.nextAt = now + clampIntervalMs(r.nextHeartbeatSeconds);
    return;
  }
  if (r.status === 404 || r.status === 501) {
    st.nextAt = now + NOT_FOUND_DELAY_MS;
    return;
  }
  st.failures = Math.min(st.failures + 1, 5);
  st.nextAt = now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (st.failures - 1));
}

async function tick() {
  if (ticking) return;
  wakeGuard.noteTick("wb-presence", TICK_MS);
  if (!wakeGuard.periodicAllowed()) return;
  if (!adapters.channelOn(CHANNEL)) return;
  const ad = adapters.get(CHANNEL);
  if (!ad || typeof ad.presenceHeartbeat !== "function") return;
  let views = [];
  try {
    views = store
      .listAccounts(CHANNEL)
      .filter((a) => a && a.hasToken && a.status !== "disabled" && a.status !== "relogin");
  } catch {
    return;
  }
  const live = new Set(views.map((a) => a.id));
  for (const id of [...states.keys()]) if (!live.has(id)) states.delete(id);
  const now = Date.now();
  const due = views.filter((a) => stateOf(a.id).nextAt <= now && !inflight.has(a.id));
  if (!due.length) return;
  ticking = true;
  try {
    for (const acc of due) {
      if (inflight.has(acc.id)) continue;
      inflight.add(acc.id);
      keepOne(acc, ad, stateOf(acc.id))
        .catch(() => {})
        .finally(() => inflight.delete(acc.id));
    }
  } finally {
    ticking = false;
  }
}

function start() {
  stop();
  timer = setInterval(() => {
    tick().catch(() => {});
  }, TICK_MS);
  timer.unref?.();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, tick, _states: states };
