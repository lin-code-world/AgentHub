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
// 全局类型与常量：四大模块 / 子页面 / 应用配置 / 反代网关数据结构
// MODULES 是左栏导航的唯一事实源，App.vue 据此装配各模块视图组件
export type ModuleKey = "proxy";
export type Theme = "dark" | "light";

export interface PageDef {
  id: string;
  name: string;
  /** 右侧计数徽标：静态兜底值 */
  badge?: string;
}

export interface ModuleDef {
  key: ModuleKey;
  name: string;
  pages: PageDef[];
}

// ===== 全局设置弹窗：右上角设置按钮打开的四个板块（弹窗左列按钮切换） =====
// 反代网关板块承接原右上「配置」页：只剩服务与路由（监控与安全内容已并入「监控与安全」板块）

export type SettingsTab = "general" | "timing" | "lan" | "proxy";

export const SETTINGS_TABS: { key: SettingsTab; name: string; icon: string; desc: string }[] = [
  { key: "general", name: "通用", icon: "ph-sliders-horizontal", desc: "外观 · 应用行为" },
  { key: "timing", name: "监控与安全", icon: "ph-chart-bar", desc: "额度刷新 · 预警阈值 · 保留期" },
  { key: "lan", name: "局域网访问", icon: "ph-plugs-connected", desc: "管理地址 · 访问令牌" },
  { key: "proxy", name: "反代网关", icon: "ph-gear-six", desc: "服务 · 路由" },
];

// ===== 应用配置：框架（主题 / 行为）=====

export interface AppConfig {
  theme: Theme;
  /** 局域网管理访问令牌（落盘密文）：明文只经桌面 IPC 下发给设置页，只经 admin_reset_token 重置（每次换新令牌） */
  admin: { token: string };
  schedule: {
    /** 关窗行为：开=销毁界面进程（释放渲染进程），托盘与后台服务照常运行，唤回时重新加载；
     *  关=关窗即退出应用。 */
    minimizeToTray: boolean;
    autoStart: boolean;
  };
  /** 反代网关设置（框架整体设置的一部分；端口改动需重启监听，其余热生效） */
  proxy: ProxyConfig;
}

/** 反代网关设置（与 electron/backend/config.cjs defaultConfig().proxy 保持一致） */
export interface ProxyConfig {
  port: number;
  bind: string;
  routeStrategy: "smart" | "fixed";
  /** fixed 策略下的优先渠道（渠道 id；渠道可扩充，故为字符串） */
  fixedChannel: string;
  /** 渠道成本感知排序：score=按打分（现状）/ cost-first=按成本档升序（免费→低成本→普通，组内按打分） */
  routeOrder: "score" | "cost-first";
  rateLimitPerMin: number;
  concurrency: number;
  creditsRefreshMin: number;
  /** 数据保留期（天，1~3650）：请求流水 / 余额历史 / 操作日志共用，启动 GC 与各「清理」按钮共用；
   *  默认 90 = 该保留期此前在 proxy/store.cjs 的流水 gc() 里写死的那个数 */
  usageRetentionDays: number;
  /** 积分包「即将到期」预警阈值（天，0~3650，0=关闭预警）。号池到期徽标与逐包明细共用这一个值，
   *  默认 1 = 该阈值此前在 pool.cjs 里硬编码的那个数 */
  expiringSoonDays: number;
  /** 模型 → 渠道顺序表（索引即优先位次）。旧版单字符串仍可能残留在配置里，读盘时按长度 1 兼容 */
  modelOverrides: Record<string, string | string[]>;
  /** 拟人抖动：每次上游请求前随机停 40~220ms，模拟真实客户端节奏 */
  humanizeJitter: boolean;
  /** 禁用的模型（请求直接 400） */
  disabledModels: string[];
  /** 模型 → 不参与该模型路由的渠道列表（模型级渠道排除）：缺省 = 不排除 */
  modelExcludedChannels: Record<string, string[]>;
  /** 模型 → 回退模型（未知模型/号池耗尽时自动切换，单跳；旧版 per-model 配置，优先于全局回退） */
  modelFallback: Record<string, string>;
  /** 反向模型映射：统一请求模型名 → { [渠道 id]: 渠道实际模型名 }（渠道确定后解析并转发实际模型，响应 model 字段保持统一请求名） */
  modelReverseAliases: Record<string, Record<string, string>>;
  /** 模型参数自定义覆盖：modelId → 自定义参数（上下文长度、最大输出、思考强度） */
  modelCustom: Record<string, ModelCustomEntry>;
  /** 按渠道的模型参数覆盖：实际模型 id → { [渠道 id]: 自定义参数 }（优先于 modelCustom） */
  modelCustomByChannel: Record<string, Record<string, ModelCustomEntry>>;
  /** 不可用时自动切换模型（统一设置，默认开）：模型未知或号池耗尽时切到 fallbackModel */
  autoFallbackEnabled: boolean;
  /** 全局统一回退模型（autoFallbackEnabled 开启且 per-model 未配置时生效） */
  fallbackModel: string;
  /** 跨渠道故障转移：渠道降级/耗尽时请求内自动跳其他渠道（默认开） */
  channelFailover: boolean;
  /** 单请求最多尝试渠道数（含主渠道；范围 1~10、超出按 10；上游尝试预算随上限放大：每模型 max(6, 本值+1) 次、渠道间共享，failover 关闭恒 6） */
  channelFailoverMax: number;
  /** 渠道降级基础时长（毫秒），失败翻倍防半开震荡 */
  channelCooldownMs: number;
  /** 渠道降级指数退避封顶（毫秒） */
  channelCooldownCapMs: number;
  /** 按渠道自动签到：{ [渠道 id]: 规则 }，号池页各渠道工具栏各自设置（默认全关） */
  checkinAutoRules: Record<string, ProxyCheckinAutoRule>;
  /** 渠道启闭（「上游启闭」弹窗）：{ [渠道 id]: true|false }，缺省 = 启用；关闭的渠道全部页面动态隐藏 */
  channelEnabled: Record<string, boolean>;
}

/** 按渠道自动签到规则（proxy.checkinAutoRules 的值；号池页「自动签到」弹窗读写） */
export interface ProxyCheckinAutoRule {
  enabled: boolean;
  /** 每日执行时间 HH:mm */
  time: string;
  /** 抖动分钟数：同一渠道下不同账号各自的签到时刻随机错开 0~jitterMin 分钟（当天内每个账号偏移固定，跨天重算；默认 0 = 不抖） */
  jitterMin: number;
}

// ===== 反代网关：数据结构（跟 electron/backend/proxy/* 返回一一对应） =====

export type ProxyChannelId = "trae" | "workbuddy" | "workbuddy_ai" | "raccoon" | "modelscope" | "lobster" | "zcode" | "catpaw" | "qoder" | "qoder_intl" | "autoclaw" | "autoclaw_intl" | "cline_free" | "cline_pass" | "accio" | "accio_cn" | "codearts" | "loomy" | "minimaxcode" | "dumate";
/** Key 路由：auto 或任一渠道 id（渠道后续扩充即为普通字符串，保留字面量仅为补全提示） */
export type ProxyRoute = "auto" | ProxyChannelId | (string & {});
export type ProxyAccountStatus = "online" | "cooling" | "exhausted" | "relogin" | "disabled";
export type ProxyPoolStrategy = "expire_first" | "credit_first" | "round_robin";
/** 渠道成本档（cost-first 路由排序用；'' = 未标注按 normal 解释） */
export type ProxyCostTier = "free" | "low" | "normal";
/** per-key 路由策略（'' = 跟随全局） */
export type ProxyRouteOrder = "" | "score" | "cost-first";

export interface ProxyKeyRow {
  id: string;
  name: string;
  mask: string;
  route: ProxyRoute;
  /** per-key 路由策略覆盖（'' = 跟随全局默认） */
  routeOrder: ProxyRouteOrder;
  dailyQuota: number;
  rateLimit: number;
  enabled: boolean;
  createdAt: number;
  todayReq: number;
  /** 纳入每日配额判定的请求数（只算真打过上游的）；todayReq 含被拒/参数错等未打上游的请求 */
  todayQuotaReq: number;
  todayTokens: number;
  /** 完整 Key（后端 DPAPI 解密后随列表返回，供随时查看 / 复制；旧版本创建的 Key 无存档则为空） */
  secret?: string;
}

/** 单个积分包/加油包明细：上游按包发放，逐包各有面值/已用/到期。
 *  expired / expiringSoon 是「时间态」，由主进程按 proxy.expiringSoonDays 出视图时现算，
 *  不落库——写进库的"今天"会被刷新时刻冻结，隔天再看全是旧的。 */
export interface ProxyCreditPackage {
  /** 包唯一标识（同账号内稳定，列表 key 用）；上游缺失时回落 pack{i} */
  code: string;
  /** 包名/来源（如 Trae 的 display_desc、WorkBuddy 的 PackageName） */
  name: string;
  /** ⚠ -1 = 「上游不给这一包的总额」（界面渲染「—」），**不是**「额度不限」；
   *  后者只由 remaining === -1 表达。两者混为一谈时，一个只是缺面值字段的包会把整个
   *  账号的余额派生成无限并绕开 cost-first 路由。 */
  total: number;
  /** 已用（total 未知时为 0） */
  used: number;
  /** 剩余；-1 = 额度不限 */
  remaining: number;
  /** 到期时间戳（毫秒）；0 = 无到期 / 长期有效 */
  expiresAt: number;
  /** 已过期（expiresAt > 0 且 <= now） */
  expired?: boolean;
  /** 即将到期（now < expiresAt < now + expiringSoonDays 天） */
  expiringSoon?: boolean;
}

export interface ProxyAccount {
  id: string;
  channel: ProxyChannelId;
  uid: string;
  name: string;
  status: ProxyAccountStatus;
  credits: number;
  creditsAt: number;
  expiresAt: number;
  coolUntil: number;
  coolReason: string;
  /** 最近一次上游错误（号池状态气泡展示用；只留最新一条，无则为 null） */
  lastError?: { at: number; message: string } | null;
  /** 今日签到结果（行内按钮三态与详情弹窗数据源；只留当天一条，跨天按 day 判为过期） */
  checkin?: ProxyCheckinRecord | null;
  /** 生效中的模型级负缓存（6004/11102 只罚"账号×模型"不落账号状态；空数组 = 无） */
  modelCool?: { model: string; until: number; reason: string }[];
  /** 逐包明细（有包的渠道才有；无包的渠道这个字段不出，界面回落账号级聚合行） */
  packages?: ProxyCreditPackage[];
  /** 多钱包明细（Loomy：永久积分 / 每日赠送积分）；无该字段的渠道按单一余额展示 */
  creditsDetail?: { type: string; displayName: string; balance: number }[] | null;
  source: "scan" | "oauth" | "paste";
  lastUsed: number;
  todayReq: number;
  todayTokens: number;
  createdAt: number;
  hasToken: boolean;
  /** 本机 agent 客户端当前登录的就是这个账号（主进程按本地登录态 uid 比对，号池列表打「本机登录」徽标） */
  liveHere?: boolean;
}

export interface ProxyPoolSummary {
  channel: ProxyChannelId;
  totalCredits: number;
  accountCount: number;
  onlineCount: number;
  earliestExpire: number;
  expiringSoon: boolean;
  todayReq: number;
  todayTokens: number;
  lastCreditsAt: number;
}

/** 渠道降级状态（号池视图 / 网关状态里随渠道返回；null = 正常） */
export interface ProxyChannelHealth {
  /** 降级截止时刻（毫秒时间戳），到期自动回切 */
  until: number;
  /** 降级原因（渠道耗尽 / 上游边缘拦截 / 限流等） */
  reason: string;
  /** 连续降级次数（驱动指数退避翻倍） */
  streak: number;
}

export interface ProxyChannelView {
  id: ProxyChannelId;
  display: string;
  domain: string;
  poolStrategy: ProxyPoolStrategy;
  /** 成本档（cost-first 路由排序用；空串 = 未标注按 normal） */
  costTier: ProxyCostTier | "";
  /** 该渠道的自动签到规则（读源；写走 proxy_checkin_auto_set） */
  checkinAuto: ProxyCheckinAutoRule;
  summary: ProxyPoolSummary;
  accounts: ProxyAccount[];
  /** 降级状态：null = 正常 */
  health: ProxyChannelHealth | null;
  /** 渠道启闭（「上游启闭」弹窗）：缺省/true = 启用；false = 已关闭（全部页面动态隐藏） */
  enabled?: boolean;
  /** 目录接口是否需要登录态（缺省/true = 需要）：前端「全部拉取」跳过未登录渠道的判据 */
  modelsNeedAuth?: boolean;
}

// ===== 自定义提供商（中转站 / 自建 OpenAI 兼容端点） =====

/** 提供商的上游协议形态。值集合与后端 provider.cjs 的 KINDS 同源，漂移由
 *  scripts/test-provider-ui.cjs 断言守住。这一版只做 OpenAI Chat 一种：另两种形态需要
 *  入站协议面与出站互转模块，随后续 PR 进来。 */
export type ProxyProviderKind = "openai_compat";
/** 渠道 kind：内置生态渠道（builtin）或自建提供商的协议形态 */
export type ProxyChannelKind = "builtin" | ProxyProviderKind;

/** models 条目：字符串 = 裸名且上游同名；对象 = 可带「客户端名 → 上游真名」映射与目录元数据 */
export type ProxyProviderModel =
  | string
  | {
      model: string;
      /** 上游真实模型名，缺省 = model。`slug/model` 路由时发给上游的是这个 */
      upstream?: string;
      /** 额外的可请求名：原名与别名都命中同一上游模型，但别名不出现在 /v1/models */
      aliases?: string[];
      /** 思考档位声明：supportedEfforts 决定客户端要的档位能否原样透传，不支持时按此降级 */
      reasoning?: { supportedEfforts?: string[]; defaultEffort?: string };
      name?: string;
      rate?: number;
      capabilities?: Record<string, boolean | string | number>;
      contextLength?: number;
      maxOutputTokens?: number;
    };

/** 提供商条目（管理页的模型表按对象处理；字符串简写只在读侧兼容，写侧一律展开成对象） */
export type ProxyProviderModelRow = Exclude<ProxyProviderModel, string>;

/** 「Key 管理」弹窗的运行态视图。刻意不复用 ProxyAccount：它的 channel 是
 *  ProxyChannelId 那个闭合字面量联合，而提供商的 slug 是运行期数据、编译期无从枚举。 */
export interface ProxyProviderKey {
  id: string;
  name: string;
  status: ProxyAccountStatus;
  hasToken: boolean;
  coolUntil: number;
  coolReason: string;
  todayReq: number;
  lastUsed: number;
}

export interface ProxyProvider {
  /** 路由前缀，创建后不可改（accounts.channel 以它为键） */
  id: string;
  display: string;
  domain?: string;
  kind: ProxyChannelKind;
  enabled: boolean;
  baseUrl: string;
  models: ProxyProviderModel[];
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
  updatedAt: number;
  keyCount?: number;
  onlineCount?: number;
  /** Key 管理的数据源：号池视图只按内置渠道迭代、不含提供商，列表顺带把脱敏运行态带回来 */
  keys?: ProxyProviderKey[];
}

export interface ProxyProviderTestResult {
  ok: boolean;
  message?: string;
  status?: number;
  ms?: number;
  model?: string;
  sample?: string;
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface ProxyGatewayStatus {
  running: boolean;
  port: number;
  bind: string;
  baseUrl: string;
  uptime: number;
  active: number;
  today: { req: number; tokens: number; successRate: number; ttftAvg: number };
  channels: (ProxyPoolSummary & { id: ProxyChannelId; display: string; health: ProxyChannelHealth | null })[];
  keyCount: number;
  vaultOk: boolean;
  dbDriver: string;
}

export interface ProxyUsageRow {
  id: number;
  ts: number;
  reqId: string;
  keyId: string;
  keyName: string;
  channel: string;
  accountId: string;
  accountName: string;
  model: string;
  /** 实际发给上游的模型名（反向映射 / 模型回退 / 适配器改写后的真值）；空串 = 与 model 相同 */
  modelActual?: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  ttftMs: number;
  latencyMs: number;
  status: number;
  error: string;
}

/** 统计区间：毫秒闭区间 + 生效粒度（auto 由后端按跨度决策后回填） */
export interface ProxyStatsRange {
  from: number;
  to: number;
  granularity: "hour" | "day";
}

/** 富字段聚合行：TOP 排行与各 Key 用量共用（tokens = prompt + completion，缓存 token 是 prompt 的子集） */
export interface ProxyStatsAggRow {
  /** 分组身份 id：channel/model 为值本身，key/account 为 key_id/account_id——
   *  名字可改且可能撞名，前端列表 key 必须绑它而不是 name */
  id: string;
  name: string;
  req: number;
  ok: number;
  err: number;
  successRate: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  tokens: number;
  ttftAvg: number;
  latencyAvg: number;
  /** 该分组最后一次请求的时间戳（「最新使用」列） */
  lastTs: number;
}

/** 各 Key 用量行：Key 名可改，keyId 才是身份 */
export interface ProxyStatsKeyRow extends ProxyStatsAggRow {
  keyId: string;
}

/** 折线图分组序列的时间轴桶（x 轴刻度；各分组共享同一根时间轴） */
export interface ProxyStatsBucket {
  t: number;
  label: string;
}

/** 按维度分组的序列：每项一条线，值是各时间桶的 token / 请求数。
 *  纵轴画 token 还是请求数由前端按当前选中列决定，故两者都带 */
export interface ProxyStatsGroupSeries {
  id: string;
  name: string;
  tokens: number[];
  reqs: number[];
}

/** 区间 KPI 汇总 */
export interface ProxyStatsSummary {
  req: number;
  ok: number;
  err: number;
  successRate: number;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
  ttftAvg: number;
  ttftP50: number;
  latencyAvg: number;
  channels: number;
  models: number;
  keys: number;
  accounts: number;
}

export type ProxyStatsDim = "channel" | "model" | "key" | "account";

export interface ProxyStatsOverview {
  range: ProxyStatsRange;
  summary: ProxyStatsSummary;
  tops: Record<ProxyStatsDim, ProxyStatsAggRow[]>;
  keys: ProxyStatsKeyRow[];
}

export interface ProxyStatsDetail {
  total: number;
  page: number;
  pageSize: number;
  /** 当前筛选命中的 token 汇总（与 total 同口径，供表尾量化筛选结果） */
  agg: { req: number; promptTokens: number; completionTokens: number; cacheReadTokens: number; cacheCreationTokens: number; tokens: number };
  rows: ProxyUsageRow[];
}

/** 反代网关操作日志（proxy_oplog_list / proxy_oplog_export 的行；op_logs 表） */
export interface ProxyOpLogRow {
  id: number;
  ts: number;
  /** info = 成功/常规；warn = 降级/需人工/4xx；error = 失败/5xx/网络 */
  level: string;
  /** 操作分类（代理请求 / 请求排队 / 代理重试 / 签到 / 自动签到 / 网关启停 / 网关配置 / API Key / 号池账号 / OAuth 登录 / AutoClaw 发码 / AutoClaw 登录 / Loomy 发码 / Loomy 登录 / 模型目录 / 切换账号 / 冷却与风控 / 用量统计 / 版本升级） */
  op: string;
  message: string;
  channel: string;
  /** 对象（账号名 / Key 名 / uid 等业务主体） */
  target: string;
  /** 详情（上游错误轨迹等，列表里 tooltip 展示） */
  detail: string;
}

export interface ProxyOpLogList {
  rows: ProxyOpLogRow[];
  total: number;
}

export interface ModelCustomEntry {
  /** 自定义上下文长度（Token） */
  contextLength?: number;
  /** 自定义最大输出 Token */
  maxOutputTokens?: number;
  /** 自定义思考强度（"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | string） */
  reasoningEffort?: string;
}

export interface ProxyModel {
  id: string;
  object: string;
  created: number;
  owned_by: string;
  sources: ProxyChannelId[];
  /** 各渠道适配器声明的原始模型 id；反向映射目标必须从这里选，不能从融合后的 sources 反推 */
  channelModelIds?: Partial<Record<ProxyChannelId, string[]>>;
  /** 各渠道目录是否提供倍率（随首条返回）：决定无倍率模型是否隐藏，按渠道自己的目录判断 */
  channelRateFlags?: Partial<Record<ProxyChannelId, boolean>>;
  /** 目录元数据（catalog.json）：显示名 / 倍率（积分倍率，null=未知）/ 能力 / 上下文长度 */
  name?: string;
  rate?: number | null;
  capabilities?: { images?: boolean; reasoning?: boolean; tools?: boolean };
  /** 该模型支持的思考强度档位（空数组 = 不支持/未知） */
  reasoning_effort?: string[];
  contextLength?: number;
  maxOutputTokens?: number;
  /** 来源渠道明细：各渠道自己的模型 id / 倍率 / 上下文 / 最大输出 / 能力（合并键按精确写法，
   *  因此同一行的各来源写法一致；没有 catalog 条目的渠道不产生明细） */
  sourceDetails?: { channel: ProxyChannelId; id: string; name?: string; rate: number | null; contextLength: number; maxOutputTokens: number; capabilities: { images?: boolean; reasoning?: boolean; tools?: boolean }; reasoning_effort?: string[]; custom?: ModelCustomEntry | null }[];
  /** 管理态（proxy_models 返回时合并）：启用 / per-model 渠道覆盖 / 回退模型 / 自定义参数 */
  /** 单来源且该渠道无账号：已自动关闭，开关置灰（导入账号后仍需手动开启） */
  accountless?: boolean;
  /** 该行所有来源都被反向映射吸收（纯内部真名）：仅在「全部渠道」视图隐藏 */
  aliasAbsorbed?: boolean;
  enabled: boolean;
  /** 渠道顺序（空数组 = 自动；服务端已把旧版单字符串归一成数组，并剔除不属于本模型的渠道） */
  override: string[];
  /** 顺序表里已失效的渠道（模型下架 / 配置写错）：不参与路由，仅用于界面标注 */
  overrideStale?: string[];
  /** 顺序表里因「渠道被上游启闭关闭」而暂时隐去的渠道：配置保留，重开自动恢复 */
  overrideMuted?: string[];
  /** 顺序表里因「模型级渠道排除」而不参与路由的渠道：配置保留，取消排除即恢复 */
  overrideExcluded?: string[];
  /** 该模型被排除的渠道（配置原文）：供界面渲染开关状态与恢复 */
  excludedChannels?: string[];
  fallback: string;
  custom?: ModelCustomEntry;
}

export interface ProxyScanCandidate {
  channel: ProxyChannelId;
  uid: string;
  name: string;
  credits?: number;
  expiresAt?: number;
  source: string;
  file: string;
  /** Trae 本地登录态已加密：检测到但需走 OAuth / 粘贴 */
  encrypted?: boolean;
  imported: boolean;
}

/** 主进程推送的反代网关事件（app:event，event="proxy"）；type 取实际广播的事件类型，
 *  resync 是浏览器形态 SSE 重连后由前端补发的补偿信号（同形分发给各订阅方） */
export interface ProxyEvent {
  event: "proxy";
  type: "status" | "credits" | "oauth-done" | "stats" | "oplog" | "pool" | "channel-health" | "resync";
  ok?: boolean;
  message?: string;
  id?: string;
  uid?: string;
}

/** zcode 账号级设备指纹（deviceMid）诊断行：周末套餐领取资格的设备维判据 */
export interface ZcodeDeviceRow {
  id: string;
  name: string;
  uid: string;
  deviceMid: string;
  /** 指纹缩略（前 8 位）供列表展示 */
  short: string;
  /** 该账号是否为本机 ZCode 客户端当前登录账号 */
  isLive: boolean;
  /** 与同池其它账号共用同一枚指纹的行下标（互为指认） */
  conflictWith: number[];
  /** 指纹等于 live 指纹但本人不是当前登录号：任何消耗都在烧 live 号的资格 */
  liveShared: boolean;
  /** 本周资格大概率已被消耗（撞车组或 live 共享）：preview 有套餐但 claim 必 1004 */
  burnedLikely: boolean;
}

export interface ZcodeDeviceStatusResult {
  ok: boolean;
  /** 本机 telemetry-state.json 当前 deviceMid */
  liveMid: string;
  /** 本机远程锚定指纹（anchor.remoteMid，终生恒定；远程链接 mid 参数的合法值） */
  anchorMid?: string;
  /** 锚定值落锚时间（毫秒时间戳，0 = 未知） */
  anchorSavedAt?: number;
  /** 指纹借出中（领取模式）：live ≠ 锚定值，手机远程不可用 */
  claimMode?: boolean;
  rows: ZcodeDeviceRow[];
  /** 本次修复重派的账号数（repair 专有） */
  repaired?: number;
  message?: string;
}

/** zcode 领取模式/恢复锚定指纹的返回（proxy_zcode_claim_mode / proxy_zcode_restore_mid） */
export interface ZcodeClaimModeResult {
  ok: boolean;
  channel?: string;
  /** 客户端在跑且未确认：为 true 时前端弹确认框，用户确认后带 confirmAck 重调 */
  needConfirm?: boolean;
  probe?: {
    channel: string;
    clientName: string;
    file: string;
    exe: string;
    running: boolean;
    relaunch: boolean;
    note?: string;
    warning?: string;
  };
  /** 借出/恢复的指纹变化（from → to） */
  from?: string;
  to?: string;
  /** 目标指纹与 live 相同（幂等无操作） */
  unchanged?: boolean;
  /** 本机锚定指纹（领取期间不可变更的事实源） */
  anchorMid?: string;
  /** 客户端是否已自动重启 */
  relaunched?: boolean;
  message?: string;
}

/** 账号今日签到记录（主进程 meta.checkin 持久化）：号池行内按钮三态 + 详情弹窗的数据源 */
export interface ProxyCheckinRecord {
  /** 记录所属日期 YYYY-MM-DD（本地时区）：与今天不一致即视为过期，按钮回到待签到 */
  day: string;
  /** 记录时刻（毫秒时间戳） */
  at: number;
  /** 执行的动作：checkin=签到 / trial=加油包 */
  action: "checkin" | "trial";
  ok: boolean;
  /** 已签到 / 已领取过（幂等成功） */
  already?: boolean;
  /** 服务对该账号不开放（视为完成，不是失败） */
  unavailable?: boolean;
  /** ZCode 活动未开启（上游当前无可领取的奖励）：不算完成，改自动签到时间后到点可重跑 */
  windowClosed?: boolean;
  /** 窗口未开（每日 10:00 UTC+8 刷新）：已安排到点自动重试，既非已完成也非失败 */
  deferred?: boolean;
  /** zcode 领取奖励需人机校验（自动 tick 跳过，视为失败待人工） */
  needCaptcha?: boolean;
  /** zcode 1004：设备指纹本周已被消耗 */
  deviceBurned?: boolean;
  /** 本次获得积分/Credits */
  credit?: number;
  /** 连续签到天数 */
  streakDays?: number;
  /** 结果说明 / 失败原因（截 400 字） */
  message?: string;
}

/** 签到批量结果行（proxy_checkin_status / proxy_checkin_run 返回） */
export interface ProxyCheckinRow {
  accountId: string;
  channel: ProxyChannelId;
  name: string;
  uid: string;
  ok: boolean;
  /** 服务对该账号不开放（如 Trae code 1001 / 国际版无签到体系）：不是失败，幂等处理 */
  unavailable?: boolean;
  /** 已签到 / 已领取过：幂等成功 */
  already?: boolean;
  /** ZCode 活动未开启（上游当前无可领取的奖励）：不算完成，改时间后到点可重跑 */
  windowClosed?: boolean;
  checkedIn?: boolean;
  enable?: boolean;
  active?: boolean;
  streakDays?: number;
  dailyCredit?: number;
  todayCredit?: number;
  credits?: number;
  credit?: number;
  consecutiveDays?: number;
  checkinDates?: string[];
  weekProgress?: boolean[];
  claimed?: boolean;
  success?: boolean;
  reward?: unknown;
  /** zcode 领取奖励：需要人机校验（滑块/点选）；自动签到 tick 里出现时表示要到号池页手动领取 */
  needCaptcha?: boolean;
  /** zcode 领取奖励 1004：设备指纹本周已被消耗，须「指纹修复」换新指纹后重试 */
  deviceBurned?: boolean;
  /** zcode 渠道：账号当前可领取的奖励套餐列表（adapters.cjs 组装） */
  plans?: { planId: string; name: string; description: string; priority: number; endsAt: number }[];
  /** zcode 领取奖励：已领取过时的下次可领窗口（毫秒时间戳） */
  nextAt?: number;
  message?: string;
}

/** 模块 → 子页面映射（内置顺序即默认导航顺序）
 *  子页面全部由横条菜单切换；全局设置统一走横条右侧「设置」按钮打开的弹窗 */
export const MODULES: ModuleDef[] = [
  {
    key: "proxy",
    name: "反代网关",
    pages: [
      // 「总览」= 原用量统计页（时间区间 + 用量统计表 + 两个比例饼图 + 请求趋势折线图 + 请求明细）；
      // 放第一位：点进模块默认打开它（pages[0] 即默认页）
      { id: "stats", name: "总览" },
      { id: "agents", name: "号池" },
      { id: "models", name: "模型目录" },
      { id: "providers", name: "自定义提供商" },
      { id: "keys", name: "API Keys" },
      { id: "expiry", name: "积分日历" },
      { id: "proxylog", name: "日志" },
    ],
  },
];
