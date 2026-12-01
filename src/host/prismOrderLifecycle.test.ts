/**
 * 条件单生命周期（v0.267.0）：watchPlans → 限价单时保留 planId/version/expireAt/invalidIf/status，
 * 撮合前查到过期/价格证伪/数据过期/费用，同计划同价同量去重；跨日不再无声失效。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PrismTradingStore,
  matchTick,
  placeDecision,
  planExpiredAt,
  planExpireAtOf,
  priceFalsifiedOf,
  watchPlanIdOf,
  watchPlansOfOrders,
} from './prismAccount.ts'
import { materializeWatchPlans } from './prismRoutes.ts'
import type { PrismAccount, PrismDecision, PrismOrder } from '../shared/prism.ts'

const DAY = '2026-12-01'
const at = (h: number, m = 0): number => Date.parse(`${DAY}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`)

const accountOf = (over: Partial<PrismAccount> = {}): PrismAccount => ({
  day: DAY, capital: 1_500_000, capitalLimit: 1_500_000, cash: 1_500_000,
  realized: 0, dayStartEquity: null, positions: [], copiedAt: null, copyLogs: [], ...over,
})

const decisionOf = (over: Partial<PrismDecision> = {}): PrismDecision => ({
  limits: { singlePct: null, totalPct: null, note: null },
  orders: [], cancel: [], rejects: [], parseError: null, ...over,
})

const quote = (price: number, prev = price): Record<string, { name: string; price: number; prev: number }> => ({
  '1.600519': { name: '贵州茅台', price, prev },
})

const orderOf = (over: Partial<PrismOrder> = {}): PrismOrder => ({
  id: 'o1', secid: '1.600519', name: '贵州茅台', side: 'buy', price: 10, shares: 100,
  reason: 'test', decidedAt: at(9, 30), day: DAY, status: 'pending', ...over,
})

const setup = async (orders: PrismOrder[], account: PrismAccount = accountOf()) => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-plan-'))
  const store = new PrismTradingStore(dir)
  await store.init()
  await store.saveAccount(account, { explicitReset: true })
  await store.saveOrders(orders, [])
  return { dir, store }
}

const barsAt = (t: number, low: number, high: number, volume: number | null = 1_000_000) =>
  ({ bars: [{ t, high, low, volume }], source: '1min' as const, reason: null })

/* ── 保留计划身份 ── */

test('① watchPlans 直落限价单：保留 planId/version/expireAt/invalidIf/status', () => {
  const out = materializeWatchPlans(decisionOf({
    watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-12-05', invalid: '跌破 9.5', reason: '回踩买入' }],
  }), DAY)
  assert.equal(out.watchPlans?.length, 0, '计划已物化为委托，不在 watchPlans 里重复挂')
  const o = out.orders[0]
  assert.ok(o !== undefined)
  assert.equal(o.planId, watchPlanIdOf({ secid: '1.600519', side: 'buy' }))
  assert.equal(o.planId, 'wp-1.600519-buy')
  assert.equal(o.planVersion, 1)
  assert.equal(o.expireAt, planExpireAtOf('2026-12-05'))
  assert.equal(o.expireAt, Date.parse('2026-12-05T15:00:00+08:00'), '到期时刻 = 当日 15:00（北京）')
  assert.equal(o.planExpireDay, '2026-12-05')
  assert.equal(o.planInvalidIf, '跌破 9.5')
  assert.equal(o.planStatus, 'pending')
  assert.match(String(o.reason), /条件单/)
})

test('①b 没有 expireAt ⇒ 当日有效：截止时刻写死为今天 15:00（不是次日神秘失效）', () => {
  const out = materializeWatchPlans(decisionOf({
    watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100 }],
  }), DAY)
  const o = out.orders[0]
  assert.equal(o?.expireAt, Date.parse('2026-12-01T15:00:00+08:00'))
  assert.equal(o?.planExpireDay, undefined, '没有显式到期日 ⇒ 不伪造日期字段')
  assert.match(String(o?.reason), /当日有效/)
})

test('② 已过期的计划不落单，但留拒绝原因（不是静默丢弃）', () => {
  const out = materializeWatchPlans(decisionOf({
    watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-11-28' }],
  }), DAY)
  assert.equal(out.orders.length, 0)
  assert.equal(out.rejects.length, 1)
  assert.match(String(out.rejects[0]?.reason), /条件单已过期（到期 2026-11-28）/)
})

test('③ 有效期换算 + 证伪判定（纯函数口径）', () => {
  assert.equal(planExpireAtOf('bad'), null)
  assert.equal(planExpireAtOf(null), null)
  assert.equal(planExpiredAt({ expireAt: at(15) }, at(15)), true, '到点即过期（闭区间）')
  assert.equal(planExpiredAt({ expireAt: at(15) }, at(14, 59)), false)
  assert.equal(planExpiredAt({}, at(15)), false, '无到期时刻 ⇒ 不按此刻过期')
  const plan = { planId: 'wp-1.600519-buy', side: 'buy' as const, price: 10 }
  assert.match(String(priceFalsifiedOf(plan, 9.4)), /价格证伪/)
  assert.equal(priceFalsifiedOf(plan, 9.8), null, '3% 以内不算证伪')
  assert.equal(priceFalsifiedOf({ ...plan, side: 'sell' }, 10.2), null, '卖单市价只高 2% 不算证伪')
  assert.match(String(priceFalsifiedOf({ ...plan, side: 'sell' }, 10.4)), /价格证伪/, '卖单市价高出触发价 4% ⇒ 卖便宜了')
})

/* ── 去重 / 升版 ── */

test('④ 同一 planId 同价同量：第二次落单被跳过（不叠加挂单）', async () => {
  const { dir, store } = await setup([])
  try {
    const decision = materializeWatchPlans(decisionOf({
      watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-12-05' }],
    }), DAY)
    const first = await placeDecision(store, decision, at(10), quote(10))
    assert.equal(first.placement.placed, 1)
    // 5 分钟后再跑一轮：模型重发同一条条件单（id 不变才算重复；这里换了时刻，专门测 planId 去重）
    const second = await placeDecision(store, decision, at(10, 5), quote(10))
    assert.equal(second.placement.placed, 0)
    assert.equal(second.placement.skipped, 1)
    assert.match(String(second.placement.skippedReasons[0]?.reason), /条件单重复/)
    const pending = store.orders().filter((o) => o.status === 'pending')
    assert.equal(pending.length, 1, '同计划同价同量只能有一条待成交')
    assert.equal(pending[0]?.planVersion, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑤ 条件变了 ⇒ 版本 +1 并替换旧挂单（旧单有 replaced 状态与原因）', async () => {
  const { dir, store } = await setup([])
  try {
    const v1 = materializeWatchPlans(decisionOf({
      watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-12-05' }],
    }), DAY)
    await placeDecision(store, v1, at(10), quote(10))
    const v2 = materializeWatchPlans(decisionOf({
      watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 200, expireAt: '2026-12-05' }],
    }), DAY)
    await placeDecision(store, v2, at(10, 5), quote(10))
    const all = store.orders()
    const pending = all.filter((o) => o.status === 'pending')
    const cancelled = all.filter((o) => o.status === 'cancelled')
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.shares, 200)
    assert.equal(pending[0]?.planVersion, 2)
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0]?.cancelCode, 'replaced')
    assert.equal(cancelled[0]?.planStatus, 'replaced')
    assert.match(String(cancelled[0]?.cancelReason), /新版本 v2/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ── 撮合前闸门 ── */

test('⑥ 撮合前到期 ⇒ cancelled/expired + 原因（不再静默 pending）', async () => {
  const { dir, store } = await setup([orderOf({
    id: 'p1', planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending',
    expireAt: at(9, 45), planExpireDay: DAY,
  })])
  try {
    const r = await matchTick(store, { now: () => at(10), quotes: async () => quote(10), bars: async () => barsAt(at(9, 50), 9.9, 10.1) })
    assert.equal(r.filled, 0)
    const o = store.orders()[0]
    assert.equal(o?.status, 'cancelled')
    assert.equal(o?.cancelCode, 'expired')
    assert.equal(o?.planStatus, 'expired')
    assert.match(String(o?.cancelReason), /条件单到期/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑦ 价格证伪 ⇒ cancelled/invalidated + 原因；普通挂单不受影响', async () => {
  const plan = await setup([orderOf({
    id: 'p1', planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending',
    expireAt: Date.parse('2026-12-05T15:00:00+08:00'), planExpireDay: '2026-12-05',
  })])
  try {
    // 现价 9.4 比触发价 10 低 6%（>3%）⇒ 计划前提失效
    await matchTick(plan.store, { now: () => at(10), quotes: async () => quote(9.4, 10), bars: async () => barsAt(at(9, 50), 9.3, 9.5) })
    const o = plan.store.orders()[0]
    assert.equal(o?.status, 'cancelled')
    assert.equal(o?.cancelCode, 'invalidated')
    assert.equal(o?.planStatus, 'invalidated')
    assert.match(String(o?.cancelReason), /价格证伪/)
  } finally {
    await rm(plan.dir, { recursive: true, force: true })
  }
  const plain = await setup([orderOf({ id: 'o2' })])
  try {
    const r = await matchTick(plain.store, { now: () => at(10), quotes: async () => quote(9.4, 10), bars: async () => barsAt(at(9, 50), 9.3, 9.5) })
    assert.equal(r.filled, 1, '没有 planId 的普通挂单保持既有行为')
    assert.equal(plain.store.orders()[0]?.status, 'filled')
  } finally {
    await rm(plain.dir, { recursive: true, force: true })
  }
})

test('⑧ 数据过期（bar 不是当日/过旧）⇒ 本轮不撮合，保持 pending', async () => {
  const { dir, store } = await setup([orderOf({
    id: 'p1', planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending',
    expireAt: Date.parse('2026-12-05T15:00:00+08:00'), planExpireDay: '2026-12-05',
  })])
  try {
    // now 18:00，bar 却是 09:31（距今 8.5h > 6h 上限）
    const r = await matchTick(store, { now: () => at(18), quotes: async () => quote(10), bars: async () => barsAt(at(9, 31), 9.9, 10.1) })
    assert.equal(r.filled, 0)
    const o = store.orders()[0]
    assert.equal(o?.status, 'pending')
    assert.equal(o?.skipCode, 'data-stale')
    assert.match(String(o?.skipReason), /撮合数据过期/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑨ 费用不经济（剩余成交额 < 1 万元）⇒ rejected + 原因', async () => {
  const { dir, store } = await setup([orderOf({
    id: 'p1', price: 5, shares: 100, planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending',
    expireAt: Date.parse('2026-12-05T15:00:00+08:00'), planExpireDay: '2026-12-05',
  })], accountOf({ cash: 1_000_000 }))
  try {
    const r = await matchTick(store, { now: () => at(10), quotes: async () => ({ '1.600519': { name: '贵州茅台', price: 5, prev: 5 } }), bars: async () => barsAt(at(9, 50), 4.9, 5.1) })
    assert.equal(r.filled, 0)
    const o = store.orders()[0]
    assert.equal(o?.status, 'rejected')
    assert.match(String(o?.rejectReason), /费用不经济/)
    assert.equal(o?.planStatus, 'rejected')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑩ 未到期条件单跨日传承：不按「次日失效」无声撤单', async () => {
  const { dir, store } = await setup([orderOf({
    id: 'p1', day: '2026-11-28', decidedAt: Date.parse('2026-11-28T09:30:00+08:00'),
    planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending',
    expireAt: Date.parse('2026-12-05T15:00:00+08:00'), planExpireDay: '2026-12-05',
  })])
  try {
    await matchTick(store, { now: () => at(10), quotes: async () => quote(10), bars: async () => barsAt(at(9, 50), 10.5, 10.8) })
    const o = store.orders()[0]
    assert.equal(o?.status, 'pending', '到期日未到 ⇒ 继续在场')
    assert.equal(o?.day, DAY, '挂单传承到新交易日')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  // 对照：无到期时刻的普通挂单仍按当日有效失效
  const plain = await setup([orderOf({ id: 'o2', day: '2026-11-28', decidedAt: Date.parse('2026-11-28T09:30:00+08:00') })])
  try {
    await matchTick(plain.store, { now: () => at(10), quotes: async () => quote(10), bars: async () => barsAt(at(9, 50), 10.5, 10.8) })
    assert.equal(plain.store.orders()[0]?.status, 'cancelled')
    assert.match(String(plain.store.orders()[0]?.cancelReason), /次日失效/)
  } finally {
    await rm(plain.dir, { recursive: true, force: true })
  }
})

test('⑪ 计划视图从委托账本派生：状态/原因/版本都带出去', () => {
  const plans = watchPlansOfOrders([
    orderOf({
      id: 'p1', planId: 'wp-1.600519-buy', planVersion: 2, planStatus: 'expired',
      expireAt: at(15), planExpireDay: DAY, planInvalidIf: '跌破 9.5',
      status: 'cancelled', cancelledAt: at(15), cancelReason: '条件单到期（2026-12-01），未成交部分作废', cancelCode: 'expired',
    }),
  ])
  assert.equal(plans.length, 1)
  assert.equal(plans[0]?.planId, 'wp-1.600519-buy')
  assert.equal(plans[0]?.version, 2)
  assert.equal(plans[0]?.expireAt, DAY)
  assert.equal(plans[0]?.invalidIf, '跌破 9.5')
  assert.equal(plans[0]?.status, 'expired')
  assert.match(String(plans[0]?.statusReason), /条件单到期/)
})

test('⑤b 同价同量但到期/失效条件变化 ⇒ 升版替换，不得被误判重复', async () => {
  const { dir, store } = await setup([])
  try {
    const v1 = materializeWatchPlans(decisionOf({
      watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-12-05', invalid: '跌破 9.5' }],
    }), DAY)
    await placeDecision(store, v1, at(10), quote(10))
    const v2 = materializeWatchPlans(decisionOf({
      watchPlans: [{ secid: '1.600519', side: 'buy', triggerPrice: 10, shares: 100, expireAt: '2026-12-08', invalid: '跌破 9.8' }],
    }), DAY)
    await placeDecision(store, v2, at(10, 5), quote(10))
    const pending = store.orders().filter((o) => o.status === 'pending')
    const old = store.orders().find((o) => o.status === 'cancelled')
    assert.equal(pending.length, 1)
    assert.equal(pending[0]?.planVersion, 2)
    assert.equal(pending[0]?.planExpireDay, '2026-12-08')
    assert.equal(old?.planStatus, 'replaced')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('⑤c 手工撤单后 planStatus 不为 pending（终态优先派生）', async () => {
  const { dir, store } = await setup([orderOf({ id: 'p1', planId: 'wp-1.600519-buy', planVersion: 1, planStatus: 'pending', planExpireDay: DAY })])
  try {
    const r = await matchTick(store, { now: () => at(10), quotes: async () => quote(10), bars: async () => barsAt(at(9, 50), 10, 10) })
    assert.equal(r.filled, 0)
    const o = store.orders()[0]
    assert.ok(o)
    o.status = 'cancelled'; o.cancelCode = 'manual'; o.cancelReason = '测试手工撤单'
    const plans = watchPlansOfOrders(store.orders())
    assert.equal(plans[0]?.status, 'cancelled')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
