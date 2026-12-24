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
// Trae agent-v3 对话通道（2026-12 上游变更后官方客户端走的新接口）：
//   POST {host}/api/agent/v3/create_agent_task
// 协议要点（抓包 + 开源实现对齐）：
//   · 请求体 AES-256-GCM 密封：固定 32 字节客户端 key 的**前 8 字节**与随机 8 字节 salt 异或；
//     salt 十六进制放 x-request-pin，Unix 秒放 x-requested-at 并作为 AAD，nonce 12 字节，
//     请求体 = base64(nonce ‖ 密文 ‖ tag)；
//   · 整个会话压成一条 prompt（user_input），系统词放 raw_rules；
//   · config_name / model_name 用**基础模型名**（不是 __dev / __max 变体，那是响应回显）；
//   · 事件流：thought / output（正文与思考）、tool_call、token_usage、turn_completion、error。
// 纯函数模块：不碰 store / 网络，方便自测。
"use strict";
const crypto = require("node:crypto");
const util = require("../util.cjs");

const AGENT_V3_PATH = "/api/agent/v3/create_agent_task";
// 官方 Trae CN 客户端（3.4.38）内置 key：客户端里硬编码的固定值，多个逆向项目从客户端 / llm-api 侧找回
// （trae2api-hub 的 trae_agent_v3.py、magpie-community/plugins 的 agentv3.mjs 均登记同一串）。
// 上游哪天换 key 时，需要重新从客户端二进制 / 接口里提取。
const BASE_KEY_HEX = "6195f24ca4d430f8a4833de7db8dac37d148a084e7464a351ffa68585c16b955";
const V3_CLIENT = { version: "3.4.38", code: "20261124" };
const AGENT_V3_ORIGIN = "https://api5-normal.mchost.guru";

/** 请求体密封：base64(nonce ‖ 密文 ‖ tag)，pin/salt 十六进制，at 秒级作为 AAD。 */
function sealBody(plain, { salt, nonce, at } = {}) {
  const s = salt || crypto.randomBytes(8);
  const n = nonce || crypto.randomBytes(12);
  const a = Number.isFinite(at) ? at : Math.floor(Date.now() / 1000);
  const key = Buffer.from(BASE_KEY_HEX, "hex");
  for (let i = 0; i < 8; i++) key[i] ^= s[i];
  const cipher = crypto.createCipheriv("aes-256-gcm", key, n);
  cipher.setAAD(Buffer.from(String(a), "ascii"));
  const ct = Buffer.concat([cipher.update(Buffer.from(typeof plain === "string" ? plain : JSON.stringify(plain), "utf8")), cipher.final()]);
  return {
    body: Buffer.concat([n, ct, cipher.getAuthTag()]).toString("base64"),
    pin: Buffer.from(s).toString("hex"),
    at: String(a),
  };
}

/** 解开（自测 / 排障用，与服务端同一套算法） */
function unsealBody(body, pin, at) {
  const key = Buffer.from(BASE_KEY_HEX, "hex");
  const s = Buffer.from(pin, "hex");
  for (let i = 0; i < 8; i++) key[i] ^= s[i];
  const raw = Buffer.from(body, "base64");
  const dec = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  dec.setAAD(Buffer.from(String(at), "ascii"));
  dec.setAuthTag(raw.subarray(raw.length - 16));
  return Buffer.concat([dec.update(raw.subarray(12, raw.length - 16)), dec.final()]).toString("utf8");
}

/** OpenAI messages → 单条 prompt + 系统词。tool 调用 / 结果按文本块并入。 */
function flattenMessages(messages) {
  const parts = [];
  const systems = [];
  if (!Array.isArray(messages)) return { prompt: "", system: "" };
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    const role = String(m.role || "user").toLowerCase();
    const text = normalizeContent(m.content);
    if (role === "system" || role === "developer") {
      if (text) systems.push(text);
      continue;
    }
    if (role === "user") {
      parts.push("User: " + text);
      continue;
    }
    if (role === "assistant") {
      let out = text ? "Assistant: " + text : "Assistant:";
      for (const tc of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const name = String((tc && tc.function && tc.function.name) || tc.name || "").trim();
        let args = tc && tc.function ? tc.function.arguments : tc && tc.arguments;
        if (args && typeof args === "object") args = JSON.stringify(args);
        if (name) out += `\n[Assistant called tool ${name} with arguments: ${args ?? ""}]`;
      }
      parts.push(out);
      continue;
    }
    if (role === "tool" || role === "function") {
      const name = String(m.name || m.tool_call_id || "").trim();
      parts.push(`Tool result${name ? " (" + name + ")" : ""}:\n` + text);
      continue;
    }
    parts.push(`${role}: ${text}`);
  }
  return { prompt: parts.join("\n\n"), system: systems.join("\n\n") };
}

/** content 可能是字符串或 [{type:"text",text}] 数组 */
function normalizeContent(c) {
  if (c == null) return "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => {
        if (p == null) return "";
        if (typeof p === "string") return p;
        if (typeof p === "object") return String(p.text ?? p.content ?? p.data ?? "");
        return String(p);
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof c === "object") return String(c.text ?? c.content ?? "");
  return String(c);
}

/** 时区日期变量（render_context 的一部分，官方用 Asia/Shanghai） */
function dayStamp(now) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", weekday: "long" });
  const p = Object.fromEntries(f.formatToParts(now).map((v) => [v.type, v.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}${p.month}${p.day} 00:00:00, ${p.weekday}` };
}

/** render_context.variables：官方客户端请求体里的一整套变量（缺字段容易 4001） */
function buildVariables({ model, prompt, system, deviceId, now }) {
  const d = dayStamp(now || new Date());
  return {
    agent_name: "Agent",
    agent_type: "solo_agent",
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: "finish",
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: model,
    date: d.date,
    current_time: d.stamp,
    user_timezone: "Asia/Shanghai",
    workspace_folder: "",
    workspace_folders: "",
    workspace_rule: "",
    global_rule: "",
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    user_auto_run_prompt: null,
    custom_agent_prompt: system || null,
    system_type: "Windows",
    locale: "zh-cn",
    language_settings: "zh-cn",
    environment_context: "",
    os_version: "Windows 11 Pro",
    available_commands: null,
    actived_environments: "",
    supported_environments: "",
    init_env_enabled: "true",
    has_terminal_info: true,
    max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: "<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>",
    terminal_shell_type: "powershell7+",
    memory_info: null,
    project_chat_memory_folder: "",
    chat_memory_folder: "",
    project_id_for_chat_memory: "",
    enable_chat_memory_with_history: false,
    enable_todo_list: true,
    empty_todo_list: true,
    current_filename: "",
    brand: "Trae",
    hash_workspace: false,
    hash_code: 0,
    hash_file: 0,
    hash_folder: 0,
    is_command: false,
    identifier: "",
    is_inline_chat: false,
    badge_clickable: true,
    workspace_path: "",
    file_path: null,
    is_workspace_folder_changed: false,
    is_worktree: false,
    home_dir: "",
    unique_user_id: deviceId || "",
    workspace_id: "",
    user_data_dir: "",
    skills_dir: null,
    vm_session_base_dir: null,
    work_dir: null,
    upload_dir: null,
    design_libraries_dir: null,
    enable_terminal_tool: null,
    enable_plan_mode: null,
    language: "",
    raw_input: prompt,
    input: prompt,
    doc_type: "",
    sandbox_mode_enabled: "true",
    sandbox_filesystem_config: "",
    sandbox_network_config: null,
    ralph_loop_context: null,
    is_scheduled_task: null,
  };
}

/** create_agent_task 请求体（openai messages → agent-v3 契约） */
function buildAgentTaskBody({ model, messages, uid, deviceId, conversationId, token, now }) {
  const { prompt, system } = flattenMessages(messages);
  const query = JSON.stringify([{ type: "text", data: { content: prompt } }]);
  const id = conversationId || crypto.randomUUID();
  const v3 = V3_CLIENT;
  const variables = buildVariables({ model, prompt, system, deviceId, now });
  return {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: "",
    conversation_id: id,
    session_id: crypto.randomBytes(12).toString("hex"),
    user_id: String(uid || ""),
    device_id: String(deviceId || ""),
    ide_version: v3.version,
    plugin_channel: "stable_cn",
    agent_type: "solo_agent",
    function: "solo_agent",
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: "v3",
    mode_type: 2,
    is_solo_mode: true,
    session_type: "side_chat",
    permission_profile_id: "auto_approval",
    extra: { auth_token: token || "", user_scope: "marscode" },
    query,
    user_input: { id: crypto.randomBytes(12).toString("hex"), messages: [{ type: "text", text_content: prompt }], query },
    history_id_list: [],
    missing_history: null,
    available_tool_list: [],
    mcp_tool_list: [],
    mcp_tool_name: {},
    render_context: { variables: JSON.stringify(variables), references: {} },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: "",
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: system ? [{ file_path: "SYSTEM_INSTRUCTIONS.md", content: system, rule_type: "always_apply" }] : [],
  };
}

/** 官方请求头（agent-v3 专属）。带密封 pin / at 三头；不含 x-helios 等原生风控头（工具测过：不需要）。 */
function buildAgentTaskHeaders({ secrets, account, deviceId, machineId, sealed, traceId }) {
  const trace = (traceId || crypto.randomBytes(16).toString("hex"))
    .replace(/[^0-9a-f]/gi, "")
    .slice(0, 32)
    .padEnd(32, "0");
  const span = crypto.randomBytes(8).toString("hex");
  const token = secrets.token;
  const h = {
    "content-type": "application/json",
    accept: "text/event-stream",
    "user-agent": "TraeClient/TTNet",
    authorization: `Cloud-IDE-JWT ${token}`,
    "x-cloudide-token": token,
    "x-ide-token": token,
    "x-uid": String((account && account.uid) || ""),
    "x-app-id": "6eefa01c-1036-4c7e-9ca5-d891f63bfcd8",
    "app-version": V3_CLIENT.version,
    "x-app-version": V3_CLIENT.version,
    "x-ide-version": V3_CLIENT.version,
    "x-ide-version-code": V3_CLIENT.code,
    "x-app-version-code": V3_CLIENT.code,
    "x-ide-version-type": "stable",
    "x-plugin-channel": "stable_cn",
    "package-type": "stable_cn",
    "x-device-id": String(deviceId || ""),
    "x-machine-id": String(machineId || ""),
    "x-device-type": "windows",
    "x-device-cpu": "Intel",
    "x-os-version": "Windows 11 Pro",
    "x-device-brand": "All Series",
    "request-traffic-type": "prod",
    "x-user-region": "CN",
    "x-harness": "1",
    "x-bridge-transport": "aha",
    "x-agent-host-type": "0",
    "x-lgw-req-sdk-type": "3",
    "x-custom-trace-id": trace,
    traceparent: `00-${trace}-${span}-01`,
    "x-flow-traceparent": `04-${trace}-${span}-01`,
    "x-request-id": "req_" + crypto.randomUUID(),
    "x-trae-request-id": crypto.randomUUID(),
  };
  if (sealed) {
    h["x-request-pin"] = sealed.pin;
    h["x-requested-at"] = sealed.at;
    h["x-requested-at-ms"] = String(Date.now());
  }
  return h;
}

/** SSE 事件读取：按空行分帧，event + 多行 data 拼回来 */
function parseSseFrames(chunk, carry) {
  const frames = [];
  const buf = (carry || "") + chunk;
  let rest = buf;
  let idx;
  while ((idx = rest.indexOf("\n\n")) >= 0) {
    const raw = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    let ev = "";
    let data = "";
    for (const ln of raw.split("\n")) {
      if (ln.startsWith("event:")) ev = ln.slice(6).trim();
      else if (ln.startsWith("data:")) data += ln.slice(5).trim();
    }
    if (ev || data) frames.push({ event: ev, data });
  }
  return { frames, carry: rest };
}

/**
 * 把 agent-v3 的 SSE 帧翻译成 gateway 的 emit 事件（delta / usage / finish / error）。
 * 返回 { skip: boolean }：true 表示这一帧不产生任何客户端可消费事件。
 * 手机端：thought 里带 thought（思考文字）也计入 reasoning_content（与老接口口径一致）。
 */
function frameToEmit(frame, state) {
  const d = safeJson(frame.data) || {};
  const ev = frame.event || d.event || d.type || "";
  state = state || {};
  if (ev === "output" || ev === "thought" || ev === "message") {
    const delta = {};
    const content = typeof d.response === "string" ? d.response : typeof d.content === "string" ? d.content : typeof d.thought === "string" ? d.thought : "";
    if (content) delta.content = content;
    if (typeof d.reasoning_content === "string" && d.reasoning_content) delta.reasoning_content = d.reasoning_content;
    if (!Object.keys(delta).length) return { emits: [] };
    return { emits: [{ type: "delta", delta }] };
  }
  if (ev === "token_usage") {
    const usage = {
      prompt_tokens: Number(d.prompt_tokens ?? d.prompt ?? 0) || 0,
      completion_tokens: Number(d.completion_tokens ?? d.completion ?? 0) || 0,
      total_tokens: Number(d.total_tokens ?? d.total ?? 0) || 0,
    };
    for (const [k, v] of Object.entries(d)) if (typeof v === "number" && !(k in usage)) usage[k] = v;
    if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
    return { emits: [{ type: "usage", usage }] };
  }
  if (ev === "turn_completion" || ev === "done" || ev === "chat_done") {
    return { emits: [{ type: "finish", reason: d.finish_reason || d.finishReason || "stop" }] };
  }
  // 上游排队通知（新通道的常态：非会员请求直接进队，队列位置按秒推送）：
  // 不是内容、也不是错误，按等待处理——不能当成空流失败，也不能让客户端看到它当报错。
  // 读法参考 magpie-community/plugins（「Queue events are ignored」）：只记状态，不产 emit。
  if (ev === "request_wait_in_queue" || ev === "progress_notice" || ev === "queue") {
    return { emits: [], waiting: { position: Number(d.position) || 0, queueId: d.queue_id || "", message: String(d.message || "") } };
  }
  if (ev === "error" || (!ev && (d.code != null || d.error != null) && !d.thought && !d.content)) {
    const code = Number(d.code) || 0;
    const msgText = String(d.message || d.msg || (d.error && d.error.message) || "");
    // 输入过大（code 可能是 4001 这类通用码）必须优先于码判：与老接口同口径，归 413
    const status = code === 1005 ? 402 : util.isInputTooLargeMsg(msgText) ? 413 : code === 1008 ? 429 : code === 4008 ? 429 : code === 4001 ? 404 : 502;
    return { emits: [{ type: "error", status, code, message: msgText || `上游错误 ${code}` }] };
  }
  return { emits: [] };
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

module.exports = {
  AGENT_V3_PATH,
  AGENT_V3_ORIGIN,
  V3_CLIENT,
  BASE_KEY_HEX,
  sealBody,
  unsealBody,
  flattenMessages,
  normalizeContent,
  buildVariables,
  buildAgentTaskBody,
  buildAgentTaskHeaders,
  parseSseFrames,
  frameToEmit,
  firstByteBudgetMs,
};

/** agent-v3 首字节预算：非会员请求会先在上游队列里等（实测 position 64→24 期间 260s 无事件，
 * 之后每秒一个 request_wait_in_queue），沿用通用 30s 预算会在排队途中被误判超时。
 * 独立放宽到排队等待上限（默认 300s，对齐 magpie 的 STREAM_HEAD_MS=300000），
 * 运行时可用代理配置 agentV3WaitMs 覆盖。 */
function firstByteBudgetMs(cfg, env = process.env) {
  const raw = Number((cfg && cfg.agentV3WaitMs) || env.AGENTHUB_TRAE_V3_WAIT_MS || 0);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 300000;
}
