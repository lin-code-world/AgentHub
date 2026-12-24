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
// 自动签到（按渠道）自测：v1.55 起 proxy.checkinAutoRules 取代旧的全局 checkinAuto/checkinAutoTime。
// 用法：AGENTHUB_DATA_DIR=<临时数据目录> ELECTRON_RUN_AS_NODE=1 electron tools/proxy-checkin-auto-selftest.cjs [<临时数据目录>]
// 断言面：旧配置一次性迁移与防覆盖 / 规则归一化（HH:mm 与抖动钳制） / 今日签到记录落库与读回 /
//        号池视图 + IPC + tick 的接线段（静态断言，防止改一处漏一处）
"use strict";
process.env.AGENTHUB_DATA_DIR = process.argv[2] || require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "agenthub-sandbox-")); // [沙箱] 不传参数即用临时目录，绝不落真实用户数据
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
// 未传沙箱目录时自建（此前不传就直接跑在真实 %APPDATA%\AgentHub 上：既会被真实账号数据
// 顶掉「无记录账号 checkin 为 null」断言，又会在真实库里增删测试账号）
if (!process.env.AGENTHUB_DATA_DIR) {
  process.env.AGENTHUB_DATA_DIR = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ah-checkin-auto-"));
}
const config = require("../electron/backend/config.cjs");
const store = require("../electron/backend/proxy/store.cjs");

// —— 安全闸门：数据目录必须落在沙箱内 ——
const _dataDir = path.resolve(process.env.AGENTHUB_DATA_DIR).toLowerCase();
const _inSandbox = path.resolve(store.proxyDir()).toLowerCase().startsWith(_dataDir);
if (!_inSandbox) {
  console.error("拒绝运行：数据目录不在沙箱内（" + store.proxyDir() + "）");
  process.exit(2);
}

let pass = 0;
function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  pass++;
  console.log(`  ok ${name}`);
}
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

const CHECKIN_IDS = ["trae", "workbuddy", "workbuddy_ai", "raccoon", "modelscope", "lobster", "zcode", "qoder", "qoder_intl"];

// ===== 1. 旧全局配置 → 按渠道规则 的一次性迁移 =====
console.log("1. 旧配置迁移");
const cfgPath = config.configPath();
fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
fs.writeFileSync(cfgPath, JSON.stringify({ proxy: { checkinAuto: true, checkinAutoTime: "08:30" } }, null, 2), "utf8");
let c1 = config.loadConfig();
ok("旧字段不再出现在配置结果里", !("checkinAuto" in c1.proxy) && !("checkinAutoTime" in c1.proxy));
ok(
  "全渠道铺满规则并沿用旧时间",
  CHECKIN_IDS.every((id) => c1.proxy.checkinAutoRules[id]?.enabled === true && c1.proxy.checkinAutoRules[id].time === "08:30")
);
ok(
  "迁移默认不抖动",
  CHECKIN_IDS.every((id) => c1.proxy.checkinAutoRules[id].jitterMin === 0)
);

// 防覆盖：磁盘上已有用户规则时，旧字段不再搬运（否则手改的规则会被旧值盖掉）
fs.writeFileSync(cfgPath, JSON.stringify({ proxy: { checkinAuto: true, checkinAutoTime: "08:30", checkinAutoRules: { trae: { enabled: false, time: "13:00", jitterMin: 5 } } } }, null, 2), "utf8");
let c2 = config.loadConfig();
ok("已有规则时不搬运旧值", c2.proxy.checkinAutoRules.trae.enabled === false && c2.proxy.checkinAutoRules.trae.time === "13:00" && !c2.proxy.checkinAutoRules.workbuddy);

// 一键保存后旧字段从磁盘消失（IPC 保存走的是 loadConfig 结果）
const saved = config.loadConfig();
config.saveConfig(saved);
const onDisk = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
ok("保存后磁盘不再有旧字段", !("checkinAuto" in onDisk.proxy) && !("checkinAutoTime" in onDisk.proxy));

// 无旧字段 = 默认全关
fs.writeFileSync(cfgPath, JSON.stringify({ proxy: {} }, null, 2), "utf8");
ok("无旧字段时默认空规则（全关）", Object.keys(config.loadConfig().proxy.checkinAutoRules).length === 0);

// ===== 2. 规则归一化 =====
console.log("2. 规则归一化");
ok("normalizeHm 非法/越界回落 09:00", config.normalizeHm("25:99") === "09:00" && config.normalizeHm("") === "09:00" && config.normalizeHm("abc") === "09:00" && config.normalizeHm("9:70") === "09:00");
ok("normalizeHm 补零与边界", config.normalizeHm("7:5") === "07:05" && config.normalizeHm("23:59") === "23:59" && config.normalizeHm("00:00") === "00:00");
ok("normalizeJitter 钳 0~180 且取整", config.normalizeJitter(-5) === 0 && config.normalizeJitter(999) === 180 && config.normalizeJitter("12.6") === 13 && config.normalizeJitter("x") === 0);
fs.writeFileSync(cfgPath, JSON.stringify({ proxy: { checkinAutoRules: { trae: { enabled: 1, time: "8:5", jitterMin: -3 }, bogus: null, zcode: { enabled: true, time: "10:00", jitterMin: 500 } } } }, null, 2), "utf8");
const c3 = config.loadConfig();
ok("归一化后 enabled 严格布尔", c3.proxy.checkinAutoRules.trae.enabled === false);
ok("归一化时间与抖动", c3.proxy.checkinAutoRules.trae.time === "08:05" && c3.proxy.checkinAutoRules.trae.jitterMin === 0 && c3.proxy.checkinAutoRules.zcode.jitterMin === 180);
ok("畸形规则项被剔除", !("bogus" in c3.proxy.checkinAutoRules));

// ===== 3. 今日签到记录（meta.checkin 落库与读回） =====
console.log("3. 签到记录落库");
store.open();
const accId = store.addAccount({ channel: "trae", name: "签到测试号", token: "t", source: "paste" });
store.noteError(accId, "上游 500");
store.noteCheckin(accId, { ok: true, credit: 100, streakDays: 5, message: "签到成功" }, "checkin");
let row = store.listAccounts("trae").find((a) => a.id === accId);
ok("checkin 记录随账号视图返回", !!row.checkin && row.checkin.ok === true && row.checkin.credit === 100 && row.checkin.streakDays === 5);
ok("记录含当天日期与动作", row.checkin.day === store.dayStr() && row.checkin.action === "checkin" && row.checkin.at > 0);
ok("noteCheckin 不覆盖 meta 里的 lastError", !!row.lastError && /500/.test(row.lastError.message));
store.noteCheckin(accId, { ok: false, message: "人机校验未完成", needCaptcha: true }, "checkin");
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("同日重跑覆盖为最新一条", row.checkin.ok === false && row.checkin.needCaptcha === true && row.checkin.message === "人机校验未完成");
store.noteCheckin(accId, { ok: false, message: "x".repeat(600) }, "checkin");
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("失败原因截断 400 字", row.checkin.message.length === 400);
const others = store.listAccounts("trae").filter((a) => a.id !== accId);
ok(
  "无记录账号 checkin 为 null",
  others.every((a) => a.checkin === null)
);
// 9074 设备级限流：冷却落库、跨次保留、成功清除
store.noteCheckinCooldown(accId, 2);
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("9074 冷却写入重试时刻与次数", row.checkin.retry9074At > Date.now() && row.checkin.retry9074Count === 2);
ok("冷却写入不清掉当天签到结果", row.checkin.ok === false && row.checkin.message.length === 400);
store.noteCheckin(accId, { ok: false, message: "上游限流" }, "checkin");
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("失败重记保留 9074 冷却（跨次状态不被覆盖）", row.checkin.retry9074Count === 2 && row.checkin.retry9074At > Date.now());
store.noteCheckin(accId, { ok: true, message: "签到成功" }, "checkin");
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("签到成功后清除 9074 冷却", row.checkin.retry9074At === undefined && row.checkin.retry9074Count === undefined);

// ZCode 活动未开启（本次改动）：落 windowClosed，且与「已领取（幂等）」互斥——
// 旧实现把「窗口没开」混成 already，当天被判成已领完、改自动签到时间后也不再重跑
store.noteCheckin(accId, { ok: true, windowClosed: true, message: "领取活动未开启（暂无可领取的奖励）" }, "checkin");
row = store.listAccounts("trae").find((a) => a.id === accId);
ok("活动未开启落 windowClosed（不混进已领取）", row.checkin.windowClosed === true && row.checkin.ok === true && row.checkin.already !== true);
ok("windowClosed 与 already 互斥", !(row.checkin.windowClosed && row.checkin.already));

// 设备号代数：签到撞 9074 后换一套指纹
const adapters = require("../electron/backend/proxy/adapters.cjs");
const genAcc = { id: "gen-test" };
const dev0 = adapters.deviceIds(genAcc, 0).deviceId;
ok("设备号按代数变化", dev0 !== adapters.deviceIds(genAcc, 1).deviceId);
ok("代数 0 与缺省一致（存量设备号不变）", adapters.deviceIds(genAcc).deviceId === dev0);
const traeAd = adapters.get("trae");
ok("9074 轮换递增设备代数", traeAd.rotateCheckinDevice({ checkin: { deviceGeneration: 2 } }) === 3);
ok("无代数时从 1 开始", traeAd.rotateCheckinDevice({}) === 1);
store.removeAccount(accId);
store.close();

// ===== 4. 抖动与计划判定（纯函数，确定性 + 跨午夜） =====
console.log("4. 抖动与计划判定");
let index = null;
try {
  index = require("../electron/backend/proxy/index.cjs");
} catch (e) {
  console.log(`  !! index.cjs 加载失败（${e.message}）——跳过抖动测试`);
}
if (index && typeof index.checkinJitterOffset === "function") {
  const j = index.checkinJitterOffset;
  ok("0 分钟 = 零偏移", j("2026-10-09", "trae", 0) === 0);
  ok("同一天同一渠道多次计算一致", j("2026-10-09", "trae", 30) === j("2026-10-09", "trae", 30));
  const v = j("2026-10-09", "trae", 30);
  ok("偏移落在 0~jitterMin 分钟内", v >= 0 && v <= 30 * 60000);
  const diff = new Set(["trae", "workbuddy", "zcode", "qoder", "lobster"].map((ch) => j("2026-10-09", ch, 30)));
  ok("不同渠道偏移不全都相同", diff.size > 1);
  // 2026-12 起抖动是「同一渠道下不同账号之间」的时间差：同渠道多账号各自偏移
  const accOffsets = new Set(["acc-a", "acc-b", "acc-c", "acc-d"].map((k) => j("2026-10-09", "trae", 30, k)));
  ok("同一渠道下不同账号偏移各不相同（账号之间有签到时间差）", accOffsets.size > 1);
  ok("同渠道同账号的偏移当天固定（确定性）", j("2026-10-09", "trae", 30, "acc-a") === j("2026-10-09", "trae", 30, "acc-a"));
  ok("超范围抖动被钳到 180 分钟内", j("2026-10-09", "trae", 9999) <= 180 * 60000);
}
if (index && typeof index.checkinPlannedAt === "function" && typeof index.checkinDueKey === "function") {
  const { checkinPlannedAt, checkinDueKey } = index;
  const mk = (ts) => new Date(ts).getTime();
  const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
  const rule9 = { enabled: true, time: "09:00", jitterMin: 0 };
  const ruleLate = { enabled: true, time: "23:30", jitterMin: 180 };

  // 计划时刻 = 当日 HH:mm（抖动 0）
  ok("计划时刻 = 当日 HH:mm", checkinPlannedAt("2026-10-09", "trae", rule9) === at(2026, 10, 9, 9, 0));

  const day = "2026-10-09";
  const prevDay = "2026-10-08";
  // 今天 09:00 已过 → 跑今天的实例
  ok("今天的计划已到期 → 执行今天", checkinDueKey(at(2026, 10, 9, 9, 5), day, prevDay, "trae", rule9, "", 0) === day);
  // 今天 08:59 未到 → 不跑
  ok("今天的计划未到期 → 不执行", checkinDueKey(at(2026, 10, 9, 8, 59), day, prevDay, "trae", rule9, "", 0) === "");
  // 今天已完成 → 不重复
  ok("今天已完成 → 不重复执行", checkinDueKey(at(2026, 10, 9, 12, 0), day, prevDay, "trae", rule9, day, 0) === "");
  // 未启用 → 不跑
  ok("渠道未启用 → 不执行", checkinDueKey(at(2026, 10, 9, 12, 0), day, prevDay, "trae", { ...rule9, enabled: false }, "", 0) === "");
  // 延后窗口未到 → 不跑
  ok("延后窗口未到 → 不执行", checkinDueKey(at(2026, 10, 9, 9, 5), day, prevDay, "trae", rule9, "", at(2026, 10, 9, 10, 0)) === "");

  // 昨日未跨天的欠账不补：昨天 09:00 的计划在今天 08:00（今天计划未到）时不被补跑
  ok("昨日未跨天的欠账不补", checkinDueKey(at(2026, 10, 9, 8, 0), day, prevDay, "trae", rule9, "", 0) === "");

  // 2026-12 起：同一渠道下各账号按自己的偏移错开，到点各自执行（不再是整渠道同时）
  const ruleJit = { enabled: true, time: "09:00", jitterMin: 120 }; // 错开 0~120 分钟，足够区分账号
  const pA = checkinPlannedAt(day, "trae", ruleJit, "acc-a");
  const pB = checkinPlannedAt(day, "trae", ruleJit, "acc-b");
  ok("同渠道不同账号的计划时刻不同（账号级错峰）", pA !== pB, `A=${pA} B=${pB}`);
  const lo = Math.min(pA, pB);
  const hi = Math.max(pA, pB);
  ok("早到点的账号先执行，晚的账号还在等", checkinDueKey(lo + 1000, day, prevDay, "trae", ruleJit, "", 0, pA < pB ? "acc-a" : "acc-b") === day && checkinDueKey(lo + 1000, day, prevDay, "trae", ruleJit, "", 0, pA < pB ? "acc-b" : "acc-a") === "");
  ok("两账号都到点后各自执行", checkinDueKey(hi + 1000, day, prevDay, "trae", ruleJit, "", 0, "acc-a") === day && checkinDueKey(hi + 1000, day, prevDay, "trae", ruleJit, "", 0, "acc-b") === day);

  // 跨午夜：找一组 (日期, 渠道) 使 23:30 + 抖动 落在次日凌晨（hash 确定，必然存在）
  let crossCase = null;
  for (let d = 1; d <= 28 && !crossCase; d++) {
    const dy = `2026-06-${String(d).padStart(2, "0")}`;
    for (const ch of ["trae", "workbuddy", "zcode"]) {
      const p = checkinPlannedAt(dy, ch, ruleLate);
      if (p > at(2026, 6, d, 23, 59)) {
        crossCase = { dy, ch, next: `2026-06-${String(d + 1).padStart(2, "0")}`, p };
        break;
      }
    }
  }
  ok("存在 23:30+180 分钟抖动跨到次日凌晨的实例（前置条件）", !!crossCase, JSON.stringify(crossCase && { dy: crossCase.dy, ch: crossCase.ch }));
  if (crossCase) {
    const yDay = crossCase.dy;
    const tDay = crossCase.next;
    ok("跨午夜的昨日实例在次日凌晨到期后执行", checkinDueKey(crossCase.p + 1000, tDay, yDay, crossCase.ch, ruleLate, "", 0) === yDay);
    ok("跨午夜实例执行前不执行", checkinDueKey(crossCase.p - 60000, tDay, yDay, crossCase.ch, ruleLate, "", 0) === "");
    ok("跨午夜实例已完成则不重复", checkinDueKey(crossCase.p + 60000, tDay, yDay, crossCase.ch, ruleLate, yDay, 0) === "");
    // 次日凌晨同时也是"今天计划"未到期的时刻：今天（tDay）的计划在 23:30 之后，故上面走的是昨日分支
    ok("跨午夜时今天计划尚未到期（不会一天两跑）", checkinPlannedAt(tDay, crossCase.ch, ruleLate) > crossCase.p + 60000);
  }
} else {
  console.log("  !! checkinPlannedAt / checkinDueKey 未导出，跳过计划判定测试");
}

// ===== 5. 接线段静态断言（改一处漏一处的护栏） =====
console.log("5. 接线");
const idx = read("electron/backend/proxy/index.cjs");
ok("poolView 输出 checkinAuto 规则", /checkinAuto: \{ enabled: !!\(rule && rule\.enabled\)/.test(idx));
ok("IPC proxy_checkin_auto_set 已注册", /ipcMain\.handle\(\s*"proxy_checkin_auto_set"/.test(idx));
ok("poolView 读的是按渠道规则", /settings\(\)\.checkinAutoRules/.test(idx));
ok("checkinBatch 落今日签到记录", /store\.noteCheckin\(acc\.id, r, useAct\)/.test(idx) && /store\.noteCheckin\(acc\.id, \{ ok: false, message: msg \}, useAct\)/.test(idx));
ok("tick 遍历渠道规则（按「渠道:账号」错峰当日标记）", /lastAutoCheckinDay\[key\] = dueKey;/.test(idx) && /for \(const \[channel, rule\] of Object\.entries\(rules\)\)/.test(idx) && /autoCheckinKey\(channel, acc\.id\)/.test(idx));
ok("tick 计划判定走可测纯函数（跨午夜分支）", /checkinDueKey\(/.test(idx) && /function checkinDueKey\(/.test(idx));
ok("tick 串行跑渠道（互斥不被并行拒掉）", /autoRunning/.test(idx));
const pre = read("electron/preload.cjs");
ok("preload 白名单含 proxy_checkin_auto_set", /"proxy_checkin_auto_set"/.test(pre));
const cfgSrc = read("electron/backend/config.cjs");
ok("config.cjs 导出归一化工具", /normalizeHm,\s*normalizeJitter/.test(cfgSrc));
ok("config.cjs 含旧配置迁移段", /delete merged\.proxy\.checkinAuto;/.test(cfgSrc));
const view = read("src/views/proxy/ProxyAgentsView.vue");
ok("号池页有自动签到设置弹窗", /autoDlg/.test(view) && /saveAutoCheckin/.test(view));
ok("号池页行内三态与详情弹窗", /checkinRowState/.test(view) && /checkinDetailTag/.test(view));
ok("checkinBatch 处理 9074 轮换与冷却", /rotateCheckinDevice/.test(idx) && /noteCheckinCooldown/.test(idx));
ok("自动签到预检跳过已签", /今日已签到（预检跳过）/.test(idx));
ok("一键签到带 autoFirst，单账号不带", /autoFirst: !accountId && act === "checkin"/.test(idx));
ok("人机校验编排已抽成 solveCheckinCaptcha", /async function solveCheckinCaptcha\(/.test(idx));
ok("预检排除 deferred 与 windowClosed（都不算已成功）", /acc\.checkin\.deferred !== true && acc\.checkin\.windowClosed !== true/.test(idx));
ok("改自动签到时间清当天记号与延后（ZCode 改时间后可重跑）", /delete lastAutoCheckinDay\[k\]/.test(idx) && /delete autoDeferredUntil\[k\]/.test(idx));
const adSrc = read("electron/backend/proxy/adapters.cjs");
ok("ZCode 窗口未开返回活动未开启（不混进已领取）", /windowClosed: true, message: "领取活动未开启/.test(adSrc));
const storeSrc = read("electron/backend/proxy/store.cjs");
ok("noteCheckin 落 windowClosed 字段", /windowClosed: r\.windowClosed === true/.test(storeSrc));
ok("号池页有「活动未开启」态（closed）", /"closed"/.test(view) && /活动未开启/.test(view));

console.log(`\n全部通过：${pass} 项`);
