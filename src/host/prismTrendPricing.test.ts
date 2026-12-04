import assert from 'node:assert/strict'
import test from 'node:test'
import type { PrismDecision } from '../shared/prism.ts'
import type { DayBar } from '../shared/model.ts'
import { applyTrendAwarePricing, type PrismRouteDeps } from './prismRoutes.ts'

const day = '2026-12-04'
const dateAt = (i: number): string => {
  const d = new Date(Date.UTC(2026, 8, 1 + i))
  return d.toISOString().slice(0, 10)
}
const barsOf = (up: boolean): DayBar[] => Array.from({ length: 80 }, (_, i) => {
  const close = up ? 8 + i * 0.03 : 11 - i * 0.03
  return { date: dateAt(i), open: close, close, high: close * 1.02, low: close * 0.98, vol: 1_000_000 }
})

const decisionOf = (side: 'buy' | 'sell', price: number): PrismDecision => ({
  limits: { singlePct: null, totalPct: null, note: null },
  orders: [{ secid: '1.510300', side, price, shares: 1000, reason: '测试' }],
  cancel: [], rejects: [], parseError: null,
})

const depsOf = (bars: DayBar[]): PrismRouteDeps => ({ kline: async () => ({ days: bars }) } as unknown as PrismRouteDeps)
const quote = { name: '沪深300ETF', price: 10.4, prev: null }

test('上涨趋势：深度低于现价的买单被上移到现价 ATR 附近', async () => {
  const d = await applyTrendAwarePricing(depsOf(barsOf(true)), decisionOf('buy', 9), { '1.510300': quote }, day)
  assert.equal(d.orders.length, 1)
  assert.ok(d.orders[0]!.price > 9, '买单应上移')
  assert.ok(d.orders[0]!.price <= 10.4, '不应高于现价')
  assert.equal(d.orders[0]!.modelPrice, 9, '保留模型原价供去重')
  assert.equal(d.clampEvents?.length, 1)
  assert.equal(d.clampEvents?.[0]?.dimension, 'perOrder')
})

test('下跌趋势：高于现价的卖单被下移到现价 ATR 附近', async () => {
  const d = await applyTrendAwarePricing(depsOf(barsOf(false)), decisionOf('sell', 11.5), { '1.510300': { ...quote, price: 8.6 } }, day)
  assert.equal(d.orders.length, 1)
  assert.ok(d.orders[0]!.price < 11.5, '卖单应下移')
  assert.ok(d.orders[0]!.price <= 8.6, '卖单应可成交或低于现价')
  assert.equal(d.orders[0]!.modelPrice, 11.5)
})
