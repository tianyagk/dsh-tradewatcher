/**
 * 每日收益瓦片：只做展示，不产生交易结论。
 *
 * 口径：
 * - 每个交易日取**最后一个**净值点；
 * - 日收益 = 当日 equity 相对上一净值点的变化率；
 * - 不用 equity/capital：capital 下调/校正不是当日投资收益，会把 -0.24% 算成 +13.4%；
 * - 周一至周五五列；跨月的周末/外月日期留空，不用 0 冒充；
 * - 红色=盈利、绿色=亏损；颜色深浅由 `level` 决定，缺数据不着色。
 */
export interface DailyReturnCell {
  /** `YYYY-MM-DD`；null = 该格不属于本月/周末 */
  day: string | null
  /** 日期数字（1–31）；空 = 不显示 */
  date: number | null
  pct: number | null
  tone: 'up' | 'down' | 'flat' | 'empty'
  /** 0=空，1..4=颜色深度 */
  level: 0 | 1 | 2 | 3 | 4
  title: string
}
export interface DailyReturnWeek {
  label: string
  cells: DailyReturnCell[]
}
export interface DailyReturnCalendar {
  month: string
  monthLabel: string
  weeks: DailyReturnWeek[]
  /** 本月有收益数据的天数 */
  days: number
  /** 颜色图例上限（绝对收益 %） */
  maxAbs: number
}

const dayKey = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const round2 = (v: number): number => Math.round(v * 100) / 100

export function dailyReturnCalendarOf(
  points: ReadonlyArray<{ day: string; equity: number; capital?: number | null }>,
  now = Date.now(),
): DailyReturnCalendar {
  const nowDate = new Date(now)
  const year = nowDate.getFullYear()
  const month = nowDate.getMonth()
  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`
  const byDay = new Map<string, { day: string; equity: number }>()
  for (const p of points) {
    if (typeof p.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.day)) continue
    if (!Number.isFinite(p.equity) || p.equity <= 0) continue
    // 同一天多个点取最后一个（数组按时间递增；不依赖 at 字段）
    byDay.set(p.day, { day: p.day, equity: p.equity })
  }
  const sorted = [...byDay.values()].sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0)
  const first = new Date(year, month, 1)
  const firstMondayOffset = (first.getDay() + 6) % 7
  const gridStart = new Date(year, month, 1 - firstMondayOffset)
  const last = new Date(year, month + 1, 0)
  const weeks: DailyReturnWeek[] = []
  let weekStart = new Date(gridStart)
  let weekNo = 1
  while (weekStart <= last) {
    const cells: DailyReturnCell[] = []
    for (let col = 0; col < 5; col += 1) {
      // 每列固定为周一..周五：不能从周一连续加到周六，否则 W2 会变成 5/6/7/8/9
      const d = new Date(weekStart)
      d.setDate(weekStart.getDate() + col)
      const key = dayKey(d)
      const inMonth = d.getMonth() === month
      if (!inMonth) {
        cells.push({ day: null, date: null, pct: null, tone: 'empty', level: 0, title: '—' })
      } else {
        let pct: number | null = null
        const idx = sorted.findIndex((x) => x.day === key)
        if (idx > 0) {
          const cur = sorted[idx]!
          const prev = sorted[idx - 1]!
          if (prev.equity > 0) pct = round2((cur.equity / prev.equity - 1) * 100)
        }
        const tone = pct === null ? 'empty' : pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'
        const level = pct === null ? 0 : Math.min(4, Math.max(1, Math.ceil(Math.abs(pct) / 0.5))) as 1 | 2 | 3 | 4
        cells.push({
          day: key, date: d.getDate(), pct, tone, level,
          title: pct === null ? `${key}：—（暂无日收益）` : `${key}：${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
        })
      }
    }
    weeks.push({ label: `W${weekNo}`, cells })
    weekStart.setDate(weekStart.getDate() + 7)
    weekNo += 1
  }
  const allPct = sorted.filter((x) => x.day.startsWith(monthKey)).map((x) => {
    const idx = sorted.findIndex((y) => y.day === x.day)
    if (idx <= 0) return null
    const prev = sorted[idx - 1]!
    return prev.equity > 0 ? (x.equity / prev.equity - 1) * 100 : null
  }).filter((v): v is number => v !== null)
  return {
    month: monthKey,
    monthLabel: `${year}年${month + 1}月`,
    weeks,
    days: allPct.length,
    maxAbs: allPct.length === 0 ? 0 : Math.max(...allPct.map((v) => Math.abs(v))),
  }
}
