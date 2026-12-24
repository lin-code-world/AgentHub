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
// 反代网关 · 编排层：模块装配 + IPC 命令注册（对应前端 src/views/proxy/* 与 src/api/ipc.ts）
// 设置统一存框架整体配置 config.json 的 proxy 段（config.cjs 默认值深合并），每次读取走磁盘 = 热生效；
// 端口属例外：改端口由 proxy_restart 同进程 stop→listen 秒级完成（第②层）
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto"); // JSON 导入账号的 uid 派生用（Node 22 全局 crypto 是 WebCrypto，无 createHash）
const config = require("../config.cjs");
const platform = require("./platform/index.cjs");
const store = require("./store.cjs");
const rules = require("./rules.cjs");
const pool = require("./pool.cjs");
const adapters = require("./adapters.cjs");
const modelAutoDisable = require("./modelAutoDisable.cjs");
const provider = require("./provider.cjs");
const discovery = require("./discovery.cjs");
const credits = require("./credits.cjs");
const wbPresence = require("./wbPresence.cjs");
const server = require("./server.cjs");
const events = require("./events.cjs");
const util = require("./util.cjs");
const ideswitch = require("./ideswitch.cjs");
const oplog = require("./oplog.cjs");
const xlsx = require("./xlsx.cjs"); // xlsx 写入器在本目录（v1.57.0 误写 ../xlsx.cjs，顶层 require 抛错 → 启动即崩）
const zcodeLocal = require("./zcodeLocal.cjs");
const zcodeBuiltin = require("./zcodeBuiltin.cjs");
const zip = require("../zip.cjs");
// 休眠唤醒守卫：避免唤醒瞬间逾期定时任务集中爆发（见 backend/wakeGuard.cjs 的实测说明）
const wakeGuard = require("../wakeGuard.cjs");
/** 签到自动检查的 tick 间隔：既用于 setInterval，也作为 B（时间跳跃检测）的预期间隔 */
const CHECKIN_TICK_MS = 60000;

// ModelScope（魔搭）续期实现注入：discovery.cjs 顶部 require 了 adapters.cjs，
// 适配器反向 require 会形成循环依赖（Node 下取到半初始化模块），故与 qoderAdapter
// 同款处理——由编排层在这里把实现注入给适配器。
adapters.setModelScopeRefresh(discovery.refreshModelScopeToken);

// ===== 号池 JSON 导入（粘贴 / 文件共用）：单个对象或数组，字段容忍常见别名 =====

/** JSON 文本宽容解析（快照形态的 credentials/config 常是字符串内嵌 JSON） */
function looseJson(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const j = JSON.parse(value);
    return j && typeof j === "object" && !Array.isArray(j) ? j : null;
  } catch {
    return null;
  }
}

/**
 * zcode 快照形态识别（三种来源同构归一）：
 *   ① 账号切换工具导出：{meta:{label,email}, snapshot:{credentials, config}}
 *   ② 官方/手工裸快照：{credentials, config}（credentials 可为对象或 JSON 字符串）
 *   ③ 官方档案导出：{provider_api_keys, cred_file?…} 带 credentials 键的变体
 * 守卫：credentials JSON 必须含 zcode 特征键（zcodejwttoken / oauth:* / account-provider:*），
 * 否则不接管（其他渠道的 credentials 字段名撞车不误导）。
 */
function normalizeZcodeSnapshot(raw) {
  const snap = raw.snapshot && typeof raw.snapshot === "object" ? raw.snapshot : raw;
  const credJson = looseJson(snap.credentials);
  if (!credJson) return null;
  const keys = Object.keys(credJson);
  if (!keys.some((k) => k === "zcodejwttoken" || k.startsWith("oauth:") || k.startsWith("account-provider:"))) return null;
  const parsed = zcodeLocal.parseCredentials(credJson);
  const configJson = looseJson(snap.config);
  const configKeys = zcodeLocal.extractConfigApiKeys(configJson);
  const label = (raw.meta && (raw.meta.label || raw.meta.email || raw.meta.name)) || snap.label || snap.name || snap.email || "";
  const record = zcodeLocal.accountRecord(parsed, {
    profileApiKeys: { ...configKeys, ...(looseJson(snap.provider_api_keys) || {}) },
    jwtFallback: configKeys["builtin:zai-start-plan"] || configKeys["builtin:bigmodel-start-plan"] || "",
    name: String(label || snap.name || ""),
    email: String((raw.meta && raw.meta.email) || snap.email || ""),
  });
  if (!record.token && !record.refreshToken) return null;
  return { channel: "zcode", ...record, expiresAt: 0, source: "json" };
}

// 一条记录归一化为 addAccount 入参；token 与 refreshToken 均为空返回 null（交由上层按无效计数）
function normalizeAccountJson(raw, fallbackChannel) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  // zcode 快照顾例先行（整份 credentials 导入，含切号快照）
  const snap = normalizeZcodeSnapshot(raw);
  if (snap) return snap;
  const channel = adapters.get(raw.channel) ? String(raw.channel) : fallbackChannel;
  let token = String(raw.token ?? raw.accessToken ?? raw.access_token ?? raw.jwt ?? raw.JWT ?? raw.zcodeJwtToken ?? raw.zcodejwttoken ?? "").trim();
  token = token.replace(/^Cloud-IDE-JWT\s+/i, "").replace(/^Bearer\s+/i, "");
  let refreshToken = String(raw.refreshToken ?? raw.refresh_token ?? raw.apiKey ?? raw.codingPlanKey ?? "").trim();
  // 智能识别：如果是 zcode 渠道，且 token 看起来是 32 位 apiKey.secret（2段且非 JWT），将其归一化到 refreshToken
  if (channel === "zcode") {
    if (token && !refreshToken && /^[a-f0-9]{32}\.[a-zA-Z0-9_-]+$/i.test(token)) {
      refreshToken = token;
      token = "";
    }
    if (!token && !refreshToken) return null;
  } else if (!token) {
    return null;
  }
  // CatPaw：凭据是桌面端会话 Cookie 里的 X-Passport-Token 值，用户常整段粘 Cookie 串——
  // 归一到该字段的值（认不出就原样当裸 token，与适配器侧的容错同口径）
  if (channel === "catpaw") {
    token = require("./catpaw/credentials.cjs").passportTokenOf(token);
    if (!token) return null;
  }
  const dec = util.jwtDecode(token);
  let uid = String(raw.uid ?? raw.userId ?? raw.user_id ?? dec.uid ?? "").trim();
  if (!uid && refreshToken) {
    uid = crypto.createHash("sha256").update(refreshToken).digest("hex").slice(0, 16);
  }
  const out = {
    channel,
    uid,
    name: String(raw.name ?? raw.remark ?? "").trim(),
    token,
    refreshToken,
    expiresAt: Number(raw.expiresAt ?? raw.expires_at ?? 0) || 0,
    source: "json",
  };
  // zcode 专属画像字段（provider/email 透传 meta，切号快照缺失时这些是仅有的渠道身份）
  if (channel === "zcode" && (raw.provider || raw.email)) {
    out.meta = { provider: String(raw.provider || "zai"), email: String(raw.email || "") };
  }
  return out;
}

/** qoder-export 工具（tools/qoder-export）的产物：{ tool:"qoder-export v1", machine:{…}, results:[{channel, account:{…}, device:{…}, machineId, clientVersion}] }。
 *  一次导出「账号凭据 + 该机器的设备身份」——多账号要各自签到，就必须各自用绑定的身份（见 qoderAdapter.checkin）。
 *  故把设备身份一并转成账号的 meta.qoderDevice：顶层键取名 qoderDevice 以避开 store 的 meta 脱敏正则，
 *  否则 machineToken 这类键名会被 stripSensitiveMeta 当凭据清掉。 */
function parseQoderExportResults(parsed) {
  const list = [];
  let invalid = 0;
  const osKernel = /Version ([\d.]+)/.exec(String((parsed.machine && parsed.machine.os) || ""));
  for (const r of parsed.results) {
    const channel = String((r && (r.channel || r.product)) || "").trim();
    const acc = r && r.account;
    const dev = (r && r.device) || {};
    if (!channel || !adapters.get(channel) || !acc || !acc.token || !dev.machineToken) {
      invalid++;
      continue;
    }
    list.push({
      channel,
      uid: String(acc.uid || "").trim(),
      name: String(acc.name || "").trim(),
      token: String(acc.token).trim(),
      refreshToken: String(acc.refreshToken || "").trim(),
      expiresAt: util.toMs(acc.expiresAt),
      source: "json",
      meta: {
        machineId: String(r.machineId || "").trim(),
        // 令牌到期落 meta（顶层键 qoderAuth 避开脱敏正则）：Qoder 令牌非 JWT，通用临期预刷新靠它判断
        qoderAuth: { tokenExpiresAt: util.toMs(acc.expiresAt), refreshTokenExpiresAt: util.toMs(acc.refreshTokenExpiresAt) },
        qoderDevice: {
          machineToken: String(dev.machineToken || ""),
          machineType: String(dev.machineType || ""),
          machineCode: String(dev.machineCode || ""),
          machineId: String(r.machineId || "").trim(),
          clientVersion: String(r.clientVersion || "").trim(),
          hostname: String((parsed.machine && parsed.machine.hostname) || "").trim(),
          os: osKernel ? osKernel[1] : "",
        },
      },
      // 导出随附的模型目录（base64 的 QMC 信封）：目标机没装客户端时，fetchModels 靠它
      ...(r.catalog && r.catalog.data ? { catalog: { name: String(r.catalog.name || ""), data: String(r.catalog.data) } } : {}),
    });
  }
  return { list, invalid };
}

/** dumate-export 工具（tools/dumate-export）的产物：{ tool:"dumate-export v1", machine:{…}, results:[{channel, account:{uid,name,loginType,…}, cookies:[…], deviceId, clientVersion}] }。
 *  cookies 是从客户端 auth.json 解密出的登录态明文（58 条、约 13KB），是账号的**全部凭据**：
 *  打包进 token 加密列（JSON 字符串，见 dumate/credentials.cjs 注释块），不进 meta——
 *  meta 的脱敏正则与体积都不适合它。设备 ID / 客户端版本等非凭据指纹走 meta.dumateExport
 *  （与 qoderDevice 同思路：顶层键避开脱敏正则，重导时可更新）。 */
function parseDumateExportResults(parsed) {
  const list = [];
  let invalid = 0;
  const hostname = String((parsed.machine && parsed.machine.hostname) || "");
  for (const r of parsed.results) {
    const acc = r && r.account;
    const cookies = r && Array.isArray(r.cookies) ? r.cookies : [];
    // 工具产物 channel 恒为 dumate；写了别的渠道名说明文件被手工改过/版本不对，不收
    const claimed = String((r && r.channel) || "").trim();
    if (claimed && claimed !== "dumate") {
      invalid++;
      continue;
    }
    if (!acc || !acc.uid || !cookies.length) {
      invalid++;
      continue;
    }
    const loginType = String(acc.loginType || "bce");
    const env = {
      cookies,
      deviceId: String(r.deviceId || ""),
      clientVersion: String(r.clientVersion || ""),
      prdSource: loginType === "enterprise" ? "enterprise" : "personal",
      tenantId: String(acc.tenantName || ""),
      uid: String(acc.uid),
    };
    list.push({
      channel: "dumate",
      uid: String(acc.uid).trim(),
      name: String(acc.name || "").trim(),
      // 凭据包进 token 加密列；expiresAt 置 0 = 长期（cookies 失效由云端 401 归因）
      token: JSON.stringify(env),
      refreshToken: "",
      expiresAt: 0,
      source: "json",
      meta: {
        dumateExport: {
          loginType,
          deviceId: String(r.deviceId || ""),
          clientVersion: String(r.clientVersion || ""),
          installDir: String(r.installDir || ""),
          hostname,
          exportedAt: String(parsed.exportedAt || ""),
        },
      },
    });
  }
  return { list, invalid };
}

/** 解析 JSON 文本（对象 / 数组 / {accounts:[...]} 包装），返回 { list, invalid, reason?, unknownChannels? }。
 *  记录自带 channel 但**认不出**（已下线渠道 / 已删除的自定义提供商 / 名字写错）时**整批拒绝**：
 *  回报 unknownChannels 且 list 为空，调用方据此报错。绝不静默改判成界面当前渠道——那会造出
 *  「看着导入成功、其实永远连不上」的僵尸账号，而用户看不到任何异常。 */
function parseAccountsJson(text, fallbackChannel) {
  let parsed;
  try {
    parsed = JSON.parse(String(text || ""));
  } catch {
    throw new Error("JSON 解析失败：内容不是合法 JSON");
  }
  // 桌面端「导出选中账号」是元数据包（format=agenthub-accounts，故意不含 token）。
  // 它与明文凭据包的语义不同，直接按「缺 token」报错会把用户引向错误方向。
  if (parsed && parsed.format === "agenthub-accounts") {
    return { list: [], invalid: Array.isArray(parsed.accounts) ? parsed.accounts.length : 0, reason: "metadata-only" };
  }
  // qoder-export 工具产物（账号 + 设备身份）：单独一条解析路径（嵌套结构与普通凭据包不同）
  if (parsed && typeof parsed === "object" && parsed.tool === "qoder-export v1" && Array.isArray(parsed.results)) {
    return parseQoderExportResults(parsed);
  }
  // dumate-export 工具产物（解密后的登录 cookies + 设备 ID）：同为嵌套结构单独解析
  if (parsed && typeof parsed === "object" && parsed.tool === "dumate-export v1" && Array.isArray(parsed.results)) {
    return parseDumateExportResults(parsed);
  }
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.accounts) ? parsed.accounts : [parsed];
  const list = [];
  const unknownChannels = new Set();
  let invalid = 0;
  for (const item of arr) {
    // 空白 channel 视为「没写」→ 仍按界面选中渠道（fallbackChannel）导入；写了就必须认得出来
    const claimed = String((item && item.channel) || "").trim();
    if (claimed && !adapters.get(claimed)) {
      unknownChannels.add(claimed);
      continue;
    }
    const acc = normalizeAccountJson(item, fallbackChannel);
    if (acc) list.push(acc);
    else invalid++;
  }
  const out = { list, invalid };
  if (unknownChannels.size) {
    // 整批拒绝：连已解析出的账号一并清空——调用方即便漏判 unknownChannels，也不会把它们静默入库（双保险）
    out.list = [];
    out.unknownChannels = [...unknownChannels];
  }
  return out;
}

// 桌面元数据包 vs 凭据包：报错必须说清「文件本来就没有 token」，否则用户会反复换文件格式。
const METADATA_ONLY_MESSAGE = "这是旧版桌面端导出的账号元数据（不含 token），不能用于灌号。请改用：" + "① 粘贴含 token/refreshToken 的凭据 JSON（新版桌面端号池「导出」按钮的产物已含明文凭据）；" + "② 管理 API POST /api/accounts/import";
/** 文件里写了渠道名但认不出（已下线 / 已删除的自定义提供商 / 名字写错）：整批拒绝，不静默改判到界面当前渠道。 */
const unknownChannelMessage = (channels) => `文件里的渠道名无法识别：${channels.join("、")}。可能该渠道已下线，或名字写错了。请把文件里的 channel 字段改成正确渠道名，或删掉该字段（删掉后按界面上选中的渠道导入）。`;
// ZCode 已下线「从本机软件导入」：凭据只能走「OAuth 登录」（可选 Z.ai / BigModel）或「粘贴凭据导入」。
// 这是后端闸（界面同时隐藏该页签），绕过界面直接调 proxy_scan_import 也必须被拒。
const SCAN_IMPORT_DISABLED_MESSAGE = (channel) => `${store.channelDisplay(channel)} 不支持「从本机软件导入」：请在号池页点该渠道的「OAuth 登录」完成登录（可选 Z.ai / BigModel），或改用「粘贴凭据」导入。`;

/** 批量入池：同渠道同 uid 已存在则跳过（带设备身份的 qoder-export 包除外——重导要能刷新身份与凭据）；
 *  入池即后台查一次额度 */
function importAccounts(list) {
  const existing = store.listAccounts();
  let added = 0,
    dup = 0,
    updated = 0;
  for (const acc of list) {
    // 导出文件里带的模型目录：先落数据目录（目标机没装客户端时，fetchModels 靠它解密）
    if (acc.catalog && acc.catalog.data) {
      try {
        require("./qoderAuth.cjs").writeCatalogBlob(acc.channel, acc.uid, acc.catalog.data);
      } catch {
        /* 写失败不影响入库 */
      }
    }
    const hit = acc.uid ? existing.find((a) => a.channel === acc.channel && a.uid === acc.uid) : null;
    // 导出工具的导入是「账号 + 身份指纹」的绑定：重导必须更新，否则改了身份/换了机器再导也不生效
    // （qoder-export 绑设备身份、dumate-export 绑 cookies 快照 + 设备 ID）
    if (hit && acc.meta && (acc.meta.qoderDevice || acc.meta.dumateExport)) {
      const curMeta = hit.meta && typeof hit.meta === "object" ? hit.meta : {};
      const updates = { token: acc.token, status: "online", coolUntil: 0, coolReason: "" };
      if (acc.meta.dumateExport) {
        // DuMate 重导：cookies 快照与导出指纹一并刷新；refreshToken/expiresAt 语义（空/0）不变。
        // 同时作废进程内通行证缓存：旧 cookies 换的通行证最长还能被复用到自然过期（约 16h），
        // 云端若已连带作废旧票，表现为「重导完还是 401 且只能重启自愈」（评审 #2）
        updates.meta = { ...curMeta, dumateExport: acc.meta.dumateExport };
        try {
          require("./dumate/credentials.cjs").dropAccessToken(acc.uid);
        } catch {
          /* 清缓存失败不影响入库 */
        }
      } else {
        updates.refreshToken = acc.refreshToken || undefined;
        updates.expiresAt = acc.expiresAt || undefined;
        // qoderAuth（令牌到期，临期预刷新靠它）也要跟着重导一起更新，否则会留着旧到期时间
        updates.meta = { ...curMeta, machineId: acc.meta.machineId || curMeta.machineId, qoderAuth: acc.meta.qoderAuth || curMeta.qoderAuth, qoderDevice: acc.meta.qoderDevice };
      }
      store.updateAccount(hit.id, updates);
      credits.refreshAccount(hit.id).catch(() => {}); // 重导也刷一次余额，与新增分支同口径
      updated++;
      continue;
    }
    if (hit) {
      dup++;
      continue;
    }
    const id = store.addAccount(acc);
    credits.refreshAccount(id).catch(() => {}); // 入池即查一次额度（失败不阻塞）
    added++;
  }
  if (added || updated) emitPool();
  return { added, dup, updated };
}

/** qoder-export.exe 的位置：安装包里在 resources/qoder-export/（extraResources），开发态在仓库 tools/qoder-export/ */
function qoderExportToolPath() {
  const cands = [];
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, "qoder-export", "qoder-export.exe"));
  cands.push(path.join(__dirname, "..", "..", "..", "tools", "qoder-export", "qoder-export.exe"));
  for (const f of cands) {
    try {
      if (fs.existsSync(f)) return f;
    } catch {
      /* 忽略 */
    }
  }
  return null;
}
/** dumate-export.exe 的位置：与 qoder-export 同款布局（resources/dumate-export/ / tools/dumate-export/） */
function dumateExportToolPath() {
  const cands = [];
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, "dumate-export", "dumate-export.exe"));
  cands.push(path.join(__dirname, "..", "..", "..", "tools", "dumate-export", "dumate-export.exe"));
  for (const f of cands) {
    try {
      if (fs.existsSync(f)) return f;
    } catch {
      /* 忽略 */
    }
  }
  return null;
}
/** 网页端回传上限：exe 约 4.5MB，base64 后约 6MB，加密通道不适合再大的包 */
const QODER_EXPORT_TOOL_MAX = 12 * 1024 * 1024;

/** 号池结构变更通知（I5）：账号增删改 / 导入落库 / 渠道启闭后广播 {type:"pool"}。
 *  前端号池页对结构变化只认这一条（2 秒节流刷新），余额类的 credits 事件不再触发整页重排；
 *  浏览器端 SSE 与桌面 IPC 走同一个 platform 事件出口，两种形态都收得到 */
function emitPool() {
  try {
    events.emit({ type: "pool" });
  } catch {
    /* 广播失败不影响业务 */
  }
}

/** 把某个渠道从「它已经不再拥有的模型」的渠道排序里摘掉，返回清理条数。
 *  时机安全性由调用方保证：只在拉取该渠道目录**成功**后调用，此时目录就是上游真实状态。
 *  只处理顺序表里含该渠道的模型；不含的一律不动（一个模型都没有就完全不写盘）。
 *
 *  关键保护一：渠道被「上游启闭」关闭时**一律不清**。关闭是用户的临时决定，
 *  重开后指望排序原样回来；照清的后果是那些顺序永久丢失，且用户不会意识到是拉取干的。
 *
 *  关键保护二：判据只看「该渠道目录里是否真的有这个模型」，**不看 disabledModels**。
 *  模型开关同样是用户的临时决定（关掉省钱 / 排查），重开时排序必须还在——
 *  与渠道关闭一个待遇。modelOwners 会把 disabledModels 一起过滤掉，所以这里不能用它，
 *  必须直接问渠道目录。 */
function pruneOrderOfChannel(channel) {
  const ch = String(channel || "");
  if (!ch) return 0;
  const cfg = config.loadConfig();
  const map = cfg.proxy && cfg.proxy.modelOverrides;
  if (!map || typeof map !== "object") return 0;
  // 渠道已关闭：目录状态不代表上游真实情况（关着的渠道根本拉不到目录），不动配置。
  // 注意 channelOn 吃的是 proxy 段（不是整份配置），传错层级会恒判「启用」。
  if (!adapters.channelOn(ch, cfg.proxy)) return 0;
  const adapter = adapters.get(ch);
  if (!adapter) return 0;
  let pruned = 0;
  for (const model of Object.keys(map)) {
    const list = server.normalizeModelOrder(map[model]);
    if (!list.includes(ch)) continue;
    // 只问目录：该渠道的模型列表里逐字有没有这个名字（与 modelOwners 的 exact 分支同口径）。
    // 反向映射命中的渠道也算「有」——那种模型本来就不在目录里，靠映射可达。
    const inCatalog = adapter.models().some((m) => String(m) === String(model));
    const mappedIn = !!adapters.resolveModelTarget(model, ch, cfg.proxy);
    if (inCatalog || mappedIn) continue;
    const next = list.filter((x) => x !== ch);
    if (next.length) map[model] = next;
    else delete map[model]; // 清空即删键，配置保持干净（与前端「恢复自动路由」同口径）
    pruned++;
  }
  if (!pruned) return 0;
  config.saveConfig(cfg);
  // 配置变了要通知各页面刷新，否则模型页仍显示旧的「已失效」
  emitConfigChanged();
  oplog.log("info", "模型目录", `已清除 ${store.channelDisplay(ch)} 在 ${pruned} 个模型渠道排序中的失效项`);
  return pruned;
}

/** 服务端自动改写配置后的通知（单来源无账号模型自动关闭）：渲染层据此重拉快照，
 *  否则它随后的整份保存会用旧快照把刚写下的 disabledModels 回滚掉 */
function emitConfigChanged() {
  try {
    events.emit({ event: "config-changed" });
  } catch {
    /* 广播失败不影响业务 */
  }
}

/** 网关设置（框架整体配置的 proxy 段，深合并默认值后必有完整结构） */
function settings() {
  return config.loadConfig().proxy;
}

/** 渠道启闭（「上游启闭」弹窗）：与 adapters.channelOn 同口径（显式 false = 关闭，其余 = 启用） */
function channelOn(channel) {
  const v = (settings().channelEnabled || {})[channel];
  return v !== false;
}

let booted = false;

// ===== 签到（Trae ug 签到 / WB 双区 daily-checkin / WB AI trial 加油包，实测端点） =====
/** 批量签到动作：channel 为空 = 全渠道；accountId 指定 = 单账号（OAuth 登录后自动签到用）。
 *  国际版没有每日签到体系，checkin 动作对它自动改走 trial 加油包（与号池页按钮行为一致） */
let checkinBusy = false;
async function completeCheckinCaptcha({ ad, account, secrets, initial, captchaResult }) {
  if (captchaResult && captchaResult.ok) {
    if (captchaResult.claimResult) return captchaResult.claimResult;
    if (captchaResult.verifyParam) {
      return ad.checkin(account, secrets, {
        captcha: {
          verifyParam: String(captchaResult.verifyParam),
          region: captchaResult.region || (initial.captcha && initial.captcha.region),
          sceneId: initial.captcha && initial.captcha.sceneId,
        },
        planId: initial.planId,
        claimToken: initial.claimToken,
      });
    }
  }
  return (
    (captchaResult && captchaResult.claimResult) || {
      ok: false,
      needCaptcha: !!(captchaResult && captchaResult.needCaptcha),
      message: (captchaResult && captchaResult.message) || "人机校验未完成",
    }
  );
}

/** 自动人机校验失败后的统一收口：保留原因，标记 skipped 与 needCaptcha */
function skippedCheckinResult(r, cap) {
  const needCaptcha = !!(cap && cap.needCaptcha);
  return {
    ...(r || {}),
    ok: false,
    needCaptcha,
    skipped: true,
    message: (r && r.message) || (needCaptcha ? "该操作需要完成一次人机校验，请到号池页手动点「签到」/「一键签到」" : "自动人机校验未完成，请稍后重试"),
  };
}

/** 签到人机校验编排（checkinBatch 与自测共用）：
 *  - autoFirst（渠道级「一键签到」）：先自动（无感 / 自动拖滑块），人机校验没过再弹官方 SDK 验证窗人工拖；
 *  - interactive（单账号行内「签到/重新签到」）：直接弹窗人工拖；
 *  - 其余（定时自动签到 / OAuth 登录后自动签到）：纯自动，不弹窗，失败如实标 skipped。 */
async function solveCheckinCaptcha({ ad, account, secrets, initial, interactive, autoFirst, onVerify, solveCaptcha = platform.solveCaptcha }) {
  const finish = (cap) => completeCheckinCaptcha({ ad, account, secrets, initial, captchaResult: cap });
  if (autoFirst) {
    const cap = await solveCaptcha(initial.captcha, { auto: true, onVerify });
    const r = await finish(cap);
    if (r && r.ok) return r;
    // 只有「自动人机校验未通过」才值得再弹窗让用户手动拖；其它业务错误（如领取处理中）原样收口
    if (!(r && r.needCaptcha)) return skippedCheckinResult(r, cap);
    const manualCap = await solveCaptcha(initial.captcha, { onVerify });
    return finish(manualCap);
  }
  if (interactive) {
    const cap = await solveCaptcha(initial.captcha, { onVerify });
    return finish(cap);
  }
  const cap = await solveCaptcha(initial.captcha, { auto: true, onVerify });
  const r = await finish(cap);
  if (r && r.ok) return r;
  return skippedCheckinResult(r, cap);
}

async function checkinBatch({ channel, accountId, action, interactive, autoFirst }) {
  const acts = ["status", "checkin", "trial"];
  const act = acts.includes(String(action)) ? String(action) : "checkin";
  if (checkinBusy && act !== "status") return { ok: false, action: act, total: 0, okCount: 0, rows: [], message: "签到进行中" };
  if (act !== "status") checkinBusy = true;
  try {
    const accounts = store.listAccounts().filter((a) => (!channel || a.channel === channel) && (!accountId || a.id === accountId) && a.hasToken && a.status !== "disabled");
    const rows = [];
    for (const acc of accounts) {
      // 避免突发并发风控：多账号批量操作（非纯状态查询）在账号之间注入 800ms ~ 2000ms 随机间隔
      if (act !== "status" && accounts.length > 1 && rows.length > 0) {
        const jitter = 800 + Math.floor(Math.random() * 1200);
        await new Promise((r) => setTimeout(r, jitter));
      }
      const ad = adapters.get(acc.channel);
      // 账号表可能残留已下架渠道的 channel（渠道注册表收缩后）——不守卫会在下面
      // ad.checkinStatus 处抛 TypeError，把整批签到拖进 catch 逐条报「Cannot read properties of null」
      if (!ad) {
        rows.push({ accountId: acc.id, channel: acc.channel, name: acc.name, uid: acc.uid, ok: false, message: `未知渠道 ${acc.channel}（适配器未注册）` });
        continue;
      }
      const useAct = act === "checkin" && acc.channel === "workbuddy_ai" ? "trial" : act;
      // 自动签到预检：当天已成功过就不再 claim，省一次请求也少撞一次设备级限流。
      // deferred（窗口未开 → 已约好到点重试）与 windowClosed（活动未开启，等改时间后重跑）
      // 都不算"已成功"，否则重试会被这条预检跳过、当天漏签。
      if (useAct === "checkin" && !interactive && acc.checkin && acc.checkin.day === store.dayStr() && acc.checkin.ok === true && acc.checkin.deferred !== true && acc.checkin.windowClosed !== true) {
        rows.push({ accountId: acc.id, channel: acc.channel, name: acc.name, uid: acc.uid, ok: true, already: true, message: "今日已签到（预检跳过）" });
        continue;
      }
      // 9074 冷却中：跳过本次，退避到点后由自动 tick 重试（撞上去也只会再吃一次限流）
      const cd9074 = Number(acc.checkin && acc.checkin.retry9074At) || 0;
      if (useAct === "checkin" && cd9074 > Date.now()) {
        rows.push({ accountId: acc.id, channel: acc.channel, name: acc.name, uid: acc.uid, ok: false, deferred: true, retryAt: cd9074, message: "上游签到限流冷却中，稍后自动重试" });
        continue;
      }
      let secrets = store.accountSecrets(store.getAccount(acc.id));
      try {
        // 凭证保鲜：手上 token 已过期/临期时先刷一次（与余额链路 ensureFreshSecrets 同一口径）。
        // 缺这一步时，noPersist 渠道（AutoClaw 的新凭证只进适配器进程缓存、不落库）在进程
        // 重启后会拿着库内旧 token 直接吃 401——表现为「签到报登录态已过期，对话却正常」
        const tokenBefore = secrets.token;
        if (useAct !== "status") secrets = await credits.ensureFreshSecrets(acc, secrets);
        let r;
        if (useAct === "status") r = await ad.checkinStatus(acc, secrets);
        else if (useAct === "checkin") {
          r = await ad.checkin(acc, secrets);
          // 预刷新没赶上（或 refreshToken 刚被上游轮换）：刷新后重试一次，
          // 与对话链路 attemptChat 的 401 处理同款（single-flight，不重复刷）。
          // 预刷新已经换过 token 时不再刷第二次——那会白消耗一次 refresh_token 轮换
          if (r && r.authError && secrets.token === tokenBefore) {
            const rr = await adapters.refreshTokenLocked(acc.channel, acc, secrets).catch(() => ({ ok: false }));
            if (rr.ok) {
              secrets = { ...secrets, token: rr.token, refreshToken: rr.refreshToken };
              if (!rr.noPersist) store.updateAccount(acc.id, { token: rr.token, refreshToken: rr.refreshToken });
              r = await ad.checkin(acc, secrets);
            }
          }
          // Trae 9074 是设备级限流：换一套设备指纹重试一次，仍失败则按退避冷却并交给自动 tick 重试
          if (r && r.code === 9074 && typeof ad.rotateCheckinDevice === "function") {
            const nextGen = ad.rotateCheckinDevice(acc);
            const retry = await ad.checkin({ ...acc, checkin: { ...(acc.checkin || {}), deviceGeneration: nextGen } }, secrets);
            if (retry && retry.code !== 9074) {
              r = retry;
            } else {
              const count = Number((acc.checkin && acc.checkin.retry9074Count) || 0) + 1;
              const retryAt = store.noteCheckinCooldown(acc.id, count);
              acc.checkin = { ...(acc.checkin || {}), deviceGeneration: nextGen, retry9074Count: count, retry9074At: retryAt };
              r = { ...(retry || {}), code: 9074, deferred: true, retryAt, message: (retry && retry.message) || r.message || "上游签到限流" };
            }
          }
          // 人机校验二段流（zcode 领奖励 / 小浣熊领每日积分同款）：适配器返回 needCaptcha 时，
          // 按发起方式分流——渠道级「一键签到」先自动（无感/自动拖滑块），没过再弹窗人工拖；
          // 单账号手动签到直接弹官方 SDK 验证窗；定时自动签到纯自动不弹窗
          if (r && r.needCaptcha && r.captcha && r.captcha.sceneId && typeof ad.checkin === "function") {
            const initial = r;
            const onVerify = (verifyParam) =>
              ad.checkin(acc, secrets, {
                captcha: { verifyParam, region: initial.captcha.region, sceneId: initial.captcha.sceneId },
                planId: initial.planId,
                claimToken: initial.claimToken,
              });
            r = await solveCheckinCaptcha({ ad, account: acc, secrets, initial, interactive, autoFirst, onVerify });
          }
        } else r = typeof ad.trial === "function" ? await ad.trial(acc, secrets) : { ok: false, message: "该渠道没有加油包" };
        // 【已移除】国际版「每日活跃」三件套调用（2026-10-31）。原实现在 trial 之后自动跑
        // ①活跃上报 ②免费模型保活 ③网页建会话，目的是补齐每日奖励的判定通道——属替账号制造
        // 使用行为，不是账号管理；且①②的端点在客户端新版本里已不存在。国际版每日签到
        // （daily-checkin）不受影响，仍由 ad.checkin 正常完成。
        // 小浣熊首登奖励（一次性新手福利，桌面端/手机端各一条）自动领取：台账（meta.onboardingGrants）
        // 未结算才探测，成功（含幂等 granted=false）落标记，失败不落、下轮签到/自动签到自然重试
        // （「直到领取成功，后续不再领取」）。签到失败（401/网络）时跳过——凭证问题领取也必然失败
        if (useAct === "checkin" && acc.channel === "raccoon" && r.ok && typeof ad.claimOnboarding === "function") {
          try {
            const ob = await ad.claimOnboarding(acc, secrets);
            // settled 只含探测成功的增量（部分失败时成功那条也要落台账），401/全失败时为空
            if (ob && ob.settled && Object.keys(ob.settled).length) {
              store.noteOnboardingGrant(acc.id, ob.settled);
            }
            if (ob && (ob.claimed > 0 || ob.failed > 0)) {
              r.onboarding = { claimed: ob.claimed, already: ob.already, failed: ob.failed, points: ob.claimedPoints };
              const parts = [];
              if (ob.claimed > 0) parts.push(`首登奖励领取 ${ob.claimed} 项（+${ob.claimedPoints}）`);
              if (ob.already > 0) parts.push(`${ob.already} 项此前已领`);
              if (ob.failed > 0) parts.push(`${ob.failed} 项领取失败（下次签到自动重试）`);
              if (parts.length) r.message = `${r.message || "签到成功"} · ${parts.join("，")}`;
            }
          } catch {
            /* 领取失败不影响签到本身 */
          }
        }
        rows.push({ accountId: acc.id, channel: acc.channel, name: acc.name, uid: acc.uid, ok: !!r.ok, ...r });
        // 签到结果落操作日志（needCaptcha=需人工过码记 warn，失败记 error）
        if (useAct !== "status") {
          oplog.log(r && r.needCaptcha ? "warn" : r && r.ok ? "info" : "error", "签到", String(r.message || (r.ok ? "签到完成" : "签到失败")).slice(0, 400), { channel: acc.channel, target: acc.name || acc.uid || acc.id, detail: r && r.error ? String(r.error).slice(0, 400) : "" });
        }
        // 今日签到记录落库（号池行内按钮三态 + 详情弹窗的数据源）；status 是纯读取，不记
        if (useAct !== "status") {
          try {
            store.noteCheckin(acc.id, r, useAct);
          } catch {
            /* 记录失败不影响签到本身 */
          }
        }
        // 签到成功（且不是幂等/不可用）后顺手刷新余额，让号池立刻看到新积分
        if (useAct !== "status" && r.ok && !r.unavailable && !r.already) {
          credits.refreshAccount(acc.id).catch(() => {});
        }
      } catch (e) {
        const msg = String((e && e.message) || e);
        rows.push({ accountId: acc.id, channel: acc.channel, name: acc.name, uid: acc.uid, ok: false, message: msg });
        if (useAct !== "status") {
          oplog.log("error", "签到", msg.slice(0, 400), { channel: acc.channel, target: acc.name || acc.uid || acc.id });
        }
        if (useAct !== "status") {
          try {
            store.noteCheckin(acc.id, { ok: false, message: msg }, useAct);
          } catch {
            /* 忽略 */
          }
        }
      }
    }
    const okCount = rows.filter((r) => r.ok).length;
    // 只有真正改了状态的 checkin/trial 才广播：status 是纯读取。广播它会让「收到 credits 就刷新」
    // 的号池页被自己触发的刷新再次唤醒，形成约 1.2 秒一轮的自激刷新循环（每轮还白打一次上游接口）
    if (act !== "status") events.emit({ type: "credits" });
    // 渠道可声明「领取窗口未开」（Qoder 每日 Credits 10:00 UTC+8 重置）：
    // 聚合最晚的重试时刻，供 checkinAutoTick 延后当天的自动签到
    const deferredRetryAt = rows.reduce((n, x) => Math.max(n, (x && x.deferred && Number(x.retryAt)) || 0), 0);
    return { ok: true, action: act, total: rows.length, okCount, rows, ...(deferredRetryAt ? { deferredRetryAt } : {}) };
  } finally {
    if (act !== "status") checkinBusy = false;
  }
}

// ===== 定时自动签到：按渠道各自的规则跑（号池页每渠道设时间与抖动；默认全关） =====
// setInterval 常驻、tick 动态读配置——开关/时间改完即生效，无需重启；当天已跑过不重跑。
// 重启应用后当天会再跑一次：签到/加油包都是幂等语义（already 不算失败），无害
let checkinTimer = null;
// 渠道 → 已自动完成的日期（YYYY-MM-DD）；窗口未开/被其它签到占用的渠道不落标记，留给下轮 tick
let lastAutoCheckinDay = {};
// 渠道 → deferred 延后重试时刻：窗口开放前 60s tick 直接跳过，且不标记当天已完成——否则
// 一天一次的语义会永久错过当日窗口（Qoder 每日 Credits 10:00 UTC+8 重置）
let autoDeferredUntil = {};
// 各渠道串行跑的运行标志：checkinBatch 有全局互斥，并行发起会让后一个渠道直接被拒
let autoRunning = false;

/** 抖动偏移（毫秒）：同一天同一渠道、同一账号确定性伪随机（FNV-1a），跨天重算——
 *  到点后随机延迟 0~jitterMin 分钟执行，即同一渠道下每个账号的签到时刻各不相同。
 *  参考 trae2api-hub 的「账号之间按 pacing 错峰（45s + 0~75s 抖动）」：这里把错峰做进
 *  自动签到的计划时刻本身；jitterMin=0 时同渠道账号会在同一刻到期，由 checkinAutoTick
 *  的循环里补 800~2000ms 间隔兜底（防风控）。 */
function checkinJitterOffset(day, channel, jitterMin, accountKey = "") {
  const j = Math.max(0, Math.min(180, Math.round(Number(jitterMin) || 0)));
  if (!j) return 0;
  let h = 2166136261;
  const s = `${day}|${channel}|${accountKey}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % (j * 60000 + 1);
}

/** 某账号在某日历日的计划执行时刻（该日 HH:mm + 该账号的确定性抖动），毫秒时间戳。
 *  accountKey 传账号 id（缺省按即时时刻算，兼容旧调用：只有一个渠道级偏移） */
function checkinPlannedAt(day, channel, rule, accountKey = "") {
  const [Y, M, D] = String(day).split("-").map(Number);
  const [h, m] = String((rule && rule.time) || "09:00")
    .split(":")
    .map((x) => Number(x) || 0);
  const d = new Date(Y || 1970, (M || 1) - 1, D || 1, h, m, 0, 0);
  return d.getTime() + checkinJitterOffset(day, channel, rule && rule.jitterMin, accountKey);
}

/**
 * 判定某账号当前的待执行计划实例（tick 与自测共用）：
 *   返回 "" = 无（未启用 / 今天已完成 / 延后窗口未到 / 未到期）
 *   返回 day = 执行今天的实例（优先；一天只跑一次，不补历史欠账）
 *   返回 prevDay = 执行昨天被抖动推到今天凌晨的实例（如 23:30 + 180 分钟 → 次日 01:30）。
 *     只按"今天"算会让靠近午夜的配置在跨天瞬间把当天计划整个跳过（次日又重算 → 天天不跑）；
 *     但仅接续「确实跨午夜且未执行」的昨日实例，未跨天的昨日欠账不补
 *   accountKey 是账号 id：同一渠道下各账号的抖动偏移各不相同（账号之间的时间差）
 */
function checkinDueKey(now, day, prevDay, channel, rule, lastKey, deferredUntil, accountKey = "") {
  if (!rule || !rule.enabled) return "";
  if (lastKey === day) return "";
  if (now < (Number(deferredUntil) || 0)) return "";
  if (now >= checkinPlannedAt(day, channel, rule, accountKey)) return day;
  const midnightToday = new Date(now);
  midnightToday.setHours(0, 0, 0, 0);
  const prevPlanned = checkinPlannedAt(prevDay, channel, rule, accountKey);
  if (lastKey !== prevDay && prevPlanned >= midnightToday.getTime() && now >= prevPlanned) return prevDay;
  return "";
}

/** 自动签到标记键：渠道 + 账号（同一渠道下不同账号各自错峰、各自记录当天是否已签） */
function autoCheckinKey(channel, accountId) {
  return `${channel}:${accountId}`;
}

function checkinAutoTick() {
  try {
    const cfg = settings();
    // 唤醒守卫（见 backend/wakeGuard.cjs）：
    //   B. 先做时间跳跃检测——不依赖电源事件的兜底：睡眠期间定时器被冻结，
    //      唤醒后本轮间隔远大于 60s，推定刚唤醒并置静默窗（必须**先于** A/C 判定调用）
    //   A. 唤醒后 15 秒静默窗内不启动签到——否则一醒就开跑，与 Chromium 会话/GPU 恢复叠加
    //   C. 还要求「应用已连续唤醒 ≥ 30 秒」——签到批量本身持续 20~30 秒且带抖动，
    //      静默窗一过就开跑仍会压在用户刚开始操作的时刻上
    // ⚠ 守卫不通过时**不能**落当天标记：直接 return 让下一轮 tick 自然重试，
    //   否则当天签到会被永久跳过（标记只在真正发起该渠道签到前落）
    wakeGuard.noteTick("checkin-auto", CHECKIN_TICK_MS);
    if (!wakeGuard.checkinAllowed()) return;
    const rules = cfg.checkinAutoRules || {};
    const now = new Date();
    const day = store.dayStr(now.getTime());
    const prevDay = store.dayStr(now.getTime() - 86400000);
    const due = [];
    const allAccounts = store.listAccounts();
    for (const [channel, rule] of Object.entries(rules)) {
      // 关闭的渠道不签（上游启闭：调用类操作对它一律不存在）
      if (!channelOn(channel)) continue;
      // 抖动按「同一渠道下不同账号」错开：每个账号用自己的偏移算计划时刻，
      // 到谁的时刻就签谁——不再是一到点把整渠道的账号一口气签掉。
      const chAccounts = allAccounts.filter((a) => a.channel === channel && a.hasToken && a.status !== "disabled");
      for (const acc of chAccounts) {
        const key = autoCheckinKey(channel, acc.id);
        const dueKey = checkinDueKey(now.getTime(), day, prevDay, channel, rule, lastAutoCheckinDay[key], autoDeferredUntil[key], acc.id);
        if (dueKey) due.push({ channel, key, accountId: acc.id, dueKey });
      }
    }
    if (!due.length || autoRunning) return;
    autoRunning = true;
    void (async () => {
      try {
        let done = 0; // 本轮已发起的签到数：同 tick 内多个账号到期时，账号之间仍要隔开随机时间
        for (const { channel, key, accountId, dueKey } of due) {
          if (Date.now() < (autoDeferredUntil[key] || 0)) continue;
          lastAutoCheckinDay[key] = dueKey;
          // 防风控节奏：逐账号单批调用时 checkinBatch 内的 800~2000ms 间隔不可达（accounts.length>1 才注入），
          // 这里补回——jitterMin=0（或几个账号恰好同一时刻到点）时不至于同一 tick 内背靠背连打上游
          if (done > 0) await new Promise((r) => setTimeout(r, 800 + Math.floor(Math.random() * 1200)));
          done++;
          let res = null;
          try {
            res = await checkinBatch({ accountId, action: "checkin" });
          } catch {
            /* 异常留待下一轮 tick 重试 */
          }
          // 被其它签到占着（手动在跑）或异常：撤销当天标记，下一轮 tick 自然重试
          if (!res || res.ok === false) {
            lastAutoCheckinDay[key] = "";
            continue;
          }
          // 自动签到触发记录（明细每账号一条已在 checkinBatch 里落，这里补触发上下文一条）
          oplog.log("info", "自动签到", `定时触发 · 成功 ${res.okCount}/${res.total}`, { channel, target: accountId });
          // deferred：撤销当天标记并记录重试时刻——60s tick 到点自会重跑并真正完成签到
          if (res.deferredRetryAt && res.deferredRetryAt > Date.now()) {
            lastAutoCheckinDay[key] = "";
            // 延后只在当天内生效：retryAt 一旦落在明天及以后（远期活动实例/字段异常），
            // 窗口交由次日的例行签到重新评估——不让一个渠道的 deferred 停摆它自己好几天
            const endOfDay = new Date(now);
            endOfDay.setHours(24, 0, 0, 0);
            autoDeferredUntil[key] = Math.min(res.deferredRetryAt, endOfDay.getTime());
          }
        }
      } finally {
        autoRunning = false;
      }
    })();
  } catch {
    /* 配置读取失败下轮再试 */
  }
}
function startCheckinAuto() {
  stopCheckinAuto();
  checkinTimer = setInterval(checkinAutoTick, CHECKIN_TICK_MS);
}
function stopCheckinAuto() {
  if (checkinTimer) clearInterval(checkinTimer);
  checkinTimer = null;
}

/** 启动装配：规则热加载初始化 + 数据库 + 定时额度刷新 + 网关随应用启动
 *  网关不再有「记住上次开关」选项：打开应用即监听，手动停止只影响本次会话。 */
async function boot() {
  if (booted) return;
  booted = true;
  rules.init();
  store.open();
  // 存量迁移（deviceMid 撞车自愈启动闸）：历史版本会给「导入时是本机登录态」的账号继承
  // 同一枚 live 指纹（adopt 陷阱），多号共用一枚指纹 = 一号领取全组 1004。
  // 启动时静默跑一次修复，只动撞车/被烧的账号，正常账号零影响（幂等）
  try {
    const zs = require("./zcodeSwitch.cjs");
    const ds = zs.deviceStatus();
    if (ds.rows.some((r) => r.conflictWith.length || r.burnedLikely || !r.deviceMid)) {
      zs.repairDeviceMid({});
    }
  } catch {
    /* 迁移失败不阻断启动，号池页仍可手动修复 */
  }
  credits.startScheduler(() => settings().creditsRefreshMin);
  startCheckinAuto();
  wbPresence.start();
  // ZCode 模型能力数据联网自动更新：软件自带一份兜底（assets），联网时按 revision 更新到官方最新，
  // 失败一律静默保留现有数据。只写落盘副本，不碰调度、不产生 UI 事件
  zcodeBuiltin.startUpdater({ getConfig: () => rules.get("headers.json").zcode });
  // 网关随应用启动：设置页已移除「记住网关开关」选项，打开应用即监听配置里的端口。
  // 启动失败（端口被占等）必须留痕：此前 `.catch(() => {})` 连失败原因一起丢掉，
  // 用户只会看到「网关没起来」而日志里没有任何线索
  void server
    .start(settings)
    .then((r) => {
      oplog.log(r && r.ok ? "info" : "error", "网关启停", r && r.ok ? `随应用启动（端口 ${r.port}${r.already ? "，本就运行中" : ""}）` : `随应用启动失败：${(r && r.message) || "未知原因"}`);
      events.emit({ type: "status" });
    })
    .catch((e) => oplog.log("error", "网关启停", `随应用启动异常：${(e && e.message) || e}`));
}

/** 停掉本模块持有的全部定时设施与在途流程（额度刷新 / 自动签到 / 在途 OAuth）。
 *  shutdown 时与网关监听一起停。 */
function stopTimers() {
  credits.stopScheduler();
  stopCheckinAuto();
  wbPresence.stop();
  discovery.cancelOAuth();
  zcodeBuiltin.stopUpdater();
}

function shutdown() {
  stopTimers();
  server.stop();
}

/**
 * 模块开关（issue #91）运行时启停。
 * 开：从未装配过（启动时模块被关）→ 完整 boot（含网关监听）；装配过 → 只重启各定时设施，
 *     不重新拉起网关（boot 时已启动；用户本次手动停掉的保持停止，直到下次打开应用）。
 * 关：停定时器/网关并关库（各 store 函数入口都惰性 open，随时可重开）。
 * 不动 booted 装配闸与 rules 监听：重启应用后由启动短路决定是否装配，
 * 会话内反复开关不做全量拆卸/重建，避免 chokidar 重复挂监听。
 */
function setRuntime(on) {
  if (on) {
    if (!booted) return boot();
    credits.startScheduler(() => settings().creditsRefreshMin);
    startCheckinAuto();
    wbPresence.start();
    zcodeBuiltin.startUpdater({ getConfig: () => rules.get("headers.json").zcode });
    events.emit({ type: "status" });
    return Promise.resolve();
  }
  credits.stopScheduler();
  stopCheckinAuto();
  wbPresence.stop();
  discovery.cancelOAuth();
  zcodeBuiltin.stopUpdater();
  server.stop();
  try {
    store.close();
  } catch {
    /* 关闭失败无碍，句柄随进程退出 */
  }
  events.emit({ type: "status" }); // 侧栏网关卡片立即回到已停止态，不等下一次轮询
  return Promise.resolve();
}

// ===== IPC =====

function ok(data) {
  return { ok: true, ...data };
}
function fail(message) {
  return { ok: false, message: String((message && message.message) || message) };
}
function handle(fn) {
  return async (_event, args) => {
    try {
      return await fn(args || {});
    } catch (e) {
      return fail(e);
    }
  };
}

// 本机 agent 当前登录态速查（渠道 → uid）：读几个本地 JSON/信封，10s TTL 缓存，
// 号池轮询频率高，不能每次都全量重扫五个客户端的登录文件
let localLoginsCache = { at: 0, map: {} };
function currentLocalLogins() {
  const now = Date.now();
  if (now - localLoginsCache.at < 10000) return localLoginsCache.map;
  let map = {};
  try {
    map = discovery.currentLocalLogins() || {};
  } catch {
    /* 探测失败按「无本机登录」处理，徽标只是提示性信息 */
  }
  localLoginsCache = { at: now, map };
  return map;
}

/**
 * OAuth 内嵌授权窗（商汤小浣熊专用）：授权页开在我们自己的沙箱 BrowserWindow 里，
 * 登录收尾时页面会跳 office-raccoon://auth/callback?code=xxx 深链——在本窗内截获该地址
 * （will-navigate 拦截 + windowOpen 拦截 + 加载失败兜底三路），授权码只进 AgentHub：
 * 不进系统浏览器、不拉起官方客户端，官方客户端因此拿不到也消费不掉这个一次性授权码。
 * 一次性 in-memory session：多账号连登时上一个账号的网页登录态不残留，每次都从零开始登录。
 */
function openAuthWindow(opts) {
  const { BrowserWindow } = require("electron");
  let win;
  try {
    win = new BrowserWindow({
      width: 460,
      height: 720,
      show: false,
      center: true,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      title: String(opts.title || "授权登录"),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        partition: `oauth-${Date.now()}`,
      },
    });
  } catch (e) {
    return { ok: false, message: `授权窗口创建失败：${(e && e.message) || e}` };
  }
  let fired = false;
  const capture = (url) => {
    if (fired || !/^office-raccoon:\/\//i.test(String(url || ""))) return;
    fired = true;
    try {
      opts.onCaptured(String(url));
    } catch {
      /* 回调内部自管成败 */
    }
  };
  const isAuthPage = (u) => /^https?:\/\//i.test(String(u || ""));
  // 网络层首道闸门：拦截 office-raccoon:// 请求并直接 cancel，绝对不向宿主操作系统派发（防止唤醒小浣熊客户端造成切号顶号）
  try {
    win.webContents.session.webRequest.onBeforeRequest({ urls: ["office-raccoon://*"] }, (details, callback) => {
      capture(details.url);
      callback({ cancel: true });
    });
  } catch {
    /* 容错 */
  }
  // 新开窗（含 target=_blank / window.open）：深链接管捕获，其余一律交系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^office-raccoon:\/\//i.test(url)) capture(url);
    else if (isAuthPage(url)) platform.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (ev, url) => {
    if (/^office-raccoon:\/\//i.test(url)) {
      ev.preventDefault();
      capture(url);
    }
  });
  win.webContents.on("will-redirect", (ev, url) => {
    if (/^office-raccoon:\/\//i.test(url)) {
      ev.preventDefault();
      capture(url);
    }
  });
  win.webContents.on("did-fail-load", (_ev, code, _desc, validatedURL) => {
    // 某些 Electron 版本不派发深链 will-navigate：导航失败（未知协议）时从出错地址回捞
    capture(validatedURL);
  });
  win.on("closed", () => {
    try {
      opts.onClosed();
    } catch {
      /* 已收尾 */
    }
  });
  win.once("ready-to-show", () => {
    try {
      win.show();
      win.focus();
    } catch {
      /* 已关 */
    }
  });
  win.loadURL(String(opts.url)).catch((e) => {
    // 主文档加载失败（断网/被拦）：如实报错后关窗，走失败收尾
    if (!win.isDestroyed()) win.webContents.executeJavaScript(`document.title=${JSON.stringify(`加载失败：${String((e && e.message) || e)}`)}`).catch(() => {});
  });
  return {
    ok: true,
    close: () => {
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        /* 已关 */
      }
    },
    // ===== Cookie 采集（ModelScope 专用；见 discovery.beginModelScopeOAuth）=====
    // 为什么需要：魔搭的点赞与「每日登录(daily_active)」只在 **Web 会话(Cookie)** 下生效，
    // OAuth/ms- 令牌调用该族端点会被拒（401 oauth token is not supported）或不计日活。
    // 授权窗用独立 partition，登录后 Cookie 落在该 partition 的 jar 里，可直接读走——
    // 这样用户仍然「只点一次授权」，却拿到了会话凭据。
    collectCookie: async (domains) => {
      try {
        const sess = win.webContents.session;
        const all = await sess.cookies.get({});
        const allow = domains && domains.length ? domains : ["modelscope.cn"];
        const hit = all.filter((c) =>
          allow.some((d) =>
            String(c.domain || "")
              .replace(/^\./, "")
              .endsWith(d)
          )
        );
        if (!hit.length) return "";
        // 整组拼接：魔搭登录态由多个 cookie 共同构成（m_session_id / csrf_token / _tb_token_ 等），
        // 只挑一个会失效——实测必须整组发送
        return hit.map((c) => `${c.name}=${c.value}`).join("; ");
      } catch {
        return "";
      }
    },
  };
}

/** 号池全量视图：五渠道聚合 + 账号明细 + 调度策略（号池页数据源） */
function poolView(opts) {
  const all = !!(opts && opts.all); // 弹窗需要全量（含已关闭渠道，带开关），页面视图默认只出启用的
  const agents = store.listAgents();
  const localLogins = currentLocalLogins();
  const health = server.channelHealthSnapshot(); // 渠道降级快照一次取全（循环内逐渠道取是全表快照 ×5）
  const channelEnabled = settings().channelEnabled || {};
  const checkinRules = settings().checkinAutoRules || {};
  const now = Date.now();
  // 阈值随设置热生效（无需重启网关）：每次出号池视图前对齐一次（廉价的模块级 setter）。
  // poolSummary 的账号级 expiringSoon 与逐包用的是同一个值，改设置两处一起变。
  pool.setExpiringSoonDays(settings().expiringSoonDays);
  // 逐包一次全量读出再分桶：每账号一次查是 N+1（200 账号实测 15ms 上下，方差大）。
  // store.cjs 的 listKeys() 统计每把 Key 的今日用量走的也是「一次全量 + Map join」同一形态
  const packagesByAccount = store.listAllCreditPackages();
  return store.CHANNELS.filter((c) => all || channelOn(c.id)).map((c) => {
    const summary = pool.poolSummary(c.id);
    const localUid = String((localLogins[c.id] && localLogins[c.id].uid) || "");
    const accounts = pool.poolAccounts(c.id).map((a) => ({
      ...a,
      modelCool: pool.accountModelCool(a.id),
      // 逐包明细：时间态（expired/expiringSoon）每次出视图重算，不落库
      packages: pool.decoratePackageStates(packagesByAccount.get(a.id) || [], now),
      // 当前电脑上的 agent 客户端登录的就是这个账号（按本机登录态 uid 比对）
      liveHere: !!(localUid && a.uid && String(a.uid) === localUid),
    }));
    const agent = agents.find((a) => a.id === c.id) || {};
    const rule = checkinRules[c.id];
    const ad = adapters.get(c.id);
    return {
      ...c,
      // 成本档：库内值优先（用户可能改过），空值回落 CHANNELS 种子默认
      costTier: agent.costTier || c.costTier || "",
      poolStrategy: agent.poolStrategy || "expire_first",
      // 按渠道自动签到规则（号池页工具栏「自动签到」设置按钮的读源；写走 proxy_checkin_auto_set）
      checkinAuto: { enabled: !!(rule && rule.enabled), time: (rule && rule.time) || "09:00", jitterMin: Number((rule && rule.jitterMin) || 0) },
      // 渠道启闭（「上游启闭」弹窗）：缺省 = 启用
      enabled: channelOn(c.id),
      summary,
      accounts,
      // 目录接口是否需要登录态（口径与 proxy_models_sync 的 needAuth 一致）：
      // 前端「全部拉取」据此跳过号池里没有可用账号的渠道，不把它算作失败
      modelsNeedAuth: !(ad && ad.modelsNeedAuth === false),
      health: health[c.id] || null, // 降级状态（until/reason/streak），null=正常
    };
  });
}

function gatewayStatus() {
  const s = server.status();
  const cfg = settings();
  return {
    ...s,
    port: s.running ? s.port : cfg.port,
    bind: s.running ? s.bind : cfg.bind,
    baseUrl: `http://${s.running ? s.bind : cfg.bind}:${s.running ? s.port : cfg.port}/v1`,
    today: store.statsToday(),
    // 关闭的渠道不出现在网关状态里（侧栏卡片 / 总览页渠道一览动态隐藏的单一数据源）
    channels: store.CHANNELS.filter((c) => channelOn(c.id)).map((c) => ({ id: c.id, display: c.display, ...pool.poolSummary(c.id), health: server.channelHealthSnapshot()[c.id] || null })),
    keyCount: store.listKeys().length,
    vaultOk: vaultOk(),
    dbDriver: store.driver(),
  };
}

function vaultOk() {
  try {
    const ss = require("electron").safeStorage;
    return !!(ss && ss.isEncryptionAvailable());
  } catch {
    return false;
  }
}

/** 网关启停只作用于本次会话：设置里已没有「记住网关开关」，
 *  下次打开应用一律重新拉起，故这里不再写回任何配置 */
// 参数可注入：只用 ipcMain.handle(channel, fn) 这一个 API，传 ipcMain（桌面）或
// { handle }（命令表收集器，见 backend/commandTable.cjs）都成立
function register(ipcMain) {
  // 请求流水保留期从设置灌入号池存储模块：gc() 只在 open()（首次摸库）时跑，register 先行不踩空。
  // 改完设置后启动 GC 要等下次开库才按新值清；想立刻按新值删一轮，用用量统计页的「清理」按钮
  // ——那条走的是实时 settings() 里的值，不依赖这里的模块变量。
  store.setUsageRetention(settings().usageRetentionDays);
  // ===== 服务启停 / 状态 =====
  ipcMain.handle(
    "proxy_status",
    handle(() => gatewayStatus())
  );
  ipcMain.handle(
    "proxy_start",
    handle(async () => {
      const r = await server.start(settings);
      oplog.log(r.ok ? "info" : "error", "网关启停", r.ok ? `网关已启动（${r.already ? "本就运行中，" : ""}端口 ${r.port}）` : r.message || "启动失败");
      events.emit({ type: "status" });
      return r.ok ? ok({ port: r.port, already: !!r.already }) : fail(r.message);
    })
  );
  ipcMain.handle(
    "proxy_stop",
    handle(() => {
      server.stop();
      oplog.log("info", "网关启停", "网关已停止");
      events.emit({ type: "status" });
      return ok({});
    })
  );
  // 改端口后调用：同进程 stop→listen，秒级完成
  ipcMain.handle(
    "proxy_restart",
    handle(async () => {
      await server.stopAsync();
      const r = await server.start(settings);
      credits.startScheduler(() => settings().creditsRefreshMin); // 刷新周期一并热生效
      oplog.log(r.ok ? "info" : "error", "网关启停", r.ok ? `网关已重启（端口 ${r.port}）` : r.message || "重启失败");
      events.emit({ type: "status" });
      return r.ok ? ok({ port: r.port }) : fail(r.message);
    })
  );
  // 只改监听端口与绑定地址（「设置 · 局域网访问」的「保存并重启」专用）：
  // 以磁盘配置为底**只覆盖这两个字段**，别的字段一律不动——避免把其他板块的中间值一起带走。
  // 浏览器形态 deny（与 proxy_restart 同口径）：改监听地址属桌面专用能力
  ipcMain.handle(
    "proxy_set_listen",
    handle(({ port, bind }) => {
      const check = config.validateProxyPort(port);
      if (!check.ok) return fail(check.message);
      // 绑定地址与反代口径一致：只有显式 "127.0.0.1" 算仅本机，其余按局域网开放
      const nextBind = bind === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0";
      const cfg = config.loadConfig();
      cfg.proxy = { ...(cfg.proxy || {}), port: Math.round(Number(port)), bind: nextBind };
      config.saveConfig(cfg);
      // 与 proxy_config_save 同口径广播：桌面渲染层的整份保存会因旧快照把这刚写下的值滚回去
      events.emit({ event: "config-changed" });
      return ok({ port: cfg.proxy.port, bind: nextBind });
    })
  );

  // ===== 反代配置段读写（浏览器设置弹窗专用）=====
  // 浏览器形态下整份配置读写被 DENY_BROWSER 禁掉（load_config / save_config 会吐 / 改整份配置），
  // 「设置 · 反代网关 / 监控与安全」板块改走这一对只操作 config.proxy 的命令。{ config } 就是**反代配置段本身**
  // （Ruling 25，与前端提交、命令名一致），不是整份配置：
  //  · 以磁盘段为底逐键覆盖：只提交部分字段时，没提交的字段保持磁盘值，不会被重置成默认值（Critical 1）；
  //  · out-of-band 字段（上游启闭 / 按渠道签到 / 协议面止血开关）以磁盘为准——页面持有的是旧快照，
  //    与设置页整份提交共用 config.mergeOutOfBandProxy（issue #90 同源风险）；
  //  · port / bind 忽略：浏览器改了也不生效（重启监听在 browser 形态被 deny），以磁盘为准；
  //  · 入参必须是普通对象：数组 / null / 原始值一律拒绝、不写盘（Ruling 27）
  ipcMain.handle(
    "proxy_config_get",
    handle(() => settings())
  );
  ipcMain.handle(
    "proxy_config_save",
    handle(({ config: incoming }) => {
      if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return fail("配置格式不正确：反代配置段必须是对象");
      try {
        const cfg = config.loadConfig();
        const diskProxy = cfg.proxy || {};
        const next = { proxy: { ...diskProxy, ...JSON.parse(JSON.stringify(incoming)) } };
        config.mergeOutOfBandProxy(cfg, next);
        for (const k of ["port", "bind"]) {
          if (Object.prototype.hasOwnProperty.call(diskProxy, k)) next.proxy[k] = diskProxy[k];
          else delete next.proxy[k];
        }
        // 写盘前校验最终端口（以磁盘为准）：非法端口（0 / 65535）会让管理端口 +1 无从计算、
        // 管理服务静默停掉，宁可明确拒绝这次保存（I2）
        const portCheck = config.validateProxyPort(next.proxy.port);
        if (!portCheck.ok) return fail(portCheck.message);
        cfg.proxy = next.proxy;
        config.saveConfig(cfg);
      } catch (e) {
        return fail(String((e && e.message) || e));
      }
      // 写盘成功才广播（Ruling 28）：桌面渲染层（App.vue 的 config-changed 分支）据此重拉
      // 内存快照，否则它随后的任何整份保存（切主题等）都会用旧快照把这里刚写下的值回滚。
      // payload.event 会盖掉 platform.electron.emit 里的 event:"proxy"，前端收到 { event: "config-changed" }
      events.emit({ event: "config-changed" });
      return ok({});
    })
  );

  // ===== API Keys =====
  ipcMain.handle(
    "proxy_keys_list",
    handle(() => store.listKeys())
  );
  ipcMain.handle(
    "proxy_key_create",
    handle(({ name, route, routeOrder, dailyQuota, rateLimit }) => {
      const r = store.createKey({ name, route, routeOrder, dailyQuota, rateLimit });
      const row = store.listKeys().find((k) => k.id === r.id);
      oplog.log("info", "API Key", `新建 Key「${row && row.name ? row.name : name || r.id}」（路由 ${route || "auto"}）`, { target: r.id });
      // 完整 Key 已以 DPAPI 信封存库，列表接口随时可取（列表行内即带 secret）
      return { ...row, secret: r.secret };
    })
  );
  ipcMain.handle(
    "proxy_key_update",
    handle(({ id, name, route, routeOrder, dailyQuota, rateLimit, enabled }) => {
      if (!store.updateKey(id, { name, route, routeOrder, dailyQuota, rateLimit, enabled })) return fail("Key 不存在");
      oplog.log("info", "API Key", `修改 Key「${name || id}」${enabled === false ? "（已停用）" : enabled === true ? "（已启用）" : ""}`, { target: id });
      return ok({});
    })
  );
  ipcMain.handle(
    "proxy_key_delete",
    handle(({ id }) => {
      if (!store.deleteKey(id)) return fail("Key 不存在");
      oplog.log("info", "API Key", `删除 Key ${id}`, { target: id });
      return ok({});
    })
  );
  // 批量删除（Key 列表多选）：逐个走与单删相同的链路，oplog 只记汇总一条
  ipcMain.handle(
    "proxy_keys_delete",
    handle(({ ids }) => {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      if (!list.length) return fail("未选择 Key");
      let removed = 0;
      let missing = 0;
      for (const id of list) {
        if (!store.deleteKey(id)) {
          missing++;
          continue;
        }
        removed++;
      }
      if (removed) oplog.log("info", "API Key", `批量删除 ${removed} 个 Key（选择 ${list.length} 个${missing ? `，${missing} 个已不存在` : ""}）`, {});
      return ok({ removed, missing });
    })
  );

  // ===== 号池 =====
  ipcMain.handle(
    "proxy_pool",
    handle(() => poolView())
  );
  // 渠道启闭（「上游启闭」弹窗）：list = 全量含已关闭渠道（弹窗数据源，带 enabled）；
  // toggle = 写整体配置 proxy.channelEnabled + 广播 status 事件，各页面事件刷新即动态显隐
  ipcMain.handle(
    "proxy_channel_list",
    handle(() => poolView({ all: true }))
  );
  ipcMain.handle(
    "proxy_channel_toggle",
    handle(({ channel, enabled }) => {
      if (!store.CHANNELS.some((c) => c.id === channel)) return fail("渠道不存在");
      try {
        const cfg = config.loadConfig();
        const map = { ...(cfg.proxy.channelEnabled || {}) };
        // 配置只落显式 false（缺省 = 启用），不写 true 冗余键，配置文件保持干净
        if (enabled === false) map[channel] = false;
        else delete map[channel];
        cfg.proxy.channelEnabled = map;
        config.saveConfig(cfg);
      } catch (e) {
        return fail(String((e && e.message) || e));
      }
      oplog.log("info", "网关配置", `${store.channelDisplay(channel)} ${enabled === false ? "已关闭" : "已启用"}（上游启闭）`, { channel });
      events.emit({ type: "status" });
      emitPool(); // 渠道显隐属号池结构变化：浏览器号池页据此重拉
      return ok({ channel, enabled: enabled !== false });
    })
  );
  ipcMain.handle(
    "proxy_pool_strategy",
    handle(({ channel, strategy }) => {
      if (!store.setPoolStrategy(channel, strategy)) return fail("不支持的调度策略");
      oplog.log("info", "网关配置", `${store.channelDisplay(channel)} 调度策略改为 ${strategy}`, { channel });
      emitPool();
      return ok({});
    })
  );
  ipcMain.handle(
    "proxy_pool_tier",
    handle(({ channel, tier }) => {
      if (!store.setAgentCostTier(channel, tier)) return fail("不支持的成本档位");
      oplog.log("info", "网关配置", `${store.channelDisplay(channel)} 成本档位改为 ${tier || "未标注"}`, { channel });
      emitPool();
      return ok({});
    })
  );
  // 手动粘贴（三途径之一）；token 仅本地加密存储
  ipcMain.handle(
    "proxy_account_add",
    handle(({ channel, name, token, refreshToken, uid }) => {
      if (!adapters.get(channel)) return fail("未知渠道");
      if (!String(token || "").trim()) return fail("请粘贴 token / JWT");
      // ModelScope（魔搭）：凭据形态与其它渠道不同（ms- 访问令牌，非 JWT），且必须先校验
      // 令牌有效性、并用真实用户名作 uid（否则号池去重失效、credit_first 排序错乱）。
      // 故走专用导入路径，不做 JWT 解码。
      if (channel === "modelscope") {
        return discovery
          .importModelScopeToken(String(token).trim())
          .then((r) => {
            if (!r.ok) return fail(r.message);
            credits.refreshAccount(r.id).catch(() => {});
            // 入池即跑一次每日任务（登录 200/绑云 50 自动 + 点赞补足）——与 OAuth 路径行为对齐
            checkinBatch({ accountId: r.id, action: "checkin" }).catch(() => {});
            emitPool(); // 新账号入池：号池结构变化
            return ok({ id: r.id, uid: r.uid, updated: r.updated, message: r.message });
          })
          .catch((e) => fail(String((e && e.message) || e)));
      }
      const clean = String(token)
        .trim()
        .replace(/^Cloud-IDE-JWT\s+/i, "")
        .replace(/^Bearer\s+/i, "");
      const dec = util.jwtDecode(clean);
      const id = store.addAccount({
        channel,
        uid: String(uid || dec.uid || ""),
        name: String(name || "").trim() || (dec.uid ? `账号 ${dec.uid.slice(-6)}` : "手动添加"),
        token: clean,
        refreshToken: String(refreshToken || "").trim(),
        source: "paste",
      });
      credits.refreshAccount(id).catch(() => {}); // 入池即查一次额度（失败不阻塞）
      oplog.log("info", "号池账号", `手动添加 ${store.channelDisplay(channel)} 账号（uid ${String(uid || dec.uid || "-")}）`, { channel });
      emitPool();
      return ok({ id });
    })
  );
  ipcMain.handle(
    "proxy_account_remove",
    handle(({ id }) => {
      const acc = store.getAccount(id);
      if (!acc) return fail("账号不存在");
      if (!store.removeAccount(id)) return fail("账号不存在");
      // CatPaw 会话注册表挂点（对齐 W5 接线要求）：账号删除后其会话记录残留
      // （2h TTL），工具续接窗口内其他账号的请求可把 tool 结果提交到已消失账号的 conversation
      try {
        require("./catpaw/registry.cjs").registry.clearAccount(id);
      } catch {
        /* 无会话不影响删除 */
      }
      oplog.log("info", "号池账号", `移除 ${store.channelDisplay(acc.channel)} 账号「${acc.name}」`, { channel: acc.channel, target: acc.name });
      // 账号删光后模型要立即自动关闭（不必等用户打开模型页）
      const auto = modelAutoDisable.sync();
      if (auto.changed) emitConfigChanged();
      emitPool();
      return ok({});
    })
  );
  // 批量删除（号池列表多选）：逐个走与单删相同的链路（CatPaw 会话清理），oplog 只记汇总一条
  ipcMain.handle(
    "proxy_account_remove_batch",
    handle(({ ids }) => {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      if (!list.length) return fail("未选择账号");
      let removed = 0;
      let missing = 0;
      for (const id of list) {
        const acc = store.getAccount(id);
        if (!acc) {
          missing++;
          continue;
        }
        if (store.removeAccount(id)) removed++;
        try {
          require("./catpaw/registry.cjs").registry.clearAccount(id);
        } catch {
          /* 无会话不影响删除 */
        }
      }
      if (removed) oplog.log("info", "号池账号", `批量删除 ${removed} 个账号（选择 ${list.length} 个${missing ? `，${missing} 个已不存在` : ""}）`, {});
      if (removed) {
        // 可能把某个渠道清空：立即固化关闭，与单删同一口径
        const auto = modelAutoDisable.sync();
        if (auto.changed) emitConfigChanged();
        emitPool();
      }
      return ok({ removed, missing });
    })
  );
  // 明文导出选中账号（号池多选 →「导出凭据」）：与元数据导出（format=agenthub-accounts，
  // 故意不含 token）语义不同——这里带**解密后的明文凭据**，供用户在其它软件里直接使用。
  // 落盘由渲染层用 Blob 触发下载（与旧导出同一条链路），主进程只做解密与组装。
  ipcMain.handle(
    "proxy_account_export_plain",
    handle(({ ids }) => {
      const list = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
      if (!list.length) return fail("未选择账号");
      const views = new Map(store.listAccounts().map((v) => [v.id, v]));
      const accounts = [];
      const missing = [];
      for (const id of list) {
        const view = views.get(id);
        const row = view ? store.getAccount(id) : null;
        if (!view || !row) {
          missing.push(id);
          continue;
        }
        const secrets = store.accountSecrets(row);
        accounts.push({
          // 字段名与「粘贴 JSON 导入」的容忍表对齐：导出的文件可以直接再灌回号池
          channel: view.channel,
          uid: view.uid || "",
          name: view.name || "",
          note: view.note || "",
          token: secrets.token || "",
          refreshToken: secrets.refreshToken || "",
          // access token 的 JWT 到期（ms，解不出为 0）：外部软件据此判断还能不能用
          tokenExp: Number(util.jwtDecode(secrets.token).exp || 0) * 1000,
          expiresAt: view.expiresAt || 0,
          credits: view.credits || 0,
          status: view.status,
          source: view.source || "",
          createdAt: view.createdAt || 0,
          updatedAt: view.updatedAt || 0,
          // 切号快照等敏感元数据在这里一并解为明文：zcode 的 sw 是 DPAPI 密文，
          // 带着密文导出到别的机器/软件等于没带
          meta: zcodeLocal.prepareMetaForExport(secrets.meta, view.channel),
        });
      }
      if (!accounts.length) return fail("选中账号都已不存在");
      // 只记条数与账号名，不记凭据本身（oplog 落库前另有一道脱敏，这里不依赖它）
      oplog.log("warn", "号池账号", `导出 ${accounts.length} 个账号的明文凭据（供外部软件使用）`, {
        channel: accounts[0].channel,
        detail: accounts
          .map((a) => a.name || a.uid)
          .join(", ")
          .slice(0, 200),
      });
      return ok({ accounts, missing, exportedAt: Date.now() });
    })
  );
  ipcMain.handle(
    "proxy_account_toggle",
    handle(({ id, enabled }) => {
      const acc = store.getAccount(id);
      if (!acc) return fail("账号不存在");
      store.updateAccount(id, enabled ? { status: "online", coolUntil: 0, coolReason: "" } : { status: "disabled" });
      // 停用同样作废该账号名下的 CatPaw 会话（不再参与调度但记录残留，同上）
      if (!enabled) {
        try {
          require("./catpaw/registry.cjs").registry.clearAccount(id);
        } catch {
          /* 无会话不影响停用 */
        }
      }
      oplog.log("info", "号池账号", `${enabled ? "启用" : "停用"} ${store.channelDisplay(acc.channel)} 账号「${acc.name}」`, { channel: acc.channel, target: acc.name });
      emitPool();
      return ok({});
    })
  );
  // 重命名账号（自定义备注）：改 name 字段
  ipcMain.handle(
    "proxy_account_rename",
    handle(({ id, name }) => {
      const acc = store.getAccount(id);
      if (!acc) return fail("账号不存在");
      store.updateAccount(id, { name: String(name || "").trim() });
      oplog.log("info", "号池账号", `重命名「${acc.name}」为「${String(name || "").trim()}」`, { channel: acc.channel, target: acc.name });
      emitPool();
      return ok({});
    })
  );
  // 手动解除冷却：cooling 账号立即回 online，同时豁免该账号的模型级负缓存
  ipcMain.handle(
    "proxy_account_cool_off",
    handle(({ id }) => {
      const r = pool.releaseCool(String(id || ""));
      if (r.ok) {
        const acc = store.getAccount(id);
        oplog.log("info", "冷却与风控", `解除冷却${acc ? `「${acc.name}」` : ""}${r.releasedModels ? `（含 ${r.releasedModels} 条模型级负缓存）` : ""}`, { target: acc && acc.name });
        emitPool();
      }
      return r.ok ? ok({ releasedModels: r.releasedModels }) : fail(r.message);
    })
  );
  ipcMain.handle(
    "proxy_account_refresh",
    handle(({ id }) => credits.refreshAccount(id))
  );
  ipcMain.handle(
    "proxy_credits_refresh",
    handle(() => credits.refreshAll())
  );
  // 号池页右上角「刷新当前渠道」：只刷一个编译器的号池额度
  ipcMain.handle(
    "proxy_credits_refresh_channel",
    handle(({ channel }) => {
      if (!channel) return fail("缺少渠道参数");
      return credits.refreshChannel(String(channel));
    })
  );

  // ===== 签到（Trae ug 签到 / WB 双区 daily-checkin / WB AI trial 加油包 / ZCode 领取奖励，实测端点） =====
  // 批量签到动作见模块级 checkinBatch（手动 IPC 与定时自动签到共用）；
  // 手动发起 interactive=true——需要人机校验时允许弹官方 SDK 验证窗；
  // 渠道级「一键签到」（不指定单账号）另加 autoFirst：先跑自动（无感/拖滑块），没过再回退弹窗人工拖
  ipcMain.handle(
    "proxy_checkin_status",
    handle(({ channel, accountId }) => checkinBatch({ channel, accountId, action: "status" }))
  );
  ipcMain.handle(
    "proxy_checkin_run",
    handle(({ channel, accountId, action }) => {
      const act = action || "checkin";
      return checkinBatch({ channel, accountId, action: act, interactive: true, autoFirst: !accountId && act === "checkin" });
    })
  );
  // 按渠道设置自动签到（号池页「自动签到」弹窗）：写整体配置的 proxy.checkinAutoRules，
  // tick 每 60s 动态读盘，保存即生效；读源在 proxy_pool 的渠道视图（checkinAuto 字段）
  ipcMain.handle(
    "proxy_checkin_auto_set",
    handle(({ channel, enabled, time, jitterMin }) => {
      if (!store.CHANNELS.some((c) => c.id === channel)) return fail("渠道不存在");
      const cfg = config.loadConfig();
      const rules = { ...(cfg.proxy.checkinAutoRules || {}) };
      rules[channel] = { enabled: !!enabled, time: config.normalizeHm(time), jitterMin: config.normalizeJitter(jitterMin) };
      cfg.proxy.checkinAutoRules = rules;
      config.saveConfig(cfg);
      // 改完时间清掉「今天已跑过」与延后记号，否则当天不会再发起：ZCode 的「活动未开启」
      // 尤其需要——用户把时间改到上游开放后，到点应能重新领取。
      // 标记现在按「渠道:账号」存，这里把该渠道下所有账号的键一并清掉
      for (const k of Object.keys(lastAutoCheckinDay)) if (k === channel || k.startsWith(channel + ":")) delete lastAutoCheckinDay[k];
      for (const k of Object.keys(autoDeferredUntil)) if (k === channel || k.startsWith(channel + ":")) delete autoDeferredUntil[k];
      oplog.log("info", "网关配置", `${store.channelDisplay(channel)} 自动签到改为${enabled ? `每天 ${config.normalizeHm(time)}${Number(jitterMin) ? `（同渠道各账号 ${Number(jitterMin)} 分钟内错峰）` : ""}` : "关闭"}`, { channel });
      return ok({ channel, ...rules[channel] });
    })
  );

  // ===== 凭据接入：本机软件导入 =====
  ipcMain.handle(
    "proxy_scan",
    handle(() => {
      const found = discovery.scanAll();
      const existing = store.listAccounts();
      return found.map((c) => ({
        ...c,
        token: "", // 凭据不出主进程：导入时按候选标识回读
        refreshToken: "",
        imported: !!(c.uid && existing.some((a) => a.channel === c.channel && a.uid === c.uid)),
      }));
    })
  );
  // 导入本机候选：index 指向 proxy_scan 返回的数组下标；
  // 同时带上 channel/file 做一次身份核对 —— 两次扫描之间文件可能增减，只认下标会导错账号
  ipcMain.handle(
    "proxy_scan_import",
    handle(({ index, channel, file, uid }) => {
      const found = discovery.scanAll();
      // 渠道闸先于候选核对：已下线本机导入的渠道（zcode）无论候选是否存在都必须给出
      // 「不支持本机导入」的诚实理由，否则会被下面的"候选已变化"掩盖（候选本就不在清单里）
      if (channel && !discovery.isScanImportAllowed(channel)) return fail(SCAN_IMPORT_DISABLED_MESSAGE(channel));
      let c = found[Number(index)];
      if (file || uid) {
        // 身份核对：以 file/uid 为准回查，防止两次扫描之间候选增减导致按下标导错账号
        const hit = found.find((x) => (file && x.file === file) || (uid && x.uid === uid && (!channel || x.channel === channel)));
        if (!hit) return fail("候选已变化（本地登录态可能刚被更新），请重新扫描后再导入");
        c = hit;
      }
      if (!c) return fail("候选不存在，请重新扫描");
      // 未传 channel 的旧调用形态：按候选自身渠道再判一次（与上面同一道闸）
      if (!discovery.isScanImportAllowed(c.channel)) return fail(SCAN_IMPORT_DISABLED_MESSAGE(c.channel));
      const r = discovery.importCandidate(c, channel || undefined);
      credits.refreshAccount(r.id).catch(() => {});
      emitPool();
      return ok({ id: r.id, updated: r.updated });
    })
  );
  ipcMain.handle(
    "proxy_oauth_begin",
    handle(async ({ channel, captchaVerifyParam, vendor, zcodeProvider }) => {
      const ch = adapters.get(channel) ? String(channel) : store.CHANNELS[0].id;
      // Qoder 双区已下线网页登录：OAuth 拿不到设备身份、登进来的账号签不了到。
      // 这是后端闸（界面同时隐藏页签），绕过界面直接调本命令也必须被拒。
      if (!discovery.isOAuthAllowed(ch)) return fail(`${store.channelDisplay(ch)} 不支持网页登录：请用 tools/qoder-export 在该账号的登录机器上导出后，经号池「从文件导入」绑定设备身份`);
      const r = await discovery.beginOAuth(
        ch,
        (result) => {
          if (result.ok) {
            credits.refreshAccount(result.id).catch(() => {});
            // 登录后自动签到一次（自动签到 + 查积分）
            checkinBatch({ accountId: result.id, action: "checkin" }).catch(() => {});
          }
          oplog.log(result.ok ? "info" : "error", "OAuth 登录", result.ok ? `${store.channelDisplay(ch)} 授权登录成功` : result.message || `${store.channelDisplay(ch)} 授权登录失败`, { channel: ch });
          if (result.ok) emitPool(); // OAuth 成功后账号已入池：号池结构变化
          events.emit({ type: "oauth-done", channel: ch, ...result });
        },
        { openAuthWindow },
        { captchaVerifyParam, vendor, zcodeProvider }
      );
      // 带授权地址的渠道在系统浏览器打开（小浣熊走内嵌授权窗，不回 url——深链回调绝不能进浏览器
      // 再被系统交给官方客户端：授权码是一次性的，官方客户端消费掉 AgentHub 就永远收不到回调）
      if (r.ok && r.url) await platform.openExternal(r.url);
      // port 一并回传：AutoClaw 国际版回环登录会占用 z.ai 登记的白名单端口，前端展示/排障需要它；
      // userCode 一并回传：Cline 设备授权要显示「用户码」供手动输码（verification_uri_complete
      // 已带码，但用户改用普通授权页时仍需要这串码）
      return r.ok ? ok({ url: r.url, mode: r.mode, port: r.port, userCode: r.userCode }) : fail(r.message);
    })
  );
  ipcMain.handle(
    "proxy_oauth_cancel",
    handle(() => ok({ cancelled: discovery.cancelOAuth() }))
  );
  // ===== AutoClaw 登录辅助：国内版手机验证码两跳 + 国际版风控配置（验证码由前端跑 SDK）=====
  ipcMain.handle(
    "proxy_autoclaw_sms_send",
    handle(async ({ channel, phone }) => {
      const ch = String(channel || "autoclaw");
      if (!adapters.get(ch)) return fail(`未知渠道 ${ch}`);
      const login = require("./autoclaw/login.cjs");
      const r = await login.sendSmsCode({ cfg: (rules.get("headers.json") || {})[ch] || {}, httpJson: adapters.httpJson, phone });
      if (r.ok) oplog.log("info", "AutoClaw 发码", `${store.channelDisplay(ch)} 验证码已发送（${r.phoneTail || r.phone}）`, { channel: ch });
      return r.ok ? ok(r) : fail(r.message);
    })
  );
  ipcMain.handle(
    "proxy_autoclaw_sms_login",
    handle(async ({ channel, phone, code, deviceId }) => {
      const ch = String(channel || "autoclaw");
      if (!adapters.get(ch)) return fail(`未知渠道 ${ch}`);
      const login = require("./autoclaw/login.cjs");
      const r = await login.smsLogin({ cfg: (rules.get("headers.json") || {})[ch] || {}, httpJson: adapters.httpJson, phone, code, deviceId });
      if (!r.ok) return fail(r.message);
      try {
        const saved = await discovery.saveAutoclawAccount(ch, r, r.deviceId);
        credits.refreshAccount(saved.id).catch(() => {});
        checkinBatch({ accountId: saved.id, action: "checkin" }).catch(() => {});
        oplog.log("info", "AutoClaw 登录", `${store.channelDisplay(ch)} 短信登录成功`, { channel: ch });
        emitPool();
        events.emit({ type: "oauth-done", channel: ch, ok: true, id: saved.id, uid: saved.uid });
        return ok({ id: saved.id, uid: saved.uid, updated: saved.updated });
      } catch (e) {
        return fail(String((e && e.message) || e));
      }
    })
  );
  ipcMain.handle(
    "proxy_autoclaw_captcha_config",
    handle(async ({ channel }) => {
      const ch = String(channel || "autoclaw_intl");
      if (!adapters.get(ch)) return fail(`未知渠道 ${ch}`);
      const login = require("./autoclaw/login.cjs");
      const r = await login.oauthCaptchaConfig({ cfg: (rules.get("headers.json") || {})[ch] || {}, httpJson: adapters.httpJson });
      return r.ok ? ok(r) : fail(r.message);
    })
  );
  // ===== Loomy（讯飞）登录辅助：手机验证码两跳（账号域 HMAC-SHA1 签名，见 loomy/login.cjs）=====
  ipcMain.handle(
    "proxy_loomy_sms_send",
    handle(async ({ phone }) => {
      if (!adapters.get("loomy")) return fail("未知渠道 loomy");
      try {
        const r = await discovery.loomySendCode(phone);
        oplog.log("info", "Loomy 发码", `验证码已发送（${r.phoneTail || ""}）`, { channel: "loomy" });
        return ok(r);
      } catch (e) {
        return fail(String((e && e.message) || e));
      }
    })
  );
  ipcMain.handle(
    "proxy_loomy_sms_login",
    handle(async ({ phone, code, msgid }) => {
      if (!adapters.get("loomy")) return fail("未知渠道 loomy");
      try {
        const saved = await discovery.loomyLoginWithCode(phone, code, msgid);
        credits.refreshAccount(saved.id).catch(() => {});
        checkinBatch({ accountId: saved.id, action: "checkin" }).catch(() => {});
        oplog.log("info", "Loomy 登录", "短信登录成功", { channel: "loomy" });
        emitPool();
        events.emit({ type: "oauth-done", channel: "loomy", ok: true, id: saved.id, uid: saved.uid });
        return ok({ id: saved.id, uid: saved.uid });
      } catch (e) {
        return fail(String((e && e.message) || e));
      }
    })
  );
  // ===== CodeArts 福利：领取前先只读探测可领项（写请求仍然只有「一键领福利」那条路）=====
  ipcMain.handle(
    "proxy_codearts_welfare_preview",
    handle(async ({ accountId }) => {
      const ad = adapters.get("codearts");
      if (!ad || typeof ad.previewWelfare !== "function") return fail("CodeArts 适配器未就绪");
      const accounts = (accountId ? [store.getAccount(accountId)] : store.listAccounts("codearts")).filter((a) => a && a.hasToken);
      if (!accounts.length) return fail("该渠道还没有可用账号");
      const rows = [];
      for (const acc of accounts) {
        const r = await ad.previewWelfare(acc, store.accountSecrets(acc)).catch((e) => ({ ok: false, message: String((e && e.message) || e) }));
        rows.push({ name: acc.name, ok: r.ok !== false, message: r.message || "" });
      }
      return ok({ rows, message: rows.map((r) => `${r.name}：${r.message}`).join("；") });
    })
  );
  // 浏览器没跳回回环地址时的兜底：把地址栏内容整段粘回来完成登录
  ipcMain.handle(
    "proxy_oauth_submit_callback",
    handle(async ({ channel, url, zcodeProvider }) => {
      const r = await discovery.submitCallbackUrl(url, channel, zcodeProvider);
      // LobsterAI 的「晚到回调」补交路径不经过 beginOAuth 的 onDone（会话可能已超时关闭），
      // 故这里自行补跑「刷新余额 + 自动签到」——否则新入池账号停在 credits=0 / creditsAt=0，
      // 会被 credit_first 策略误判为最末位（与 onDone 路径行为对齐）。
      // 必须限定 channel：其它渠道的 submit（raccoon / zcode）内部已调 finishOAuth→onDone，
      // 同一套副作用会被执行第二遍（重复余额请求 / 重复签到 / 重复 oauth-done 事件）。
      if (r && r.ok && r.id && String(channel || "") === "lobster") {
        credits.refreshAccount(r.id).catch(() => {});
        checkinBatch({ accountId: r.id, action: "checkin" }).catch(() => {});
        emitPool();
        events.emit({ type: "oauth-done", channel: String(channel || ""), ok: true, id: r.id, uid: r.uid });
      }
      return r;
    })
  );

  // ===== 凭据接入：粘贴 JSON / 从 JSON/ZIP 文件添加（批量，字段容忍别名） =====
  ipcMain.handle(
    "proxy_account_import_json",
    handle(({ channel, json }) => {
      const fallback = adapters.get(channel) ? String(channel) : store.CHANNELS[0].id;
      const { list, invalid, reason, unknownChannels } = parseAccountsJson(json, fallback);
      if (reason === "metadata-only") return fail(METADATA_ONLY_MESSAGE);
      if (unknownChannels && unknownChannels.length) return fail(unknownChannelMessage(unknownChannels));
      if (!list.length) return fail(invalid ? `没有可导入的账号（${invalid} 条记录缺 token）` : "没有可导入的账号");
      const r = importAccounts(list);
      const parts = [`成功导入 ${r.added} 个账号`];
      if (r.updated) parts.push(`${r.updated} 个已存在账号更新了设备身份/凭据`);
      if (r.dup) parts.push(`${r.dup} 个同 UID 已存在跳过`);
      if (invalid) parts.push(`${invalid} 条记录缺 token 忽略`);
      const message = parts.join("，");
      oplog.log("info", "号池账号", `粘贴 JSON 导入：${message}`, { channel });
      return ok({ ...r, invalid, message });
    })
  );
  // 从 JSON/ZIP 文件添加：主进程弹文件选择框；zip 读取包内全部 .json 条目合并导入
  ipcMain.handle(
    "proxy_account_import_file",
    handle(async ({ channel }) => {
      const fallback = adapters.get(channel) ? String(channel) : store.CHANNELS[0].id;
      const { dialog, BrowserWindow } = require("electron");
      const r = await dialog.showOpenDialog(BrowserWindow.getAllWindows()[0], {
        title: "选择账号 JSON / ZIP 文件",
        properties: ["openFile"],
        filters: [
          { name: "账号文件（JSON / ZIP）", extensions: ["json", "zip"] },
          { name: "所有文件", extensions: ["*"] },
        ],
      });
      if (r.canceled || !r.filePaths.length) return ok({ canceled: true });
      const file = r.filePaths[0];
      const buf = fs.readFileSync(file);
      let texts = [];
      if (/\.zip$/i.test(file)) {
        const entries = zip.readZip(buf).filter((e) => /\.json$/i.test(e.name));
        if (!entries.length) return fail("压缩包里没有 .json 文件");
        texts = entries.map((e) => e.data.toString("utf8"));
      } else {
        texts = [buf.toString("utf8")];
      }
      let added = 0,
        dup = 0,
        updated = 0,
        invalid = 0,
        metaOnly = 0;
      const unknown = new Set();
      const parsedList = [];
      // 两阶段：先把整包解析完（任一文件含认不出的渠道名 → 整批拒绝），确认无误再入库。
      // 否则压缩包里前几个文件已经落库、后面才报错，「一条都不导入」就不成立了。
      for (const text of texts) {
        let parsed;
        try {
          parsed = parseAccountsJson(text, fallback);
        } catch {
          invalid++; // 单个 JSON 坏了不拖垮整包
          continue;
        }
        if (parsed.reason === "metadata-only") {
          metaOnly += parsed.invalid;
          continue;
        }
        if (parsed.unknownChannels) parsed.unknownChannels.forEach((c) => unknown.add(c));
        parsedList.push(parsed);
      }
      if (unknown.size) return fail(unknownChannelMessage([...unknown]));
      for (const parsed of parsedList) {
        invalid += parsed.invalid;
        const r2 = importAccounts(parsed.list);
        added += r2.added;
        dup += r2.dup;
        updated += r2.updated;
      }
      if (!added && !dup && !updated && metaOnly) return fail(METADATA_ONLY_MESSAGE);
      if (!added && !dup && !updated) return fail(`没有可导入的账号（${invalid ? `${invalid} 条记录无效` : "文件为空"}）`);
      const parts = [`成功导入 ${added} 个账号`];
      if (updated) parts.push(`${updated} 个已存在账号更新了设备身份/凭据`);
      if (dup) parts.push(`${dup} 个同 UID 已存在跳过`);
      if (invalid) parts.push(`${invalid} 条记录无效忽略`);
      if (metaOnly) parts.push(`${metaOnly} 条元数据（无凭据）已跳过`);
      const message = parts.join("，");
      oplog.log("info", "号池账号", `文件导入（${path.basename(file)}）：${message}`);
      return ok({ added, dup, updated, invalid, metaOnly, file: path.basename(file), message });
    })
  );
  // 浏览器端「选择 JSON 文件」上传：文件框由渲染层 <input type="file"> 弹（浏览器到不了主进程弹框，
  // 也不新增文件上传接口），读成文本走本命令——解析入库复用粘贴 JSON 同一份 parseAccountsJson +
  // importAccounts（去重、只新增不更新、入池即刷额度的语义逐字一致）。只支持单个 JSON，ZIP 不做
  ipcMain.handle(
    "proxy_account_import_text",
    handle(({ channel, text }) => {
      if (!String(text ?? "").trim()) return fail("导入内容为空：请选择包含账号凭据的 .json 文件");
      const fallback = adapters.get(channel) ? String(channel) : store.CHANNELS[0].id;
      const { list, invalid, reason, unknownChannels } = parseAccountsJson(text, fallback);
      if (reason === "metadata-only") return fail(METADATA_ONLY_MESSAGE);
      if (unknownChannels && unknownChannels.length) return fail(unknownChannelMessage(unknownChannels));
      if (!list.length) return fail(invalid ? `没有可导入的账号（${invalid} 条记录缺 token）` : "没有可导入的账号");
      const r = importAccounts(list);
      const parts = [`成功导入 ${r.added} 个账号`];
      if (r.updated) parts.push(`${r.updated} 个已存在账号更新了设备身份/凭据`);
      if (r.dup) parts.push(`${r.dup} 个同 UID 已存在跳过`);
      if (invalid) parts.push(`${invalid} 条记录缺 token 忽略`);
      const message = parts.join("，");
      oplog.log("info", "号池账号", `文本导入：${message}`, { channel });
      return ok({ ...r, invalid, message });
    })
  );
  // 导出工具 qoder-export.exe：桌面弹「另存为」把随包的那份拷出来；
  // 浏览器没有本机对话框，走 *_data 回传 base64、由前端 Blob 下载（与导出崩溃日志同一套分工）
  ipcMain.handle(
    "proxy_qoder_export_tool",
    handle(async () => {
      const src = qoderExportToolPath();
      if (!src) return fail("安装包里没有 qoder-export.exe（该工具在仓库 tools/qoder-export/，打包时随包带上）");
      const electron = require("electron");
      const r = await electron.dialog.showSaveDialog(electron.BrowserWindow.getAllWindows()[0], {
        title: "保存 qoder-export.exe",
        defaultPath: path.join(electron.app.getPath("downloads"), "qoder-export.exe"),
        filters: [{ name: "可执行文件", extensions: ["exe"] }],
      });
      if (!r || r.canceled || !r.filePath) return ok({ canceled: true });
      fs.writeFileSync(r.filePath, fs.readFileSync(src));
      oplog.log("info", "Qoder 导出工具", `已保存到 ${r.filePath}`);
      return ok({ path: r.filePath, bytes: fs.statSync(src).size });
    })
  );
  ipcMain.handle(
    "proxy_qoder_export_tool_data",
    handle(() => {
      const src = qoderExportToolPath();
      if (!src) return fail("安装包里没有 qoder-export.exe（该工具在仓库 tools/qoder-export/，打包时随包带上）");
      const buf = fs.readFileSync(src);
      if (buf.length > QODER_EXPORT_TOOL_MAX) {
        return fail(`导出工具约 ${Math.round(buf.length / 1048576)}MB，超过网页端上限（${QODER_EXPORT_TOOL_MAX / 1048576}MB），请在桌面窗口用「保存到本机」`);
      }
      return ok({ name: "qoder-export.exe", base64: buf.toString("base64"), bytes: buf.length });
    })
  );

  // 导出工具 dumate-export.exe：与 qoder-export 同一套「桌面另存为 / 浏览器 base64 回传」分工。
  // 它在登录过 DuMate 客户端的机器上跑，导出的 JSON 里是解密后的登录 cookies + 设备 ID
  // （凭据不绑 DPAPI，目标机免装客户端即可调用，见 dumate/credentials.cjs 注释块）
  ipcMain.handle(
    "proxy_dumate_export_tool",
    handle(async () => {
      const src = dumateExportToolPath();
      if (!src) return fail("安装包里没有 dumate-export.exe（该工具在仓库 tools/dumate-export/，打包时随包带上）");
      const electron = require("electron");
      const r = await electron.dialog.showSaveDialog(electron.BrowserWindow.getAllWindows()[0], {
        title: "保存 dumate-export.exe",
        defaultPath: path.join(electron.app.getPath("downloads"), "dumate-export.exe"),
        filters: [{ name: "可执行文件", extensions: ["exe"] }],
      });
      if (!r || r.canceled || !r.filePath) return ok({ canceled: true });
      fs.writeFileSync(r.filePath, fs.readFileSync(src));
      oplog.log("info", "DuMate 导出工具", `已保存到 ${r.filePath}`);
      return ok({ path: r.filePath, bytes: fs.statSync(src).size });
    })
  );
  ipcMain.handle(
    "proxy_dumate_export_tool_data",
    handle(() => {
      const src = dumateExportToolPath();
      if (!src) return fail("安装包里没有 dumate-export.exe（该工具在仓库 tools/dumate-export/，打包时随包带上）");
      const buf = fs.readFileSync(src);
      if (buf.length > QODER_EXPORT_TOOL_MAX) {
        return fail(`导出工具约 ${Math.round(buf.length / 1048576)}MB，超过网页端上限（${QODER_EXPORT_TOOL_MAX / 1048576}MB），请在桌面窗口用「保存到本机」`);
      }
      return ok({ name: "dumate-export.exe", base64: buf.toString("base64"), bytes: buf.length });
    })
  );

  // ===== 模型目录 =====
  // 合并视图 + 管理态（启停/渠道覆盖/回退模型/自定义参数）；管理态由渲染层写回整体配置（app.save），服务端每请求读盘热生效
  ipcMain.handle(
    "proxy_models",
    handle(() => {
      // 单来源且渠道无账号的模型先固化关闭：sync 写盘后 settings() 才能读到新的 disabledModels
      const auto = modelAutoDisable.sync();
      if (auto.changed) emitConfigChanged();
      const cfg = settings();
      const channelModelIds = Object.fromEntries(
        Object.keys(adapters.ADAPTERS)
          .filter((channel) => adapters.channelOn(channel, cfg))
          .map((channel) => [channel, adapters.channelModelIds(channel)])
      );
      const channelRateFlags = Object.fromEntries(Object.entries(adapters.channelRateFlags()).filter(([channel]) => adapters.channelOn(channel, cfg)));
      return auto.models.map((m, index) => {
        const item = {
          ...m,
          enabled: !(cfg.disabledModels || []).includes(m.id),
          // 该行所有来源都被反向映射吸收（纯内部真名）：供"全部渠道"视图隐藏，渠道页不受影响
          aliasAbsorbed: adapters.aliasRowAbsorbed(m.id, m.sources, cfg),
          // 无账号来源的开关在前端置灰：导入账号后仍需用户手动开启一次
          accountless: auto.accountless.has(m.id),
          // 模型级渠道排除的原始配置（经归一化：非法形状 → []，供界面渲染开关状态与恢复）
          excludedChannels: adapters.modelExcludedChannelsOf(m.id, cfg),
          // 渠道顺序：与 resolveChannel 同一口径过滤掉「不属于本模型」的渠道。
          // 不过滤的话，模型下架 / 渠道被上游启闭 / 手写配置写错渠道名时，
          // 界面仍把它显示成 1 号位，实际路由早已跳过它——用户会以为功能没生效。
          // 三类不合法的项分开下发，前端用不同颜色区分：
          //   overrideStale  = 渠道仍启用，但确实没有这个模型（真下架 / 配置写错）→ 红色「已失效」
          //   overrideMuted  = 渠道被「上游启闭」关闭（配置保留，重开自动恢复）→ 灰色「已关闭」
          //   overrideExcluded = 渠道被「模型级渠道排除」（配置保留，点来源行开关即恢复）→ 「已排除」
          // 不区分的后果：关闭渠道的项若静默消失，用户会以为排序被删了，很可能手工再排一次，
          // 重开渠道后出现重复项。
          ...(() => {
            const raw = server.normalizeModelOrder((cfg.modelOverrides || {})[m.id]);
            // 归类逻辑收敛到 adapters.classifyOverride，与自测共用同一实现，避免口径漂移
            const cls = adapters.classifyOverride(m.id, raw, cfg);
            return {
              override: cls.override,
              overrideStale: cls.stale,
              overrideMuted: cls.muted,
              overrideExcluded: cls.excluded,
            };
          })(),
          fallback: (cfg.modelFallback || {})[m.id] || "",
          custom: (cfg.modelCustom || {})[m.id] || undefined,
        };
        // 原始渠道目录只需随响应返回一次：渲染层从首条读取（ProxyModelsView 的
        // `models[0]?.channelModelIds || {}`），避免新增 IPC 与重复传输。
        // 该隐式契约是安全的——空列表时不挂载也不会丢有效数据：mergedModels 为空 ⟺ 所有渠道
        // ad.models() 均为空（见 adapters.mergedModels：逐渠道并集、无过滤），此时
        // channelModelIds 各值本就为空数组。切勿把本字段挪到别处或改成逐条挂载（会重复传输）。
        if (index === 0) item.channelModelIds = channelModelIds;
        // 各渠道是否提供倍率（同上只挂首条）：前端用它决定「无倍率模型」隐藏与否
        if (index === 0) item.channelRateFlags = channelRateFlags;
        return item;
      });
    })
  );
  // 官方模型目录拉取（各渠道通用）：用户主动点击，强制刷新（绕过适配器自己的 TTL 缓存）；
  // 取号池里第一个 online 有 token 的账号，adapter.fetchModels 走云端接口，结果写回
  // rules/catalog.json 热生效。拉取失败不写空，保留旧目录。
  ipcMain.handle(
    "proxy_models_sync",
    handle(async ({ channel }) => {
      const ch = String(channel || "");
      const adapter = adapters.get(ch);
      if (!adapter || typeof adapter.fetchModels !== "function") return fail(`未知渠道 "${ch}"`);
      // 目录接口是否需要登录态：未显式声明 modelsNeedAuth 的渠道一律按「需要」处理（行为与既有一致）；
      // Cline 的 recommended-models 实测无需鉴权（modelsNeedAuth:false），可在无账号时先同步目录
      const needAuth = adapter.modelsNeedAuth !== false;
      // 目录**跟着账号走**的渠道（Qoder：目录来自各账号自己的客户端缓存/导出块，套餐不同就可能不同）：
      // 聚合所有可用账号，最后取**交集**——避免「列表里有、某个账号其实没有」的幽灵模型（路由过去会 400）。
      // 其余渠道仍只取第一个账号（不改变既有行为）。
      let accounts;
      if (!needAuth) accounts = [null];
      else if (adapter.modelsPerAccount) accounts = pool.poolAccounts(ch).filter((a) => a.status === "online" && a.hasToken);
      else {
        const first = pool.poolAccounts(ch).find((a) => a.status === "online" && a.hasToken);
        accounts = first ? [first] : [];
      }
      if (needAuth && !accounts.length) return fail(`${store.channelDisplay(ch)}号池无可用账号，无法拉取模型目录`);

      const lists = [];
      const skipped = [];
      for (const acc of accounts) {
        let secrets = acc ? store.accountSecrets(store.getAccount(acc.id)) : null;
        // 凭证保鲜：手上 token 已过期/临期时先刷一次（与余额 / 签到 / 对话链路同一口径）
        if (acc && secrets) secrets = await credits.ensureFreshSecrets(acc, secrets);
        const r = await adapter.fetchModels(acc, secrets, { force: true }).catch(() => null);
        if (r && r.ok && Array.isArray(r.models) && r.models.length) lists.push(r.models);
        else if (acc) skipped.push(`${acc.name || acc.uid || acc.id}：${(r && r.message) || "拉取失败"}`);
      }
      if (!lists.length) {
        const why = skipped[0] || "返回为空";
        oplog.log("error", "模型目录", `${store.channelDisplay(ch)} 模型目录拉取失败：${why}`, { channel: ch });
        return fail(why);
      }
      // 交集：按模型 id 逐字比较（与本文件其它模型合并口径一致），保留首份的完整元数据（倍率/上下文/能力）
      let models = lists[0];
      for (let i = 1; i < lists.length; i++) {
        const set = new Set(lists[i].map((m) => String((m && m.id) || "")));
        models = models.filter((m) => set.has(String((m && m.id) || "")));
      }
      if (!models.length) return fail(`${store.channelDisplay(ch)} 各账号的模型目录没有交集（套餐/客户端版本差异可能过大）`);

      const file = path.join(rules.rulesDir(), "catalog.json");
      const cur = JSON.parse(JSON.stringify(rules.get("catalog.json") || {}));
      cur[ch] = { syncedAt: Date.now(), models };
      fs.writeFileSync(file, JSON.stringify(cur, null, 2), "utf8");
      rules.reload("catalog.json");
      // 目录已刷新为上游真实状态：顺手清掉「本渠道」在其它模型排序里的失效项。
      // 时机是安全的——只有拉取成功才走到这里，说明该渠道此刻确实没有那些模型（真下架）。
      // 只清刚拉取的渠道：其它渠道可能是用户临时关闭的，清理会丢掉重开后就找不回的排序。
      const orderPruned = pruneOrderOfChannel(ch);
      const withRate = models.filter((m) => m && m.rate != null).length;
      const agg = accounts.length > 1 ? `，聚合 ${lists.length}/${accounts.length} 个账号取交集` : "";
      const skipNote = skipped.length ? `；跳过 ${skipped.length} 个账号` : "";
      oplog.log("info", "模型目录", `${store.channelDisplay(ch)} 模型目录已同步（${models.length} 个模型${agg}${skipNote}）`, { channel: ch });
      return ok({ channel: ch, count: models.length, withRate, accounts: accounts.length, used: lists.length, orderPruned });
    })
  );

  // ===== 自定义提供商（中转站 / 自建 OpenAI 兼容端点） =====
  // 校验与规矩都在 provider.cjs；这里只做参数搬运与 ok/fail 形状包装，出错一律 {ok:false,message}
  // 由前端直接展示（validate 的 message 已带用户可行动的说明，不再另造错误码）。
  ipcMain.handle(
    "proxy_provider_list",
    handle(() => ok({ providers: provider.list() }))
  );
  ipcMain.handle(
    "proxy_provider_create",
    handle(({ keys, ...input }) => {
      const r = provider.create(input);
      if (!r.ok) return r;
      // 建提供商时顺带把手里几把 Key 一起存：表单一次填完比"先建再逐个加"少三 step。
      // 逐个走 addKey 是为了让去重与校验规则只有一份。
      const added = [];
      for (const k of Array.isArray(keys) ? keys : []) {
        const a = provider.addKey(r.provider.id, typeof k === "string" ? { key: k } : k);
        if (a.ok) added.push(a.id);
      }
      return ok({ provider: r.provider, keyIds: added });
    })
  );
  ipcMain.handle(
    "proxy_provider_update",
    handle((input) => provider.update(input.id, input))
  );
  ipcMain.handle(
    "proxy_provider_delete",
    handle(({ id }) => provider.remove(id))
  );
  ipcMain.handle(
    "proxy_provider_add_key",
    handle(({ id, name, key }) => provider.addKey(id, { name, key }))
  );
  ipcMain.handle(
    "proxy_provider_remove_key",
    handle(({ accountId }) => {
      const r = provider.removeKey(accountId);
      if (r && r.ok) {
        // 提供商 Key 删光后其模型同样要自动关闭
        const auto = modelAutoDisable.sync();
        if (auto.changed) emitConfigChanged();
      }
      return r;
    })
  );
  // 探测用「表单里当场填的 Key + 地址」，未保存的配置也能试；编辑态不重填时改传 accountId，
  // 由主进程解密——两条都不动号池（不 pickAccount、不写流水、不进冷却），探完好 Key 还是好的
  ipcMain.handle(
    "proxy_provider_test",
    handle((input) => provider.probe(input))
  );
  ipcMain.handle(
    "proxy_provider_fetch_models",
    handle(({ id }) => provider.fetchModels(id))
  );

  // ===== 本地 IDE 快捷切换账号 =====
  // zcode 渠道：客户端在跑时首调返回 needConfirm（前端弹确认），用户确认后带 confirmAck 重调
  ipcMain.handle(
    "proxy_ide_switch",
    handle(async ({ accountId, confirmAck }) => {
      const r = await ideswitch.switchIdeAccount(accountId, { confirmAck: !!confirmAck });
      // 首调只回预检（needConfirm），不记日志；确认执行后才记（成败都记）
      if (r && r.ok && r.needConfirm) return r;
      const acc = store.getAccount(accountId);
      oplog.log(r && r.ok === false ? "error" : "info", "切换账号", r && r.ok ? `IDE 切号${acc ? `至「${acc.name}」` : ""}${r.relaunched ? "，客户端已重启" : ""}` : (r && r.message) || "IDE 切号失败", { target: acc && acc.name });
      return r;
    })
  );
  ipcMain.handle(
    "proxy_ide_status",
    handle(() => ideswitch.ideSwitchStatus())
  );
  // zcode 切号回滚（逃生通道：切出问题 / 远程连接异常时一键还原最近一次切前状态）
  ipcMain.handle(
    "proxy_zcode_switch_rollback",
    handle(() => require("./zcodeSwitch.cjs").rollbackLatest())
  );
  // zcode 设备指纹诊断（只读）：多号共用一枚指纹 = 一号领取全组 1004 的病灶定位
  ipcMain.handle(
    "proxy_zcode_device_status",
    handle(() => require("./zcodeSwitch.cjs").deviceStatus())
  );
  // zcode 设备指纹修复（幂等）：撞车/疑似被烧的账号重派全新随机指纹，claim 1004 的唯一出路
  ipcMain.handle(
    "proxy_zcode_device_repair",
    handle(({ all } = {}) => require("./zcodeSwitch.cjs").repairDeviceMid({ all: !!all }))
  );
  // zcode 领取模式（人工链路）：live 指纹临时借出为目标账号专属指纹，官方客户端里人工领周末
  // 套餐用；客户端在跑时首调返回 needConfirm（前端弹确认），确认后带 confirmAck 重调
  ipcMain.handle(
    "proxy_zcode_claim_mode",
    handle(({ accountId, confirmAck } = {}) => require("./zcodeSwitch.cjs").enterClaimMode(String(accountId || ""), { confirmAck: !!confirmAck }))
  );
  // zcode 恢复本机锚定指纹（领取模式收尾）：anchor.remoteMid 写回 live，手机远程随之恢复
  ipcMain.handle(
    "proxy_zcode_restore_mid",
    handle(({ confirmAck } = {}) => require("./zcodeSwitch.cjs").restoreRemoteMid({ confirmAck: !!confirmAck }))
  );
  // zcode 独立人机校验（过码）：弹独立沙箱窗过码，拿 verifyParam 核销并解除风控限制
  ipcMain.handle(
    "proxy_zcode_solve_captcha",
    handle(async ({ accountId }) => {
      if (!accountId) return fail("缺少账号 ID");
      const acc = store.getAccount(accountId);
      if (!acc) return fail("未找到指定账号");
      if (acc.channel !== "zcode") return fail("该渠道不支持此人机校验");
      const secrets = store.accountSecrets(acc);
      const ad = adapters.get("zcode");
      if (!ad || typeof ad.solveCaptcha !== "function") return fail("适配器不支持人机校验");
      const r = await ad.solveCaptcha(acc, secrets);
      if (r.ok) {
        pool.releaseCool(acc.id);
        store.clearError(acc.id);
        store.updateAccount(acc.id, { status: "online", coolUntil: 0, coolReason: "" });
        events.emit({ type: "credits" });
        credits.refreshAccount(acc.id).catch(() => {});
      }
      return r;
    })
  );

  // ===== 操作日志（反代网关「日志」页签）：分页查询 / 类型下拉 / 导出 Excel =====
  ipcMain.handle(
    "proxy_oplog_list",
    handle(({ from, to, level, op, channel, limit, offset, sinceId }) => oplog.list({ from, to, level, op, channel, limit, offset, sinceId }))
  );
  ipcMain.handle(
    "proxy_oplog_ops",
    handle(() => oplog.listOps())
  );
  ipcMain.handle(
    "proxy_oplog_export",
    handle(({ from, to, level, op, channel }) => {
      const rows = oplog.exportRows({ from, to, level, op, channel });
      const { app } = require("electron");
      const dir = app.getPath("downloads");
      // 文件名精确到毫秒，同一秒多次导出不互相覆盖
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
      const file = path.join(dir, `proxy-oplog-${stamp}.xlsx`);
      const p2 = (n) => String(n).padStart(2, "0");
      const fmtTs = (ts) => {
        const d = new Date(ts);
        return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
      };
      const buf = xlsx.buildXlsx({
        sheetName: "操作日志",
        headers: ["时间", "等级", "操作", "渠道", "对象", "内容", "详情"],
        rows: rows.map((r) => [fmtTs(r.ts), r.level, r.op, r.channel, r.target, r.message, r.detail]),
        widths: [20, 8, 12, 16, 22, 60, 40],
      });
      fs.writeFileSync(file, buf);
      return ok({ path: file, count: rows.length, message: rows.length ? `导出成功（${rows.length} 条记录）：${file}` : "导出成功，但当前筛选条件下没有任何记录" });
    })
  );

  // ===== 统计 =====
  // 区间化总览：一次回 KPI / 序列 / 四维排行 / 各 Key / 状态分布 / Token 构成
  ipcMain.handle(
    "proxy_stats_overview",
    handle(({ from, to, granularity }) => store.statsOverview({ from, to, granularity }))
  );
  ipcMain.handle(
    "proxy_stats_top",
    handle(({ dim, days }) => store.statsTop(dim, days))
  );
  // 时间序列（折线图专用）：传 dim 时按维度分组（Key / 渠道 / 模型各一条线，只吃时间区间）；
  // 不传 dim 时保持旧行为——按明细筛选条件统计（口径与明细完全一致）。
  ipcMain.handle(
    "proxy_stats_series",
    handle(({ from, to, granularity, dim, channel, keyId, model, status }) => (dim ? store.statsSeriesByDim({ from, to, granularity, dim }) : store.statsFilteredSeries({ from, to, granularity, channel, keyId, model, status })))
  );
  ipcMain.handle(
    "proxy_stats_detail",
    handle(({ from, to, page, pageSize, channel, keyId, model, status }) => store.statsDetail({ from, to, page, pageSize, channel, keyId, model, status }))
  );
  // 手动清理流水：days 缺省取设置里的保留期（实时读，改完设置不必重启），all=true 清空整表。
  // 删的是不可恢复的用户数据，所以落一条操作日志——统计页的提示只活几秒，日志才是事后能查的凭据。
  ipcMain.handle(
    "proxy_stats_cleanup",
    handle(({ days, all }) => {
      const r = store.cleanupUsage(Math.round(Number(days)) || Number(settings().usageRetentionDays) || 90, !!all);
      oplog.log("info", "用量统计", all ? `手动清空全部请求流水（${r.deleted} 条）` : `按保留期手动清理请求流水（${r.deleted} 条）`, { target: "usage_requests" });
      return r;
    })
  );
  // 手动清理操作日志：days 缺省取设置里的保留期（与流水同口径，实时读、改完设置不必重启），all 清空整表。
  // 刻意不落 oplog——清空后立刻又写一条「已清空」会让用户以为没清干净；这条操作本身在日志页是可见动作，无需再留痕。
  ipcMain.handle(
    "proxy_oplog_cleanup",
    handle(({ days, all }) => store.cleanupOpLogs(Math.round(Number(days)) || Number(settings().usageRetentionDays) || 90, !!all))
  );
  ipcMain.handle(
    "proxy_recent",
    handle(({ limit }) => store.recentRequests(limit))
  );

  // ===== 保险库状态 =====
  ipcMain.handle(
    "proxy_vault_status",
    handle(() => ({
      encrypted: vaultOk(),
      driver: store.driver(),
      dataDir: store.proxyDir(),
    }))
  );
}

// 计划判定与抖动的纯函数一并导出：供自测直接验证跨午夜 / 不补欠账 / 已完成等分支
module.exports = {
  boot,
  shutdown,
  stopTimers,
  setRuntime,
  register,
  settings,
  checkinJitterOffset,
  checkinPlannedAt,
  checkinDueKey,
  completeCheckinCaptcha,
  solveCheckinCaptcha,
  parseAccountsJson,
  normalizeAccountJson,
  METADATA_ONLY_MESSAGE,
  // 拉取目录后清理渠道排序失效项（tools/proxy-order-prune-selftest.cjs 断言真实实现用）
  pruneOrderOfChannel,
};
