import assert from 'node:assert/strict'
import test from 'node:test'
import { chartFillMarkersOf } from './prismDeskMid.ts'

const fills = [
  { at: Date.parse('2026-12-01T09:35:00+08:00'), side: 'buy' as const, shares: 1000, price: 4.03, secid: '1.510300' },
  { at: Date.parse('2026-12-02T10:10:00+08:00'), side: 'sell' as const, shares: 500, price: 4.12, secid: '1.510300' },
  { at: Date.parse('2026-11-20T10:10:00+08:00'), side: 'buy' as const, shares: 100, price: 3.99, secid: '1.510300' },
  { at: Date.parse('2026-12-02T10:11:00+08:00'), side: 'buy' as const, shares: 100, price: 4.1, secid: '1.600000' },
]

test('五日分时 B/S：只取图上时间窗口内、同标的的有效成交', () => {
  const from = Date.parse('2026-12-01T09:30:00+08:00')
  const to = Date.parse('2026-12-04T15:00:00+08:00')
  const marks = chartFillMarkersOf(fills, '1.510300', from, to)
  assert.equal(marks.length, 2)
  assert.deepEqual(marks.map((m) => m.kind), ['buy', 'sell'])
  assert.equal(marks[0]?.value, 4.03)
  assert.match(marks[1]?.title ?? '', /S .*卖出 500 @4\.12/)
})
