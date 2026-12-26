/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-10-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 反代网关 · 渠道适配器（IR 内核 + 协议事实基线）
// 进线 OpenAI body → 归一 → 渠道改写 → 上游 fetch → SSE 事件流转换 → 统一 OpenAI 输出
// 三渠道（trae / workbuddy / workbuddy_ai）差异收敛为「配置（rules/headers.json）+ 改写函数」，
// WorkBuddy CN 与国际版共享适配器核心，配置层隔离、代码零复制
"use strict";
const crypto = require("node:crypto");
const rules = require("./rules.cjs");
const store = require("./store.cjs");
const util = require("./util.cjs");
const raccoonAuth = require("./raccoonAuth.cjs");
const config = require("../config.cjs");
const platform = require("./platform/index.cjs");
const traeV3 = require("./trae/agentv3.cjs");

function proxyConfig() {
  try {
    return (config.loadConfig && config.loadConfig().proxy) || {};
  } catch {
    return {};
  }
}

/** 渠道启闭（「上游启闭」弹窗）：配置里显式 false = 关闭，其余（缺省/非布尔）= 启用。
 *  cfg 已在调用方就绪时直接传入，避免循环内重复读盘 */
function channelOn(channel, cfg) {
  const c = cfg || proxyConfig();
  const v = (c.channelEnabled || {})[channel];
  return v !== false;
}

const FIRST_BYTE_MS = 30000; // 首 token 30s 超时判失败。实测成功请求 TTFT P99≈8.7s、最大 20.2s，
// 10s 会误杀慢模型/thinking 首包（上游无首字节总超时，读空闲容忍 300s，这里取全覆盖+余量的折中）
const FIRST_BYTE_MAX_MS = 180000; // 首字节预算封顶（超长 prompt 的 prefill 可能上百秒）
const FIRST_BYTE_PER_10K_MS = 1000; // 每 1 万输入 token 追加的预算
const STREAM_IDLE_MS = 300000; // 流中读超时 300s

/** 从配置读取超时值（0/缺省/非法 → 内置默认；保证可运行时调整且不被脏配置打穿） */
function timeoutMs(key, fallback) {
  const n = Number((proxyConfig() || {})[key]);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

/** 估算输入规模（按序列化字符数折算 token，中英混排约 3 字符/token；宁高勿低，避免误杀超大 prompt） */
function estimateInputTokens(payload) {
  return Math.ceil(String(payload == null ? "" : payload).length / 3);
}

/**
 * 按 prompt 规模算首字节预算：基准 30s + 每 1 万输入 token 追加 1s，封顶 180s。
 * 固定 30s 打不过超大 prompt：实测 54 万 token 的蒸馏请求，同一批 prompt 在 WorkBuddy CN 渠道
 * 首字节就要 35–38s，于是每次都被判"首字节超时"，连续 3 次即把账号熔断 30 分钟。
 * 小请求仍是 30s 起步，不放松对真正卡死上游的判定。
 */
function firstByteBudgetMs(payload) {
  const base = timeoutMs("firstByteBaseMs", FIRST_BYTE_MS);
  const cap = timeoutMs("firstByteMaxMs", FIRST_BYTE_MAX_MS);
  const extra = Math.floor(estimateInputTokens(payload) / 10000) * FIRST_BYTE_PER_10K_MS;
  return Math.min(base + extra, cap);
}

// ===== HTTP 基础 =====

/** 流式请求：首字节超时内必须拿到响应头并开始产出，否则 abort 判失败（可故障转移）
 *  opts.firstByteMs 由调用方按 prompt 规模给定（缺省 FIRST_BYTE_MS） */
async function fetchStream(url, opts) {
  const { firstByteMs, ...rest } = opts || {};
  const budgetMs = Math.max(1000, Number(firstByteMs) || timeoutMs("firstByteBaseMs", FIRST_BYTE_MS));
  const ctrl = new AbortController();
  // 到点置位：调用方据此区分「网关首字节预算掐断」与「上游自己断流」——两者都表现为
  // body 读失败，只有这个标志能把截断如实归因并给出可执行文案（issue #107 的根因即在
  // 调用方既没解除计时器、又无法分辨这次失败是超时还是断流）
  let budgetFired = false;
  const timer = setTimeout(() => { budgetFired = true; ctrl.abort(); }, budgetMs);
  let resp;
  try {
    // redirect 默认 follow，但**必须允许调用方覆盖**：Qoder 的请求头带签名且签名覆盖
    // path+query，301 重定向后签名必然失效（实测 gateway http→301 https 真实存在），
    // 故它传 redirect:"error" 要明确报错而非跟随。原先写死 "follow" 会吃掉该参数。
    // 出口兜底：header 值必须是 ByteString，中文机器名/设备名会让 fetch 在发请求前抛错。
    // 只在值含非 Latin-1 时改写，ASCII 请求逐字节不变（issue #148）。
    resp = await fetch(url, { redirect: "follow", ...rest, headers: util.byteSafeHeaders(rest.headers), signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    const timedOut = !!(e && e.name === "AbortError");
    throw Object.assign(
      new Error(timedOut ? `上游首字节超时（${Math.round(budgetMs / 1000)}s）` : `网络错误：${e.message}`),
      {
        network: true,
        // 首字节超时是"这次请求太大 / 上游这一刻慢"，不是账号故障：分类器据此**不计入熔断**、
        // 也不落账号冷却，否则一次慢请求就能把整条渠道冻结半小时（实测事故根因）
        firstByteTimeout: timedOut,
      }
    );
  }
  if (!resp.ok) {
    clearTimeout(timer);
    const text = await resp.text().catch(() => "");
    const err = Object.assign(new Error(`上游 HTTP ${resp.status}：${text.slice(0, 200)}`), {
      status: resp.status,
      body: text,
      // 上游明示的限流等待（Retry-After 三头族，P1-2），分类器据此对齐墙钟
      retryAfterMs: util.parseRetryAfterHeaders(resp.headers),
    });
    throw err;
  }
  return { resp, cancelTimer: () => clearTimeout(timer), budgetFired: () => budgetFired };
}

/** 普通 JSON 请求（额度查询 / token 刷新），默认 60s 总超时（上游 120s 口径的折中：含冷启动排队）；
 *  超时值可经 proxy.httpJsonTimeoutMs 配置（0/缺省回退 60s 内置默认） */
async function httpJson(url, opts) {
  const ctrl = new AbortController();
  const budget = timeoutMs("httpJsonTimeoutMs", 60000);
  const timer = setTimeout(() => ctrl.abort(), budget);
  try {
    // 同 fetchStream：header 值统一转 ByteString（仅非 Latin-1 项变化）
    const resp = await fetch(url, { ...opts, headers: util.byteSafeHeaders(opts && opts.headers), signal: ctrl.signal });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 非 JSON 响应留原文 */ }
    return { status: resp.status, ok: resp.ok, data, text };
  } finally {
    clearTimeout(timer);
  }
}

/** 逐块读 SSE：web stream 异步迭代 + 空闲判死（默认 300s，可经 proxy.streamIdleMs 配置）；
 *  客户端断连后继续消费至 EOF（保 usage 完整） */
async function pumpSse(resp, onEvent) {
  const scanner = new util.SseScanner(onEvent);
  const decoder = new TextDecoder();
  const reader = resp.body.getReader();
  const idleMs = timeoutMs("streamIdleMs", STREAM_IDLE_MS);
  // 单个 idle 定时器循环重置：原来每读一个 chunk 就新挂一个定时器且旧的不清，
  // 长流（几千 chunk）会同时挂几千个待触发定时器，高并发时随流量线性膨胀
  let idleTimer = null;
  const armIdle = () =>
    new Promise((_, rej) => {
      idleTimer = setTimeout(() => rej(Object.assign(new Error(`流中读超时（${Math.round(idleMs / 1000)}s）`), { idleTimeout: true })), idleMs);
    });
  try {
    for (;;) {
      const read = await Promise.race([reader.read(), armIdle()]);
      clearTimeout(idleTimer);
      idleTimer = null;
      if (read.done) break;
      scanner.feed(decoder.decode(read.value, { stream: true }));
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    try { reader.cancel().catch(() => {}); } catch { /* 正常完成或已取消无需处理 */ }
  }
  scanner.feed(decoder.decode());
  scanner.flush();
}

/** 账号级稳定指纹：device_id（自然分布 15 位数字，首位非零，消除连续补零假特征）/ machine_id（64 hex），同账号多次请求保持一致。
 *  generation > 0 时派生另一套指纹（签到 9074 是设备级限流，换代数即可换设备）。 */
function deviceIds(account, generation = 0) {
  const seed = String((account && (account.id || account.uid)) || "anon");
  const gen = Math.max(0, Math.floor(Number(generation) || 0));
  const h = crypto.createHash("sha256").update(gen ? `agenthub:device:${seed}:${gen}` : `agenthub:device:${seed}`).digest();
  let digits = String((h[0] % 9) + 1); // 首位保证 1~9
  let zeroCount = 0;
  for (let i = 1; i < 15; i++) {
    let d = h[i] % 10;
    if (d === 0) {
      zeroCount++;
      if (zeroCount >= 3) {
        d = (h[i] % 9) + 1; // 连续 0 达到 2 个以上时强制扰动为 1~9，根除连续 0 聚集
        zeroCount = 0;
      }
    } else {
      zeroCount = 0;
    }
    digits += String(d);
  }
  const machineId = crypto.createHash("sha256").update(`agenthub:machine:${seed}`).digest("hex");
  return { deviceId: digits, machineId };
}

/** 签到设备号代数：命中 9074 后递增（换一套设备指纹重试一次），存在 meta.checkin.deviceGeneration */
function checkinDeviceGeneration(account) {
  const ck = account && account.checkin;
  return Math.max(0, Math.floor(Number(ck && ck.deviceGeneration) || 0));
}

/** 权威目录（rules/catalog.json）：渠道 → Map(模型id小写 → 条目{id,name,rate,capabilities,contextLength,...}) */
function catalogMap(channel) {
  const cat = rules.get("catalog.json") || {};
  const sec = cat[channel] || {};
  const map = new Map();
  for (const m of Array.isArray(sec.models) ? sec.models : []) {
    if (m && m.id) map.set(String(m.id).toLowerCase(), m);
  }
  return map;
}

/** 模型在某渠道目录里声明的思考档位（无目录条目或未声明 → 空数组） */
function modelReasoningEfforts(model, channel) {
  const meta = catalogMap(channel).get(String(model || "").toLowerCase());
  return meta && Array.isArray(meta.reasoning_effort) ? meta.reasoning_effort.map(String).filter(Boolean) : [];
}

/** 模型在某渠道的有效上下文声明（渠道自定义 > 渠道目录；查不到 → 0）。
 *  「输入过大跳更大上下文渠道」的候选重排用：反向映射统一名按映射后的实际名查目录
 *  （与 mergedModels 的 lookupId 口径一致），渠道自定义与 resolveCustomParams 同源
 *  （modelCustomByChannel 按「实际模型 id」为键）。0 = 该渠道对此模型没有上下文声明。 */
function channelModelContext(cfg, channel, model) {
  if (!get(channel)) return 0;
  const c = cfg || proxyConfig();
  const wanted = String(model || "").trim();
  if (!wanted) return 0;
  const mapped = reverseAliasTarget(wanted, channel, c);
  const lookupId = mapped || wanted;
  const perChan = (c.modelCustomByChannel || {})[lookupId] || {};
  const custom = perChan[channel];
  if (custom && typeof custom === "object" && Number(custom.contextLength) > 0) return Number(custom.contextLength);
  const modelLevel = (c.modelCustom || {})[lookupId] || (c.modelCustom || {})[wanted];
  if (modelLevel && typeof modelLevel === "object" && Number(modelLevel.contextLength) > 0) return Number(modelLevel.contextLength);
  const meta = catalogMap(channel).get(lookupId.toLowerCase()) || catalogMap(channel).get(wanted.toLowerCase());
  return Number(meta && meta.contextLength) || 0;
}

/** 模型目录地址归一：旧接口 get_detail_param/model_list 拉不到目录（返回空串）；
 *  show_custom_model=true 改成 false（目录不需要自定义模型）。 */
function normalizeModelsUrl(u) {
  const s = String(u || "").trim();
  if (!s || /get_detail_param|\/api\/ide\/v1\/model_list/.test(s)) return "";
  return s.replace(/([?&]show_custom_model=)true\b/i, "$1false");
}

/**
 * 通用模态嗅探：在"结构未知"的上游模型条目里找是否支持图片输入。
 * 用于字段名未逆向清楚/上游改版的渠道（如 Trae）：按 key 名（vision/image/multimodal/modalit）
 * 递归找布尔或数组信号。**找不到时返回 undefined**（=未声明，绝不写成 false——false 会主动禁止客户端附图）。
 */
const IMG_KEY_RE = /^(supports?|has|is|accepts?)(vision|image|multimodal)|(^|_)(vision|image|multimodal|modalit)|modalit/i;
/** 排噪声：与"生成/尺寸/字节数"相关的键不代表"能读图输入"（如 image_gen / imagePixelBudget / text-to-image） */
const IMG_KEY_DENY = /image_?(gen|generation|size|pixel|max|budget|bytes|count|edit)|text_?to_?image|imagePixel|imageMax/i;
const isImgKey = (k) => IMG_KEY_RE.test(k) && !IMG_KEY_DENY.test(k);
function sniffImages(item) {
  let found; // true 最强；false 仅在没有任何 true 信号时采用；undefined = 无信号
  const visit = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 4) return;
    if (Array.isArray(node)) { for (const v of node) visit(v, depth + 1); return; }
    for (const [k, v] of Object.entries(node)) {
      if (!isImgKey(k)) { if (v && typeof v === "object") visit(v, depth + 1); continue; }
      if (typeof v === "boolean") { if (v) found = true; else if (found === undefined) found = false; }
      else if (Array.isArray(v)) { if (v.some((x) => /image|vision/i.test(String(x)))) found = true; }
      else if (typeof v === "string") { if (/^(image|vision|multimodal)$/i.test(v)) found = true; }
      else if (v && typeof v === "object") visit(v, depth + 1);
    }
  };
  visit(item, 0);
  return found;
}

/** 由嗅探结果构造能力对象（未声明时不写 images 键） */
function capsWithImages(img, base) {
  const caps = { ...(base || {}) };
  if (img !== undefined) caps.images = img;
  return caps;
}

/**
 * 把上游给的 token 上限归一成非负整数：非法/缺失一律返回 0（=未知）。
 * 模型上限类字段**绝不给编造的默认值**——下游客户端会拿它比对用量，
 * 假值会把正常回答误判成上下文溢出（详见 trae.fetchModels 的注释）。
 */
function tokenLimit(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}


/**
 * 能力合并：images 采用 **OR** 语义（任一来源声明支持即支持），undefined 不覆盖已有值；
 * 其余能力沿用后者覆盖。用于修掉"某渠道的 false 把共享模型名的 true 顶掉"的问题
 * （glm-5.3-flash 曾因 zcode 的 false 在合并视图里被当成纯文本，实际它支持图片）。
 */
function mergeCapabilities(base, add) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(add || {})) {
    if (v === undefined) continue;
    if (k === "images") { if (v === true || out[k] === undefined) out[k] = v; continue; }
    out[k] = v;
  }
  return out;
}

/** 目录 id 并集去重（大小写不敏感）：catalog 优先，旧文件兜底不丢 */
function unionIds(catalogIds, legacyIds) {
  const out = [];
  for (const id of [...catalogIds, ...legacyIds]) {
    const s = String(id);
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out;
}

function parseJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

/** 按 key 深度优先找数组（util.dig 只取标量，包列表这类结构要单独挖） */
function findList(node, key, depth) {
  if (!node || typeof node !== "object" || (depth || 0) > 5) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = findList(v, key, (depth || 0) + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (Array.isArray(node[key])) return node[key];
  for (const v of Object.values(node)) {
    const hit = findList(v, key, (depth || 0) + 1);
    if (hit) return hit;
  }
  return null;
}

/** 渠道上游候选域：accountOrigins 优先，其次 creditsUrl / exchangeUrl 的 origin */
function candidateOrigins(c, extra) {
  const out = [];
  for (const o of Array.isArray(c.accountOrigins) ? c.accountOrigins : []) {
    const s = String(o || "").replace(/\/+$/, "");
    if (s && !out.includes(s)) out.push(s);
  }
  for (const u of [c.creditsUrl, c.exchangeUrl, extra]) {
    try {
      const o = new URL(String(u)).origin;
      if (!out.includes(o)) out.push(o);
    } catch { /* 配置缺项跳过 */ }
  }
  return out;
}

// ===== Trae SOLO CN =====

/** 订阅包取余量：CN 档位优先级 100(CNExpress) > 6 > 5 > 4 > 1 > 9 > 8 > 0，命中即用 */
const TRAE_PACK_PRIORITY = [100, 6, 5, 4, 1, 9, 8, 0];

function pickEntitlementPack(packs) {
  const shaped = packs.map((p) => ({
    productType: Number(util.dig(p, /^product_type$/i)) || 0,
    credits: Number(util.dig(p, /remain|balance|left|available|total_credit|credits|quota/i)) || 0,
    expiresAt: util.toMs(util.dig(p, /end_time|expire|deadline|valid_until/i)),
  }));
  for (const want of TRAE_PACK_PRIORITY) {
    const hit = shaped.find((s) => s.productType === want);
    if (hit) return hit;
  }
  // 档位都不认识（上游加了新套餐）：退化成余量最大的那个包
  return shaped.reduce((a, b) => (b.credits > a.credits ? b : a), { productType: 0, credits: 0, expiresAt: 0 });
}

/** Trae 逐包 + 账号级折叠：user_entitlement_pack_list → 到期日历的包行（纯函数，自测直接喂合成样本）。
 *  返回 { packages, credits, expiresAt }；调用点只看 packages.length 决定要不要用这份结果。
 *  两条 -1 的分工与 pool.deriveAccountCredits 同口径：remaining=-1 才是「额度不限」，
 *  total=-1 只是「上游不给这一包的面值」，混了会把整号派生成无限并绕开 cost-first。 */
function traeCredits(packs) {
  const packages = [];
  for (const p of Array.isArray(packs) ? packs : []) {
    // 上游 trae 的三条过滤：隐藏包、已取消(status=3)、兑换码包(product_type=3)。
    // 只在 entitlement_base_info 这一层**直接读**（字段就在那），且只在结构存在时生效——
    // 老响应没这层嵌套时照常出包，不做全域 dig（那会误吃到别的 status）。
    const base = p && typeof p.entitlement_base_info === "object" && p.entitlement_base_info ? p.entitlement_base_info : null;
    if (base) {
      if (base.is_hide === true) continue;
      if (Number(base.status) === 3) continue;
      if (Number(base.product_type) === 3) continue;
    }
    const limit = Number(util.dig(p, /^credits_limit$/i));
    if (!Number.isFinite(limit) || limit === 0) continue; // 无该字段 / 面值为 0 = 这份包不属于该号
    const used = Number(util.dig(p, /^credits_amount$/i)) || 0;
    // limit < 0 是上游「不限量」哨兵。旧判据 `limit <= 0 continue` 把这种包**整条丢掉**
    // ⇒ 日历少一行、连带丢掉它的到期。翻成本仓形状：total/remaining 各落 -1（分工见函数头）。
    const unlimited = limit < 0;
    packages.push({
      code: String(util.dig(p, /^entitlement_pack_id$|^pack_id$|^id$/i) || `pack${packages.length}`).slice(0, 128),
      name: String(util.dig(p, /^display_desc$|^name$|^pack_name$/i) || "资源包").slice(0, 128),
      total: unlimited ? -1 : limit,
      used,
      remaining: unlimited ? -1 : Math.max(limit - used, 0),
      // 与 lobster / qoder 那两族同口径走 normalizeExpiryMs（纯日期串补当天末尾、远未来脏值当长期
      // 有效），不再用裸 toMs——不限量包最可能带的就是哨兵型到期，不归一会在日历排出一行「还剩几万年」。
      expiresAt: util.normalizeExpiryMs(util.dig(p, /end_time|expire|deadline|valid_until/i)),
    });
  }
  // 账号级折叠：任一包 remaining=-1 ⇒ 整号「不限」（与 pool.deriveAccountCredits 同判据），
  // 且此后不再累加——把 -1 当欠款加进和里会得到 59 这种「既不是数也不是哨兵」的值。
  // ⚠ 这里不按到期过滤（沿用本渠道既有口径）；落库那份由 credits.cjs 用
  // pool.deriveAccountCredits 覆盖成「Σ 未过期包剩余」。两处口径不同是有意的，
  // 但同一批包在没有过期包时必须给同一个数——闸里钉着这条。
  let credits = 0;
  let expiresAt = 0;
  for (const p of packages) {
    if (p.remaining === -1) credits = -1;
    else if (credits !== -1) credits += p.remaining;
    if (p.expiresAt > Date.now() && (!expiresAt || p.expiresAt < expiresAt)) expiresAt = p.expiresAt;
  }
  return { credits, expiresAt, packages };
}

/** zcode（JWT 侧）逐包：balances 一条 = 一个套餐额度（纯函数，自测直接喂合成样本）。
 *  plan 的名字在 plans 里，按 plan_id join 过来，否则日历每行只能显示一串 id。
 *  ⚠ remaining 一律夹成 >=0：上游欠额时给的是负数，而 store 的入库归一只把 **< -1** 夹成 0、
 *  原样保留 -1（-1 是「额度不限」哨兵）。不夹的话一个欠额到 -1 的包会把整个账号的余额
 *  派生成无限，并绕开 cost-first 路由——这个坑在 lobster 那侧已经踩过一次。 */
function zcodeCreditPackages(balances, plans) {
  const planName = {};
  for (const pl of Array.isArray(plans) ? plans : []) {
    const pid = String((pl && (pl.plan_id || pl.planId)) || "");
    if (pid) planName[pid] = String((pl && pl.name) || pid);
  }
  return (Array.isArray(balances) ? balances : []).map((b, idx) => {
    if (!b || typeof b !== "object") return null;
    const total = Number(b.total_units);
    const used = Number(b.used_units);
    const raw = b.remaining_units != null ? Number(b.remaining_units)
      : (b.available_units != null ? Number(b.available_units) : NaN);
    const pid = String(b.plan_id || b.planId || b.entitlement_id || "");
    const remaining = Number.isFinite(raw) ? raw
      // 缺 remaining 时退回 total-used：与本渠道账号级 credits 同口径，少一个字段不至于把整包读成 0
      : (Number.isFinite(total) && Number.isFinite(used) ? total - used : 0);
    return {
      code: (pid || `pack${idx}`).slice(0, 128),
      name: String(b.show_name || b.name || planName[pid] || pid || "套餐额度").slice(0, 128),
      total: Number.isFinite(total) ? total : 0,
      used: Number.isFinite(used) ? used : 0,
      remaining: Math.max(0, remaining),
      expiresAt: util.toMs(b.expires_at ?? b.expiresAt),
    };
  }).filter(Boolean);
}

const trae = {
  id: "trae",
  // 提前 30 分钟续期：窗口过大会频繁刷新，与桌面客户端抢 refresh_token
  refreshWindowSec: 1800,

  cfg() {
    return rules.get("headers.json").trae;
  },

  /** 模型显示名 → (config_name, model_name)；映射表外置热加载。
   *  宽松归一化匹配（上游 normalizeModelName）：下划线↔横线、大小写不敏感，
   *  客户端传 deepseek_v4_pro / DeepSeek-V4-Pro 之类变体也能命中映射；未命中原样透传（上游接受裸 config_name） */
  mapModel(model) {
    const map = rules.get("model_map.json") || {};
    let hit = map[model];
    if (!hit) {
      const norm = (s) => String(s).toLowerCase().replace(/_/g, "-");
      const want = norm(model);
      for (const k of Object.keys(map)) {
        if (norm(k) === want) { hit = map[k]; break; }
      }
    }
    if (Array.isArray(hit) && hit.length >= 2) return { configName: String(hit[0]), modelName: String(hit[1]) };
    return { configName: model, modelName: model };
  },

  models() {
    // 只列拉取到的目录。
    return [...catalogMap("trae").values()].map((m) => String(m.id));
  },

  /** 拉取官方模型目录：与桌面客户端 Web/Remote models 同源。
   *  GET {modelsUrl} -> data.list[].models，取 solo_agent 组；不要自定义模型。
   *  倍率读 features.consumption_rate.data.rate，上下文读 context_window_tokens。 */
  async fetchModels(account, secrets) {
    const DEFAULT_WEB_MODELS_URL = "https://trae-api-cn.mchost.guru/api/remote/v1/models?functions=solo_agent_remote%2Csolo_work_remote%2Csolo_design_remote&show_custom_model=false";
    const c = this.cfg();
    const urls = [normalizeModelsUrl(c.modelsUrl), normalizeModelsUrl(c.mirrorModelsUrl)].filter(Boolean);
    if (!urls.length) urls.push(DEFAULT_WEB_MODELS_URL);
    const headers = {
      Authorization: "Cloud-IDE-JWT " + secrets.token,
      "Content-Type": "application/json",
      "X-Trae-Client-Type": "web",
      "X-Preferenced-Language": "zh-CN",
      "x-user-region": "CN",
      Origin: "https://solo.trae.cn",
      Referer: "https://solo.trae.cn/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
    };
    let lastErr = "";
    const prevCatalog = catalogMap("trae");
    for (const url of urls) {
      const r = await httpJson(url, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, message: String((e && e.message) || e) }));
      if (!r.ok || !r.data) {
        lastErr = r.status === 401 ? "账号登录态失效（401），请重新登录" : ("HTTP " + (r.status || 0) + " " + (r.message || "")).trim();
        continue;
      }
      const groups = r.data.data && Array.isArray(r.data.data.list) ? r.data.data.list : (Array.isArray(r.data.list) ? r.data.list : []);
      const group =
        groups.find((g) => String((g && g.function) || "").toLowerCase() === "solo_agent_remote") ||
        groups.find((g) => String((g && g.function) || "").toLowerCase() === "solo_agent");
      if (!group) {
        lastErr = "官方目录缺少 solo_agent 组（接口结构可能已变更）";
        continue;
      }
      const list = Array.isArray(group.models) ? group.models : [];
      const models = [];
      for (const it of list) {
        const id = it && (it.config_name || it.name);
        if (typeof id !== "string" || !id) continue;
        if (it.status === false || it.selectable === false) continue;
        if (it.is_invisible_to_user === true || it.isInvisibleToUser === true) continue;
        if (it.config_switch === false || it.configSwitch === false) continue;
        let features = it.features;
        if (typeof features === "string") {
          try { features = JSON.parse(features); } catch { features = {}; }
        }
        const rate = Number(
          (features && features.consumption_rate && features.consumption_rate.data && features.consumption_rate.data.rate) ??
            (it.consumption_rate && it.consumption_rate.rate) ??
            it.rate
        );
        let contextLength = 0;
        const cw = it.context_window_tokens;
        if (cw && typeof cw === "object" && !Array.isArray(cw)) {
          for (const v of Object.values(cw)) contextLength = Math.max(contextLength, tokenLimit(v));
        } else {
          contextLength = tokenLimit(cw);
        }
        if (!contextLength) {
          const cs = it.context_window_size;
          if (cs && typeof cs === "object") contextLength = Math.max(tokenLimit(cs.default), tokenLimit(Array.isArray(cs.max) ? cs.max[0] : cs.max));
          else contextLength = tokenLimit(it.prompt_max_tokens);
        }
        let maxOutput = tokenLimit(it.max_tokens);
        if (!maxOutput && Array.isArray(it.model_detail_list)) {
          for (const det of it.model_detail_list) maxOutput = Math.max(maxOutput, tokenLimit(det && det.max_tokens));
        }
        // Web/Remote models 不返回输出上限：沿用旧目录（没有旧值就记 0，不编造）
        if (!maxOutput) {
          const prev = prevCatalog.get(id.toLowerCase());
          maxOutput = tokenLimit(prev && prev.maxOutputTokens);
        }
        let nativeTools = false;
        try { nativeTools = !!JSON.parse(it.custom_config || "{}").native_function_call; } catch { /* 非 JSON 配置按无工具处理 */ }
        let reasoningConfig = it.reasoning_effort_config;
        if (typeof reasoningConfig === "string") {
          try { reasoningConfig = JSON.parse(reasoningConfig); } catch { reasoningConfig = null; }
        }
        const reasoningEffort = reasoningConfig && reasoningConfig.support_thinking !== false && Array.isArray(reasoningConfig.options)
          ? reasoningConfig.options.map(String).filter(Boolean)
          : [];
        const capabilities = {};
        if (typeof it.multimodal === "boolean") capabilities.images = it.multimodal;
        if (features && features.reasoning && features.reasoning.enable) capabilities.reasoning = true;
        if (nativeTools) capabilities.tools = true;
        if (!models.some((m) => m.id === id)) {
          const disp = it.display_config && (it.display_config.display_name || it.display_config.name);
          models.push({
            id,
            name: String(it.display_name || disp || it.name || id),
            rate: Number.isFinite(rate) && rate >= 0 ? rate : null,
            capabilities,
            contextLength,
            maxOutputTokens: maxOutput,
            reasoning_effort: reasoningEffort,
          });
        }
      }
      if (models.length) return { ok: true, models };
      lastErr = "官方目录解析为空（接口可能已变更）";
    }
    return { ok: false, message: lastErr || "目录拉取失败" };
  },

  /** 完整请求头指纹（逐字段对齐 3.4.38 客户端 harness 实测抓包，缺任何一项都可能被上游风控识别为非官方客户端）：
   *  x-app-version / x-ide-version / app-version 取客户端版本（3.4.38），
   *  x-app-version-code / x-ide-version-code 取 traeVersionCode（20250325）；新版不再发 x-uid。 */
  headers(account, secrets) {
    const c = this.cfg();
    const { deviceId, machineId } = deviceIds(account);
    const tid = util.traceId(); // "00-<hex32>-<hex32>-01"
    const h = {
      "content-type": "application/json",
      "accept": "*/*",
      "accept-language": "zh-CN,zh;q=0.9",
      "user-agent": c.userAgent,
      "authorization": `Cloud-IDE-JWT ${secrets.token}`,
      "x-ide-token": secrets.token,
      "x-cloudide-token": secrets.token,
      "x-app-id": c.appId,
      "x-app-version": c.ideVersion,
      "x-app-version-code": c.ideVersionCode,
      "x-ide-version": c.ideVersion,
      "x-ide-version-code": c.ideVersionCode,
      "x-ide-version-type": "stable",
      "x-device-type": "windows",
      "x-device-brand": c.deviceBrand || "CREFG-XX",
      "x-device-cpu": "Intel",
      "x-device-id": deviceId,
      "x-machine-id": machineId,
      "x-os-version": c.osVersion || "Windows 11 Home China",
      "request-traffic-type": "prod",
      "package-type": "stable_cn",
      "x-lgw-req-sdk-type": "3",
      "x-lscbd-aid": "787976",
      "x-lscbd-platform": "windows",
      "x-ss-dp": "787976",
      "app-version": c.ideVersion,
      "x-custom-trace-id": tid.slice(3, 19),
      "x-flow-traceparent": `04-${tid.slice(3, 35)}-${crypto.randomBytes(16).toString("hex")}-01`,
      "x-tt-trace-id": tid,
      "x-request-id": `req_${crypto.randomUUID().replace(/-/g, "")}`,
      // referer 在 chat() 里按实际请求 URL 覆盖（同源伪装）
    };
    return h;
  },

  /** UG / pay 域请求头（签到、余额等）：对齐 3.4.38 客户端 _buildRequestConfig + _applyUgDeviceHeaders：
   *  Content-Type + Authorization(Cloud-IDE-JWT) + 设备头 + x-app-version；不带 chat 专属头。 */
  ugHeaders(account, secrets, generation = 0) {
    const c = this.cfg();
    const { deviceId } = deviceIds(account, generation);
    return {
      "content-type": "application/json",
      "accept": "application/json",
      "authorization": `Cloud-IDE-JWT ${secrets.token}`,
      "x-device-id": deviceId,
      "x-device-brand": c.deviceBrand || "CREFG-XX",
      "x-device-type": "windows",
      "x-os-version": c.osVersion || "Windows 11 Home China",
      "x-app-version": c.ideVersion,
    };
  },

  /** 统一走 solo_agent。 */
  functionForModel() {
    return "solo_agent";
  },

  /** OpenAI body → llm_utils_chat 改写（对齐上游 prepare_llm_chat_body） */
  rewriteBody(model, body, account) {
    const c = this.cfg();
    const { configName } = this.mapModel(model);
    const { deviceId, machineId } = deviceIds(account);
    const out = { ...body };
    // 消息内容数组化：content string → [{type:text,text:...}]
    out.messages = (body.messages || []).map((m) => {
      const msg = { ...m };
      if (typeof msg.content === "string") msg.content = [{ type: "text", text: msg.content }];
      // assistant tool_calls：function → function_call，空 name 条目剔除
      if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
        msg.tool_calls = msg.tool_calls
          .filter((tc) => tc && tc.function && tc.function.name)
          .map((tc) => ({
            id: tc.id,
            type: "function",
            function_call: { name: tc.function.name, arguments: typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments || {}) },
          }));
        if (!msg.tool_calls.length) delete msg.tool_calls;
      }
      return msg;
    });
    // tools[].function.parameters object → JSON string
    if (Array.isArray(out.tools)) {
      out.tools = out.tools.map((t) => {
        if (t && t.function && t.function.parameters && typeof t.function.parameters === "object") {
          return { ...t, function: { ...t.function, parameters: JSON.stringify(t.function.parameters) } };
        }
        return t;
      });
    }
    // tool_choice 归一化（对齐上游）："none"（字符串或对象）→ 删 tool_choice 并同时删除 tools/functions；
    // {type:function} → name 字符串；{type:auto/required} → 字符串
    const tc = out.tool_choice;
    const tcType = typeof tc === "string" ? tc : tc && typeof tc === "object" ? tc.type : "";
    if (tcType === "none") {
      delete out.tools;
      delete out.functions;
      delete out.tool_choice;
    } else if (tc && typeof tc === "object") {
      out.tool_choice = (tc.function && tc.function.name) || tcType || "auto";
    }
    // 必填注入字段：config_name 与 model 同值
    out.config_name = configName;
    out.model = configName;
    out.stream = true; // 强制流式，非流式本地聚合
    out.function = this.functionForModel(model);
    out.max_tokens = Number(body.max_tokens ?? body.max_completion_tokens) > 0 ? Number(body.max_tokens ?? body.max_completion_tokens) : 4096;
    out.conversation_id = util.uuid();
    out.user_id = account.uid || "";
    out.session_id = util.uuid();
    out.device_id = deviceId;
    out.machine_id = machineId;
    out.project_id = util.uuid();
    out.workspace_id = "e04cdd";
    out.prompt_max_tokens = Number(body.prompt_max_tokens ?? body.context_length) > 0 ? Number(body.prompt_max_tokens ?? body.context_length) : 168000;
    out.mode = "FunctionCall";
    out.ide_version = c.ideVersion;
    out.ide_version_code = c.ideVersionCode;
    out.app_id = c.appId;
    out.package_type = "stable_cn";
    return out;
  },

  /**
   * 对话主流程：emit 结构化事件（delta/usage/finish/error），返回上游级结果供换号决策
   * 2026-12 起上游按端点拒绝旧 llm_utils_chat（403 access_rejected [U002]）：
   * 优先走新通道 agent-v3（create_agent_task，加密请求体），未配置 agentV3Url 时才回退旧接口。
   * 官方域优先，网络层失败回退社区镜像域（镜像兜底）
   */
  async chat({ account, secrets, model, body, emit }) {
    const c = this.cfg();
    if (c.agentV3Url) {
      return await this.chatAgentV3({ account, secrets, model, body, emit });
    }
    const payload = JSON.stringify(this.rewriteBody(model, body, account));
    const base = this.headers(account, secrets);
    let lastErr = null;
    for (const url of [c.chatUrl, c.mirrorChatUrl]) {
      if (!url) continue;
      try {
        // referer 与请求 URL 同源（实测：伪装成同源请求，恒为 <host>/api/agent/v3/llm_utils_chat）
        return await this.chatOnce(url, { ...base, referer: url }, payload, model, emit);
      } catch (e) {
        lastErr = e;
        // 网络错误直接换镜像；404（TLB 整域下线/路径失效）也换——官方域随时可能停 agent 服务
        if (!e.network && !(e && e.status === 404)) throw e;
      }
    }
    throw lastErr || new Error("上游不可达");
  },

  /** agent-v3 通道：加密请求体 + 官方客户端头，返回与 chatOnce 同形 result（status/planLimit） */
  async chatAgentV3({ account, secrets, model, body, emit }) {
    const c = this.cfg();
    const { deviceId, machineId } = deviceIds(account);
    // 与 legacy rewriteBody 同口径：先把客户端传的模型名归一化（mapModel 处理下划线↔横线、
    // 大小写不敏感等变体）再给 agent-v3 端点（其契约要求基础模型名）
    const { configName } = this.mapModel(model);
    const taskBody = traeV3.buildAgentTaskBody({
      model: configName,
      messages: body && body.messages,
      uid: account && account.uid,
      deviceId,
      token: secrets.token,
      now: new Date(),
    });
    const at = Math.floor(Date.now() / 1000);
    const sealed = traeV3.sealBody(JSON.stringify(taskBody), { at });
    const headers = traeV3.buildAgentTaskHeaders({ secrets, account, deviceId, machineId, sealed });
    const url = c.agentV3Url;
    const { resp, cancelTimer } = await fetchStream(url, {
      method: "POST",
      headers,
      body: sealed.body,
      // 新通道排队期可能 260s 无任何事件（request_wait_in_queue 每秒一个），
      // 通用 30s 首字节预算会在排队途中误杀——trae 单独用排队等待预算（默认 300s）。
      // 配置源传 proxyConfig()（agentV3WaitMs 定义在代理配置段，与 timeoutMs 同口径；规则文件里没有这个键）
      firstByteMs: traeV3.firstByteBudgetMs(proxyConfig()),
    });
    let settled = false;
    let produced = false;
    let sawError = false;
    const result = { status: 200, planLimit: false };
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        const data = parseJson(raw);
        const frame = { event, data: typeof raw === "string" ? raw : JSON.stringify(data || {}) };
        if (!data && !event) return;
        const { emits } = traeV3.frameToEmit(frame);
        for (const ev of emits) {
          if (ev.type === "delta") {
            if (util.hasConsumableDelta(ev.delta)) produced = true;
            emit(ev);
          } else if (ev.type === "usage") {
            emit(ev);
          } else if (ev.type === "finish") {
            emit(ev);
          } else if (ev.type === "error") {
            sawError = true;
            const code = Number(ev.code) || 0;
            if (code === 1005) result.planLimit = true;
            emit(ev);
          }
        }
      });
    } finally {
      cancelTimer();
    }
    if (!result.planLimit && !sawError && (!settled || !produced)) {
      throw Object.assign(new Error(settled
        ? "上游返回了事件但没有任何可用内容（空响应，通常为余额耗尽/账号被限）"
        : "上游接受了请求但未返回任何事件（空流，通常为余额耗尽/账号被限）"), {
        status: 502,
        emptyStream: true,
      });
    }
    return result;
  },

  async chatOnce(url, headers, payload, model, emit) {
    const { resp, cancelTimer } = await fetchStream(url, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    let settled = false;
    let produced = false; // 是否产出过「客户端可消费」的内容（正文/思考/工具调用），见下方空流判定
    let sawError = false; // 上游是否已发出 error 事件（有具体错误码→交由分类器处理，不当空流）
    const result = { status: 200, planLimit: false };
    const seenToolIndex = new Set(); // 流式 tool_calls：每个 index 只在首片带 name（OpenAI 官方形态，issue #82）
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer(); // 首个 SSE 事件到达 = 首字节达标
        }
        const data = parseJson(raw);
        if (!data) return;
        const ev = event || data.event || data.type || "";
        if (ev === "output" || ev === "thought") {
          const delta = {};
          if (typeof data.response === "string") delta.content = data.response;
          else if (typeof data.content === "string") delta.content = data.content;
          if (typeof data.reasoning_content === "string") delta.reasoning_content = data.reasoning_content;
          // 工具调用差量：function_call → function，剥 namespace / partial_arguments；
          // name 键首片保留、后续分片删除（键缺失比空串安全：覆盖型客户端 ?? 对空串会误清工具名）
          if (Array.isArray(data.tool_calls)) {
            delta.tool_calls = data.tool_calls.map((tc, i) => {
              const fc = tc.function_call || tc.function || {};
              const idx = tc.index != null ? tc.index : i;
              const fn = { arguments: fc.arguments || "" };
              if (!seenToolIndex.has(String(idx))) {
                seenToolIndex.add(String(idx));
                fn.name = fc.name || "";
              }
              return { index: idx, id: tc.id, type: "function", function: fn };
            });
          }
          if (Object.keys(delta).length) {
            if (util.hasConsumableDelta(delta)) produced = true;
            emit({ type: "delta", delta });
          }
        } else if (ev === "token_usage") {
          // usage 透传完整对象（实测：含 reasoning_tokens / credit 等扩展字段），缺总数本地补
          const usage = {
            prompt_tokens: Number(data.prompt_tokens ?? data.prompt ?? 0) || 0,
            completion_tokens: Number(data.completion_tokens ?? data.completion ?? 0) || 0,
            total_tokens: Number(data.total_tokens ?? data.total ?? 0) || 0,
          };
          for (const [k, v] of Object.entries(data)) {
            if (typeof v === "number" && !(k in usage)) usage[k] = v;
          }
          if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
          emit({ type: "usage", usage });
        } else if (ev === "done" || ev === "turn_completion") {
          emit({ type: "finish", reason: data.finish_reason || data.finishReason || "stop" });
        } else if (ev === "error") {
          // 1005 = 积分不足；4008 = 限流；4001 = 模型在当前 function 通道不存在
          sawError = true;
          const code = Number(data.code) || 0;
          if (code === 1005) result.planLimit = true;
          const msgText = String(data.message || data.msg || "");
          const status = code === 1005 ? 402
            : util.isInputTooLargeMsg(msgText) ? 413
            : code === 4008 ? 429
            : code === 4001 ? 404
            : 502;
          emit({ type: "error", status, code, message: msgText || `上游错误 ${code}` });
        }
        // metadata / timing_cost / extra_info 忽略
      });
    } finally {
      cancelTimer();
    }
    // 空流判定（与 zcode 同构，issue #73 同类问题）：两种形态都算失败——
    //   ① 上游接受请求（HTTP 200）却一个 SSE 事件都没发（settled=false）；
    //   ② 有事件但没产出任何「客户端可消费」的内容（produced=false，如只有
    //      metadata/timing/usage 帧，或空占位帧）。
    // 此前这两种情况都照样 return result（status:200/planLimit:false），于是 server.cjs 记为
    // 200 成功（0 token）、applyCool 从不调用、账号不冷却且 serverFails 不递增，号池一直死磕该号。
    // 抛错后归入 classifyUpstream 的 server 类（502），noteServerError 连续 3 次熔断才真正生效。
    // status:502 且无 network 标记 → chat() 的 catch 直接上抛，不会去试镜像 URL（不产生双倍失败）。
    // 判据用 util.hasConsumableDelta（与 server.cjs 的 sentDelta 同源），空名空参占位帧不算产出。
    // ⚠ 必须让位于「上游已明确报错」：
    //   · planLimit：额度耗尽（1005/402/欠费文案）→ server.cjs 走 coolAccount("credit") → exhausted
    //     到次日 04:00，比「服务端异常」更强，不能被空流判定抢先降级成 30 分钟冷却；
    //   · sawError：上游已给出具体错误事件（如 4001 模型配置为空、4008 限流）→ 必须交由
    //     classifyUpstream 按其 code 分类（4001 属 model_config **不罚号**）。若被空流判定抢先
    //     抛 502，这些「有 error 事件但无正文」的响应会被误归为 server 类而罚号——
    //     实测会污染后续 server 熔断用例的计数（proxy-smoke 10.4b 场景）。
    if (!result.planLimit && !sawError && (!settled || !produced)) {
      throw Object.assign(new Error(settled
        ? "上游返回了事件但没有任何可用内容（空响应，通常为余额耗尽/账号被限）"
        : "上游接受了请求但未返回任何事件（空流，通常为余额耗尽/账号被限）"), {
        status: 502,
        emptyStream: true,
      });
    }
    return result;
  },

  /**
   * 额度查询：CN 现行口径是 v2 pay 接口（v1 兜底），空体请求（实测）；
   * 余额 = 全部订阅包 (credits_limit - usage.credits_amount) 求和（老实现只取单一档位包，口径错）。
   * 实测关键：pay/ug 域对部分账号（scope=marscode 等）整体拒绝，HTTP 401 + code 1001，
   * 但同一 token 在 GetUserInfo/对话域完全正常 —— 这是「积分服务不开放」，不是凭证失效，
   * 返回 unavailable 而不是 authError，避免把好号打成 relogin
   */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const headers = this.ugHeaders(account, secrets);
    // 3.4.38 客户端：body 带 require_usage:true + req_source:1（IDE）
    const body = JSON.stringify({ require_usage: true, req_source: 1 });
    let lastErr = "";
    for (const base of candidateOrigins(c)) {
      for (const path of ["/trae/api/v2/pay/ide_user_ent_usage", "/trae/api/v1/pay/ide_user_ent_usage"]) {
        const r = await httpJson(base + path, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
        const code = Number((r.data && r.data.code) || 0);
        if ((r.status === 401 || r.status === 403) && code === 1001) {
          return { credits: 0, unavailable: true, message: "积分服务未对该账号开放（官方接口 code 1001）" };
        }
        if (r.status === 401) return { authError: true };
        if (!r.ok || !r.data) {
          lastErr = `HTTP ${r.status}${r.message ? ` ${r.message}` : ""}`;
          continue;
        }
        const packs = findList(r.data, "user_entitlement_pack_list") || [];
        if (packs.length) {
          const t = traeCredits(packs);
          // 守卫从 `credits > 0` 换成 `packages.length`：不限量账号的 credits 是 -1，沿用旧守卫
          // 会掉进下面「退回旧档位口径」，把刚解析出来的包整个扔掉——正是本条要修的那个丢失。
          if (t.packages.length) return t;
          // 三条过滤把全部包都滤掉 / 新版字段缺失时，退回旧档位口径（单一包 remain）
          const best = pickEntitlementPack(packs);
          if (best.credits > 0) return { credits: best.credits, expiresAt: best.expiresAt };
          return { credits: 0, expiresAt: t.expiresAt };
        }
        lastErr = "上游未返回订阅包";
      }
    }
    throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
  },

  /** 签到状态：3.4.38 客户端固定 POST + Cloud-IDE-JWT + 设备头 + body {req_source:1}；
   *  旧版 GET+did 仅作兜底；code 1001 = 签到服务对该账号不开放 */
  async checkinStatus(account, secrets) {
    const c = this.cfg();
    const gen = checkinDeviceGeneration(account);
    const { deviceId } = deviceIds(account, gen);
    const base = c.checkinBase || "https://api.trae.cn";
    const tries = [
      {
        url: `${base}/trae/api/v2/ug/checkin_credits/status`,
        method: "POST",
        headers: this.ugHeaders(account, secrets, gen),
        body: JSON.stringify({ req_source: 1 }),
      },
      {
        url: `${base}/trae/api/v2/ug/checkin_credits/status?did=${encodeURIComponent(deviceId)}`,
        method: "GET",
        headers: {
          authorization: `Bearer ${secrets.token}`,
          origin: "https://www.trae.cn",
          referer: "https://www.trae.cn/",
          "x-app-type": "trae",
          "x-device-id": deviceId,
          "x-user-region": "CN",
        },
      },
    ];
    let lastMsg = "";
    for (const t of tries) {
      const opts = { method: t.method, headers: { "content-type": "application/json", accept: "application/json", ...t.headers } };
      if (t.body) opts.body = t.body;
      const r = await httpJson(t.url, opts).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && r.data.message) || r.message || "");
      if (code === 1001) return { ok: true, unavailable: true, checkedIn: false, message: "签到服务未对该账号开放（官方接口 code 1001）" };
      if (code !== 0 && code !== 200) {
        lastMsg = msg || `HTTP ${r.status}`;
        continue;
      }
      if (!r.ok || !r.data) {
        lastMsg = `HTTP ${r.status}`;
        continue;
      }
      return {
        ok: true,
        checkedIn: !!(r.data.checked_in ?? r.data.checkedIn),
        enable: !!(r.data.enable),
        credits: Number((r.data.credits ?? r.data.total_credits) || 0),
        consecutiveDays: Number((r.data.consecutive_days ?? r.data.consecutiveDays) || 0),
        creditsEarnedToday: Number((r.data.credits_earned_today ?? r.data.creditsEarnedToday) || 0),
        checkinDate: String(r.data.checkin_date ?? r.data.checkinDate ?? ""),
        message: r.data.checked_in ? `今日已签到 · 共 ${r.data.credits ?? 0} 积分` : "今日未签到",
      };
    }
    return { ok: false, message: lastMsg || "查询签到状态失败" };
  },

  /** 签到领取：3.4.38 客户端固定 POST + Cloud-IDE-JWT + 设备头 + body {req_source:1}；
   *  code 1001 = 服务不开放；「已签到」文案 = 幂等成功；9074 = 设备级限流（调用方换设备号重试）。
   *  上游可能「接口 code 0 但静默丢单、状态晚 ~20 秒才翻转」（参考 trae2api-hub 的 claim_checkin）：
   *  领取后回查状态，未翻成已签到就隔一会儿再领一次（最多 2 次），以状态为准不把 200 当成功。 */
  async checkin(account, secrets) {
    const c = this.cfg();
    const base = c.checkinBase || "https://api.trae.cn";
    // 先看状态：已签到直接幂等返回，避免重复领取
    const before = await this.checkinStatus(account, secrets);
    if (before.ok && before.checkedIn === true) {
      return { ok: true, already: true, message: before.message || "今日已签到", status: before };
    }
    const tryClaim = () =>
      httpJson(`${base}/trae/api/v2/ug/checkin_credits/claim`, {
        method: "POST",
        headers: this.ugHeaders(account, secrets, checkinDeviceGeneration(account)),
        body: JSON.stringify({ req_source: 1 }),
      }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    let r = null;
    let st = null;
    // 最多 2 次领取：第一次未确认到账时等 20s（可用 proxy.checkinConfirmDelayMs 调整）再领一次
    const delayMs = Math.max(0, Number(proxyConfig().checkinConfirmDelayMs || 20000));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise((res) => setTimeout(res, delayMs));
      r = await tryClaim();
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && r.data.message) || r.message || "");
      if (code === 1001) return { ok: true, unavailable: true, code, message: "签到服务未对该账号开放（官方接口 code 1001）" };
      if (code !== 0 && code !== 200) {
        const already = /已签到|已经签到|already/i.test(msg);
        if (already) return { ok: true, already: true, code, message: msg || "今日已签到" };
        // 非幂等失败：不重试（重试也是同样错误），直接返回
        return { ok: false, code, message: msg || `签到失败 HTTP ${r.status}` };
      }
      if (!r.ok || !r.data) return { ok: false, code, message: msg || `签到失败 HTTP ${r.status}` };
      // 领取后回查状态：没有翻成 checkedIn 就是极可能被静默丢单 → 再领一次
      st = await this.checkinStatus(account, secrets);
      if (st.ok && st.checkedIn === true) {
        const earned = Math.max(0, (Number(st.credits) || 0) - (Number(before.credits) || 0));
        return {
          ok: true,
          already: false,
          message: r.data.message || (earned > 0 ? `签到成功（+${earned}）` : "签到成功"),
          status: st,
          earned,
        };
      }
    }
    // 领了两次状态仍未翻转：不把接口 200 当成功（否则当天被标记已签、积分却没到账）
    return {
      ok: false,
      code: 0,
      message: "签到接口返回成功但服务端状态未翻转（可能被上游静默丢单）",
      status: st && st.ok ? st : null,
    };
  },

  /** 9074 设备级限流：递增设备号代数并返回新代数，调用方据此重发一次 */
  rotateCheckinDevice(account) {
    return checkinDeviceGeneration(account) + 1;
  },

  /**
   * Token 刷新：ExchangeToken（ClientID + RefreshToken + ClientSecret "-"，UserID 与 x-cloudide-token 留空）。
   * 上游多域时依次尝试，避免某个域被墙/维护就整条链路失效；
   * extraOrigins（OAuth 回调 loginHost 的 origin）排最前——官方回调会指定换令牌的域
   */
  async refreshToken(account, secrets, extraOrigins) {
    const c = this.cfg();
    if (!secrets.refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或粘贴" };
    const startRefresh = String(secrets.refreshToken || "");
    const headers = { "content-type": "application/json", "user-agent": c.userAgent, "x-cloudide-token": "" };
    const body = JSON.stringify({ ClientID: c.clientId, RefreshToken: startRefresh, ClientSecret: "-", UserID: "" });
    const bases = candidateOrigins(c);
    const candidates = [
      ...(Array.isArray(extraOrigins) ? extraOrigins.filter((x) => x && !bases.includes(x)) : []),
      ...bases,
    ];
    let lastErr = "";
    for (const base of candidates) {
      const r = await httpJson(`${base}/cloudide/api/v3/trae/oauth/ExchangeToken`, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      // 响应嵌套 Result.Token / Result.RefreshToken（实测），兼容扁平字段
      const d = (r.data && (r.data.Result || r.data.result || r.data.data || r.data)) || null;
      const rawToken = d && (d.Token || d.access_token || d.accessToken);
      if (r.ok && rawToken) {
        const token = String(rawToken).replace(/^Cloud-IDE-JWT\s+/i, "");
        const newRefresh = d.RefreshToken || d.refresh_token || d.refreshToken;
        // 刷新期间账号可能已被其它进程轮换：返回库里的最新凭证，避免旧结果覆盖
        try {
          const cur = account && account.id ? store.getAccount(account.id) : null;
          const curSecrets = cur ? store.accountSecrets(cur) : null;
          if (curSecrets && curSecrets.refreshToken && curSecrets.refreshToken !== startRefresh && curSecrets.token) {
            return { ok: true, token: curSecrets.token, refreshToken: curSecrets.refreshToken, stale: true };
          }
        } catch { /* 读取失败按可写处理 */ }
        return {
          ok: true,
          token,
          refreshToken: newRefresh ? String(newRefresh) : startRefresh,
        };
      }
      const errMsg = r.data && (r.data.ResponseMetadata && r.data.ResponseMetadata.Error && r.data.ResponseMetadata.Error.Message);
      lastErr = errMsg || (r.data && (r.data.message || r.data.msg)) || r.message || `刷新失败 HTTP ${r.status}`;
    }
    return { ok: false, message: lastErr };
  },

  /** 用户信息（OAuth 回调后补全 uid/昵称） */
  async userInfo(token) {
    const c = this.cfg();
    const r = await httpJson(c.userInfoUrl, {
      method: "POST",
      headers: { "content-type": "application/json", "authorization": `Cloud-IDE-JWT ${token}`, "x-cloudide-token": token, "user-agent": c.userAgent },
      body: JSON.stringify({ ReqSource: "IDE", IDEVersion: c.ideVersion, GetUIDFusionInfo: true }),
    });
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.id || d.user_id || d.uid || util.jwtDecode(token).uid || ""),
        name: String(d.name || d.nickname || d.user_name || ""),
      };
    }
    const dec = util.jwtDecode(token);
    return { uid: dec.uid, name: "" };
  },
};

// ===== WorkBuddy CN / AI 双实例（共享适配器核心） =====

/**
 * 计费响应 → { credits, expiresAt }。
 * 个人口径 get-user-resource 把额度拆成 Response.Data.Accounts[] 多个套餐包，
 * 正确余额 = 全部包的剩余求和（老实现只取第一个包，实测 CN 981 vs 129、AI 588 vs 527）。
 * 企业口径 get-enterprise-user-usage 返回 limit_num / used_num 一套（无 Accounts）。
 * credits = -1 表示企业无限额度哨兵（调用方与 UI 识别，不参与求和）。
 */
function parseWbResource(data, isEnterprise) {
  if (isEnterprise) {
    // 企业端点两层 data 都可能（data.data / data 直接挂字段），宽容取
    const d = (data && (data.data || data)) || data;
    const limit = Number(util.dig(d, /^limit_num$|^limitnum$/i));
    if (!Number.isFinite(limit)) return null;
    const used = Number(util.dig(d, /^used_num$|^usednum$|^credit$/i)) || 0;
    return {
      credits: limit < 0 ? -1 : Math.max(limit - used, 0),
      expiresAt: util.toMs(util.dig(d, /cycle_end_time|cycle_reset_time|end_time|expire/i)),
    };
  }
  const accounts = findList(data, "Accounts") || [];
  if (!accounts.length) return null;
  let remain = 0;
  let used = 0;
  let size = 0;
  let earliestEnd = 0;
  const packages = [];
  const seen = new Set();
  const num = (a, re) => Number(util.dig(a, re)) || 0;
  for (const a of accounts) {
    // 单包口径对齐客户端 resolvePackageCapacity：先看固定容量（CapacitySizePrecise），
    // 缺失再退 Cycle 期容量；剩余钳在 [0, 总量]，已用取 max(总量-剩余, 上游已用值)
    const capSize = num(a, /^CapacitySize(Precise)?$/i);
    const cycSize = num(a, /^CycleCapacitySize(Precise)?$/i);
    let r, u, s;
    if (capSize > 0) {
      r = num(a, /^CapacityRemain(Precise)?$/i);
      s = capSize;
      r = Math.max(0, Math.min(r, s));
      u = Math.max(s - r, num(a, /^CapacityUsed(Precise)?$/i));
    } else {
      r = num(a, /^CycleCapacityRemain(Precise)?$/i);
      s = cycSize;
      r = Math.max(0, Math.min(r, s));
      u = Math.max(s - r, num(a, /^CycleCapacityUsed(Precise)?$/i));
    }
    // 到期口径对齐客户端 toExpiredCreditPackage：DeductionEndTime → ExpiredTime → CycleEndTime → …
    const end = util.toMs(util.dig(a, /^DeductionEndTime$|^ExpiredTime$|^CycleEndTime$|^CycleResetTime$|^PackageEndTime$/i));
    // 按 ResourceId（缺省退 PackageCode+到期）去重：新版 paid/free 两路合并可能含同一资源
    const rid = String(util.dig(a, /^ResourceId$/i) || "");
    const dedupKey = rid || `${util.dig(a, /^PackageCode$|^SubProductCode$|^ProductCode$/i) || ""}|${end}`;
    if (rid || end) {
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
    }
    remain += r;
    used += u;
    size += s;
    // 只取未来的到期时间：响应里混着已过期的历史包（Status=3），取其到期会把账号误判成「余额已到期」
    if (end && end > Date.now() && (!earliestEnd || end < earliestEnd)) earliestEnd = end;
    // 逐包明细：上面三个数（r/u/s）与到期本来就是**按包**算出来的，此前只在 return 里被折成
    // 账号级两个标量。per-pack 的到期刻意不做「只取未来」过滤——已过期的包正是要在日历里看得见。
    packages.push({
      code: String(util.dig(a, /^PackageCode$|^SubProductCode$|^ProductCode$/i) || `pack${packages.length}`).slice(0, 128),
      name: String(util.dig(a, /^PackageName$|^SubProductName$|^ProductName$/i) || "资源包").slice(0, 128),
      total: s,
      used: u,
      remaining: r,
      expiresAt: end,
    });
  }
  // TotalDosage 作 size 下限（已消耗的总量不该小于套餐总量）
  const dosage = Number(util.dig(data, /^TotalDosage$/i)) || 0;
  if (dosage > size) {
    size = dosage;
    if (size - remain > used) used = size - remain;
  } else if (size > 0 && size - remain > used) {
    used = size - remain;
  }
  return { credits: Math.max(remain, 0), expiresAt: earliestEnd, packages };
}

/** 官方客户端会话头族（ChatMeta 实证：后台按 X-Conversation-Request-ID 聚合请求，
 *  一次 user send 内的所有重试/换号必须复用同一个 ID）。meta 由 server 在轮转循环外生成一次，
 *  循环内换号沿用同值；B3 规范只认 16/32 hex TraceId，入站透传值非法时回落消息级 ID */
function wbConversationHeaders(body, meta) {
  const hex32 = () => crypto.randomBytes(16).toString("hex");
  const hex16 = () => crypto.randomBytes(8).toString("hex");
  const fromMeta = meta && typeof meta.conversationRequestId === "string" && /^[0-9a-fA-F]{16}([0-9a-fA-F]{16})?$/.test(meta.conversationRequestId)
    ? meta.conversationRequestId
    : "";
  const convReqId = fromMeta || hex32();
  // 对齐 5.13.2 applyGatewayHeaders：消息/请求 ID 用标准 UUID，trace 头独立随机（不再复用对话 ID）
  const traceId = hex32();
  const spanId = hex16();
  const parentSpanId = hex16();
  const h = {
    "x-conversation-request-id": convReqId, // 对话轮聚合主键，必发
    "x-conversation-message-id": crypto.randomUUID(),
    "x-request-id": crypto.randomUUID(),
    "x-b3-traceid": traceId,
    "x-b3-parentspanid": parentSpanId,
    "x-b3-spanid": spanId,
    "x-b3-sampled": "1",
    "traceparent": `00-${traceId}-${spanId}-01`,
    "b3": `${traceId}-${spanId}-1-${parentSpanId}`,
    "x-trace-id": traceId,
  };
  // acp-connection-id 只透传客户端入站值（meta），没有就不伪造
  if (meta && typeof meta.acpConnectionId === "string" && meta.acpConnectionId) h["acp-connection-id"] = meta.acpConnectionId;
  // X-Conversation-ID 透传客户端原值优先，没给就不伪造
  const convId = body && (body.conversation_id || body.conversationId);
  if (typeof convId === "string" && convId) h["x-conversation-id"] = convId;
  return h;
}

/** WorkBuddy 账号级风控拦截识别：HTTP 403 + code 11140「request illegal」。
 *  上游把它的 displayMsg 伪装成内容审核（「内容未通过安全审核，请调整后重试」），实测与提问内容、
 *  请求头、UA、x-domain 全都无关：同一 body 换个账号立刻 200，同一账号换任何 body 仍 403；
 *  同账号的目录（/v3/config）与计费端点也照常 200——是账号在「模型调用」这一面上的风控状态，
 *  不是请求指纹问题，更不是提问内容问题。原样透传会把用户引到「改提问」这条死路上。
 *  双通道判定：HTTP 路径从 body 文本认码，流内 error 事件走 code 字段（与 11128 同口径）。 */
function isWbAccountBlocked(e) {
  if (!e) return false;
  if (Number(e.code) === 11140) return true;
  const s = String(e.body || e.message || "");
  return /\b11140\b/.test(s) || /request illegal/i.test(s);
}

/** 小浣熊账号级模型调用拒绝识别：HTTP 403 + code 200114「当前请求无权访问模型服务」。
 *  2026-12-26 实测：同一批 4 个账号（轮换前排在池首）对全部模型都返回 200114，但余额查询
 *  与登录刷新照常 200——是账号在「模型调用」这一面上的权益/风控状态，与模型名、提问内容、
 *  请求指纹都无关。原样透传会让人以为模型写错或去改提问；双通道判定：HTTP 误码走 body 文本，
 *  流内 error 事件走 code 字段（与 11-128 / 11140 同口径）。 */
function isRaccoonAccountBlocked(e) {
  if (!e) return false;
  if (Number(e.code) === 200114) return true;
  const s = String(e.body || e.message || "");
  return /\b200114\b/.test(s) || /无权访问模型服务/.test(s);
}

/** X-Device-Token 文件兜底（≤1KB、5min 缓存） */
let deviceTokenCache = { at: 0, value: "" };
function readDeviceTokenFile() {
  if (deviceTokenCache.at && Date.now() - deviceTokenCache.at < 5 * 60000) return deviceTokenCache.value;
  try {
    const raw = require("node:fs").readFileSync(require("node:path").join(store.proxyDir(), "device_token.txt"), "utf8");
    deviceTokenCache.value = String(raw).trim().slice(0, 1024);
  } catch {
    deviceTokenCache.value = "";
  }
  deviceTokenCache.at = Date.now();
  return deviceTokenCache.value;
}

/** WorkBuddy 第一方请求通用身份头（5.13.2 client-identity.js）：发往官方域的每个请求
 *  自动附 X-Client-Version / X-Client-Platform / X-Client-Product */
function wbClientIdentityHeaders(c) {
  return {
    "x-client-version": c.clientVersion,
    "x-client-platform": c.clientPlatform || "windows",
    "x-client-product": c.clientProduct || "WorkBuddy",
  };
}

/** WorkBuddy 设备令牌（账号 > 规则 > 文件兜底），空则不注入 */
function wbDeviceToken(account, c) {
  return (account && account.deviceToken) || (c && c.deviceToken) || readDeviceTokenFile() || "";
}

/** 32 位无连字符 hex 请求 ID（客户端 injectRequestIdHeader 口径） */
function wbRequestId() {
  return crypto.randomUUID().replace(/-/g, "");
}

/** billing/auth 类 401 的上游原文摘要（HTTP 状态 + 业务码 + 文案）：判「需重登」时透传给账号错误信息。
 *  旧版只记固定文案「凭证失效」，上游 12153/revoked 这类定性证据被吞掉，掉号永远定不了案（2026-12 排障实证）。 */
function wbAuthErr(r) {
  const msg = String((r && r.data && (r.data.message || r.data.msg)) || (r && r.message) || "");
  const code = r && r.data && r.data.code != null ? ` code=${r.data.code}` : "";
  // 无应用层 JSON 时（实测 WorkBuddy 入口网关层的 401 是 HTML 错误页/空体），附正文开头摘要作「哪一层拒的」判据
  const raw = code || msg ? "" : String((r && r.text) || "").replace(/\s+/g, " ").trim().slice(0, 120);
  return `上游 HTTP ${Number(r && r.status) || 0}${code}${msg ? ` · ${msg}` : raw ? ` · ${raw}` : ""}`;
}

// 新版个人余额三端点（5.13.2）的包代码清单：与官方客户端 getPersonalUsage 的 paid/free 分页参数一致
const WB_PAID_PACKAGE_CODES = [
  "TCACA_code_002_AkiJS3ZHF5", "TCACA_code_005_maRGyrHhw1", "TCACA_code_003_FAnt7lcmRT",
  "TCACA_code_023_4xbGhMrE6q", "TCACA_code_026_BaESVICNoi", "TCACA_code_027_0FCGVA6vSa",
  "TCACA_code_043_6oIkxT7Z0S", "TCACA_code_009_0XmEQc2xOf", "TCACA_code_038_OhvqZtiPKr",
  "TCACA_code_036_lupO5WgNdG",
];
const WB_FREE_PACKAGE_CODES = [
  "TCACA_code_001_PqouKr6QWV", "TCACA_code_008_cfWoLwvjU4", "TCACA_code_035_ArVxJcGDsm",
  "TCACA_code_006_DbXS0lrypC", "TCACA_code_039_KRcQj7wUat", "TCACA_code_040_mi9rCYg46x",
  "TCACA_code_007_nzdH5h4Nl0", "TCACA_code_028_NtpWi0jzXs", "TCACA_code_037_WxOD3MpI2o",
  "TCACA_code_029_6wCGEWquYy", "TCACA_code_030_BjSt89qTvr",
];

/** get-user-resource-summary → { credits, expiresAt, packages }（新版个人余额聚合口径，
 *  字段为 CycleTotalCapacity/CycleRemainCapacity；仅在 paid/free 包明细两路都失败时兜底） */
function parseWbSummary(data) {
  const d = (data && (data.data || data)) || null;
  // 空包列表不作为兜底结果：上游返回空包不等于余额为 0，交给上层回退/报错，避免把好号误写成 0
  if (!d || !Array.isArray(d.Packages) || !d.Packages.length) return null;
  let remain = 0;
  let used = 0;
  const packages = [];
  for (const p of d.Packages) {
    const s = Number(p.CycleTotalCapacity) || 0;
    const r = Math.max(Number(p.CycleRemainCapacity) || 0, 0);
    const u = Number(p.CycleUsedCapacity) || Math.max(s - r, 0);
    remain += r;
    used += u;
    packages.push({
      code: String(p.PackageCode || `pack${packages.length}`).slice(0, 128),
      name: String(p.PackageName || "资源包").slice(0, 128),
      total: Math.max(s, 0),
      used: Math.max(u, 0),
      remaining: r,
      expiresAt: 0,
    });
  }
  return { credits: remain, expiresAt: 0, packages };
}

/** v3/config 里「本账号能用哪些模型」的名单（data.agents 中 name=cli 的 models 数组），
 *  与官方客户端下拉同一份数据——纯服务端下发，不读本机客户端文件，远程实例同样可用。
 *  全量 models 是全平台模型字典，账号实际能选的只是其中这个子集；不按名单收窄，
 *  网关下拉会列出企业自建、已停用、视频生成等客户端根本不给选的模型。
 *  同名多档（hy4flash-free / hy4flash 都叫「Hy4 flash」）客户端只显示一个：
 *  保留名单里先出现的，后出现的若是免费档（credits 0）则改用免费档。
 *  名单缺失/为空返回 null，调用方回退全量目录。 */
function pickCliWhitelist(v3, models) {
  const body = v3 && v3.ok && v3.data;
  const agents = body && body.data && Array.isArray(body.data.agents) ? body.data.agents : null;
  if (!agents) return null;
  const cli = agents.find((a) => a && String(a.name || "").toLowerCase() === "cli") || agents.find((a) => a && Array.isArray(a.models) && a.models.length);
  const order = cli && Array.isArray(cli.models) ? cli.models.map(String).filter(Boolean) : null;
  if (!order || !order.length) return null;
  const byId = new Map(models.map((m) => [String(m.id).toLowerCase(), m]));
  const out = [];
  const at = new Map(); // 同名模型 → out 下标
  for (const id of order) {
    if (id.toLowerCase() === "auto") continue; // 界面上「自动」是独立开关，不在模型下拉里
    const m = byId.get(id.toLowerCase());
    if (!m) continue;
    const nameKey = String(m.name || m.id).toLowerCase();
    const i = at.get(nameKey);
    if (i == null) {
      at.set(nameKey, out.length);
      out.push(m);
    } else if (m.rate === 0 && out[i].rate !== 0) {
      out[i] = m; // 同名多档优先免费档（客户端下拉显示的也是免费那个）
    }
  }
  return out.length ? out : null;
}

function makeWorkBuddy(channelId) {
  return {
    id: channelId,

    cfg() {
      return rules.get("headers.json")[channelId];
    },

    models() {
      return [...catalogMap(channelId).values()].map((m) => String(m.id));
    },

    /** 拉取官方模型目录：v3/config 主路（三段式 CLI UA 否则 400 code 12403；含倍率 credits/能力/上下文）
     *  + console models 备路，两路结果按 id 合并、v3 权威；非对话模型（nes-/completion-/maxOutput≤256/文生图）剔除 */
    async fetchModels(account, secrets) {
      const c = this.cfg();
      const baseHeaders = this.headers(account, secrets);
      const parseRate = (v) => {
        const m = /([0-9]+(?:\.[0-9]+)?)/.exec(String(v ?? ""));
        return m ? Number(m[1]) : null;
      };
      const shape = (it) => {
        if (!it || typeof it !== "object") return null;
        const id = it.id || it.model || it.name;
        if (typeof id !== "string" || !id) return null;
        if (/^(nes-|completion-|codewise-)/i.test(id)) return null;
        const tags = Array.isArray(it.tags) ? it.tags.map(String) : [];
        const maxOut = Number(it.maxOutputTokens ?? it.max_output_tokens) || 0;
        if (maxOut && maxOut <= 256) return null;
        if (tags.some((t) => /text-to-image|image-gen|embedding/i.test(t))) return null;
        return {
          id,
          name: String(it.name || it.display_name || id),
          rate: parseRate(it.credits),
          capabilities: (() => {
            // 官方字段优先；缺失时退回通用嗅探（不写 false，避免把"未声明"当"不支持"）
            const explicit = it.supportsImages ?? it.supports_images;
            const img = typeof explicit === "boolean" ? explicit : sniffImages(it);
            const base = {
              reasoning: !!(it.supportsReasoning ?? it.supports_reasoning),
              tools: !!(it.supportsToolCall ?? it.supports_tool_call),
            };
            return capsWithImages(img, base);
          })(),
          // reasoning 元数据（effort 降级原料）：supportedEfforts/defaultEffort 必须随目录落盘，
          // 否则 deepseek 系 reasoning_effort 档位无法按模型收敛，只认 high 的模型请求 low 会 400
          reasoning: it.reasoning && typeof it.reasoning === "object"
            ? {
                effort: it.reasoning.effort ?? null,
                defaultEffort: String(it.reasoning.defaultEffort ?? it.reasoning.default_effort ?? ""),
                supportedEfforts: Array.isArray(it.reasoning.supportedEfforts ?? it.reasoning.supported_efforts)
                  ? (it.reasoning.supportedEfforts ?? it.reasoning.supported_efforts).map(String)
                  : [],
              }
            : null,
          contextLength: Number(it.maxInputTokens ?? it.max_input_tokens ?? it.context_length) || 0,
          maxOutputTokens: maxOut,
        };
      };
      const merged = new Map();
      const ingest = (data, authoritative) => {
        const list = findList(data, "models", 0);
        if (!Array.isArray(list)) return;
        for (const raw of list) {
          const m = shape(raw);
          if (!m) continue;
          const key = m.id.toLowerCase();
          if (!merged.has(key) || authoritative) merged.set(key, m);
        }
      };
      // 国内版 5.13.2：目录请求只带通用身份头（三段式 UA + X-Product + X-Client-* + 设备令牌），
      // 不再带 chat 专属头与 x-codebuddy-request；国际版保持旧头组不动
      const catalogHeaders = (ua) => {
        const h = {
          accept: "application/json",
          "user-agent": ua,
          authorization: `Bearer ${secrets.token}`,
          "x-product": c.deploymentType || "SaaS",
          ...wbClientIdentityHeaders(c),
        };
        if (account && account.uid) h["x-user-id"] = account.uid;
        if (account && account.enterpriseId) {
          h["x-enterprise-id"] = account.enterpriseId;
          h["x-tenant-id"] = account.enterpriseId;
        }
        if (account && account.domain) h["x-domain"] = account.domain;
        const devToken = wbDeviceToken(account, c);
        if (devToken) h["x-device-token"] = devToken;
        return h;
      };
      const [alt, v3] = await Promise.all([
        httpJson(c.modelsUrl, { method: "GET", headers: channelId === "workbuddy" ? catalogHeaders(c.userAgent) : baseHeaders })
          .catch(() => ({ ok: false, status: 0 })),
        httpJson(c.modelsV3Url, {
          method: "GET",
          headers: channelId === "workbuddy"
            ? catalogHeaders(c.catalogUA || c.userAgent)
            : { ...baseHeaders, "user-agent": c.catalogUA || baseHeaders["user-agent"], "x-codebuddy-request": "1" },
        }).catch(() => ({ ok: false, status: 0 })),
      ]);
      if (alt.ok && alt.data) ingest(alt.data, false); // 备路先入
      if (v3.ok && v3.data) ingest(v3.data, true); // 主路权威覆盖
      let models = [...merged.values()];
      if (!models.length) {
        return { ok: false, message: `目录拉取失败（v3 HTTP ${v3.status || 0} / console HTTP ${alt.status || 0}）` };
      }
      // 按账号可用名单收窄（与官方客户端下拉同一份数据）；名单缺失时保持全量，避免上游结构变动把目录拉空
      models = pickCliWhitelist(v3, models) || models;
      return { ok: true, models };
    },

    /** chat 出站头组：国内版逐字段对齐官方 WorkBuddy 5.13.2 桌面端（server.js
     *  buildVlmGatewayHeaders + applyGatewayHeaders + applyTraceHeaders + client-identity）：
     *  ① 三段式 UA（WorkBuddy/ver WorkBuddy/ver CLI/ver）与 X-IDE-Version = 客户端版本；
     *  ② X-Agent-Intent: craft / X-Agent-Purpose: conversation / X-Private-Data: true；
     *  ③ X-Product = 部署形态（deploymentType = SaaS，不再发 WorkBuddy）；
     *  ④ X-Client-Version/Platform/Product 客户端身份头（每个第一方请求自动附带）；
     *  ⑤ 不再发 X-Machine-ID/X-Session-ID/Origin/Referer/X-No-* 占位（新版客户端不发）。
     *  国际版（workbuddy_ai）本机未装客户端、未实证，保持原头组不动。
     *  红线：chat 请求绝不携带 X-Refresh-Token（仅允许出现在刷新端点） */
    headers(account, secrets) {
      const c = this.cfg();
      const ideName = c.ideName || "WorkBuddy";
      if (channelId !== "workbuddy") {
        const origin = c.origin || "https://www.workbuddy.ai";
        const h = {
          "content-type": "application/json",
          "accept": "application/json, text/event-stream",
          "accept-language": "en-US",
          "user-agent": c.userAgent,
          "origin": origin,
          "referer": origin + "/",
          "x-requested-with": "XMLHttpRequest",
          "x-codebuddy-request": "1",
          "authorization": `Bearer ${secrets.token}`,
          "x-agent-purpose": "conversation",
          "x-ide-name": ideName,
          "x-ide-type": ideName,
          "x-ide-version": c.clientVersion || "5.8.4",
          "x-product": ideName,
        };
        const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
        if (account && account.uid) {
          h["x-user-id"] = account.uid;
          const stable = (purpose) => crypto.createHash("sha256").update(`agenthub:${purpose}:${account.uid}`).digest("hex").slice(0, 36);
          h["x-machine-id"] = stable("machine");
          h["x-session-id"] = stable("session");
        } else {
          h["x-no-user-id"] = "1";
        }
        if (devToken) h["x-device-token"] = devToken;
        // 国际版个人号无企业 ID：显式声明 + 国际版域（对齐官方国际客户端形态）
        h["x-no-enterprise-id"] = "1";
        h["x-domain"] = "www.workbuddy.ai";
        return h;
      }
      const h = {
        "content-type": "application/json",
        "accept": "application/json",
        "user-agent": c.userAgent,
        "x-requested-with": "XMLHttpRequest",
        "x-codebuddy-request": "1",
        "authorization": `Bearer ${secrets.token}`,
        "x-agent-intent": "craft",
        "x-agent-purpose": "conversation",
        "x-ide-name": ideName,
        "x-ide-type": ideName,
        "x-ide-version": c.clientVersion || "5.13.2",
        "x-private-data": "true",
        "x-product": c.deploymentType || "SaaS",
        ...wbClientIdentityHeaders(c),
      };
      if (account && account.uid) h["x-user-id"] = account.uid;
      if (account && account.enterpriseId) {
        h["x-enterprise-id"] = account.enterpriseId;
        h["x-tenant-id"] = account.enterpriseId;
      }
      if (account && account.domain) h["x-domain"] = account.domain;
      const devToken = wbDeviceToken(account, c);
      if (devToken) h["x-device-token"] = devToken;
      return h;
    },

    /** billing 域请求头（余额/签到/上报）：国内版 5.13.2 的 buildHeaders + buildCheckinHeaders：
     *  Accept/Authorization/Content-Type/X-User-Id/[X-Enterprise-Id,X-Tenant-Id]/[X-Domain]，
     *  加 X-Client-* 与 X-Device-Token；签到 UA 用完整 Electron UA（5.12.0 起），不再带
     *  x-codebuddy-request / accept-language。国际版保持旧头组不动。 */
    billingHeaders(account, secrets) {
      const c = this.cfg();
      if (channelId !== "workbuddy") {
        const h = {
          "content-type": "application/json",
          "accept": "application/json",
          "accept-language": "en-US",
          "user-agent": c.billingUA || `WorkBuddy/${c.clientVersion || "5.8.4"}`,
          "x-codebuddy-request": "1",
          "authorization": `Bearer ${secrets.token}`,
        };
        if (account.uid) h["x-user-id"] = account.uid;
        const ent = account.enterpriseId || "";
        if (ent) {
          h["x-enterprise-id"] = ent;
          h["x-tenant-id"] = ent;
        }
        const domain = account.domain || "";
        if (domain) h["x-domain"] = domain;
        const devToken = (account && account.deviceToken) || c.deviceToken || readDeviceTokenFile();
        if (devToken) h["x-device-token"] = devToken;
        return h;
      }
      const h = {
        "content-type": "application/json",
        "accept": "application/json",
        "user-agent": c.electronUA || c.billingUA || `WorkBuddy/${c.clientVersion || "5.13.2"}`,
        "authorization": `Bearer ${secrets.token}`,
        ...wbClientIdentityHeaders(c),
      };
      if (account && account.uid) h["x-user-id"] = account.uid;
      const ent = (account && account.enterpriseId) || "";
      if (ent) {
        h["x-enterprise-id"] = ent;
        h["x-tenant-id"] = ent;
      }
      const domain = (account && account.domain) || "";
      if (domain) h["x-domain"] = domain;
      const devToken = wbDeviceToken(account, c);
      if (devToken) h["x-device-token"] = devToken;
      return h;
    },

    /** OpenAI body → WB 改写（对齐上游全管线）。
     *  11128 的三类诱因都在这里拦截：role 白名单外的 developer、整句精确匹配的审核指纹、
     *  裸错误码数字（模板表 "11128"→"11-128"）与不成对的工具调用（上游对后续每条消息都 400） */
    rewriteBody(model, body, account) {
      const tpl = rules.get("wb_template_map.json") || {};
      const out = { ...body };
      out.model = model;
      out.stream = true; // WB 只支持 SSE，非流式本地聚合模拟
      // 官方 CLI 流式必发：上游据此在末帧返回 usage
      if (!out.stream_options) out.stream_options = { include_usage: true };
      // max_completion_tokens → max_tokens 翻译（新版 OpenAI SDK/_codex_ 客户端发前者，上游不认）
      if (out.max_completion_tokens != null) {
        const mct = Number(out.max_completion_tokens);
        if (Number.isFinite(mct) && mct > 0 && out.max_tokens == null) out.max_tokens = mct;
        delete out.max_completion_tokens;
      }
      // tool_choice 归一（对象报 400 code 11101）：{type:function} → name；none→none；any/required→required；其余→auto。
      // 字符串 "none" 也要撤 tools/functions（对齐 trae rewriteBody 与 normalize 实测：
      // 上游语义是不调用工具时连声明一起撤，保留 tools 会报参数错误）
      if (out.tool_choice === "none") {
        delete out.tools;
        delete out.functions;
        delete out.tool_choice;
      } else if (out.tool_choice && typeof out.tool_choice === "object") {
        const tc = out.tool_choice;
        if (tc.function && tc.function.name) out.tool_choice = tc.function.name;
        else if (tc.type === "none") out.tool_choice = "none";
        else if (tc.type === "any" || tc.type === "required") out.tool_choice = "required";
        else out.tool_choice = "auto";
      }
      // reasoning_effort 的删除移到最后（thinking 注入/降级完成后再处理）
      const applyTpl = (s) => {
        let t = String(s);
        for (const [from, to] of Object.entries(tpl)) {
          if (from) t = t.split(from).join(to);
        }
        return t;
      };
      // 文本指纹清洗（对齐 sanitize.go）：模板表逐字替换 → header 键值段整段剥除 → cc_ 裸键值剥除 → 裸键名缩写
      const cleanText = (s) => {
        let t = applyTpl(s);
        t = t.replace(/x-anthropic-billing-header:[^;\n]*;?\s*/gi, "");
        t = t.replace(/\bcc_[a-z0-9_]+=[^;\n]*;?\s*/gi, "");
        t = t.replace(/x-anthropic-billing-header/gi, "x-anthropic-billing-hdr");
        return t;
      };
      // 孤儿 tool_call↔tool 配对清理（实测：不成对会让上游对之后每条消息都返 400）
      const rawMsgs = (Array.isArray(body.messages) ? body.messages : []).map((m) => ({ ...m }));
      // 工具结果组重排（repackToolResultBlocks）：把插在 assistant.tool_calls 与 tool 结果
      // 之间的非 tool 消息挪到该组之后——Codex 类客户端会夹通知消息，不打散配对且语义顺序不变
      const repacked = [];
      let pendingAfterGroup = [];
      for (const m of rawMsgs) {
        if (m.role === "tool") { repacked.push(m); continue; }
        if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
          if (pendingAfterGroup.length) { repacked.push(...pendingAfterGroup); pendingAfterGroup = []; }
          repacked.push(m);
          continue;
        }
        pendingAfterGroup.push(m);
      }
      if (pendingAfterGroup.length) repacked.push(...pendingAfterGroup);
      const validToolIds = new Set();
      for (const m of repacked) {
        if (m && m.role === "assistant" && Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) if (tc && tc.id) validToolIds.add(String(tc.id));
        }
      }
      const answeredIds = new Set();
      for (const m of repacked) {
        if (m && m.role === "tool" && m.tool_call_id) answeredIds.add(String(m.tool_call_id));
      }
      const merged = [];
      for (const m of repacked) {
        const msg = { ...m };
        // developer 角色归一（上游 role 白名单，命中即 400 code 11128）
        if (typeof msg.role === "string" && msg.role.trim().toLowerCase() === "developer") msg.role = "system";
        // 孤儿清理：无配对的 tool_calls / tool 结果整条剔除
        if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
          msg.tool_calls = msg.tool_calls.filter((tc) => tc && tc.id && answeredIds.has(String(tc.id)));
          if (!msg.tool_calls.length) delete msg.tool_calls;
        }
        if (msg.role === "tool" && !validToolIds.has(String(msg.tool_call_id || ""))) continue;
        // 指纹清洗：cc_* 键值 / x-anthropic-* 引用剥离
        for (const k of Object.keys(msg)) {
          if (/^cc_|^x-anthropic-/i.test(k)) delete msg[k];
        }
        if (typeof msg.content === "string") msg.content = cleanText(msg.content);
        else if (Array.isArray(msg.content)) {
          msg.content = msg.content.map((part) =>
            part && part.type === "text" && typeof part.text === "string" ? { ...part, text: cleanText(part.text) } : part
          );
        }
        // reasoning_content（思维链回填）实测同样携带指纹，与 content 同等清洗
        if (typeof msg.reasoning_content === "string") msg.reasoning_content = cleanText(msg.reasoning_content);
        // tool_calls 的 arguments 套同一套文本清洗（JSON 字符串按文本洗，不做键剥离防破坏结构）
        if (Array.isArray(msg.tool_calls)) {
          msg.tool_calls = msg.tool_calls.map((tc) =>
            tc && tc.function && typeof tc.function.arguments === "string"
              ? { ...tc, function: { ...tc.function, arguments: cleanText(tc.function.arguments) } }
              : tc
          );
        }
        // 连续同角色自动合并（role:tool 例外，tool_call_id 必须逐条保留）。
        // array↔array 直接拼接保多模态 part（压扁成文本会丢 image_url），string↔string 用 \n\n；
        // string 与 array 混态不合并（同样为不丢 part）
        const prev = merged[merged.length - 1];
        if (prev && prev.role === msg.role && msg.role !== "tool" && !msg.tool_calls && !prev.tool_calls) {
          if (typeof prev.content === "string" && typeof msg.content === "string") {
            prev.content = [prev.content, msg.content].filter(Boolean).join("\n\n");
            continue;
          }
          if (Array.isArray(prev.content) && Array.isArray(msg.content)) {
            prev.content = prev.content.concat(msg.content);
            continue;
          }
        }
        merged.push(msg);
      }
      out.messages = merged;
      // console 域（国际版官方客户端路径）要求首条消息必须是 system，否则 400 code 11128
      // "first message is not system prompt"（ensureConsoleSystem 实证，吸收 PR #45）
      if (channelId === "workbuddy_ai" && out.messages.length) {
        const firstRole = String(out.messages[0].role || "").trim().toLowerCase();
        if (firstRole !== "system") {
          out.messages.unshift({ role: "system", content: "You are a helpful assistant." });
        }
      }
      // 会话 id：客户端已传则保留；否则按前 3 条消息指纹稳定派生——同一会话多轮复用，
      // 结合 prompt_cache_key 使上游前缀缓存可命中（实测：命中后 credit≈0.02 vs 0.34）
      if (!out.conversation_id) out.conversation_id = util.stableConvId(body.messages) || util.uuid();
      // deepseek 思维链管线：注入 thinking 开关 → effort 按目录档位
      // 降级 → 多轮 reasoning_content 回填（缺失会 400）。显式空 reasoning_effort 最后删除
      const catEntry = catalogMap(channelId).get(String(model).toLowerCase());
      if (util.isDeepSeekModel(model)) {
        util.injectThinking(out, (catEntry && catEntry.reasoning && catEntry.reasoning.defaultEffort) || "");
        util.backfillReasoningContent(out);
      }
      util.normalizeReasoningEffort(out, catEntry && catEntry.reasoning);
      if (out.reasoning_effort != null && !out.reasoning_effort) delete out.reasoning_effort;
      // prompt_cache_key（账号段硬隔离，跨账号绝不碰撞——防命中错账号前缀缓存）
      if (!out.prompt_cache_key) {
        out.prompt_cache_key = util.promptCacheKey((account && account.uid) || "", String(out.conversation_id || ""));
      }
      return out;
    },

    /** 对话主流程：WB 上游已近似 OpenAI 形态，透传归一（SSE 转换 WB）。
     *  国际版优先走 /v2/chat/completions：本机 5.8.4 官方桌面客户端的对话请求逐条实证
     *  都打这个路径；/console 是网页控制台路径，保留为 404/405 兜底。原先 console 优先
     *  与客户端真实请求面不一致，且两条入口的免费模型限频不保证同口径（6004 误报诱因之一）。
     *  meta = 轮内会话元数据（server 在换号循环外生成一次，重试/换号复用同值） */
    async chat({ account, secrets, model, body, emit, meta }) {
      const c = this.cfg();
      const payload = JSON.stringify(this.rewriteBody(model, body, account));
      const headers = { ...this.headers(account, secrets), ...wbConversationHeaders(body, meta) };
      const urls = [c.chatUrl, c.consoleChatUrl].filter(Boolean);
      let resp = null;
      let cancelTimer = () => {};
      let lastErr = null;
      for (const url of urls) {
        try {
          const r = await fetchStream(url, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
          resp = r.resp;
          cancelTimer = r.cancelTimer;
          break;
        } catch (e) {
          lastErr = e;
          // 仅 404/405（路径不存在）换下一候选，其余错误直接上抛分类
          if (!e || (e.status !== 404 && e.status !== 405)) throw e;
        }
      }
      if (!resp) throw lastErr || new Error("上游不可达");
      let settled = false;
      const result = { status: 200, planLimit: false };
      const seenToolIndex = new Set(); // 流式 tool_calls：每个 index 只在首片带 name（issue #82）
      try {
        await pumpSse(resp, (_event, raw) => {
          if (!settled) {
            settled = true;
            cancelTimer();
          }
          if (raw === "[DONE]") {
            emit({ type: "finish", reason: "" }); // 空 reason = 上游已收尾，沿用已记录的 finish_reason
            return;
          }
          const data = parseJson(raw);
          if (!data) return;
          // 402 积分耗尽（insufficient credits）以错误体形式出现；4008 = 模型级限流。
          // 必须置 result.planLimit：只 emit error 的话 server 侧换号分支认不到，
          // 该账号既不冷却也不换号，请求被记 200 成功，下次还会继续选中这个已耗尽的号
          if (data.error) {
            const codeNum = Number(data.error.code) || 0;
            const msgStr = String(data.error.message || "");
            // 6004 是模型级限频（HTTP 429 语义），文案里没有 credit/quota 字样——
            // 旧映射会把它归 502，客户端按服务故障重试；这里显式归 429
            const status = codeNum === 402 || /insufficient|credit|quota|balance/i.test(msgStr) ? 402
              : codeNum === 4008 || codeNum === 6004 ? 429
              : 502;
            if (status === 402) result.planLimit = true;
            emit({ type: "error", status, code: codeNum, message: msgStr || "insufficient credits" });
            return;
          }
          const choice = Array.isArray(data.choices) && data.choices[0];
          if (choice) {
            if (choice.delta && Object.keys(choice.delta).length) {
              // 归一：剥空串噪声字段；tool_calls 每个 index 首片带 name、后续分片删 name 键
              // （键缺失比空串安全：覆盖型客户端 ?? 对空串会误清工具名，累加型会拼成 name×帧数）
              const d = { ...choice.delta };
              if (d.content === "") delete d.content;
              if (d.reasoning_content === "") delete d.reasoning_content;
              if (Array.isArray(d.tool_calls)) {
                d.tool_calls = d.tool_calls.map((tc) => {
                  const idx = tc && tc.index != null ? Number(tc.index) : 0;
                  const key = String(idx);
                  if (tc && tc.function && seenToolIndex.has(key) && "name" in tc.function) {
                    const f = { ...tc.function };
                    delete f.name;
                    return { ...tc, function: f };
                  }
                  seenToolIndex.add(key);
                  return tc;
                });
              }
              if (Object.keys(d).length) emit({ type: "delta", delta: d });
            }
            if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
          }
          if (data.usage) {
            emit({
              type: "usage",
              // usage 透传完整对象（保留 prompt_tokens_details.cached_tokens / credit 等扩展字段）
              usage: {
                ...data.usage,
                prompt_tokens: Number(data.usage.prompt_tokens) || 0,
                completion_tokens: Number(data.usage.completion_tokens) || 0,
                total_tokens: Number(data.usage.total_tokens) || 0,
              },
            });
          }
        });
      } finally {
        cancelTimer();
      }
      return result;
    },

    /** 渠道私有业务码分类（扩展点见本文件尾契约）：11140 = 账号在模型调用面上被风控拦截。
     *  单独成一档是为了两件事：① 立即冷却该账号（通用层会把它当 5xx，连错 3 次才熔断，
     *  期间每次请求都白撞一趟）；② 让调用方能把上游那句「内容未通过安全审核」改写成本机能
     *  执行的说法（见 server.cjs 的 ACCOUNT_BLOCKED_MSG）。不进渠道降级——这是账号状态，
     *  不是渠道故障，罚渠道会误伤同渠道的其它好号 */
    classifyError(e) {
      if (isWbAccountBlocked(e)) return { kind: "account_blocked", switchable: true, status: 403 };
      return null;
    },

    /** 切号前探活：这条链路与真实对话逐字节同构（同 headers / 同 rewriteBody / 同 URL 候选），
     *  所以「探活通过」就等于「网关能拿这个号正常对话」。只回答一件事——账号是否被上游风控拦截，
     *  其余失败（网络不通、超时、模型名不认）一律 inconclusive，由调用方放行：探活失败 ≠ 账号坏，
     *  拿它当否决条件会让一次网络抖动挡掉正常切号。max_tokens=1，代价是一次极小的上游请求 */
    async probeChat(account, secrets) {
      const model = "default-model"; // 官方桌面端自带别名，两个区都存在；探活只关心闸门，不关心具体模型
      // 首条必须是 system：上游的校验顺序是「先形状、后风控」——体形状不对只会拿到 11128，
      // 根本摸不到 11140 那道闸，探活就白做了（实测：同账号 user 打头 → 11128，system 打头 → 11140）
      const body = {
        model,
        max_tokens: 1,
        messages: [{ role: "system", content: "You are CodeBuddy, an AI coding assistant." }, { role: "user", content: "hi" }],
      };
      let streamErr = null;
      try {
        await this.chat({ account, secrets, model, body, meta: {}, emit: (ev) => { if (ev && ev.type === "error") streamErr = ev; } });
      } catch (e) {
        if (isWbAccountBlocked(e)) return { ok: false, blocked: true, message: String((e && e.message) || e) };
        return { ok: false, inconclusive: true, message: String((e && e.message) || e) };
      }
      // 流内 error 事件（非 2xx 之外的业务拒绝）同样要认
      if (streamErr && isWbAccountBlocked(streamErr)) return { ok: false, blocked: true, message: String(streamErr.message || "") };
      return { ok: true };
    },

    /**
     * 额度查询：billing/meter 计费域。
     * 国内版 5.13.2 个人账号走新版三端点（summary + paid-packages + free-packages 分页，与
     * 官方客户端 getPersonalUsage 同口径）；三路全失败回退旧单端点 get-user-resource。
     * 企业成员走 get-enterprise-user-usage（空体 + X-Enterprise-Id 头，返回 limit_num/used_num）。
     * 国际版保持旧单端点逻辑不动。
     */
    async queryCredits(account, secrets) {
      const c = this.cfg();
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      const ent = account.enterpriseId || "";
      const now = new Date();
      const p2 = (n) => String(n).padStart(2, "0");
      const fmtTime = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
      const post = (base, p, body) =>
        httpJson(`${base}${p}`, { method: "POST", headers: this.billingHeaders(account, secrets), body: body || "{}" })
          .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (channelId === "workbuddy") {
        if (ent) {
          let lastErr = "";
          for (const base of bases) {
            for (const p of ["/v2/billing/meter/get-enterprise-user-usage", "/billing/meter/get-enterprise-user-usage"]) {
              const r = await post(base, p, "{}");
              if (r.status === 401) return { authError: true, message: wbAuthErr(r) };
              if (!r.ok || !r.data) {
                lastErr = `HTTP ${r.status}`;
                continue;
              }
              const shaped = parseWbResource(r.data, true);
              if (shaped) return shaped;
              lastErr = "上游未返回可用额度字段";
            }
          }
          throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
        }
        const base = bases[0] || "";
        const dayStart = new Date(now);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(now);
        dayEnd.setHours(23, 59, 59, 0);
        // 分页拉全（最多 10 页 × 200，与客户端 fetchAllPages 同口径）
        const fetchPages = async (p, extra) => {
          const accounts = [];
          for (let page = 1; page <= 10; page++) {
            const r = await post(base, p, JSON.stringify({ PageNumber: page, PageSize: 200, Status: [0, 3], ...extra }));
            if (r.status === 401) return { authError: true, accounts, message: wbAuthErr(r) };
            const d = (r.data && (r.data.data || r.data)) || null;
            if (!r.ok || !d) {
              return { ok: false, status: r.status, accounts, message: (r.data && (r.data.msg || r.data.message)) || r.message || `HTTP ${r.status}` };
            }
            const list = Array.isArray(d.Accounts) ? d.Accounts : [];
            accounts.push(...list);
            const total = Number(d.TotalCount) || 0;
            if (list.length < 200 || (total && accounts.length >= total)) break;
          }
          return { ok: true, accounts };
        };
        const [summary, paid, free] = await Promise.all([
          post(base, "/v2/billing/meter/get-user-resource-summary", "{}"),
          fetchPages("/v2/billing/meter/get-user-resource-paid-packages", { PackageCodes: WB_PAID_PACKAGE_CODES, NeedRenewInfo: true }),
          fetchPages("/v2/billing/meter/get-user-resource-free-packages", { PackageCodes: WB_FREE_PACKAGE_CODES, SlicePeriodStartTime: fmtTime(dayStart), SlicePeriodEndTime: fmtTime(dayEnd) }),
        ]);
        const allAccounts = [...(paid.ok ? paid.accounts : []), ...(free.ok ? free.accounts : [])];
        if (allAccounts.length) {
          const shaped = parseWbResource({ Accounts: allAccounts }, false);
          if (shaped) return shaped;
        }
        // paid/free 两路都成功但没有包：明确的 0 余额（不能落到旧端点/报错）
        if (paid.ok && free.ok) return { credits: 0, expiresAt: 0, packages: [] };
        // 包明细有失败时用 summary 聚合兜底
        if (summary.ok && summary.data) {
          const shaped = parseWbSummary(summary.data);
          if (shaped) return shaped;
        }
        if (summary.status === 401 || paid.authError || free.authError) {
          const em = String((paid && paid.message) || (free && free.message) || (summary.status === 401 ? wbAuthErr(summary) : "") || "");
          return { authError: true, message: em };
        }
        // 三路全失败：回退旧单端点
        const body = JSON.stringify({
          PageNumber: 1,
          PageSize: 100,
          ProductCode: "p_tcaca",
          Status: [0, 3],
          PackageEndTimeRangeBegin: fmtTime(now),
          PackageEndTimeRangeEnd: fmtTime(new Date(now.getTime() + 365 * 101 * 86400000)),
        });
        let lastErr = "";
        for (const b of bases) {
          for (const p of ["/billing/meter/get-user-resource", "/v2/billing/meter/get-user-resource"]) {
            const r = await post(b, p, body);
            if (r.status === 401) return { authError: true, message: wbAuthErr(r) };
            if (!r.ok || !r.data) {
              lastErr = `HTTP ${r.status}`;
              continue;
            }
            const shaped = parseWbResource(r.data, false);
            if (shaped) return shaped;
            lastErr = "上游未返回可用额度字段";
          }
        }
        throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
      }
      // 国际版：旧单端点逻辑不动
      const path = ent ? "/billing/meter/get-enterprise-user-usage" : "/billing/meter/get-user-resource";
      const body = ent
        ? "{}"
        : JSON.stringify({
            PageNumber: 1,
            PageSize: 100,
            ProductCode: "p_tcaca",
            Status: [0, 3],
            PackageEndTimeRangeBegin: fmtTime(now),
            PackageEndTimeRangeEnd: fmtTime(new Date(now.getTime() + 365 * 101 * 86400000)),
          });
      let lastErr = "";
      for (const base of bases) {
        for (const p of [path, "/v2" + path]) {
          const r = await post(base, p, body);
          if (r.status === 401) return { authError: true, message: wbAuthErr(r) };
          if (!r.ok || !r.data) {
            lastErr = `HTTP ${r.status}`;
            continue;
          }
          const shaped = parseWbResource(r.data, !!ent);
          if (shaped) return shaped;
          lastErr = "上游未返回可用额度字段";
        }
      }
      throw new Error(`额度查询失败：${lastErr || "上游无可用响应"}`);
    },

    /** 计费域 JSON 请求：paths 候选依次尝试（非 v2 优先、/v2 兜底），401 先换 token 再试一次 */
    async billingCall(account, secrets, paths, body) {
      const c = this.cfg();
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      let creds = secrets;
      for (let pass = 0; pass < 2; pass++) {
        for (const base of bases) {
          for (const p of paths) {
            const r = await httpJson(`${base}${p}`, {
              method: "POST",
              headers: this.billingHeaders(account, creds),
              body: body || "{}",
            }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
            if (r.status === 401 && pass === 0) break; // 换 token 后重来
            return r;
          }
        }
        // 401 走单飞刷新（与 server/credits 侧共享互斥，防并发轮换互相践踏）
        const rr = await refreshTokenLocked(this.id, account, creds).catch(() => ({ ok: false }));
        if (!rr.ok) return { ok: false, status: 401, data: null, message: rr.message };
        creds = { token: rr.token, refreshToken: rr.refreshToken };
      }
      return { ok: false, status: 0, data: null, message: "上游无可用响应" };
    },

    // ===== 【已移除】国际版「每日活跃」三件套（keepalive）=====
    // 移除日期：2026-10-31。原实现含三条「替账号制造使用行为」的请求，现全部删除：
    //   ① 活跃上报 POST /v2/report（构造 chat_request_send 事件点亮连登 streak）
    //   ② 桌面端免费模型最小对话保活（为满足「账号有调用」的判定而发起的假调用）
    //   ③ 网页通道建会话 POST /console/as/conversations/（每日活跃计数只认它）
    // 移除理由：
    //   · 这三条都不是账号管理，而是替账号伪造使用痕迹、补齐活动判定通道以拿每日奖励；
    //   · ①② 的端点在新版客户端里已不存在（全量字节扫描 0 命中），留着只是白打失效请求；
    //   · 国际版每日签到（daily-checkin）本身不受影响，仍由 checkin() 正常完成。

    /**
     * 每日签到状态：checkin-activity-status（新）→ checkin-status（旧）逐路径降级。
     * 实测：code===0 为成功；code!=0 为业务失败（如已签到/未开放）
     */
    async checkinStatus(account, secrets) {
      // 国内版 5.13.2 固定走 /v2 前缀，旧路径留作兜底；国际版保持旧顺序
      const r = await this.billingCall(account, secrets, channelId === "workbuddy"
        ? [
            "/v2/billing/meter/checkin-activity-status",
            "/billing/meter/checkin-activity-status",
            "/v2/billing/meter/checkin-status",
            "/billing/meter/checkin-status",
          ]
        : [
            "/billing/meter/checkin-activity-status",
            "/v2/billing/meter/checkin-activity-status",
            "/billing/meter/checkin-status",
            "/v2/billing/meter/checkin-status",
          ], "{}");
      const d = (r.data && (r.data.data || r.data)) || null;
      const code = Number((r.data && r.data.code) ?? 0);
      if (!r.ok || !d || (code !== 0 && code !== 200)) {
        return {
          ok: false,
          unavailable: /已签到|already|未开启|未开放|已过期/i.test(String((r.data && (r.data.message || r.data.msg)) || r.message || "")),
          message: String((r.data && (r.data.message || r.data.msg)) || r.message || `HTTP ${r.status}`),
        };
      }
      const b = (k1, k2) => {
        const v = d[k1] ?? d[k2];
        if (typeof v === "boolean") return v;
        if (typeof v === "number") return v !== 0;
        return false;
      };
      return {
        ok: true,
        active: b("active", "Active"),
        checkedIn: b("today_checked_in", "todayCheckedIn"),
        streakDays: Number(d.streak_days ?? d.streakDays ?? 0) || 0,
        dailyCredit: Number(d.daily_credit ?? d.dailyCredit ?? 0) || 0,
        todayCredit: Number(d.today_credit ?? d.todayCredit ?? 0) || 0,
        checkinDates: Array.isArray(d.checkin_dates ?? d.checkinDates) ? (d.checkin_dates ?? d.checkinDates).map(String) : [],
        weekProgress: Array.isArray(d.week_progress) ? d.week_progress.map(Boolean) : [],
      };
    },

    /** 每日签到领取：daily-checkin（code!=0 且幂等码/「已签到」文案 → already，不算失败） */
    async checkin(account, secrets) {
      const r = await this.billingCall(account, secrets, channelId === "workbuddy"
        ? ["/v2/billing/meter/daily-checkin", "/billing/meter/daily-checkin"]
        : ["/billing/meter/daily-checkin", "/v2/billing/meter/daily-checkin"], "{}");
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && (r.data.message || r.data.msg)) || r.message || "");
      const d = (r.data && (r.data.data || r.data)) || null;
      if (r.ok && (code === 0 || code === 200)) {
        return {
          ok: true,
          success: d && d.success != null ? !!d.success : true,
          message: (d && d.message) || "签到成功",
          credit: Number((d && (d.credit ?? d.today_credit ?? d.todayCredit)) ?? 0) || 0,
          streakDays: Number((d && (d.streak_days ?? d.streakDays)) ?? 0) || 0,
          reward: (d && d.reward) || null,
        };
      }
      const already = /\b(10001|14001)\b/.test(msg) || /已签到|今日已签到|already/i.test(msg);
      return { ok: already, already, message: msg || `签到失败 HTTP ${r.status}` };
    },

    /** 国际版一次性 trial 加油包（CN 无此端点）：幂等码 14051 = 已领过 */
    async trial(account, secrets) {
      const r = await this.billingCall(account, secrets, ["/billing/ide/trial", "/v2/billing/ide/trial"], "{}");
      const code = Number((r.data && r.data.code) ?? 0);
      const msg = String((r.data && (r.data.message || r.data.msg)) || r.message || "");
      if (r.ok && (code === 0 || code === 200)) return { ok: true, claimed: true, message: msg || "加油包领取成功" };
      if (/\b14051\b/.test(msg) || /已领取|已领过|already/i.test(msg)) return { ok: true, claimed: false, already: true, message: msg || "已领取过" };
      return { ok: false, message: msg || `领取失败 HTTP ${r.status}` };
    },

    /** Token 刷新：X-Refresh-Token 头 + 空体 {}（该头只允许出现在此端点）。
     *  国内版 5.13.2 头组：X-Domain（账号域，缺省取 endpoint 主机名）、X-Refresh-Token、
     *  X-Auth-Refresh-Source: plugin、X-Request-ID、X-Product: SaaS、X-Client-*、X-Device-Token、
     *  三段式 UA；不再带 origin/referer/x-machine-id/x-session-id/x-codebuddy-request。
     *  国际版保持旧头组不动。 */
    async refreshToken(account, secrets) {
      const c = this.cfg();
      if (!secrets.refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或从本机导入" };
      const bases = [];
      for (const b of [c.billingBase, c.pluginBase]) {
        const s = String(b || "").replace(/\/+$/, "");
        if (s && !bases.includes(s)) bases.push(s);
      }
      const headers = channelId === "workbuddy"
        ? (() => {
            const domain = (account && account.domain) || (() => {
              try { return new URL(bases[0] || c.pluginBase || c.billingBase || "").host; } catch { return ""; }
            })();
            const h = {
              "content-type": "application/json",
              accept: "application/json",
              "user-agent": c.userAgent,
              "x-product": c.deploymentType || "SaaS",
              ...wbClientIdentityHeaders(c),
              "x-request-id": wbRequestId(),
              "x-refresh-token": secrets.refreshToken,
              "x-auth-refresh-source": c.refreshSource || "plugin",
            };
            if (domain) h["x-domain"] = domain;
            const devToken = wbDeviceToken(account, c);
            if (devToken) h["x-device-token"] = devToken;
            return h;
          })()
        : (() => {
            const origin = c.origin || "https://www.workbuddy.ai";
            const h = {
              "content-type": "application/json",
              accept: "application/json",
              origin,
              referer: origin + "/",
              "user-agent": c.userAgent,
              "x-requested-with": "XMLHttpRequest",
              "x-codebuddy-request": "1",
              "accept-language": "en-US",
              "x-refresh-token": secrets.refreshToken,
              "x-auth-refresh-source": c.refreshSource || "plugin",
            };
            if (account && account.uid) {
              const stable = (purpose) => crypto.createHash("sha256").update(`agenthub:${purpose}:${account.uid}`).digest("hex").slice(0, 36);
              h["x-machine-id"] = stable("machine");
              h["x-session-id"] = stable("session");
            }
            if (account && account.enterpriseId) h["x-enterprise-id"] = account.enterpriseId;
            return h;
          })();
      let lastErr = "";
      for (const base of bases) {
        const r = await httpJson(`${base}/v2/plugin/auth/token/refresh`, {
          method: "POST",
          headers,
          body: "{}",
        }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
        const d = r.data && (r.data.data || r.data);
        if (r.ok && d && (d.accessToken || d.access_token)) {
          return {
            ok: true,
            token: String(d.accessToken || d.access_token),
            refreshToken: d.refreshToken || d.refresh_token ? String(d.refreshToken || d.refresh_token) : secrets.refreshToken,
          };
        }
        lastErr = wbAuthErr(r); // 如：上游 HTTP 401 code=12153 · invalid_grant: refresh token revoked
      }
      return { ok: false, message: lastErr };
    },

    /** 会话在线保活（5.13.2 SessionPresenceService）：登录后设备上报 + 周期心跳。
     *  头组 = Authorization + X-Domain + X-Client-* + X-Device-Token，不伪造 chat 头组；
     *  返回 nextHeartbeatSeconds 供调度器排下一轮。国际版未实证，不实现。 */
    async presenceCall(account, secrets, url) {
      const c = this.cfg();
      if (!url) return { ok: false, status: 0, nextHeartbeatSeconds: 0, message: "未配置会话保活端点" };
      const headers = {
        accept: "application/json",
        "content-type": "application/json",
        authorization: `Bearer ${secrets.token}`,
        ...wbClientIdentityHeaders(c),
      };
      if (account && account.domain) headers["x-domain"] = account.domain;
      const devToken = wbDeviceToken(account, c);
      if (devToken) headers["x-device-token"] = devToken;
      const r = await httpJson(url, { method: "POST", headers, body: "{}" }).catch((e) => ({
        ok: false,
        status: 0,
        data: null,
        message: String((e && e.message) || e),
      }));
      const d = (r.data && (r.data.data || r.data)) || {};
      const raw = Number(d.next_heartbeat_seconds ?? d.nextHeartbeatSeconds);
      const code = Number((r.data && r.data.code) ?? 0);
      return {
        ok: r.ok && (code === 0 || code === 200),
        status: r.status,
        code,
        nextHeartbeatSeconds: Number.isFinite(raw) && raw > 0 ? raw : 0,
        message: (r.data && (r.data.msg || r.data.message)) || r.message || "",
      };
    },

    presenceReport(account, secrets) {
      // 设备上报必须带设备令牌（实测缺令牌上游返回 400 code 10001 invalid device headers），
      // 没有令牌就直接跳过，避免每轮心跳都白打一次必失败的上报
      if (!wbDeviceToken(account, this.cfg())) return Promise.resolve({ ok: false, skipped: true, status: 0, nextHeartbeatSeconds: 0, message: "无设备令牌，跳过设备上报" });
      return this.presenceCall(account, secrets, this.cfg().presenceReportUrl);
    },

    presenceHeartbeat(account, secrets) {
      return this.presenceCall(account, secrets, this.cfg().presenceHeartbeatUrl);
    },
  };
}

const workbuddy = makeWorkBuddy("workbuddy");
const workbuddy_ai = makeWorkBuddy("workbuddy_ai");

// ===== 商汤小浣熊（Raccoon AI 桌面端，渠道 id: raccoon） =====
// 协议事实基线见 docs/raccoon-反代/会话1~5（静态逆向，asar 解包 + PyInstaller 反汇编）。
// 防伪强度低：无请求签名/HMAC/证书 pinning/混淆。鉴权 = JWT Bearer + x-client-* 六头 + 受信设备绑定。
// 关键结论：
//   · 上行 LLM 是纯 OpenAI Chat Completions（上游疑似 LiteLLM 网关），1:1 透传即可；
//   · SenseNova 方言（XML 伪 tool_calls/reasoning_content）是客户端后处理，反代无需实现；
//   · 纯对话/积分调用不触发受信设备绑定（X-Client-Device-ID 大写头只出现在 bind/heartbeat），
//     LLM 只带小写 x-client-device-id（遥测性质）；号池每号独立指纹即可；
//   · 积分/配额查询全在渲染层（/points/v1、/office/v3/setting_info），主进程/box-agent 不参与。
// 指纹注入：x-client-* 六头按号隔离（会话2 §6），deviceId 每号一个随机 UUID 入池固定。

/** raccoon 账号级稳定指纹：复用 store.meta 里的画像，缺省时按 uid/id 派生随机 UUID 兜底（不编码序号/日期防风控识别） */
function raccoonIdentity(account) {
  const meta = (account && account.meta) || {};
  const seed = crypto.createHash("sha256").update(`agenthub:raccoon:${(account && (account.uid || account.id)) || "anon"}`).digest("hex");
  // 由 hash 派生一个合法 UUID v4 形态（8-4-4-4-12），账号内稳定、账号间互异
  const uuid = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-a${seed.slice(17, 20)}-${seed.slice(20, 32)}`;
  return {
    deviceId: meta.deviceId || uuid,
    deviceName: meta.deviceName || "DESKTOP-" + seed.slice(0, 7).toUpperCase().replace(/[^A-Z0-9]/g, "X"),
    osVersion: meta.osVersion || "10.0.26200",
    platform: meta.clientPlatform || "desktop-windows-x64",
    platformNoArch: String(meta.clientPlatform || "desktop-windows-x64").replace(/-(x64|arm64)$/i, ""),
    officeIdentity: String(meta.officeIdentity || "").trim(),
  };
}

/** HTTP header 值只能是 latin-1（ByteString）：非 ASCII 码点一律百分号编码。
 *  否则中文标题会让 Node fetch 直接抛
 *    Cannot convert argument to a ByteString because the character at index 0 has a value of 24110 ...
 *  请求根本没发出去，却因 catch 分支把账号罚进冷却（表现为「渠道冷却 / 池中无可用账号」）。
 *  用 Array.from 按码点迭代，避免把 emoji 的代理对拆成孤立 surrogate 使 encodeURIComponent 抛 URIError。 */
function latin1HeaderValue(v) {
  return Array.from(String(v == null ? "" : v))
    .map((ch) => (/[\x20-\x7E]/.test(ch) ? ch : encodeURIComponent(ch)))
    .join("");
}

/** LLM 请求头（box-agent 链路）：六头 + 会话关联头 + Bearer。仅 x-client-* 给官方域用 */
function raccoonChatHeaders(c, account, secrets, sessionId, turnId, title) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${secrets.token}`,
    "x-client-name": c.clientName,
    "x-client-platform": idn.platform,
    "x-client-version": c.clientVersion,
    "x-client-os-version": idn.osVersion,
    "x-client-channel": c.clientChannel,
    "x-client-device-id": idn.deviceId,
    // 会话级关联头：request 内同 id（重试/换号复用），跨 request 不复用（会话2 §1.4）
    "X-RACCOON-Session-ID": sessionId,
    "X-RACCOON-Turn-ID": turnId,
    // 官方客户端取首条用户消息前 20 字符作标题；空串是异常信号（风控识别点）
    // 标题来自用户正文，含中文时直接进 header 会让 fetch 抛 ByteString 错（见 latin1HeaderValue）
    "X-RACCOON-Title": latin1HeaderValue(title),
    "X-RACCOON-Call-Kind": "chat",
  };
  // 团队版才带组织码（个人版 office_identity="personal"，不带）
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 浏览器域请求头（积分/配额/账号类）：对齐官方桌面端 fetchWithAuth（X-Client-* 大写、不带架构、版本 1.3.6） */
function raccoonWebHeaders(c, account, secrets) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${secrets.token}`,
    "X-Client-Name": c.clientName || "raccoon-work",
    "X-Client-Platform": idn.platformNoArch,
    "X-Client-Version": c.webClientVersion || "1.3.6",
    "X-Client-Device-ID": idn.deviceId,
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 刷新端点专用头（会话1 §1.3：只凭 refresh_token，不带旧 access）。
 *  不复用 raccoonWebHeaders 再 delete authorization——那种写法依赖键名恰好小写，一旦头名风格
 *  变化 delete 会静默失效，把已过期的 access 一起发上去，服务端完全可能因此 401 */
function raccoonRefreshHeaders(c, account) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "X-Client-Platform": idn.platformNoArch,
    "X-Client-Version": c.webClientVersion || "1.3.6",
    "X-Client-Device-ID": idn.deviceId,
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** 手机端身份头（仅首次手机端登录奖励 mobileGrantUrl 用）：官方手机 App 壳的请求形态
 *  （从官方安卓包逆向实测）：platform 报 app-android、版本报 App 侧 v1.0.3。
 *  手机端端点认的也是桌面端登录签发的同一把 Bearer token（token 无平台绑定），
 *  报哪端只影响走哪条端点，不影响凭证 —— 每个号两条一次性奖励各领一次。 */
function raccoonMobileHeaders(c, account, secrets) {
  const idn = raccoonIdentity(account);
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${secrets.token}`,
    "X-Client-Platform": "app-android",
    "X-Client-Version": "v1.0.3",
  };
  if (idn.officeIdentity && idn.officeIdentity !== "personal") h["X-Org-Code"] = idn.officeIdentity;
  return h;
}

/** GLM 系（glm-5-3 / glm-5.3 等）的思考参数归一（issue #78）：上游这条链路只认 low/high/max，
 *  发 "off" 会被 LiteLLM 直接 400——真实流水实证：「该模型始终思考，不支持关闭思考；请使用 low、
 *  high 或 max」。这里把「关思考」译成官方语义 low（仍是关，只是强度最低），并摘掉 thinking /
 *  enable_thinking 这些 GLM 不认的字段。**非 GLM 模型一律不动**：其它家族可能就吃 off，别替它们做决定。 */
const RACCOON_GLM_RE = /glm[-._]?5[-._]?3/i;
function normalizeGlmReasoning(out) {
  if (!RACCOON_GLM_RE.test(String(out.model || ""))) return;
  const eff = out.reasoning_effort;
  if (eff != null) {
    const v = String(eff).toLowerCase();
    if (v === "off" || v === "none" || v === "minimal" || v === "disabled" || v === "false" || v === "0") out.reasoning_effort = "low";
    else if (v === "max") out.reasoning_effort = "max";
    else if (v === "low" || v === "high") out.reasoning_effort = v;
    else out.reasoning_effort = "high"; // on/true/其它未知值：按官方「开思考」的默认档归一
  }
  delete out.thinking;
  delete out.enable_thinking;
  if (out.extra_body && typeof out.extra_body === "object") delete out.extra_body.thinking;
}

/** 账号 meta 读成对象（行里 meta 是 JSON 串、调用方手里的可能是对象，两形状都收） */
function raccoonMetaOf(account) {
  try {
    const raw = account && account.meta;
    if (raw && typeof raw === "object") return raw;
    const p = JSON.parse(String(raw || "{}"));
    return p && typeof p === "object" && !Array.isArray(p) ? p : {};
  } catch {
    return {};
  }
}

/** 刷新成功后比对 sid（会话6 §2.3 的欠账）：sid 是同一次登录会话的标识，刷新不该改变它；
 *  变了说明该账号在别处被重新登录过（服务端按 sid 互踢，旧会话可能被作废）。
 *  只留一条可诊断的警告、不改账号状态——这一刻的凭据是可用的，真实影响由下一次刷新结果说了算。 */
function noteRaccoonSid(account, token) {
  try {
    if (!account || !account.id) return false;
    const sid = String((util.jwtDecode(token).payload || {}).sid || "");
    if (!sid) return false;
    const row = store.getAccount(account.id);
    if (!row) return false;
    const meta = raccoonMetaOf(row);
    const prev = String(meta.sid || "");
    if (prev === sid) return false;
    store.updateAccount(account.id, { meta: { ...meta, sid } });
    // 首次记录不算异常，只有「换过」才是
    if (prev) {
      store.noteError(account.id, "会话标识(sid)已变化：该账号疑似在其他设备或客户端重新登录过（同号多会话会被服务端互踢）。若别处已掉登录，请勿在多台机器重复登录同一个号");
    }
    return !!prev;
  } catch {
    return false;
  }
}

/** 刷新失败文案分流：把服务端给的拒绝码翻成用户能照做的下一步。 */
function raccoonRefreshFailHint(rejectCode) {
  const why = rejectCode === 200822
    ? "（服务端返回 200822：该 refresh_token 已被并发刷新替换）"
    : "";
  return why + "；若刚在小浣熊客户端点过「退出登录」，服务端凭据会被吊销，号池内该账号需重新导入或登录";
}

/** 收入账单 → 按「先到期先扣」分摊后的积分包（参照 magpie 的 raccoon 插件；
 *  2026-12-21 用本地客户端登录态实测：/points/v2/bills?type=income 仍返回 expire_at，
 *  每笔 daily_grant 有效期 7 天，daily_points 是每日池余额）。
 *  - daily 部分用 daily_points 分摊到 daily_grant；非 daily 部分用「余额 - daily_points」
 *    分摊到 reward_grant 等；余额留在最晚到期的几笔里（先到期先扣）。
 *  - 分摊不足（账单读不全 / 有已过期余额没被扣掉）时，把差额补到最晚到期的包上，
 *    保证 Σ remaining = 余额，不会把号误判成余额不足。
 *  返回 null 表示账单不足以为凭（调用方退回账号级余额）。 */
function raccoonCreditPackages(balance, bills) {
  const now = Date.now();
  const avail = Math.floor(Number(balance && balance.available_points) || 0);
  if (avail <= 0) return null;
  const daily = Number(balance && balance.daily_points);
  const dailyKnown = Number.isFinite(daily) && daily >= 0;
  const live = [];
  for (const item of Array.isArray(bills) ? bills : []) {
    const pts = Math.floor(Number(item && item.points) || 0);
    if (pts <= 0) continue;
    const rawExp = item && item.expire_at ? Date.parse(item.expire_at) : 0;
    const exp = Number.isFinite(rawExp) && rawExp > 0 ? rawExp : 0;
    if (exp > 0 && exp <= now) continue; // 已过期
    live.push({
      code: String((item && (item.bill_id || item.biz_id)) || `bill${live.length}`).slice(0, 128),
      name: String((item && item.event_name) || "积分发放").slice(0, 128),
      total: pts,
      expiresAt: exp,
      sortExp: exp > 0 ? exp : Number.MAX_SAFE_INTEGER,
      daily: String((item && item.biz_type) || "") === "daily_grant",
    });
  }
  if (!live.length) return null;
  const heldBy = (grants, budget) => {
    let left = Math.max(0, Math.floor(Number(budget) || 0));
    return grants
      .slice()
      .sort((a, b) => b.sortExp - a.sortExp)
      .map((g) => {
        const held = Math.min(g.total, left);
        left -= held;
        return { ...g, held };
      });
  };
  const held = dailyKnown
    ? [
        ...heldBy(
          live.filter((g) => g.daily),
          daily
        ),
        ...heldBy(
          live.filter((g) => !g.daily),
          Math.max(0, avail - daily)
        ),
      ]
    : heldBy(live, avail);
  const sum = held.reduce((s, g) => s + g.held, 0);
  if (sum > 0 && sum < avail) {
    let target = held[0];
    for (const g of held) if (g.sortExp > target.sortExp) target = g;
    target.held += avail - sum;
  }
  const packages = held.map((g) => ({
    code: g.code,
    name: g.name,
    total: g.total,
    used: g.total - g.held,
    remaining: g.held,
    expiresAt: g.expiresAt,
  }));
  const withRemain = packages.filter((p) => p.remaining > 0 && p.expiresAt > 0);
  const expiresAt = withRemain.length ? Math.min(...withRemain.map((p) => p.expiresAt)) : 0;
  return { packages, expiresAt };
}

/** 分页读收入账单（/points/v2/bills?type=income），最多 5 页 × 100 条。 */
async function fetchRaccoonBills(c, headers) {
  const items = [];
  const cursors = new Set();
  let cursor = "";
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({ type: "income", "paging.limit": "100" });
    if (cursor) q.set("cursor", cursor);
    const r = await httpJson(`${c.billsUrl}?${q}`, { method: "GET", headers }).catch(() => null);
    if (!r || !r.ok || !r.data) break;
    const d = r.data.data || r.data;
    const list = Array.isArray(d.items) ? d.items : [];
    items.push(...list);
    const next = d.next_cursor ?? (d.paging && d.paging.next_cursor);
    const nextCursor = next == null ? "" : String(next);
    if (!nextCursor || list.length === 0 || cursors.has(nextCursor)) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return items;
}

const raccoon = {
  id: "raccoon",

  /** 渠道私有业务码分类：200114 = 账号在模型调用面被上游整体拒（见 isRaccoonAccountBlocked）。
   *  单独成一档是为了两件事：① 立即冷却该账号（否则通用层当 5xx，每次请求都要白撞一遍 403 +
   *  原地重发 1 秒后再换号）；② 让调用方把上游那句「当前请求无权访问模型服务」改写成本机能
   *  执行的说法（见 server.cjs 的 RACCOON_ACCOUNT_BLOCKED_MSG）。不进渠道降级——这是账号状态，
   *  不是渠道故障，罚渠道会误伤同渠道的其它好号 */
  classifyError(e) {
    if (isRaccoonAccountBlocked(e)) return { kind: "account_blocked", switchable: true, status: 403 };
    return null;
  },

  // 临期预刷新窗口（credits.cjs 用）：小浣熊 access 仅 3h（会话1 §2），若沿用默认 24h，
  // 每轮额度刷新（含定时 30min 一轮）都会触发一次刷新——与桌面端抢同一个 refresh_token
  // 互相作废（掉登录根因）。贴官方 300s 惰性语义，把主动轮换压到接近到期才发生
  refreshWindowSec: 300,

  cfg() {
    return rules.get("headers.json").raccoon;
  },

  /** 模型别名归一：raccoon-chat / raccoon-chat-ml → 官方默认模型（会话3 §4.1） */
  mapModel(model) {
    const m = String(model || "");
    if (/^raccoon-chat(-ml)?$/i.test(m)) return this.cfg().defaultModel;
    return m;
  },

  models() {
    return [...catalogMap("raccoon").values()].map((m) => String(m.id));
  },

  /** 拉取官方模型目录：GET /model_catalog，返回 {default_model, models:[{name,...,params:{context_window,max_tokens},points_multiplier}]}
   *  access 仅 3h，401 时就地刷新一次再重试（chat/额度链路都有，目录拉取原来没有） */
  async fetchModels(account, secrets) {
    let r = await this.fetchModelsOnce(account, secrets);
    if (r.authError) {
      const rr = await refreshTokenLocked(this.id, account, secrets).catch(() => ({ ok: false }));
      if (rr.ok) {
        if (account && account.id) {
          store.updateAccount(account.id, { token: rr.token, refreshToken: rr.refreshToken, status: "online", coolUntil: 0, coolReason: "" });
        }
        r = await this.fetchModelsOnce(account, { token: rr.token, refreshToken: rr.refreshToken });
      }
    }
    if (r.authError) return { ok: false, message: "账号登录态失效（401），请重新登录" };
    return r;
  },

  async fetchModelsOnce(account, secrets) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    const r = await httpJson(c.modelsUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, authError: true, message: "登录态已过期（HTTP 401）" };
    const list = findList(r.data, "models", 0);
    if (!r.ok || !Array.isArray(list) || !list.length) {
      return { ok: false, message: `目录拉取失败（HTTP ${r.status || 0}）${r.message ? " " + r.message : ""}` };
    }
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.name || raw.id || raw.model);
      if (typeof id !== "string" || !id || raw.visible === false) continue;
      const params = (raw && raw.params) || {};
      models.push({
        id,
        name: String(raw.display_name || raw.description || raw.name || id),
        rate: Number(raw.points_multiplier ?? raw.billing_effective_multiplier ?? raw.billing_multiplier) || null,
        capabilities: (() => {
          // 官方 tags 会归一成 "vision"（逆向文档：image/image-understanding → vision）；缺失时退回嗅探
          const byTag = (Array.isArray(raw.tags) ? raw.tags : []).some((t) => /image|vision/i.test(String(t)));
          const img = byTag ? true : sniffImages(raw);
          return capsWithImages(img, { reasoning: true, tools: true });
        })(),
        contextLength: Number(raw.context_window ?? params.context_window) || 0,
        maxOutputTokens: Number(raw.max_tokens ?? params.max_tokens) || 0,
      });
    }
    if (!models.length) return { ok: false, message: "目录为空或无可对话模型" };
    return { ok: true, models };
  },

  /** OpenAI body → raccoon 改写：模型别名归一 + 强制流式 usage；剥离 AgentHub 注入的内部字段，
   *  只留 OpenAI 标准字段（raccoon 上游疑似 LiteLLM，未知字段可能 400）；
   *  max_tokens 缺省时补 80000（官方 hosted 默认值，会话3 §1.3），客户端已发则尊重原值 */
  rewriteBody(model, body) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model);
    out.stream = true;
    if (!out.stream_options || typeof out.stream_options !== "object") out.stream_options = {};
    out.stream_options.include_usage = true;
    // 官方客户端恒发 max_tokens=80000（hosted）；上游对缺失该字段的复杂请求（带 tools/长 prompt）
    // 会静默丢弃不返回字节——表现为 10s 首字节超时，而极简测试连接能过
    if (!out.max_tokens && !out.max_completion_tokens) out.max_tokens = 80000;
    // max_completion_tokens → max_tokens 翻译（新版 OpenAI SDK 客户端发前者）
    if (out.max_completion_tokens != null) {
      const mct = Number(out.max_completion_tokens);
      if (Number.isFinite(mct) && mct > 0 && out.max_tokens == null) out.max_tokens = mct;
      delete out.max_completion_tokens;
    }
    // 内部/非标准字段（不发给上游；其他标准字段如 temperature/top_p/tools 原样透传）
    delete out.conversation_id;
    delete out.conversationId;
    delete out.prompt_cache_key;
    normalizeGlmReasoning(out); // GLM 系：off→low、摘 thinking（上游对 off 直接 400，见函数注释）
    return out;
  },

  /** 对话主流程：纯 OpenAI 协议透传（会话3 §7）。usage 在末尾 usage chunk；错误体 /error 或 顶层 code */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body));
    // 会话头稳定性：同一会话内 X-RACCOON-Session-ID 必须恒定（官方客户端行为）。
    // 原来每请求随机生成，多轮对话时上游看到"新 session 却带完整历史"的逻辑矛盾，
    // 触发风控静默丢弃（真实请求 10s 超时而测试连接通过的根因）。
    // sessionId = sha256(账号uid + 消息指纹)，跨请求稳定；turnId = sessionId + 消息数（第几轮）
    const convKey = (meta && meta.conversationId) || util.stableConvId(body && body.messages) || "";
    const uid = String((account && account.uid) || "anon");
    let sessionId, turnId;
    if (convKey) {
      const seed = crypto.createHash("sha256").update(`raccoon:sess:${uid}:${convKey}`).digest("hex");
      sessionId = `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-a${seed.slice(17, 20)}-${seed.slice(20, 32)}`;
      const turnN = Array.isArray(body && body.messages) ? body.messages.length : 1;
      const tSeed = crypto.createHash("sha256").update(`${seed}:turn:${turnN}`).digest("hex");
      turnId = `${tSeed.slice(0, 8)}-${tSeed.slice(8, 12)}-4${tSeed.slice(13, 16)}-a${tSeed.slice(17, 20)}-${tSeed.slice(20, 32)}`;
    } else {
      sessionId = util.uuid();
      turnId = util.uuid();
    }
    // 官方客户端标题：首条用户消息前 20 字符（认证与令牌会话 §3.3）
    let title = "";
    const msgs = Array.isArray(body && body.messages) ? body.messages : [];
    const firstUser = msgs.find((m) => m && m.role === "user" && typeof m.content === "string");
    if (firstUser) title = String(firstUser.content).replace(/\s+/g, " ").trim().slice(0, 20);
    const headers = raccoonChatHeaders(c, account, secrets, sessionId, turnId, title);
    const { resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    const result = { status: 200, planLimit: false };
    // 首字节达标即清 30s 首字节超时定时器：只在 finally 清的话定时器会在整条流期间一直挂着，
    // 任何超过 30 秒的回答都会被 AbortController 砍断（报原始 AbortError "This operation was aborted"）。
    let settled = false;
    try {
      await pumpSse(resp, (_event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
        const data = parseJson(raw);
        if (!data) return;
        // 错误体：上游失败可能在流内返回 {error:{code,message}} 或 {code:1000007,...}（会话3 §6.1）
        const errObj = data.error || null;
        const codeNum = Number((errObj && errObj.code) ?? (data.choices ? 0 : data.code)) || 0;
        const msgStr = String((errObj && errObj.message) || data.message || "");
        if (errObj || (codeNum && codeNum !== 0 && codeNum !== 200)) {
          const isQuota = codeNum === 1000007 || /insufficient|credit|quota|balance|积分|余额|欠费/i.test(msgStr);
          const status = isQuota ? 402 : codeNum === 401 || codeNum === 200003 ? 401 : codeNum === 429 ? 429 : 502;
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status, code: codeNum, message: msgStr || `上游错误 ${codeNum}` });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          if (choice.delta && Object.keys(choice.delta).length) emit({ type: "delta", delta: choice.delta });
          if (choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message }); // 非流式兜底
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          emit({
            type: "usage",
            // usage 透传完整对象（保留 prompt_tokens_details.cached_tokens / credit 等扩展字段）
            usage: {
              ...data.usage,
              prompt_tokens: Number(data.usage.prompt_tokens ?? data.usage.input_tokens) || 0,
              completion_tokens: Number(data.usage.completion_tokens ?? data.usage.output_tokens) || 0,
              total_tokens: Number(data.usage.total_tokens) || 0,
            },
          });
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 积分余额：GET /points/v1/balance。返回 {available_points,...}，号池取 available_points 作余额。
   *  顶层 code 非 0/200 或 HTTP 401 → authError（会话4 §1：统一 {code,data} 信封） */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    const r = await httpJson(c.balanceUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { authError: true };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (code === 200003 || /authorization_verify_error/i.test(String((r.data && r.data.message) || ""))) return { authError: true };
    if (!r.ok || !r.data || (code !== 0 && code !== 200)) {
      throw new Error(`额度查询失败：HTTP ${r.status}${r.data && r.data.message ? " " + r.data.message : ""}${r.message ? " " + r.message : ""}`);
    }
    const d = r.data.data || r.data;
    const credits = Number(d.available_points ?? d.availablePoints) || 0;
    // 收入账单 → 积分包（「即将到期优先」用）。账单读不到就退回账号级余额，
    // 不影响号本身可用（原来只有 credits 时号池照常工作）。
    try {
      const bills = await fetchRaccoonBills(c, headers);
      const shaped = raccoonCreditPackages(d, bills);
      if (shaped && shaped.packages.length) {
        return { credits, expiresAt: shaped.expiresAt, packages: shaped.packages, raw: d };
      }
    } catch {
      /* 账单读不到：只回余额 */
    }
    return { credits, raw: d };
  },

  /** 签到状态：读 setting_info.daily_point_claim —— claimable=今日可领未领，claimed=今日已领。
   *  （2026-12 改版：旧 desktop/v1/login/points/grant 恒回 granted:false，不再是有效签到通道） */
  async checkinStatus(account, secrets) {
    try {
      const c = this.cfg();
      const headers = raccoonWebHeaders(c, account, secrets);
      const si = await httpJson(c.settingUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (si.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
      const code = Number((si.data && si.data.code) ?? (si.ok ? 0 : -1));
      if (!si.ok || !si.data || (code !== 0 && code !== 200)) {
        return { ok: false, message: (si.data && si.data.message) || si.message || `签到状态查询失败 HTTP ${si.status}` };
      }
      const d = si.data.data || si.data;
      const claim = (d && d.daily_point_claim) || {};
      const credits = Number(d && d.available_points) || 0;
      if (claim.enabled === true && claim.status === "claimable") {
        return { ok: true, checkedIn: false, credits, message: `小浣熊今日每日积分可领取（+${Number(claim.points) || 300}）` };
      }
      if (claim.status === "claimed") return { ok: true, checkedIn: true, credits, message: "小浣熊今日每日积分已领取" };
      return { ok: true, unavailable: true, checkedIn: false, credits, message: `小浣熊每日积分领取当前不可用（${claim.status || "未开放"}）` };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 每日积分领取（2026-12 官方改版后走新两步接口；旧 desktop/v1/login/points/grant
   *  实测恒回 granted:false 且积分不涨，已弃用）。
   *
   *  官方客户端 app.asar（1.3.5）逆向：
   *    ① GET setting_info 读 data.daily_point_claim：enabled===true 且 status==="claimable" 才可领，
   *       status==="claimed" 即今日已领（幂等成功）。
   *    ② POST /points/v2/daily-claim/prepare {} → data.claim_token（含当日 points）。
   *    ③ 阿里云人机校验（popup 滑块，SceneId=1pkmy0x3 / prefix=hk1r5l / region=cn）：
   *       captchaVerifyCallback 第一参数（JSON 串 {sceneId,certifyId,deviceToken,...}）即 captcha_param。
   *    ④ POST /points/v2/daily-claim {claim_token, captcha_param} → data.status==="claimed" 才算成功。
   *
   *  验证码二段流（与 zcode 领取同款）：未带 opts.captcha 且可领 → 返回 {needCaptcha:true, captcha}，
   *  由编排层（index.cjs checkinBatch）手动签到时弹窗过码后带 verifyParam 重调；自动签到不弹窗，
   *  如实标「需人工过码」。 */
  async checkin(account, secrets, opts) {
    const c = this.cfg();
    const headers = raccoonWebHeaders(c, account, secrets);
    const failOf = (body, httpStatus, fallbackMsg) => {
      const errCode = Number(body && body.code);
      const msg = String((body && (body.details || body.message)) || fallbackMsg || `签到失败 HTTP ${httpStatus}`);
      if (errCode === 1000204) return { ok: true, already: true, message: "今日已领取过" };
      if (errCode === 1000201 || errCode === 1000202) {
        return { ok: false, needCaptcha: true, message: "人机校验未通过，请重试" };
      }
      if (errCode === 1000205) return { ok: false, message: `积分领取处理中，请稍后重试（${msg}）` };
      if (errCode === 1000208) return { ok: false, message: `操作过于频繁，请稍后重试（${msg}）` };
      if (errCode === 1000203 || errCode === 1000207) return { ok: false, message: `领取凭证已失效，请重试（${msg}）` };
      return { ok: false, message: msg };
    };

    // ① 当日资格
    const si = await httpJson(c.settingUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (si.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    const siCode = Number((si.data && si.data.code) ?? (si.ok ? 0 : -1));
    if (!si.ok || !si.data || (siCode !== 0 && siCode !== 200)) {
      return { ok: false, message: (si.data && si.data.message) || si.message || `签到失败 HTTP ${si.status}` };
    }
    const siData = si.data.data || si.data;
    const claim = (siData && siData.daily_point_claim) || null;
    if (!claim || claim.enabled !== true) {
      return { ok: true, unavailable: true, message: "小浣熊每日积分领取当前未开放" };
    }
    if (claim.status !== "claimable") {
      if (claim.status === "claimed") return { ok: true, already: true, message: "今日已领取过" };
      return { ok: true, unavailable: true, message: `小浣熊每日积分领取当前不可用（${claim.status || "未开放"}）` };
    }

    // ② 可领：先过人机校验（拿 captcha_param）。官方客户端顺序：先 prepare 拿 claim_token，
    // 再弹验证码，最后 claim（凭证与验证参数先后关系与官方保持一致）
    const verifyParam = opts && opts.captcha && opts.captcha.verifyParam ? String(opts.captcha.verifyParam) : "";
    if (!verifyParam) {
      const prep0 = await httpJson(c.dailyClaimPrepareUrl, { method: "POST", headers, body: "{}" }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (prep0.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
      const prep0Code = Number((prep0.data && prep0.data.code) ?? (prep0.ok ? 0 : -1));
      if (!prep0.ok || !prep0.data || (prep0Code !== 0 && prep0Code !== 200)) {
        return failOf(prep0.data, prep0.status, prep0.message);
      }
      const p0 = prep0.data.data || prep0.data;
      if (!p0 || !p0.claim_token) return { ok: false, message: "领取准备失败：上游未返回 claim_token" };
      return {
        ok: false,
        needCaptcha: true,
        points: Number(claim.points) || 300,
        claimToken: String(p0.claim_token),
        captcha: {
          sceneId: String(c.captchaSceneId || "1pkmy0x3"),
          prefix: String(c.captchaPrefix || "hk1r5l"),
          region: String(c.captchaRegion || "cn"),
          verifyMode: "callback",
        },
        message: "领取每日积分需要完成一次人机校验（滑块），请在弹出的验证窗口中完成",
      };
    }

    // ③ prepare（第二次调用优先复用首次已备好的 claim_token，没有则重新准备）
    let claimToken = opts && opts.claimToken ? String(opts.claimToken) : "";
    if (!claimToken) {
      const prep = await httpJson(c.dailyClaimPrepareUrl, { method: "POST", headers, body: "{}" }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (prep.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
      const prepCode = Number((prep.data && prep.data.code) ?? (prep.ok ? 0 : -1));
      if (!prep.ok || !prep.data || (prepCode !== 0 && prepCode !== 200)) {
        return failOf(prep.data, prep.status, prep.message);
      }
      const pdata = prep.data.data || prep.data;
      if (!pdata || !pdata.claim_token) return { ok: false, message: "领取准备失败：上游未返回 claim_token" };
      claimToken = String(pdata.claim_token);
    }

    // ④ claim：带 claim_token + captcha_param
    const cl = await httpJson(c.dailyClaimUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ claim_token: claimToken, captcha_param: verifyParam }),
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (cl.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    const clCode = Number((cl.data && cl.data.code) ?? (cl.ok ? 0 : -1));
    if (!cl.ok || !cl.data || (clCode !== 0 && clCode !== 200)) {
      return failOf(cl.data, cl.status, cl.message);
    }
    const cd = cl.data.data || cl.data || {};
    const grantedPoints = Number(cd.granted_points) || 0;
    if (cd.status !== "claimed") {
      return { ok: false, message: `每日积分领取未确认（上游状态 ${cd.status || "unknown"}）` };
    }
    return { ok: true, claimed: true, credit: grantedPoints, message: `已领取每日积分（+${grantedPoints}）` };
  },

  /**
   * 首次登录奖励（一次性新手福利，桌面端与手机端各一条端点，同一把 Bearer token、各领一次）。
   * 契约与 raccoon.checkin 的每日 grant 同形：`{code:0,data:{granted,popup?:{points}}}`；
   * granted=false = 此前已发放（幂等成功，不重复加分）。两条端点互不共享额度：
   * 桌面端早已领过的账号，手机端那条照样能拿满。
   *
   * 台账（已领取标记）存账号 meta.onboardingGrants（key → 结算时刻）：
   *   · 台账已结算的任务不发请求 —— 落了标记后续恒跳过（「后续不再领取」）；
   *   · 探测成功（无论 granted 真假）都算落定，返回 settled 增量由编排层写台账 ——
   *     两种结果都代表奖励已落定，这一步就是「已领取」标记的写入口径；
   *   · 探测失败（网络/5xx）不落台账，下次签到/自动签到自然重试（「直到领取成功」）；
   *   · 401 = 凭证失效，整体失败（不落台账，也不对每条任务各撞一次 401）。
   * 串行探测（与签到同一条防风控口径）。实际入账分值以响应 popup.points 为准，
   * 取不到按名义值 3000 兜底（仅用于界面展示与流水摘要）。
   */
  async claimOnboarding(account, secrets) {
    const c = this.cfg();
    const meta = (account && account.meta) || {};
    const ledger = meta.onboardingGrants && typeof meta.onboardingGrants === "object" ? meta.onboardingGrants : {};
    const tasks = [
      { key: "desktop_login_grant", title: "首次电脑端登录奖励", path: c.grantUrl, headers: raccoonWebHeaders(c, account, secrets) },
      { key: "mobile_login_grant", title: "首次手机端登录奖励", path: c.mobileGrantUrl, headers: raccoonMobileHeaders(c, account, secrets) },
    ];
    const now = Date.now();
    const settled = {};
    const results = [];
    let claimed = 0, already = 0, failed = 0, claimedPoints = 0;
    for (const t of tasks) {
      if (Number(ledger[t.key]) > 0) continue;
      const r = await httpJson(t.path, { method: "POST", headers: t.headers, body: "{}" }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
      const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
      if (!r.ok || !r.data || (code !== 0 && code !== 200)) {
        failed++;
        results.push({ key: t.key, title: t.title, ok: false, error: (r.data && r.data.message) || r.message || `HTTP ${r.status}` });
        continue;
      }
      const granted = !!(r.data.data && r.data.data.granted);
      const points = granted ? Number(r.data.data.popup && r.data.data.popup.points) || 3000 : 0;
      settled[t.key] = now;
      claimed++;
      claimedPoints += points;
      if (!granted) already++; // granted=false = 此前已发放，本轮幂等落定（不再入账）
      results.push({ key: t.key, title: t.title, ok: true, already: !granted, points });
    }
    return { ok: failed === 0, settled, results, claimed, already, failed, claimedPoints };
  },

  /** 加油包领取：raccoon 加油包为付费购买（无免费"领取"动作），不支持 → 返回不可用提示 */
  async trial() {
    return { ok: false, message: "小浣熊加油包为付费购买，无免费领取动作" };
  },

  /** Token 刷新：POST /auth/v1/refresh，body 仅 {refresh_token}（会话1 §1.3）。
   *  与桌面端共用 ~/.box-agent/config/auth.json：刷前以文件里的最新 refresh_token 为准
   *  （桌面端可能刚刷过并旋转，用号池快照里的旧值会吃 401 —— 掉登录根因），
   *  刷新成功后原子写回，让两边始终持同一份凭据；文件归属校验不过则绝不碰文件。
   *
   *  refresh_token 是**单副本、用后轮换作废**的凭据，于是"谁手里的是旧值"这件事必然发生
   *  （与同机的桌面端抢）。被拒后按两级兜底依次尝试，全都不成立才判失效：
   *   ① 本机共用文件：重读 auth.json，值变了就用新值再试（同机并发刷新竞态）；
   *   ② access 双保险：refresh 被拒但当前 access 仍在线（userInfo 验通）就不判失效。 */
  async refreshToken(account, secrets) {
    const c = this.cfg();
    const uid = account && account.uid;
    const own0 = raccoonAuth.ownedTokens(uid, secrets && secrets.refreshToken);
    let refreshToken = (own0 && own0.refreshToken) || (secrets && secrets.refreshToken) || "";
    if (!refreshToken) return { ok: false, message: "无 refreshToken，请重新登录或粘贴" };
    const headers = raccoonRefreshHeaders(c, account);
    let rejectCode = 0;       // 401 / 200822，用于失败文案分流

    for (let attempt = 0; attempt < 3; attempt++) {
      const body = JSON.stringify({ refresh_token: refreshToken });
      const r = await httpJson(c.refreshUrl, { method: "POST", headers, body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      const d = (r.data && (r.data.data || r.data)) || null;
      const token = d && (d.access_token || d.accessToken || d.token);
      if (r.ok && token) {
        // 服务端旋转 refresh 就覆盖，不返回则保留旧的（会话1 §1.3；协议支持旋转但不强制）
        const nextRefresh = d.refresh_token || d.refreshToken ? String(d.refresh_token || d.refreshToken) : refreshToken;
        // 回写共用文件（仅当文件确属本号）：桌面端下次刷新读到新值，不再拿旧 refresh 撞 401
        const own = raccoonAuth.ownedTokens(uid, nextRefresh);
        if (own) raccoonAuth.writeTokens({ accessToken: String(token), refreshToken: nextRefresh });
        const sidChanged = noteRaccoonSid(account, String(token));
        return { ok: true, token: String(token), refreshToken: nextRefresh, sidChanged };
      }
      const rejected = r.status === 401 || (r.status === 400 && Number(r.data && r.data.code) === 200822);
      if (!rejected) return { ok: false, message: (d && (d.message || d.msg)) || r.message || `刷新失败 HTTP ${r.status}` };
      rejectCode = Number(r.data && r.data.code) === 200822 ? 200822 : 401;

      // ① 本机共用文件：同机并发刷新可能刚把它换掉
      const own = raccoonAuth.ownedTokens(uid, refreshToken);
      const latest = (own && own.refreshToken) || "";
      if (latest && latest !== refreshToken) {
        refreshToken = latest;
        continue; // 值变了，再试一次
      }

      // ② 双保险容错：如果当前 access_token 依然有效（未过期且 user_info 正常），绝不误判为 expired！
      if (secrets && secrets.token) {
        const u = await this.userInfo(secrets.token, account).catch(() => null);
        if (u && u.uid && String(u.uid) === String(uid)) {
          // 当前 access_token 仍然在线，仅 refresh_token 存在单侧冲突，继续保持 online 态
          return { ok: true, token: secrets.token, refreshToken };
        }
      }
      return { ok: false, expired: true, message: `登录态已过期，请重新登录${raccoonRefreshFailHint(rejectCode)}` };
    }
    return { ok: false, expired: true, message: `登录态已过期（重试后仍被服务端拒绝），请重新登录${raccoonRefreshFailHint(rejectCode)}` };
  },

  /** 用户信息（导入后补全 uid/昵称）：GET /auth/v1/user_info（会话4 §6）。
   *  兼容单参 userInfo(token)（discovery 签名）与双参 userInfo(token, account)（OAuth 上下文） */
  async userInfo(token, account) {
    const c = this.cfg();
    const acc = account || {};
    const headers = raccoonWebHeaders(c, acc, { token });
    const r = await httpJson(c.userInfoUrl, { method: "GET", headers }).catch(() => ({ ok: false, status: 0, data: null }));
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.id || d.user_id || d.uid || ""),
        name: String(d.name || d.nickname || d.user_name || ""),
      };
    }
    // 接口不可用时本地解码兜底：小浣熊 JWT 顶层的 sub 才是账号 ID（iss 是签发方常量、sid 是会话 ID），
    // util.jwtDecode 读不出，必须用 raccoon 自己的口径（tokenUid 的 sub 链，与 discovery.scanRaccoon
    // 完全一致），否则 uid 恒空、或与 OAuth 登录落库的口径不一致导致号池去重失效
    return { uid: raccoonAuth.tokenUid(token), name: "" };
  },
};

// ===== LobsterAI（网易有道龙虾，渠道 id: lobster） =====// 协议事实（2026-10-05 本机实测，见 docs/lobster-反代）：
//   · 鉴权 = Bearer JWT（OAuth 授权码换发；回环回调 http://127.0.0.1:<port>/auth/callback）
//   · 对话 = 原生 OpenAI Chat Completions，但**上游只接受 stream=true**（非流式实测 500）
//   · 业务错误可能藏在 HTTP 200 的 SSE 流里（event:error 帧）→ 必须窥探首块
//   · 签到 = client-activities 三段式（slot → context → actions/check_in），活动按 clientVersion 门禁
//   · 积分 = /api/user/profile-summary 的 totalCreditsRemaining（/api/user/quota 不含活动积分）

const LOBSTER_UA_FALLBACK = "2026.9.23";
// 版本号缓存：签到活动按 clientVersion 下发，旧版本号会拿到 slotState=empty（实测 0.1.0 被隐藏）。
// 1h TTL，失败 10min 后重试（同口径）
let lobsterVersionCache = { val: "", at: 0, failedAt: 0 };

/**
 * MiniMax 系模型的思考链归一：把 content 里的 `<think>…</think>` 抽成 reasoning_content。
 *
 * 实测三例对照（2026-10-05，同一 prompt「说：正常」）：
 *   · MiniMax-M3      → 思考链**混在 content**（`<think>The user just said…`），无 reasoning_content 字段
 *   · glm-5.3-flash   → 独立 `reasoning_content` 字段（1144 字符）
 *   · deepseek-v4-pro → 独立 `reasoning_content` 字段（542 字符）
 *
 * 通用层 server.cjs 只认 `reasoning_content`（server.cjs L435），若不归一，MiniMax 的思考链
 * 会被当正文原样透传（用户看到 "<think>The user simply…"）。
 *
 * 流式注意：标签可能被切成多帧（`<thi` + `nk>`），故用**跨帧状态机**。
 * 状态随 chat() 一次调用创建、调用内共享（见 createThinkSplitter 的用法）。
 */
function createThinkSplitter() {
  let inThink = false;
  let pending = ""; // 可能是半个标签的尾巴（如 "<thi"），留到下一帧判定
  const OPEN = "<think>";
  const CLOSE = "</think>";

  /** 取 s 末尾与 tag 开头匹配的最长前缀长度（把半个标签留到下一帧再判） */
  const tagPrefixLen = (s, tag) => {
    for (let n = Math.min(s.length, tag.length - 1); n > 0; n--) {
      if (s.endsWith(tag.slice(0, n))) return n;
    }
    return 0;
  };

  /** 喂入一段 content，返回 { reasoning, content }（两者都可能为空串）。
   *  注意：疑似半个标签的尾巴会被**推迟到下一帧**才计入 reasoning（可能不是标签），
   *  因此调用方必须按帧累积 reasoning，不能只看最后一帧。 */
  return function split(content) {
    if (typeof content !== "string" || !content) return { reasoning: "", content: "" };
    let buf = pending + content;
    pending = "";
    let reasoning = "";
    let out = "";
    for (;;) {
      if (!inThink) {
        const i = buf.indexOf(OPEN);
        if (i >= 0) {
          out += buf.slice(0, i);
          buf = buf.slice(i + OPEN.length);
          inThink = true;
          continue;
        }
        const keep = tagPrefixLen(buf, OPEN);
        if (keep > 0) {
          out += buf.slice(0, buf.length - keep);
          pending = buf.slice(buf.length - keep);
        } else {
          out += buf;
        }
        break;
      }
      const j = buf.indexOf(CLOSE);
      if (j >= 0) {
        reasoning += buf.slice(0, j);
        buf = buf.slice(j + CLOSE.length);
        inThink = false;
        continue;
      }
      const keep = tagPrefixLen(buf, CLOSE);
      if (keep > 0) {
        reasoning += buf.slice(0, buf.length - keep);
        pending = buf.slice(buf.length - keep);
      } else {
        reasoning += buf;
      }
      break;
    }
    return { reasoning, content: out };
  };
}

/**
 * 把一个 delta 按 <think> 归一：返回 { reasoning, rest }。
 * rest 是改写后的 delta（content 可能被清空/截短）；reasoning 非空时由调用方
 * 挂成独立的 reasoning_content 增量发给通用层。
 * 快路径：既无 <think 也不在 think 段内时原样返回，零开销。
 */
function splitThinkDelta(split, d) {
  const content = d && d.content;
  if (typeof content !== "string" || !content) return { reasoning: "", rest: d };
  if (!content.includes("<think") && !content.includes("</think")) {
    // 不含标签：若上次留下半截标签（pending），仍需喂进去才能判出来
    const r = split(content);
    if (!r.reasoning && r.content === content) return { reasoning: "", rest: d };
    const rest = { ...d };
    if (r.content) rest.content = r.content;
    else delete rest.content;
    return { reasoning: r.reasoning, rest };
  }
  const r = split(content);
  const rest = { ...d };
  if (r.content) rest.content = r.content;
  else delete rest.content;
  return { reasoning: r.reasoning, rest };
}

// ===== ModelScope（魔搭 · 阿里）：官方 OpenAI 兼容 + 魔粒每日任务 =====
// 与其它渠道的本质差异：这是**官方公开 API**（非逆向），对话面零签名零客户端依赖；
// 但「魔粒」任务面在 www.modelscope.cn 的 openapi 上，鉴权是三头同发 + 浏览器上下文，
// 且点赞是有副作用的公开动作（PUT 星标），故 checkin 的动作面与状态面严格分离：
//   checkinStatus = 纯只读（读 earn/rules 与 balance，不产生任何写入）
//   checkin       = 会话触碰（保 daily_active）+ 按剩余额度点赞（幂等：读 today_used 决定次数）
const modelscope = {
  id: "modelscope",

  cfg() {
    return rules.get("headers.json").modelscope;
  },

  /** 对话头：官方网关只认 Bearer（实测三头对 api-inference 非必需，但带上无害且与站点一致） */
  chatHeaders(token) {
    const c = this.cfg();
    return {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    };
  },

  /** 魔粒控制面头：**三头同发 + 浏览器上下文**——缺 UA/Origin/Referer 会被风控中间件
   *  静默忽略（实测：只带 Authorization 时 earn/rules 返回空/异常，补齐后才稳定 200） */
  apiHeaders(token, refererPath) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    return {
      authorization: `Bearer ${token}`,
      "OpenAPI-Token": token,
      "X-Modelfun-Token": token,
      "content-type": "application/json",
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": c.userAgent || "Mozilla/5.0",
      origin: base,
      referer: `${base}${refererPath || c.refererPath || "/my/overview"}`,
    };
  },

  /** Cookie 头（/api/v1 族专用）。
   *
   *  为什么有这个：魔搭端点分两族且**严格互斥**（实测确立，见 rules.cjs 注释）：
   *    「OAuth 可用族」推理 /v1/chat + 魔粒 /openapi/v1/*
   *    「仅 Cookie/ms- 可用族」点赞 /api/v1/mcpServers/* + 令牌管理 /api/v1/users/tokens*
   *  且 ms- 令牌虽能点赞却不触发 daily_active（实测注释：
   *  只有 Web 会话（Cookie）活动才触发日活奖励）⇒ **Cookie 是唯一两全的凭据**。 */
  cookieHeaderOf(secrets) {
    const meta = (secrets && (secrets.meta || secrets.accountMeta)) || {};
    return String(meta[this.cfg().cookieMetaKey] || "").trim();
  },

  /** 星标族头（点赞/列目标共用）：有 Cookie 用 Cookie，否则退 ms- 令牌 */
  starHeaders(secrets, refererPath) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const cookie = this.cookieHeaderOf(secrets);
    const ua = c.userAgent || "Mozilla/5.0";
    const common = {
      "content-type": "application/json",
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": ua,
      origin: base,
      referer: `${base}${refererPath || c.refererPath || "/my/overview"}`,
    };
    if (cookie) return { cookie, ...common };
    // 回退：ms- 令牌（OAuth 令牌在此族会 401，故不尝试）
    const token = String((secrets && secrets.token) || "");
    return { authorization: `Bearer ${token}`, "OpenAPI-Token": token, "X-Modelfun-Token": token, ...common };
  },

  /** 是否有可用于星标族的凭据（Cookie 或 ms- 令牌；OAuth 令牌不算） */
  hasStarCredential(secrets) {
    if (this.cookieHeaderOf(secrets)) return true;
    const tk = String((secrets && secrets.token) || "");
    return !!tk && !tk.startsWith(String(this.cfg().oauthTokenPrefix || "ms_oauth"));
  },

  /** Web 会话触碰（触发 daily_active）。
   *
   *  daily_active 即「注册并登陆，每日登录即可获取」——HAR 抓包确认前端每次页面加载
   *  都会调 /api/v1/users/login/info，故必须**真的走 Web 请求**才算登录事件；纯 OpenAPI
   *  （Bearer）调用不计入日活（实测记录）。
   *
   *  返回 { ok, touched, dead }：dead=true 表示 Cookie 已失效（供上层提示重新授权）。 */
  async webTouch(secrets) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const cookie = this.cookieHeaderOf(secrets);
    if (!cookie) return { ok: false, touched: 0, dead: false, message: "无 Web 会话 Cookie" };
    const ua = c.userAgent || "Mozilla/5.0";
    const htmlHeaders = {
      cookie,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": ua,
      referer: `${base}/`,
    };
    let touched = 0;
    let dead = false;
    const deadRe = new RegExp(c.cookieDeadRe || "not logged in", "i");
    // ① Web 页面触碰（触发 Web 端活跃埋点中间件）
    for (const p of (c.cookieTouchPaths || ["/my/overview", "/"])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: htmlHeaders }).catch(() => ({ ok: false, status: 0 }));
      if (r.status === 401 || r.status === 403) dead = true;
      if (r.ok) touched++;
    }
    // ② 登录事件端点（daily_active 的关键——HAR 抓包确认前端必调）
    const jsonHeaders = { ...htmlHeaders, accept: "application/json, text/plain, */*" };
    for (const p of (c.cookieLoginEventPaths || [])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: jsonHeaders }).catch(() => ({ ok: false, status: 0, data: null }));
      if (r.status === 401 || r.status === 403) dead = true;
      if (deadRe.test(JSON.stringify((r && r.data) || ""))) dead = true;
      if (r.ok) touched++;
    }
    // ③ OpenAPI 轻量端点（魔粒系统激活，Cookie 同样可调）
    for (const p of (c.cookieOpenapiPaths || [])) {
      const r = await httpJson(`${base}${p}`, { method: "GET", headers: jsonHeaders }).catch(() => ({ ok: false }));
      if (r.ok) touched++;
    }
    return { ok: touched > 0 && !dead, touched, dead };
  },

  models() {
    return unionIds([...catalogMap("modelscope").values()].map((m) => String(m.id)), []);
  },

  /** 模型名归一：魔搭模型 id 形如 `deepseek-ai/DeepSeek-V4.1-Flash`（含斜杠，大小写敏感）。
   *  容忍：小写/下划线变体、以及「去掉 owner 前缀」的简写（用户可能只写 DeepSeek-V4.1-Flash） */
  mapModel(model) {
    const m = String(model || "");
    if (!m) return m;
    const catalog = catalogMap("modelscope");
    if (catalog.has(m.toLowerCase())) return catalog.get(m.toLowerCase()).id;
    const norm = m.toLowerCase().replace(/_/g, "-");
    for (const [k, v] of catalog) {
      if (k.replace(/_/g, "-") === norm) return String(v.id);
    }
    // 简写回退：`GLM-5.3-Flash` → `zhipuai/glm-5.3-flash`
    for (const [k, v] of catalog) {
      const tail = k.split("/").pop();
      if (tail === norm || tail.replace(/_/g, "-") === norm) return String(v.id);
    }
    return m;
  },

  /** 请求体改写：官方网关是标准 OpenAI 兼容，需要处理两件事：
   *  ① max_completion_tokens → max_tokens 翻译；
   *  ② **流式必须显式请求 usage**——实测：不带 stream_options.include_usage 时，
   *     上游每个 delta 帧都带 `usage:{prompt_tokens:0,completion_tokens:0,total_tokens:0}`
   *     占位且**不发最终真实帧**，网关侧 token 统计恒为 0；带上后最后一帧
   *     （choices:[] + 真实 usage）才会出现。 */
  rewriteBody(model, body, account) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model || out.model);
    if (out.max_completion_tokens != null && out.max_tokens == null) {
      out.max_tokens = Number(out.max_completion_tokens) || 4096;
    }
    delete out.max_completion_tokens;
    if (out.stream === true) {
      out.stream_options = { ...(out.stream_options || {}), include_usage: true };
    }
    // prompt_cache_key（与其它渠道同款）：账号段硬隔离，跨账号绝不复用同一键。
    // ⚠ 只注入 prompt_cache_key，**不注入 conversation_id**——后者是 WB/raccoon 的厂商私有字段，
    //   对严格的 OpenAI 兼容端点有 400 风险；会话段改用前 3 条消息的稳定指纹（同样满足
    //   「同一会话多轮键稳定」，且不向该端点引入未知字段）。
    //
    // ⚠ 实测结论（2026-10-06，真实账号直连上游）：**魔搭上游不提供前缀缓存**。
    //   · 上游 usage 只有 3 个键：prompt_tokens / completion_tokens / total_tokens，
    //     **完全没有 prompt_tokens_details.cached_tokens**（流式与非流式一致）。
    //   · 带 8KB 长前缀连发 4 次：prompt_tokens 恒为 3345，**无任何折扣**。
    //   · 带上 prompt_cache_key 再连发 4 次：token 数同样不变，HTTP 全 200（**字段被安全忽略，不报 400**）。
    //   ⇒ 本渠道历史记录 cache_read_tokens 全为 0 是**上游不提供该字段**，不是我们记账缺失，
    //     也不是「缓存未命中」。（对照：同机 zcode 95.0% / workbuddy_ai 82.7% / workbuddy 62.7%，
    //     那些渠道的上游确实给缓存字段。）
    //   既然如此为何仍注入？**为与其它渠道保持一致的行为**，且上游若日后启用缓存即自动受益；
    //   代价为零（实测不会引发 400）。
    if (!out.prompt_cache_key) {
      out.prompt_cache_key = util.promptCacheKey((account && account.uid) || "", util.stableConvId(out.messages));
    }
    return out;
  },

  /** 拉取模型目录：GET /v1/models（需 Bearer）。⚠ 清单是「按热度精选」而非全集
   *  （实测 35 个；GLM-5.3-Flash 不在清单内但直调 200）——故清单只用于展示，
   *  不用于可用性判定。返回 {ok, models:[{id,name,...}]} */
  async fetchModels(account, secrets) {
    const c = this.cfg();
    const r = await httpJson(c.modelsUrl, { method: "GET", headers: this.chatHeaders(secrets.token) })
      .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    if (!r.ok || !r.data) return { ok: false, message: `模型目录拉取失败：HTTP ${r.status}${r.message ? " " + r.message : ""}` };
    const list = Array.isArray(r.data.data) ? r.data.data : [];
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.id || raw.modelId);
      if (typeof id !== "string" || !id) continue;
      models.push({
        id,
        name: String((raw && (raw.name || raw.modelName)) || id),
        rate: null, // 魔粒按 tier 计费，非倍率制；不编造 rate
        capabilities: { images: true, reasoning: true, tools: true },
        contextLength: tokenLimit(raw && (raw.contextLength || raw.contextWindow)),
        maxOutputTokens: tokenLimit(raw && (raw.maxOutputTokens || raw.max_output_tokens)),
      });
    }
    if (!models.length) return { ok: false, message: "模型目录为空" };
    return { ok: true, models };
  },

  /** 对话：官方 OpenAI 兼容直通（上游原生支持 stream/tool_calls/reasoning_content，
   *  无需像龙虾那样做思考链归一——实测 reasoning_content 是独立字段） */
  async chat({ account, secrets, model, body, emit }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body, account));
    const headers = this.chatHeaders(secrets.token);
    let resp, cancelTimer;
    try {
      ({ resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) }));
    } catch (e) {
      // 非 2xx 由 fetchStream 抛出（形如「上游 HTTP 403：{...错误体...}」）。
      // 魔搭的 403 有两种**账号侧可自行修复**的前置条件，必须给出可操作指引而非通用 502：
      //   ① 未绑定阿里云账号   → "please bind your Alibaba Cloud account"
      //   ② 已绑定但未实名认证 → "real-name verified"（2026-10-06 双账号实测发现）
      // 二者都属 403；其余 4xx/5xx 原样上抛交由通用分类器处理。
      const text = String((e && e.message) || "");
      if (/HTTP 403/.test(text) && /real-name|realname|实名/i.test(text)) {
        emit({
          type: "error", status: 403, code: 403,
          message: "该魔搭账号绑定的阿里云账号未完成实名认证，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 完成实名后重试。",
        });
        return { status: 403, planLimit: false, needRealName: true };
      }
      if (/HTTP 403/.test(text) && /bind your Alibaba Cloud account|绑定阿里云/i.test(text)) {
        emit({
          type: "error", status: 403, code: 403,
          message: "该魔搭账号尚未绑定阿里云账号，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 绑定后再试。",
        });
        return { status: 403, planLimit: false, needBind: true };
      }
      throw e;
    }
    const result = { status: 200, planLimit: false };

    // ⚠ 非流式响应必须单独处理（2026-10-06 实测踩坑）：
    //   魔搭对 stream:false 返回**单个 application/json 对象**（不是 SSE），内容在
    //   choices[0].message.content。若直接交给 pumpSse，SseScanner 只认 `data:` 行，
    //   整个响应会解析出 **0 帧** → 客户端拿到空回复（连 finish 都没有、usage 为 0），
    //   酷似「模型没回答」。这正是 DSH 默认非流式时必现的空响应缺陷。
    //   （先前误判为「delta 空壳顶掉 message」——那层判断本身没错，但它落在一条永远不会
    //     执行到的路径上，因为整个响应根本没进帧处理逻辑。）
    const ctype = String((resp.headers && resp.headers.get && resp.headers.get("content-type")) || "");
    const looksSse = /text\/event-stream/i.test(ctype);
    if (!looksSse) {
      const bodyText = await resp.text().catch(() => "");
      cancelTimer();
      const data = parseJson(bodyText);
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        emit({ type: "error", status: 502, message: "上游返回了无法解析的响应体" });
        return result;
      }
      const errObj = data.error || null;
      if (errObj) {
        const msg = String(errObj.message || errObj.code || "上游错误");
        const isQuota = /insufficient|quota|balance|魔粒|余额|exceeded/i.test(msg);
        if (isQuota) result.planLimit = true;
        emit({ type: "error", status: isQuota ? 402 : 502, code: errObj.code || 0, message: msg });
        return result;
      }
      const choice = Array.isArray(data.choices) && data.choices[0];
      if (choice) {
        // 非流式优先取 message（真身）；delta 只是伴随的空壳
        const pick = (choice.message && typeof choice.message === "object") ? choice.message : choice.delta;
        if (pick && typeof pick === "object") {
          const clean = {};
          for (const [k, v] of Object.entries(pick)) {
            if (v === null) continue;
            clean[k] = v;
          }
          // 空串 content 也要发：下游据此区分「有响应但内容为空」与「上游无响应」
          if (Object.keys(clean).length) emit({ type: "delta", delta: clean });
        }
        emit({ type: "finish", reason: choice.finish_reason || "stop" });
      }
      if (data.usage) {
        const u = data.usage;
        const pt = Number(u.prompt_tokens ?? u.input_tokens) || 0;
        const ct = Number(u.completion_tokens ?? u.output_tokens) || 0;
        const tt = Number(u.total_tokens) || 0;
        if (pt || ct || tt) emit({ type: "usage", usage: { ...u, prompt_tokens: pt, completion_tokens: ct, total_tokens: tt || pt + ct } });
      }
      return result;
    }

    let settled = false;
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        if (event === "error") {
          const d = parseJson(raw);
          const msg = String((d && (d.message || (d.error && d.error.message))) || raw || "上游返回错误帧").slice(0, 300);
          const isQuota = /insufficient|quota|balance|魔粒|余额|欠费|exceeded/i.test(msg);
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status: isQuota ? 402 : 502, code: (d && d.code) || 0, message: msg });
          return;
        }
        if (raw === "[DONE]") {
          emit({ type: "finish", reason: "" });
          return;
        }
        const data = parseJson(raw);
        // 非对象帧守卫（本仓库既有约定：null/数组/裸标量一律丢弃，防 TypeError 中断整条流）
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        const errObj = data.error || null;
        if (errObj) {
          const msg = String(errObj.message || errObj.code || "上游错误");
          const isQuota = /insufficient|quota|balance|魔粒|余额|exceeded/i.test(msg);
          if (isQuota) result.planLimit = true;
          // 实名认证门槛（实测：绑定阿里云账号但未实名 → 403，错误信息含 real-name verified）：
          // 这是**账号侧可自行修复**的前置条件，不能混成通用 502——否则用户只看到「上游错误」，
          // 不知道要去 accountsettings 做实名。故单独归类为 403 并把可操作指引带进 message。
          const isRealName = /real-name|realname|实名/i.test(msg);
          if (isRealName) {
            emit({
              type: "error", status: 403, code: errObj.code || 0,
              message: "该魔搭账号绑定的阿里云账号未完成实名认证，无法调用推理。请到 https://www.modelscope.cn/my/accountsettings 完成实名后重试。",
            });
            return;
          }
          emit({ type: "error", status: isQuota ? 402 : 502, code: errObj.code || 0, message: msg });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          // ⚠ 非流式响应同时带 delta 与 message（2026-10-06 实测）：
          //   delta   = {role:null, content:"", tool_calls:null, …}   ← 空壳
          //   message = {role:"assistant", content:"正常", …}          ← 真实内容
          // 旧写法 `choice.delta || choice.message` 取到 truthy 的空壳 delta、丢弃真实内容 →
          // 非流式客户端拿到空回复（finish_reason:stop、usage 极小，酷似「模型没回答」）。
          // 改为优先取真正带内容的一方。
          const carries = (o) => !!(o && (
            (typeof o.content === "string" && o.content !== "")
            || (typeof o.reasoning_content === "string" && o.reasoning_content !== "")
            || (Array.isArray(o.tool_calls) && o.tool_calls.length)
            || (Array.isArray(o.function_calls) && o.function_calls.length)
          ));
          const dRaw = choice.delta;
          const mRaw = choice.message;
          const d = carries(dRaw) ? dRaw : (carries(mRaw) ? mRaw : (dRaw || mRaw));
          // 上游 delta 里带一堆 null 占位字段（role:null / tool_calls:null / function_calls:null），
          // 直接透传会让下游 stripEmptyDelta 之外的路径收到无意义空壳；这里剥掉纯 null 字段
          if (d) {
            const clean = {};
            for (const [k, v] of Object.entries(d)) {
              if (v === null) continue;
              if (typeof v === "string" && v === "") {
                // 保留空串 content（[DONE] 前的收尾帧靠它标记结束），丢弃其它空串占位
                if (k !== "content") continue;
              }
              clean[k] = v;
            }
            if (Object.keys(clean).length) emit({ type: "delta", delta: clean });
          }
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          // ⚠ 上游每个 delta 帧都带 usage 字段（实测 18/18 帧），但除最后一帧外全是空壳（全 0）。
          // 若无条件 emit，会把真实 usage 之前的一堆 0 推给上层，聚合器最终拿到 0——
          // 表现为「对话完全正常但 token 统计恒为 0」。故只在有真实数值时 emit。
          const u = data.usage;
          const pt = Number(u.prompt_tokens ?? u.input_tokens) || 0;
          const ct = Number(u.completion_tokens ?? u.output_tokens) || 0;
          const tt = Number(u.total_tokens) || 0;
          if (pt || ct || tt) {
            emit({ type: "usage", usage: { ...u, prompt_tokens: pt, completion_tokens: ct, total_tokens: tt || pt + ct } });
          }
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 魔粒余额：GET /openapi/v1/magicubes/balance → data.total_balance */
  async queryCredits(account, secrets) {
    const r = await this.magicubesGet(secrets, this.cfg().balancePath);
    if (r.authError) return { authError: true };
    if (!r.ok) throw new Error(r.message || "魔粒余额查询失败");
    const d = (r.data && r.data.data) || {};
    const credits = Number(d.total_balance ?? d.available_balance ?? d.balance) || 0;
    return { credits, raw: d };
  },

  /** 魔粒控制面 GET 封装：统一三头 + 错误语义（401/403 → authError，供上层触发重登） */
  async magicubesGet(secrets, path, query) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const url = `${base}${path}${query ? (path.includes("?") ? "&" : "?") + query : ""}`;
    const r = await httpJson(url, { method: "GET", headers: this.apiHeaders(secrets.token) })
      .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    if (!r.ok || !r.data) return { ok: false, message: r.message || `HTTP ${r.status}` };
    // 站点信封：{success:true,data:…}；openapi 直出数据时 data 字段即业务体
    if (r.data.success === false) return { ok: false, message: r.data.message || "上游返回失败" };
    return { ok: true, data: r.data };
  },

  /** 读任务规则表（28 条）：返回原始数组 */
  async fetchEarnRules(secrets) {
    const r = await this.magicubesGet(secrets, this.cfg().earnRulesPath);
    if (!r.ok) return r;
    const list = Array.isArray(r.data && r.data.data) ? r.data.data : [];
    return { ok: true, rules: list };
  },

  /** 读取最近的魔粒发放记录。官网当前使用 type=EARN + page/page_size。 */
  async fetchEarnTransactions(secrets, pageSize) {
    const query = new URLSearchParams({ type: "EARN", page: "1", page_size: String(Number(pageSize) || 20) }).toString();
    const r = await this.magicubesGet(secrets, this.cfg().transactionsPath, query);
    if (!r.ok) return r;
    const d = (r.data && r.data.data) || {};
    const records = Array.isArray(d.records) ? d.records : (Array.isArray(d.list) ? d.list : []);
    return { ok: true, records };
  },

  transactionKey(row) {
    if (!row || typeof row !== "object") return "";
    return String(row.id || row.transaction_id || row.request_id || [row.gmt_created, row.rule_key, row.amount, row.description].join("|"));
  },

  /** 动作后等待上游结算：规则计数、余额、EARN 发放记录任一前进即确认到账。 */
  async waitMagicubeReward(secrets, before, attempts) {
    const max = Math.max(1, Number(attempts) || 4);
    for (let i = 0; i < max; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1200));
      const [rulesResult, balanceResult, txResult] = await Promise.all([
        this.fetchEarnRules(secrets),
        this.magicubesGet(secrets, this.cfg().balancePath),
        this.fetchEarnTransactions(secrets, 20),
      ]);
      const like = rulesResult.ok ? this.ruleOf(rulesResult.rules, this.cfg().ruleLike) : null;
      const used = Number(like && like.today_used) || 0;
      const balance = Number(balanceResult.ok && balanceResult.data && balanceResult.data.data && balanceResult.data.data.total_balance) || 0;
      // before.transactionKeys 为 null = 基线那次拉取失败：不能把「全量记录」当增量，
      // 否则第一轮轮询会把历史 EARN 记录整体误判成新到账（宁可少一个信号，不可假确认）
      const newTransactions = txResult.ok && before.transactionKeys
        ? txResult.records.filter((row) => !before.transactionKeys.has(this.transactionKey(row)))
        : [];
      if (used > before.likeUsed || balance > before.balance || newTransactions.length) {
        return { confirmed: true, used, balance, newTransactions };
      }
    }
    return { confirmed: false, used: before.likeUsed, balance: before.balance, newTransactions: [] };
  },

  /** 从规则表里取某个 rule_key */
  ruleOf(rules, key) {
    return (rules || []).find((x) => String(x && x.rule_key) === String(key)) || null;
  },

  /** 签到状态（**纯只读，零副作用**）：报告每日任务的领取情况与点赞剩余额度。
   *  返回结构对齐其它渠道：{ok, checkedIn, already, reward, message}，
   *  额外带 detail 供号池页展示「200 登录 / 50 绑云 / 40 点赞」的分解。 */
  async checkinStatus(account, secrets) {
    try {
      const c = this.cfg();
      const rr = await this.fetchEarnRules(secrets);
      if (rr.authError) return { ok: false, message: "凭证失效，请重新登录" };
      if (!rr.ok) return { ok: false, message: rr.message || "任务规则查询失败" };
      const rules = rr.rules;
      const daily = this.ruleOf(rules, c.ruleDailyActive);
      const bind = this.ruleOf(rules, c.ruleAliyunBind);
      const like = this.ruleOf(rules, c.ruleLike);
      const likeCap = Number(like && like.daily_cap) || 0;
      const likeUsed = Number(like && like.today_used) || 0;
      const likeRemain = Math.max(likeCap - likeUsed, 0);
      const likeAmount = Number(like && like.amount) || 2;
      // 「已签到」判定：两条每日任务都已领取（daily_cap=1 时 today_remain=0）
      const dailyDone = !!daily && Number(daily.today_remain) === 0 && Number(daily.today_used) > 0;
      const bindDone = !!bind && Number(bind.today_remain) === 0 && Number(bind.today_used) > 0;
      const checkedIn = dailyDone;
      const reward = (Number(daily && daily.amount) || 0) + (Number(bind && bind.amount) || 0);
      const parts = [];
      parts.push(dailyDone ? `登录奖励 ${Number(daily.amount) || 200} 已领` : `登录奖励 ${Number(daily && daily.amount) || 200} 待领`);
      parts.push(bindDone ? `绑云奖励 ${Number(bind && bind.amount) || 50} 已领` : `绑云奖励 ${Number(bind && bind.amount) || 50} 待领`);
      parts.push(likeRemain > 0 ? `点赞可领 ${likeRemain}×${likeAmount}=${likeRemain * likeAmount} 魔粒` : "点赞今日已满");
      return {
        ok: true,
        checkedIn,
        already: checkedIn && likeRemain === 0,
        reward,
        likeRemain,
        likeAmount,
        message: parts.join(" · "),
        detail: { daily, bind, like },
      };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 每日任务执行（**有副作用**：Web 会话触碰 + 点赞）。
   *  幂等设计：先读 today_used/today_remain，只补做剩余次数——重复调用不会超领。
   *
   *  凭据分层（关键，见 rules.cjs 注释与 §2.8）：
   *    ① Web 会话触碰走 **Cookie**（唯一触发 daily_active 的凭据；Bearer 调用不计日活）
   *    ② 点赞走 **Cookie**（OAuth 令牌在此端点被上游 401 拒绝；ms- 令牌可但无日活）
   *    ③ 魔粒余额/规则查询走 **OAuth 令牌**（该族两种凭据都可）
   *  无 Cookie 时降级为 ms- 令牌（能点赞、不计日活），并在结果里**如实标注**，
   *  不再把「无可用凭据」静默吞成「无可点赞目标」——那是本实现早期的缺陷。 */
  async checkin(account, secrets) {
    const c = this.cfg();
    const hasCookie = !!this.cookieHeaderOf(secrets);
    const canStar = this.hasStarCredential(secrets);

    // ① 会话触碰：读余额与规则（Cookie 通道下另有 Web 页面触碰，见 webTouch）
    const before = await this.magicubesGet(secrets, this.cfg().balancePath);
    if (before.authError) return { ok: false, message: "凭证失效，请重新登录" };
    if (!before.ok) return { ok: false, message: before.message || "会话触碰失败" };
    const balBefore = Number((before.data && before.data.data && before.data.data.total_balance)) || 0;

    // ①b Web 会话触碰（Cookie 专用）：这是 daily_active 的真正触发条件
    let web = null;
    if (hasCookie) {
      web = await this.webTouch(secrets).catch((e) => ({ ok: false, touched: 0, dead: false, message: String((e && e.message) || e) }));
      if (web && web.dead) {
        return {
          ok: false, needReauth: true,
          message: "Web 会话 Cookie 已失效（无法触发每日登录奖励与点赞），请在「添加账号」里重新完成一次 OAuth 授权以刷新会话",
        };
      }
    }

    const rr = await this.fetchEarnRules(secrets);
    if (!rr.ok) return { ok: false, message: rr.message || "任务规则查询失败" };
    const daily = this.ruleOf(rr.rules, c.ruleDailyActive);
    const bind = this.ruleOf(rr.rules, c.ruleAliyunBind);
    const like = this.ruleOf(rr.rules, c.ruleLike);
    const dailyAmt = Number(daily && daily.amount) || 0;
    const bindAmt = Number(bind && bind.amount) || 0;

    // 点赞确认基线必须在 webTouch / 规则读取之后再取：daily_active 的 200 魔粒是 webTouch
    // 触发的异步入账，拿 checkin 开头（webTouch 之前）的余额当基线，会把日活奖励的余额跳变
    // 误算成首个点赞的到账凭据，放过一个其实没发分的星标。gained 的口径仍用开头的
    // balBefore（它本来就该包含日活/绑云奖励的总增量）。
    const likeBase = await this.magicubesGet(secrets, this.cfg().balancePath);
    const likeBaseBal = Number((likeBase.ok && likeBase.data && likeBase.data.data && likeBase.data.data.total_balance)) || 0;
    const beforeTransactions = await this.fetchEarnTransactions(secrets, 20);
    // 基线失败时不启用「发放记录增量」信号（见 waitMagicubeReward 里的 null 判据）
    const txBaselineOk = !!beforeTransactions.ok;
    const transactionKeys = new Set((txBaselineOk ? beforeTransactions.records : []).map((row) => this.transactionKey(row)));

    // ② 点赞：按剩余额度补做（需要星标族凭据）
    const cap = Math.min(Number(like && like.daily_cap) || 0, Number(c.likeHardCap) || 25);
    const used = Number(like && like.today_used) || 0;
    const remain = Math.max(cap - used, 0);
    let liked = 0;
    let confirmedLikes = 0;
    let likeErr = "";
    let confirmedBalance = likeBase.ok ? likeBaseBal : balBefore;
    let confirmedUsed = used;
    if (remain > 0 && !canStar) {
      // 无星标族凭据：如实说明，而不是伪装成「无目标」
      likeErr = "点赞需 Web 会话（Cookie）或 ms- 令牌，当前账号只有 OAuth 令牌——请重新 OAuth 授权（应用内窗口会自动获取会话）";
    } else if (remain > 0) {
      const targetResult = await this.fetchLikeTargetsResult(secrets, remain + 5);
      if (!targetResult.ok) {
        return { ok: false, message: targetResult.message || "点赞目标查询失败" };
      }
      const targets = targetResult.targets;
      if (!targets.length) likeErr = "未找到可执行的社区互动目标，且本次未获得魔粒";
      for (const t of targets) {
        if (liked >= remain) break;
        const okOne = await this.likeOne(secrets, t).catch(() => false);
        if (!okOne) continue;
        liked++;
        const verified = await this.waitMagicubeReward(secrets, {
          balance: confirmedBalance,
          likeUsed: confirmedUsed,
          transactionKeys: txBaselineOk ? transactionKeys : null,
        }, 4);
        if (!verified.confirmed) {
          likeErr = "社区互动已完成，但官方规则、余额和发放记录均未确认奖励；已停止继续操作";
          break;
        }
        confirmedLikes++;
        confirmedBalance = verified.balance;
        confirmedUsed = verified.used;
        if (txBaselineOk) for (const row of verified.newTransactions) transactionKeys.add(this.transactionKey(row));
        await new Promise((r) => setTimeout(r, (Number(c.likeDelayMinMs) || 400) + Math.floor(Math.random() * ((Number(c.likeDelayMaxMs) || 900) - (Number(c.likeDelayMinMs) || 400)))));
      }
      if (liked === 0 && !likeErr) likeErr = "点赞未成功（凭据可能无权调用该端点）";
    }

    // ③ 复核：重读规则 + 余额（防「接口成功但没发分」）
    const afterRules = await this.fetchEarnRules(secrets);
    const afterBal = await this.magicubesGet(secrets, this.cfg().balancePath);
    const balAfter = Number((afterBal.ok && afterBal.data && afterBal.data.data && afterBal.data.data.total_balance)) || 0;
    const likeAfter = afterRules.ok ? this.ruleOf(afterRules.rules, c.ruleLike) : null;
    const likeUsedAfter = Number(likeAfter && likeAfter.today_used) || used;
    const delta = balAfter - balBefore;
    const gained = delta > 0 ? delta : 0;

    // 星标接口成功只代表社区动作成功，不能证明魔粒已经发放。只有规则计数或余额
    // 实际前进才算任务领取成功，避免把「点赞成功但官网仍为 0」误报为签到成功。
    const progressed = confirmedLikes > 0 || (likeUsedAfter > used) || (gained > 0);
    const msgs = [];
    if (dailyAmt && Number(daily && daily.today_used) > 0) msgs.push(`登录奖励 ${dailyAmt} 已领`);
    if (bindAmt && Number(bind && bind.today_used) > 0) msgs.push(`绑云奖励 ${bindAmt} 已领`);
    if (confirmedLikes > 0) msgs.push(`完成并确认奖励 ${confirmedLikes} 次`);
    if (liked > confirmedLikes) msgs.push(likeErr || `另有 ${liked - confirmedLikes} 次互动未确认奖励`);
    else if (likeErr) msgs.push(likeErr);
    if (gained > 0) msgs.push(`余额 +${gained}`);
    // 降级提示：无 Cookie 时明确告知日活拿不到（避免用户以为签到成功了）
    if (!hasCookie && canStar) msgs.push("（当前无 Web 会话，daily_active 登录奖励需 Cookie 才能触发；重新 OAuth 授权可自动获取）");
    return {
      ok: progressed || remain === 0,
      already: remain === 0 && !progressed,
      claimed: progressed,
      liked,
      confirmedLikes,
      gained,
      balance: balAfter,
      hasCookie,
      webTouched: web ? web.touched : 0,
      message: msgs.length ? msgs.join(" · ") : "无可执行任务（今日已全部完成）",
    };
  },

  /** 列可点赞目标：PUT /api/v1/dolphin/mcpServers（分页体）→ Data.McpServer.McpServers[]，
   *  过滤掉已星标（AlreadyStar），按需取够 needed 个
   *  ⚠ 走 Cookie 通道：该端点在「仅 Cookie/ms- 可用族」里，OAuth 令牌调会 401 */
  async fetchLikeTargets(secrets, needed) {
    const r = await this.fetchLikeTargetsResult(secrets, needed);
    return r.ok ? r.targets : [];
  },

  /** 列目标的诊断形态：空数组与请求失败必须区分，避免把 Cookie 失效伪装成今日已完成。 */
  async fetchLikeTargetsResult(secrets, needed) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const out = [];
    const seen = new Set();
    const pageSize = Math.max(1, Number(c.mcpPageSize) || 30);
    const maxScanPages = Math.max(1, Number(c.mcpMaxScanPages) || 20);
    let totalPages = maxScanPages;
    for (let page = 1; page <= Math.min(totalPages, maxScanPages) && out.length < needed; page++) {
      const body = JSON.stringify({ PageSize: pageSize, PageNumber: page, Query: "", Criterion: [] });
      const r = await httpJson(`${base}${c.mcpServersPath}`, { method: "PUT", headers: this.starHeaders(secrets), body })
        .catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
      if (!r.ok || !r.data) {
        return { ok: false, targets: [], message: r.status === 401 || r.status === 403 ? "Web 会话已失效，请重新 OAuth 授权" : `点赞目标查询失败：${r.message || `HTTP ${r.status || 0}`}` };
      }
      if (r.data.Success === false) {
        return { ok: false, targets: [], message: String(r.data.Message || r.data.message || "点赞目标查询被上游拒绝") };
      }
      const bucket = ((r.data.Data || {}).McpServer || {});
      const servers = Array.isArray(bucket.McpServers) ? bucket.McpServers : [];
      const totalCount = Number(bucket.TotalCount);
      if (Number.isFinite(totalCount) && totalCount >= 0) totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      if (!servers.length) break;
      for (const s of servers) {
        if (out.length >= needed) break;
        const path = s.Path || s.FromSitePath || s.Namespace;
        const name = s.Name;
        if (!path || !name) continue;
        if (s.AlreadyStar) continue;
        const key = `${path}/${name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ path, name, key });
      }
    }
    return { ok: true, targets: out };
  },

  /** 点赞单个 MCP 服务：PUT /api/v1/mcpServers/{path}/{name}/stars
   *  ⚠ 这是**对外可见**的动作（星标会展示在 MCP 服务页与用户动态），
   *  故仅在 checkin 被显式调用时执行，checkinStatus 绝不触发
   *  ⚠ 走 Cookie 通道（同 fetchLikeTargets）；无 Cookie 时回退 ms- 令牌（能点赞但不计日活） */
  async likeOne(secrets, target) {
    const c = this.cfg();
    const base = String(c.apiBase || "https://www.modelscope.cn").replace(/\/+$/, "");
    const url = `${base}${c.starPathPrefix}/${target.path}/${target.name}/stars`;
    const headers = this.starHeaders(secrets, `/mcp/servers/${target.path}/${target.name}`);
    const r = await httpJson(url, { method: "PUT", headers, body: "{}" })
      .catch(() => ({ ok: false, data: null }));
    if (!r.ok || !r.data) return false;
    return !!(r.data.Success || r.data.Code === 200);
  },

  /** 魔搭无「加油包」类领取动作 */
  async trial() {
    return { ok: false, message: "ModelScope 无加油包领取动作" };
  },

  /** 令牌续期（OAuth 路径专用）：**由编排层注入实现**。
   *
   *  为什么不在适配器里直接 require discovery：discovery.cjs 顶部 require 了本模块
   *  （`const adapters = require("./adapters.cjs")`），反向 require 会形成循环依赖
   *  （Node 下取到半初始化模块 → undefined）。故与 qoderAdapter 同款处理：依赖注入。
   *  index.cjs 启动时调用 setModelScopeRefresh() 把 discovery.refreshModelScopeToken 注入进来。
   *
   *  ⚠ 上游约束（实测）：① refresh_token 一次性轮换 → 成功后必须把新值写回账号；
   *    ② OAuth 错误以 HTTP 200 + body.error 返回 → 判定在注入的实现内完成。 */
  async refreshToken(account, secrets) {
    const refresh = String((secrets && secrets.refreshToken) || "").trim();
    if (!refresh) {
      return { ok: false, terminal: true, message: "该账号是粘贴令牌入池（无 refresh_token），令牌失效后请到魔搭「访问令牌」页面重新生成并粘贴" };
    }
    if (typeof modelScopeRefreshImpl !== "function") {
      return { ok: false, terminal: true, message: "续期实现未注入（编排层未初始化），请重新执行 OAuth 登录" };
    }
    const meta = (account && account.meta) || {};
    const clientId = String(meta.oauthClientId || "");
    // clientSecret 落库时经 DPAPI 加密（msCookie 同款），此处解回明文（兼容存量明文）
    const clientSecret = config.decryptSecret(String(meta.oauthClientSecret || ""));
    if (!clientId || !clientSecret) {
      return { ok: false, terminal: true, message: "缺少 OAuth 客户端信息（meta.oauthClientId/Secret），无法续期，请重新执行 OAuth 登录" };
    }
    const r = await modelScopeRefreshImpl(clientId, clientSecret, refresh).catch((e) => ({ ok: false, message: String((e && e.message) || e) }));
    if (!r.ok) {
      // invalid_grant 是终止性的（refresh 已被轮换消耗或吊销）——交由上层判 relogin
      const terminal = /invalid_grant|invalid_client|expired/i.test(String(r.message || ""));
      return { ok: false, terminal, message: r.message };
    }
    return { ok: true, token: r.token, refreshToken: r.refreshToken, expiresAt: r.expiresAt, rotated: r.rotated };
  },
};

/** ModelScope 续期实现注入点（避免 adapters ↔ discovery 循环依赖，见 refreshToken 注释） */
let modelScopeRefreshImpl = null;
function setModelScopeRefresh(fn) {
  modelScopeRefreshImpl = typeof fn === "function" ? fn : null;
}

/** LobsterAI（有道）逐包：profile-summary 的 creditItems[] → 到期日历的包行。三条实测口径：
 *  · 上游**不下发逐包面值** ⇒ total 落 -1 =「不给总额」（渲染成「5297 / —」）。
 *    落 0 会被读成「已用完」，落别的数字就是编出来的。
 *  · expiresAt 是 string|null，且可能是空格形式 "2099-01-01 00:00:00"；统一走 normalizeExpiryMs
 *    （它认 ISO / 空格形式 / 秒毫秒，并把远未来哨兵夹成 0 = 长期有效）。
 *  · creditsRemaining 是浮点且**可为负**（欠额）。负值一律夹成 0：既因为「已用完」才是它的真实
 *    语义，更因为 -1 在本项目是「不限」哨兵，透下去会把整号余额派生成无限、绕开 cost-first 路由。
 *  非数组 / 空数组 ⇒ []，调用方回落到账号级聚合行（上游结构变更时不会把余额读成 0）。 */
function lobsterCreditPackages(items) {
  if (!Array.isArray(items) || !items.length) return [];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const remaining = Number(it.creditsRemaining ?? it.credits_remaining);
    if (!Number.isFinite(remaining)) continue;
    out.push({
      code: String(it.type || `item${out.length}`).slice(0, 128),
      name: String(it.label || it.labelEn || it.type || "积分包").slice(0, 128),
      total: -1,
      used: 0,
      remaining: Math.max(0, remaining),
      expiresAt: util.normalizeExpiryMs(it.expiresAt ?? it.expires_at),
      ord: out.length,
    });
  }
  return out;
}

const lobster = {
  id: "lobster",

  cfg() {
    return rules.get("headers.json").lobster;
  },

  /** 授权/刷新/积分等控制面头（无需 Bearer） */
  authHeaders(extra) {
    const c = this.cfg();
    return {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": `${c.clientName || "LobsterAI"}/${this.version()}`,
      ...(extra || {}),
    };
  },

  /** 对话头：Bearer + 客户端能力/版本头（官方客户端实测值） */
  chatHeaders(token, version) {
    const c = this.cfg();
    const ver = version || this.version();
    return {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
      "user-agent": `${c.clientName || "LobsterAI"}/${ver}`,
      "X-LobsterAI-Client-Capabilities": c.clientCapabilities || "kimi-k3-agentic-v1",
      "X-LobsterAI-Client-Version": ver,
    };
  },

  /** 当前客户端版本号：优先官方更新接口（缓存 1h），失败回落配置常量。
   *  签到活动按版本门禁——低于 2026.9.4 会被服务端隐藏（实测 0.1.0 → slotState=empty） */
  version() {
    const c = this.cfg();
    const now = Date.now();
    if (lobsterVersionCache.val && now - lobsterVersionCache.at < 3600000) return lobsterVersionCache.val;
    if (lobsterVersionCache.failedAt && now - lobsterVersionCache.failedAt < 600000) {
      return lobsterVersionCache.val || c.clientVersion || LOBSTER_UA_FALLBACK;
    }
    return lobsterVersionCache.val || c.clientVersion || LOBSTER_UA_FALLBACK;
  },

  /** 异步刷新版本号（签到/拉目录前调用，拿不到就用缓存/兜底） */
  async refreshVersion() {
    const c = this.cfg();
    const now = Date.now();
    if (lobsterVersionCache.val && now - lobsterVersionCache.at < 3600000) return lobsterVersionCache.val;
    const fallback = c.clientVersion || LOBSTER_UA_FALLBACK;
    const r = await httpJson(c.versionUrl, { method: "GET", headers: { accept: "application/json" } }).catch(() => null);
    const v = r && r.ok && r.data && r.data.data && r.data.data.value && r.data.data.value.version;
    if (v && /^\d{4}\.\d+/.test(String(v))) {
      lobsterVersionCache = { val: String(v), at: now, failedAt: 0 };
      return String(v);
    }
    lobsterVersionCache = { val: lobsterVersionCache.val || fallback, at: 0, failedAt: now };
    return lobsterVersionCache.val;
  },

  models() {
    return unionIds([...catalogMap("lobster").values()].map((m) => String(m.id)), []);
  },

  /** 模型名归一：龙虾模型 id 与 OpenAI 同名直传；容忍下划线变体 */
  mapModel(model) {
    const m = String(model || "");
    const catalog = catalogMap("lobster");
    if (catalog.has(m.toLowerCase())) return catalog.get(m.toLowerCase()).id;
    const norm = m.toLowerCase().replace(/_/g, "-");
    for (const [k, v] of catalog) {
      if (k.replace(/_/g, "-") === norm) return String(v.id);
    }
    return m;
  },

  /** 拉取官方模型目录：优先 GET /api/models/available（Bearer，含账号可见范围），
   *  Bearer 目录不可用（未登录/凭证失效/上游异常）时回退**公开** GET /api/models/pricing-catalog
   *  ——官方文档 2026-08-27-more-models.md 标注其 remains public，实测无需鉴权，含完整
   *  modelId/contextWindow/supportsImage/supportsThinking/costMultiplier。两者都失败才报错。
   *  返回 {code,data:[{modelId,modelName,provider,apiFormat,supportsImage,supportsThinking,
   *  contextWindow,explicitContextCache,thinkingConfig}]}（字段实证自官方开源仓库
   *  docs/server-integration/2026-06-24-explicit-context-cache-models.md 与
   *  specs/features/model-thinking-level-control） */
  async fetchModels(account, secrets) {
    let r = await this.fetchModelsOnce(account, secrets);
    if (r.authError) {
      const rr = await refreshTokenLocked(this.id, account, secrets).catch(() => ({ ok: false }));
      if (rr.ok) {
        if (account && account.id) {
          store.updateAccount(account.id, { token: rr.token, refreshToken: rr.refreshToken, status: "online", coolUntil: 0, coolReason: "" });
        }
        r = await this.fetchModelsOnce(account, { token: rr.token, refreshToken: rr.refreshToken });
      }
    }
    if (r.ok) return r;
    // Bearer 目录拉不动时不直接判失败：公开定价目录仍能给出完整清单与真实元数据
    // （入口 IPC 要求号池有 online 账号；凭证失效但账号仍在池里时，这个兜底让目录照样能刷新）
    const pub = await this.fetchModelsPublic(account).catch(() => ({ ok: false }));
    if (pub.ok) return pub;
    return r.authError ? { ok: false, message: "账号登录态失效（401），请重新登录" } : r;
  },

  /** 公开定价目录（无需鉴权，权威兜底源）：{data:{textModels:[{modelId,modelName,contextWindow,
   *  supportsImage,supportsThinking,costMultiplier,freeAccess,...}]}}（另有 imageModels/videoModels，
   *  非文本对话、本渠道不接入） */
  async fetchModelsPublic() {
    const c = this.cfg();
    if (!c.pricingCatalogUrl) return { ok: false, message: "未配置公开目录端点" };
    const r = await httpJson(c.pricingCatalogUrl, { method: "GET", headers: { accept: "application/json" } }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const list = (r.data && r.data.data && Array.isArray(r.data.data.textModels) && r.data.data.textModels) || null;
    if (!r.ok || !list || !list.length) return { ok: false, message: `公开目录拉取失败（HTTP ${r.status || 0}）` };
    const models = [];
    for (const raw of list) {
      const id = raw && raw.modelId;
      if (typeof id !== "string" || !id) continue;
      const img = typeof raw.supportsImage === "boolean" ? raw.supportsImage : undefined;
      const think = typeof raw.supportsThinking === "boolean" ? raw.supportsThinking : undefined;
      const rate = Number(raw.costMultiplier);
      models.push({
        id,
        name: String(raw.modelName || id),
        rate: Number.isFinite(rate) ? rate : null,
        capabilities: capsWithImages(img, { reasoning: think !== false, tools: true }),
        contextLength: tokenLimit(raw.contextWindow),
        maxOutputTokens: tokenLimit(raw.maxOutputTokens),
      });
    }
    if (!models.length) return { ok: false, message: "公开目录为空或无可对话模型" };
    return { ok: true, models };
  },

  async fetchModelsOnce(account, secrets) {
    const c = this.cfg();
    const headers = this.chatHeaders(secrets.token);
    const r = await httpJson(c.modelsUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "登录态已过期（HTTP 401）" };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    const list = (r.data && Array.isArray(r.data.data) && r.data.data) || findList(r.data, "data", 0);
    if (!r.ok || code !== 0 || !Array.isArray(list) || !list.length) {
      return { ok: false, message: `目录拉取失败（HTTP ${r.status || 0}${r.data && r.data.message ? " " + r.data.message : ""}）` };
    }
    const models = [];
    for (const raw of list) {
      const id = raw && (raw.modelId || raw.model_id || raw.id);
      if (typeof id !== "string" || !id) continue;
      const name = String(raw.modelName || raw.model_name || id);
      // 能力位优先取服务端显式声明（supportsImage/supportsThinking），缺失才嗅探。
      // 绝不编造：sniffImages 无信号时返回 undefined（=未声明），capsWithImages 会省略该键
      const imgDeclared = typeof raw.supportsImage === "boolean" ? raw.supportsImage : undefined;
      const thinkDeclared = typeof raw.supportsThinking === "boolean" ? raw.supportsThinking : undefined;
      const img = imgDeclared !== undefined ? imgDeclared : (sniffImages(raw) ?? (/v-turbo|vision|-vl\b/i.test(id) ? true : undefined));
      models.push({
        id,
        name,
        rate: null,
        capabilities: capsWithImages(img, { reasoning: thinkDeclared !== false, tools: true }),
        // contextWindow 缺失一律 0（未知）——官方对 null 值由客户端回落 OpenClaw 默认 200k，
        // 但本仓库约定「模型上限类字段绝不给编造的默认值」（假值会让客户端误判上下文溢出）
        contextLength: tokenLimit(raw.contextWindow ?? raw.context_length ?? raw.contextLength),
        maxOutputTokens: tokenLimit(raw.maxOutputTokens || raw.max_tokens),
      });
    }
    if (!models.length) return { ok: false, message: "目录为空或无可对话模型" };
    return { ok: true, models };
  },

  /** OpenAI body → lobster 改写：强制 stream=true（上游只支持流式）、归一 tool_choice、
   *  剥离 AgentHub 注入的内部字段 */
  rewriteBody(model, body) {
    const out = { ...(body || {}) };
    out.model = this.mapModel(model);
    // 上游只支持流式（实测 stream:false → 500），必须强制开启
    out.stream = true;
    if (!out.stream_options || typeof out.stream_options !== "object") out.stream_options = {};
    out.stream_options.include_usage = true;
    // tool_choice 归一：空串/none/null 一律删除（上游不接受）
    if ("tool_choice" in out) {
      const tc = out.tool_choice;
      if (tc == null || tc === "" || tc === "none") delete out.tool_choice;
    }
    delete out.conversation_id;
    delete out.conversationId;
    delete out.prompt_cache_key;
    return out;
  },

  /** 对话主流程：原生 OpenAI SSE 透传。
   *  ⚠ 龙虾会把部分业务错误（额度不足等）藏在 HTTP 200 的 SSE 流首（event:error 帧），
   *  若不窥探会表现为「空内容的正常响应」穿透到客户端 → 必须识别并按错误处理 */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const payload = JSON.stringify(this.rewriteBody(model, body));
    const headers = this.chatHeaders(secrets.token);
    const { resp, cancelTimer } = await fetchStream(c.chatUrl, { method: "POST", headers, body: payload, firstByteMs: firstByteBudgetMs(payload) });
    const result = { status: 200, planLimit: false };
    // MiniMax 系把思考链塞在 content 里（<think>…</think>）→ 按帧状态机抽成 reasoning_content。
    // 状态必须每次 chat() 新建（跨帧共享，但绝不跨请求残留）
    const thinkSplit = createThinkSplitter();
    let settled = false;
    try {
      await pumpSse(resp, (event, raw) => {
        if (!settled) {
          settled = true;
          cancelTimer();
        }
        // 流内错误帧（event:error 或 data 里带 error 对象）
        if (event === "error") {
          const d = parseJson(raw);
          const msg = String((d && (d.message || (d.error && d.error.message))) || raw || "上游返回错误帧").slice(0, 300);
          const isQuota = /insufficient|credit|quota|balance|积分|余额|欠费|40201/i.test(msg);
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status: isQuota ? 402 : 502, code: (d && d.code) || 0, message: msg });
          return;
        }
        if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
        const data = parseJson(raw);
        // 非对象帧一律丢弃：上游可能夹字面量 null / 数组 / 裸字符串（Qoder 渠道实证过
        // body:"null" 帧——JSON.parse 得 null 后访问 .choices 抛 TypeError，整条流以
        // 内部异常中断，用户看到 "Cannot read properties of null"）。`!data` 只挡 falsy，
        // 故这里显式判类型，覆盖 [] / "abc" / 123 这类 truthy 非对象值
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        const errObj = data.error || null;
        const codeNum = Number((errObj && errObj.code) ?? (data.choices ? 0 : data.code)) || 0;
        const msgStr = String((errObj && errObj.message) || data.message || "");
        if (errObj || (codeNum && codeNum !== 0 && codeNum !== 200)) {
          const isQuota = codeNum === 40201 || /insufficient|credit|quota|balance|积分|余额|欠费/i.test(msgStr);
          const status = isQuota ? 402 : codeNum === 401 ? 401 : codeNum === 429 ? 429 : 502;
          if (isQuota) result.planLimit = true;
          emit({ type: "error", status, code: codeNum, message: msgStr || `上游错误 ${codeNum}` });
          return;
        }
        const choice = Array.isArray(data.choices) && data.choices[0];
        if (choice) {
          const d = choice.delta || choice.message;
          if (d && Object.keys(d).length) {
            // MiniMax 系（M3 / M3.1）把思考链以 `<think>…</think>` 文本塞在 content 里，
            // 而不是像 GLM / DeepSeek 那样用独立的 reasoning_content 字段（实测三例对照）。
            // 通用层 server.cjs 只认 reasoning_content，若不在此归一，思考链会被当正文
            // 原样透传给客户端（用户看到一堆 "<think>The user simply…"）。
            // 归一方式：把 content 里的 think 段抽出来改挂 reasoning_content，与其它模型对齐。
            const norm = splitThinkDelta(thinkSplit, d);
            if (norm.reasoning) emit({ type: "delta", delta: { reasoning_content: norm.reasoning } });
            if (norm.rest && Object.keys(norm.rest).length) emit({ type: "delta", delta: norm.rest });
          }
          if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
        }
        if (data.usage) {
          emit({
            type: "usage",
            usage: {
              ...data.usage,
              prompt_tokens: Number(data.usage.prompt_tokens ?? data.usage.input_tokens) || 0,
              completion_tokens: Number(data.usage.completion_tokens ?? data.usage.output_tokens) || 0,
              total_tokens: Number(data.usage.total_tokens) || 0,
            },
          });
        }
      });
    } finally {
      cancelTimer();
    }
    return result;
  },

  /** 积分余额：GET /api/user/profile-summary → data.totalCreditsRemaining（含活动积分） */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    const headers = this.chatHeaders(secrets.token);
    const r = await httpJson(c.balanceUrl, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { authError: true };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || !r.data || code !== 0) {
      throw new Error(`额度查询失败：HTTP ${r.status}${r.data && r.data.message ? " " + r.data.message : ""}${r.message ? " " + r.message : ""}`);
    }
    const d = r.data.data || r.data;
    const credits = Number(d.totalCreditsRemaining ?? d.total_credits_remaining ?? d.remainingCredits) || 0;
    return { credits, packages: lobsterCreditPackages(d.creditItems ?? d.credit_items), raw: d };
  },

  /** 签到状态：读活动 context 的 claimedToday（不消费签到动作） */
  async checkinStatus(account, secrets) {
    try {
      const c = this.cfg();
      const version = await this.refreshVersion();
      const slot = await this.fetchSlot(secrets, version);
      if (!slot.ok) return { ok: false, message: slot.message };
      if (!slot.activity) return { ok: true, unavailable: true, checkedIn: false, message: "当前没有可参与的签到活动（活动按客户端版本下发）" };
      const ctx = await this.fetchContext(secrets, slot.activity.activityCode, slot.activity.configRevision, version);
      if (!ctx.ok) return { ok: false, message: ctx.message };
      const claimed = !!(ctx.state && ctx.state.claimedToday);
      return {
        ok: true,
        checkedIn: claimed,
        already: claimed,
        reward: Number(ctx.state && ctx.state.rewardCredits) || 0,
        message: claimed ? "今日已签到" : `今日未签到（可得 ${Number(ctx.state && ctx.state.rewardCredits) || 0} 积分）`,
      };
    } catch (e) {
      return { ok: false, message: String((e && e.message) || e) };
    }
  },

  /** 活动槽：GET /api/client-activities/slot?placement=…&clientVersion=… */
  async fetchSlot(secrets, version) {
    const c = this.cfg();
    const u = `${c.activitySlotUrl}?placement=${encodeURIComponent(c.checkinPlacement || "desktop_sidebar")}&clientVersion=${encodeURIComponent(version)}&containerApiVersion=2&platform=win32`;
    const r = await httpJson(u, { method: "GET", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || code !== 0 || !r.data) return { ok: false, message: (r.data && r.data.message) || r.message || `活动查询失败 HTTP ${r.status}` };
    const d = r.data.data || {};
    // slotState=empty 表示该版本号看不到活动（不是错误，如实提示）
    if (d.slotState !== "available" || !d.activity) return { ok: true, activity: null, slotState: d.slotState || "" };
    return { ok: true, activity: d.activity };
  },

  /** 活动状态：GET /api/client-activities/{code}/context?configRevision=N */
  async fetchContext(secrets, code, revision, version) {
    const c = this.cfg();
    const u = `${c.activityBaseUrl}/${encodeURIComponent(code)}/context?configRevision=${Number(revision) || 1}`;
    const r = await httpJson(u, { method: "GET", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, authError: true, message: "凭证失效，请重新登录" };
    const code0 = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || code0 !== 0 || !r.data) return { ok: false, message: (r.data && r.data.message) || r.message || `活动状态查询失败 HTTP ${r.status}` };
    const d = r.data.data || {};
    return { ok: true, state: d.state || {}, actions: Array.isArray(d.actions) ? d.actions : [], authenticated: !!d.authenticated };
  },

  /** 每日签到：slot → context → POST actions/check_in → 复核 claimedToday。
   *  幂等：已签到 / 无活动 都返回 ok（不算失败），不会重复领取（服务端另有 idempotencyKey 兜底） */
  async checkin(account, secrets) {
    const c = this.cfg();
    const version = await this.refreshVersion();
    const slot = await this.fetchSlot(secrets, version);
    if (!slot.ok) return { ok: false, message: slot.message };
    if (!slot.activity) {
      // 版本门禁（服务端按 clientVersion 下发活动）：属「不开放」而非失败——照 trae 的
      // 同款约定返回 ok:true + unavailable，号池页才会显示「不开放」而不是红色「失败」
      // （checkinTagText 对 ok:false 一律判失败，unavailable 分支根本走不到）
      return { ok: true, unavailable: true, claimed: false, message: `当前版本看不到签到活动（slotState=${slot.slotState || "empty"}）——已自动取线上版本号，仍为空请稍后重试` };
    }
    const { activityCode: code, configRevision: rev } = slot.activity;
    const ctx = await this.fetchContext(secrets, code, rev, version);
    if (!ctx.ok) return { ok: false, message: ctx.message };
    const reward = Number(ctx.state && ctx.state.rewardCredits) || 0;
    if (ctx.state && ctx.state.claimedToday) {
      return { ok: true, already: true, claimed: false, reward, message: "今日已签到" };
    }
    if (!ctx.actions.includes("check_in")) {
      return { ok: false, message: `活动不可签到（actions=${JSON.stringify(ctx.actions)}）` };
    }
    const body = JSON.stringify({ configRevision: Number(rev) || 1, idempotencyKey: util.uuid(), payload: {} });
    const actionUrl = `${c.activityBaseUrl}/${encodeURIComponent(code)}/actions/check_in`;
    const r = await httpJson(actionUrl, { method: "POST", headers: this.authHeaders({ authorization: `Bearer ${secrets.token}` }), body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { ok: false, message: "凭证失效，请重新登录" };
    const codeN = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    if (!r.ok || codeN !== 0) {
      return { ok: false, message: (r.data && r.data.message) || r.message || `签到失败 HTTP ${r.status}` };
    }
    // 复核：只有 claimedToday 真的翻转才算成功（防"接口成功但没发分"）
    const after = await this.fetchContext(secrets, code, rev, version);
    if (after.ok && after.state && !after.state.claimedToday) {
      return { ok: false, message: "签到接口已返回成功，但服务端 claimedToday 未翻转，请稍后在客户端确认" };
    }
    const got = Number(after.ok && after.state && after.state.claimedCredits) || 0;
    return { ok: true, already: false, claimed: true, reward: reward || got, message: reward ? `签到成功，+${reward} 积分` : "签到成功" };
  },

  /** 龙虾无"加油包"免费领取动作 */
  async trial() {
    return { ok: false, message: "LobsterAI 无加油包领取动作" };
  },

  /** Token 刷新：POST /api/auth/refresh（body 含 refreshToken + keyfrom 载荷，无需 Bearer）。
   *  上游口径：响应 accessToken 缺失即视为 refresh 被拒（终止性，需重新登录） */
  async refreshToken(account, secrets) {
    const c = this.cfg();
    const refreshToken = (secrets && secrets.refreshToken) || "";
    if (!refreshToken) return { ok: false, message: "无 refreshToken，请重新登录" };
    const meta = (account && account.meta) || {};
    const body = JSON.stringify({
      refreshToken,
      firstKeyfrom: String(meta.firstKeyfrom || ""),
      latestKeyfrom: String(Date.now()),
      version: "0.1.0",
      ...(meta.uuid ? { uuid: String(meta.uuid) } : {}),
      ...(meta.youdaoUserId ? { userId: String(meta.youdaoUserId) } : {}),
    });
    const r = await httpJson(c.refreshUrl, { method: "POST", headers: this.authHeaders(), body }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const d = (r.data && (r.data.data || r.data)) || null;
    const code = Number((r.data && r.data.code) ?? (r.ok ? 0 : -1));
    const token = d && (d.accessToken || d.access_token);
    if (r.ok && code === 0 && token) {
      const nextRefresh = (d.refreshToken || d.refresh_token) ? String(d.refreshToken || d.refresh_token) : refreshToken;
      const expiresIn = Number(d.expiresIn || d.expires_in) || 0;
      return {
        ok: true,
        token: String(token),
        refreshToken: nextRefresh,
        expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : (util.jwtDecode(String(token)).exp || 0) * 1000,
      };
    }
    if (r.status === 401 || r.status === 403 || code === 401 || code === 40100 || code === 40101) {
      return { ok: false, expired: true, message: "登录态已过期，请重新登录" };
    }
    return { ok: false, message: (r.data && (r.data.message || r.data.msg)) || r.message || `刷新失败 HTTP ${r.status}` };
  },

  /** 用户信息（导入后补全 uid/昵称）：GET /api/user/profile-summary */
  async userInfo(token, account) {
    const c = this.cfg();
    const r = await httpJson(c.balanceUrl, { method: "GET", headers: this.chatHeaders(token) }).catch(() => ({ ok: false, status: 0, data: null }));
    const d = r.data && (r.data.data || r.data);
    if (r.ok && d) {
      return {
        uid: String(d.uid || d.userId || d.user_id || d.id || ""),
        name: String(d.nickname || d.name || d.phone || ""),
      };
    }
    // 兜底：从 JWT 解 uid
    const dec = util.jwtDecode(token);
    return { uid: String(dec.uid || dec.sub || ""), name: "" };
  },
};

// ===== ZCode（智谱 GLM 编码套餐，渠道 id: zcode） =====
// 与既有四渠道的本质差异：上游是 Anthropic Messages 协议（OpenAI 请求须经 zcodeAnthropic 双向翻译）；
// 一个账号是双凭据——zcodejwttoken（token_enc：start-plan 对话 + billing/claim 控制面）与
// coding-plan API key（refresh_enc：coding-plan 对话，"{apiKey}.{secret}"）。
// 对话选路：有 coding-plan key 优先 coding-plan（正式付费套餐），否则 start-plan（免费/领取的套餐）。
// 事实基线：官方客户端协议实测（2026-10）
// + 本机 ~/.zcode/v2 实测（见 zcodeLocal.cjs 文件头注释）。

const zcodeLocal = require("./zcodeLocal.cjs");
const zcodeAnthropic = require("./zcodeAnthropic.cjs");
// ZCode 官方 system 前缀：B 优先从本机客户端 bundle 提取，失败回落内置常量（官方客户端检测，防 405/3012）
const zcodeOfficialSystem = require("./zcodeOfficialSystem.cjs");

/** LLM 面身份头组（复刻官方 3.12.3 buildLlmIdentityHeaders：带 X-ZCode-Agent，不带 X-Device-Mid） */
function zcodeLlmHeaders(c, account, secrets, plan, convId) {
  // 版本号必须与真实客户端一致：上游按它识别客户端身份，填一个不存在的版本会被判 3012。
  // 本机装了客户端就用它 runtime 目录里的真实版本（客户端升级后自动跟随），没装才回落配置值。
  const ver = zcodeOfficialSystem.detectedClientVersion() || c.appVersion || "3.17.2";
  const h = {
    "content-type": "application/json",
    "HTTP-Referer": c.refererOrigin || "https://zcode.z.ai",
    "User-Agent": `ZCode/${ver} ai-sdk/anthropic/3.0.81`,
    "X-ZCode-App-Version": ver,
    "X-Title": `Z Code@${c.sourceTitle || "cli"}`,
    "X-Release-Channel": "stable",
    "X-Client-Language": "zh-CN",
    "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    "X-ZCode-Agent": "glm",
    "X-Platform": c.platform || "win32-x64",
    "X-Os-Category": "windows",
    "anthropic-version": "2023-06-01",
    "x-request-id": util.uuid(),
    "x-zcode-trace-id": util.uuid(),
    "x-zcode-session-type": "main",
  };
  if (plan === "coding-plan") {
    h["x-api-key"] = secrets.refreshToken;
    h["authorization"] = `Bearer ${secrets.refreshToken}`;
    h["x-query-id"] = util.uuid();
    h["x-session-id"] = convId ? String(convId).replace(/^(sess_|subagent_agent_)/, "") : util.uuid();
  } else {
    h["authorization"] = `Bearer ${secrets.token}`;
  }
  return h;
}

/** 本机设备 ID（telemetry-state.json 的 deviceMid）：本机当前登录态的默认指纹 */
function zcodeDeviceMid() {
  const t = zcodeLocal.readJson(zcodeLocal.paths().telemetry);
  return String((t && t.deviceMid) || "");
}

/**
 * 账号级专属设备指纹（deviceMid 隔离）：
 * 优先取 account.meta.deviceMid（单号单机，终生稳定）；
 * 若无且确属本机当前登录账号，继承本机 telemetry-state.json 的真实 deviceMid；
 * 其余情况按账号 UID 派生出确定性的 UUIDv4，确保同账号多请求指纹恒定，且不同账号互不串联关联封号。
 */
function resolveAccountDeviceMid(account) {
  const meta = (account && account.meta) || {};
  if (meta.deviceMid) return String(meta.deviceMid);
  const live = zcodeLocal.readLive();
  const liveUid = live && (zcodeLocal.uidFromJwt(live.jwt) || (live.codingPlanKeys[0] && live.codingPlanKeys[0].uid));
  const mid = zcodeDeviceMid();
  if (mid && account && account.uid && liveUid && account.uid === liveUid) {
    return mid;
  }
  if (account && (account.uid || account.id)) {
    const h = crypto.createHash("sha256").update(`zcode-device:${account.uid || account.id}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }
  return mid || util.uuid();
}

/** 控制面身份头组（billing/claim/configs：带 X-Device-Mid，不带 X-ZCode-Agent）。
 *  deviceMid 采用账号级专属指纹，避免多账号并发同指纹触发上游设备关联封控 */
function zcodeCtlHeaders(c, secrets, account) {
  const ver = c.appVersion || "4.1.10";
  const h = {
    "content-type": "application/json",
    accept: "application/json",
    "User-Agent": `ZCode/${ver}`,
    "HTTP-Referer": c.refererOrigin || "https://zcode.z.ai",
    "X-Title": `Z Code@${c.sourceTitle || "cli"}`,
    "X-ZCode-App-Version": ver,
    "X-Platform": c.platform || "win32-x64",
    "X-Release-Channel": "stable",
    "X-Client-Language": "zh-CN",
    "X-Client-Timezone": Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
    "X-Os-Category": "windows",
    authorization: `Bearer ${secrets.token}`,
  };
  const mid = resolveAccountDeviceMid(account);
  if (mid) h["X-Device-Mid"] = mid;
  return h;
}

// 待消费的阿里云验证码一次性凭据（账号 ID → { verifyParam, region, expireAt }）
const pendingCaptchaTokens = new Map();

function setPendingCaptcha(accountId, data) {
  if (!accountId || !data) return;
  pendingCaptchaTokens.set(String(accountId), data);
}

function getPendingCaptcha(accountId) {
  if (!accountId) return null;
  const hit = pendingCaptchaTokens.get(String(accountId));
  if (!hit) return null;
  if (hit.expireAt && hit.expireAt < Date.now()) {
    pendingCaptchaTokens.delete(String(accountId));
    return null;
  }
  pendingCaptchaTokens.delete(String(accountId)); // one-shot 即用即消
  return hit;
}

/** zcode 业务码 → HTTP 语义（quota.rs classify_biz_err 口径）：
 *  1005→402 额度尽；3002/3008/3009/3010→429 限流；3007→502 验证码挑战（双重特征检测，如实报，不冷却号）；
 *  3012→403 modelBlocked（上游风控「unusual activity」，只拦该账号×该模型）；401/1006→401 凭证失效；
 *  3001/3006/3102→400 参数；2007→502 服务端 */
function zcodeMapBizError(status, data, text) {
  // 业务码可能在顶层 code，也可能裹在 message 前缀里（实测形态 "[1113][Insufficient balance…]"）
  const rawMsg = String((data && (data.message || data.msg || (data.error && data.error.message))) || text || "");
  const bracket = /^\[(\d{3,5})\]/.exec(rawMsg);
  const code = Number((data && (data.code ?? (data.error && data.error.code))) || (bracket && bracket[1]) || 0);
  const msg = rawMsg;
  if (status === 402 || code === 1005 || code === 1113 || /insufficient|quota exhausted|balance|余额不足|额度|recharge/i.test(msg)) {
    return { status: 402, planLimit: true, message: msg || "额度已用完" };
  }
  if (status === 429 || [3002, 3008, 3009, 3010].includes(code)) return { status: 429, message: msg || "上游限流" };
  const isCaptcha = code === 3007 || /captcha|verify/i.test(msg) || /"code"\s*:\s*3007/.test(String(text || ""));
  if (isCaptcha) {
    return { status: 502, code: 3007, needCaptcha: true, message: "触发上游人机校验（阿里云验证码）：请在号池列表中点击该账号的「过码」按钮完成验证" };
  }
  // 3012 = 上游「unusual activity」风控。实测与凭据无关：同一账号、同一端点、同一份请求头，
  // GLM-5.3-Flash 稳定 405/3012，把 model 换成 GLM-5.3 立刻 200；加设备头、改 system 前缀、
  // 改流式与否都不影响。它是「该账号 × 该模型」被拦，不是凭证失效——归到 401 会让好账号连吃
  // 三次后被永久打成「需重登」并把请求挤到别的渠道（实测：两个有效账号被整条下线）。
  // 单独标记 modelBlocked，交给 server 的模型级拦截分支：只冷却该模型，账号保持在线。
  if (code === 3012) {
    return { status: 403, code: 3012, modelBlocked: true, message: msg || "上游风控拦截（unusual activity）" };
  }
  if (status === 401 || status === 403 || [401, 1006].includes(code)) return { status: 401, message: msg || "凭证失效" };
  if (status === 400 || [3001, 3006, 3102].includes(code)) return { status: 400, message: msg || "参数错误" };
  return { status: status >= 400 && status < 600 ? status : 502, message: msg || `上游错误 ${status || code}` };
}

const zcode = {
  id: "zcode",

  cfg() {
    return rules.get("headers.json").zcode;
  },

  models() {
    return [...catalogMap("zcode").values()].map((m) => String(m.id));
  },

  /** 上游模型名大小写敏感（GLM-5.2 大写）：全小写 glm-* 归一为大写族，其余原样 */
  mapModel(model) {
    const m = String(model || "").trim();
    if (!/^glm-/i.test(m)) return m;
    if (/^GLM-/.test(m)) return m;
    return m
      .split("-")
      .map((seg, i) => (i === 0 ? seg.toUpperCase() : /^[a-z]+$/.test(seg) ? seg[0].toUpperCase() + seg.slice(1) : seg))
      .join("-");
  },

  /** 在线模型目录：billing/balance 的 balances[].capabilities "model:*" 提取（账号真实可用集） */
  async fetchModels(account, secrets) {
    const c = this.cfg();
    const url = `${c.billingBase}/billing/balance?app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const r = await httpJson(url, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, message: "账号登录态失效（401），请重新登录" };
    const balances = r.data && r.data.data && Array.isArray(r.data.data.balances) ? r.data.data.balances : [];
    const ids = [];
    for (const b of balances) {
      for (const cap of Array.isArray(b && b.capabilities) ? b.capabilities : []) {
        const m = /^model:(.+)$/.exec(String(cap || ""));
        if (m && m[1] && !ids.includes(m[1])) ids.push(m[1]);
      }
    }
    if (!ids.length) return { ok: false, message: "上游未返回可用模型（balances 为空或无 capabilities）" };
    return {
      ok: true,
      models: ids.map((id) => {
        // 模态与上限都优先取官方客户端自带的元数据表（modelConfigRules；逐属性取最后定义值），
        // 取不到再退回通用嗅探/保守默认——别再硬编码 131072/8192（实测真实值为 1000000/128000，
        // 硬编码曾把长回答卡在 8192 造成 MAX_TOKENS 截断）
        const meta = zcodeLocal.resolveModelMeta(id);
        const fmt = (meta && meta.inputFormat) || null;
        const img = fmt && typeof fmt.supportsImage === "boolean" ? fmt.supportsImage : sniffImages(id);
        const caps = capsWithImages(img, { reasoning: true, tools: true });
        if (fmt && typeof fmt.supportsVideo === "boolean") caps.video = fmt.supportsVideo;
        if (fmt && typeof fmt.supportsPdf === "boolean") caps.pdf = fmt.supportsPdf;
        const ctx = (meta && meta.contextWindow) || 131072;
        const maxOut = (meta && meta.maxOutputTokens) || 8192;
        return { id, name: id, rate: null, capabilities: caps, contextLength: ctx, maxOutputTokens: maxOut };
      }),
    };
  },

  /** 对话主流程：OpenAI body → Anthropic 翻译 → 上游 SSE → OpenAI emit 桥。
   *  选路：有 coding-plan key（refresh_enc）优先 coding-plan（正式付费套餐），否则 start-plan
   *  （免费/领取的套餐）。双路兜底：coding-plan 402/欠费时若该号还有 jwt，就地带 jwt 重试
   *  start-plan 一次——号池里一份凭据两份额度，付费耗尽不应直接把号打死 */
  async chat({ account, secrets, model, body, emit, meta }) {
    const c = this.cfg();
    const convId = (meta && meta.conversationId) || util.stableConvId(body && body.messages) || "";
    const doChat = async (plan) => {
      const provider = String((account && account.meta && account.meta.provider) || "zai");
      const base = plan === "coding-plan"
        ? (provider === "bigmodel" ? c.bigmodelAnthropicBase : c.zaiAnthropicBase)
        : c.startPlanAnthropicBase;
      const url = `${String(base).replace(/\/+$/, "")}/v1/messages`;
      const headers = zcodeLlmHeaders(c, account, secrets, plan, convId);
      // 挂载可能存在的一次性人机校验凭据（one-shot header）
      const pendingCap = getPendingCaptcha(account && account.id);
      if (pendingCap && pendingCap.verifyParam) {
        headers["X-Aliyun-Captcha-Verify-Param"] = String(pendingCap.verifyParam);
        if (pendingCap.region) headers["X-Aliyun-Captcha-Verify-Region"] = String(pendingCap.region);
      }
      const upstreamModel = this.mapModel(model);
      // Anthropic 协议必填 max_tokens：客户端（如 WorkBuddy）不传时，用官方客户端元数据表里
      // 该模型的上限兜底（GLM-5.3-Flash = 128000），避免被写死的 8192 硬截断成长回答 MAX_TOKENS
      const zmeta = zcodeLocal.resolveModelMeta(upstreamModel);
      const payload = zcodeAnthropic.toAnthropic(upstreamModel, body, {
        defaultMaxTokens: zmeta && zmeta.maxOutputTokens,
      });
      // 上游对 system 做内容指纹校验（3012）：必须原样带上客户端官方前两段，
      // 下游应用自己的 system 追加为第 3 段——既过校验，又不牺牲下游提示词。
      // coding-plan 走另一上游，无此校验，保持原样不动。
      if (plan === "start-plan") payload.system = zcodeOfficialSystem.buildOfficialSystem(payload.system);
      // 官方流量规范（zcode-api E2e/UIo 逆向实证）：无论 coding-plan 还是 start-plan，
      // 官方客户端发送给 Anthropic 协议的 metadata.user_id 必须是特定结构的 JSON 字符串：
      // {"device_id":"<deviceMid>","account_uuid":"","session_id":"<sessionId>"}
      const mid = resolveAccountDeviceMid(account);
      const cleanSessionId = convId ? String(convId).replace(/^(sess_|subagent_agent_)/, "") : "";
      payload.metadata = {
        user_id: JSON.stringify({
          device_id: mid || undefined,
          account_uuid: "",
          session_id: cleanSessionId,
        }),
      };
      // 产出追踪：包一层 emit 观察 bridge 是否产出过「客户端可消费」的内容（正文/思考/工具调用）。
      // 只观察不改写——判定见下方空流判定；判据与 server.cjs 的 sentDelta 同源（hasConsumableDelta），
      // 因此只有 metadata/timing/usage 帧、或 message_start+message_stop 空内容的响应会被识别。
      let zcProduced = false;
      const bridge = zcodeAnthropic.createSseBridge((ev) => {
        if (ev && ev.type === "delta" && util.hasConsumableDelta(ev.delta)) zcProduced = true;
        emit(ev);
      });
      const result = { status: 200, planLimit: false };
      const payloadText = JSON.stringify(payload);
      let respPair;
      try {
        respPair = await fetchStream(url, { method: "POST", headers, body: payloadText, firstByteMs: firstByteBudgetMs(payloadText) });
      } catch (e) {
        // 非 2xx：错误体里可能带业务码，映射成 server.cjs 分类器认得的语义
        if (e && e.status) {
          const data = parseJson(e.body || "");
          const mapped = zcodeMapBizError(e.status, data, e.body);
          if (mapped.planLimit) result.planLimit = true;
          if (mapped.code === 3007 && account && account.id) {
            store.noteError(account.id, mapped.message);
          }
          const err = new Error(mapped.message);
          err.status = mapped.status;
          if (mapped.code) err.code = mapped.code;
          // 风控拦截要原样带给分类器：server 侧据此走「只冷却该账号×该模型」的分支，
          // 不能让它落进 401 → relogin 把好账号打死
          if (mapped.modelBlocked) err.modelBlocked = true;
          err.zcodePlan = plan;
          throw err;
        }
        throw e;
      }
      // 同上：首个 SSE 事件到达即清 30s 首字节定时器，否则长回答（>30s）会在流中途被 abort
      let zcSettled = false;
      try {
        await pumpSse(respPair.resp, (event, raw) => {
          if (!zcSettled) {
            zcSettled = true;
            respPair.cancelTimer();
          }
          bridge.onEvent(event, raw);
        });
      } finally {
        respPair.cancelTimer();
      }
      if (bridge.result.planLimit) result.planLimit = true;
      // 空流判定（issue #73）：两种形态都算失败——
      //   ① 上游接受了请求（HTTP 200）却一个 SSE 事件都没发（zcSettled=false）；
      //   ② 有事件但没产出任何可用内容（zcProduced=false，如只有 metadata/usage 帧，
      //      或 message_start+message_stop 空内容）。
      // 此前两种都照样 return result（status:200/planLimit:false），于是 server.cjs 记为 200 成功
      // （0 token）→ applyCool 从不调用 → 账号不冷却、serverFails 不递增 → 号池每轮仍选中它
      // （credits 是旧缓存，跳过条件不成立）→ 死磕一个号。
      // 抛错后归入 classifyUpstream 的 server 类（502），noteServerError 连续 3 次熔断才真正生效。
      // 注意：判定用「收到过任意帧」+「产出过可消费内容」双条件，正常只发 metadata 帧的上游不受影响。
      // ⚠ 必须让位于「上游已明确报错」：
      //   · planLimit：额度耗尽 → coolAccount("credit") → exhausted 到次日 04:00（强于服务端异常）；
      //   · sawError（bridge.result 已提供）：上游已给出具体错误事件 → 必须交由 classifyUpstream
      //     按其 code 分类（如 4001 模型配置为空属 model_config，**不罚号**）。若被空流判定抢先抛
      //     502，这类「有 error 事件但无正文」的响应会被误归为 server 类而罚号。
      if (!result.planLimit && !bridge.result.sawError && (!zcSettled || !zcProduced)) {
        throw Object.assign(new Error(zcSettled
          ? "上游返回了事件但没有任何可用内容（空响应，通常为余额耗尽/账号被限）"
          : "上游接受了请求但未返回任何事件（空流，通常为余额耗尽/账号被限）"), {
          status: 502,
          emptyStream: true,
        });
      }
      return result;
    };

    if (secrets.refreshToken) {
      try {
        return await doChat("coding-plan");
      } catch (e) {
        // 402 欠费/额度尽、401 凭证被拒：两种都该换另一条额度线再试。
        // coding-plan key 与 jwt 是两份**独立**凭据：实测同一账号的 key 在 open 平台可用
        // 但没有付费套餐余额（429/1113），而它的 jwt 在 start-plan 上仍有免费额度。
        // 只对 402 兜底会让「key 被吊销/无套餐」的账号连同可用的免费额度一起被判死。
        if ((e && (e.status === 402 || e.status === 401)) && secrets.token) {
          try {
            return await doChat("start-plan");
          } catch (e2) {
            throw e2;
          }
        }
        throw e;
      }
    }
    return doChat("start-plan");
  },

  /**
   * 额度查询（双通道）：jwt 在 → zai billing（balance + current 合并）；
   * jwt 缺失但有 coding-plan key → bigmodel monitor quota/limit。
   * 429 退避 [0.5,1.5,4]s；全员 401 时等 1.5s 重试一次（新账号服务端激活延迟的实证口径）。
   */
  async queryCredits(account, secrets) {
    const c = this.cfg();
    if (secrets.token && secrets.refreshToken) {
      const [rj, ra] = await Promise.all([
        this.queryCreditsByJwt(account, secrets, c).catch((e) => ({ error: String((e && e.message) || e) })),
        this.queryCreditsByApiKey(account, secrets, c).catch((e) => ({ error: String((e && e.message) || e) })),
      ]);
      // 若 API Key 成功：绝不报 authError 误判停用好号，且合并两路额度（上游 merge_parts）
      if (ra && !ra.authError && !ra.error) {
        const totalCredits = (Number(ra.credits) || 0) + (!rj.authError && !rj.error ? (Number(rj.credits) || 0) : 0);
        const exp = [ra.expiresAt, (!rj.authError && !rj.error ? rj.expiresAt : 0)].filter((t) => t > Date.now());
        return {
          credits: totalCredits,
          expiresAt: exp.length ? Math.min(...exp) : 0,
          raw: { jwt: rj.raw, apiKey: ra.raw, jwtAuthError: !!rj.authError },
        };
      }
      if (rj && !rj.authError && !rj.error) return rj;
      // 两路均明确 401/authError 才终判凭据失效
      if (rj.authError && ra.authError) return { authError: true, message: "ZCode 凭证失效（JWT 与 API Key 均失效）" };
      return { error: rj.error || ra.error || "额度查询失败" };
    }
    if (secrets.token) return this.queryCreditsByJwt(account, secrets, c);
    if (secrets.refreshToken) return this.queryCreditsByApiKey(account, secrets, c);
    return { authError: true, message: "该账号没有任何可用凭据" };
  },

  async queryCreditsByJwt(account, secrets, c) {
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);
    const delays = [0, 500, 1500, 4000];
    let last = null;
    for (let i = 0; i < delays.length; i++) {
      if (delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
      const [rb, rc] = await Promise.all([
        httpJson(`${c.billingBase}/billing/balance?${qs}`, { method: "GET", headers }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) })),
        httpJson(`${c.billingBase}/billing/current?${qs}`, { method: "GET", headers }).catch(() => ({ ok: false, status: 0, data: null })),
      ]);
      if (rb.status === 401 || rb.status === 403) {
        last = { authError: true };
        continue; // 退避后重试；末尾仍 401 交给「激活延迟」终判
      }
      if (rb.status === 429) {
        last = { error: "额度接口限流（429），已退避重试" };
        continue;
      }
      const data = rb.data && (rb.data.data || rb.data);
      if (!rb.ok || !data) {
        last = { error: `额度查询失败：HTTP ${rb.status || 0}${rb.message ? " " + rb.message : ""}` };
        break;
      }
      const balances = Array.isArray(data.balances) ? data.balances : [];
      const credits = balances.reduce((sum, b) => sum + (Number(b ? (b.remaining_units ?? b.remainingUnits) : 0) || 0), 0);
      const futureExpiries = balances.map((b) => util.toMs(b && (b.expires_at ?? b.expiresAt))).filter((t) => t > Date.now());
      const expiresAt = futureExpiries.length ? Math.min(...futureExpiries) : 0;
      const cur = rc.data && (rc.data.data || rc.data);
      const plans = Array.isArray(data.plans) ? data.plans : Array.isArray(cur && cur.plans) ? cur.plans : [];
      // 全部为空且 401 之外的「空响应」可能是新账号激活延迟：与 401 场景共用一次终判重试
      if (!balances.length && !plans.length && i < delays.length - 1) {
        last = { error: "额度数据为空（新账号可能激活延迟）" };
        continue;
      }
      const packages = zcodeCreditPackages(balances, plans);
      return { credits, expiresAt, packages, raw: { balances: balances.length, plans: plans.length } };
    }
    // 终判：全程 401 → 最后再等 1.5s 用同一 jwt 试一次，仍 401 才算凭证失效
    if (last && last.authError) {
      await new Promise((r) => setTimeout(r, 1500));
      const qs2 = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
      const r2 = await httpJson(`${c.billingBase}/billing/balance?${qs2}`, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch(() => ({ status: 0 }));
      if (r2.status === 401 || r2.status === 403) return { authError: true };
    }
    return last && last.error ? { error: last.error } : last && last.authError ? { authError: true } : { error: "额度查询失败" };
  },

  async queryCreditsByApiKey(account, secrets, c) {
    const r = await httpJson(c.monitorQuotaUrl, {
      method: "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${secrets.refreshToken}` },
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401 || r.status === 403) return { authError: true };
    const data = r.data && (r.data.data || r.data);
    if (!r.ok || !data) return { error: `额度查询失败：HTTP ${r.status || 0}${r.message ? " " + r.message : ""}` };
    const limits = Array.isArray(data.limits) ? data.limits : [];
    const credits = limits.reduce((sum, l) => sum + (Number(l && l.remaining) || 0), 0);
    const resets = limits.map((l) => util.toMs(l && l.nextResetTime)).filter((t) => t > Date.now());
    return { credits, expiresAt: resets.length ? Math.min(...resets) : 0, raw: { level: data.level || "" } };
  },

  /** 领取奖励状态 = claim preview：列出当前可领套餐（周末包等） */
  async checkinStatus(account, secrets) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据（仅 coding-plan key 不支持领取）" };
    const url = `${c.billingBase}/billing/preview?app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const r = await httpJson(url, { method: "GET", headers: zcodeCtlHeaders(c, secrets, account) }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    if (r.status === 404) return { ok: true, unavailable: true, message: "当前没有可领取的奖励活动" };
    const data = r.data && (r.data.data || r.data);
    const plans = Array.isArray(data && data.plans) ? data.plans : [];
    if (!r.ok) return { ok: false, message: `查询失败 HTTP ${r.status}${r.message ? " " + r.message : ""}` };
    if (!plans.length) return { ok: true, unavailable: true, message: "当前没有可领取的奖励活动" };
    return {
      ok: true,
      checkedIn: false,
      plans: plans.map((p) => ({ planId: String(p.plan_id || ""), name: String(p.name || ""), description: String(p.description || ""), priority: Number(p.priority) || 0, endsAt: util.toMs(p.ends_at) })),
      message: `有 ${plans.length} 个可领取的奖励套餐`,
    };
  },

  /**
   * 领取奖励（checkin 语义映射）：preview 取最高优先级套餐 → 验证码配置判定 → claim。
   * 验证码二段流：captcha 未携带且上游启用验证码时返回 {needCaptcha:true, plan}，
   * 由编排层（index.cjs checkinBatch）弹验证码窗拿 verifyParam 后带 opts.captcha 重调。
   */
  async checkin(account, secrets, opts) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据，无法领取" };
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);

    // ① 选定套餐：调用方指定 planId，否则 preview 取最高优先级
    let planId = String((opts && opts.planId) || "");
    if (!planId) {
      const st = await this.checkinStatus(account, secrets);
      if (!st.ok) return st;
      // 窗口没开 / 当前无可领：如实标「活动未开启」，不混进「已领取（幂等）」——
      // 后者会让今天被判成已签完、用户改自动签到时间后也不再重跑
      // （上游开放时间不固定、且会变化，界面文案不写死具体时刻，以用户在自动签到里设的时间为准）
      if (st.unavailable) return { ok: true, windowClosed: true, message: "领取活动未开启（暂无可领取的奖励）" };
      const top = [...(st.plans || [])].sort((a, b) => (b.priority || 0) - (a.priority || 0))[0];
      // 有列表但取不到有效套餐号（畸形数据）：同样按「活动未开启」如实回报，不误记成已领取
      if (!top || !top.planId) return { ok: true, windowClosed: true, message: "领取活动未开启（暂无可领取的奖励）" };
      planId = top.planId;
    }

    // ② 验证码判定：上游启用且未携带 verifyParam → 交编排层弹窗过码（不自动求解）
    let captcha = (opts && opts.captcha) || null;
    if (!captcha) {
      const cfgR = await httpJson(`${c.clientConfigsUrl}?${qs}`, { method: "GET", headers }).catch(() => null);
      const cc = cfgR && cfgR.data && cfgR.data.data && cfgR.data.data.configs && cfgR.data.data.configs.captcha;
      if (cc && cc.enabled && cc.sceneId) {
        return {
          ok: false,
          needCaptcha: true,
          planId,
          captcha: { sceneId: String(cc.sceneId), prefix: String(cc.prefix || ""), region: String(cc.region || "") },
          message: "领取需要完成一次人机校验（滑块/点选），请在弹出的验证窗口中完成",
        };
      }
    }

    // ③ 激活事件上报（官方客户端 claim 前的固定动作，提升领取资格；失败不阻断）
    const mid = resolveAccountDeviceMid(account);
    for (const event of ["app_launch", "app_daily_active"]) {
      httpJson(c.eventReportUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ event, user_id: account && account.uid || "", device_mid: mid, app_version: c.appVersion, platform: c.platform }),
      }).catch(() => {});
    }

    // ④ claim
    const claimHeaders = { ...headers };
    if (captcha && captcha.verifyParam) {
      claimHeaders["X-Aliyun-Captcha-Verify-Param"] = String(captcha.verifyParam);
      if (captcha.region) claimHeaders["X-Aliyun-Captcha-Verify-Region"] = String(captcha.region);
    }
    const r = await httpJson(`${c.billingBase}/billing/claim`, {
      method: "POST",
      headers: claimHeaders,
      body: JSON.stringify({ plan_id: planId }),
    }).catch((e) => ({ ok: false, status: 0, data: null, message: String((e && e.message) || e) }));
    const data = r.data && (r.data.data || r.data);
    const code = Number((r.data && r.data.code) || 0);
    if (r.status === 401) return { ok: false, message: "凭证失效，请重新登录" };
    if (code === 3007) {
      // verifyParam 被拒：编排层应重新弹窗
      return { ok: false, needCaptcha: true, planId, captcha: { sceneId: (opts && opts.captcha && opts.captcha.sceneId) || "" }, message: "人机校验未通过，请重试" };
    }
    if (code === 1005 || code === 1003) {
      const endsAt = util.toMs(data && (data.ends_at || (data.plan && data.plan.ends_at)));
      return { ok: true, already: true, nextAt: endsAt || 0, message: endsAt ? `已领取过，下次窗口 ${new Date(endsAt).toLocaleString("zh-CN")}` : "已领取过（已达上限）" };
    }
    if (code === 1004) {
      // 设备指纹被消耗（本周已有领取记录打在这枚 X-Device-Mid 上）：资格判定是
      // 「账号本周未领 ∧ 指纹本周未被消耗」，preview 能出套餐但 claim 必被挡。
      // 唯一出路是给该账号换一枚全新设备指纹——号池页「指纹修复」一键完成
      return { ok: false, deviceBurned: true, message: "设备指纹本周已被消耗（1004）：请到号池工具栏点「指纹修复」给该账号换新指纹后重试" };
    }
    if (r.ok && code === 0) return { ok: true, claimed: true, message: "领取成功" };
    return { ok: false, message: (r.data && (r.data.message || r.data.msg)) || r.message || `领取失败 HTTP ${r.status}` };
  },

  /** 加油包语义在 zcode 即领取奖励（与 checkin 同路径） */
  async trial(account, secrets, opts) {
    return this.checkin(account, secrets, opts);
  },

  /** zcodejwt 无 exp（长期有效）、coding-plan key 不过期：没有可刷新的东西，诚实返回。
   *  401 语义由 credits/server 落入 relogin 计数，引导用户重新 OAuth 登录或粘贴凭据导入 */
  async refreshToken() {
    return { ok: false, expired: true, message: "ZCode 凭据长期有效（无自动刷新端点）；凭证失效时请重新 OAuth 登录或粘贴凭据导入" };
  },

  /** 账号信息（导入/OAuth 后补全 uid/昵称）：jwt 本地解 payload，user_info 由调用方从凭证快照补 */
  async userInfo(token) {
    const uid = zcodeLocal.uidFromJwt(token);
    return { uid, name: uid ? `ZCode ${uid.slice(0, 6)}` : "ZCode 账号" };
  },

  /**
   * 独立人机校验（过码）：从 client/configs 获取 captcha 配置，
   * 弹窗跑阿里云验证码拿到 verifyParam，并向服务端上报/核销，解除风控限制。
   */
  async solveCaptcha(account, secrets) {
    const c = this.cfg();
    if (!secrets.token) return { ok: false, message: "该账号无 zcodejwt 凭据，无法进行人机校验" };
    const qs = `app_version=${encodeURIComponent(c.appVersion)}&platform=${encodeURIComponent(c.platform)}`;
    const headers = zcodeCtlHeaders(c, secrets, account);

    // ① 获取验证码配置（sceneId、region、prefix）
    const cfgR = await httpJson(`${c.clientConfigsUrl}?${qs}`, { method: "GET", headers }).catch(() => null);
    const cc = cfgR && cfgR.data && cfgR.data.data && cfgR.data.data.configs && cfgR.data.data.configs.captcha;
    const sceneId = (cc && cc.sceneId) || (c.captcha && c.captcha.sceneId) || "";
    if (!sceneId) {
      return { ok: false, message: "上游未返回验证码配置（sceneId 为空），请稍后重试" };
    }
    const captchaCfg = {
      sceneId: String(sceneId),
      prefix: String((cc && cc.prefix) || ""),
      region: String((cc && cc.region) || "cn"),
    };

    // ② 调起人机校验（桌面 = 沙箱验证窗；无图形环境返回 needCaptcha，由调用方如实标记人工）
    const cap = await platform.solveCaptcha(captchaCfg, { forceShow: true });
    if (!cap.ok) {
      return { ok: false, message: cap.message || "人机校验未完成" };
    }

    // ③ 激活事件上报（提升风控信誉）
    const mid = resolveAccountDeviceMid(account);
    for (const event of ["app_launch", "app_daily_active"]) {
      httpJson(c.eventReportUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ event, user_id: (account && account.uid) || "", device_mid: mid, app_version: c.appVersion, platform: c.platform }),
      }).catch(() => {});
    }

    // ④ 向 billing/claim 尝试核销验证码（即使套餐已领过或无套餐，带着 Header 请求也可核销验证码提升信誉）
    try {
      const claimHeaders = { ...headers, "X-Aliyun-Captcha-Verify-Param": String(cap.verifyParam) };
      if (cap.region) claimHeaders["X-Aliyun-Captcha-Verify-Region"] = String(cap.region);
      await httpJson(`${c.billingBase}/billing/claim`, {
        method: "POST",
        headers: claimHeaders,
        body: JSON.stringify({ plan_id: "verify" }),
      }).catch(() => {});
    } catch { /* 忽略核销错误 */ }

    // ⑤ 写入短期内存 token，供下一次聊天请求直接带上
    setPendingCaptcha(account.id, {
      verifyParam: cap.verifyParam,
      region: cap.region || captchaCfg.region,
      expireAt: Date.now() + 5 * 60000,
    });

    return { ok: true, verifyParam: cap.verifyParam, message: "人机校验通过，账号已恢复可用" };
  },
};

// ===== 适配器契约（新增/维护渠道必读）=====
// 必需方法（缺失在启动期就报错，绝不留到运行期 "ad.chat is not a function"）：
//   cfg()           渠道配置（rules/headers.json 等，含网关地址）
//   models()        静态兜底模型清单（string[]，可为空数组——清单来自拉取目录时）
//   chat(ctx)       对话转发：{ account, secrets, model, body, emit, meta }，事件经 emit 回流
//   queryCredits()  余额查询：(account, secrets) → { credits, expiresAt }
// 推荐方法（现有 9 渠道全有；缺省时调用点各自守卫/降级）：
//   fetchModels / checkin / checkinStatus / refreshToken
// 可选方法（调用点均有 typeof 守卫或降级分支）：
//   trial / userInfo / mapModel / rewriteBody / solveCaptcha / claimOnboarding /
//   fetchModelsPublic / fetchModelsOnce / chatOnce …
// 可选扩展点：
//   stateful() + chatSession(ctx)  会话式转发：一次客户端请求 = 多个上游请求 + 协议翻译时声明
//     stateful() 返回 true，server 改走 chatSession（ctx 同 chat，不再走单发 chat）；缺省单发。
//   classifyError(e)  渠道私有业务码分类：返回 { kind, switchable, status } 走渠道级分类，
//     返回 null/undefined 走通用 classifyUpstream。注意 4008/11102 等码**跨渠道共用**
//     （trae/workbuddy/qoder 都会回），不要把它们搬进单个渠道的 classifyError。
// 命名约定：请求头方法统一 headers()。新增渠道步骤：
//   ① store.cjs 的 CHANNELS 加一行（含 display/domain/costTier）
//   ② 本文件实现适配器并挂到 ADAPTERS（必需方法缺失启动期即抛错）
//   ③ rules/headers.json 等规则文件加渠道配置
//   ④ 前端 format.ts 补 CHANNEL_NAMES / checkinLabels / balanceUnit 等展示文案
//   ⑤ tools/ 自测补注册断言（双表一致性由 consistencyReport 兜底，漏挂即自测失败）
const REQUIRED_ADAPTER_METHODS = ["cfg", "models", "chat", "queryCredits"];

/** 契约断言：必需方法缺失即抛错（启动期 fail-fast，而非运行期 TypeError） */
function assertAdapterContract(channel, ad) {
  for (const m of REQUIRED_ADAPTER_METHODS) {
    if (typeof (ad && ad[m]) !== "function") {
      throw new Error(`渠道 ${channel} 缺少必需的适配器方法 ${m}()（契约见 adapters.cjs 顶部注释块）`);
    }
  }
}

// ===== 自定义提供商：通用 OpenAI 兼容适配器（按 agents 行动态实例化，一张表行 = 一个上游端点） =====

/** extraBody 深合并：只递归普通对象，数组与标量整体替换。
 *  拼接语义会让用户写 {"stop":["a"]} 时拿到意外的并集，替换语义才可预测。 */
function deepMerge(base, patch) {
  if (patch === undefined) return base;
  if (!isPlainObj(base) || !isPlainObj(patch)) return patch;
  const out = { ...base };
  for (const k of Object.keys(patch)) out[k] = deepMerge(base[k], patch[k]);
  return out;
}
function isPlainObj(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 用户 extraBody 里允许落到上游的键。这张白名单的存在理由不是「上游会忽略未知字段」——
 *  严格端点对未知参数回 400，那会把整条渠道打成不可用，而客户端只会看到"打不通"。
 *  后续每加一档协议形态都要在这里补它自己那一行，与出站互转模块同时补，缺一不可。 */
const NATIVE_KEYS_BY_KIND = {
  openai_compat: ["parallel_tool_calls"],
};

/** 覆盖权从低到高：上游请求形 < 用户在提供商里手填的 extraBody。
 *  最后一级必须最高，否则用户没法用配置把某个字段按住。
 *  被白名单挡下的键如实写日志——静默丢才是问题，语义损失本身是设计里认下的。 */
function withNative(request, body, kind, row) {
  const src = body && body.extraBody;
  const native = {};
  const dropped = [];
  if (isPlainObj(src)) {
    const allow = NATIVE_KEYS_BY_KIND[kind] || [];
    for (const [k, v] of Object.entries(src)) {
      if (allow.includes(k)) native[k] = v;
      else dropped.push(k);
    }
  }
  if (dropped.length) console.warn(`[gateway] ${kind} 形态上游没有这些协议原生字段，已丢弃: ${dropped.join("、")}`);
  const merged = Object.keys(native).length ? deepMerge(request, native) : request;
  return deepMerge(merged, row.extraBody || {});
}

/** models_json 条目归一：字符串 = 裸模型名（上游同名）；对象 = 带元数据与别名。
 *  {model(客户端裸名), upstream(上游真名，缺省=model), name/rate/capabilities/contextLength/maxOutputTokens} */
function compatModelEntries(row) {
  const out = [];
  for (const m of Array.isArray(row.models) ? row.models : []) {
    if (typeof m === "string") {
      if (m.trim()) out.push({ client: m.trim(), upstream: m.trim(), entry: null });
      continue;
    }
    if (!isPlainObj(m) || !m.model) continue;
    const client = String(m.model).trim();
    if (!client) continue;
    out.push({ client, upstream: String(m.upstream || client).trim(), entry: m });
  }
  return out;
}

/** 提供商模型的 catalog 形状（与内置渠道的 catalogMap 同构）：合并目录那一步按 `entry.id` 在
 *  `catMaps[entry.sources[0]]` 里查元数据，而提供商条目的 id 是带前缀的 `slug/client`，所以两种键
 *  都铺上（带前缀的给合并目录查，裸名给只知道自己模型清单的调用方用）。
 *  提供商因此走的是与内置渠道完全同一条富化路径，不第二套实现。 */
function providerCatalogMap(row) {
  const map = new Map();
  for (const e of compatModelEntries(row)) {
    const m = e.entry || {};
    const meta = {
      id: e.client,
      name: m.name || undefined,
      rate: m.rate != null ? m.rate : undefined,
      capabilities: m.capabilities || {},
      contextLength: Number(m.contextLength) || 0,
      maxOutputTokens: Number(m.maxOutputTokens) || 0,
    };
    map.set(e.client.toLowerCase(), meta);
    map.set(`${row.id}/${e.client}`.toLowerCase(), meta);
  }
  return map;
}

/** 限流措辞（429 语义：现在慢一点，短退避换号即可）。刻意**不含裸 quota**——
 *  中转站大量用 "rate limit quota exceeded" / "requests per minute quota exceeded" 报限流。 */
const RATE_LIMIT_HINT = /rate[_ ]?limit|too many requests|requests per (minute|second)|请求过于频繁|限流|\brpm\b|\btpm\b/i;
/** 欠费措辞（402 语义：这个号没钱了，才该 coolAccount("credit") 冷却到次日）。
 *  OpenAI 官方的 insufficient_quota 与「You exceeded your current quota」配的是 429 码，
 *  但语义确实是欠费，故按措辞收在这里——所以判序必须是「先限流措辞、再欠费措辞」。 */
const BILLING_HINT = /insufficient_quota|insufficient[_ ]?balance|quota[_ ]?exhausted|quota[_ ]?exceeded|exceeded[^.]{0,24}quota|out of credits|no credits|balance|exhausted|欠费|余额|积分不足|积分耗尽/i;

/** 上游错误 → HTTP 语义。中转站的错误体形状远比内置渠道散，这里只认 OpenAI 形状 + 常见措辞：
 *  余额/配额类判 402（换号）、鉴权类判 401（冷却该 Key）、其余按码透传，认不出的一律 502（可换号）。 */
function statusFromCompatError(errObj, data) {
  const raw = String((errObj && (errObj.type || errObj.code)) || "");
  const msg = String((errObj && errObj.message) || (data && data.message) || "");
  const text = `${raw} ${msg}`;
  // 限流必须排在欠费之前：原来只按裸 "quota" 判 402，把 "rate limit quota exceeded" 这类
  // 限流也算成欠费 → planLimit → pool.coolAccount("credit") 把账号冷却到次日 04:00，
  // 一个好号被按「没余额」静默跳过一整天，池子可用容量骤降（本 PR 复查发现）。
  // 两条正则互斥：限流那条不含裸 quota，欠费那条含 insufficient_quota
  if (RATE_LIMIT_HINT.test(text)) return 429;
  if (BILLING_HINT.test(text)) return 402;
  if (/auth|api[_ ]?key|invalid[_ ]?key|unauthorized/i.test(text)) return 401;
  const n = Number(errObj && errObj.code);
  if (n === 429 || n === 401 || n === 404 || n === 400 || n === 402 || (n >= 500 && n < 600)) return n;
  return 502;
}

/** 出站端点统一在这里拼：`base_url` 存的是**不含 /v1 的根**（归一化侧保证），所以 /v1 必须由这里补。
 *  真机实测（一家只开 /v1/messages 的中转站）：只拼 leaf 会打到它的前端页面——回 200 + text/html，
 *  比 404 更难归因。规则只写这一处：换协议只换 leaf。 */
function compatUrl(base, leaf) {
  // 完整端点形态（normalizeBaseUrl 不剥裸 /chat/completions）：该站点不挂 /v1 前缀，
  // chat 主链路直用 base；其余 leaf 无从推导，退回「剥掉叶子再补 /v1/leaf」——
  // 辅助端点（models 探测等）在纯根挂载站上本就常缺，可达性让位于对话主链路
  if (/\/chat\/completions$/i.test(base)) {
    if (leaf === "chat/completions") return base;
    return `${base.replace(/\/chat\/completions$/i, "")}/v1/${leaf}`;
  }
  return `${base}/v1/${leaf}`;
}

function makeOpenaiCompat(row, opts) {
  const entries = compatModelEntries(row);
  const chatUrl = compatUrl(row.baseUrl, "chat/completions");
  // 首字节预算函数可注入（opts.firstByteBudgetMs），只为自测能把 30s 缩短到秒级复现
  // 「首事件不解除预算 → 长回答被掐断」这条现场；生产路径一律用模块内那份口径。
  // 与 autoclawDeps 注入 firstByteBudgetMs 是同一个先例，不新造第二套预算算法
  const budgetOf = opts && typeof opts.firstByteBudgetMs === "function" ? opts.firstByteBudgetMs : firstByteBudgetMs;
  // 客户端名 → 上游真名 / → 条目。别名与模型名同等参与解析（别名不进 /v1/models，
  // 但客户端拿它发请求必须能命中），所以两张表都要把 aliases 铺进去。
  const upstreamByClient = new Map();
  const entryByClient = new Map();
  for (const e of entries) {
    upstreamByClient.set(e.client, e.upstream);
    entryByClient.set(e.client, e);
    for (const a of (e.entry && Array.isArray(e.entry.aliases) ? e.entry.aliases : [])) {
      const k = String(a || "");
      if (!k) continue;
      upstreamByClient.set(k, e.upstream);
      entryByClient.set(k, e);
    }
  }
  /** 剥掉自家的 `slug/` 前缀（那是路由信息，上游听不懂） */
  const stripPrefix = (clientModel) => {
    const s = String(clientModel || "");
    return s.slice(0, row.id.length + 1) === `${row.id}/` ? s.slice(row.id.length + 1) : s;
  };
  return {
    /** 提供商没有 rules/headers.json 那套 UA/指纹伪装：头 = 标准 JSON + Bearer + 用户自定义覆盖 */
    headers(secrets) {
      const h = {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${secrets.token || ""}`,
      };
      for (const [k, v] of Object.entries(row.extraHeaders || {})) h[String(k)] = String(v);
      return h;
    },

    /** 客户端模型名 → 上游真名：先剥自家的 `slug/` 前缀，再查条目配的 upstream（模型名与别名同表）。
     *  目录外模型原样透传：用户显式点名了提供商，而中转站实际开放的模型常常领先于它的清单
     *  （内置渠道同款"透传试错"语义）。 */
    upstreamFor(clientModel) {
      const s = stripPrefix(clientModel);
      return upstreamByClient.get(s) || s;
    },

    /** 客户端模型名（或别名）→ 该条目的元数据；查不到回 null，调用方按"无目录元数据"处理 */
    entryFor(clientModel) {
      return entryByClient.get(stripPrefix(clientModel)) || null;
    },

    models() {
      return entries.map((e) => e.client);
    },

    modelEntries() {
      return entries;
    },

    /** 拉上游自己的清单（GET {base}/v1/models）：中转站大多支持，失败如实回错，
     *  由 UI 引导手填——真没有模型目录接口的站是少数，替上游预判会拒掉有能力的那批。
     *  形参沿用本文件所有适配器同一条 fetchModels(account, secrets) 调用面，不另立一套。 */
    async fetchModels(account, secrets) {
      const r = await httpJson(compatUrl(row.baseUrl, "models"), { method: "GET", headers: this.headers(secrets || {}) })
        .catch((e) => ({ ok: false, status: 0, data: null, text: String((e && e.message) || e) }));
      if (!r.ok) {
        return {
          ok: false,
          message: `HTTP ${r.status || 0} ${(r.text || "").slice(0, 200)}` +
            (r.status === 404 ? "（该上游没有模型目录接口，请在模型清单里手填）" : ""),
        };
      }
      const list = (r.data && (Array.isArray(r.data) ? r.data : r.data.data)) || [];
      const models = list.map((m) => String((m && (m.id ?? m.model ?? m.name)) || "")).filter(Boolean);
      return { ok: true, models };
    },

    /** 思考档位按该模型声明的支持集降级（与内置渠道同一个 util，档位词表也同源）：
     *  客户端要 low 而上游只有 medium/high 时，透传过去是一个 400，降级才可用。 */
    applyReasoning(model, out) {
      const entry = this.entryFor(model);
      util.normalizeReasoningEffort(out, entry && entry.entry && entry.entry.reasoning);
      return out;
    },

    rewriteBody(model, body) {
      const out = { ...(body || {}) };
      out.model = this.upstreamFor(model);
      out.stream = true; // 一律流式打上游，非流式由 server 侧 Aggregator 本地聚合（见 chat() 注释）
      if (!isPlainObj(out.stream_options)) out.stream_options = {};
      out.stream_options.include_usage = true;
      this.applyReasoning(model, out);
      // 网关自己注入的内部字段，上游不认（内置渠道同款剔除清单）
      delete out.conversation_id;
      delete out.conversationId;
      delete out.prompt_cache_key;
      // 内部载体不能外泄：跟着 {...body} 原样发给上游，上游会收到一个字面叫 extraBody 的未知字段
      delete out.extraBody;
      return withNative(out, body, "openai_compat", row);
    },

    async chat(ctx) {
      return this.chatOpenai(ctx);
    },

    /** OpenAI 协议 1:1 透传 */
    async chatOpenai({ secrets, model, body, emit }) {
      const payload = JSON.stringify(this.rewriteBody(model, body));
      // 首字节预算按 prompt 规模给（与内置渠道同一条口径），不再吃 fetchStream 的固定 30s 缺省
      const { resp, cancelTimer } = await fetchStream(chatUrl, {
        method: "POST", headers: this.headers(secrets), body: payload,
        firstByteMs: budgetOf(payload),
      });
      const result = { status: 200, planLimit: false };
      // 首个字节达标即解除首字节预算计时器：漏这一步会让计时器在整个流期间一直武装，
      // 到点 abort 掉 resp.body，把一条正常的长回答掐成「HTTP 200 + 半截内容」——客户端与
      // 请求明细都显示 200，被误读成「上游只回了这一点」（issue #107 的根因）。
      // 本文件其余内置渠道（workbuddy / raccoon / zcode / qoder / autoclaw）都在首事件里这么做，
      // 这里是同一条纪律；finally 那次是「一个字节都没到时」的兜底。
      let settled = false;
      const settle = () => { if (!settled) { settled = true; cancelTimer(); } };
      try {
        // 少数中转站无视 stream:true、直接回一整个 JSON：SseScanner 找不到 data: 行会一条都不产出，
        // 客户端就拿到 200 空响应。这里按 content-type 单独走非流式分支，别让它静默变空。
        const ctype = String(resp.headers.get("content-type") || "");
        if (!ctype.includes("event-stream")) {
          settle(); // 非流式形态没有"首事件"，读到正文即达标；否则读大 body 期间同样会被 abort
          const text = await resp.text();
          const data = parseJson(text);
          if (!data) throw Object.assign(new Error(`上游返回非 JSON（${text.slice(0, 200)}）`), { status: 502 });
          this.emitWholeResponse(data, emit, result);
          return result;
        }
        await pumpSse(resp, (_event, raw) => {
          settle();
          if (raw === "[DONE]") { emit({ type: "finish", reason: "" }); return; }
          const data = parseJson(raw);
          if (!data) return;
          if (data.error) {
            const status = statusFromCompatError(data.error, data);
            if (status === 402) result.planLimit = true;
            emit({ type: "error", status, code: Number(data.error.code) || 0, message: String(data.error.message || "上游错误") });
            return;
          }
          const choice = Array.isArray(data.choices) && data.choices[0];
          if (choice) {
            if (choice.delta && Object.keys(choice.delta).length) emit({ type: "delta", delta: choice.delta });
            if (choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message });
            if (choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
          }
          if (data.usage) emit({ type: "usage", usage: compatUsage(data.usage) });
        });
      } finally {
        cancelTimer();
      }
      return result;
    },

    /** 非流式上游响应 → 同一套 emit 词汇（role 帧 + 正文 + tool_calls + usage + finish） */
    emitWholeResponse(data, emit, result) {
      if (data.error) {
        const status = statusFromCompatError(data.error, data);
        if (status === 402) result.planLimit = true;
        emit({ type: "error", status, code: Number(data.error.code) || 0, message: String(data.error.message || "上游错误") });
        return;
      }
      const choice = Array.isArray(data.choices) && data.choices[0];
      if (choice && choice.message && Object.keys(choice.message).length) emit({ type: "delta", delta: choice.message });
      if (choice && choice.finish_reason) emit({ type: "finish", reason: choice.finish_reason });
      if (data.usage) emit({ type: "usage", usage: compatUsage(data.usage) });
    },

    // 提供商是 API Key 直连：没有刷新链路，也没有"余额"这个概念。
    // 刻意不定义 queryCredits —— credits 的三条刷新入口靠它缺席来跳过（见 credits.cjs 的 creditsCapable），
    // 补一个假的就会拿用户的第三方 Key 去打一个不存在的余额接口。
    async refreshToken() {
      return { ok: false, noRefresh: true, message: "该渠道为 API Key 直连，无自动刷新；Key 失效请换新" };
    },
    async userInfo() {
      return { uid: "", name: "" };
    },
  };
}

/** 中转站的 usage 归一：完整对象照旧透传（保留 prompt_tokens_details.cached_tokens 等扩展字段），
 *  三个计数按本项目口径落定，并认 input_tokens/output_tokens 那套别名——兼容站两套混用是实测，
 *  total 缺席时自己补，否则记账那边拿到 0 会把「上游没报」显示成「这次没花 token」。 */
function compatUsage(u) {
  const usage = {
    ...u,
    prompt_tokens: Number(u.prompt_tokens ?? u.input_tokens) || 0,
    completion_tokens: Number(u.completion_tokens ?? u.output_tokens) || 0,
    total_tokens: Number(u.total_tokens) || 0,
  };
  if (!usage.total_tokens) usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  return usage;
}

// 实例缓存按 `${id}:${updated_at}`：store.saveProvider 会前进 updated_at，于是改完配置自然换实例，
// 不必重启网关。上限防的是"反复编辑同一个提供商"堆积——每次编辑一个新时间戳、旧实例永不复用。
const compatCache = new Map();
function compatAdapter(id) {
  const row = store.channelList().find((c) => c.id === id && c.kind !== "builtin");
  if (!row) return null;
  const key = `${row.id}:${row.updatedAt}`;
  let ad = compatCache.get(key);
  if (!ad) {
    if (compatCache.size > 64) compatCache.clear();
    ad = makeOpenaiCompat(row);
    compatCache.set(key, ad);
  }
  return ad;
}

const ADAPTERS = { trae, workbuddy, workbuddy_ai, raccoon, modelscope, lobster, zcode };

// ===== CatPaw（美团）=====
// 上游是**有状态会话协议**（round → event(running) → turn(SSE) → 工具循环 → event(completed)），
// 一个客户端请求会变成多个上游请求 + 协议翻译，故声明 stateful() 走 chatSession 扩展点
// （契约见本文件顶部注释块）。协议实现整体收在 catpaw/ 子目录，这里只做挂载
const { makeCatPaw } = require("./catpaw/adapter.cjs");
ADAPTERS.catpaw = makeCatPaw();

// ===== Qoder 双区（凭据层 + WASM 签名器 + 适配器）=====
// 与其它渠道的差异：签名是**每请求的**（wasm 驱动，见 qoderSigner.cjs），
// 故其 headers() 只返回非签名基础头，签名在 chat() 内按账号现场完成。
// 依赖注入原因：fetchStream/pumpSse/httpJson 是本模块私有函数（未导出），
// 由 qoderAdapter 直接 require 会形成循环依赖，故在此注入。
const qoderAuth = require("./qoderAuth.cjs");
const qoderSigner = require("./qoderSigner.cjs");
const { makeQoder } = require("./qoderAdapter.cjs");
const qoderDeps = { fetchStream, pumpSse, httpJson, rules, auth: qoderAuth, signer: qoderSigner, util, store };
const qoder = makeQoder("qoder", qoderDeps);
ADAPTERS.qoder = qoder;
// qoder_intl 暂停启用（免费额度不含 DeepSeek/GLM Flash，需充值；且本机未装国际版客户端）。
// 必须与 store.QODER_INTL_ENABLED 同步——ADAPTERS 参与 modelOwners/mergedModels，
// 只从 CHANNELS 移除而留在此处，会让模型被判为「双区共有」并路由到无账号的渠道。
if (store.QODER_INTL_ENABLED) {
  ADAPTERS.qoder_intl = makeQoder("qoder_intl", qoderDeps);
}

// ===== AutoClaw 双区（国内版 / 国际版：同协议同签名，仅域名与登录方式不同）=====
// 挂载必须与 store.AUTOCLAW_INTL_ENABLED 同步——ADAPTERS 参与 modelOwners/mergedModels，
// 只在 CHANNELS 出现而无适配器会让双表一致性校验失败（与 qoder_intl 同口径）。
// 刷新是「只读不回写」渠道：refreshToken 返回 noPersist 标记，
// server/credits 据此跳过 token 落库，新凭证只进适配器进程缓存。
const { makeAutoClaw } = require("./autoclaw/adapter.cjs");
const autoclawDeps = { fetchStream, pumpSse, httpJson, rules, util, store, deviceIds, firstByteBudgetMs };
ADAPTERS.autoclaw = makeAutoClaw("autoclaw", autoclawDeps);
if (store.AUTOCLAW_INTL_ENABLED) {
  ADAPTERS.autoclaw_intl = makeAutoClaw("autoclaw_intl", autoclawDeps);
}

// ===== Cline 双池（cline_free 免费额度池 / cline_pass 订阅池）=====
// 同套实现按池参数化（与 qoder/autoclaw 双区同款手法）：两池同域同协议同凭证，
// 差别只有「收哪个池的模型」；配置共用 headers.json 的 cline 段，无地区开关（常开）。
const { makeCline } = require("./cline/adapter.cjs");
const clineDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.cline_free = makeCline("cline_free", clineDeps);
ADAPTERS.cline_pass = makeCline("cline_pass", clineDeps);

// ===== Loomy（讯飞）=====
// 无状态 OpenAI 兼容上游（模型网关 /api/v1/chat/completions），鉴权双头 token + Bearer。
// HMAC-SHA1 签名只在账号域（短信登录用），转发链不用签名。短信登录见 loomy/login.cjs。
const { makeLoomy } = require("./loomy/adapter.cjs");
const loomyDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.loomy = makeLoomy(loomyDeps);

// ===== MiniMax Code（国内站）=====
// OAuth 设备码登录 + Anthropic Messages 上游（Bearer 即可，无签名）。请求翻译与 SSE 桥复用
// zcodeAnthropic.cjs；余额 / 签到走账号类接口，另需 yy + x-signature 双签名（见 minimaxcode/sign.cjs）。
// refresh token 一次性：预刷新窗口收窄到 10 分钟，401 的刷新重试由通用层统一处理。
const { makeMinimaxCode } = require("./minimaxcode/adapter.cjs");
const minimaxcodeDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs, store };
ADAPTERS.minimaxcode = makeMinimaxCode(minimaxcodeDeps);

// ===== Accio 双区（accio 国际版 / accio_cn 国内版）=====
// 同套实现按渠道参数化（与 qoder/autoclaw 双区同款手法）：上游是阿里 ADK 的 Gemini 风格信封
// （非 OpenAI 协议），声明 stateful 走会话式转发 chatSession。两地同网关，差别只在
// x-package-region 头与登录站点（见 accio/endpoints.cjs）。登录走 OAuth + PKCE（S256）。
const { makeAccio } = require("./accio/adapter.cjs");
const accioDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.accio = makeAccio("accio", accioDeps);
ADAPTERS.accio_cn = makeAccio("accio_cn", accioDeps);

// ===== CodeArts（华为云 AI 代码助手 / snap-access）=====
// SDK-HMAC-SHA256 签名 + DPoP + 有状态会话（每账号 3 路并发），临时凭据到期前 15 分钟续。
// 声明 stateful 走会话式转发 chatSession；登录走 OAuth + PKCE（SHA-256）+ DPoP（见 codearts/oauth.cjs）。
const { makeCodeArts } = require("./codearts/adapter.cjs");
const codeartsDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs, store };
ADAPTERS.codearts = makeCodeArts(codeartsDeps);

// ===== DuMate（百度千帆搭子）=====
// 无状态 OpenAI 兼容云端网关（dumate-svc.baidu.com）。鉴权是「cookies 换临时通行证」：
// 账号 token 加密列存整包登录 cookies（JSON），chat 时自动换证、过期强刷重试一次。
// 凭据只能由 tools/dumate-export 导出后「从文件导入」（账号 + 设备 ID 天然配对），
// 无 OAuth / 无本机扫描（discovery.cjs 两道后端闸同口径拒绝）。
const { makeDumate } = require("./dumate/adapter.cjs");
const dumateDeps = { fetchStream, pumpSse, httpJson, rules, util, firstByteBudgetMs };
ADAPTERS.dumate = makeDumate(dumateDeps);

// 启动期契约校验：全员必需方法缺失在 require 阶段即抛错（fail-fast），
// 人为删掉某个适配器的 chat() 后应用启动即崩在明面上，而不是运行期才 404/TypeError
for (const [channel, ad] of Object.entries(ADAPTERS)) assertAdapterContract(channel, ad);

function get(channel) {
  // 内置渠道查静态表，未命中再试动态实例化的提供商（ADAPTERS 本身保持只含内置，
  // 那让 modelOwners 的裸名归属判定完全留给内置渠道，见那里的注释）
  return ADAPTERS[channel] || compatAdapter(channel) || null;
}

/** 渠道适配器声明的原始模型 id。
 * 管理页配置反向映射时必须使用这份清单，不能从 mergedModels.sources 反推：
 * mergedModels 会把统一请求名注入映射渠道，反推会让统一名自身混入“实际模型”候选。 */
function channelModelIds(channel) {
  const ad = get(channel);
  if (!ad) return [];
  const out = [];
  for (const value of ad.models()) {
    const id = String(value || "").trim();
    if (id && !out.some((item) => item.toLowerCase() === id.toLowerCase())) out.push(id);
  }
  return out;
}

/** 各渠道目录是否提供倍率（rate）：前端据此决定「无倍率模型」要不要隐藏。
 *  必须按渠道自己的原始目录判断，不能看融合后的模型（多源模型会借用别的渠道的倍率）——
 *  上游根本不标价的渠道（Trae / ZCode / 魔搭 / Cline / 小浣熊）不能因为「没倍率」被整渠道清空。 */
function channelRateFlags() {
  const out = {};
  for (const channel of Object.keys(ADAPTERS)) {
    let any = false;
    for (const meta of catalogMap(channel).values()) {
      if (meta && meta.rate != null && !Number.isNaN(Number(meta.rate))) {
        any = true;
        break;
      }
    }
    out[channel] = any;
  }
  return out;
}

function reverseAliasEntry(model, cfg) {
  const rev = (cfg || proxyConfig()).modelReverseAliases || {};
  const direct = rev[String(model || "")];
  if (direct && typeof direct === "object") return direct;
  return null;
}

/** 反向映射的渠道目标。自映射只有在目标不是该渠道原生模型时才是脏配置：
 * 候选来自渠道原始目录，此时「统一名 == 实际模型」说明统一名就是该渠道真实模型名，
 * 恒等映射合法；非原生的同名目标仍返回 null，防止虚拟名透传上游（issue #145）。 */
function reverseAliasTarget(model, channel, cfg) {
  const entry = reverseAliasEntry(model, cfg);
  if (!entry) return null;
  const raw = entry[channel];
  if (typeof raw !== "string" || !raw.trim()) return null;
  const target = raw.trim();
  const same = target.toLowerCase() === String(model || "").trim().toLowerCase();
  return same && !nativeModel(channel, target) ? null : target;
}

/** 该渠道的原生模型名 model 是否被某条反向映射「吸收」（占用）：
 *  存在统一名 u，rev[u][ch] 生效且映射目标与 model 逐字相等，且 u 与 model 逐字不同（排除恒等映射）。 */
function absorbedByAlias(model, channel, cfg) {
  const c = cfg || proxyConfig();
  const rev = c.modelReverseAliases || {};
  const m = String(model || "");
  // 该名本身是某条映射的统一名时不算被吸收：它是对外契约，不能因被别的映射当目标而藏没
  if (Object.prototype.hasOwnProperty.call(rev, m)) return false;
  for (const u of Object.keys(rev)) {
    if (u === m) continue;
    const target = reverseAliasTarget(u, channel, c);
    if (target && target === m) return true;
  }
  return false;
}

/** 是否存在任意渠道吸收该名字（供「无归属」时直接拒绝、不走透传兜底）。 */
function isAbsorbedName(model, cfg) {
  const c = cfg || proxyConfig();
  const rev = c.modelReverseAliases || {};
  const m = String(model || "");
  // 该名本身是某条映射的统一名时不算被吸收（与 absorbedByAlias 同口径）
  if (Object.prototype.hasOwnProperty.call(rev, m)) return false;
  for (const u of Object.keys(rev)) {
    if (u === m) continue;
    const chMap = rev[u];
    if (!chMap || typeof chMap !== "object") continue;
    for (const ch of Object.keys(chMap)) {
      if (reverseAliasTarget(u, ch, c) === m) return true;
    }
  }
  return false;
}

/** 行级：该模型行的所有来源是否都被反向映射吸收（纯内部真名，「全部渠道」视图隐藏用）。 */
function aliasRowAbsorbed(model, sources, cfg) {
  const arr = Array.isArray(sources) ? sources : [];
  return arr.length > 0 && arr.every((ch) => absorbedByAlias(model, ch, cfg));
}

/** 若 model 是某条映射的目标真名（被占据），返回取代它的统一名；否则返回 null。
 *  供对外报错文案「已被统一名 X 取代，请改用 X」用。本身是统一名时返回 null（不算被取代）。 */
function absorbingAlias(model, cfg) {
  const c = cfg || proxyConfig();
  const rev = c.modelReverseAliases || {};
  const m = String(model || "");
  if (Object.prototype.hasOwnProperty.call(rev, m)) return null;
  for (const u of Object.keys(rev)) {
    if (u === m) continue;
    const chMap = rev[u];
    if (!chMap || typeof chMap !== "object") continue;
    for (const ch of Object.keys(chMap)) {
      if (reverseAliasTarget(u, ch, c) === m) return u;
    }
  }
  return null;
}

function nativeModel(channel, model) {
  const ad = get(channel);
  const wanted = String(model || "").trim();
  return !!ad && wanted !== "" && ad.models().some((item) => String(item) === wanted);
}

/** 模型在某渠道上的实际可转发名。
 * 该渠道显式配了反向映射时，只认映射结果；空映射/非原生自映射不得再回退成“原生模型”，
 * 否则历史脏目录里恰好混入统一名时，仍可能把虚拟名发给上游。
 * 原生模型的恒等映射是合法目标（统一名就是该渠道真实模型名，issue #145）。
 * 未配该渠道映射时，原生模型名可继续作为合法目标（保留 issue #78 的跨渠道备选）。 */
function resolveModelTarget(model, channel, cfg) {
  const normalized = String(model || "").trim();
  if (!normalized || !get(channel)) return null;
  const entry = reverseAliasEntry(normalized, cfg);
  if (entry && Object.prototype.hasOwnProperty.call(entry, channel)) {
    return reverseAliasTarget(normalized, channel, cfg);
  }
  return nativeModel(channel, normalized) ? normalized : null;
}

// ===== 刷新并发互斥（single-flight） =====
// 上游 refreshToken 是轮换语义（实测：旧 refreshToken 可能一次性失效）：
// 并发 401 各自拿同一个旧 token 刷，后发者必然失败并把好号误判 relogin。
// 按账号收敛为单飞——并发调用共享同一个 promise，成功者写库，其余复用结果。
// 单飞只盖住「同时在途」；调用方手里的 secrets 快照可能已经过期（别的入口先刷成功落了库），
// 所以进入前先比对库内最新 refreshToken——变了就直接复用库值，绝不再拿旧快照重复消耗一次性票。
const refreshInflight = new Map();

function refreshTokenLocked(channel, account, secrets, extraOrigins) {
  const ad = get(channel);
  if (!ad) return Promise.resolve({ ok: false, message: `未知渠道 ${channel}` });
  const key = `${channel}:${(account && (account.id || account.uid)) || ""}`;
  const inflight = refreshInflight.get(key);
  if (inflight) return inflight;
  try {
    if (account && account.id) {
      const cur = store.accountSecrets(store.getAccount(account.id) || {});
      if (cur && cur.token && cur.refreshToken && secrets && cur.refreshToken !== secrets.refreshToken) {
        return Promise.resolve({ ok: true, token: cur.token, refreshToken: cur.refreshToken, reused: true });
      }
    }
  } catch {
    /* 查库复用是防误杀的观察逻辑：读失败照常走刷新，不能把调用方拖进错误分支 */
  }
  const p = Promise.resolve()
    .then(() => ad.refreshToken(account, secrets, extraOrigins))
    .finally(() => refreshInflight.delete(key));
  refreshInflight.set(key, p);
  return p;
}

/** 合并模型目录（/v1/models）：canonical id 归并 + 来源标记 + 反向映射融合 + 自定义参数覆盖 + 目录元数据（倍率/能力/上下文）。
 *  opts.enabledOnly = true 时只合并启用中的上游：关闭渠道的模型与来源行整体不出现，
 *  行级合并字段（倍率/上限/能力）也只取启用来源；对外出口与管理页的模型目录用这个口径，
 *  请求路径的模型识别仍用全量（关闭渠道要能报 channel_disabled 而不是 unknown_model）。 */
function mergedModels(cfg, opts) {
  const c = cfg || proxyConfig();
  const enabledOnly = !!(opts && opts.enabledOnly);
  const isOn = (ch) => !enabledOnly || channelOn(ch, c);
  const seen = new Map();
  const catMaps = {};
  const perChanCustom = c.modelCustomByChannel || {};
  for (const channel of Object.keys(ADAPTERS)) catMaps[channel] = catalogMap(channel);
  // 提供商的模型清单也铺成同一种 catalog 形状：下面那条共用的富化循环因此认得它们，
  // 不必为自建渠道再写第二套 name/rate/capabilities/上限的填法（抄第二遍必然漂）
  for (const row of store.channelList()) {
    if (row.kind === "builtin") continue;
    catMaps[row.id] = providerCatalogMap(row);
  }
  // 合并键用逐字原样（大小写敏感），与 modelOwners / nativeModel 的路由口径一致：
  // 各渠道对同一模型的写法不同（WorkBuddy `deepseek-v4.1-flash`、Loomy `DeepSeek-V4.1-Flash`），
  // 按忽略大小写合并会造出路由上并不存在的「共享模型」，前端也拿不到各渠道自己的倍率。
  for (const [channel, ad] of Object.entries(ADAPTERS)) {
    if (!isOn(channel)) continue;
    for (const m of ad.models()) {
      const id = String(m);
      const cur = seen.get(id);
      if (cur) {
        if (!cur.sources.includes(channel)) cur.sources.push(channel);
      } else {
        seen.set(id, { id, object: "model", created: 0, owned_by: channel, sources: [channel] });
      }
    }
  }

  // 反向映射：统一请求模型名注入合并目录，拥有各映射渠道的 sources
  const rev = c.modelReverseAliases || {};
  for (const [unifiedId, chMap] of Object.entries(rev)) {
    if (!unifiedId || !chMap || typeof chMap !== "object") continue;
    const mappedSources = Object.keys(chMap).filter((ch) => ADAPTERS[ch] && isOn(ch) && reverseAliasTarget(unifiedId, ch, c));
    if (!mappedSources.length) continue;
    const existing = seen.get(unifiedId);
    if (existing) {
      existing.id = unifiedId; // 使用用户定义的统一请求名字面形态
      for (const ch of mappedSources) {
        if (!existing.sources.includes(ch)) existing.sources.push(ch);
      }
    } else {
      seen.set(unifiedId, {
        id: unifiedId,
        object: "model",
        created: 0,
        owned_by: mappedSources[0] || "custom",
        sources: [...mappedSources],
      });
    }
  }

  // 自定义提供商的模型**只以 slug/model 出现**，绝不列出裸名：这是防静默遮蔽的结构保证——
  // 用户建一个名叫 claude-sonnet-5 的提供商，也不会让 /v1/models 里多出第二条同名裸条目去顶掉内置池。
  // 元数据不在这里填，交给下面那条与内置渠道共用的富化循环（catMaps 里有它们的条目）。
  for (const row of store.channelList()) {
    if (row.kind === "builtin") continue;
    for (const e of compatModelEntries(row)) {
      const id = `${row.id}/${e.client}`;
      if (seen.has(id)) continue;
      seen.set(id, { id, object: "model", created: 0, owned_by: row.id, sources: [row.id] });
    }
  }

  for (const entry of seen.values()) {
    entry.name = entry.id;
    entry.rate = null;
    entry.capabilities = {};
    entry.reasoning_effort = [];
    entry.contextLength = 0;
    entry.maxOutputTokens = 0;
    // 多源模型按来源顺序取第一个有值条目（catalog 顺序即渠道优先级）
    for (const channel of entry.sources) {
      let lookupId = entry.id;
      const revMap = rev[entry.id];
      if (revMap) {
        const mapped = reverseAliasTarget(entry.id, channel, c);
        if (mapped) lookupId = mapped;
      }
      const meta = catMaps[channel].get(lookupId.toLowerCase()) || catMaps[channel].get(entry.id.toLowerCase());
      if (!meta) continue;
      // 来源渠道明细：每个渠道自己的 id / 倍率 / 上限 / 能力，供界面按渠道分列展示。
      // 行级字段仍是各来源的合并值（上面/下面那套逻辑不变），明细只做补充。
      entry.sourceDetails = entry.sourceDetails || [];
      entry.sourceDetails.push({
        channel,
        id: lookupId,
        // 该渠道自己的显示名：单渠道视图只认这份，避免把别的渠道给同名模型起的名字
        // 显示成本渠道的名字（上游没给名就是空串）
        name: meta.name ? String(meta.name) : "",
        rate: meta.rate != null && !Number.isNaN(Number(meta.rate)) ? Number(meta.rate) : null,
        contextLength: Number(meta.contextLength) || 0,
        maxOutputTokens: Number(meta.maxOutputTokens) || 0,
        capabilities: meta.capabilities || {},
        reasoning_effort: Array.isArray(meta.reasoning_effort) ? meta.reasoning_effort : [],
        // 该渠道自己的自定义参数（键 = 该渠道实际模型 id + 渠道）：界面按渠道分列编辑时直接用
        custom: (perChanCustom[lookupId] || {})[channel] || null,
      });
      if (meta.name && meta.name !== entry.id && entry.name === entry.id) entry.name = String(meta.name);
      if (entry.rate == null && meta.rate != null && !Number.isNaN(Number(meta.rate))) entry.rate = Number(meta.rate);
      // images 走 OR（任一来源支持即支持），避免单渠道的 false 污染共享模型名；其余能力沿用后者覆盖
      entry.capabilities = mergeCapabilities(entry.capabilities, meta.capabilities);
      // 多源模型取档位并集：各来源支持不同档位时，读顶层字段的客户端不会漏档
      if (Array.isArray(meta.reasoning_effort) && meta.reasoning_effort.length) {
        const union = new Set(Array.isArray(entry.reasoning_effort) ? entry.reasoning_effort : []);
        for (const v of meta.reasoning_effort) if (v) union.add(String(v));
        entry.reasoning_effort = [...union];
      }
      // 数值上限取各来源的最大声明，避免占位值压低真实值；这两个字段只用于 /v1/models 展示。
      const ctxN = Number(meta.contextLength) || 0;
      if (ctxN > entry.contextLength) entry.contextLength = ctxN;
      const outN = Number(meta.maxOutputTokens) || 0;
      if (outN > entry.maxOutputTokens) entry.maxOutputTokens = outN;
    }
  }

  // 自定义参数（modelCustom）：覆写 contextLength、maxOutputTokens、reasoning 能力。
  // 查表**逐字**：与前端写入（updateModelCustom 用 m.id）、index.cjs 的出口口径一致——
  // 折叠大小写会让一个写法的自定义值（含 reasoning 能力）渗到另一个写法上
  const customMap = c.modelCustom || {};
  for (const entry of seen.values()) {
    const cust = customMap[entry.id];
    if (cust && typeof cust === "object") {
      if (typeof cust.contextLength === "number" && cust.contextLength > 0) {
        entry.contextLength = cust.contextLength;
      }
      if (typeof cust.maxOutputTokens === "number" && cust.maxOutputTokens > 0) {
        entry.maxOutputTokens = cust.maxOutputTokens;
      }
      if (cust.reasoningEffort) {
        if (cust.reasoningEffort === "off") {
          entry.capabilities = { ...entry.capabilities, reasoning: false };
        } else {
          entry.capabilities = { ...entry.capabilities, reasoning: true };
        }
      }
    }
  }

  return [...seen.values()];
}

/** 模型级渠道排除：读取并归一化（缺省/非法 → []）。逐字比对，不折叠大小写。
 *  只有数组里的字符串项算数——手改成字符串/数字/对象时一律按「不排除」处理，不能让脏配置抛错。 */
function modelExcludedChannelsOf(model, cfg) {
  const c = cfg || proxyConfig();
  const v = (c.modelExcludedChannels || {})[String(model || "")];
  return Array.isArray(v) ? v.map((s) => String(s || "")).filter(Boolean) : [];
}

/** 模型 → 渠道归属：返回拥有该模型的渠道列表（模型完全不存在 → 空数组）。
 *  **只算内置渠道**（ADAPTERS 静态表）：自定义提供商的归属走 provider.parseModelRef() 的 slug/ 前缀
 *  （或 allowBareProviderModel 的兜底），两者都在本函数之外——把提供商掺进来就等于让一个裸名可能
 *  同时属于内置池和某个中转站，那时"谁赢"就必须靠优先级配置回答，而这里刻意不给它那个可能。
 *  反向映射命中的渠道**排在最前**，其后追加目录里同名 id 的渠道（去重、保序）：反向映射只表达
 *  「这个渠道上该用哪个模型名」，不该顺手把跨渠道自救的备选集合收窄成映射里写的那几个——
 *  原实现命中即 return，用户一旦给某模型配了反向映射，它的备选就只剩映射里的渠道（issue #78）。 */
function modelOwnersInner(model, cfg, includeExcluded) {
  const c = cfg || proxyConfig();
  const rev = c.modelReverseAliases || {};
  const wanted = String(model || "");
  // 模型级渠道排除：被排除的渠道不算归属（主渠道 / 故障转移备选 / 排序有效性全走这里）。
  // includeExcluded 仅供 server 区分「模型本就不存在」与「归属渠道全被排除」，正常路由一律 false。
  const excludedSet = new Set(modelExcludedChannelsOf(wanted, c));
  const excluded = (ch) => !includeExcluded && excludedSet.has(ch);
  // 映射目标被禁用的渠道不算归属（逐字比对 disabledModels）：否则请求名配了
  // `→ 已关闭模型` 的反向映射后，智能路由仍会把请求打进该渠道、把已关闭的模型发给上游。
  // 判据必须同时作用于下面两个分支：渠道目录里逐字存在请求名时，exact 分支会把它加回来。
  const disabledSet = new Set((c.disabledModels || []).map((s) => String(s)));
  const targetDisabled = (ch) => {
    const t = resolveModelTarget(wanted, ch, c);
    return !!t && disabledSet.has(t);
  };
  const mapped = [];
  const entry = reverseAliasEntry(model, c);
  // channelOn 过滤（与目录循环 4114 同口径）：反向映射命中的已关闭渠道不算归属——
  // 否则统一请求名的唯一归属/固定策略可把请求强制打进已关闭渠道
  if (entry) mapped.push(...Object.keys(entry).filter((ch) => ADAPTERS[ch] && channelOn(ch, c) && !targetDisabled(ch) && !excluded(ch) && reverseAliasTarget(model, ch, c)));
  const out = [];
  const seen = new Set();
  for (const ch of mapped) {
    if (seen.has(ch)) continue;
    seen.add(ch);
    out.push(ch);
  }
  // 逐字精确匹配：渠道目录里的模型 id 是**大小写敏感**的上游真名（Loomy 实测把未知名静默回落
  // 到 spark-x2.6 且不报错），且各渠道对同一模型的写法不同（WorkBuddy `deepseek-v4.1-flash`、
  // Loomy `DeepSeek-V4.1-Flash`）。因此写法不同即不同模型：只收目录里逐字相同的渠道，
  // 不做大小写回退——回退会让把请求打进对不上号的上游，换回静默回落或 4xx。
  const exact = [];
  for (const [channel, ad] of Object.entries(ADAPTERS)) {
    if (seen.has(channel)) continue;
    // 关闭的渠道不算归属：单源模型也判「不可用」（resolveChannel 拿到空列表 → 400 给可用模型提示），
    // 多源模型自动收窄到启用渠道（故障转移备选同步收窄，路由打分与备选队列全走这里）
    if (!channelOn(channel, c)) continue;
    // 模型级渠道排除：该渠道明确不承载这个模型（同渠道其它模型不受影响）
    if (excluded(channel)) continue;
    // 目录里逐字有请求名、但该渠道上它被映射到已禁用模型时同样剔除
    if (targetDisabled(channel)) continue;
    if (ad.models().some((m) => String(m) === wanted)) {
      // 被反向映射占用：该渠道不再认这个原生名（只藏被占用那份，其它渠道同名不受影响）
      if (absorbedByAlias(wanted, channel, c)) continue;
      seen.add(channel);
      exact.push(channel);
    }
  }
  // 反向映射命中的渠道已经在 out 里，逐字精确命中这一批追加在后面
  return [...out, ...exact];
}

/** 模型 → 渠道归属（应用模型级渠道排除） */
function modelOwners(model, cfg) {
  return modelOwnersInner(model, cfg, false);
}

/** 与 modelOwners 同口径但忽略模型级渠道排除：仅用于区分「模型不存在」与「归属渠道全被排除」 */
function modelOwnersIgnoringExclusions(model, cfg) {
  return modelOwnersInner(model, cfg, true);
}

/** 渠道排序项归类（供 index.cjs 与自测共用，避免各处各抄一遍导致口径漂移）。
 *  orderArr 需已由 server.normalizeModelOrder 归一。优先级：被排除 > 有效 > 已关闭（muted，配置保留）> 已失效。 */
function classifyOverride(model, orderArr, cfg) {
  const c = cfg || proxyConfig();
  const raw = Array.isArray(orderArr) ? orderArr : [];
  const excludedSet = new Set(modelExcludedChannelsOf(model, c));
  const validSet = new Set(modelOwners(model, c));
  const override = [];
  const stale = [];
  const muted = [];
  const excluded = [];
  for (const ch of raw) {
    if (excludedSet.has(ch)) {
      excluded.push(ch);
      continue;
    }
    if (validSet.has(ch)) {
      override.push(ch);
      continue;
    }
    if (get(ch) && !channelOn(ch, c)) {
      muted.push(ch);
      continue;
    }
    stale.push(ch);
  }
  return { override, stale, muted, excluded };
}

/** /v1/models 对外可列模型：合并视图减去 disabledModels（口径与请求路径 400 拦截一致）。
 * 只供对外 HTTP 出口用；管理页 proxy_models 走同一 enabledOnly 口径（停用模型仍由 enabled 标志控制，
 * 否则停用模型无法恢复）。 */
function listableModels(cfg) {
  const c = cfg || proxyConfig();
  // 逐字比对（与合并键、modelOwners 同口径）：合并视图已按精确写法分行后，
  // 忽略大小写的过滤会把禁用 `deepseek-v4.1-flash` 顺手抹掉 `DeepSeek-V4.1-Flash` 这条独立模型
  const off = new Set((c.disabledModels || []).map((s) => String(s)));
  // enabledOnly：关闭上游的模型与来源整行不出现，行级字段也不取关闭渠道的值
  const rows = mergedModels(c, { enabledOnly: true }).filter((m) => !off.has(m.id));
  // 反向映射吸收的真名：按来源剔除被吸收的渠道；无剩余来源 → 整行不出现（对外只留统一名）。
  // 只收窄 sources：sourceDetails 与行级字段（rate / 能力 / 上下文）保持 mergedModels 原样——
  // 对外出口会剥掉 sourceDetails，管理页走未过滤的 mergedModels，两者都不受影响。
  const out = [];
  for (const m of rows) {
    const all = m.sources || [];
    // 模型级渠道排除：被排除的渠道不算来源；无剩余来源 → 整行不出现（模型实际不可用）
    const excl = new Set(modelExcludedChannelsOf(m.id, c));
    const kept = all.filter((ch) => !absorbedByAlias(m.id, ch, c) && !excl.has(ch));
    if (!kept.length) continue;
    out.push(kept.length === all.length ? m : { ...m, sources: kept });
  }
  return out;
}

/** 双表一致性报告（CHANNELS ↔ ADAPTERS）：两向差集非空即自测失败（tools/proxy-smoke.cjs 断言）。
 *  只从 CHANNELS 移除而留 ADAPTERS，会让模型被判「双区共有」并路由到无账号的渠道；
 *  只加 ADAPTERS 不加 CHANNELS，会让渠道有适配器却不出现在任何 UI/健康检查/池同步校验里 */
function consistencyReport() {
  const chanIds = new Set(store.CHANNELS.map((c) => c.id));
  const adIds = new Set(Object.keys(ADAPTERS));
  return {
    channelsWithoutAdapter: [...chanIds].filter((id) => !adIds.has(id)),
    adaptersWithoutChannel: [...adIds].filter((id) => !chanIds.has(id)),
  };
}

module.exports = { get, ADAPTERS, channelModelIds, channelRateFlags, reverseAliasEntry, resolveModelTarget, absorbedByAlias, isAbsorbedName, aliasRowAbsorbed, absorbingAlias, mergedModels, listableModels, modelOwners, modelOwnersIgnoringExclusions, modelExcludedChannelsOf, classifyOverride, channelOn, modelReasoningEfforts, channelModelContext, normalizeModelsUrl, httpJson, refreshTokenLocked, setPendingCaptcha, getPendingCaptcha,
  // 供自测校验 WB 401 上游原话摘要口径（tools/wb-relogin-selftest.cjs）
  wbAuthErr,
  // 自定义提供商：动态实例化的通用 OpenAI 兼容适配器（provider.cjs 的探测与自测直用这一支）
  makeOpenaiCompat, compatUrl, statusFromCompatError, compatModelEntries,
  // 适配器契约（启动期校验 + 自测复验用）
  REQUIRED_ADAPTER_METHODS, assertAdapterContract, consistencyReport,
  // ModelScope 续期实现注入（避免 adapters ↔ discovery 循环依赖；由 index.cjs 启动时注入）
  setModelScopeRefresh,
  // 供自测校验 LobsterAI 的 <think> 思考链归一（MiniMax 系把思考塞在 content 里）
  __lobsterThink: { createThinkSplitter, splitThinkDelta },  // 供自测校验首字节预算随 prompt 规模增长（修"大 prompt 被 30s 误杀→熔断 30 分钟"）
  firstByteBudgetMs, estimateInputTokens, FIRST_BYTE_MS, FIRST_BYTE_MAX_MS,
  // 供自测校验模态识别（通用嗅探 / 能力合并 OR 语义）
  sniffImages, mergeCapabilities,
  // 供自测校验模型上限归一化（缺失/非法 → 0）
  tokenLimit,
  // 供自测校验「逐包积分」的映射（到期日历的数据源）：都是纯函数，喂合成样本即可，不出网。
  // raccoon 的是「收入账单 → 先到期先扣分摊」（2026-12-21 参照 magpie 实现，真实数据实测过）
  traeCredits, zcodeCreditPackages, lobsterCreditPackages, parseWbResource, raccoonCreditPackages,
  // 供自测校验 ZCode 业务码 → HTTP 语义的映射：3012 风控必须与 401 凭证失效分开
  zcodeMapBizError,
  // 供自测校验「首个 SSE 事件必须解除首字节预算」（issue #107：漏解除 → 长回答被 30s 掐断）：
  // 自测用真 fetchStream + 真 pumpSse + 缩短的 firstByteBudgetMs + 假上游复现现场
  fetchStream, pumpSse,
  // 设备指纹派生（discovery.cjs 的 OAuth/导入路径复用同一套熵更高的算法，避免弱独立实现）
  deviceIds };
