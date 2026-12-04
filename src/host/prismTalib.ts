/**
 * TA-Lib 参考因子（P1）：ADX/DI、BBW、MFI、OBV、RVOL。
 *
 * 这些是**状态量**，不是买卖信号。只使用传入的已完成 bar；缺数返回 null。
 * TA-Lib 只作公式参考，不引入原生依赖（实现为纯 TS，便于 PIT/单测）。
 */
import type { DayBar } from '../shared/model.ts'

export interface TalibFactorValues {
  adx14: number | null
  plusDi14: number | null
  minusDi14: number | null
  diDirection: 'up' | 'down' | 'flat' | null
  bbw20: number | null
  mfi14: number | null
  obvSlope20: number | null
  rvolDaily: number | null
}

const round = (v: number, d = 4): number => Math.round(v * 10 ** d) / 10 ** d

/** Wilder 平滑：values[0] 必须为 null；返回与输入等长、前缀 null 的序列。 */
export function wilderSmooth(values: readonly (number | null)[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null)
  if (!(period > 0)) return out
  let seedSum = 0
  let seedCount = 0
  let seeded = false
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]
    if (v === null || !Number.isFinite(v)) {
      // 种子期内出现缺口 ⇒ 本轮无法建立平滑；之后按已有平滑值继续是不严谨的，直接停在缺口
      if (!seeded) continue
      out[i] = null
      continue
    }
    if (!seeded) {
      seedSum += v
      seedCount += 1
      if (seedCount === period) {
        out[i] = seedSum / period
        seeded = true
      }
      continue
    }
    const prev = out[i - 1]
    if (prev === null || prev === undefined) { out[i] = null; continue }
    out[i] = (prev * (period - 1) + v) / period
  }
  return out
}

const trueRangeAt = (bars: readonly DayBar[], i: number): number | null => {
  if (i <= 0) return null
  const cur = bars[i]
  const prev = bars[i - 1]
  if (cur === undefined || prev === undefined || !(prev.close > 0)) return null
  return Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close))
}

/** TA-Lib ADX(14) + PLUS_DI(14)/MINUS_DI(14)。 */
export function adx14Of(bars: readonly DayBar[]): Pick<TalibFactorValues, 'adx14' | 'plusDi14' | 'minusDi14' | 'diDirection'> {
  const none = { adx14: null, plusDi14: null, minusDi14: null, diDirection: null as null }
  if (bars.length < 29) return none
  const tr: Array<number | null> = [null]
  const plusDm: Array<number | null> = [null]
  const minusDm: Array<number | null> = [null]
  for (let i = 1; i < bars.length; i += 1) {
    const cur = bars[i]
    const prev = bars[i - 1]
    if (cur === undefined || prev === undefined) { tr.push(null); plusDm.push(null); minusDm.push(null); continue }
    tr.push(trueRangeAt(bars, i))
    const up = cur.high - prev.high
    const down = prev.low - cur.low
    plusDm.push(up > down && up > 0 ? up : 0)
    minusDm.push(down > up && down > 0 ? down : 0)
  }
  const atr = wilderSmooth(tr, 14)
  const pSm = wilderSmooth(plusDm, 14)
  const mSm = wilderSmooth(minusDm, 14)
  const dx: Array<number | null> = []
  for (let i = 0; i < bars.length; i += 1) {
    const a = atr[i]
    if (a === null || a === undefined || !(a > 0) || pSm[i] === null || mSm[i] === null) { dx.push(null); continue }
    const p = 100 * (pSm[i] as number) / a
    const m = 100 * (mSm[i] as number) / a
    dx.push(p + m > 0 ? 100 * Math.abs(p - m) / (p + m) : null)
  }
  const adx = wilderSmooth(dx, 14)
  const i = bars.length - 1
  const adx14 = adx[i]
  const plusDi14 = atr[i] !== null && atr[i]! > 0 && pSm[i] !== null ? 100 * (pSm[i] as number) / atr[i]! : null
  const minusDi14 = atr[i] !== null && atr[i]! > 0 && mSm[i] !== null ? 100 * (mSm[i] as number) / atr[i]! : null
  if (adx14 === null || adx14 === undefined || plusDi14 === null || minusDi14 === null) return none
  const diff = plusDi14 - minusDi14
  return {
    adx14: round(adx14, 2),
    plusDi14: round(plusDi14, 2),
    minusDi14: round(minusDi14, 2),
    diDirection: Math.abs(diff) < 0.5 ? 'flat' : diff > 0 ? 'up' : 'down',
  }
}

/** TA-Lib BBANDS(20,2) 的带宽 BBW；不输出 %B（与 pos20 重复）。 */
export function bbw20Of(bars: readonly DayBar[]): number | null {
  if (bars.length < 20) return null
  const win = bars.slice(-20)
  const mid = win.reduce((a, b) => a + b.close, 0) / 20
  if (!(mid > 0)) return null
  const variance = win.reduce((a, b) => a + (b.close - mid) ** 2, 0) / 20
  const sd = Math.sqrt(variance)
  return round((4 * sd) / mid * 100, 3)
}

/** TA-Lib MFI(14)：典型价 × 量的资金流。 */
export function mfi14Of(bars: readonly DayBar[]): number | null {
  if (bars.length < 15) return null
  let pos = 0
  let neg = 0
  for (let i = bars.length - 14; i < bars.length; i += 1) {
    const cur = bars[i]
    const prev = bars[i - 1]
    if (cur === undefined || prev === undefined) return null
    if (cur.vol === null || cur.vol === undefined || !(cur.vol > 0)) return null
    const tp = (cur.high + cur.low + cur.close) / 3
    const ptp = (prev.high + prev.low + prev.close) / 3
    const mf = tp * cur.vol
    if (tp > ptp) pos += mf
    else if (tp < ptp) neg += mf
  }
  if (pos === 0 && neg === 0) return null
  if (neg === 0) return 100
  return round(100 - 100 / (1 + pos / neg), 2)
}

/** TA-Lib OBV 的 20 日斜率；用 20 日均量归一，避免成交量单位影响。 */
export function obvSlope20Of(bars: readonly DayBar[]): number | null {
  if (bars.length < 21) return null
  const win = bars.slice(-21)
  let obv = 0
  const vals: number[] = [0]
  for (let i = 1; i < win.length; i += 1) {
    const cur = win[i]
    const prev = win[i - 1]
    if (cur === undefined || prev === undefined || cur.vol === null || cur.vol === undefined) return null
    const v = cur.vol
    if (cur.close > prev.close) obv += v
    else if (cur.close < prev.close) obv -= v
    vals.push(obv)
  }
  const avgVol = win.slice(-20).reduce((a, b) => a + (b.vol ?? 0), 0) / 20
  if (!(avgVol > 0)) return null
  return round(((vals.at(-1)! - vals[0]!) / (avgVol * 20)) * 100, 2)
}

/** 日频 RVOL：当日量 / 前 20 日均量（不含当日）。 */
export function rvolDailyOf(bars: readonly DayBar[]): number | null {
  if (bars.length < 21) return null
  const today = bars.at(-1)
  if (today === undefined || today.vol === null || today.vol === undefined || !(today.vol > 0)) return null
  const prev = bars.slice(-21, -1)
  const avg = prev.reduce((a, b) => a + (b.vol ?? 0), 0) / prev.length
  if (!(avg > 0)) return null
  return round(today.vol / avg, 2)
}

export function talibFactorsOf(bars: readonly DayBar[]): TalibFactorValues {
  return {
    ...adx14Of(bars),
    bbw20: bbw20Of(bars),
    mfi14: mfi14Of(bars),
    obvSlope20: obvSlope20Of(bars),
    rvolDaily: rvolDailyOf(bars),
  }
}
