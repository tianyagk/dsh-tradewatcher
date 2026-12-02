import assert from 'node:assert/strict'
import test from 'node:test'
import { dailyReturnCalendarOf } from './prismDaily.ts'

const now = Date.parse('2026-12-02T12:00:00+08:00')

test('每日收益瓦片：按本月周一到周五排布，红盈绿亏，缺数据不着色', () => {
  const cal = dailyReturnCalendarOf([
    { day: '2026-11-30', equity: 1_000_000, capital: 1_000_000 },
    { day: '2026-12-01', equity: 1_010_000, capital: 1_000_000 },
    { day: '2026-12-02', equity: 1_020_000, capital: 1_000_000 },
  ], now)
  assert.equal(cal.month, '2026-12')
  assert.equal(cal.days, 2)
  const cells = cal.weeks.flatMap((w) => w.cells)
  const dec1 = cells.find((c) => c.day === '2026-12-01')
  const dec2 = cells.find((c) => c.day === '2026-12-02')
  assert.equal(dec1?.pct, 1)
  assert.equal(dec1?.tone, 'up')
  assert.equal(dec1?.level, 2)
  assert.equal(dec2?.pct, 0.99)
  assert.equal(dec2?.tone, 'up')
  const empty = cells.find((c) => c.day === '2026-12-03')
  assert.equal(empty?.tone, 'empty')
  assert.equal(empty?.level, 0)
  // 12-01 是周二：第一行周一应为空、周二有日期
  assert.equal(cal.weeks[0]?.cells[0]?.day, null)
  assert.equal(cal.weeks[0]?.cells[1]?.day, '2026-12-01')
})

test('每日收益瓦片：资本调整不计入日收益，缺数据日不冒充 0', () => {
  const cal = dailyReturnCalendarOf([
    { day: '2026-12-01', equity: 1_000_000, capital: 1_000_000 },
    // 入金 10 万后净值同步 110 万：资本口径收益应为 0，不是 +10%
    { day: '2026-12-02', equity: 1_100_000, capital: 1_100_000 },
  ], now)
  const dec2 = cal.weeks.flatMap((w) => w.cells).find((c) => c.day === '2026-12-02')
  assert.equal(dec2?.pct, 0)
  assert.equal(dec2?.tone, 'flat')
})
