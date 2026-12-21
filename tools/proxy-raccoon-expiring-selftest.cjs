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
// 小浣熊「收入账单 → 先到期先扣分摊」自测
// 用法：ELECTRON_RUN_AS_NODE=1 electron tools/proxy-raccoon-expiring-selftest.cjs
//
// 断言面：
//   ① 每日池（daily_points）单独分摊到 daily_grant，余额留在最晚到期的几笔里
//   ② 非 daily 部分用「余额 - daily_points」分摊
//   ③ Σ remaining = 余额；expiresAt = 最早到期的、还有剩余的包
//   ④ 账单不足 / 无 daily_points / 无账单 的降级
"use strict";
const adapters = require("../electron/backend/proxy/adapters.cjs");

const DAY = 86400000;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

let pass = 0;
function ok(name, cond) {
  if (!cond) throw new Error(`FAIL: ${name}`);
  pass++;
  console.log(`  ok ${name}`);
}

// 1. 真实结构：每日池 + 永久奖励 + 一笔已过期
{
  const balance = { available_points: 9574, daily_points: 745 };
  const bills = [
    { bill_id: "d3", event_name: "每日积分发放", biz_type: "daily_grant", points: 300, expire_at: iso(NOW + 6 * DAY) },
    { bill_id: "d2", event_name: "每日积分发放", biz_type: "daily_grant", points: 300, expire_at: iso(NOW + 5 * DAY) },
    { bill_id: "d1", event_name: "每日积分发放", biz_type: "daily_grant", points: 300, expire_at: iso(NOW + 4 * DAY) },
    { bill_id: "r1", event_name: "使用体验补偿", biz_type: "reward_grant", points: 1500 },
    { bill_id: "r2", event_name: "移动端登录奖励", biz_type: "reward_grant", points: 3000 },
    { bill_id: "r3", event_name: "桌面端登录奖励", biz_type: "reward_grant", points: 3000, expire_at: iso(NOW - 10 * DAY) },
    { bill_id: "r4", event_name: "新人注册礼包", biz_type: "reward_grant", points: 3000 },
  ];
  const r = adapters.raccoonCreditPackages(balance, bills);
  ok("返回包集（已过期那笔被跳过）", Array.isArray(r.packages) && r.packages.length === 6);
  ok("Σ remaining = 余额", r.packages.reduce((s, p) => s + p.remaining, 0) === 9574);
  const by = (code) => r.packages.find((p) => p.code === code);
  ok("每日池：最晚到期先分满 300", by("d3").remaining === 300);
  ok("每日池：第二笔 300", by("d2").remaining === 300);
  ok("每日池：最早到期剩 145", by("d1").remaining === 145);
  ok("已过期账单被跳过", !by("r3"));
  ok("expiresAt = 最早到期的、还有剩余的包", r.expiresAt === Date.parse(iso(NOW + 4 * DAY)));
  ok("永久包 expiresAt = 0", by("r1").expiresAt === 0);
}

// 2. 无 daily_points（接口没返回 / 老账号）：按余额整体分摊
{
  const balance = { available_points: 1000 };
  const bills = [
    { bill_id: "a", points: 600, biz_type: "daily_grant", expire_at: iso(NOW + 2 * DAY) },
    { bill_id: "b", points: 600 },
  ];
  const r = adapters.raccoonCreditPackages(balance, bills);
  ok("无 daily_points 时 Σ = 余额", r.packages.reduce((s, p) => s + p.remaining, 0) === 1000);
  ok("无 daily_points 时最早到期包有剩余", r.packages.find((p) => p.code === "a").remaining > 0);
}

// 3. 账单读不全：分摊不足 → 差额补到最晚到期的包，保证 Σ = 余额
{
  const balance = { available_points: 5000, daily_points: 300 };
  const bills = [{ bill_id: "x", points: 300, biz_type: "daily_grant", expire_at: iso(NOW + 3 * DAY) }];
  const r = adapters.raccoonCreditPackages(balance, bills);
  ok("账单不足时补到最晚到期", r.packages[0].remaining === 5000);
}

// 4. 无账单 / 余额 0 → null（调用方退回账号级余额）
ok("无账单返回 null", adapters.raccoonCreditPackages({ available_points: 100 }, []) === null);
ok("余额 0 返回 null", adapters.raccoonCreditPackages({ available_points: 0 }, [{ points: 100 }]) === null);

console.log(`\nRACCOON-EXPIRING SELFTEST OK（${pass} 项）`);
