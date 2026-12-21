/**
 * ============================================================
 *  作者：沐晖
 *  日期：2026-12-21
 *  版权声明：本代码归沐晖所有。
 *    · 禁止滥用本人代码（含用于违法违规、恶意攻击、侵犯他人权益等用途）；
 *    · 禁止在未经本人授权的情况下直接搬运本代码（含复制、转载、用于商业项目）。
 *    此注释为版权与授权声明，禁止删除。
 * ============================================================
 */
// 即将到期积分优先 + 渠道轮转自测
// 用法：ELECTRON_RUN_AS_NODE=1 electron tools/proxy-expiring-priority-selftest.cjs
//
// 断言面：
//   ① 拆包渠道（workbuddy）按「即将到期包的剩余量」算即将到期积分
//   ② 有即将到期积分的渠道排第一；用完即降到「曾经有现在没了」档，轮到下一位
//   ③ 下游渠道用完后回到第一位渠道的剩余积分
"use strict";
process.env.AGENTHUB_DATA_DIR = process.argv[2] || require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "agenthub-expiring-"));

const store = require("../electron/backend/proxy/store.cjs");
const server = require("../electron/backend/proxy/server.cjs");

const DAY = 86400000;
const NOW = Date.now();

store.open();
require("../electron/backend/proxy/rules.cjs").init();
server.everExpiringChannels.clear();

// 造号：workbuddy（即将到期 100 + 远期 500），raccoon（无包、1000）
const wbId = store.addAccount({ channel: "workbuddy", name: "WB", token: "x" });
const rcId = store.addAccount({ channel: "raccoon", name: "RC", token: "y" });
store.updateAccount(wbId, { credits: 600, creditsAt: NOW, status: "online" });
store.updateAccount(rcId, { credits: 1000, creditsAt: NOW, status: "online", expiresAt: 0 });

function setWbPkgs(p1Remain) {
  store.setCreditPackages(wbId, "workbuddy", [
    { code: "p1", name: "即将到期包", total: 100, used: 100 - p1Remain, remaining: p1Remain, expiresAt: NOW + 0.5 * DAY },
    { code: "p2", name: "远期包", total: 500, used: 0, remaining: 500, expiresAt: NOW + 180 * DAY },
  ]);
}
setWbPkgs(100);

const order = ["workbuddy", "raccoon"];
const groups = new Map();
const usableOf = (ch) => store.listAccounts(ch).some((a) => Number(a.credits) > 0);
const sorted = () => [...order].sort(server.cmpByOrder("score", groups, undefined, order, usableOf));

let pass = 0;
function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  pass++;
  console.log(`  ok ${name}`);
}

// 1. 初始：workbuddy 有 100 即将到期 → 档位 0，排第一
let pkgs = store.listAllCreditPackages();
ok("workbuddy 即将到期积分 = 100", server.expiringCreditsOf("workbuddy", pkgs) === 100);
ok("workbuddy 档位 0（有即将到期）", server.expiringTierOf("workbuddy", pkgs) === 0);
ok("raccoon 档位 1（从未有过）", server.expiringTierOf("raccoon", pkgs) === 1);
ok("初始顺序 workbuddy 第一", sorted()[0] === "workbuddy");

// 2. 即将到期包用完 → workbuddy 档位 2，raccoon 升到第一
setWbPkgs(0);
pkgs = store.listAllCreditPackages();
ok("即将到期用完后再算 = 0", server.expiringCreditsOf("workbuddy", pkgs) === 0);
ok("workbuddy 档位 2（曾经有现在没了）", server.expiringTierOf("workbuddy", pkgs) === 2);
ok("切到 raccoon 第一", sorted()[0] === "raccoon");

// 3. raccoon 余额用完 → 回到 workbuddy（它还有 500 剩余）
store.updateAccount(rcId, { credits: 0, creditsAt: NOW });
ok("raccoon 用完后回到 workbuddy", sorted()[0] === "workbuddy");

console.log(`\nEXPIRING-PRIORITY SELFTEST OK（${pass} 项）`);
// rules.init() 起了文件监听（chokidar / fs.watch），不显式退出会让进程挂住
process.exit(0);
