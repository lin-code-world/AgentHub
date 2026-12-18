/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-22
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · AutoClaw 每日签到（协议事实：官方客户端 2.7.0 实测）
//
// 2026-12-18 起上游下线旧 /autoclaw-proxy/proxy/autoclaw-task-complete 与 task-list（一律 404），
// 签到改走 /asset-operation/api/v1/checkin/card（GET，查今日状态）与 .../checkin/claim（POST，领取）。
// 领取是幂等的：当日已领过再 POST 仍返回 result:"success"，但 items 全部 replayed:true——
// 「本次真领到」的判据 = result 为 success/partial_success 且 items 非空且并非全部 replayed。
// 两个请求都带 X-Request-ID（uuid）；claim 的 body 是 { client_request_id: uuid }。
"use strict";
const crypto = require("node:crypto");

/** 「登录」端点（客户端启动同款 user-info）：活动福利的发放钩子挂在它上面 */
const USER_INFO_PATH = "/userapi/v1/user-info";
const CHECKIN_CARD_PATH = "/asset-operation/api/v1/checkin/card";
const CHECKIN_CLAIM_PATH = "/asset-operation/api/v1/checkin/claim";
// 上游业务码（与客户端约定一致）：登录态失效 / 不满足资格 / 处理中 / 身份服务不可用 / 已领取
const CODE_UNAUTH = new Set([410000, 400000]);
const CODE_NOT_ELIGIBLE = 650301;
const CODE_PROCESSING = 650302;
const CODE_IDENTITY_UNAVAILABLE = 650303;
const CODE_ALREADY_CLAIMED = 650304;

/** 每个请求独立带一个 X-Request-ID（uuid），与客户端一致 */
function withRequestId(headers) {
  return { ...headers, "x-request-id": crypto.randomUUID() };
}

/**
 * 签到主流程（纯协议函数）：
 *   env = { cfg, token, headers, httpJson, deviceId? }
 * 返回对齐 AgentHub 签到契约：{ ok, already?, message, credit?, reward? }；失效带 authError。
 */
async function checkin(env) {
  const { cfg, headers, httpJson } = env;
  const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
  const claimUrl = `${base}${cfg.checkinClaimPath || CHECKIN_CLAIM_PATH}`;
  const r = await httpJson(claimUrl, {
    method: "POST",
    headers: withRequestId(headers),
    body: JSON.stringify({ client_request_id: crypto.randomUUID() }),
  }).catch((e) => {
    throw new Error(`签到请求失败：${String((e && e.message) || e).slice(0, 120)}`);
  });
  if (r.status === 401) return { ok: false, authError: true, message: "登录态已过期，无法签到" };
  const data = r.data;
  if (!r.ok || !data || typeof data !== "object") {
    return { ok: false, message: `签到接口 HTTP ${r.status}` };
  }
  // 业务码只在**字段真的存在**时判：`Number(undefined)` 是 NaN，而 `NaN !== 0` 恒为真——
  // 上游成功响应不带 code 时会被整条判成「签到失败」（守住 `if let Some(code)` 这点）。
  const hasCode = data.code !== undefined && data.code !== null;
  const code = Number(data.code);
  if (hasCode && CODE_UNAUTH.has(code)) return { ok: false, authError: true, message: "登录态已过期，无法签到" };
  if (hasCode && code === CODE_ALREADY_CLAIMED) return { ok: true, already: true, message: "今天已签到" };
  if (hasCode && code !== 0) {
    if (code === CODE_NOT_ELIGIBLE) return { ok: false, message: "今日不满足签到条件" };
    if (code === CODE_PROCESSING) return { ok: false, message: "签到处理中，请稍后再试" };
    if (code === CODE_IDENTITY_UNAVAILABLE) return { ok: false, message: "身份服务暂不可用，请稍后再试" };
    return { ok: false, message: String(data.msg || data.message || "签到失败") };
  }
  const d = data.data && typeof data.data === "object" ? data.data : {};
  const result = String(d.result || "");
  if (result !== "success" && result !== "partial_success") {
    return { ok: false, message: "签到未领取" };
  }
  const items = Array.isArray(d.items) ? d.items : [];
  const reward = Number(d.claimed_amount) || 0;
  const allReplayed = items.length > 0 && items.every((it) => it && it.replayed === true);
  if (allReplayed) {
    return { ok: true, already: true, message: "今天已签到", credit: reward, reward };
  }
  const message =
    result === "partial_success"
      ? reward > 0
        ? `签到部分成功，获得 ${reward} 积分`
        : "签到部分成功"
      : reward > 0
        ? `签到成功，获得 ${reward} 积分`
        : "签到成功";
  return { ok: true, message, credit: reward, reward };
}

/**
 * 「登录活跃」触发：POST user-info（客户端启动时打的同一个动作）。
 *
 * 活动福利（Weekly Perks / 登录奖励这类「活跃即发」的活动）**没有领取接口**，服务端把
 * 「登录」的判据挂在这个动作上（2026-10-15 逐条实测：签到本身、refresh 强制刷新、
 * home-fetch 都不触发发放，只有 user-info 打下去才入账）。签到后顺手触发一次，用户当天
 * 开过客户端时这一步是幂等的、不会重复入账。
 *
 * 返回是否成功打出这次请求；**失败静默**——活动福利是签到之外的附加收益，绝不因它把一次
 * 真签到判成失败（与 balance.cjs「订阅失败不影响积分结果」同一取向）。
 */
async function triggerLoginActive(env) {
  const { cfg, headers, httpJson, deviceId } = env;
  const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
  const r = await httpJson(`${base}${cfg.userInfoPath || USER_INFO_PATH}`, {
    method: "POST",
    headers,
    // body 与客户端 withWebInfo 一致：source_id + device_id（device_id 可能为空串）
    body: JSON.stringify({ source_id: "autoclaw", device_id: deviceId || "" }),
  });
  return !!(r && r.ok);
}

/**
 * 签到状态探测（只读）：GET checkin/card 的 claim_status / card_visible。
 * 列表拿不到 / 活动未开放 → unavailable（不是假装可领）；claimed → already。
 */
async function checkinStatus(env) {
  const { cfg, headers, httpJson } = env;
  try {
    const base = String(cfg.userapiBase || "").replace(/\/+$/, "");
    const r = await httpJson(`${base}${cfg.checkinCardPath || CHECKIN_CARD_PATH}`, {
      method: "GET",
      headers: withRequestId(headers),
    });
    if (r.status === 401) return { authError: true, message: "登录态已过期" };
    const data = r.data;
    if (!r.ok || !data || typeof data !== "object") {
      return { ok: false, unavailable: true, message: `签到状态 HTTP ${r.status}` };
    }
    const hasCode = data.code !== undefined && data.code !== null;
    const code = Number(data.code);
    if (hasCode && CODE_UNAUTH.has(code)) return { authError: true, message: "登录态已过期" };
    if (hasCode && code !== 0) {
      return { ok: false, unavailable: true, message: String(data.msg || data.message || `签到状态码 ${code}`) };
    }
    const d = data.data && typeof data.data === "object" ? data.data : {};
    if (d.card_visible !== true) return { ok: false, unavailable: true, message: "签到活动未开放" };
    if (d.claim_status === "claimed") return { ok: true, already: true, message: "今天已签到" };
    if (d.claim_status === "processing") return { ok: false, unavailable: true, message: "签到处理中，请稍后再试" };
    return { ok: true, claimable: true, message: "今日可签到" };
  } catch (e) {
    return { ok: false, unavailable: true, message: `签到状态请求失败：${String((e && e.message) || e).slice(0, 120)}` };
  }
}

module.exports = { USER_INFO_PATH, CHECKIN_CARD_PATH, CHECKIN_CLAIM_PATH, checkin, checkinStatus, triggerLoginActive };
