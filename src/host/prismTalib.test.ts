import assert from 'node:assert/strict'
import test from 'node:test'
import type { DayBar } from '../shared/model.ts'
import { adx14Of, bbw20Of, mfi14Of, obvSlope20Of, rvolDailyOf, talibFactorsOf } from './prismTalib.ts'
import { factorMetricsOf } from './prismFactors.ts'

const dateAt = (i: number): string => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)
const barsOf = (n: number, dir: 1 | -1 | 0): DayBar[] => Array.from({ length: n }, (_, i) => {
  const close = dir === 0 ? 10 : dir > 0 ? 10 + i * 0.1 : 20 - i * 0.1
  return { date: dateAt(i), open: close, close, high: close + 0.2, low: close - 0.2, vol: 1000 + i * 10 }
})

test('TA-Lib P1：ADX/DI 能识别单边上涨/下跌', () => {
  const up = adx14Of(barsOf(80, 1))
  const down = adx14Of(barsOf(80, -1))
  assert.ok(up.adx14 !== null && up.adx14 >= 90)
  assert.ok(up.plusDi14 !== null && up.minusDi14 !== null && up.plusDi14 > up.minusDi14)
  assert.equal(up.diDirection, 'up')
  assert.ok(down.adx14 !== null && down.adx14 >= 90)
  assert.ok(down.minusDi14 !== null && down.plusDi14 !== null && down.minusDi14 > down.plusDi14)
  assert.equal(down.diDirection, 'down')
  assert.deepEqual(adx14Of(barsOf(20, 1)), { adx14: null, plusDi14: null, minusDi14: null, diDirection: null })
})

test('TA-Lib P1：BBW/MFI/OBV/RVOL 的方向与缺数', () => {
  const up = barsOf(80, 1)
  const down = barsOf(80, -1)
  const flat = barsOf(80, 0)
  assert.equal(bbw20Of(flat), 0)
  assert.ok((bbw20Of(up) ?? 0) > 0)
  assert.equal(mfi14Of(up), 100)
  assert.equal(mfi14Of(down), 0)
  assert.equal(mfi14Of(flat), null)
  const missingVol = barsOf(30, 1).map((b, i) => i === 20 ? { ...b, vol: null } : b)
  assert.equal(mfi14Of(missingVol), null, '14 个样本内有缺量 bar ⇒ null，不用剩余样本凑')
  assert.ok((obvSlope20Of(up) ?? 0) > 0)
  assert.ok((obvSlope20Of(down) ?? 0) < 0)
  assert.ok((rvolDailyOf(up) ?? 0) > 0)
  assert.equal(bbw20Of(barsOf(10, 1)), null)
  assert.equal(mfi14Of(barsOf(10, 1)), null)
  assert.equal(obvSlope20Of(barsOf(10, 1)), null)
  assert.equal(rvolDailyOf(barsOf(10, 1)), null)
})

test('TA-Lib P1：接入 FactorMetrics 且 PIT 截止后不参与', () => {
  const bars = barsOf(80, 1)
  const m = factorMetricsOf(bars, 'stock')
  assert.ok(m?.adx14 !== null && m?.adx14 !== undefined)
  assert.ok(m?.bbw20 !== null && m?.bbw20 !== undefined)
  assert.ok(m?.mfi14 !== null && m?.mfi14 !== undefined)
  assert.ok(m?.obvSlope20 !== null && m?.obvSlope20 !== undefined)
  assert.ok(m?.rvolDaily !== null && m?.rvolDaily !== undefined)
  const cut = factorMetricsOf(bars, 'stock', '2026-02-15')
  assert.ok(cut !== null)
  assert.notEqual(cut.lastClose, m.lastClose)
  assert.ok(cut.bars < m.bars)
})

test('talibFactorsOf 输出完整字段且不返回 NaN', () => {
  const f = talibFactorsOf(barsOf(80, 1))
  for (const v of Object.values(f)) assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string')
})
