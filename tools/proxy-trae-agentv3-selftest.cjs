/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-24
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// Trae agent-v3 新通道自测（2026-12 上游按端点拒绝旧 llm_utils_chat 之后的新协议）：
//   · 纯函数：seal/unseal 往返、请求头 pin/at、messages→prompt 扁平化、事件翻译
//   · 端到端：假上游收到的是密封体（解出 config_name/model_name=基础模型名、conversation_id 在），
//     返回 agent-v3 的 SSE 事件流，验证 emit 出的 delta/usage/finish 与老通道同形
// 用法：node tools/proxy-trae-agentv3-selftest.cjs
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trae-agentv3-"));
process.env.AGENTHUB_DATA_DIR = tmp;

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log("  ok   " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (extra ? "   <- " + extra : ""));
  }
}

const v3 = require("../electron/backend/proxy/trae/agentv3.cjs");
const rules = require("../electron/backend/proxy/rules.cjs");
const store = require("../electron/backend/proxy/store.cjs");
const adapters = require("../electron/backend/proxy/adapters.cjs");

async function main() {
  rules.init();

  console.log("T1 密封往返（AES-256-GCM，pin=盐、at=AAD）");
  {
    const plain = JSON.stringify({ hello: "世界", n: 1 });
    const sealed = v3.sealBody(plain, { salt: Buffer.from("0102030405060708", "hex"), nonce: Buffer.from("aaaaaaaaaaaaaaaaaaaaaaaa", "hex"), at: 1798090908 });
    ok("pin 为 16 位十六进制", /^[0-9a-f]{16}$/.test(sealed.pin));
    ok("at 为秒级字符串", sealed.at === "1798090908");
    ok("body 为 base64", /^[A-Za-z0-9+/]+=*$/.test(sealed.body));
    const back = v3.unsealBody(sealed.body, sealed.pin, sealed.at);
    ok("解出的明文与原文一致", back === plain, back);
    let tamper = "";
    try {
      v3.unsealBody(sealed.body, "ffffffffffffffff", sealed.at);
    } catch {
      tamper = "threw";
    }
    ok("换 pin 解不开（GCM 认证失败）", tamper === "threw");
  }

  console.log("T2 只有一个可复用的固定盐 / 运行期盐随机");
  {
    const a = v3.sealBody("x", { at: 100 });
    const b = v3.sealBody("x", { at: 100 });
    ok("两次加密 pin / body 都不同（随机盐+nonce）", a.pin !== b.pin && a.body !== b.body);
  }

  console.log("T3 扁平化 messages → prompt + system");
  {
    const f = v3.flattenMessages([
      { role: "system", content: "你是助手" },
      { role: "user", content: "你好" },
      { role: "assistant", content: "在的" },
      { role: "user", content: [{ type: "text", text: "再问一句" }] },
    ]);
    ok("system 进 system 字段", f.system === "你是助手");
    ok("prompt 含 User/Assistant 块", f.prompt.includes("User: 你好") && f.prompt.includes("Assistant: 在的") && f.prompt.includes("User: 再问一句"), f.prompt);
    const withTool = v3.flattenMessages([
      { role: "user", content: "查文件" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", function: { name: "read", arguments: { p: 1 } } }] },
      { role: "tool", tool_call_id: "c1", content: "内容" },
    ]);
    ok("assistant tool_calls 与 tool 结果并入文本", withTool.prompt.includes("[Assistant called tool read") && withTool.prompt.includes("Tool result"), withTool.prompt);
  }

  console.log("T4 请求体契约（基础模型名，不是 __dev/__max 变体）");
  {
    const body = v3.buildAgentTaskBody({ model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "hi" }], uid: "u1", deviceId: "2996642760943755", conversationId: "conv-1", token: "tok-1" });
    ok("config_name / model_name = 基础模型名", body.config_name === "deepseek-v4.1-flash-1214" && body.model_name === "deepseek-v4.1-flash-1214");
    ok("conversation_id 透传", body.conversation_id === "conv-1");
    ok("agent_type/function/config_source 等关键字段", body.agent_type === "solo_agent" && body.function === "solo_agent" && body.config_source === 1 && body.agent_version === "v3" && body.mode_type === 2);
    ok("render_context.variables 是 JSON 字符串", typeof body.render_context.variables === "string" && JSON.parse(body.render_context.variables).powered_by === "deepseek-v4.1-flash-1214");
    ok("user_input 带文本 message", Array.isArray(body.user_input.messages) && body.user_input.messages[0].text_content === "User: hi");
  }

  console.log("T5 请求头（密封三头 + 指纹头）");
  {
    const sealed = { pin: "0123456789abcdef", at: "1798090908" };
    const h = v3.buildAgentTaskHeaders({ secrets: { token: "jwt" }, account: { uid: "u9" }, deviceId: "2996642760943755", machineId: "abc", sealed });
    ok("x-request-pin / x-requested-at / ms", h["x-request-pin"] === sealed.pin && h["x-requested-at"] === sealed.at && /^\d+$/.test(h["x-requested-at-ms"]));
    ok("authorization = Cloud-IDE-JWT", h.authorization === "Cloud-IDE-JWT jwt" && h["x-ide-token"] === "jwt" && h["x-cloudide-token"] === "jwt");
    ok("x-uid 透传", h["x-uid"] === "u9");
    ok("版本头 3.4.38 / 20261124", h["x-ide-version"] === "3.4.38" && h["x-ide-version-code"] === "20261124" && h["app-version"] === "3.4.38");
    ok("x-plugin-channel/package-type = stable_cn", h["x-plugin-channel"] === "stable_cn" && h["package-type"] === "stable_cn");
    ok("trace 头格式合法", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(h.traceparent) && /^04-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(h["x-flow-traceparent"]));
    ok("不带 x-request-pin 时是明文模式（未传 sealed）", !("x-request-pin" in v3.buildAgentTaskHeaders({ secrets: { token: "jwt" }, account: {}, deviceId: "", machineId: "", sealed: null })));
  }

  console.log("T6 事件翻译（agent-v3 SSE → emit 契约）");
  {
    const out = [];
    for (const fr of [
      { event: "thought", data: JSON.stringify({ thought: "好" }) },
      { event: "token_usage", data: JSON.stringify({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }) },
      { event: "turn_completion", data: JSON.stringify({ task_completion: true }) },
      { event: "metadata", data: "{}" },
    ]) {
      for (const e of v3.frameToEmit(fr).emits) out.push(e);
    }
    ok(
      "thought → delta.content",
      out.some((e) => e.type === "delta" && e.delta.content === "好")
    );
    ok(
      "token_usage → usage",
      out.some((e) => e.type === "usage" && e.usage.total_tokens === 12)
    );
    ok(
      "turn_completion → finish",
      out.some((e) => e.type === "finish")
    );
    ok("metadata 无 emit", v3.frameToEmit({ event: "metadata", data: "{}" }).emits.length === 0);
    const err = v3.frameToEmit({ event: "error", data: JSON.stringify({ code: 1005, message: "credits insufficient" }) }).emits;
    ok("error 1005 → 402", err.length === 1 && err[0].type === "error" && err[0].status === 402);
    const tooLong = v3.frameToEmit({ event: "error", data: JSON.stringify({ code: 4001, message: "prompt is too long: 262144 tokens > 200000 maximum context length" }) }).emits;
    ok("4001 + too long → 413（输入过大优先于码）", tooLong[0].status === 413, JSON.stringify(tooLong));
    const queue = v3.frameToEmit({ event: "request_wait_in_queue", data: JSON.stringify({ position: 64, message: "Too many current requests.", queue_id: "q1" }) });
    ok("排队事件 → 不产 emit（不是错误也不是内容）", queue.emits.length === 0);
    ok("排队事件 → 带 waiting 位置信息", queue.waiting && queue.waiting.position === 64 && queue.waiting.queueId === "q1");
    const prog = v3.frameToEmit({ event: "progress_notice", data: JSON.stringify({ position: 3 }) });
    ok("progress_notice 也按等待处理（不产 emit）", prog.emits.length === 0 && prog.waiting && prog.waiting.position === 3);
  }

  console.log("T6b 排队等待预算（trae 新通道单独放宽，不走通用 30s 首字节）");
  {
    ok("默认 300000ms", v3.firstByteBudgetMs(null, {}) === 300000);
    ok("配置 agentV3WaitMs 覆盖生效", v3.firstByteBudgetMs({ agentV3WaitMs: 123456 }, {}) === 123456);
    ok("环境变量兜底生效", v3.firstByteBudgetMs(null, { AGENTHUB_TRAE_V3_WAIT_MS: "1000" }) === 1000);
    ok("非法值回落 300000", v3.firstByteBudgetMs({ agentV3WaitMs: 0 }, { AGENTHUB_TRAE_V3_WAIT_MS: "abc" }) === 300000);
  }

  console.log("T7 端到端：假上游收到密封请求体，返回 agent-v3 事件流");
  {
    let seen = null;
    const fake = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen = { url: req.url, headers: req.headers, raw };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('id:1\nevent:agent_identity\ndata:{"agent_type":"solo_agent"}\n\n' + 'id:2\nevent:task_created\ndata:{"task_id":"t1"}\n\n' + 'id:3\nevent:model_config\ndata:{"config_name":"m","model_name":"m__max"}\n\n' + 'id:4\nevent:thought\ndata:{"thought":"好"}\n\n' + 'id:5\nevent:token_usage\ndata:{"prompt_tokens":7,"completion_tokens":2,"total_tokens":9}\n\n' + 'id:6\nevent:turn_completion\ndata:{"task_completion":true}\n\n');
      });
    });
    await new Promise((r) => fake.listen(19571, "127.0.0.1", r));
    const headersPath = path.join(rules.rulesDir(), "headers.json");
    const cfg = JSON.parse(JSON.stringify(rules.DEFAULTS["headers.json"]));
    cfg.trae.agentV3Url = "http://127.0.0.1:19571/api/agent/v3/create_agent_task";
    fs.writeFileSync(headersPath, JSON.stringify(cfg, null, 2));
    rules.reload("headers.json");

    const acc = store.addAccount({ channel: "trae", uid: "u1", name: "新通道号", token: "tok1", refreshToken: "ref1", source: "paste", expiresAt: Date.now() + 3600000 });
    const adapter = adapters.get("trae");
    const emitted = [];
    // account 视图带 id/uid；secrets 走 store
    const view = store.listAccounts().find((a) => a.id === acc);
    await adapter.chat({
      account: { id: acc, uid: "u1" },
      secrets: { token: "tok1" },
      model: "deepseek-v4.1-flash-1214",
      body: {
        model: "deepseek-v4.1-flash-1214",
        messages: [
          { role: "system", content: "规则" },
          { role: "user", content: "你好" },
        ],
        stream: true,
      },
      emit: (e) => emitted.push(e),
    });

    ok("假上游收到请求", !!seen && seen.url === "/api/agent/v3/create_agent_task");
    ok("请求头带 x-request-pin / x-requested-at", /^[0-9a-f]{16}$/.test(String(seen.headers["x-request-pin"])) && /^\d+$/.test(String(seen.headers["x-requested-at"])));
    ok("请求体不是明文 JSON（已密封）", !seen.raw.trim().startsWith("{"));
    const plain = v3.unsealBody(seen.raw, seen.headers["x-request-pin"], seen.headers["x-requested-at"]);
    const task = JSON.parse(plain);
    ok("解出的 config_name/model_name 是基础模型名", task.config_name === "deepseek-v4.1-flash-1214" && task.model_name === "deepseek-v4.1-flash-1214");
    ok("解出的 prompt 含用户消息", String(task.user_input.messages[0].text_content).includes("User: 你好"));
    ok("解出的 raw_rules 含 system 指令", Array.isArray(task.raw_rules) && task.raw_rules[0].content === "规则");
    ok(
      "emitted 有正文 delta",
      emitted.some((e) => e.type === "delta" && e.delta.content === "好")
    );
    ok(
      "emitted 有 usage",
      emitted.some((e) => e.type === "usage" && e.usage.total_tokens === 9)
    );
    ok(
      "emitted 有 finish",
      emitted.some((e) => e.type === "finish")
    );

    store.removeAccount(acc);
    fake.close();
  }

  console.log("T8 签到确认补领（claim 后状态未翻转 → 再领一次，以状态为准）");
  {
    // 假上游：检查签到状态两次变化（第 1 次 claim 后状态仍 false → 第 2 次 claim 后才 true）
    let claimCount = 0;
    let statusChecks = 0;
    let statusAfterClaim = false;
    const fakeBilling = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (req.url.includes("/checkin_credits/claim")) {
          claimCount++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, message: "success" }));
          if (claimCount >= 2) statusAfterClaim = true; // 第 2 次领取才真正到账
          return;
        }
        if (req.url.includes("/checkin_credits/status")) {
          statusChecks++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, checked_in: statusAfterClaim, credits: statusAfterClaim ? 1100 : 1000, enable: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => fakeBilling.listen(19572, "127.0.0.1", r));
    const cfgPath = path.join(rules.rulesDir(), "headers.json");
    const cfg2 = JSON.parse(JSON.stringify(rules.DEFAULTS["headers.json"]));
    cfg2.trae.checkinBase = "http://127.0.0.1:19572";
    cfg2.trae.agentV3Url = "";
    fs.writeFileSync(cfgPath, JSON.stringify(cfg2, null, 2));
    rules.reload("headers.json");
    // 把确认延迟调小，测试别等 20 秒
    // proxyConfig 读 config.loadConfig().proxy：临时写配置
    const cfgMod = require("../electron/backend/config.cjs");
    const origLoad = cfgMod.loadConfig;
    cfgMod.loadConfig = () => ({ ...origLoad(), proxy: { ...(origLoad().proxy || {}), checkinConfirmDelayMs: 50 } });
    const ad = adapters.get("trae");
    const r1 = await ad.checkin({ id: "ck1", uid: "u1" }, { token: "tok1" });
    ok("第 1 次未确认 → 自动再领（claim 调了 2 次）", claimCount === 2, "claimCount=" + claimCount);
    ok("最终以状态为准判成功", r1.ok === true && r1.already === false);
    ok("积分差额记录到账", r1.earned === 100, "earned=" + r1.earned);
    ok("status 查询次数 ≥ 2（领后都回查）", statusChecks >= 2, "statusChecks=" + statusChecks);
    cfgMod.loadConfig = origLoad;
    fakeBilling.close();
  }

  console.log("\n结果: " + pass + " 通过, " + fail + " 失败");
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error("selftest crashed:", e);
  process.exit(1);
});
