/**
 * 每日收益瓦片：只做展示，不产生交易结论。
 *
 * 口径：
 * - 每个交易日取**最后一个**净值点；
 * - 日收益 = 当日 (equity / capital) 相对上一净值点的变化率，资本调整不产生假收益；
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
  const byDay = new Map<string, { day: string; equity: number; capital: number }>()
  for (const p of points) {
    if (typeof p.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(p.day)) continue
    if (!Number.isFinite(p.equity) || p.equity <= 0) continue
    const cap = typeof p.capital === 'number' && Number.isFinite(p.capital) && p.capital > 0 ? p.capital : p.equity
    const prev = byDay.get(p.day)
    // 同一天多个点取最后一个（数组按时间递增；不依赖 at 字段）
    byDay.set(p.day, { day: p.day, equity: p.equity, capital: cap })
    if (prev !== undefined && prev.equity === p.equity) continue
  }
  const sorted = [...byDay.values()].sort((a, b) => a.day < b.day ? -1 : a.day > b.day ? 1 : 0)
  const rel = new Map<string, number>()
  for (let i = 0; i < sorted.length; i += 1) rel.set(sorted[i]!.day, sorted[i]!.equity / sorted[i]!.capital)
  const first = new Date(year, month, 1)
  const firstMondayOffset = (first.getDay() + 6) % 7
  const gridStart = new Date(year, month, 1 - firstMondayOffset)
  const last = new Date(year, month + 1, 0)
  const weeks: DailyReturnWeek[] = []
  let cursor = new Date(gridStart)
  let weekNo = 1
  while (cursor <= last) {
    const cells: DailyReturnCell[] = []
    for (let col = 0; col < 5; col += 1) {
      const d = new Date(cursor)
      const key = dayKey(d)
      const inMonth = d.getMonth() === month
      if (!inMonth) {
        cells.push({ day: null, date: null, pct: null, tone: 'empty', level: 0, title: '—' })
      } else {
        const r = rel.get(key)
        let pct: number | null = null
        if (r !== undefined) {
          const idx = sorted.findIndex((x) => x.day === key)
          const prev = idx > 0 ? sorted[idx - 1]! : null
          if (prev !== null) {
            const prevR = rel.get(prev.day)
            if (prevR !== undefined && prevR > 0) pct = round2((r / prevR - 1) * 100)
          }
        }
        const tone = pct === null ? 'empty' : pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'
        const level = pct === null ? 0 : Math.min(4, Math.max(1, Math.ceil(Math.abs(pct) / 0.5))) as 1 | 2 | 3 | 4
        cells.push({
          day: key, date: d.getDate(), pct, tone, level,
          title: pct === null ? `${key}：—（暂无日收益）` : `${key}：${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`,
        })
      }
      cursor.setDate(cursor.getDate() + 1)
    }
    weeks.push({ label: `W${weekNo}`, cells })
    weekNo += 1
  }
  const allPct = [...rel.keys()].filter((k) => k.startsWith(monthKey)).map((k) => {
    const idx = sorted.findIndex((x) => x.day === k)
    if (idx <= 0) return null
    const a = rel.get(k); const b = rel.get(sorted[idx - 1]!.day)
    return a !== undefined && b !== undefined && b > 0 ? (a / b - 1) * 100 : null
  }).filter((v): v is number => v !== null)
  return {
    month: monthKey,
    monthLabel: `${year}年${month + 1}月`,
    weeks,
    days: allPct.length,
    maxAbs: allPct.length === 0 ? 0 : Math.max(...allPct.map((v) => Math.abs(v))),
  }
}
