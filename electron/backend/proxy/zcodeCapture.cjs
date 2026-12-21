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
// 反代网关 · ZCode 领取奖励的人机校验（阿里云无痕验证码 V3 · 官方 SDK 实跑）
//
// 设计立场（三案评审裁决）：不实现无头自动求解（happy-dom/jsdom 指纹对抗是灰色地带，
// 一旦被阿里风控标记即整池失效，且 2500+ 行高维护代码）。领取奖励是低频操作，
// 走「内嵌沙箱 BrowserWindow 跑阿里云官方 SDK」：无感验证优先，8s 不过转交互式弹窗。
// 事实基线：官方客户端 captcha 实现（initAliyunCaptcha /
// startTracelessVerification / success(captchaVerifyParam) 流程逐行对齐）。
//
// 托底设计（卡顿审查 R1）：这个窗口等待的是「外部网络 + 用户操作」两类不可控事件，
// 任何一环挂起都不能让 solveCaptcha 的 Promise 永不 settle（渲染端 busy 会随之永久卡死）：
//   ① 页面内 SDK 脚本 15s 加载超时 —— o.alicdn.com 挂起/被劫持时按失败收口；
//   ② 主进程总体看门狗 —— 手动 120s（用户放着窗口不管 / SDK 回调全丢时强制失败关窗），
//      自动 60s（无人值守，没人等窗口，卡住只让后面的账号白等）；
//   ③ render-process-gone / unresponsive —— 沙箱页崩溃或死循环时立刻失败。
"use strict";
const platform = require("./platform/index.cjs");

// 同一时刻只允许一个验证窗（多账号连跑领取时排队，互不取消）
let pending = null;

/** SDK 脚本加载超时（页面内）：o.alicdn.com 网络挂起时 script.onload/onerror 可能永不触发 */
const SDK_LOAD_TIMEOUT_MS = 15000;
/** 总体看门狗（主进程）：从开窗到收参的最大时长，覆盖用户手动过码的操作时间 */
const SOLVE_WATCHDOG_MS = 120000;
/** 自动模式看门狗：无人值守，没人等窗口，卡住只让后面的账号白等 */
const AUTO_SOLVE_WATCHDOG_MS = 60000;
/** 自动拖滑块最多尝试次数（每次失败点刷新换一题） */
const DRAG_MAX_ATTEMPTS = 3;

/** 内联 <script> 插值用：JSON.stringify 不转义 /，上游 captcha 配置若含 </script>
 *  会终止脚本元素在页内执行任意 JS——`<` 统一转 \u003c（值语义不变） */
function jsStr(v) {
  return JSON.stringify(v == null ? "" : v).replace(/</g, "\\u003c");
}

/** 验证窗页面（内联 HTML：加载阿里云官方 SDK，无感优先、超时或失败转交互式）
 *  verifyMode=callback：给需要 captchaVerifyCallback 的渠道用（小浣熊每日积分领取来自
 *  官方客户端 1.3.5 的 popup 滑块，success 回调在此模式下不会被 SDK 调用） */
function captchaHtml(sceneId, region, prefix, opts) {
  const o = opts || {};
  const verifyMode = String(o.verifyMode || "success");
  const title = String(o.windowTitle || "人机校验");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>${title}</title>
<style>
  html,body{margin:0;background:#0f172a;color:#e2e8f0;font-family:system-ui,"PingFang SC","Microsoft YaHei UI",sans-serif;user-select:none}
  .wrap{display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:14px;padding:24px;box-sizing:border-box}
  .icon-wrap{display:flex;align-items:center;justify-content:center;width:44px;height:44px;border-radius:12px;background:rgba(59,130,246,0.12);border:1px solid rgba(59,130,246,0.25)}
  .dot{width:12px;height:12px;border-radius:50%;background:#38bdf8;animation:pulse 1.2s infinite}
  .dot.ok{background:#22c55e}.dot.err{background:#ef4444}
  @keyframes pulse{50%{opacity:.35}}
  .cap-card{display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center}
  #cap-status{font-size:14px;font-weight:500;color:#f8fafc}
  #cap-detail{font-size:12px;color:#94a3b8;max-width:320px;word-break:break-all;line-height:1.5}
  #cap-btn{margin-top:6px;padding:9px 24px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:13px;font-weight:500;cursor:pointer;box-shadow:0 4px 12px rgba(37,99,235,0.3);transition:all .2s}
  #cap-btn:hover{background:#1d4ed8}
  #cap-btn[hidden]{display:none}
</style></head><body><div class="wrap">
<div class="icon-wrap"><div class="dot" id="cap-dot"></div></div>
<div class="cap-card">
  <div id="cap-status">正在准备人机校验…</div>
  <div id="cap-detail">请在弹出的阿里云验证码界面完成验证</div>
</div>
<div id="cap-holder"></div>
<button id="cap-btn">点击完成验证</button>
</div>
<script>
  var SDK_URL = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js";
  var SDK_LOAD_TIMEOUT_MS = ${SDK_LOAD_TIMEOUT_MS};
  var VERIFY_MODE = ${jsStr(verifyMode)};
  var $dot = document.getElementById("cap-dot"), $status = document.getElementById("cap-status"),
      $detail = document.getElementById("cap-detail"), $btn = document.getElementById("cap-btn");
  function status(t, tone){ $status.textContent = t; $dot.className = "dot" + (tone === "ok" ? " ok" : tone === "err" ? " err" : ""); }
  function detail(t){ $detail.textContent = t || ""; }
  var submitted = false, timer = 0;
  function submitParam(param){
    if (submitted || !param) return;
    submitted = true;
    window.__rcVerifyDone = true;
    clearTimeout(timer);
    status("校验通过，正在完成领取…", "ok");
    detail("验证码核销完成，窗口即将自动关闭");
    window.__zcodeCaptchaSubmit(String(param));
  }
  function interactive(why){
    clearTimeout(timer);
    status("请点击下方按钮完成验证");
    detail("无感验证未通过或需交互确认");
    $btn.hidden = false;
    $btn.focus();
    if (why && typeof why === "string") detail(String(why).slice(0, 120));
  }
  function fail(msg){ status(msg, "err"); detail("可关闭本窗口后重新点击重试"); window.__zcodeCaptchaFail(msg); }
  function loadSdk(){
    return new Promise(function(resolve, reject){
      var settled = false;
      var timeout = setTimeout(function(){
        if (settled) return;
        settled = true;
        s.onload = s.onerror = null;
        try { s.remove(); } catch (e) {}
        reject(new Error("验证码 SDK 加载超时（" + Math.round(SDK_LOAD_TIMEOUT_MS / 1000) + "s）：请检查网络（o.alicdn.com 需可达）后重试"));
      }, SDK_LOAD_TIMEOUT_MS);
      var s = document.createElement("script");
      s.src = SDK_URL;
      s.async = true;
      s.onload = function(){ if (settled) return; settled = true; clearTimeout(timeout); resolve(); };
      s.onerror = function(){ if (settled) return; settled = true; clearTimeout(timeout); reject(new Error("验证码 SDK 加载失败（请检查网络后重试）")); };
      document.head.appendChild(s);
    });
  }
  // 官方客户端在加载 SDK 脚本之前就设置 AliyunCaptchaConfig；SDK 加载时会读取它。
  // 放到 loadSdk().then 里设置太晚，SDK 可能已按默认配置初始化，容易一直要求滑块。
  if (!window.AliyunCaptchaConfig) {
    window.AliyunCaptchaConfig = { region: ${jsStr(region || "")}, prefix: ${jsStr(prefix || "")} };
  }
  loadSdk().then(function(){
    status("正在进行人机校验…");
    var config = {
      SceneId: ${jsStr(sceneId || "")},
      mode: "popup",
      language: "cn",
      showErrorTip: false,
      slideStyle: { width: 320, height: 40 },
      rem: Math.min(1, (window.innerWidth - 32) / 320),
      element: "#cap-holder",
      button: "#cap-btn",
      getInstance: function(instance){
        if (VERIFY_MODE === "callback") {
          /* 与官方客户端一致：点击触发按钮，由阿里云 SDK 自行决定无感通过或弹出滑块；
           不调用 instance.show() 强制显示滑块，否则会把可无感通过的请求变成人工验证 */
          try { $btn.click(); } catch (e) {}
          timer = setTimeout(function(){ interactive(); }, 4000);
          return;
        }
        if (instance && typeof instance.startTracelessVerification === "function") {
          instance.startTracelessVerification();
          timer = setTimeout(function(){ interactive(); }, 4000);
        } else { interactive(); }
      },
      /* 仅 callback 模式才挂 captchaVerifyCallback（SDK 一旦见到它就走该模式、不再走 success，
       会让 zcode 的 success 路径拿不到参数）；success 模式保持原样 */
      success: function(param){ if (VERIFY_MODE !== "callback") submitParam(typeof param === "string" ? param : (param && param.captchaVerifyParam)); },
      fail: function(p){ interactive(p); },
      onError: function(p){ interactive(p); },
      onClose: function(reason){
        if (!reason || reason === "userDismiss") {
          try { window.__zcodeCaptchaFail("已取消人机校验"); } catch (e) {}
        }
      }
    };
    if (VERIFY_MODE === "callback") {
      config.captchaVerifyCallback = function(param){
        var p = typeof param === "string" ? param : (param && JSON.stringify(param));
        return window.__zcodeCaptchaVerify(p || "").then(function(res){
          if (res && res.captchaResult) window.__rcVerifyDone = true;
          return res;
        });
      };
      config.onBizResultCallback = function(){ window.__zcodeCaptchaBizResult(); };
    }
    window.initAliyunCaptcha(config);
  }).catch(function(e){ fail(e && e.message || "验证码 SDK 初始化失败"); });
</script></body></html>`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.random() * (max - min);

/** 拖动速度曲线：加速 20% → 巡航 55% → 减速 25%，返回 steps 个 0..1 的归一化位移 */
function dragProfile(steps) {
  const speeds = [];
  let sum = 0;
  for (let i = 1; i <= steps; i++) {
    const p = i / steps;
    let speed;
    if (p < 0.2) speed = 0.35 + 0.65 * (p / 0.2);
    else if (p < 0.75) speed = 1;
    else speed = Math.max(0.12, 1 - 0.88 * ((p - 0.75) / 0.25));
    speeds.push(speed);
    sum += speed;
  }
  let acc = 0;
  return speeds.map((s) => (acc += s / sum));
}

/** 验证码相关日志：日志本身失败不影响校验主流程 */
function captchaLog(stage, detail) {
  try {
    platform.log("log", "[captcha] " + stage, detail);
  } catch {
    /* 日志失败不影响校验 */
  }
}

/**
 * 自动拖滑块（仅 sandbox 空白页里的阿里云滑块）：主进程直接发送可信鼠标事件，
 * 走原生输入管线（isTrusted），不依赖被 contextIsolation 隔离的页面脚本。
 * 成功由 SDK 的 captchaVerifyCallback 触发 onVerify 完成领取，这里只负责把滑块拖到终点。
 *
 * 拖动节奏按真人习惯做：按下后短暂停顿 → 加速 → 中段巡航 → 末端减速 → 过冲再回拉 →
 * 松手前停顿。步数、每步间隔、过冲距离都带随机，避免轨迹过于规整被风控判成脚本。
 */
async function autoDragSlider(wc) {
  const log = captchaLog;
  const readState = async () => {
    try {
      return await wc.executeJavaScript(
        `(() => {
          const s = document.getElementById("aliyunCaptcha-sliding-slider");
          const t = document.getElementById("aliyunCaptcha-sliding-text-box");
          const r = document.getElementById("aliyunCaptcha-sliding-refresh");
          const vis = (el) => {
            if (!el || el.offsetWidth <= 0) return false;
            const cs = getComputedStyle(el);
            return cs.visibility !== "hidden" && Number(cs.opacity) > 0.05;
          };
          const inside = window.__rcVerifyDone === true;
          if (!s || !t) return { inside, slider: false, refresh: false };
          const a = s.getBoundingClientRect(), b = t.getBoundingClientRect();
          return {
            inside,
            slider: vis(s),
            refresh: vis(r),
            sx: a.x + a.width / 2, sy: a.y + a.height / 2,
            sxNow: a.x, trackX: b.x,
            /* 鼠标终点 = 滑块中心对齐轨道右缘（b.x + b.width - 滑块半宽）；写 b.x + b.width + 8 会多拖出
              约 28px（超出轨道右缘），阿里云会判定拖动无效并把滑块弹回起点 */
            ex: b.x + b.width - a.width / 2, vw: window.innerWidth
          };
        })()`,
        true
      );
    } catch {
      return null;
    }
  };
  const mv = (x, y, buttons) => {
    try {
      wc.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y), button: "left", buttons: buttons === undefined ? 0 : buttons });
    } catch {
      /* 忽略 */
    }
  };
  const down = (x, y) => {
    try {
      wc.sendInputEvent({ type: "mouseDown", x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1, buttons: 1 });
    } catch {
      /* 忽略 */
    }
  };
  const up = (x, y) => {
    try {
      wc.sendInputEvent({ type: "mouseUp", x: Math.round(x), y: Math.round(y), button: "left", clickCount: 1, buttons: 0 });
    } catch {
      /* 忽略 */
    }
  };
  // 等滑块出现（无感验证若直接通过则 __rcVerifyDone 会置位）
  let st = null;
  for (let i = 0; i < 100; i++) {
    st = await readState();
    if (!st || st.inside) return true; // 已通过 → 交给回调收口
    if (st.slider) break;
    await sleep(150);
  }
  if (!st || !st.slider) {
    log("未找到滑块", { reason: "滑块未出现" });
    return false;
  }
  // 等弹窗动画稳定：滑块位置连续两次一致才动手，避免抓到还在移动的滑块
  for (let i = 0; i < 20; i++) {
    const before = st.sxNow;
    await sleep(jitter(120, 220));
    st = await readState();
    if (!st || !st.slider || st.inside) return true;
    if (Math.abs(st.sxNow - before) < 1.5) break;
  }
  for (let drag = 1; drag <= DRAG_MAX_ATTEMPTS; drag++) {
    st = await readState();
    if (!st || st.inside) return true;
    if (drag > 1) {
      if (st.refresh) {
        log("点击刷新换一题", { attempt: drag });
        try {
          wc.executeJavaScript(`document.getElementById("aliyunCaptcha-sliding-refresh")?.click()`, true);
        } catch {
          /* 忽略 */
        }
        await sleep(jitter(500, 900));
      } else {
        // 新版 SDK 的弹窗 DOM 没有 refresh 元素：失败后滑块自己弹回起点，直接再拖一次
        log("等滑块复位后重试", { attempt: drag });
      }
      // 等滑块重新出现并回到起点（复位）稳定，别抓到还在移动/还在回弹的滑块
      let ready = false;
      for (let i = 0; i < 40; i++) {
        st = await readState();
        if (!st || st.inside) return true;
        if (st.slider && st.sxNow <= st.trackX + 2) {
          ready = true;
          break;
        }
        await sleep(150);
      }
      if (!ready) {
        log("重试中止", { attempt: drag, reason: "滑块未复位" });
        return false;
      }
      const before = st.sxNow;
      for (let i = 0; i < 15; i++) {
        await sleep(jitter(100, 180));
        st = await readState();
        if (!st || !st.slider) return true;
        if (Math.abs(st.sxNow - before) < 1.5 && st.sxNow <= st.trackX + 2) break;
      }
    }
    const { sx, sy, ex: rawEx, vw } = st;
    const ex = Math.min(rawEx, vw - 3);
    // 过冲最多 3px（滑块到顶后鼠标略冲出去一点再回拉到对齐点，不把滑块顶出轨道）
    const overshoot = jitter(1, 3);
    const target = ex + overshoot;
    // 先移到滑块左侧，再回到滑块中心——真人不会瞬移到按下点
    mv(sx - jitter(20, 55), sy + jitter(-5, 5), 0);
    await sleep(jitter(120, 260));
    mv(sx, sy, 0);
    await sleep(jitter(80, 160));
    down(sx, sy);
    await sleep(jitter(50, 150)); // 按下后停顿：真人按下去会先「抓住」再动
    const steps = Math.round(jitter(48, 80));
    const profile = dragProfile(steps);
    for (let i = 0; i < steps; i++) {
      const p = profile[i];
      const x = sx + (target - sx) * p;
      const y = sy + Math.sin(p * Math.PI * 3) * 0.8 + jitter(-0.35, 0.35);
      mv(x, y, 1);
      await sleep(10 + Math.random() * 16 + p * 10);
    }
    // 过冲后回拉：真人拖到头常会冲过一点再退回
    const back = Math.round(jitter(2, 4));
    for (let i = 1; i <= back; i++) {
      mv(target - (target - ex) * (i / back), sy + jitter(-0.4, 0.4), 1);
      await sleep(jitter(18, 34));
    }
    await sleep(jitter(100, 300)); // 松手前停顿
    up(ex, sy);
    log("拖动完成", { attempt: drag, steps, overshoot: Number(overshoot.toFixed(1)) });
    // 等这次拖动的结果：成功置 __rcVerifyDone；滑块回到起点 = 失败，立刻重试，不等满
    let reset = false;
    for (let i = 0; i < 60; i++) {
      const cur = await readState();
      if (!cur || cur.inside) {
        log("验证通过", { attempt: drag });
        return true;
      }
      if (cur.slider === false) {
        log("滑块消失", { attempt: drag });
        return true; // 验证完成或失败重载，交给 SDK 回调/页面收口
      }
      if (i >= 10 && cur.slider && cur.sxNow <= cur.trackX + 4) {
        reset = true;
        break;
      }
      await sleep(120);
    }
    if (reset) log("拖动未通过", { attempt: drag, reason: "滑块回到起点" });
    else log("拖动未通过", { attempt: drag, reason: "等待超时" });
  }
  log("自动拖滑块结束", { result: "未通过", attempts: DRAG_MAX_ATTEMPTS });
  return false;
}

/**
 * 跑一次人机校验，拿 captchaVerifyParam。
 * 无论窗口内部发生什么（网络挂起/用户不管/页面崩溃），保证在看门狗内 settle
 * （手动 120s / 自动 60s）。
 * @param {{sceneId:string, region?:string, prefix?:string}} cfg 上游 client/configs 下发的 captcha 段
 * @param {{forceShow?:boolean, auto?:boolean, onVerify?:(verifyParam:string)=>Promise<object>}} [opts]
 * @returns {Promise<{ok:true, verifyParam:string, region:string, claimResult?:object} | {ok:false, needCaptcha?:boolean, claimResult?:object, message:string}>}
 */
function solveCaptcha(cfg, opts) {
  if (!cfg || !cfg.sceneId) return Promise.resolve({ ok: false, message: "验证码配置缺失（sceneId 为空）" });
  // 无图形环境不假装能过人机校验：交回 needCaptcha，由调用方如实标记人工
  if (!platform.isElectron) {
    return Promise.resolve({ ok: false, needCaptcha: true, message: "无图形环境无法过人机校验；请在桌面版号池页手动领取，再用「导出选中账号」的凭据 JSON 导入到容器" });
  }
  // electron API 只在桌面路径可达（上方守卫已拦截 headless），惰性 require 让本文件在容器内可安全加载
  const { BrowserWindow, ipcMain, screen } = require("electron");
  if (pending) {
    return pending.then(
      () => solveCaptcha(cfg, opts),
      () => solveCaptcha(cfg, opts)
    ); // 排队：前一个结束后接着跑
  }
  const auto = !!(opts && opts.auto);
  const forceShow = !auto && !!(opts && opts.forceShow);
  const run = new Promise((resolve) => {
    const verifyMode = String((cfg && cfg.verifyMode) || "success");
    const winTitle = "人机校验";
    const win = new BrowserWindow({
      width: 440,
      height: 380,
      show: forceShow,
      center: true,
      resizable: false,
      maximizable: false,
      alwaysOnTop: forceShow,
      autoHideMenuBar: true,
      title: winTitle,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: require("path").join(__dirname, "zcodeCapturePreload.cjs"),
      },
    });
    if (forceShow) {
      try {
        win.focus();
      } catch {
        /* 忽略 */
      }
    }
    let settled = false;
    // 具名 handler：done() 只摘自己注册的监听，不误删别处注册的同频道监听
    let onSubmit = null;
    let onFail = null;
    let onVerify = null;
    let onBizResult = null;
    let claimResult = null;
    let verifyPending = null;
    // 全部定时器统一挂在这里，done() 一处清干净，任何收口路径都不会留悬挂定时器
    let showTimer = null;
    let watchdog = null;
    const log = captchaLog;
    const done = (result) => {
      if (settled) return;
      settled = true;
      if (showTimer) clearTimeout(showTimer);
      if (watchdog) clearTimeout(watchdog);
      try {
        if (onSubmit) ipcMain.removeListener("zcode-captcha-submit", onSubmit);
        if (onFail) ipcMain.removeListener("zcode-captcha-fail", onFail);
        if (onBizResult) ipcMain.removeListener("zcode-captcha-biz-result", onBizResult);
        if (onVerify) ipcMain.removeHandler("zcode-captcha-verify");
        onSubmit = onFail = onVerify = onBizResult = null;
      } catch {
        /* 通道可能已随窗口关闭 */
      }
      try {
        if (!win.isDestroyed()) win.destroy();
      } catch {
        /* 已关 */
      }
      resolve(result);
    };
    // 总体看门狗：等的是外部网络 + 用户操作，两者都不可控——超时强制失败关窗，
    // 保证调用方（过码按钮 / 签到二段流）的 await 必然 settle
    watchdog = setTimeout(
      () => {
        if (auto) {
          log("自动校验超时", { ms: AUTO_SOLVE_WATCHDOG_MS });
          done({ ok: false, needCaptcha: true, skipped: true, message: "自动人机校验未通过：需要人工完成滑块验证" });
          return;
        }
        done({ ok: false, message: `人机校验超时（${Math.round(SOLVE_WATCHDOG_MS / 1000)}s 未完成），窗口已自动关闭，请重试` });
      },
      auto ? AUTO_SOLVE_WATCHDOG_MS : SOLVE_WATCHDOG_MS
    );
    // 非强制显示时，先等 1.2s 尝试无感验证；自动模式改走「屏内透明窗口自动拖滑块」，
    // 手动模式才显示窗口让用户亲自拖
    if (!forceShow) {
      showTimer = setTimeout(() => {
        if (settled || win.isDestroyed()) return;
        if (auto) {
          // 自动拖：必须留在屏幕内——窗口被移到屏外时 Chromium 判定页面 hidden，会直接丢弃
          // sendInputEvent 的鼠标事件（滑块纹丝不动）。改为屏内 + 完全透明 + 不抢焦点 + 忽略鼠标，
          // 用户看不到也点不到，但页面可见、事件正常派发
          try {
            const wa = screen.getPrimaryDisplay().workArea;
            win.setPosition(wa.x + 8, wa.y + 8);
            win.setOpacity(0);
            win.setIgnoreMouseEvents(true);
            win.showInactive();
            win.setSkipTaskbar(true);
          } catch {
            /* 忽略 */
          }
          log("自动拖滑块开始", { sceneId: String(cfg.sceneId || "") });
          autoDragSlider(win.webContents)
            .then((passed) => {
              // 拖完仍未通过（多次失败/滑块消失却无回调）：已明确过人机校验失败，不必等满 60s 看门狗
              if (passed) return;
              log("自动拖滑块未通过", { sceneId: String(cfg.sceneId || "") });
              done({ ok: false, needCaptcha: true, skipped: true, message: "自动人机校验未通过：需要人工完成滑块验证" });
            })
            .catch((e) => {
              log("自动拖滑块异常", { message: String((e && e.message) || e) });
              done({ ok: false, needCaptcha: true, skipped: true, message: "自动人机校验未通过：需要人工完成滑块验证" });
            });
        } else {
          try {
            win.show();
            win.focus();
          } catch {
            /* 已关 */
          }
        }
      }, 1200);
    }
    onSubmit = (_e, param) => {
      done({ ok: true, verifyParam: String(param || ""), region: String(cfg.region || "") });
    };
    ipcMain.once("zcode-captcha-submit", onSubmit);
    if (verifyMode === "callback") {
      onVerify = async (_e, param) => {
        if (verifyPending) return verifyPending;
        verifyPending = (async () => {
          try {
            claimResult = typeof opts.onVerify === "function" ? await opts.onVerify(String(param || "")) : { ok: false, message: "未配置领取结果处理" };
            return { captchaResult: !claimResult.needCaptcha, bizResult: !!claimResult.ok };
          } catch (e) {
            claimResult = { ok: false, message: String((e && e.message) || e) };
            return { captchaResult: true, bizResult: false };
          } finally {
            verifyPending = null;
          }
        })();
        return verifyPending;
      };
      ipcMain.handle("zcode-captcha-verify", onVerify);
      onBizResult = () => {
        if (claimResult && claimResult.needCaptcha) {
          // 自动模式不保留重试窗口，领取又要求验证时立即收口，别让定时任务白等看门狗
          if (auto) done({ ok: false, needCaptcha: true, skipped: true, claimResult, message: claimResult.message || "自动人机校验未通过：需要人工完成滑块验证" });
          return;
        }
        if (claimResult && claimResult.ok) {
          done({ ok: true, verifyParam: "", region: String(cfg.region || ""), claimResult });
        } else {
          done({ ok: false, needCaptcha: !!(claimResult && claimResult.needCaptcha), message: (claimResult && claimResult.message) || "每日积分领取未成功", claimResult });
        }
      };
      ipcMain.on("zcode-captcha-biz-result", onBizResult);
    }
    onFail = (_e, message) => {
      done({ ok: false, message: String(message || "人机校验失败") });
    };
    ipcMain.once("zcode-captcha-fail", onFail);
    win.on("closed", () => done({ ok: false, message: "已取消人机校验" }));
    win.webContents.on("did-fail-load", (_e, code, desc) => done({ ok: false, message: `验证页加载失败：${desc || code}` }));
    // 沙箱页崩溃 / 死循环：立刻失败收口，不等看门狗
    win.webContents.on("render-process-gone", () => done({ ok: false, message: "验证页进程异常退出，请重试" }));
    win.on("unresponsive", () => done({ ok: false, message: "验证页无响应，已关闭，请重试" }));
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(captchaHtml(cfg.sceneId, cfg.region, cfg.prefix, { verifyMode }))}`).catch((e) => done({ ok: false, message: String((e && e.message) || e) }));
  });
  pending = run.finally(() => {
    pending = null;
  });
  return run;
}

module.exports = { solveCaptcha };
