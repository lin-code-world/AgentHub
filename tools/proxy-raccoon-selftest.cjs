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
// 小浣熊每日积分领取自测（全离线，stub 全局 fetch）
//
// 背景（2026-12-18 本地客户端 1.3.5 实测 + app.asar 静态分析）：2026-12 官方把每日积分领取
// 改成了新接口：旧 desktop/v1/login/points/grant 恒回 granted:false 且积分不涨（已弃用），
// 真正可领的状态看 setting_info.daily_point_claim.status === "claimable"；领取需两步：
//   POST /points/v2/daily-claim/prepare 拿 claim_token，过阿里云人机校验拿 captcha_param，
//   再 POST /points/v2/daily-claim { claim_token, captcha_param } → status === "claimed"。
//
// 本自测用 stub fetch 验证适配器 checkin 的契约：
//   T1 资格可领 → 无 captcha 时返回 needCaptcha:true 并带阿里云场景配置（不调旧 grant）
//   T2 带 captcha.verifyParam 时按 prepare → claim 顺序调用，成功映射 claimed/credit
//   T3 资格 status=claimed → 幂等成功 already:true，不调 prepare/claim
//   T4 claim 返回 1000204（已领取）→ 幂等成功 already:true
//   T5 401 → 凭证失效（不误报）
//   T6 配置契约：settingUrl / dailyClaimPrepareUrl / dailyClaimUrl 同域同通道
//   T7 旧 desktop grant 已弃用：可领时也不该再访问它
//
// 跑法（与其它自测一致）：
//   ELECTRON_RUN_AS_NODE=1 "node_modules/electron/dist/electron.exe" tools/proxy-raccoon-selftest.cjs
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert");

// 沙箱：绝不碰真实号池与真实配置
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "raccoon-selftest-"));
process.env.AGENTHUB_DATA_DIR = SANDBOX;
process.env.APPDATA = SANDBOX;
// 沙箱收尾：脚本末尾 process.exit() 不走 finally，挂 exit 钩子覆盖成功 / 失败 / exit() 全部退出路径；
// 先关 sqlite 句柄，否则 Windows 上 stats.db 被占用删不掉（EBUSY）
process.on("exit", () => {
  try {
    require("../electron/backend/proxy/store.cjs").close();
  } catch {
    /* 没加载 store 或已关 */
  }
  try {
    fs.rmSync(SANDBOX, { recursive: true, force: true });
  } catch {
    /* 清不掉不影响结论 */
  }
});

// ---- fetch stub：记录调用顺序 + 按路由返回 ----
const realFetch = global.fetch;
let stubRoutes = []; // [{ urlPart, method, status, body }]
let stubCalls = []; // [{ seq, url, method, headers }]
let stubSeq = 0;

function installStub() {
  stubSeq = 0;
  stubCalls = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    const method = String((opts && opts.method) || "GET").toUpperCase();
    stubCalls.push({ seq: ++stubSeq, url: u, method, headers: (opts && opts.headers) || {}, body: opts && typeof opts.body === "string" ? opts.body : "" });
    for (const r of stubRoutes) {
      if (r.method === method && u.includes(r.urlPart)) {
        return new Response(JSON.stringify(r.body), { status: r.status, headers: { "Content-Type": "application/json" } });
      }
    }
    return new Response(JSON.stringify({ code: -1, message: "stub 未匹配: " + method + " " + u }), { status: 404 });
  };
}
function callsOf(urlPart, method) {
  return stubCalls.filter((c) => c.url.includes(urlPart) && c.method === method);
}
const ok = (data) => ({ code: 0, message: "success", data });

let pass = 0;
let fail = 0;
const failures = [];
async function T(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail++;
    failures.push(`${name}: ${(e && e.message) || e}`);
    console.log(`FAIL  ${name}: ${(e && e.message) || e}`);
  }
}

(async () => {
  console.log("\n[1] 配置契约");
  const rules = require("../electron/backend/proxy/rules.cjs");
  const store = require("../electron/backend/proxy/store.cjs");
  const adapters = require("../electron/backend/proxy/adapters.cjs");
  rules.init();
  store.open();

  await T("T6a raccoon 配置含 settingUrl", () => {
    const c = adapters.get("raccoon").cfg();
    assert.ok(c.settingUrl && c.settingUrl.includes("/office/v3/setting_info"), "settingUrl 应指向 office/v3/setting_info，实际=" + c.settingUrl);
  });
  await T("T6b raccoon 配置含新每日领取端点", () => {
    const c = adapters.get("raccoon").cfg();
    assert.ok(c.dailyClaimPrepareUrl && c.dailyClaimPrepareUrl.includes("/points/v2/daily-claim/prepare"), "dailyClaimPrepareUrl 应指向 /points/v2/daily-claim/prepare，实际=" + c.dailyClaimPrepareUrl);
    assert.ok(c.dailyClaimUrl && c.dailyClaimUrl.includes("/points/v2/daily-claim"), "dailyClaimUrl 应指向 /points/v2/daily-claim，实际=" + c.dailyClaimUrl);
  });
  await T("T6c setting_info 与每日领取同源（同 Web 会话通道）", () => {
    const c = adapters.get("raccoon").cfg();
    assert.strictEqual(new URL(c.settingUrl).origin, new URL(c.dailyClaimPrepareUrl).origin, "必须同源");
    assert.strictEqual(new URL(c.settingUrl).origin, new URL(c.dailyClaimUrl).origin, "必须同源");
    assert.ok(c.settingUrl.includes("/api/web/"), "setting_info 走 Web 会话通道");
  });
  await T("T6e raccoon 配置含阿里云人机校验场景（官方同款 SceneId/prefix/region）", () => {
    const c = adapters.get("raccoon").cfg();
    assert.strictEqual(c.captchaSceneId, "1pkmy0x3", "SceneId 应为 1pkmy0x3");
    assert.strictEqual(c.captchaPrefix, "hk1r5l", "prefix 应为 hk1r5l");
    assert.strictEqual(c.captchaRegion, "cn", "region 应为 cn");
  });

  console.log("\n[2] checkin 新两步领取（stub fetch）");
  const acc = { id: "acc-1", uid: "uid-test", name: "T", channel: "raccoon", meta: {} };
  const secrets = { token: "dt-selftest", refreshToken: "drt-selftest" };
  const ad = adapters.get("raccoon");
  const SI_CLAIMABLE = ok({ available_points: 8627, daily_point_claim: { enabled: true, status: "claimable", points: 300, business_date_timestamp: 1797523200000 } });
  const SI_CLAIMED = ok({ available_points: 8927, daily_point_claim: { enabled: true, status: "claimed", points: 300, business_date_timestamp: 1797523200000 } });
  const PREP_OK = ok({ claim_token: "tok-selftest", business_date: "2026-12-18", points: 300 });
  const CLAIM_OK = ok({ status: "claimed", granted_points: 300, available_points: 8927 });

  await T("T1 可领且未带 captcha → 返回 needCaptcha 带阿里云场景，不调旧 grant", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim/prepare", method: "POST", status: 200, body: PREP_OK },
    ];
    installStub();
    const r = await ad.checkin(acc, secrets);
    assert.strictEqual(r.ok, false, "未过码时应 ok=false");
    assert.strictEqual(r.needCaptcha, true, "应返回 needCaptcha:true");
    assert.ok(r.captcha && r.captcha.sceneId === "1pkmy0x3", "captcha.sceneId 应为官方场景 1pkmy0x3");
    assert.strictEqual(r.captcha.prefix, "hk1r5l", "captcha.prefix 应为 hk1r5l");
    assert.strictEqual(r.captcha.verifyMode, "callback", "官方新版走 captchaVerifyCallback 回调模式");
    assert.strictEqual(callsOf("/desktop/v1/login/points/grant", "POST").length, 0, "旧 grant 不该再被调用");
    assert.strictEqual(callsOf("/points/v2/daily-claim/prepare", "POST").length, 1, "弹窗前先准备领取凭证");
    assert.strictEqual(r.claimToken, "tok-selftest");
  });

  await T("T2 带 captcha.verifyParam → prepare 先于 claim，成功映射 claimed/credit", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim/prepare", method: "POST", status: 200, body: PREP_OK },
      { urlPart: "/points/v2/daily-claim", method: "POST", status: 200, body: CLAIM_OK },
    ];
    installStub();
    const r = await ad.checkin(acc, secrets, { captcha: { verifyParam: '{"sceneId":"1pkmy0x3","certifyId":"cid"}' } });
    const prep = callsOf("/points/v2/daily-claim/prepare", "POST");
    const claim = stubCalls.filter((c) => c.method === "POST" && c.url.endsWith("/points/v2/daily-claim"));
    assert.strictEqual(prep.length, 1, "prepare 应恰好调用 1 次，实际 " + prep.length);
    assert.strictEqual(claim.length, 1, "claim 应恰好调用 1 次，实际 " + claim.length);
    assert.ok(prep[0].seq < claim[0].seq, "prepare 必须先于 claim");
    assert.ok(r.ok, "应 ok");
    assert.strictEqual(r.claimed, true);
    assert.strictEqual(r.credit, 300, "credit 应为 granted_points 300");
    assert.ok(/已领取每日积分/.test(r.message), "message 应为已领取每日积分，实际=" + r.message);
  });

  await T("T3 资格 status=claimed → 幂等成功，不调 prepare/claim", async () => {
    stubRoutes = [{ urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMED }];
    installStub();
    const r = await ad.checkin(acc, secrets);
    assert.ok(r.ok, "应 ok");
    assert.strictEqual(r.already, true, "already 应为 true");
    assert.strictEqual(callsOf("/points/v2/daily-claim/prepare", "POST").length, 0, "已领不该再 prepare");
    assert.strictEqual(callsOf("/points/v2/daily-claim", "POST").length, 0, "已领不该再 claim");
  });

  await T("T4 claim 返回 1000204（已领取）→ 幂等成功", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim/prepare", method: "POST", status: 200, body: PREP_OK },
      { urlPart: "/points/v2/daily-claim", method: "POST", status: 400, body: { code: 1000204, message: "already_claimed" } },
    ];
    installStub();
    const r = await ad.checkin(acc, secrets, { captcha: { verifyParam: "cap-param" } });
    assert.ok(r.ok, "1000204 应映射为幂等成功");
    assert.strictEqual(r.already, true);
  });

  await T("T5 401 → 凭证失效提示（不误报为已领取）", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim/prepare", method: "POST", status: 401, body: { code: 200003, message: "authorization_verify_error" } },
    ];
    installStub();
    const r = await ad.checkin(acc, secrets, { captcha: { verifyParam: "cap-param" } });
    assert.strictEqual(r.ok, false, "应 ok=false");
    assert.strictEqual(r.already, undefined, "401 不得映射成已领取");
    assert.ok(/凭证失效/.test(r.message), "应提示凭证失效，实际=" + r.message);
  });

  await T("T6d claim 请求带 Authorization、平台头与 captcha_param/claim_token", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim/prepare", method: "POST", status: 200, body: PREP_OK },
      { urlPart: "/points/v2/daily-claim", method: "POST", status: 200, body: CLAIM_OK },
    ];
    installStub();
    await ad.checkin(acc, secrets, { captcha: { verifyParam: "cap-param-xyz" } });
    const claimCall = stubCalls.find((c) => c.method === "POST" && c.url.endsWith("/points/v2/daily-claim"));
    assert.ok(claimCall, "应发起 claim 请求");
    const names = Object.keys(claimCall.headers || {}).map((k) => k.toLowerCase());
    assert.ok(names.includes("authorization"), "claim 应带 Authorization");
    assert.ok(names.includes("x-client-platform"), "claim 应带 X-Client-Platform");
    assert.strictEqual(claimCall.headers["X-Client-Name"], "raccoon-work", "claim 应带官方客户端名称");
    assert.strictEqual(claimCall.headers["X-Client-Version"], "1.3.6", "claim 应带官方桌面端版本");
    assert.ok(claimCall.body && claimCall.body.includes("cap-param-xyz") && claimCall.body.includes("tok-selftest"), "请求体应同时带 claim_token 与 captcha_param，实际=" + claimCall.body);
  });

  await T("T8 复用弹窗前的领取凭证，只提交一次领取", async () => {
    stubRoutes = [
      { urlPart: "/office/v3/setting_info", method: "GET", status: 200, body: SI_CLAIMABLE },
      { urlPart: "/points/v2/daily-claim", method: "POST", status: 200, body: CLAIM_OK },
    ];
    installStub();
    const r = await ad.checkin(acc, secrets, { claimToken: "prepared-before-captcha", captcha: { verifyParam: "verified-param" } });
    assert.strictEqual(r.claimed, true);
    assert.strictEqual(callsOf("/points/v2/daily-claim/prepare", "POST").length, 0);
    const claimCalls = stubCalls.filter((c) => c.url.endsWith("/points/v2/daily-claim"));
    assert.strictEqual(claimCalls.length, 1);
    assert.deepStrictEqual(JSON.parse(claimCalls[0].body), { claim_token: "prepared-before-captcha", captcha_param: "verified-param" });
  });

  await T("T9 小浣熊回调等待领取结果，ZCode 保留 success 路径", async () => {
    const vm = require("node:vm");
    const { EventEmitter } = require("node:events");
    async function openCaptcha(cfg, opts) {
      const ipcMain = new EventEmitter();
      const handlers = new Map();
      ipcMain.handle = (name, fn) => handlers.set(name, fn);
      ipcMain.removeHandler = (name) => handlers.delete(name);
      let win, sdkConfig;
      // 自动拖滑块的行为断言：记录主进程发出的鼠标事件，并模拟一个可拖动的滑块
      const inputEvents = [];
      const page = { console, setTimeout, clearTimeout, innerWidth: 440, __sliderX: 20 };
      page.window = page;
      page.getComputedStyle = () => ({ visibility: "visible", opacity: "1" });
      const nodes = new Map();
      page.document = {
        getElementById(id) {
          if (!nodes.has(id)) {
            const el = {
              textContent: "",
              className: "",
              focus() {},
              click() {
                this.clicked = (this.clicked || 0) + 1;
              },
            };
            if (id === "aliyunCaptcha-sliding-slider") {
              el.offsetWidth = 40;
              el.getBoundingClientRect = () => ({ x: page.__sliderX, y: 100, width: 40, height: 40 });
            } else if (id === "aliyunCaptcha-sliding-text-box") {
              el.offsetWidth = 300;
              el.getBoundingClientRect = () => ({ x: 20, y: 150, width: 300, height: 40 });
            }
            nodes.set(id, el);
          }
          return nodes.get(id);
        },
        createElement: () => ({ remove() {} }),
        head: {
          appendChild: (script) => {
            page.__aliyunConfigAtLoad = page.AliyunCaptchaConfig ? JSON.parse(JSON.stringify(page.AliyunCaptchaConfig)) : null;
            script.onload();
          },
        },
      };
      page.initAliyunCaptcha = (config) => {
        sdkConfig = config;
      };
      class BrowserWindow extends EventEmitter {
        constructor(options) {
          super();
          win = this;
          this.inputEvents = inputEvents;
          this.webContents = new EventEmitter();
          // 自动拖滑块：页面脚本在 mock DOM 上求值，鼠标事件记录后模拟滑块跟随
          this.webContents.executeJavaScript = async (code) => vm.runInNewContext(String(code), page);
          this.webContents.sendInputEvent = (ev) => {
            inputEvents.push({ ...ev, t: Date.now() });
            if (ev.type === "mouseMove" && Number(ev.buttons) === 1) {
              page.__sliderX = Math.max(20, Math.min(Number(ev.x) - 20, 280));
            } else if (ev.type === "mouseUp") {
              page.__rcVerifyDone = true;
            }
          };
          this.destroyed = false;
          this.shown = false;
          this.options = options || {};
        }
        isDestroyed() {
          return this.destroyed;
        }
        destroy() {
          this.destroyed = true;
          this.emit("closed");
        }
        show() {
          this.shown = true;
        }
        showInactive() {
          this.shownInactive = true;
        }
        setPosition(x, y) {
          this.position = [x, y];
        }
        setOpacity(v) {
          this.opacity = v;
        }
        setIgnoreMouseEvents(v) {
          this.ignoreMouse = v;
        }
        setSkipTaskbar(v) {
          this.skipTaskbar = v;
        }
        focus() {}
        async loadURL(url) {
          const html = decodeURIComponent(url.slice(url.indexOf(",") + 1));
          vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], page);
        }
      }
      const electron = {
        BrowserWindow,
        ipcMain,
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
        contextBridge: {
          exposeInMainWorld: (name, fn) => {
            page[name] = fn;
          },
        },
        ipcRenderer: {
          send: (name, ...args) => ipcMain.emit(name, { sender: win.webContents }, ...args),
          invoke: async (name, ...args) => {
            assert.ok(handlers.has(name), "异步验证码回调必须注册处理函数");
            return handlers.get(name)({ sender: win.webContents }, ...args);
          },
        },
      };
      const base = path.resolve(__dirname, "../electron/backend/proxy");
      const mod = { exports: {} };
      const req = (name) => (name === "electron" ? electron : name === "./platform/index.cjs" ? { isElectron: true } : require(name));
      vm.runInNewContext(fs.readFileSync(path.join(base, "zcodeCapturePreload.cjs"), "utf8"), { require: req });
      vm.runInNewContext(fs.readFileSync(path.join(base, "zcodeCapture.cjs"), "utf8"), { require: req, module: mod, __dirname: base, setTimeout, clearTimeout, console });
      const result = mod.exports.solveCaptcha(cfg, opts);
      await Promise.resolve();
      return { win, sdkConfig, result, handlers, nodes, page, inputEvents };
    }
    let finish,
      called = 0;
    const claimResult = { ok: true, claimed: true, credit: 300 };
    const current = await openCaptcha(
      { sceneId: "test", verifyMode: "callback", region: "cn", prefix: "hk1r5l" },
      {
        onVerify: async (param) => {
          called++;
          if (called === 1) {
            assert.strictEqual(param, "bad-param");
            return { ok: false, needCaptcha: true, message: "人机校验未通过，请重试" };
          }
          assert.strictEqual(param, "cap-test");
          return new Promise((resolve) => {
            finish = resolve;
          });
        },
      }
    );
    try {
      assert.strictEqual(current.sdkConfig.slideStyle.width, 320, "滑块宽度应对齐官方 320");
      assert.strictEqual(current.sdkConfig.slideStyle.height, 40, "滑块高度应对齐官方 40");
      assert.strictEqual(current.sdkConfig.rem, 1, "窗口宽度足够时 rem 应为 1");
      assert.strictEqual(typeof current.sdkConfig.onClose, "function", "应配置官方 onClose 回调");
      assert.deepStrictEqual(current.page.__aliyunConfigAtLoad, { region: "cn", prefix: "hk1r5l" }, "SDK 加载前应设置 AliyunCaptchaConfig");
      assert.deepStrictEqual(JSON.parse(JSON.stringify(await current.sdkConfig.captchaVerifyCallback("bad-param"))), { captchaResult: false, bizResult: false });
      current.sdkConfig.onBizResultCallback(false);
      assert.strictEqual(current.win.destroyed, false, "验证码未通过时应允许在当前窗口重试");
      let replied = false;
      const reply = current.sdkConfig.captchaVerifyCallback("cap-test").then((v) => {
        replied = true;
        return v;
      });
      await Promise.resolve();
      await Promise.resolve();
      assert.strictEqual(called, 2, "每次验证码回调都应提交领取");
      assert.strictEqual(replied, false, "服务器未回复前不能向 SDK 报成功");
      assert.strictEqual(current.win.destroyed, false);
      finish(claimResult);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(await reply)), { captchaResult: true, bizResult: true });
      assert.strictEqual(current.win.destroyed, false, "等 SDK 接收业务结果后才关窗");
      current.sdkConfig.onBizResultCallback(true);
      assert.deepStrictEqual((await current.result).claimResult, claimResult);
      assert.strictEqual(current.handlers.size, 0, "关窗后清理异步处理函数");
    } finally {
      current.win.destroy();
      await current.result;
    }
    const legacy = await openCaptcha({ sceneId: "zcode-test" });
    try {
      assert.strictEqual(legacy.sdkConfig.captchaVerifyCallback, undefined);
      legacy.sdkConfig.success("zcode-param");
      assert.strictEqual((await legacy.result).verifyParam, "zcode-param");
    } finally {
      legacy.win.destroy();
      await legacy.result;
    }
    const auto = await openCaptcha({ sceneId: "test", verifyMode: "callback" }, { auto: true, onVerify: async () => ({ ok: false, needCaptcha: true, message: "需要滑块" }) });
    try {
      auto.sdkConfig.getInstance({
        show() {
          throw new Error("回调模式不得强制显示滑块");
        },
      });
      assert.strictEqual(auto.nodes.get("cap-btn").clicked, 1, "应点击触发按钮让 SDK 自行决定是否弹滑块");
      assert.strictEqual(auto.win.shown, false, "自动模式不得显示验证窗口");
      assert.strictEqual(auto.win.options.show, false, "自动模式构造窗口时也必须隐藏");
      const reply = await auto.sdkConfig.captchaVerifyCallback("cap-test");
      assert.deepStrictEqual(JSON.parse(JSON.stringify(reply)), { captchaResult: false, bizResult: false });
      auto.sdkConfig.onBizResultCallback(false);
      const ar = await auto.result;
      assert.strictEqual(ar.ok, false);
      assert.strictEqual(ar.needCaptcha, true, "需要滑块时应如实返回 needCaptcha");
      assert.strictEqual(ar.skipped, true, "自动模式应及时收口并标记跳过");
    } finally {
      auto.win.destroy();
      await auto.result;
    }
    const autoOk = await openCaptcha({ sceneId: "test", verifyMode: "callback" }, { auto: true, onVerify: async () => ({ ok: true, claimed: true, credit: 300 }) });
    try {
      autoOk.sdkConfig.getInstance({
        show() {
          throw new Error("回调模式不得强制显示滑块");
        },
      });
      const reply = await autoOk.sdkConfig.captchaVerifyCallback("cap-ok");
      assert.deepStrictEqual(JSON.parse(JSON.stringify(reply)), { captchaResult: true, bizResult: true });
      autoOk.sdkConfig.onBizResultCallback(true);
      const okResult = await autoOk.result;
      assert.strictEqual(okResult.ok, true);
      assert.strictEqual(okResult.claimResult.claimed, true);
      assert.strictEqual(autoOk.win.shown, false, "无感通过时也不能显示验证窗口");
    } finally {
      autoOk.win.destroy();
      await autoOk.result;
    }
    const autoShow = await openCaptcha({ sceneId: "test", verifyMode: "callback" }, { auto: true, onVerify: async () => ({ ok: true }) });
    try {
      autoShow.sdkConfig.getInstance({
        show() {
          throw new Error("回调模式不得强制显示滑块");
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 1300));
      // 自动模式无感未过走自动拖：窗口留在屏内（屏外会丢鼠标事件）但完全透明、不抢焦点、跳过任务栏
      assert.strictEqual(autoShow.win.shown, false, "自动模式不得向用户显示验证窗口");
      assert.deepStrictEqual(autoShow.win.position, [8, 8], "自动拖窗口应留在屏内（屏外会丢鼠标事件）");
      assert.strictEqual(autoShow.win.opacity, 0, "自动拖窗口应完全透明，用户看不到");
      assert.strictEqual(autoShow.win.ignoreMouse, true, "自动拖窗口应忽略鼠标事件，不挡用户操作");
      assert.strictEqual(autoShow.win.skipTaskbar, true, "自动拖窗口应跳过任务栏");
    } finally {
      autoShow.win.destroy();
      await autoShow.result;
    }

    // 自动拖滑块的轨迹：加速-巡航-减速 + 末端过冲回拉 + 按下/松手停顿
    const autoDrag = await openCaptcha({ sceneId: "drag-test", verifyMode: "callback" }, { auto: true });
    try {
      autoDrag.sdkConfig.getInstance({ show() {} });
      for (let i = 0; i < 80 && !autoDrag.inputEvents.some((e) => e.type === "mouseUp"); i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const evs = autoDrag.inputEvents;
      const down = evs.find((e) => e.type === "mouseDown");
      const up = evs.find((e) => e.type === "mouseUp");
      const moves = evs.filter((e) => e.type === "mouseMove" && Number(e.buttons) === 1);
      assert.ok(down, "自动拖应发出按下事件");
      assert.ok(up, "自动拖应发出松手事件");
      assert.ok(moves.length >= 48, "拖动过程应有足够多的轨迹点，实际=" + moves.length);
      assert.ok(moves[0].t - down.t >= 40, "按下后应停顿再拖动");
      assert.ok(up.t - moves[moves.length - 1].t >= 90, "松手前应停顿");
      const xs = moves.map((e) => Number(e.x));
      const peak = Math.max(...xs);
      const peakIdx = xs.indexOf(peak);
      for (let i = 1; i <= peakIdx; i++) assert.ok(xs[i] >= xs[i - 1], `拖动主段应单调向右（第 ${i} 点 ${xs[i]} < ${xs[i - 1]}）`);
      for (let i = peakIdx + 1; i < xs.length; i++) assert.ok(xs[i] <= xs[i - 1], `过冲后应回拉（第 ${i} 点 ${xs[i]} > ${xs[i - 1]}）`);
      // 鼠标终点 = 滑块中心对齐轨道右缘（20 + 300 - 20 = 300），过冲仅 1~3px，绝不把滑块顶出轨道
      assert.ok(peak > 300 && peak <= 303, "末端应略微过冲后回拉到轨道右缘，实际峰值=" + peak);
      assert.ok(xs[xs.length - 1] >= 300 && xs[xs.length - 1] <= 303, "回拉后应停在轨道终点，实际=" + xs[xs.length - 1]);
    } finally {
      autoDrag.win.destroy();
      await autoDrag.result;
    }
  });

  await T("T10 ZCode success 返回验证码参数后继续完成领取", async () => {
    const proxy = require("../electron/backend/proxy/index.cjs");
    const calls = [];
    const account = { id: "zcode-1", channel: "zcode" };
    const secrets = { token: "zcode-token" };
    const initial = { planId: "weekend", captcha: { sceneId: "zcode-scene", region: "cn" } };
    const ad = {
      checkin: async (acc, sec, opts) => {
        calls.push({ acc, sec, opts });
        return { ok: true, claimed: true };
      },
    };

    const result = await proxy.completeCheckinCaptcha({
      ad,
      account,
      secrets,
      initial,
      captchaResult: { ok: true, verifyParam: "zcode-param", region: "cn" },
    });

    assert.deepStrictEqual(result, { ok: true, claimed: true });
    assert.strictEqual(calls.length, 1, "ZCode 验证成功后应继续调用一次 checkin");
    assert.deepStrictEqual(calls[0].opts, {
      captcha: { verifyParam: "zcode-param", region: "cn", sceneId: "zcode-scene" },
      planId: "weekend",
      claimToken: undefined,
    });
  });

  await T("T11 一键签到先自动后人手动、单账号直接手动、自动 tick 不弹窗", async () => {
    const proxy = require("../electron/backend/proxy/index.cjs");
    const initial = { claimToken: "ct-1", captcha: { sceneId: "scene-1", region: "cn", verifyMode: "callback" } };
    const mk = (outcomes) => {
      const seen = [];
      const onVerify = async (vp) => {
        assert.strictEqual(vp, "vp-ok", "过码后应带 verifyParam 重调 checkin");
        return { ok: true, claimed: true, credit: 300, message: "已领取每日积分（+300）" };
      };
      const solve = async (cfg, opts) => {
        seen.push(!!(opts && opts.auto) ? "auto" : "manual");
        const o = outcomes.shift() || { ok: false, needCaptcha: true, message: "未通过" };
        if (o.ok) {
          // 自动/手动过码后按真实流程拿 verifyParam 重调 checkin
          const claim = o.param ? await opts.onVerify(o.param) : undefined;
          return { ok: true, verifyParam: o.param || "", region: "cn", claimResult: claim };
        }
        return o;
      };
      return { seen, solve, onVerify };
    };

    // ① 一键签到：自动一次通过 → 不弹手动窗
    const one = mk([{ ok: true, param: "vp-ok" }]);
    const r1 = await proxy.solveCheckinCaptcha({ account: {}, secrets: {}, initial, autoFirst: true, onVerify: one.onVerify, solveCaptcha: one.solve });
    assert.strictEqual(r1.ok, true);
    assert.deepStrictEqual(one.seen, ["auto"], "自动通过后不应再弹手动窗");

    // ② 一键签到：自动没过（needCaptcha）→ 回退手动弹窗并成功
    const two = mk([
      { ok: false, needCaptcha: true, skipped: true, message: "自动人机校验未通过" },
      { ok: true, param: "vp-ok" },
    ]);
    const r2 = await proxy.solveCheckinCaptcha({ account: {}, secrets: {}, initial, autoFirst: true, onVerify: two.onVerify, solveCaptcha: two.solve });
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(two.seen, ["auto", "manual"], "自动失败后应回退一次手动弹窗");

    // ③ 单账号签到（interactive）：直接手动弹窗，不先跑自动
    const three = mk([{ ok: true, param: "vp-ok" }]);
    const r3 = await proxy.solveCheckinCaptcha({ account: {}, secrets: {}, initial, interactive: true, onVerify: three.onVerify, solveCaptcha: three.solve });
    assert.strictEqual(r3.ok, true);
    assert.deepStrictEqual(three.seen, ["manual"], "单账号签到应直接走手动弹窗");

    // ④ 自动 tick（非 interactive、非 autoFirst）：只跑自动，失败标 skipped 不弹窗
    const four = mk([{ ok: false, needCaptcha: true, skipped: true, message: "自动人机校验未通过" }]);
    const r4 = await proxy.solveCheckinCaptcha({ account: {}, secrets: {}, initial, onVerify: four.onVerify, solveCaptcha: four.solve });
    assert.strictEqual(r4.ok, false);
    assert.strictEqual(r4.needCaptcha, true);
    assert.strictEqual(r4.skipped, true);
    assert.deepStrictEqual(four.seen, ["auto"], "自动 tick 不得弹手动窗");

    // ⑤ 一键签到：自动阶段遇到非人机类业务错误（needCaptcha=false）→ 不再回退弹窗
    const five = mk([{ ok: false, needCaptcha: false, message: "积分领取处理中，请稍后重试" }]);
    const r5 = await proxy.solveCheckinCaptcha({ account: {}, secrets: {}, initial, autoFirst: true, onVerify: five.onVerify, solveCaptcha: five.solve });
    assert.strictEqual(r5.ok, false);
    assert.ok(/积分领取处理中/.test(r5.message), "业务错误原因应保留，实际=" + r5.message);
    assert.deepStrictEqual(five.seen, ["auto"], "非人机类错误不应再弹手动窗");
  });

  // ===== 思考参数归一（issue #78）：上游对 GLM 系发 off 直接 400（真实流水实证）=====
  console.log("\n[2] 思考参数归一（GLM 系）");
  const raccoonAd = adapters.get("raccoon");
  const rBody = (model, extra) => raccoonAd.rewriteBody(model, { model, messages: [{ role: "user", content: "hi" }], ...extra });

  await T("T7a GLM 系：reasoning_effort=off + thinking.disabled → 归一成官方 low，并摘掉 thinking", () => {
    const out = rBody("sn-glm-5-3-flash", { reasoning_effort: "off", thinking: { type: "disabled" } });
    assert.strictEqual(out.reasoning_effort, "low", "off 必须译成官方 low（关思考的最低调），实际=" + out.reasoning_effort);
    assert.ok(!("thinking" in out), "GLM 分支不得再带 thinking 字段");
    assert.ok(!("enable_thinking" in out), "GLM 分支不得再带 enable_thinking 字段");
  });

  await T("T7b GLM 系：high / max 原样保留，开启类取值归一到 high", () => {
    assert.strictEqual(rBody("sn-glm-5-3-flash", { reasoning_effort: "high" }).reasoning_effort, "high");
    assert.strictEqual(rBody("sn-glm-5-3-flash", { reasoning_effort: "max" }).reasoning_effort, "max");
    assert.strictEqual(rBody("sn-glm-5-3-flash", { reasoning_effort: "on" }).reasoning_effort, "high", "未知/开启类取值按官方开思考档归一");
    // 客户端发别名（glm-5.3）也要命中：归一跑在 mapModel 之后的 id 上
    assert.strictEqual(rBody("glm-5.3", { reasoning_effort: "off" }).reasoning_effort, "low");
  });

  await T("T7c 非 GLM 模型：思考相关字段逐字节不变（别替其它家族做决定）", () => {
    const out = rBody("raccoon-chat-ml-5-5", { reasoning_effort: "off", thinking: { type: "disabled" }, enable_thinking: false, temperature: 0.3 });
    assert.strictEqual(out.reasoning_effort, "off", "非 GLM 模型不得改 reasoning_effort");
    assert.deepStrictEqual(out.thinking, { type: "disabled" }, "非 GLM 模型不得摘 thinking");
    assert.strictEqual(out.enable_thinking, false, "非 GLM 模型不得摘 enable_thinking");
    assert.strictEqual(out.temperature, 0.3, "其它标准字段原样透传");
  });

  // 恢复真实 fetch
  global.fetch = realFetch;
  stubRoutes = [];
  stubCalls = [];

  console.log(`\n════ 汇总: 通过 ${pass}  失败 ${fail} ════`);
  if (failures.length) {
    console.log(failures.map((f) => "  ✗ " + f).join("\n"));
    process.exitCode = 1;
  } else {
    console.log("[OK] 全部通过");
  }
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
