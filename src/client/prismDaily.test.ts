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
  // 12-01 是周二，W2 必须从 12-07 周一开始，不能滑到周末 12-05/06
  assert.deepEqual(cal.weeks[1]?.cells.map((c) => c.day), ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'])
})

test('每日收益瓦片：资本下调不是投资收益，不能算出 +13.4%', () => {
  const cal = dailyReturnCalendarOf([
    { day: '2026-11-30', equity: 1_288_901.78, capital: 1_800_000 },
    // 12-01 capital 从 180 万校正到 158.3 万，但 equity 只从 128.89 万降到 128.58 万
    { day: '2026-12-01', equity: 1_285_842.27, capital: 1_583_025.84 },
  ], now)
  const dec1 = cal.weeks.flatMap((w) => w.cells).find((c) => c.day === '2026-12-01')
  assert.ok(dec1?.pct !== null && dec1.pct < 0, '12-01 应是小幅亏损，不是 +13.4%')
  assert.equal(dec1?.pct, -0.24)
  assert.equal(dec1?.tone, 'down')
})
