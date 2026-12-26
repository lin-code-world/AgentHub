// 小浣熊账号级模型调用拒绝（403 code 200114「当前请求无权访问模型服务」）自测：
//   ① 渠道级分类：200114（code 通道 / body 通道 / 文案通道）都判 account_blocked，可换号；别的 403/5xx 不误判；
//   ② 网关端到端：被拒号在池里排前面 → 请求内换号成功；被拒号只打一次上游（不再走「瞬时错误原地重发 1 秒」），
//      并立刻落冷却、理由是真话文案；
//   ③ 全池被拒 → 回给调用方的错误点明 200114 / 无权访问模型服务，不是通用 502。
// 用法：ELECTRON_RUN_AS_NODE=1 electron tools/proxy-raccoon-blocked-selftest.cjs
"use strict";
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");

const tmp = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-raccoon-blocked-"));
process.env.APPDATA = tmp;
process.env.AGENTHUB_DATA_DIR = tmp;

let pass = 0;
let fail = 0;
const failures = [];
function T(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log(`  ok  ${name}`); })
    .catch((e) => { fail++; failures.push(`${name}: ${(e && e.message) || e}`); console.log(`FAIL  ${name}: ${(e && e.message) || e}`); });
}

/** 小浣熊 200114 的真实响应体（对齐 2026-12-26 线上报文） */
const BLOCKED_BODY = JSON.stringify({ error: { code: 200114, message: "当前请求无权访问模型服务", type: "invalid_request_error" } });

const SSE_OK =
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"raccoon-chat-ml-5-5","choices":[{"index":0,"delta":{"role":"assistant","content":"pong"},"finish_reason":null}]}\n\n' +
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"raccoon-chat-ml-5-5","choices":[{"index":0,"delta":{"content":" ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n' +
  "data: [DONE]\n\n";

async function main() {
  const assert = (cond, msg) => { if (!cond) throw new Error("断言失败: " + msg); };
  const store = require("../electron/backend/proxy/store.cjs");
  const rules = require("../electron/backend/proxy/rules.cjs");
  const server = require("../electron/backend/proxy/server.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");

  store.open();
  rules.init();
  {
    const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "scripts", "fixtures", "test-catalog.json"), "utf8"));
    const cat = {};
    for (const [ch, seg] of Object.entries(fixture)) cat[ch] = { syncedAt: Date.now(), models: seg.models };
    fs.writeFileSync(path.join(rules.rulesDir(), "catalog.json"), JSON.stringify(cat, null, 2), "utf8");
    rules.reload("catalog.json");
  }

  // ===== 假上游：按 authorization 里的 token 分辨账号 =====
  const hits = { blocked: 0, good: 0 };
  const fake = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    const who = auth.includes("blocked-token") ? "blocked" : auth.includes("good-token") ? "good" : "";
    if (!who) { res.writeHead(401); res.end('{"error":"unknown token"}'); return; }
    hits[who]++;
    // 请求体读完再回，避免客户端写失败
    req.resume();
    req.on("end", () => {
      if (who === "blocked") {
        res.writeHead(403, { "content-type": "application/json; charset=utf-8" });
        res.end(BLOCKED_BODY);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(SSE_OK);
    });
  });
  await new Promise((r) => fake.listen(19543, "127.0.0.1", r));

  const headersPath = path.join(rules.rulesDir(), "headers.json");
  const headersCfg = JSON.parse(JSON.stringify(rules.DEFAULTS["headers.json"]));
  headersCfg.raccoon.chatUrl = "http://127.0.0.1:19543/llm/chat";
  fs.writeFileSync(headersPath, JSON.stringify(headersCfg, null, 2));
  rules.reload("headers.json");

  const raccoon = adapters.get("raccoon");

  // ===== ① 渠道级分类 =====
  await T("T1 200114（code 通道 / body 通道 / 文案通道）都判 account_blocked，可换号", () => {
    for (const e of [
      { code: 200114 },
      { status: 403, body: BLOCKED_BODY },
      { status: 403, message: `上游 HTTP 403：${BLOCKED_BODY.slice(0, 120)}` },
      { status: 403, message: "当前请求无权访问模型服务" },
    ]) {
      const cls = raccoon.classifyError(e);
      assert(cls && cls.kind === "account_blocked", `应判 account_blocked：${JSON.stringify(e).slice(0, 80)}`);
      assert(cls.switchable === true && cls.status === 403, "account_blocked 必须可换号且状态码 403");
    }
  });
  await T("T2 其它错误不误判（5xx / 普通 403 / 401 / 429）", () => {
    for (const e of [
      { status: 500, message: "上游 HTTP 500：boom" },
      { status: 403, message: "上游 HTTP 403：forbidden" },
      { status: 401, message: "上游 HTTP 401：unauthorized" },
      { status: 429, message: "上游 HTTP 429：too many" },
      null,
    ]) {
      assert(raccoon.classifyError(e) === null, `不该判 account_blocked：${JSON.stringify(e)}`);
    }
  });

  // ===== ② 网关端到端 =====
  const blockedId = store.addAccount({
    channel: "raccoon", uid: "rk-blocked", name: "被拒号",
    token: "blocked-token", source: "paste", expiresAt: Date.now() + 3600000,
  });
  const goodId = store.addAccount({
    channel: "raccoon", uid: "rk-good", name: "好号",
    token: "good-token", source: "paste", expiresAt: Date.now() + 7200000,
  });

  const cfg = {
    port: 19544, bind: "127.0.0.1", rateLimitPerMin: 120, concurrency: 8,
    routeStrategy: "smart", fixedChannel: "raccoon", modelOverrides: {}, debugStatus: false,
    humanizeJitter: false, disabledModels: [], channelFailover: false,
  };
  const sr = await server.start(() => cfg);
  assert(sr.ok, "网关启动: " + (sr.message || ""));
  const base = "http://127.0.0.1:19544";
  const k = store.createKey({ name: "raccoon拦截自测", route: "auto", dailyQuota: 0, rateLimit: 0 });
  const call = () =>
    fetch(base + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + k.secret },
      body: JSON.stringify({ model: "raccoon-chat-ml-5-5", stream: false, messages: [{ role: "user", content: "hi" }] }),
    });

  await T("T3 池内换号：被拒号打头 → 请求内换到好号成功；被拒号只打一次上游且立刻冷却", async () => {
    hits.blocked = 0;
    hits.good = 0;
    const t0 = Date.now();
    const r = await call();
    const elapsed = Date.now() - t0;
    assert(r.status === 200, "请求应成功: " + r.status);
    const j = await r.json();
    assert(j.choices && j.choices[0].message.content.includes("pong"), "内容应来自好号: " + JSON.stringify(j).slice(0, 120));
    assert(hits.blocked === 1 && hits.good === 1, "被拒号只打一次、好号打一次（不再原地重发 1 秒）: " + JSON.stringify(hits));
    assert(elapsed < 900, "不应等「瞬时错误原地重发 1 秒」: " + elapsed + "ms");
    const row = store.recentRequests(1)[0];
    assert(row.accountId === goodId, "记账应归因好号: " + row.accountId);
    const acc = store.listAccounts("raccoon").find((a) => a.id === blockedId);
    assert(acc.status === "cooling", "被拒号必须立刻冷却（不再每请求白撞）: " + acc.status);
    assert(/200114/.test(acc.coolReason) && /无权访问模型服务/.test(acc.coolReason), "冷却理由必须是真话: " + acc.coolReason);
    const left = acc.coolUntil - Date.now();
    assert(left > 90 * 60000 && left <= 2 * 3600000, "冷却时长应约 2h（不是默认 60s）: " + Math.round(left / 60000) + "min");
  });

  await T("T4 全池被拒：回给调用方的错误点明 200114，且不是通用 502", async () => {
    store.updateAccount(goodId, { status: "disabled" });
    store.updateAccount(blockedId, { status: "online", coolUntil: 0, coolReason: "" });
    hits.blocked = 0;
    const r = await call();
    const txt = await r.text();
    assert(r.status === 403, "全池被拒时状态码应透传 403: " + r.status + " " + txt.slice(0, 200));
    assert(/200114/.test(txt) && /无权访问模型服务/.test(txt), "错误必须点明 200114 与上游原因: " + txt.slice(0, 200));
    assert(hits.blocked === 1, "被拒号仍只打一次: " + hits.blocked);
    const acc = store.listAccounts("raccoon").find((a) => a.id === blockedId);
    assert(acc.status === "cooling" && /200114/.test(acc.coolReason), "全池被拒时也要落冷却: " + acc.status);
  });

  await server.stopAsync();
  await new Promise((r) => fake.close(r));
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log(failures.join("\n"));
  try {
    require("../electron/backend/proxy/store.cjs").close();
  } catch {
    /* 句柄已关或从未打开 */
  }
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("自测异常：", (e && e.stack) || e);
  process.exit(1);
});
