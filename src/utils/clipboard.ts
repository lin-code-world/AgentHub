/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-04
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *  此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
/**
 * AgentHub · 剪贴板复制统一出口
 * Copyright (c) 2026 沐晖 (HUIdada1)
 * https://github.com/HUIdada1/AgentHub
 * 本文件为开源项目 AgentHub 的组成部分，作者保留署名权；依据开源协议使用时禁止删除本声明。
 */

// navigator.clipboard 只在安全上下文（HTTPS / localhost / file:）提供；局域网管理页是
// HTTP 非 localhost，此时它整个不存在（undefined），老写法 navigator.clipboard?.writeText
// 会静默短路——点了复制什么都没发生却显示「已复制」。这里统一两步走：优先异步剪贴板 API，
// 不可用或被拒（如页面失焦）时降级 execCommand("copy")（临时 textarea 选中复制，
// 普通点击手势下非安全上下文仍有效）。返回是否真正写入成功，调用方按返回值反馈。

export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 安全上下文下也可能因页面失焦等被拒，落到降级路径 */
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
