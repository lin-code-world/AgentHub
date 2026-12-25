/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-25
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · WorkBuddy 重登误杀止血自测（2026-12 P0，离线可跑，不打真上游）
// 覆盖：① 额度刷新判废改为「连续 3 次」缓冲——前两次只 60s 短冷却且透传上游原文（12153 等），第三次才 relogin；
//       余额查询成功一次即复位计数并复活。
//       ② refreshTokenLocked 拿过期快照调用时复用库内最新凭据，绝不重复消耗一次性 refresh token。
//       ③ wbPresence 心跳周期受 rules presenceMinIntervalSec 下限钳制（服务端下发 30s → 抬到 300s）。
//
// 用法：ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe tools/wb-relogin-selftest.cjs
"use strict";
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const tmp = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-wb-relogin-"));
process.env.APPDATA = tmp; // config.cjs 纯 Node 模式退回 %APPDATA%；CI 另用 AGENTHUB_DATA_DIR 沙箱
if (!process.env.AGENTHUB_DATA_DIR) process.env.AGENTHUB_DATA_DIR = tmp;

let pass = 0,
  fail = 0;
function ok(cond, label) {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  ✗ ${label}`);
  }
}

(async () => {
  const store = require("../electron/backend/proxy/store.cjs");
  const pool = require("../electron/backend/proxy/pool.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  const credits = require("../electron/backend/proxy/credits.cjs");
  store.open();

  const wb = adapters.ADAPTERS.workbuddy;
  const saved = { queryCredits: wb.queryCredits, refreshToken: wb.refreshToken, presenceReport: wb.presenceReport, presenceHeartbeat: wb.presenceHeartbeat };
  const AUTH_ERR = "上游 HTTP 401 code=12153 · invalid_grant: refresh token revoked";
  const id = store.addAccount({ channel: "workbuddy", uid: "wb-test-1", name: "测试一号", token: "t0", refreshToken: "r0", source: "oauth" });
  const state = () => store.getAccount(id) || {};
  const metaOf = (r) => {
    try {
      return JSON.parse(r.meta || "{}");
    } catch {
      return {};
    }
  };

  // ===== 1. 额度路径：一次失败不判死，连续 3 次才判，原文透传 =====
  wb.queryCredits = async () => ({ authError: true, message: AUTH_ERR });
  wb.refreshToken = async () => ({ ok: false, message: AUTH_ERR });
  await credits.refreshAccount(id).catch(() => {});
  let a = state();
  ok(a.status === "cooling" && /12153/.test(a.cool_reason || ""), "第 1 次失败：60s 短冷却而非判死，coolReason 带上游原文");
  ok(a.cool_until > Date.now() - 1000 && a.cool_until <= Date.now() + 61000, "短冷却 ≈60s");
  await credits.refreshAccount(id).catch(() => {});
  ok(state().status === "cooling", "第 2 次失败：仍在短冷却，不判死");
  await credits.refreshAccount(id).catch(() => {});
  a = state();
  ok(a.status === "relogin" && /12153/.test(a.cool_reason || "") && /连续 3 次/.test(a.cool_reason || ""), "第 3 次失败：判 relogin，文案含上游原文与次数");
  const le = metaOf(a).lastError;
  ok(le && /12153/.test(String(le.message || "")), "lastError 透传上游原文（不再是固定文案）");
  // 复活 + 计数复位：余额成功一次 → online，且再断 2 次不该被历史计数直接打死
  wb.queryCredits = async () => ({ credits: 123, expiresAt: 0 });
  await credits.refreshAccount(id);
  a = state();
  ok(a.status === "online" && a.credits === 123 && !(a.cool_reason || ""), "余额成功：自动复活回 online");
  wb.queryCredits = async () => ({ authError: true, message: AUTH_ERR });
  await credits.refreshAccount(id).catch(() => {});
  await credits.refreshAccount(id).catch(() => {});
  ok(state().status === "cooling", "成功复位后重新计数：2 次失败仍是短冷却（不被历史计数残留直接打死）");
  pool.resetSessionDead(id);

  // ===== 2. refreshTokenLocked：过期快照复用库内新值，不重复消耗一次性票 =====
  store.updateAccount(id, { token: "t1", refreshToken: "r1" });
  let refreshCalls = 0;
  wb.refreshToken = async () => {
    refreshCalls++;
    return { ok: true, token: "t2", refreshToken: "r2" };
  };
  const stale = await adapters.refreshTokenLocked("workbuddy", state(), { token: "t0", refreshToken: "r0" });
  ok(stale.ok === true && stale.reused === true && stale.token === "t1" && stale.refreshToken === "r1" && refreshCalls === 0, "快照旧于库值：复用库内凭据，一次都不打上游");
  const fresh = await adapters.refreshTokenLocked("workbuddy", state(), { token: "t1", refreshToken: "r1" });
  ok(fresh.ok === true && fresh.token === "t2" && refreshCalls === 1, "快照与库值一致：照常走真实刷新");
  const cur = store.accountSecrets(store.getAccount(id));
  ok(cur.refreshToken === "r1", "reused 返回不污染库值（刷新成功才写库）");

  // ===== 3. wbPresence：服务端下发 30s → 钳到 presenceMinIntervalSec=300s 下限 =====
  const wbPresence = require("../electron/backend/proxy/wbPresence.cjs");
  ok(Number((wb.cfg() || {}).presenceMinIntervalSec) >= 300, "rules workbuddy.presenceMinIntervalSec ≥ 300");
  store.updateAccount(id, { status: "online", coolUntil: 0, coolReason: "" });
  wb.presenceReport = async () => ({ ok: true, status: 200 });
  wb.presenceHeartbeat = async () => ({ ok: true, status: 200, nextHeartbeatSeconds: 30 });
  await wbPresence.tick(); // 首轮只建状态（首延 5s），不算 due
  await new Promise((r) => setTimeout(r, 5300));
  await wbPresence.tick();
  await new Promise((r) => setTimeout(r, 200));
  const st = wbPresence._states.get(id);
  ok(st && st.nextAt - Date.now() > 280000, `心跳被抬到下限（剩 ${st ? Math.round((st.nextAt - Date.now()) / 1000) : "?"}s，期望 ≥ 280s）`);

  // ===== 4. wbAuthErr：上游原话摘要口径 =====
  const { wbAuthErr } = adapters;
  ok(wbAuthErr({ status: 401, data: { code: 12153, message: "invalid_grant: refresh token revoked" } }).includes("code=12153"), "应用层 JSON 401 → 摘要含业务码与文案");
  const htmlErr = wbAuthErr({ status: 401, data: null, text: "<html>\n<head><title>401 Authorization Required</title></head>\n<body><center><h1>401</h1></center></body>\n</html>" });
  ok(/上游 HTTP 401 · .*401 Authorization Required/.test(htmlErr), "入口网关层 HTML 401 → 摘要带回正文判层");
  ok(wbAuthErr({ status: 0, data: null, message: "fetch failed" }) === "上游 HTTP 0 · fetch failed", "网络失败 → 状态 0 + 失败原因");

  // 还原适配器方法，避免影响同进程后续用例
  for (const k of Object.keys(saved)) {
    if (saved[k]) wb[k] = saved[k];
    else delete wb[k];
  }

  console.log(`\nWorkBuddy 重登止血自测：通过 ${pass} / 失败 ${fail}`);
  if (fail) process.exit(1);
})().catch((e) => {
  console.log("FATAL", e && e.stack);
  process.exit(1);
});
