/**
 * 棱镜（第 9 行）的路由：**只有一条** `/tradewatcher/prism`。
 *
 * GET  → 首屏状态（设置/骨架/新闻/最近运行/默认模型）
 * POST → `{action}`：
 *   · `settings` `{times?, intervalSec?}` 保存手动重放时点（≤50）与自动决策周期（秒）
 *   · `skeleton` `{text}`  保存骨架（≤20 000 字）
 *   · `news`               立即同步金十（首次回填 24h / 之后增量）
 *   · `run` `{slot}`        手动补跑指定时点（只跑这一轮）
 *
 * 五类操作复用同一条路径 ⇒ 路由账只 +1（用户裁决：30 → 31）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { PluginWebRoute } from './context.ts'
import type { AutoTFile, AutoTPlanRec, AutoTResultRec, PrismStore } from './prismStore.ts'
import { COMMISSION_MIN, COMMISSION_RATE, DEFAULT_MAX_POS_PCT, TRANSFER_RATE, LedgerUnreadableError, PrismTradingStore, applyCashFlows, applyFeeCorrection, avgCostFromHistory, capitalOf, feesOf, clampDecision, copyAtCost, dayStartMismatchOf, equityPointOf, isEtfName, markCashFlowsApplied, matchTick, parsePlanInvalidOf, planExpireAtOf, placeDecision, previewCashFlows, productKeyOf, realizedFromIdentity, rebuildFromOrders, upsertEquity, watchPlanIdOf, watchPlansOfOrders, withCapitalSingleSource, type QuoteLite } from './prismAccount.ts'
import { dataHome, type DataStore } from './store.ts'
import type { PrismAccount, PrismDecision, PrismFill, PrismOrder, PrismRun, PrismSettings, PrismState } from '../shared/prism.ts'
import { PRISM_INTERVAL_OPTIONS, PRISM_MAX_TIMES, PRISM_ORDER_SIZE, PRISM_SKELETON_MAX, PRISM_TARGETS } from '../shared/prism.ts'
import { applyPriceCorrection } from './prismCorrection.ts'
import { indexTechTextOf } from './indexTech.ts'
import { candidatesTextOf, type CandidateInput } from './candidateStats.ts'
import { isValidSecid, readPrismLedger } from './prismDeskWrite.ts'
import { backfillNews, incrementalNews } from './prismNews.ts'
import { runPrismAnalysis, type PrismInputs } from './prismPipeline.ts'
import { fetchIndustryOverview, fetchKline, fetchQuotes, fetchTrend, fetchValuationBatch } from './em.ts'
import { factorMetricsOf } from './prismFactors.ts'
import { AUTO_T_RULES, evaluateAutoT } from './prismGates.ts'
import { appendFactorLog, pruneFactorLogs, type FactorLogEntry } from './prismFactorLog.ts'
import { assemblePortfolio } from './portfolio.ts'
import { industryExposureOf, needsIndustryOf, unavailableExposure } from './prismExposure.ts'
import { applyDrawdownGate, drawdownGateOf, evaluationOf, EVAL_MIN_SAMPLE } from './prismEval.ts'
import { prismDeskOf } from './prismData.ts'
import { appendPrismLedger, applyPositionOp, normalizeSecidInput, validateConstraints } from './prismDeskWrite.ts'
import { dayOf, hhmmOf } from './time.ts'

export interface PrismRouteDeps {
  store: PrismStore
  trading: PrismTradingStore
  data: DataStore
  get: (name: string) => unknown
  /** 测试注入；缺省走既有 `fetchQuotes`（不新增源） */
  quotes?: typeof fetchQuotes
  /** 测试注入时钟（run 触发/下单边界用） */
  now?: () => number
  /** 测试注入行业归属取数；缺省走既有 `fetchIndustryOverview`（不新增源） */
  industry?: typeof fetchIndustryOverview
  /** 测试注入基准 K 线（净值点的 benchmarkClose）；缺省走既有 `fetchKline`（不新增源） */
  kline?: typeof fetchKline
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

const readBody = async (req: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > 1_000_000) throw new Error('body too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return null
  return JSON.parse(text) as unknown
}

/** 买入费用预留口径：一笔买入的佣金（万 3，最低 5 元）+ 过户费（万 0.1）；印花税只在卖出收 */
const BUY_FEE_RATE = COMMISSION_RATE + TRANSFER_RATE

const floor2 = (n: number): number => Math.floor(n * 100) / 100
const ceil2 = (n: number): number => Math.ceil(n * 100) / 100
const round2 = (n: number): number => Math.round(n * 100) / 100

export interface BuyBudgetInput {
  cash: number
  /** 总资产（现金 + 实时市值）；缺价不可算 ⇒ null */
  totalAssets: number | null
  /** 持仓市值（算总仓剩余空间用）；缺价不可算 ⇒ null */
  marketValue?: number | null
  /** 最低现金留存（%）：缺省/0 ⇒ 不扣 */
  minCashPct?: number | null
  /** 总仓上限（%）：缺省 ⇒ 不按总仓限制（P0-1：只认 settings 值） */
  maxPosPct?: number | null
  /** 整手折算参考价（元/股）；缺省 ⇒ 只按分取整 */
  refPrice?: number | null
}

/**
 * P0-3 可买额度：**引擎算，模型只读**。
 *
 * `可买额度 = min(现金 − 最低现金留存 − 费用预留, 总仓剩余空间)`，再按 100 股整手向下取整。
 * - 最低现金留存 = 总资产 × `minCashPct`；总资产不可算（持仓缺现价）⇒ 整条写 `—` + 原因；
 * - 费用预留 = max(最低佣金 5 元, 可花金额 × (佣金万 3 + 过户万 0.1))，向上取整（宁可少买，不可超支）；
 * - 总仓剩余 = 总资产 × `maxPosPct` − 持仓市值；未配置 `maxPosPct` ⇒ 不限制（不拿模型自报值补位）。
 */
export interface BuyBudget {
  cash: number
  minCashReserve: number
  feeReserve: number
  /** 现金侧额度（已扣最低现金留存与费用预留） */
  cashBudget: number
  /** 总仓剩余空间（未配置 maxPosPct 或不可算 ⇒ null） */
  totalRoom: number | null
  /** 最终额度（按整手向下取整，元） */
  yuan: number
  /** 按参考价能买的最大整手股数（无参考价 ⇒ null） */
  shares: number | null
  refPrice: number | null
  /** 受哪个维度限制 */
  limitedBy: 'cash' | 'total'
  /** 不可算原因（非 null ⇒ 快照写 `—` + 原因，不拿 0 冒充） */
  reason: string | null
}

export function buyBudgetOf(input: BuyBudgetInput): BuyBudget {
  const cash = Math.max(0, Number.isFinite(input.cash) ? input.cash : 0)
  const totalAssets = typeof input.totalAssets === 'number' && Number.isFinite(input.totalAssets) && input.totalAssets > 0 ? input.totalAssets : null
  let reason: string | null = null
  let minCashReserve = 0
  if (typeof input.minCashPct === 'number' && input.minCashPct > 0) {
    if (totalAssets === null) reason = '总资产不可算（持仓缺现价），无法扣最低现金留存'
    else minCashReserve = round2(totalAssets * input.minCashPct / 100)
  }
  const spendable = Math.max(0, cash - minCashReserve)
  const feeReserve = spendable > 0 ? ceil2(Math.max(COMMISSION_MIN, spendable * BUY_FEE_RATE)) : 0
  const cashBudget = Math.max(0, floor2(spendable - feeReserve))
  let totalRoom: number | null = null
  if (typeof input.maxPosPct === 'number' && totalAssets !== null) {
    if (typeof input.marketValue !== 'number' || !Number.isFinite(input.marketValue)) {
      reason = reason ?? '持仓市值不可算（缺现价），无法算总仓剩余空间'
    } else {
      totalRoom = Math.max(0, round2(totalAssets * input.maxPosPct / 100 - input.marketValue))
    }
  }
  const limit = totalRoom === null ? cashBudget : Math.min(cashBudget, totalRoom)
  const refPrice = typeof input.refPrice === 'number' && Number.isFinite(input.refPrice) && input.refPrice > 0 ? input.refPrice : null
  const shares = refPrice === null ? null : Math.floor(limit / (refPrice * 100)) * 100
  const yuan = refPrice === null ? floor2(limit) : floor2(shares! * refPrice)
  return {
    cash, minCashReserve, feeReserve, cashBudget, totalRoom, yuan, shares, refPrice,
    limitedBy: totalRoom !== null && totalRoom < cashBudget ? 'total' : 'cash',
    reason,
  }
}

/**
 * 账户快照：七项数字/单位必须同时出现（提示词用，缺项写 — 与原因）。
 *
 * P0-2：**缺价不再用成本冒充市值**——与 `clampDecision` 的实时价口径一致：
 * 任一持仓缺现价 ⇒ 市值/总资产/仓位占比/可买额度 一律 `—` + 原因（不拿摊薄成本算权重）。
 * P0-3：`可买额度` 由 `buyBudgetOf` 算好（扣最低现金留存、费用预留、整手），模型不再自己推。
 */
export function accountSnapshotOf(
  account: PrismAccount,
  prices: Readonly<Record<string, number | null>>,
  fills: readonly PrismFill[],
  pendingCount: number,
  now: number = Date.now(),
  options: { minCashPct?: number | null; maxPosPct?: number | null; refPrice?: number | null } = {},
): string {
  const missing = account.positions.filter((p) => typeof prices[p.secid] !== 'number' || !(prices[p.secid]! > 0))
  const missingText = missing.map((p) => p.name).join('、')
  const value = account.positions.reduce((sum, p) => {
    const px = prices[p.secid]
    return sum + (typeof px === 'number' && px > 0 ? p.qty * px : 0)
  }, 0)
  const total = missing.length === 0 ? account.cash + value : null
  const weight = total !== null && total > 0 ? (value / total) * 100 : null
  const budget = buyBudgetOf({
    cash: account.cash,
    totalAssets: total,
    marketValue: total === null ? null : value,
    minCashPct: options.minCashPct ?? null,
    // P0-1：未配置时用引擎安全默认（与 clampDecision 的 effectiveTotal 同一个常量）
    maxPosPct: typeof options.maxPosPct === 'number' ? options.maxPosPct : DEFAULT_MAX_POS_PCT,
    // P0-3：只用来把额度折成整手（元），**不输出股数**——股数按目标标的现价在裁剪时算
    refPrice: options.refPrice ?? null,
  })
  const budgetText = budget.reason !== null
    ? `—（${budget.reason}）`
    : `${budget.yuan.toFixed(2)} 元（现金 ${budget.cash.toFixed(2)} − 最低现金留存 ${budget.minCashReserve.toFixed(2)} − 费用预留 ${budget.feeReserve.toFixed(2)}`
      + `${budget.totalRoom === null ? '' : `；总仓上限剩余 ${budget.totalRoom.toFixed(2)}`}`
      + `${budget.refPrice === null ? '；未取到参考价，未按整手折算' : '；按 100 股整手向下取整（股数按目标标的现价算）'}）`
  const today = dayOf(now)
  const filledToday = fills.filter((f) => dayOf(f.at) === today).length
  return [
    `总资产：${total === null ? `—（${missing.length} 只持仓缺现价：${missingText}；不拿成本冒充市值）` : `${total.toFixed(2)} 元`}`,
    `现金：${account.cash.toFixed(2)} 元`,
    `持仓市值：${total === null ? `—（缺现价未计入：${missingText}）` : `${value.toFixed(2)} 元`}`,
    `当前仓位占比：${weight === null ? (total === null ? '—（同上，缺现价）' : '—（总资产为 0）') : `${weight.toFixed(2)}%`}`,
    `可买额度：${budgetText}`,
    `当日已成交笔数：${filledToday} 笔`,
    `未成交挂单：${pendingCount} 笔`,
    '棱镜持仓明细（模拟盘，权重 = 市值 ÷ 总资产）：',
    ...(account.positions.length === 0
      ? ['—（空仓）']
      : account.positions.map((p) => {
        const px = prices[p.secid]
        const hasPrice = typeof px === 'number' && px > 0
        const mv = hasPrice ? p.qty * px : null
        const w = mv !== null && total !== null && total > 0 ? (mv / total) * 100 : null
        const avg = typeof (p as { avgCost?: number }).avgCost === 'number' ? (p as { avgCost?: number }).avgCost as number : null
        const costText = avg === null
          ? `摊薄成本 ${p.cost.toFixed(3)}（无买入均价，止损暂按此值）`
          : `成本（止损口径=买入均价） ${avg.toFixed(3)}；摊薄成本 ${p.cost.toFixed(3)}（仅展示，不用于止损）`
        return `- ${p.name}（${p.secid}）：${p.qty} 股（可卖 ${p.available} 股），${costText}，现价 ${hasPrice ? (px as number).toFixed(3) : '—（未取到现价）'}，市值 ${mv === null ? '—（缺现价，不用成本冒充）' : mv.toFixed(2)}，权重 ${w === null ? '—' : `${w.toFixed(2)}%`}`
      })),
  ].join('\n')
}

export interface IndustryData {
  map: Record<string, { name: string; pct: number | null }>
  reason?: string
}

/** 行业归属缓存 TTL：10 分钟（与上游 `industry-name` 的 600 s 同名口径） */
const INDUSTRY_TTL_MS = 10 * 60_000
/**
 * 取失败（`reason` 非空）只缓存 60 s：上游恢复后能尽快自愈，又不会因为每 30 s 一次 GET
 * 把 N+1 行业请求打成"持续连发"。
 */
const INDUSTRY_FAIL_TTL_MS = 60_000

/**
 * 按「持仓 secid 集合」缓存行业归属（P2-7）：同一集合在 TTL 内直接用上次结果。
 *
 * 用 `WeakMap` 挂在 `deps` 上（每个路由实例一份）—— 不放模块级：那样测试与
 * 多个插件实例会互相污染。集合变了（加/减仓）⇒ 键变了 ⇒ 必重新取。
 */
const industryCacheOf = new WeakMap<PrismRouteDeps, { key: string; exp: number; value: IndustryData }>()

const industryKeyOf = (secids: readonly string[]): string => [...new Set(secids)].sort().join(',')

const fetchIndustryData = async (deps: PrismRouteDeps, secids: string[]): Promise<IndustryData> => {
  try {
    const map = await (deps.industry ?? fetchIndustryOverview)(secids)
    if (needsIndustryOf(secids.map((secid) => ({ secid }))) && Object.keys(map).length === 0) {
      return { map, reason: '行业归属接口未返回 f127（东财可能限流/熔断；本次记未穿透）' }
    }
    return { map }
  } catch (error) {
    return { map: {}, reason: `行业归属 f127 取数失败（东财限流/熔断或网络不可达）：${String(error).slice(0, 80)}` }
  }
}

const industryDataOf = async (deps: PrismRouteDeps, secids: string[]): Promise<IndustryData> => {
  const key = industryKeyOf(secids)
  const hit = industryCacheOf.get(deps)
  const now = Date.now()
  if (hit !== undefined && hit.key === key && now < hit.exp) return hit.value
  const value = await fetchIndustryData(deps, secids)
  const ttl = value.reason === undefined ? INDUSTRY_TTL_MS : INDUSTRY_FAIL_TTL_MS
  industryCacheOf.set(deps, { key, exp: now + ttl, value })
  return value
}

/** 一条「今日已被风控拒绝」的委托（提示词与去重闸共用） */
export interface RejectedTodayOrder {
  id: string
  secid: string
  name: string
  side: 'buy' | 'sell'
  price: number
  shares: number
  decidedAt: number
  reason: string
}

/**
 * 被拒原因：`skipReason` → `rejectReason` → 当日各轮 `decision.rejects` 对应条目的 `reason` → `—`。
 * 不猜：三级都缺就写 `—`（提示词里不得编原因）。
 */
export function rejectedReasonOf(order: PrismOrder, runs: readonly PrismRun[] = []): string {
  const skip = order.skipReason?.trim() ?? ''
  if (skip !== '') return skip
  const direct = order.rejectReason?.trim() ?? ''
  if (direct !== '') return direct
  for (const run of runs) {
    if (run.day !== order.day) continue
    const hit = run.decision?.rejects.find((r) => r.secid === order.secid && r.side === order.side && r.shares === order.shares && r.price === order.price)
    if (hit !== undefined && hit.reason.trim() !== '') return hit.reason
  }
  return '—'
}

/** 今日（`day` = 北京自然日）被风控拒绝的委托：按 `decidedAt` 倒序，最多 `limit` 条（默认 10） */
export function rejectedTodayOf(
  orders: readonly PrismOrder[],
  day: string,
  runs: readonly PrismRun[] = [],
  limit = 10,
): RejectedTodayOrder[] {
  const fromOrders = orders
    .filter((o) => o.status === 'rejected' && o.day === day)
    .map((o) => ({
      id: o.id,
      secid: o.secid,
      name: o.name,
      side: o.side,
      price: o.price,
      shares: o.shares,
      decidedAt: o.decidedAt,
      reason: rejectedReasonOf(o, runs),
    }))
  // 费用门槛/裁剪在 placeDecision 之前就被拒的委托不会生成 PrismOrder ⇒ 必须从 run.decision.rejects 补进来
  const seen = new Set(fromOrders.map((o) => `${o.secid}|${o.side}|${o.shares}|${o.price}`))
  const fromRuns: RejectedTodayOrder[] = []
  for (const run of runs) {
    if (run.day !== day) continue
    for (const [i, r] of (run.decision?.rejects ?? []).entries()) {
      const key = `${r.secid}|${r.side}|${r.shares}|${r.price}`
      if (seen.has(key)) continue
      seen.add(key)
      fromRuns.push({
        id: `run-${run.startedAt}-${i}`,
        secid: r.secid,
        name: orders.find((o) => o.secid === r.secid)?.name ?? r.secid,
        side: r.side,
        price: r.price,
        shares: r.shares,
        decidedAt: run.startedAt,
        reason: r.reason,
      })
    }
  }
  return [...fromOrders, ...fromRuns].sort((a, b) => b.decidedAt - a.decidedAt).slice(0, limit)
}

/** 提示词里的「今日已被风控拒绝的委托」段落正文；无 ⇒ `—（今日无被拒委托）` */
export function rejectedTodayTextOf(items: readonly RejectedTodayOrder[]): string {
  if (items.length === 0) return '—（今日无被拒委托）'
  return items
    .map((o) => `${hhmmOf(o.decidedAt)} ${o.side === 'buy' ? '买入' : '卖出'} ${o.name} ${o.shares.toLocaleString('en-US')} 股 @${o.price} — 原因：${o.reason}`)
    .join('\n')
}

/**
 * 【ETF 按产品合并】段落（v0.214.0，C 层）。
 *
 * 同一跟踪标的、不同基金公司的 ETF（如 `511130 博时` / `511090 鹏扬` 都是 30 年国债 ETF）
 * 对组合而言是**同一条腿**；分成两行会让模型以为「还没配这条腿」而重复建仓。
 * 只列同键 ≥2 只的组；权重 = 合计市值 ÷ 可计价总市值（与组合总览同一分母）。
 * 缺价 ⇒ `—` + 原因，不拿 0 或成本冒充。
 */
export function etfProductsTextOf(
  positions: ReadonlyArray<{ secid: string; name: string; qty: number; mv: number | null }>,
  totalMv: number,
): string {
  const groups = new Map<string, Array<{ secid: string; name: string; qty: number; mv: number | null }>>()
  for (const p of positions) {
    if (!(p.qty > 0) || !isEtfName(p.name)) continue
    const key = productKeyOf(p.name)
    const list = groups.get(key)
    if (list === undefined) groups.set(key, [p])
    else list.push(p)
  }
  const rows: string[] = []
  for (const [key, members] of groups) {
    if (members.length < 2) continue
    const missing = members.filter((m) => typeof m.mv !== 'number')
    const sumMv = members.reduce((sum, m) => sum + (typeof m.mv === 'number' ? m.mv : 0), 0)
    const mvText = missing.length > 0 ? `—（缺价：${missing.map((m) => m.name).join('、')}）` : `${sumMv.toFixed(2)} 元`
    const weightText = missing.length > 0
      ? '—（合计市值不可算）'
      : !(totalMv > 0) ? '—（可计价总市值 0）' : `${((sumMv / totalMv) * 100).toFixed(2)}%`
    rows.push(`${key}：${members.map((m) => `${m.name}（${m.secid}）${m.qty} 股`).join(' + ')} — 合计权重 ${weightText}，合计市值 ${mvText}`)
  }
  return ['【ETF 按产品合并】', '（同键 = 同一跟踪标的、不同基金公司，属同一条腿；加仓请直接加已持有的那只）', ...(rows.length === 0 ? ['—（无同产品多标的持仓）'] : rows)].join('\n')
}

/** 指数技术面缓存：5 分钟（一轮研判 10 分钟一次，避免每轮 5 条日线全量回源） */
let techCache: { at: number; text: string } | null = null
async function indexTechCachedOf(): Promise<string> {
  if (techCache !== null && Date.now() - techCache.at < 5 * 60_000) return techCache.text
  const text = await indexTechTextOf({
    loadBars: async (secid) => (await fetchKline(secid, 101, 120, 0))?.days ?? null,
  })
  techCache = { at: Date.now(), text }
  return text
}

/** 自动做T 回包：计划/成交/结算 → 界面结构（缺数据一律 null，不编 0） */
export function autoTPayloadOf(
  file: AutoTFile,
  settings: PrismSettings,
  account: PrismAccount,
  today: string,
  orders: Array<{ pairId?: string; status: string; filledShares?: number }> = [],
  degraded = false,
): Record<string, unknown> {
  const cfg = settings.autoT
  // 没有总开关：只要任意一只持仓开启做T，整体即视为运行（v2 设计：人类只开关仓位）
  const enabled = Object.values(cfg?.positions ?? {}).some((v) => v?.enabled === true)
  const positions: Record<string, { enabled: boolean; hold: boolean }> = {}
  for (const p of account.positions) {
    if (p.qty <= 0) continue
    positions[p.secid] = { enabled: cfg?.positions?.[p.secid]?.enabled === true, hold: true }
  }
  const plans = file.plans.filter((p) => p.day === today).map((p) => {
    // 委托已被撤/全部失败 ⇒ 计划如实显示 aborted，不把「等待」挂成僵尸
    const pair = orders.filter((o) => o.pairId === p.pairId)
    const pending = pair.some((o) => o.status === 'pending')
    const filled = pair.filter((o) => o.status === 'filled' || (o.filledShares ?? 0) > 0).length
    const cancelled = pair.some((o) => o.status === 'cancelled' || o.status === 'rejected')
    // R-04：一腿成交 + 另一腿撤/拒 ⇒ open-filled（不是 waiting，也不是 aborted）
    if (filled > 0 && cancelled && !pending) return { ...p, status: 'open-filled' as const }
    return pair.length > 0 && !pending && filled === 0 && (p.status === 'waiting' || p.status === 'planned') ? { ...p, status: 'aborted' as const } : p
  })
  const planIds = new Set(plans.map((p) => p.id))
  const trades = file.trades.filter((t) => planIds.has(t.planId))
  const results = file.results.filter((r) => r.day === today)
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  const sum = (list: Array<{ net?: number | null }>): number | null => {
    if (list.length === 0) return null
    const vals = list.map((x) => num(x.net))
    return vals.every((v): v is number => v !== null) ? vals.reduce((a, b) => a + b, 0) : null
  }
  const statsOf = (list: AutoTResultRec[]): { rounds: number; profit: number | null; winRate: number | null; n: number } => {
    const rounds = list.length
    const profit = sum(list)
    if (rounds === 0) return { rounds: 0, profit: null, winRate: null, n: 0 }
    const wins = list.filter((r) => (num(r.net) ?? 0) > 0).length
    return { rounds, profit, winRate: Math.round((wins / rounds) * 10000) / 100, n: rounds }
  }
  const perPosition: Record<string, ReturnType<typeof statsOf>> = {}
  for (const p of account.positions) {
    perPosition[p.secid] = statsOf(file.results.filter((r) => r.secid === p.secid))
  }
  const effectiveCost: Record<string, number | null> = {}
  for (const p of account.positions) {
    const profit = statsOf(file.results.filter((r) => r.secid === p.secid)).profit
    effectiveCost[p.secid] = p.qty > 0 && profit !== null ? Math.round((p.cost - profit / p.qty) * 1000) / 1000 : p.cost
  }
  return {
    state: degraded ? 'paused' : enabled ? 'running' : 'closed',
    enabled,
    positions,
    today: { rounds: results.length, limit: 2, profit: sum(results), plans, trades },
    stats: statsOf(file.results),
    perPosition,
    effectiveCost,
  }
}

/** 用户配置的硬边界（与骨架冲突时以这里为准；模型必须按这些值填 limits） */
export function goalsTextOf(): string {
  return [
    '【组合目标（用户设定，优先级低于硬风控）】',
    `- 底线：阶段收益必须超过${PRISM_TARGETS.benchmark}指数；`,
    `- 月度目标：≥ +${PRISM_TARGETS.monthPct.toFixed(1)}%/月；年度目标：≥ +${PRISM_TARGETS.yearPct}%/年；`,
    '- 目标不是收益保证；达不到时优先控制回撤与风险约束，不得为追目标突破单票/总仓/止损/费用闸门。',
  ].join('\n')
}

export function limitsTextOf(settings: {
  perStockPct?: number | null; stopLossPct?: number | null; perOrderYuan?: number | null
  maxPosPct?: number | null; maxDDPct?: number | null; minCashPct?: number | null
  minOrderYuan?: number | null; regularOrderMinYuan?: number | null; regularOrderMaxYuan?: number | null
  coreOrderMinYuan?: number | null; coreOrderMaxYuan?: number | null
  industryLimits?: Record<string, number>
}): string {
  const pct = (v: number | null | undefined): string => (typeof v === 'number' ? `${v}%` : '未设置')
  const yuan = (v: number | null | undefined): string => (typeof v === 'number' ? `${v} 元` : '未设置')
  const ind = settings.industryLimits === undefined || Object.keys(settings.industryLimits).length === 0
    ? '未设置'
    : Object.entries(settings.industryLimits).map(([k, v]) => `${k} ${v}%`).join('，')
  return [
    '【约束（用户配置，硬边界）】',
    `单票上限：${pct(settings.perStockPct)}（limits.singlePct 必须填这个值）`,
    `单票止损线：${pct(settings.stopLossPct)}`,
    `单笔金额上限：${yuan(settings.perOrderYuan)}`,
    `单笔金额分层：最低 ${yuan(settings.minOrderYuan ?? PRISM_ORDER_SIZE.minYuan)}；常规建仓 ${yuan(settings.regularOrderMinYuan ?? PRISM_ORDER_SIZE.regularMinYuan)}–${yuan(settings.regularOrderMaxYuan ?? PRISM_ORDER_SIZE.regularMaxYuan)}；核心标的 ${yuan(settings.coreOrderMinYuan ?? PRISM_ORDER_SIZE.coreMinYuan)}–${yuan(settings.coreOrderMaxYuan ?? PRISM_ORDER_SIZE.coreMaxYuan)}`,
    `最大总仓位：${typeof settings.maxPosPct === 'number' ? `${settings.maxPosPct}%（用户配置）` : `${DEFAULT_MAX_POS_PCT}%（默认值；maxPosPct 未设置）`}（limits.totalPct 回显该值；引擎按此裁剪）`,
    `日回撤熔断：${pct(settings.maxDDPct)}`,
    `最低现金留存：${pct(settings.minCashPct)}（引擎已从「可买额度」里扣掉，不得再加回）`,
    `单板块上限：${ind}`,
    '（与研判骨架里的旧数值冲突时，一律以本段配置为准；limits 只回显本段，不得自行推导）',
  ].join('\n')
}

/** 候选池缓存：10 分钟（持仓+自选 50+ 只日线，逐轮全量回源会拖慢研判） */
let candidatesCache: { key: string; at: number; text: string } | null = null
async function candidatesCachedOf(deps: PrismRouteDeps, watch: ReadonlyArray<{ secid: string; name: string }>): Promise<string> {
  const account = deps.trading.account()
  const prices: Record<string, number | null> = {}
  for (const p of account.positions) prices[p.secid] = null
  const held = account.positions
    .map((p) => ({ secid: p.secid, name: p.name, held: true as const }))
    .sort((a, b) => b.secid.localeCompare(a.secid))
  const heldSet = new Set(held.map((h) => h.secid))
  const rest = watch.filter((w) => !heldSet.has(w.secid)).map((w) => ({ secid: w.secid, name: w.name, held: false as const }))
  // 只保留可交易的沪深 A 股 / ETF（港股/美股/期货在引擎里本来就下不了单，列出来只占上下文）
  const list: CandidateInput[] = [...held, ...rest].filter((c) => isValidSecid(c.secid))
  const key = list.map((c) => c.secid).join(',')
  if (candidatesCache !== null && candidatesCache.key === key && Date.now() - candidatesCache.at < 10 * 60_000) return candidatesCache.text
  const text = await candidatesTextOf(list, {
    loadBars: async (secid) => (await fetchKline(secid, 101, 120, 0))?.days ?? null,
    loadValuation: (secids) => fetchValuationBatch(secids),
  })
  candidatesCache = { key, at: Date.now(), text }
  return text
}

/**
 * 自动做T 上下文：把 ATR14 / ATR 分位 / 日均振幅随标的直接给模型，避免「缺数据无法验证门槛」。
 *
 * P0-5：与【因子表】**同一口径**——`factorMetricsOf` + 只用已完成 bar（`date < 今日`），
 * 不再自己用 30 根 K 线（含当日未完成 bar）算 ATR/振幅；门槛数字全部从 `AUTO_T_RULES` 派生，
 * 提示词里不再写 1.5% / 3% 这类硬编码常量。
 */
export async function autoTContextOf(deps: PrismRouteDeps, account: PrismAccount): Promise<string> {
  const cfg = deps.store.settings().autoT
  const anyOn = Object.values(cfg?.positions ?? {}).some((v) => v?.enabled === true)
  if (!anyOn) return '【自动做T·可计划标的】未开启（不要输出 tPlans，给空数组）'
  const rows = account.positions.filter((p) => cfg.positions?.[p.secid]?.enabled === true && p.qty > 0)
  if (rows.length === 0) return '【自动做T·可计划标的】无（没有开启做T的持仓；tPlans 给空数组）'
  const load = deps.kline ?? fetchKline
  const today = dayOf((deps.now ?? Date.now)())
  const pct = (v: number | null): string => (v === null ? '—' : `${v.toFixed(2)}%`)
  const lines = await Promise.all(rows.map(async (p) => {
    const base = `- ${p.name}（${p.secid}）：持仓 ${p.qty}，可卖 ${p.available}，买入均价 ${p.avgCost ?? p.cost}`
    try {
      const k = await load(p.secid, 101, 140, 1)
      // 与 factorRowsOf 完全同口径：剔除当日未完成 bar（date < 今日），再用同一个 factorMetricsOf
      const bars = (k?.days ?? []).filter((b) => b.date < today)
      const m = factorMetricsOf(bars, /ETF|基金/i.test(p.name) ? 'etf' : 'stock')
      if (m === null) return `${base}，ATR14 —（无已完成日K），ATR分位 —（同上），日均振幅 —（同上）`
      return `${base}，ATR14 ${pct(m.atrPct)}（引擎门槛 ≥${AUTO_T_RULES.minAtrPct}%），ATR分位 ${m.atrRank120 === null ? '—' : m.atrRank120.toFixed(1)}（门槛 ≥${AUTO_T_RULES.minAtrRank}），日均振幅 ${pct(m.amp20Pct)}（门槛 ≥${AUTO_T_RULES.minAmpPct}%），已完成 bar ${m.bars} 根`
    } catch (error) {
      return `${base}，ATR14 —（${String((error as Error)?.message ?? error).slice(0, 30)}），ATR分位 —（同上），日均振幅 —（同上）`
    }
  }))
  const autoTFile = deps.trading?.autoT === undefined ? { plans: [] } : await deps.trading.autoT()
  const liveOrders = deps.trading?.orders === undefined ? [] : deps.trading.orders()
  const activePlans = autoTFile.plans
    .filter((p) => p.day === today && (p.status === 'waiting' || p.status === 'planned' || p.status === 'open-filled'))
    .map((p) => {
      const legs = liveOrders.filter((o) => o.pairId === p.pairId && o.channel === 'autoT')
        .map((o) => `${o.side === 'buy' ? '买' : '卖'}${o.leg === 'close' ? '回补' : '开'} ${o.filledShares ?? 0}/${o.shares}@${o.price} ${o.status}`)
        .join('；')
      return `- ${p.name}（${p.secid}）pairId=${p.pairId}：${p.direction === 'sell-first' ? '反T' : '正T'} ${p.shares} 份 @${p.buyPrice}/${p.sellPrice}；状态 ${p.status}${legs === '' ? '' : `；腿：${legs}`}；条件不变回显 pairId 保留`
    })
  return [
    `【自动做T·可计划标的】（只对这些持仓给 tPlans；指标与【因子表】同口径：已完成 bar、前复权；门槛来自引擎 ${AUTO_T_RULES.version}：ATR14 ≥${AUTO_T_RULES.minAtrPct}%、ATR 分位 ≥${AUTO_T_RULES.minAtrRank}%、日均振幅 ≥${AUTO_T_RULES.minAmpPct}%、价差 ≥${AUTO_T_RULES.minSpreadPct}%，直接用）`,
    ...lines,
    ...(activePlans.length === 0 ? [] : ['【今日已有 T 计划（条件不变回显 pairId；条件失效才不报）】', ...activePlans]),
  ].join('\n')
}



/** 标的策略分类（R-策略）：按用户描述的持有逻辑给出不同 playbook；目标仓位未配置时不猜具体数字 */
function strategyRowOf(name: string, group: string): { kind: string; target: string; playbook: string } {
  if (name.includes('长鑫')) return {
    kind: '指数纳入事件',
    target: '由智能体按信息判断',
    playbook: '12 月指数纳入前择时低位分批补充；不追高、不在单日脉冲打满；事件兑现前保留底仓，事件后按利好兑现节奏评估',
  }
  if (name.includes('招商轮船')) return {
    kind: '周期长持',
    target: '由智能体按信息判断',
    playbook: '等 2027Q1 财报验证；底仓不动，区间反复做 T 降本；每次 T 不超过计划量 1/3，不用 T 改变长期方向',
  }
  if (/红利增长|价值投资|长期投资/.test(group)) return { kind: '价值/红利长持', target: '由智能体按信息判断', playbook: '低波底仓，跌了按正超额补、涨到拥挤再平衡；不追题材' }
  if (group === 'VLCC') return { kind: '周期长持', target: '由智能体按信息判断', playbook: '等运价/季报验证，底仓+区间 T，不在运价脉冲顶部加仓' }
  if (/机器人|光模块|英伟达链|华为昇腾|国产链|国产半导体|消费电子|MLCC/.test(group)) return { kind: '题材成长', target: '由智能体按信息判断', playbook: '位置/拥挤度决定节奏，L2 确认才加；强势但拥挤只观察，回撤再评估' }
  if (group === '创新药') return { kind: '事件成长', target: '由智能体按信息判断', playbook: '等临床/审批催化，分批，不在单一消息日追高' }
  if (/游戏|影视传媒/.test(group)) return { kind: '题材短线', target: '由智能体按信息判断', playbook: '只做有催化的强势段，跌破关键位退出，不长期补跌' }
  return { kind: '观察', target: '由智能体按信息判断', playbook: '按大盘风格与个股相对强弱决定，不套用长鑫/招商轮船模板' }
}

function strategyContextOf(deps: PrismRouteDeps, watch: ReadonlyArray<{ secid: string; name: string }>): string {
  const data = deps.data.watchData()
  const groupOf = new Map<string, string>()
  for (const g of data.groups) for (const i of data.items) if (i.groupId === g.id) groupOf.set(i.secid, g.name)
  const held = new Set(deps.trading.account().positions.map((p) => p.secid))
  const targets = new Map(deps.store.targets().map((t) => [t.secid, t]))
  const rows: string[] = []
  for (const p of deps.trading.account().positions) {
    const r = strategyRowOf(p.name, groupOf.get(p.secid) ?? '')
    const t = targets.get(p.secid)
    rows.push(`- ${p.name}（${p.secid}，持仓）：${r.kind}；目标 ${t === undefined ? '待本轮智能体制定' : `${t.targetPct.toFixed(2)}%`}；${r.playbook}`)
  }
  for (const w of watch) {
    if (held.has(w.secid)) continue
    if (!/长鑫|招商轮船/.test(w.name)) continue
    const r = strategyRowOf(w.name, groupOf.get(w.secid) ?? '')
    const t = targets.get(w.secid)
    rows.push(`- ${w.name}（${w.secid}，自选）：${r.kind}；目标 ${t === undefined ? '待本轮智能体制定' : `${t.targetPct.toFixed(2)}%`}；${r.playbook}`)
  }
  return ['【策略表（按标的类型，不套同一模板）】', ...rows].join('\n')
}

/** 目标与缺口：把“目标仓位”变成可计算的缺口；现金拖累方程每轮注入 */
function targetGapContextOf(
  account: PrismAccount,
  quotes: Record<string, { price?: number | null } | undefined>,
  targets: ReadonlyArray<{ secid: string; name?: string; targetPct: number; kind?: string }>,
  settings: { minCashPct?: number | null },
): string {
  const priceOf = (secid: string): number | null => {
    const p = quotes[secid]?.price
    return typeof p === 'number' && Number.isFinite(p) && p > 0 ? p : null
  }
  const valueOf = (p: { secid: string; qty: number; cost: number }): number => p.qty * (priceOf(p.secid) ?? p.cost)
  const positionsValue = account.positions.reduce((sum, p) => sum + valueOf(p), 0)
  const total = account.cash + positionsValue
  const bySecid = new Map(targets.map((t) => [t.secid, t]))
  const rows: string[] = []
  for (const p of account.positions) {
    const t = bySecid.get(p.secid)
    const weight = total > 0 ? (valueOf(p) / total) * 100 : 0
    if (t === undefined) rows.push(`- ${p.name}（${p.secid}）：当前 ${weight.toFixed(2)}%；目标 待本轮制定`)
    else rows.push(`- ${p.name}（${p.secid}）：当前 ${weight.toFixed(2)}%；目标 ${t.targetPct.toFixed(2)}%；缺口 ${(t.targetPct - weight).toFixed(2)}pct`)
  }
  for (const t of targets) {
    if (account.positions.some((p) => p.secid === t.secid)) continue
    rows.push(`- ${t.name ?? t.secid}（${t.secid}）：当前 0.00%；目标 ${t.targetPct.toFixed(2)}%；缺口 +${t.targetPct.toFixed(2)}pct`)
  }
  const cashPct = total > 0 ? (account.cash / total) * 100 : 0
  const riskPct = Math.max(0, 100 - cashPct)
  const monthly = 1.5
  const required = riskPct > 0 ? monthly / (riskPct / 100) : null
  const targetCash = Math.max(typeof settings.minCashPct === 'number' ? settings.minCashPct : 0, 8)
  const deployable = Math.max(0, cashPct - targetCash)
  return [
    '【目标与缺口（引擎算数，目标由智能体制定）】',
    ...(rows.length === 0 ? ['- 尚未有目标仓位；本轮必须在 targets 中给出持仓/拟操作标的的目标。'] : rows),
    `现金 ${cashPct.toFixed(2)}%，风险资产 ${riskPct.toFixed(2)}%；月度目标 +${monthly.toFixed(1)}% 对应风险资产需 +${required === null ? '—' : `${required.toFixed(2)}%`}/月。`,
    `目标现金下限 ${targetCash.toFixed(1)}%；可部署 ${deployable.toFixed(2)}pct；按每周部署 25% 约 ${(deployable * 0.25).toFixed(2)}pct/周。`,
  ].join('\n')
}

/** 市场风格代理（R-风格）：用持仓宽基 ETF 与自选分组的中位 5 日动量做比较；不是全市场口径 */
async function styleContextOf(deps: PrismRouteDeps, watch: ReadonlyArray<{ secid: string; name: string }>): Promise<string> {
  const rows: Array<Record<string, unknown>> = await factorRowsOf(deps, watch).catch(() => [])
  const bySecid = new Map<string, Record<string, unknown>>(rows.map((r) => [String(r['secid']), r]))
  const retOf = (secid: string): number | null => {
    const v = bySecid.get(secid)?.['ret5']
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }
  const median = (xs: number[]): number | null => {
    if (xs.length === 0) return null
    const a = [...xs].sort((x, y) => x - y)
    return a[Math.floor(a.length / 2)] ?? null
  }
  const broadRe = /沪深300|中证500|中证1000|上证50|科创50|创业板|A50/
  const broad = deps.trading.account().positions.filter((p) => broadRe.test(p.name)).map((p) => retOf(p.secid)).filter((v): v is number => v !== null)
  const broadRet = median(broad)
  const groups = deps.data.watchData().groups.filter((g) => g.archived !== true)
  const stats: Array<{ name: string; ret: number; breadth: number; n: number; names: string[] }> = []
  for (const g of groups) {
    const groupItems = deps.data.watchData().items.filter((i) => i.groupId === g.id)
    const vals = groupItems.map((i) => retOf(i.secid)).filter((v): v is number => v !== null)
    const ret = median(vals)
    if (ret === null || vals.length < 3) continue
    const breadth = broadRet === null ? 0 : vals.filter((v) => v > broadRet).length / vals.length
    const names = groupItems.map((i) => ({ name: i.name, ret: retOf(i.secid) })).filter((x): x is { name: string; ret: number } => x.ret !== null).sort((a, b) => b.ret - a.ret).slice(0, 3).map((x) => `${x.name} ${x.ret >= 0 ? '+' : ''}${x.ret.toFixed(2)}%`)
    stats.push({ name: g.name, ret, breadth, n: vals.length, names })
  }
  stats.sort((a, b) => b.ret - a.ret)
  const top = stats.slice(0, 3)
  const themeAvg = median(stats.map((x) => x.ret))
  let label = '均衡/不明'
  if (broadRet !== null && top.length > 0 && top[0]!.ret - broadRet >= 1.5 && top[0]!.breadth >= 0.6) label = '重题材轻指数'
  else if (broadRet !== null && themeAvg !== null && broadRet - themeAvg >= 1.5) label = '重指数轻题材'
  const pct = (v: number | null): string => (v === null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`)
  return [
    '【市场风格（引擎代理口径；不是全市场统计）】',
    `判定：${label}。宽基代理（持仓宽基 ETF）5 日动量中位 ${pct(broadRet)}；自选分组中位 ${pct(themeAvg)}。`,
    ...stats.map((x) => `- ${x.name}：5 日动量中位 ${pct(x.ret)}，强于宽基比例 ${(x.breadth * 100).toFixed(0)}%（n=${x.n}）；代表 ${x.names.join(' / ') || '—'}`),
    '口径：自选分组代理 + 持仓宽基 ETF，不包含涨跌家数/涨停家数/板块成交额；风格判断只作事实，不单独构成买卖建议。',
  ].join('\n')
}

/** 外盘/大宗只读快照（5 分钟缓存；缺数据写 —，不拿 A 股代理） */
let macroCache: { at: number; text: string } | null = null
async function macroContextOf(deps: PrismRouteDeps): Promise<string> {
  if (macroCache !== null && Date.now() - macroCache.at < 5 * 60_000) return macroCache.text
  const ids = ['100.SPX', '100.NDX', '100.DJI', '100.HSI', '100.KOSPI200', '100.SX5E', '100.FCHI', '101.GC00Y', '101.CL00Y', '101.SI00Y', '101.HG00Y']
  const q = await (deps.quotes ?? fetchQuotes)(ids).catch(() => ({}))
  const fmt = (id: string, name: string): string => {
    const r = (q as Record<string, { price?: number | null; pct?: number | null; at?: number }>)[id]
    if (r === undefined || typeof r.price !== 'number') return `- ${name}：—（未取到）`
    const pct = typeof r.pct === 'number' ? `${r.pct >= 0 ? '+' : ''}${r.pct.toFixed(2)}%` : '—'
    const at = typeof r.at === 'number' && r.at > 0 ? ` · ${hhmmOf(r.at)}` : ''
    return `- ${name}：${r.price}（${pct}）${at}`
  }
  const text = ['【外盘与大宗（只读事实；缺失写 —，不得用 A 股代理）】',
    fmt('100.SPX', '标普500'), fmt('100.NDX', '纳斯达克100'), fmt('100.DJI', '道指'), fmt('100.HSI', '恒生'),
    fmt('100.KOSPI200', '韩国KOSPI200'), fmt('100.SX5E', '欧洲斯托克50'), fmt('100.FCHI', '法国CAC40'),
    fmt('101.GC00Y', '黄金'), fmt('101.CL00Y', '原油'), fmt('101.SI00Y', '白银'), fmt('101.HG00Y', '铜')].join('\n')
  macroCache = { at: Date.now(), text }
  return text
}

/** 因子库行数据（前端抽屉用）：持仓 + 自选，PIT 日线，5 分钟缓存 */
/** 日内因子：VWAP 偏离、当日位置、量能节奏（只对持仓算，最多 11 只） */
async function intradayFactorsOf(secid: string): Promise<{ vwapDevPct: number | null; posDay: number | null; rvol: number | null }> {
  const trend = await fetchTrend(secid, 5).catch(() => null)
  const pts = trend?.points ?? []
  if (pts.length < 10) return { vwapDevPct: null, posDay: null, rvol: null }
  const today = dayOf(Date.now())
  const todayPts = pts.filter((p) => dayOf(p.t) === today)
  const use = todayPts.length >= 10 ? todayPts : pts.filter((p) => dayOf(p.t) === dayOf(pts[pts.length - 1]!.t))
  const last = use[use.length - 1]
  if (last === undefined) return { vwapDevPct: null, posDay: null, rvol: null }
  const vwap = last.avg ?? (use.every((p) => p.amount !== undefined && p.vol !== null)
    ? use.reduce((a, p) => a + (p.amount ?? 0), 0) / Math.max(1, use.reduce((a, p) => a + (p.vol ?? 0) * 100, 0))
    : null)
  const vwapDevPct = vwap !== null && vwap > 0 ? (last.price / vwap - 1) * 100 : null
  const hi = Math.max(...use.map((p) => p.price))
  const lo = Math.min(...use.map((p) => p.price))
  const posDay = hi > lo ? ((last.price - lo) / (hi - lo)) * 100 : null
  // RVOL：今日累计量 ÷ 过去 5 日同一时刻累计量均值
  const byDay = new Map<string, typeof use>()
  for (const p of pts) { const d = dayOf(p.t); byDay.set(d, [...(byDay.get(d) ?? []), p]) }
  const cutoff = Number(hhmmOf(last.t).replace(':', ''))
  const cum = (arr: typeof use): number => arr.filter((p) => Number(hhmmOf(p.t).replace(':', '')) <= cutoff).reduce((a, p) => a + (p.vol ?? 0), 0)
  const todayCum = cum(use)
  const prior = [...byDay.entries()].filter(([d]) => d !== dayOf(last.t)).slice(-5).map(([, arr]) => cum(arr))
  const priorAvg = prior.length >= 2 ? prior.reduce((a, b) => a + b, 0) / prior.length : null
  const rvol = priorAvg !== null && priorAvg > 0 ? todayCum / priorAvg : null
  return { vwapDevPct, posDay, rvol }
}

let factorRowsCache: { key: string; at: number; rows: Array<Record<string, unknown>> } | null = null
async function factorRowsOf(deps: PrismRouteDeps, watch: ReadonlyArray<{ secid: string; name: string }>): Promise<Array<Record<string, unknown>>> {
  const account = deps.trading.account()
  const held = account.positions.map((p) => ({ secid: p.secid, name: p.name, held: true }))
  const seen = new Set(held.map((h) => h.secid))
  const rest = watch.filter((w) => !seen.has(w.secid)).slice(0, 120).map((w) => ({ ...w, held: false }))
  const list = [...held, ...rest].filter((x) => isValidSecid(x.secid))
  const key = list.map((x) => `${x.secid}:${x.held ? 1 : 0}`).join(',')
  if (factorRowsCache !== null && factorRowsCache.key === key && Date.now() - factorRowsCache.at < 5 * 60_000) return factorRowsCache.rows
  const today = dayOf(Date.now())
  const loadK = deps.kline ?? fetchKline
  const rows = await Promise.all(list.map(async (x) => {
    const pos = account.positions.find((p) => p.secid === x.secid)
    const base = { secid: x.secid, name: x.name, held: x.held, qty: pos?.qty ?? null, available: pos?.available ?? null, asOf: today }
    try {
      const k = await loadK(x.secid, 101, 140, 1)
      const bars = (k?.days ?? []).filter((b) => b.date < today)
      const m = factorMetricsOf(bars, /ETF|基金/i.test(x.name) ? 'etf' : 'stock')
      if (m === null) return { ...base, missing: '无日K' }
      const intra = x.held ? await intradayFactorsOf(x.secid).catch(() => ({ vwapDevPct: null, posDay: null, rvol: null })) : { vwapDevPct: null, posDay: null, rvol: null }
      const cap = pos !== undefined ? Math.floor((pos.qty * 0.2) / 100) * 100 : 0
      const fillMinutes = m.adv20 !== null && m.adv20 !== undefined && m.adv20 > 0 && cap > 0 ? cap / ((m.adv20 / 240) * 0.1) : null
      return { ...base, ...m, ...intra, fillMinutes, missing: null }
    } catch (e) {
      return { ...base, missing: String((e as Error)?.message ?? e).slice(0, 40) }
    }
  }))
  factorRowsCache = { key, at: Date.now(), rows }
  return rows
}

/** 主决策因子表：持仓 + 自选，日线只用已完成 bar，现价来自行情摘要；5 分钟缓存 */
async function factorsCachedOf(deps: PrismRouteDeps, watch: ReadonlyArray<{ secid: string; name: string }>): Promise<string> {
  const rows = await factorRowsOf(deps, watch)
  const f = (v: unknown, d = 2): string => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—')
  const text = ['【因子表（factor-v2；PIT：日线只用已完成 bar、前复权；日内为持仓实时；收益/波动为 %）】', ...rows.map((r) => {
    if (r['missing'] != null) return `- ${String(r['name'])}（${String(r['secid'])}）：—（${String(r['missing'])}）`
    const base = `- ${String(r['name'])}（${String(r['secid'])}）：收 ${f(r['lastClose'])}；ATR ${f(r['atrPct'])}%/分位 ${f(r['atrRank120'], 0)}；日均振幅 ${f(r['amp20Pct'])}%；ADX14 ${f(r['adx14'], 1)}；+DI ${f(r['plusDi14'], 1)}/−DI ${f(r['minusDi14'], 1)}；BBW20 ${f(r['bbw20'], 2)}%（带宽/中轨）；MFI14 ${f(r['mfi14'], 1)}（0–100）；MA20偏离 ${f(r['distMa20Pct'])}%/MA60偏离 ${f(r['distMa60Pct'])}%；RSI ${f(r['rsi14'], 0)}；20日位置 ${f(r['pos20'], 0)}；5/20/60日 ${f(r['ret5'])}/${f(r['ret20'])}/${f(r['ret60'])}%；趋势效率 ${f(r['eff20'], 0)}；截至 ${String(r['barDate'] ?? '—')}`
    const extra = [
      r['vwapDevPct'] !== null && r['vwapDevPct'] !== undefined ? `VWAP偏离 ${f(r['vwapDevPct'])}%` : null,
      r['posDay'] !== null && r['posDay'] !== undefined ? `当日位置 ${f(r['posDay'], 0)}` : null,
      r['adv20'] !== null && r['adv20'] !== undefined ? `ADV20 ${f(Number(r['adv20']) / 1e8)}亿` : null,
      r['fillMinutes'] !== null && r['fillMinutes'] !== undefined ? `预计成交 ${f(r['fillMinutes'], 1)}分` : null,
      r['onshare20'] !== null && r['onshare20'] !== undefined ? `隔夜贡献 ${f(r['onshare20'], 0)}%` : null,
      r['rvol'] !== null && r['rvol'] !== undefined ? `量能节奏 ${f(r['rvol'])}` : null,
      r['rvolDaily'] !== null && r['rvolDaily'] !== undefined ? `RVOL(昨) ${f(r['rvolDaily'])}` : null,
      r['obvSlope20'] !== null && r['obvSlope20'] !== undefined ? `OBV20 ${f(r['obvSlope20'])}%（20日量能净额/均量×20）` : null,
      r['distLimitUpPct'] !== null && r['distLimitUpPct'] !== undefined ? `距涨停 ${f(r['distLimitUpPct'])}%` : null,
    ].filter((x): x is string => x !== null)
    return extra.length > 0 ? `${base}；${extra.join('；')}` : base
  })].join('\n')
  return text
}

/** 回撤闸门复位后的再风险提示：防止“降仓棘轮”把一次减仓变成永久低仓 */
function reRiskContextOf(deps: PrismRouteDeps): string {
  const st = deps.store.settings()
  const prev = deps.store.runs().at(-1)?.drawdown ?? null
  if (prev?.triggered !== true) return ''
  const g = drawdownGateOf(deps.trading.equity(), prev, Date.now(), {
    dailyLimitPct: typeof st.maxDDPct === 'number' ? st.maxDDPct : 3,
    cumulativeLimitPct: typeof st.maxCumDDPct === 'number' ? st.maxCumDDPct : 10,
    baseAt: st.gateBaseAt,
  })
  if (g.triggered) return ''
  const eq = deps.trading.equity().at(-1)
  const cashPct = eq === undefined || eq.equity <= 0 ? null : (deps.trading.account().cash / eq.equity) * 100
  return [
    '【再风险（闸门刚复位）】',
    `上一轮回撤闸门曾触发并压过总仓；现在状态为「${g.status}」，目标总仓 ${g.targetTotalPct}%、现金下限 ${g.cashMinPct}%。`,
    `当前现金 ${cashPct === null ? '—' : `${cashPct.toFixed(2)}%`}。不得把上一轮的 40% 当成新常态；按【目标与缺口】分 3 批恢复，先给至少一条带触发价/时间兜底的再风险计划。`,
  ].join('\n')
}

export const prismInputsOf = async (deps: PrismRouteDeps, slot = ''): Promise<PrismInputs> => {
  const watch = deps.data.watchData().items
  const port = deps.data.portData()
  const account = deps.trading.account()
  // P0-2：棱镜持仓的 secid 也必须在本次行情请求里——否则快照只能写「缺现价」（不能拿成本顶）
  const secids = [...new Set([...watch.map((w) => w.secid), ...port.items.map((p) => p.secid), ...account.positions.map((p) => p.secid)])]
  const quotes = await loadQuotes(deps, secids).catch(() => ({}))
  const assembly = assemblePortfolio(port.groups, port.items, deps.data.ledgerEntries(), quotes)
  const positions = assembly.view.positions
    .filter((p) => p.qty > 0)
    .map((p) => `${p.name}（${p.secid}）：${p.qty} 股，成本 ${p.avgCost.toFixed(3)}`)
    .join('\n')
  const products = etfProductsTextOf(
    assembly.view.positions.map((p) => ({ secid: p.secid, name: p.name, qty: p.qty, mv: typeof p.mv === 'number' ? p.mv : null })),
    assembly.view.grand.totalMv,
  )
  const quoteText = secids
    .map((secid) => {
      const q = quotes[secid]
      if (q === undefined || q.price === null) return `${secid}：—（未取到行情）`
      // 缺 pct（上游未给/测试桩）⇒ 写 —，不拿 undefined 崩掉整段上下文
      const pct = typeof q.pct === 'number' && Number.isFinite(q.pct) ? `${q.pct.toFixed(2)}%` : '—'
      return `${q.name ?? secid}：${q.price}（${pct}）`
    })
    .join('\n')
  const allOrders = deps.trading.orders()
  const pending = allOrders.filter((o) => o.status === 'pending')
  const accountPrices: Record<string, number | null> = {}
  for (const p of account.positions) accountPrices[p.secid] = quotes[p.secid]?.price ?? null
  const settingsNow = deps.store.settings()
  // P0-3：整手折算参考价 = 可交易候选里最低的现价（对预算的折扣最小）；没有可用行情 ⇒ null（只按分取整）
  const tradablePrices = secids
    .filter((secid) => isValidSecid(secid))
    .map((secid) => quotes[secid]?.price)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
  const accountSnapshot = accountSnapshotOf(account, accountPrices, deps.trading.fills(), pending.length, (deps.now ?? Date.now)(), {
    minCashPct: settingsNow.minCashPct ?? null,
    // P0-1：与 clamp 同一个安全默认（未配置 maxPosPct 时按 95% 算总仓剩余）
    maxPosPct: typeof settingsNow.maxPosPct === 'number' ? settingsNow.maxPosPct : DEFAULT_MAX_POS_PCT,
    refPrice: tradablePrices.length === 0 ? null : Math.min(...tradablePrices),
  })
  const pendingText = pending.length === 0
    ? '—'
    : pending.map((o) => `${o.id}${o.channel === 'autoT' ? ` [T${o.leg === 'close' ? '回补' : '开'}]` : ''} ${o.side === 'buy' ? '买' : '卖'} ${o.name} ${o.shares}@${o.price} ${o.status}${typeof o.planId === 'string' ? ` [条件单 ${o.planStatus ?? 'pending'}${o.planExpireDay ? `，到期 ${o.planExpireDay}` : ''}]` : ''}`).join('\n')
  const news = deps.store.news().items.slice().sort((a, b) => (a.time < b.time ? 1 : -1))
  const industryData = await industryDataOf(deps, account.positions.map((p) => p.secid))
  const exposure = industryExposureOf(account, accountPrices, industryData.map, deps.store.settings().industryLimits ?? {}, industryData.reason)
  const exposureText = exposure.state === 'unavailable'
    ? `—（${exposure.reason ?? '行业归属不可用'}）`
    : exposure.rows.length === 0
      ? '—（无持仓与现金）'
      : exposure.rows.map((r) => `${r.name}：${r.weight.toFixed(2)}%（市值 ${r.value.toFixed(2)}${r.limitPct === null ? '' : `，上限 ${r.limitPct}%`}）`).join('\n') +
        `\n已归类 ${exposure.classifiedPct.toFixed(2)}% + 未归类 ${exposure.unclassifiedPct.toFixed(2)}% = 100.00%`
  // 今日（北京时间）已被风控拒绝的委托：模型必须看见上一轮为何被拒，避免按周期重复提交
  const rejectedText = rejectedTodayTextOf(rejectedTodayOf(allOrders, dayOf((deps.now ?? Date.now)()), deps.store.runs()))
  const stRound = deps.store.settings()
  const nowMs = (deps.now ?? Date.now)()
  const priorPlan = deps.store.planState()
  // 条件计划状态（v0.267.0）：过期/失效/替换必须回灌给模型，不许只显示「待成交」
  const priorWatchPlans = (priorPlan?.watchPlans ?? []) as Array<{ secid: string; side: string; shares: number; triggerPrice: number; expireAt?: string | null; status?: string; statusReason?: string | null }>
  const planText = priorPlan === null || priorPlan.day !== dayOf(nowMs)
    ? '【上一轮决策与计划状态】—（今日上一轮无记录）'
    : `【上一轮决策与计划状态】${priorPlan.roundType} · ${priorPlan.tPlanPairIds.length} 条 T 计划 · ${priorPlan.mainOrderIds.length} 笔主单 · ${priorWatchPlans.length} 条条件计划${priorPlan.note === null ? '' : `；上轮 note：${priorPlan.note}`}。失败原因只作事实，本轮独立判断。`
      + (priorWatchPlans.length === 0 ? '' : `\n条件计划：${priorWatchPlans.map((p) => `${p.secid} ${p.side} ${p.shares}@${p.triggerPrice}${p.expireAt ? `（到期 ${p.expireAt}）` : ''}［${p.status ?? 'pending'}${p.statusReason ? `：${p.statusReason}` : ''}］`).join('；')}`)
  const hm = hhmmOf(nowMs)
  const mins = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5))
  const closeMins = mins < 11 * 60 + 30 ? 11 * 60 + 30 : mins < 13 * 60 ? 13 * 60 : 15 * 60
  const roundType = slot === '09:30' || slot === '13:00' ? '开盘计划' : '常规执行'
  const roundText = `【本轮时点与节奏】周期 ${stRound.intervalSec ?? 600} 秒；轮次 ${roundType}；触发时点 ${slot || hm}；距收盘 ${Math.max(0, closeMins - mins)} 分钟；当前 ${hm}（北京时间）。短周期只做小调整，不要每轮重写计划；尾盘 30 分钟内不再开新 T。`
  return {
    positions,
    products,
    account: accountSnapshot,
    round: roundText,
    plan: planText,
    macro: await macroContextOf(deps).catch(() => '【外盘与大宗】—（取数失败）'),
    style: await styleContextOf(deps, watch).catch(() => '【市场风格】—（取数失败）'),
    quotes: `${quoteText}\n【待成交挂单】\n${pendingText}\n【今日已被风控拒绝的委托】\n${rejectedText}`,
    news,
    skeleton: deps.store.skeleton(),
    exposure: exposureText,
    tech: await indexTechCachedOf().catch(() => '【指数技术面（由本地日线计算；缺数据写 —）】\n—（本轮取数失败）'),
    factors: await factorsCachedOf(deps, watch).catch(() => '【因子表】\n—（本轮取数失败）'),
    candidates: await candidatesCachedOf(deps, watch).catch(() => '【候选池（持仓 + 自选）】\n—（本轮取数失败）'),
    limits: limitsTextOf(deps.store.settings()),
    goal: goalsTextOf(),
    strategy: strategyContextOf(deps, watch),
    targetGap: targetGapContextOf(account, quotes, deps.store.targets(), settingsNow),
    reRisk: reRiskContextOf(deps),
    autoT: await autoTContextOf(deps, account).catch(() => '【自动做T·可计划标的】\n—（ATR/振幅取数失败，本轮不要给 tPlans）'),
    drawdown: (() => {
      const st = deps.store.settings()
      const g = drawdownGateOf(deps.trading.equity(), deps.store.runs().at(-1)?.drawdown ?? null, Date.now(), {
        dailyLimitPct: typeof st.maxDDPct === 'number' ? st.maxDDPct : 3,
        cumulativeLimitPct: typeof st.maxCumDDPct === 'number' ? st.maxCumDDPct : 10,
        baseAt: st.gateBaseAt,
      })
      const pct = (v: number | null): string => (v === null ? '—（样本不足）' : `${v.toFixed(2)}%`)
      return `【回撤闸门（引擎判定，先于你的决策）】\n日跌幅 ${pct(g.dailyPct)}；累计回撤 ${pct(g.cumulativePct)}；状态：${g.status}${g.triggered ? `（本轮新买单会被直接拒绝；目标总仓 ${g.targetTotalPct}%、现金下限 ${g.cashMinPct}%）` : ''}`
    })(),
  }
}

const kickNews = (store: PrismStore): void => {
  if (process.env.NODE_TEST_CONTEXT !== undefined) return
  const status = store.news().status
  const task = status.state === 'ready' ? incrementalNews(store) : backfillNews(store)
  void task.catch(() => undefined)
}

const loadQuotes = (deps: PrismRouteDeps, secids: string[]): Promise<Record<string, import('../shared/model.ts').QuoteRow>> =>
  (deps.quotes ?? fetchQuotes)(secids)

const quoteLiteOf = async (deps: PrismRouteDeps, secids: string[]): Promise<Record<string, QuoteLite>> => {
  const rows = await loadQuotes(deps, secids).catch(() => ({}))
  const out: Record<string, QuoteLite> = {}
  for (const secid of secids) {
    const q = rows[secid]
    if (q !== undefined) out[secid] = { name: q.name, price: q.price, prev: q.prev }
  }
  return out
}

const copyRowsOf = async (deps: PrismRouteDeps): Promise<Array<{ secid: string; name: string; qty: number; cost: number }>> => {
  const port = deps.data.portData()
  const secids = port.items.map((p) => p.secid)
  const quotes = await loadQuotes(deps, secids).catch(() => ({}))
  const view = assemblePortfolio(port.groups, port.items, deps.data.ledgerEntries(), quotes).view
  // 用户口径：复制主插件**摊薄成本**（不是移动加权 avgCost）
  return view.positions.filter((p) => p.qty > 0).map((p) => ({ secid: p.secid, name: p.name, qty: p.qty, cost: p.dilutedCost ?? p.avgCost }))
}

/**
 * 每天一个净值点（缺价按成本）；同日覆盖。
 *
 * P2-7：**只有净值点真的变了才写盘** —— 同日最新点的 `cash`/`equity` 与本次相同就跳过
 * （页面每 30 s 一次 GET，旧实现每次都是一次 2.8 KB 原子写 + 一次基准 K 线取数）。
 * 跨日（或还没有任何点）必写。返回 `true` = 真的落盘。
 *
 * `quotes` 可由调用方传入（GET 本来就要取同一份行情，别取两次）；缺省自己取。
 */
/** 净值点只在开盘后记录：盘前 GET 会把「今日盘前价」写到上一交易日名下（审计 B1） */
export function equityRecordAllowed(hhmm: string): boolean {
  return hhmm >= '09:30'
}

const recordEquity = async (deps: PrismRouteDeps, now = Date.now(), quotesGiven?: Record<string, QuoteLite>): Promise<boolean> => {
  const preOpen = !equityRecordAllowed(hhmmOf(now))
  const account = deps.trading.account()
  const before = deps.trading.equity()
  const last = before.at(-1) ?? null
  const quotes = quotesGiven ?? (await quoteLiteOf(deps, account.positions.map((p) => p.secid)).catch(() => ({})))
  const priceOf = (secid: string): number | null => quotes[secid]?.price ?? null
  // 先用**不含基准**的净值判断要不要写：跳过时连基准 K 线都不用取
  const probe = equityPointOf(account, priceOf, now, null)
  // 盘前只拦「会覆盖上一交易日收盘」的写入；当天还没有点（新账本）时允许建首个点
  if (preOpen && probe.day !== dayOf(now)) return false
  if (last !== null && last.day === probe.day && last.cash === probe.cash && last.equity === probe.equity) return false
  let benchmarkClose: number | null = null
  try {
    const k = await (deps.kline ?? fetchKline)('1.000300', 101, 1)
    const close = k?.days.at(-1)?.close
    benchmarkClose = typeof close === 'number' && Number.isFinite(close) ? close : null
  } catch { benchmarkClose = null }
  const point = equityPointOf(account, priceOf, now, benchmarkClose)
  const warning = dayStartMismatchOf(account, before)
  if (warning !== null) console.warn(`[tradewatcher] 棱镜净值口径告警：${warning}`)
  if (warning !== null) point.warnings = [warning]
  await deps.trading.saveEquity(upsertEquity(before, point))
  return true
}

interface ModelCatalog {
  providers: Array<{ id: string; name: string }>
  models: Record<string, string[]>
  error: string | null
}

let catalogCache: { at: number; value: ModelCatalog } | null = null

/** 宿主可用模型（60s 缓存）；拿不到 ⇒ providers 空 + error（页面退化为自由输入） */
const modelCatalogOf = async (get: (n: string) => unknown): Promise<ModelCatalog> => {
  if (catalogCache !== null && Date.now() - catalogCache.at < 5_000) return catalogCache.value
  try {
    const llm = get('llm') as {
      listProviders?: () => Array<{ id?: unknown; name?: unknown }>
      listModels?: (provider: string) => Promise<Array<{ id?: unknown }>>
    } | undefined
    const providers = (llm?.listProviders?.() ?? [])
      .filter((p): p is { id: string; name?: unknown } => typeof p.id === 'string')
      .map((p) => ({ id: p.id, name: typeof p.name === 'string' ? p.name : p.id }))
    const models: Record<string, string[]> = {}
    if (typeof llm?.listModels === 'function') {
      for (const p of providers) {
        try {
          models[p.id] = (await llm.listModels(p.id)).map((m) => m.id).filter((id): id is string => typeof id === 'string')
        } catch {
          models[p.id] = []
        }
      }
    }
    const value: ModelCatalog = { providers, models, error: providers.length === 0 ? '宿主没有可用 provider 列表（可自由输入）' : null }
    catalogCache = { at: Date.now(), value }
    return value
  } catch (error) {
    const value: ModelCatalog = { providers: [], models: {}, error: `模型列表不可读（${String(error).slice(0, 80)}）` }
    catalogCache = { at: Date.now(), value }
    return value
  }
}

const stateOf = (store: PrismStore, get: (n: string) => unknown): PrismState => {
  let provider: string | null = null
  let model: string | null = null
  let error: string | null = null
  try {
    const sel = get('agentDefaultModel') as { currentSelection?: () => { provider?: unknown; model?: unknown } } | undefined
    const picked = sel?.currentSelection?.()
    if (typeof picked?.provider === 'string' && typeof picked?.model === 'string') {
      provider = picked.provider
      model = picked.model
    } else {
      error = '没有默认模型（agentDefaultModel.currentSelection 为空）'
    }
  } catch (e) {
    error = `默认模型不可读（${String(e).slice(0, 80)}）`
  }
  const news = store.news()
  return {
    settings: store.settings(),
    skeleton: store.skeleton(),
    news: news.status,
    runs: store.runs(),
    reviews: store.reviews(),
    model: { provider, model, error },
  }
}

/**
 * HTTP 回包瘦身（审计 UI P1）：`runs[].reports[].text` 与 `desk.decisionFlow` 客户端零引用，
 * 单次回包合计约 557KB（33.5%）。只影响回包，落盘结构不变。
 */
export function slimPrismPayload<T extends Record<string, unknown>>(payload: T): T {
  const state = payload['state'] as { runs?: Array<Record<string, unknown>> } | undefined
  if (state !== undefined && Array.isArray(state.runs)) {
    state.runs = state.runs.map((r) => {
      const { reports: _reports, ...rest } = r
      return rest
    })
  }
  const desk = payload['desk'] as { decisionFlow?: unknown } | undefined
  if (desk !== undefined && 'decisionFlow' in desk) delete desk.decisionFlow
  return payload
}

const tradingOf = (trading: PrismTradingStore, prices: Record<string, number | null> = {}): {
  account: ReturnType<PrismTradingStore['account']>
  orders: ReturnType<PrismTradingStore['orders']>
  fills: ReturnType<PrismTradingStore['fills']>
  equity: ReturnType<PrismTradingStore['equity']>
  decision: ReturnType<PrismStore['runs']>[number]['decision'] | null
  prices: Record<string, number | null>
  exposure: ReturnType<typeof unavailableExposure>
} => ({
  account: trading.account(),
  orders: trading.orders(),
  fills: trading.fills(),
  equity: trading.equity(),
  decision: trading === undefined ? null : null,
  prices,
  // 非 GET 操作不重算行业；仍返回非 null 的 unavailable，前端永远有卡可渲染
  exposure: unavailableExposure('本次操作未重算行业暴露（GET 时计算）'),
})

/** 把 tPlans 转成配对挂单（channel:'autoT'），与主委托同管线 */
async function placeAutoTPairs(deps: PrismRouteDeps, run: PrismRun): Promise<void> {
  const cfg = deps.store.settings().autoT
  // 字段缺失 ≠ 明确空计划：缺字段说明模型没按契约输出，不能据此把所有旧腿撤掉
  if (run.decision.tPlans === undefined) return
  const plans = run.decision.tPlans
  const anyOn = Object.values(cfg?.positions ?? {}).some((v) => v?.enabled === true)
  if (!anyOn) return
  // 风控联动：闸门触发 / 主决策减仓同标的 ⇒ 不新挂 T，并撤掉该标的未成交腿
  const blocked = new Set<string>()
  if (run.drawdown?.triggered === true) blocked.add('*')
  for (const o of run.decision.orders) if (o.side === 'sell') blocked.add(o.secid)
  const day = dayOf(Date.now())
  const deadline = Date.parse(`${day}T14:50:00+08:00`)
  if (!(Date.now() < deadline)) return
  const factorLogs: FactorLogEntry[] = []
  await deps.trading.runExclusive(async () => {
    await deps.trading.reloadForWrite()
    const account = deps.trading.account()
    const orders = deps.trading.orders().slice()
    const fills = deps.trading.fills()
    // 每轮重审计：同参数的旧腿保留；变了的/本轮没有的旧腿撤销（避免重复挂单与无谓撤单噪音）
    const pairs = new Map<string, { secid: string; buyPrice: number; sellPrice: number; shares: number; orders: typeof orders }>()
    for (const o of orders) {
      if (o.channel !== 'autoT') continue
      // 只看今天的 T 腿：昨天的已成交腿不能让今天的同标的计划永久进入 protectedSecids
      if (o.day !== day) continue
      // 已成交（含部分）的腿也要收进来：有成交的 pair 绝不能撤，否则回补腿会丢
      if (o.status !== 'pending' && !((o.filledShares ?? 0) > 0)) continue
      const key = String(o.pairId)
      const cur = pairs.get(key) ?? { secid: o.secid, buyPrice: 0, sellPrice: 0, shares: o.shares, orders: [] }
      if (o.side === 'buy') cur.buyPrice = o.price
      if (o.side === 'sell') cur.sellPrice = o.price
      cur.orders.push(o)
      pairs.set(key, cur)
    }
    const file0 = await deps.trading.autoT()
    const keep = new Set<string>()
    const protectedSecids = new Set<string>()
    for (const [pairId, v] of pairs) {
      if (v.orders.some((o) => (o.filledShares ?? 0) > 0)) { keep.add(pairId); protectedSecids.add(v.secid) }
    }
    const seen = new Set<string>()
    const records: AutoTPlanRec[] = []
    for (const plan of plans) {
      if (seen.has(plan.secid)) continue
      seen.add(plan.secid)
      if (cfg.positions?.[plan.secid]?.enabled !== true) continue
      if (blocked.has('*') || blocked.has(plan.secid)) continue
      if (protectedSecids.has(plan.secid)) continue
      // P1-3：模型回显已有 pairId ⇒ 原腿保留，不按新价重挂
      if (typeof plan.pairId === 'string') {
        const echoed = pairs.get(plan.pairId)
        if (echoed !== undefined && echoed.secid === plan.secid) { keep.add(plan.pairId); continue }
      }
      // 每日轮次上限：完成 + 未完成计划合计 ≥2 不再新挂（未完成 = waiting/planned/open-filled；aborted 不计）
      const used = file0.results.filter((r) => r.secid === plan.secid && r.day === day).length +
        file0.plans.filter((p) => p.secid === plan.secid && p.day === day && p.status !== 'done' && p.status !== 'aborted').length
      if (used >= 2) continue
      const pos = account.positions.find((p) => p.secid === plan.secid)
      if (pos === undefined) continue
      const cap = Math.min(pos.available, Math.floor((pos.qty * 0.2) / 100) * 100, plan.shares)
      if (cap < 100) continue
      // 引擎门槛：因子快照（只用已完成 bar）+ 16 原因码（t-gate-v2）
      let gateOk = false
      let gateResult: ReturnType<typeof evaluateAutoT> | null = null
      try {
        const loadK = deps.kline ?? fetchKline
        const k = await loadK(plan.secid, 101, 140, 1)
        const bars = (k?.days ?? []).filter((b) => b.date < day)
        const metrics = factorMetricsOf(bars, /ETF/i.test(pos.name) ? 'etf' : 'stock')
        const gate = evaluateAutoT({
          metrics, buyPrice: plan.buyPrice, sellPrice: plan.sellPrice, shares: cap, direction: plan.direction,
          cash: account.cash, available: pos.available, positionQty: pos.qty,
          pendingShares: 0, nowHHMM: Number(hhmmOf(Date.now()).replace(':', '')), isEtf: /ETF/i.test(pos.name),
        })
        gateResult = gate
        gateOk = gate.ok
        factorLogs.push({
          at: Date.now(), day, version: AUTO_T_RULES.version, factorVersion: 'factor-v2', secid: plan.secid, name: pos.name, cutoff: day,
          gate: { code: gate.code, detail: gate.detail, spreadPct: gate.spreadPct, netYuan: gate.netYuan },
          factors: {
            atrPct: metrics?.atrPct ?? null, atrRank120: metrics?.atrRank120 ?? null, amp20Pct: metrics?.amp20Pct ?? null, tickPct: metrics?.tickPct ?? null,
            adx14: metrics?.adx14 ?? null, plusDi14: metrics?.plusDi14 ?? null, minusDi14: metrics?.minusDi14 ?? null,
            bbw20: metrics?.bbw20 ?? null, mfi14: metrics?.mfi14 ?? null, obvSlope20: metrics?.obvSlope20 ?? null, rvolDaily: metrics?.rvolDaily ?? null,
            bars: metrics?.bars ?? 0,
          },
        })
        if (!gate.ok) {
          records.push({ id: `T-${day.replace(/-/g, '')}-${plan.secid}-${Date.now().toString(36)}`, secid: plan.secid, name: pos.name, day, direction: plan.direction, buyPrice: plan.buyPrice, sellPrice: plan.sellPrice, shares: 0, status: 'aborted', observe: plan.observe ?? null, reasoning: plan.reasoning ?? null, conclusion: plan.conclusion ?? null, gateCode: gate.code ?? 'unknown', gateDetail: gate.detail, gateVersion: AUTO_T_RULES.version, spreadPct: gate.spreadPct, netYuan: gate.netYuan, at: Date.now() })
        }
      } catch { gateOk = false }
      if (!gateOk) continue
      const openSide: 'buy' | 'sell' = plan.direction === 'sell-first' ? 'sell' : 'buy'
      const openPrice = openSide === 'buy' ? plan.buyPrice : plan.sellPrice
      const same = [...pairs.entries()].find(([, v]) => v.secid === plan.secid && v.shares === cap && v.orders.some((o) => o.side === openSide && o.price === openPrice && o.leg === 'open'))
      if (same !== undefined) { keep.add(same[0]); continue }
      const pairId = `T-${day.replace(/-/g, '')}-${plan.secid}-${Date.now().toString(36)}`
      const at = Date.now()
      // 只挂第一腿：正T 先买、反T 先卖；第二腿在成交后由撮合创建（避免同时挂造成裸敞口）
      orders.push(
        { id: `${pairId}-${openSide}`, secid: plan.secid, name: pos.name, side: openSide, price: openPrice, shares: cap, reason: `自动做T·${openSide === 'buy' ? '买入' : '卖出'}腿`, decidedAt: at, day, status: 'pending', channel: 'autoT', tPlanId: pairId, pairId, leg: 'open', expireAt: deadline },
      )
      records.push({ id: pairId, secid: plan.secid, name: pos.name, day, direction: plan.direction, buyPrice: plan.buyPrice, sellPrice: plan.sellPrice, shares: cap, status: 'waiting', observe: plan.observe ?? null, reasoning: plan.reasoning ?? null, conclusion: plan.conclusion ?? null, gateCode: 'ok', gateDetail: '条件满足', gateVersion: AUTO_T_RULES.version, spreadPct: (plan.sellPrice / plan.buyPrice - 1) * 100, netYuan: gateResult?.netYuan ?? null, pairId, at })
    }
    const killed = new Set<string>()
    const plannedSecids = new Set(plans.map((p) => p.secid))
    const stableTtlMs = 30 * 60_000
    for (const [pairId, v] of pairs) {
      if (keep.has(pairId)) continue
      // 计划稳定期：模型本轮没重提、且同标的没有新计划时，未成交腿先保留 30 分钟；有风控冲突才撤
      const age = Math.min(...v.orders.filter((o) => o.status === 'pending').map((o) => Date.now() - o.decidedAt))
      if (!Number.isFinite(age)) continue
      if (!blocked.has('*') && !blocked.has(v.secid) && !plannedSecids.has(v.secid) && age < stableTtlMs) { keep.add(pairId); continue }
      for (const o of v.orders) { o.status = 'cancelled'; o.cancelledAt = Date.now(); o.cancelReason = '每轮重审计：计划变更或本轮不计划'; o.cancelCode = 'replaced' }
      killed.add(pairId)
    }
    const plansNext = file0.plans.map((p) => killed.has(String(p.pairId)) && (p.status === 'waiting' || p.status === 'planned') ? { ...p, status: 'aborted' as const } : p)
    await deps.trading.saveAll({ account, orders, fills })
    await deps.trading.saveAutoT({ ...file0, plans: [...plansNext, ...records] })
  })
  // 因子日志：只记录，失败不影响交易
  const logDir = `${dataHome()}/prism-factor`
  for (const entry of factorLogs) await appendFactorLog(logDir, entry)
  if (factorLogs.length > 0) await pruneFactorLogs(logDir)
}

/** 主决策费用门槛：少而准确——成交额 ≥5000 元且单边费用 ≤0.2%，否则拒绝并留原因。
 *  例外：卖出后清仓（shares ≥ 持仓）或持仓本身 <100 股碎股 ⇒ 豁免，避免零股永远卖不掉。 */
export function applyFeeGate(dec: PrismDecision, positions: ReadonlyArray<{ secid: string; qty: number }> = [], minNotional = PRISM_ORDER_SIZE.minYuan): PrismDecision {
  const orders: PrismDecision['orders'] = []
  const rejects = [...dec.rejects]
  for (const o of dec.orders) {
    const pos = positions.find((p) => p.secid === o.secid)
    const cleanup = o.side === 'sell' && pos !== undefined && pos.qty > 0 && (pos.qty < 100 || o.shares >= pos.qty)
    const notional = o.price * o.shares
    const fee = feesOf(o.side, o.price, o.shares).total
    if (!cleanup && (notional < minNotional || fee > notional * 0.002)) {
      rejects.push({ ...o, reason: `费用不经济：成交额 ${Math.round(notional)} 元，单边费用 ${fee.toFixed(2)} 元（要求 ≥${minNotional} 元且费用 ≤0.2%）` })
      continue
    }
    orders.push(o)
  }
  return { ...dec, orders, rejects }
}

/** 趋势定价：上涨趋势的买入挂单不要压得太低；下跌趋势的卖出挂单不要等太高。只调整价格，不改方向/数量。 */
export async function applyTrendAwarePricing(
  deps: PrismRouteDeps,
  decision: PrismDecision,
  quotes: Record<string, QuoteLite>,
  day: string,
): Promise<PrismDecision> {
  if (decision.orders.length === 0) return decision
  const loadK = deps.kline ?? fetchKline
  const metricsCache = new Map<string, ReturnType<typeof factorMetricsOf>>()
  const orders: PrismDecision['orders'] = []
  const events = [...(decision.clampEvents ?? [])]
  for (const o of decision.orders) {
    const q = quotes[o.secid]
    const market = typeof q?.price === 'number' && Number.isFinite(q.price) && q.price > 0 ? q.price : null
    if (market === null) { orders.push(o); continue }
    if (!metricsCache.has(o.secid)) {
      try {
        const k = await loadK(o.secid, 101, 140, 1)
        const bars = (k?.days ?? []).filter((b) => b.date < day)
        metricsCache.set(o.secid, factorMetricsOf(bars, /ETF|基金/i.test(q.name ?? '') ? 'etf' : 'stock'))
      } catch { metricsCache.set(o.secid, null) }
    }
    const m = metricsCache.get(o.secid) ?? null
    if (m?.ma20 === null || m?.ma20 === undefined || m?.ma60 === null || m?.ma60 === undefined || m?.atrPct === null || m?.atrPct === undefined) { orders.push(o); continue }
    const trend = market >= m.ma20 && m.ma20 >= m.ma60 ? 'up' : market <= m.ma20 && m.ma20 <= m.ma60 ? 'down' : 'flat'
    const offsetPct = Math.min(2.5, Math.max(0.2, m.atrPct * 0.3))
    const target = Math.round(market * (1 - offsetPct / 100) * 1000) / 1000
    const shouldAdjust = (o.side === 'buy' && trend === 'up' && o.price < target) || (o.side === 'sell' && trend === 'down' && o.price > target)
    if (!shouldAdjust) { orders.push(o); continue }
    events.push({ at: Date.now(), secid: o.secid, dimension: 'perOrder', before: o.price, after: target, basis: `趋势定价：${trend === 'up' ? '上涨趋势买入价上移' : '下跌趋势卖出价下移'}至现价${offsetPct.toFixed(2)}%内（ATR14 ${m.atrPct.toFixed(2)}%）` })
    orders.push({ ...o, price: target, modelPrice: o.modelPrice ?? o.price, reason: `${o.reason}；趋势定价：${trend === 'up' ? '上涨趋势买入价上移' : '下跌趋势卖出价下移'}至 ${target}` })
  }
  return { ...decision, orders, ...(events.length === (decision.clampEvents ?? []).length ? {} : { clampEvents: events }) }
}

/**
 * P0-10 候选池白名单：`orders.secid` 必须属于「**持仓 + 可交易自选**」。
 *
 * 与 `candidatesCachedOf` 同口径（持仓永远在内；自选只保留 `isValidSecid` 的沪深 A 股/ETF）。
 * 池外委托直接拒单并写原因——这是**引擎闸门**，不靠提示词自觉。
 */
export function candidatePoolOf(
  positions: ReadonlyArray<{ secid: string }>,
  watch: ReadonlyArray<{ secid: string }>,
): Set<string> {
  const pool = new Set<string>()
  for (const p of positions) if (isValidSecid(p.secid)) pool.add(p.secid)
  for (const w of watch) if (isValidSecid(w.secid)) pool.add(w.secid)
  return pool
}

/** 池外拒单：进 `rejects`（带原因），不进 `orders`（不撮合/不写 pending） */
export function applyCandidatePoolGate(dec: PrismDecision, pool: ReadonlySet<string>): PrismDecision {
  const orders: PrismDecision['orders'] = []
  const rejects = [...dec.rejects]
  for (const o of dec.orders) {
    if (pool.has(o.secid)) { orders.push(o); continue }
    rejects.push({
      secid: o.secid,
      side: o.side,
      price: o.price,
      shares: o.shares,
      reason: `候选池外标的（不在「持仓 + 可交易自选」内），拒绝下单`,
    })
  }
  return { ...dec, orders, rejects }
}


/** 每轮动作预算：新买入主单最多 4 笔、T 计划最多 2 条；卖出/平仓不受限 */
export const ROUND_BUDGET = { maxBuyOrders: 4, maxTPlans: 2 } as const
export function applyRoundBudget(dec: PrismDecision, budget: { maxBuyOrders: number; maxTPlans: number } = ROUND_BUDGET): PrismDecision {
  const orders: PrismDecision['orders'] = []
  const rejects = [...dec.rejects]
  let buys = 0
  for (const o of dec.orders) {
    if (o.side === 'buy') {
      if (buys >= budget.maxBuyOrders) {
        rejects.push({ ...o, reason: `本轮动作预算：新买入最多 ${budget.maxBuyOrders} 笔，本笔未提交` })
        continue
      }
      buys += 1
    }
    orders.push(o)
  }
  const tPlans = (dec.tPlans ?? []).slice(0, budget.maxTPlans)
  return { ...dec, orders, rejects, ...(dec.tPlans === undefined ? {} : { tPlans }) }
}


/** 每日 16:00 收盘复盘：近 3 个交易日决策 + 宏观/大盘技术面，产出新的决策流骨架。只更新骨架，不产生委托。 */
export async function runPrismReview(deps: PrismRouteDeps): Promise<{ ok: boolean; changed: boolean; summary: string | null; error: string | null }> {
  const archived = await deps.store.archivedRuns(dayOf(Date.now() - 7 * 86_400_000))
  const all = [...archived, ...deps.store.runs()]
  const byStart = new Map<number, PrismRun>()
  for (const r of all) byStart.set(r.startedAt, r)
  const source = [...byStart.values()].sort((a, b) => a.startedAt - b.startedAt)
  const days = [...new Set(source.map((r) => r.day))].filter((d) => d !== '').sort().slice(-3)
  if (days.length === 0) return { ok: false, changed: false, summary: null, error: '近 3 个交易日没有决策记录' }
  const picked = source.filter((r) => days.includes(r.day)).map((r) => ({
    day: r.day, slot: r.slot, note: r.decision?.note ?? null,
    orders: r.decision?.orders ?? [], rejects: r.decision?.rejects ?? [], tPlans: r.decision?.tPlans ?? [], placement: r.placement ?? null,
  }))
  const decisionText = JSON.stringify(picked, null, 2)
  const macro = await macroContextOf(deps).catch(() => '【外盘与大宗】—（取数失败）')
  const tech = await indexTechCachedOf().catch(() => '【指数技术面】—（取数失败）')
  const current = deps.store.skeleton()
  const reviewDay = dayOf(Date.now())
  const prompt = [
    '【收盘复盘任务】',
    '复盘最近 ' + days.length + ' 个交易日（' + days.join(' / ') + '）的决策与结果，结合宏观/外盘/大宗和大盘技术面，优化棱镜的决策流骨架。',
    '只输出骨架改进，不得生成买卖指令；不要删除用户骨架里的硬约束，不要把单日噪声写成长期规则。',
    '要求：新骨架 ≤ 20000 字，优先改「观察顺序、风险优先级、候选池扫描、风格切换确认、失败模式」，保留可执行性。',
    '输出 JSON（不要别的文字）：{"summary":"不超过120字的复盘结论","skeleton":"新的完整骨架"}',
    '【当前骨架】', current,
    '【近三日决策】', decisionText,
    macro, tech,
  ].join('\n')
  try {
    const llmMod = await import('./prismLlm.ts')
    const resolved = llmMod.resolvePrismModel(deps.get, deps.store.settings().model ?? null)
    if (resolved.llm === null || resolved.info.provider === null || resolved.info.model === null) {
      return { ok: false, changed: false, summary: null, error: resolved.info.error ?? '模型不可用' }
    }
    const res = await llmMod.streamText(resolved.llm, { provider: resolved.info.provider, model: resolved.info.model }, [{ role: 'user', content: prompt }], '你是严谨的投研复盘助手。只依据给定材料，缺失写 —，不写免责声明。')
    if (res.text === null) return { ok: false, changed: false, summary: null, error: res.error ?? '复盘模型无输出' }
    let raw = res.text.trim()
    const fence = String.fromCharCode(96, 96, 96)
    if (raw.startsWith(fence)) raw = raw.slice(fence.length).trim()
    if (raw.endsWith(fence)) raw = raw.slice(0, -fence.length).trim()
    const parsed = JSON.parse(raw) as { summary?: unknown; skeleton?: unknown }
    const skeleton = typeof parsed.skeleton === 'string' ? parsed.skeleton.trim() : ''
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : null
    if (skeleton === '' || skeleton.length > PRISM_SKELETON_MAX) return { ok: false, changed: false, summary, error: '复盘输出骨架为空或超长，未写入' }
    await deps.store.saveSkeleton(skeleton)
    await deps.store.saveReview({ day: reviewDay, at: Date.now(), summary, error: null, skeletonBefore: current, skeletonAfter: skeleton, model: { provider: resolved.info.provider, model: resolved.info.model } })
    return { ok: true, changed: true, summary, error: null }
  } catch (error) {
    const message = String((error as Error)?.message ?? error).slice(0, 160)
    await deps.store.saveReview({ day: reviewDay, at: Date.now(), summary: null, error: message, skeletonBefore: current, skeletonAfter: null, model: null })
    return { ok: false, changed: false, summary: null, error: message }
  }
}

/**
 * 条件计划直接落成限价委托：触发条件就是挂单价格，不再在 SCAN 里二次判断。
 *
 * v0.267.0（条件单生命周期）：落单时**保留计划身份**——`planId`（标的+方向稳定）、`planVersion`、
 * `expireAt`（换算成当日 15:00 北京；原日期留在 `planExpireDay`）、`planInvalidIf`、`planStatus`。
 * 旧实现把 watchPlans 拍平成普通挂单 ⇒ 次日按「当日未成交」无声撤单、UI 仍显示待成交。
 *
 * `today` = 北京日期 `YYYY-MM-DD`。已过期的计划不再落单，但**必须留拒绝原因**（不是静默丢弃）。
 */
export function materializeWatchPlans(decision: PrismDecision, today: string): PrismDecision {
  const plans = decision.watchPlans ?? []
  if (plans.length === 0) return decision
  const orders: PrismDecision['orders'] = [...decision.orders]
  const rejects: PrismDecision['rejects'] = [...decision.rejects]
  for (const p of plans) {
    const expireDay = typeof p.expireAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.expireAt.trim()) ? p.expireAt.trim() : null
    if (expireDay !== null && expireDay < today) {
      rejects.push({
        secid: p.secid, side: p.side, price: p.triggerPrice, shares: p.shares,
        reason: `条件单已过期（到期 ${expireDay}），本轮不落单`,
      })
      continue
    }
    // 无显式到期日 ⇒ 当日有效：截止时刻按今天 15:00 写死在委托上（不再依赖「次日神秘失败」）
    const expireAt = planExpireAtOf(expireDay ?? today)
    orders.push({
      secid: p.secid, side: p.side, price: p.triggerPrice, shares: p.shares,
      reason: `条件单：${p.reason ?? '触发价挂单'}${expireDay === null ? '（当日有效）' : `（到期 ${expireDay}）`}`,
      planId: watchPlanIdOf(p),
      planVersion: 1,
      ...(expireAt === null ? {} : { expireAt, ...(expireDay === null ? {} : { planExpireDay: expireDay }) }),
      planInvalidIf: p.invalid ?? null,
      ...((() => { const inv = parsePlanInvalidOf(p.invalid); return inv === null ? {} : { planInvalidPrice: inv.price, planInvalidDirection: inv.direction } })()),
      planStatus: 'pending',
    })
  }
  return { ...decision, orders, rejects, watchPlans: [] }
}

export async function runPrismForSlot(deps: PrismRouteDeps, slot: string): Promise<Awaited<ReturnType<typeof runPrismAnalysis>>> {
  // P0-2：账本读不到时，连研判落单都不许开始（先给明确的 400，而不是跑完 LLM 再报错）
  deps.trading.assertWritable('棱镜研判落单')
  const inputs = await prismInputsOf(deps, slot)
  const now = deps.now ?? Date.now
  const run = await runPrismAnalysis(deps.store, slot, inputs, { get: deps.get, model: deps.store.settings().model ?? null, now })
  if (run.decision === null) {
    run.placement = { placed: 0, skipped: 0, rejects: [] }
    await deps.store.replaceRun(run)
    return run
  }
  const account = deps.trading.account()
  // 目标仓位由智能体给出：只在每轮接受一次，持久化后用于下一轮缺口计算
  if ((run.decision.targets ?? []).length > 0) {
    const names = new Map<string, string>([...account.positions.map((p) => [p.secid, p.name] as const), ...deps.data.watchData().items.map((w) => [w.secid, w.name] as const)])
    await deps.store.saveTargets((run.decision.targets ?? []).map((t) => ({ ...t, name: names.get(t.secid) }))).catch(() => undefined)
  }
  // 条件计划直接落成限价委托：挂单价就是触发价，成交由撮合引擎按 bar 判断
  run.decision = materializeWatchPlans(run.decision, dayOf(now()))
  // P0-10：候选池白名单闸（持仓 + 可交易自选）。池外委托在这里就被拒并留原因，
  // 不进入后面的裁剪/费用闸/撮合（提示词只是第一道，引擎闸门才是执行点）。
  const pool = candidatePoolOf(account.positions, deps.data.watchData().items)
  run.decision = applyCandidatePoolGate(run.decision, pool)
  const quotes = run.decision.orders.length > 0 ? await quoteLiteOf(deps, run.decision.orders.map((o) => o.secid)) : {}
  run.decision = await applyTrendAwarePricing(deps, run.decision, quotes, dayOf(run.startedAt))
  // 行业归属要覆盖「本轮新开仓」的标的：只查已持仓会让新开仓的行业上限永远不生效（审计 F3）
  const industrySecids = [...new Set([...account.positions.map((p) => p.secid), ...run.decision.orders.map((o) => o.secid)])]
  const industries = await (deps.industry ?? fetchIndustryOverview)(industrySecids).catch(() => ({}))
  const settings = deps.store.settings()
  // 行业上限：**只认用户配置**；模型 `limits.byIndustry` 只回显，不参与裁剪（P0-11）
  const limits = { ...run.decision.limits, byIndustry: { ...(settings.industryLimits ?? {}) } }
  const eq = deps.trading.equity()
  const lastEq = eq.at(-1)
  const dayDrawdownPct = lastEq !== undefined && lastEq.equity > 0 && account.dayStartEquity !== null
    ? ((lastEq.equity - account.dayStartEquity) / account.dayStartEquity) * 100
    : null
  // 服务端去重闸（最后防线）：今日已因同一原因被拒、且标的/方向/股数/价格几乎相同的单
  // 不再进入撮合、不写 pending；上下文（A 层）是第一道，这里防模型无视上下文。
  const rejectedToday = rejectedTodayOf(deps.trading.orders(), dayOf(run.startedAt), deps.store.runs(), Number.POSITIVE_INFINITY)
  // v0.214.0：同产品闸要名称、偏离闸要现价——两者都只认本轮 `quotes`（同一次取数，不新开源）；
  // 取不到就记 skipped，绝不拿成本或 0 冒充现价。
  const pendingBuys = deps.trading.orders()
    .filter((o) => o.status === 'pending' && o.side === 'buy')
    .map((o) => ({ secid: o.secid, name: o.name }))
  const clamped = clampDecision(run.decision, {
    cash: account.cash,
    // 缺价 ⇒ 传 null（不要拿成本冒充现价）：clamp 会按 missingPrice 跳过并留痕，避免「按成本算权重」与提示词不一致
    positions: account.positions.map((p) => ({ secid: p.secid, qty: p.qty, available: p.available, price: quotes[p.secid]?.price ?? null, name: p.name })),
    limits,
    constraints: {
      perStockPct: settings.perStockPct ?? null,
      stopLossPct: settings.stopLossPct ?? null,
      perOrderYuan: settings.perOrderYuan ?? null,
      maxPosPct: settings.maxPosPct ?? null,
      maxDDPct: settings.maxDDPct ?? null,
      minCashPct: settings.minCashPct ?? null,
    },
    // 止损判定要比的是**每股成本**：netCost 是总成本（几千几万），拿它和现价比会算出 −99.9%，
    // 把所有「加仓已持有标的」的买单全部误判成触及止损（实测 2026-11-24 工商银行/长债ETF）。
    // 只给「有买入均价」的持仓；缺的留给 clamp 记 skipped（不拿摊薄成本兜底）
    costs: Object.fromEntries(account.positions.filter((p) => p.qty > 0 && typeof p.avgCost === 'number').map((p) => [p.secid, p.avgCost as number])),
    dayDrawdownPct,
    industries: Object.fromEntries(Object.entries(industries).map(([k, v]) => [k, v?.name ?? null])),
    at: run.startedAt,
    rejectedToday,
    quotes,
    pendingBuys,
  })
  const previous = deps.store.runs().filter((r) => r.startedAt < run.startedAt).at(-1)?.drawdown ?? null
  const settingsNow = deps.store.settings()
  const drawdown = drawdownGateOf(deps.trading.equity(), previous, run.startedAt, {
    dailyLimitPct: typeof settingsNow.maxDDPct === 'number' ? settingsNow.maxDDPct : 3,
    cumulativeLimitPct: typeof settingsNow.maxCumDDPct === 'number' ? settingsNow.maxCumDDPct : 10,
    baseAt: settingsNow.gateBaseAt,
  })
  run.decision = applyDrawdownGate(clamped.decision, drawdown)
  run.drawdown = drawdown
  // 边界口径：用 run 触发时刻（startedAt），不是分析结束后的墙钟；14:59:09 ⇒ 14:59 可下单
  run.decision = applyRoundBudget(applyFeeGate(run.decision, account.positions), { maxBuyOrders: settingsNow.maxBuyOrdersPerRound ?? 4, maxTPlans: settingsNow.maxTPlansPerRound ?? 2 })
  // v0.267.0：回撤冻结状态随账户持久化 —— 撮合前（matchTick）也认它，闸门触发后旧买单不会成交
  const buyFreezeReason = drawdown.triggered
    ? `日回撤 ${drawdown.dailyPct === null ? '—' : `${drawdown.dailyPct.toFixed(2)}%`} / 累计 ${drawdown.cumulativePct === null ? '—' : `${drawdown.cumulativePct.toFixed(2)}%`} 触发冻结（${drawdown.status}）`
    : null
  const result = await placeDecision(deps.trading, run.decision, run.startedAt, quotes, { buyFreezeReason })
  // 保留裁剪/去重阶段的 rejects（此前被 placeDecision 的 rejects 覆盖 ⇒ 去重闸留痕会消失）
  run.decision = { ...run.decision, rejects: [...run.decision.rejects, ...result.rejects] }
  await placeAutoTPairs(deps, run).catch((error) => { run.error = `自动做T下单失败：${String((error as Error)?.message ?? error)}` })
  // P1-4：持久化本轮计划状态，供下一轮提示词回灌（跨重启可见）
  const autoTNow = await deps.trading.autoT()
  // v0.267.0：条件计划从委托账本派生（含 planId/version/到期/失效条件/状态），不再每轮清空
  const watchPlansNow = watchPlansOfOrders(deps.trading.orders()).slice(0, 40)
  await deps.store.savePlanState({
    day: dayOf(run.startedAt),
    updatedAt: Date.now(),
    roundType: slot === '09:30' || slot === '13:00' ? '开盘计划' : '常规执行',
    note: run.decision.note ?? null,
    mainOrderIds: deps.trading.orders().filter((o) => o.day === dayOf(run.startedAt) && o.channel !== 'autoT' && o.decidedAt >= run.startedAt).map((o) => o.id),
    tPlanPairIds: autoTNow.plans.filter((p) => p.day === dayOf(run.startedAt) && (p.status === 'waiting' || p.status === 'planned')).map((p) => p.pairId),
    ...(watchPlansNow.length === 0 ? {} : { watchPlans: watchPlansNow }),
  }).catch(() => undefined)
  // P0-1：`limits` 只回显 settings 的权威值（模型自报值既不参与裁剪，也不得落盘冒充上限）。
  // 未配置 maxPosPct ⇒ 回显引擎安全默认（默认值 95%），与 clamp 使用的 effectiveTotal 一致。
  run.decision = {
    ...run.decision,
    limits: {
      ...run.decision.limits,
      singlePct: typeof settingsNow.perStockPct === 'number' ? settingsNow.perStockPct : run.decision.limits.singlePct,
      totalPct: typeof settingsNow.maxPosPct === 'number' ? settingsNow.maxPosPct : DEFAULT_MAX_POS_PCT,
      byIndustry: { ...(settingsNow.industryLimits ?? {}) },
    },
  }
  run.placement = result.placement
  await deps.store.replaceRun(run)
  return run
}

export function makePrismRoutes(deps: PrismRouteDeps): PluginWebRoute[] {
  const { store } = deps
  return [
    {
      kind: 'exact',
      path: '/tradewatcher/prism',
      handler: async (req, res) => {
        if (req.method === 'GET') {
          // P0-2：账本读不到 ⇒ 不读"内存空库"、不写 equity，直接把降级状态告诉界面
          if (deps.trading.degraded) {
            send(res, 503, {
              ok: false,
              degraded: true,
              error: deps.trading.ledgerError() ?? '账本不可读，已停止写入',
              ledger: deps.trading.degradedInfo(),
            })
            return
          }
          await deps.trading.reloadOrders()
          if (deps.trading.degraded) {
            send(res, 503, {
              ok: false,
              degraded: true,
              error: deps.trading.ledgerError() ?? '账本不可读，已停止写入',
              ledger: deps.trading.degradedInfo(),
            })
            return
          }
          kickNews(store)
          const account = deps.trading.account()
          const settings = store.settings()
          // v0.267.0：`account.capital` 是唯一累计投入资本 —— GET 只用账户真实值，
          // 不得再用 `settings.capital`（兼容展示字段）覆盖；`capitalLimit` 与它同值回显。
          const accountView = withCapitalSingleSource(account)
          const quotes = await quoteLiteOf(deps, accountView.positions.map((p) => p.secid)).catch(() => ({}))
          // P2-7：复用同一份行情判断净值点是否变化 —— 没变就 0 次写盘、0 次基准 K 线取数
          await recordEquity(deps, Date.now(), quotes)
          const prices: Record<string, number | null> = {}
          for (const p of accountView.positions) prices[p.secid] = quotes[p.secid]?.price ?? null
          const industryData = await industryDataOf(deps, accountView.positions.map((p) => p.secid))
          let exposure
          try {
            exposure = industryExposureOf(accountView, prices, industryData.map, { ...(settings.industryLimits ?? {}) }, industryData.reason)
          } catch (error) {
            exposure = unavailableExposure(`行业暴露计算失败：${String(error).slice(0, 80)}`)
          }
          const feesByDay: Record<string, number> = {}
          for (const f of deps.trading.fills()) feesByDay[dayOf(f.at)] = (feesByDay[dayOf(f.at)] ?? 0) + f.fee
          const evaluation = evaluationOf(deps.trading.equity(), feesByDay, 1, EVAL_MIN_SAMPLE)
          const trading = { ...tradingOf(deps.trading, prices), account: accountView, exposure, evaluation }
          const latestDecision = store.runs().at(-1)?.decision ?? null
          const tradingWithDecision = { ...trading, decision: latestDecision }
          const modelCatalog = await modelCatalogOf(deps.get)
          const autoT = autoTPayloadOf(await deps.trading.autoT(), store.settings(), account, dayOf(Date.now()), deps.trading.orders())
          // v0.202.0：AGENT DESK 六区块新增字段（只读追加，旧字段一个不删）
          const desk = prismDeskOf({
            account: accountView,
            prices,
            quotes: Object.fromEntries(Object.entries(quotes).map(([k, v]) => [k, { price: v.price ?? null, prev: (v as { prev?: number | null }).prev ?? null }])),
            orders: deps.trading.orders(),
            fills: deps.trading.fills(),
            runs: store.runs(),
            equity: deps.trading.equity(),
            evaluation,
            // 已保存约束（只读）：持仓分析的「超单票上限 / 触及止损线」只认它，缺 ⇒ null（不套默认 15/8）
            constraints: { perStockPct: settings.perStockPct ?? null, stopLossPct: settings.stopLossPct ?? null },
          })
          // 顶层 `state` 也带模拟盘字段（旧消费者读 state.account；页面读 trading）
          send(res, 200, slimPrismPayload({
            ok: true,
            asOf: Date.now(),
            state: { ...stateOf(store, deps.get), ...tradingWithDecision, modelCatalog, autoT },
            // 顶层 trading 与 state 是同一对象（重复序列化 260KB，审计 UI）：客户端只读 state
            modelCatalog,
            desk,
            autoT,
          }))
          return
        }
        if (req.method !== 'POST') {
          send(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        try {
          const body = (await readBody(req)) as { op?: unknown; shares?: unknown; cost?: unknown; confirm?: unknown; action?: unknown; times?: unknown; intervalSec?: unknown; text?: unknown; slot?: unknown; capitalLimit?: unknown; orderId?: unknown; provider?: unknown; model?: unknown; industryLimits?: unknown; maxBuyOrdersPerRound?: unknown; maxTPlansPerRound?: unknown; secid?: unknown; at?: unknown; price?: unknown; newPrice?: unknown; basis?: unknown; backupOf?: unknown; cash?: unknown; includeLegacy?: unknown } | null
          const action = body !== null && typeof body.action === 'string' ? body.action : ''
          if (action === 'ledgerRepair') {
            // P0-2 首次修复：从 *.bak / .corrupt-* 恢复；成功后才解除 degraded
            const backupOf = typeof body?.backupOf === 'string' && body.backupOf.trim() !== '' ? body.backupOf.trim() : undefined
            try {
              const repaired = await deps.trading.repairLedger(backupOf === undefined ? {} : { backupOf })
              send(res, repaired.ok ? 200 : 400, { ok: repaired.ok, action: 'ledgerRepair', ...repaired, ledger: deps.trading.degradedInfo() })
            } catch (error) {
              send(res, 400, { ok: false, action: 'ledgerRepair', error: String((error as Error).message ?? error).slice(0, 160), ledger: deps.trading.degradedInfo() })
            }
            return
          }
          if (action === 'repairNames') {
            const account = deps.trading.account()
            const missing = account.positions.filter((p) => p.name === p.secid)
            if (missing.length === 0) { send(res, 200, { ok: true, repaired: 0, positions: account.positions }); return }
            let quotes: Record<string, { name?: string }> = {}
            try { quotes = await (deps.quotes ?? fetchQuotes)(missing.map((p) => p.secid)) } catch { /* leave names */ }
            const repaired = await deps.trading.runExclusive(async () => {
              await deps.trading.reloadForWrite()
              const positions = deps.trading.account().positions.map((p) => {
                const n = quotes[p.secid]?.name
                return p.name === p.secid && typeof n === 'string' && n.trim() !== '' ? { ...p, name: n.trim() } : p
              })
              const next = { ...deps.trading.account(), positions }
              await deps.trading.saveAll({ account: next, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return positions
            })
            send(res, 200, { ok: true, repaired: missing.length, positions: repaired })
            return
          }
          if (action === 'position') {
            const op = typeof body?.op === 'string' ? body.op : ''
            let displayName: string | undefined
            if (op === 'add' && typeof body?.secid === 'string') {
              try {
                const q = await (deps.quotes ?? fetchQuotes)([body.secid])
                const n = q[body.secid]?.name
                if (typeof n === 'string' && n.trim() !== '') displayName = n.trim()
              } catch { /* 名称取不到不阻塞加仓，后续 repairNames 再补 */ }
            }
            const secid = normalizeSecidInput(body?.secid)
            if (secid === null && op !== 'remove') { send(res, 400, { ok: false, error: '代码格式无法识别（支持 002050 或 0.002050）' }); return }
            const input = { op, secid: secid ?? body?.secid, shares: body?.shares, cost: body?.cost, confirm: body?.confirm, ...(displayName === undefined ? {} : { name: displayName }) }
            const result = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('持仓调整')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('持仓调整')
              const beforeAccount = withCapitalSingleSource(deps.trading.account())
              const r = applyPositionOp(beforeAccount, input, Date.now())
              if (!r.ok) return r
              // 手工持仓调整是账外/成本修正：用当前价计算调整前后权益差，资本与当日基准同步调整 ⇒ 不进盈亏
              const afterAccount = withCapitalSingleSource(r.account!)
              const secids = [...new Set([...beforeAccount.positions, ...afterAccount.positions].map((p) => p.secid))]
              const quotes = await (deps.quotes ?? fetchQuotes)(secids).catch(() => ({} as Record<string, { price?: number | null }>))
              const valueOf = (a: typeof afterAccount): number => a.cash + a.positions.reduce((sum, p) => {
                const px = quotes[p.secid]?.price
                return sum + p.qty * (typeof px === 'number' && px > 0 ? px : p.cost)
              }, 0)
              const equityDelta = Math.round((valueOf(afterAccount) - valueOf(beforeAccount)) * 100) / 100
              // 资金单源：capital 与兼容别名 capitalLimit 同步；dayStartEquity 同步 ⇒ 调整不进当日盈亏
              const capitalAfter = Math.round((capitalOf(afterAccount) + equityDelta) * 100) / 100
              const adjusted = {
                ...afterAccount,
                capital: capitalAfter,
                capitalLimit: capitalAfter,
                dayStartEquity: afterAccount.dayStartEquity === null ? null : Math.round((afterAccount.dayStartEquity + equityDelta) * 100) / 100,
              }
              // 持仓调整也必须与 orders/equity 一起走"三账本一次写"，不能只改 account
              await deps.trading.saveAll({ account: adjusted, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return { ...r, account: adjusted }
            })
            if (!result.ok) { send(res, 400, { ok: false, error: result.error }); return }
            if (result.entry !== undefined) appendPrismLedger(deps.trading.dirOf(), result.entry)
            // 手工持仓修正不是市场亏损：重置回撤基线，避免把修正当成回撤锁死新买
            await store.resetDrawdownBaseline(Date.now())
            await store.saveCapital(result.account!.capital).catch(() => undefined)
            send(res, 200, { ok: true, positions: result.account!.positions, note: result.note })
            return
          }
          if (action === 'constraints') {
            const checked = validateConstraints(body as Record<string, unknown>)
            if (checked.ok === false) { send(res, 400, { ok: false, error: checked.error }); return }
            await store.saveConstraints(checked.value)
            send(res, 200, { ok: true, constraints: checked.value })
            return
          }
          if (action === 'settings') {
            // `times` 与 `intervalSec` 各自可选、可同时传；两者都不传 ⇒ 400（避免空写）
            const hasTimes = body !== null && body.times !== undefined
            const hasInterval = body !== null && body.intervalSec !== undefined
            if (!hasTimes && !hasInterval) {
              send(res, 400, { ok: false, error: `settings 需要 times（HH:MM 数组，手动重放用）和/或 intervalSec（${PRISM_INTERVAL_OPTIONS.join(' / ')} 秒）` })
              return
            }
            let times: string[] | undefined
            if (hasTimes) {
              const raw = Array.isArray(body.times) ? body.times : null
              if (raw === null) {
                send(res, 400, { ok: false, error: 'times 必须是 HH:MM 数组' })
                return
              }
              if (raw.length > PRISM_MAX_TIMES) {
                send(res, 400, { ok: false, error: `时点最多 ${PRISM_MAX_TIMES} 个` })
                return
              }
              const clean = raw.filter((t): t is string => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t))
              if (clean.length !== raw.length) {
                send(res, 400, { ok: false, error: '存在非法时点（HH:MM）' })
                return
              }
              times = clean
            }
            let intervalSec: number | undefined
            if (hasInterval) {
              const v = body.intervalSec
              if (typeof v !== 'number' || !(PRISM_INTERVAL_OPTIONS as readonly number[]).includes(v)) {
                send(res, 400, { ok: false, error: `intervalSec 只允许 ${PRISM_INTERVAL_OPTIONS.join(' / ')} 秒` })
                return
              }
              intervalSec = v
            }
            // intervalSec 是**自动决策周期**：`PrismScheduler.intervalDue` 在交易时段内按它触发；
            // times 只留给手动重放（两者不再同时跑两套自动触发）
            const settings: PrismSettings = await store.saveSchedule({ ...(times === undefined ? {} : { times }), ...(intervalSec === undefined ? {} : { intervalSec }) })
            send(res, 200, { ok: true, settings })
            return
          }
          if (action === 'budget') {
            const maxBuy = body?.maxBuyOrdersPerRound
            const maxT = body?.maxTPlansPerRound
            if (typeof maxBuy !== 'number' || !Number.isFinite(maxBuy) || maxBuy < 1 || maxBuy > 20 || typeof maxT !== 'number' || !Number.isFinite(maxT) || maxT < 1 || maxT > 10) {
              send(res, 400, { ok: false, error: '预算非法：maxBuyOrdersPerRound 1..20 / maxTPlansPerRound 1..10' }); return
            }
            const settings = await store.saveBudget(Math.floor(maxBuy), Math.floor(maxT))
            send(res, 200, { ok: true, settings })
            return
          }
          if (action === 'industryLimits') {
            const raw = body !== null && body.industryLimits !== null && typeof body.industryLimits === 'object' && !Array.isArray(body.industryLimits)
              ? body.industryLimits as Record<string, unknown>
              : null
            if (raw === null) { send(res, 400, { ok: false, error: 'industryLimits 必须是对象' }); return }
            const clean: Record<string, number> = {}
            for (const [name, v] of Object.entries(raw)) {
              if (name.trim() === '' || name.length > 80 || typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
                send(res, 400, { ok: false, error: `行业上限非法：${name}` }); return
              }
              clean[name.trim()] = Math.round(v * 100) / 100
            }
            const settings = await store.saveIndustryLimits(clean)
            send(res, 200, { ok: true, settings })
            return
          }
          if (action === 'feeCorrection') {
            const orderId = typeof body?.orderId === 'string' ? body.orderId : ''
            const secid = typeof body?.secid === 'string' ? body.secid : ''
            const at = typeof body?.at === 'number' ? body.at : NaN
            const price = typeof body?.price === 'number' ? body.price : NaN
            if (orderId === '' || secid === '' || !Number.isFinite(at) || !Number.isFinite(price)) {
              send(res, 400, { ok: false, error: 'feeCorrection 缺 orderId/secid/at/price' }); return
            }
            const result = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('费用订正')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('费用订正')
              const r = applyFeeCorrection(deps.trading.account(), deps.trading.fills(), { orderId, secid, at, price })
              await deps.trading.saveAll({ account: r.account, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return r
            })
            send(res, 200, { ok: true, ...result, account: result.account })
            return
          }
          if (action === 'priceCorrection') {
            const orderId = typeof body?.orderId === 'string' ? body.orderId : ''
            const newPrice = typeof body?.newPrice === 'number' ? body.newPrice : NaN
            const basis = typeof body?.basis === 'string' ? body.basis : ''
            if (orderId === '' || !Number.isFinite(newPrice) || basis.trim() === '') {
              send(res, 400, { ok: false, error: 'priceCorrection 缺 orderId/newPrice/basis' }); return
            }
            try {
              const result = await deps.trading.runExclusive(async () => {
                deps.trading.assertWritable('错价订正')
                await deps.trading.reloadForWrite()
                deps.trading.assertWritable('错价订正')
                const r = applyPriceCorrection(deps.trading.account(), deps.trading.orders(), deps.trading.fills(), { orderId, newPrice, basis })
                // 订正同时改账户现金与成交价：必须三账本一次写，不能先 account 后 orders
                await deps.trading.saveAll({ account: r.account, orders: r.orders, fills: r.fills })
                return r
              })
              send(res, 200, { ok: true, note: result.note, delta: result.delta, oldPrice: result.oldPrice, newPrice: result.newPrice, account: result.account })
            } catch (error) {
              send(res, 400, { ok: false, error: String((error as Error).message ?? error) })
            }
            return
          }
          if (action === 'model') {
            const provider = typeof body?.provider === 'string' ? body.provider.trim() : ''
            const model = typeof body?.model === 'string' ? body.model.trim() : ''
            if (provider === '' || model === '') {
              send(res, 400, { ok: false, error: 'provider 和 model 都必须填写' })
              return
            }
            const catalog = await modelCatalogOf(deps.get)
            if (catalog.providers.length > 0 && !catalog.providers.some((p) => p.id === provider)) {
              send(res, 400, { ok: false, error: `未知 provider「${provider}」（可用：${catalog.providers.map((p) => p.id).join(' / ')}）` })
              return
            }
            const known = catalog.models[provider]
            if (known !== undefined && known.length > 0 && !known.includes(model)) {
              send(res, 400, { ok: false, error: `未知模型「${model}」（${provider} 可用：${known.join(' / ')}）` })
              return
            }
            const settings = await store.saveModel(provider, model)
            send(res, 200, { ok: true, settings })
            return
          }
          if (action === 'skeleton') {
            const text = body !== null && typeof body.text === 'string' ? body.text : null
            if (text === null) {
              send(res, 400, { ok: false, error: 'text 必须是字符串' })
              return
            }
            if (text.length > PRISM_SKELETON_MAX) {
              send(res, 400, { ok: false, error: `骨架最多 ${PRISM_SKELETON_MAX} 字` })
              return
            }
            await store.saveSkeleton(text)
            send(res, 200, { ok: true, text })
            return
          }
          if (action === 'news') {
            const status = store.news().status.state === 'ready'
              ? await incrementalNews(store).catch(() => store.news().status)
              : await backfillNews(store).catch(() => store.news().status)
            send(res, 200, { ok: true, asOf: Date.now(), status })
            return
          }
          if (action === 'run') {
            // 手动补跑 / 重放今日：只写 `lastFired`（当天已补的时点），**不写** `lastAutoAt`
            // —— 手动不占用自动节奏；自动触发只走 `PrismScheduler`（intervalSec 周期）。
            const slot = typeof body?.slot === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.slot) ? body.slot : 'manual'
            const run = await runPrismForSlot(deps, slot)
            await recordEquity(deps)
            if (slot !== 'manual') await store.markFired(dayOf(Date.now()), slot)
            send(res, 200, { ok: true, asOf: Date.now(), run, orders: deps.trading.orders() })
            return
          }
          if (action === 'review') {
            const result = await runPrismReview(deps)
            send(res, result.ok ? 200 : 400, { ok: result.ok, result })
            return
          }
          if (action === 'factors') {
            const watch = deps.data.watchData().items
            const rows = await factorRowsOf(deps, watch)
            send(res, 200, { ok: true, rows, asOf: dayOf(Date.now()) })
            return
          }
          if (action === 'autoT') {
            const bodyObj = (body ?? {}) as { enabled?: unknown; positions?: unknown }
            const current = deps.store.settings().autoT ?? { enabled: false, positions: {} }
            const nextPositions: Record<string, { enabled: boolean }> = { ...current.positions }
            if (bodyObj.positions !== null && typeof bodyObj.positions === 'object' && !Array.isArray(bodyObj.positions)) {
              for (const [secid, raw] of Object.entries(bodyObj.positions as Record<string, unknown>)) {
                if (!isValidSecid(secid)) continue
                const flag = raw !== null && typeof raw === 'object' ? (raw as { enabled?: unknown }).enabled : undefined
                if (typeof flag === 'boolean') nextPositions[secid] = { enabled: flag }
              }
            }
            // 总状态由逐只开关派生（不单独暴露总开关）
            const enabled = Object.values(nextPositions).some((v) => v.enabled === true)
            await deps.store.patchSettings({ autoT: { enabled, positions: nextPositions } })
            // 关闭某只 ⇒ 撤销它未成交的 T 腿（设计语义：关闭即停）
            await deps.trading.runExclusive(async () => {
              await deps.trading.reloadForWrite()
              const orders = deps.trading.orders()
              let changed = false
              for (const o of orders) {
                if (o.channel !== 'autoT' || o.status !== 'pending') continue
                if (nextPositions[o.secid]?.enabled === true) continue
                // 已成交/部分成交的开腿不能撤（否则裸敞口）；回补腿必须留着把持仓收回来
                if (o.leg === 'close' || (o.filledShares ?? 0) > 0) continue
                o.status = 'cancelled'; o.cancelledAt = Date.now(); o.cancelReason = '做T开关关闭'; o.cancelCode = 'switch-off'; changed = true
              }
              if (changed) await deps.trading.saveAll({ account: deps.trading.account(), orders, fills: deps.trading.fills() })
            })
            const accountNow = deps.trading.account()
            send(res, 200, { ok: true, autoT: autoTPayloadOf(await deps.trading.autoT(), deps.store.settings(), accountNow, dayOf(Date.now()), deps.trading.orders()) })
            return
          }
          if (action === 'reconcileFlows') {
            /**
             * 外部资金流对账（v0.267.0）：
             *   · 默认 **只读预览**：算差异、给 total/today + 应用状态，不写任何东西；
             *   · `confirm: true` 才执行，且**只应用未应用过的 CASH 流水**（按流水 id 记在账户上）；
             *   · 重复调用（含进程重启后）不会二次改 capital/dayStartEquity。
             */
            if (deps.trading.degraded) {
              // 账本读不到 ⇒ 不拿 null 金额做预览（预览也不许看起来「正常」）
              send(res, 503, { ok: false, degraded: true, error: deps.trading.ledgerError() ?? '账本不可读，已停止写入', ledger: deps.trading.degradedInfo() })
              return
            }
            const confirm = body?.confirm === true
            const readEntries = (): Parameters<typeof previewCashFlows>[0] => readPrismLedger(deps.trading.dirOf()) as Parameters<typeof previewCashFlows>[0]
            const now = Date.now()
            const day = dayOf(now)
            const summarize = (p: ReturnType<typeof previewCashFlows>): Record<string, unknown> => ({
              flowTotal: p.total,
              flowToday: p.today,
              applied: { count: p.appliedCount, total: p.appliedTotal },
              pending: { count: p.pending, total: p.total, today: p.today },
              rows: p.rows,
              truncated: p.truncated,
              allRows: p.allRows,
            })
            if (!confirm) {
              const account = withCapitalSingleSource(deps.trading.account())
              const allPreview = previewCashFlows(readEntries(), [], day, 5_000)
              const legacy = account.cashFlowApplied === undefined
              const appliedIds = legacy && body?.includeLegacy !== true ? allPreview.rows.map((r) => r.id) : (account.cashFlowApplied ?? [])
              const preview = previewCashFlows(readEntries(), appliedIds, day, 5_000)
              send(res, 200, {
                ok: true,
                action: 'reconcileFlows',
                preview: true,
                readOnly: true,
                legacy,
                note: legacy
                  ? '旧账本没有 cashFlowApplied 迁移标记：历史 CASH 已按旧路径计入资本，默认不重算；如确认要迁移历史流水，传 includeLegacy:true 后再 confirm。'
                  : '只读预览：未写入任何账本。确认无误后带 confirm:true 再调用一次。',
                account,
                ...summarize(preview),
              })
              return
            }
            const accountForLegacy = withCapitalSingleSource(deps.trading.account())
            if (accountForLegacy.cashFlowApplied === undefined && body?.includeLegacy !== true) {
              send(res, 409, { ok: false, action: 'reconcileFlows', error: '旧账本缺少 cashFlowApplied 迁移标记；为避免重复校正，默认拒绝执行。确认要迁移历史流水时传 includeLegacy:true。' })
              return
            }
            const applied = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('对账资金流水')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('对账资金流水')
              // 锁内重读流水 + 账户幂等账（避免预览到执行之间的 TOCTOU 与重复应用）
              const account = withCapitalSingleSource(deps.trading.account())
              const fresh = previewCashFlows(readEntries(), body?.includeLegacy === true ? [] : (account.cashFlowApplied ?? []), day, 5_000)
              const result = applyCashFlows(account, fresh, Date.now())
              if (result.applied > 0) {
                await deps.trading.saveAll({ account: result.account, orders: deps.trading.orders(), fills: deps.trading.fills() })
              }
              return { result, preview: fresh }
            })
            // 资金变动不是市场亏损：只在实际写入时重置回撤基线（预览不动任何状态）
            if (applied.result.applied > 0) {
              await store.resetDrawdownBaseline(Date.now())
              await store.saveCapital(applied.result.account.capital).catch(() => undefined)
            }
            send(res, 200, {
              ok: true,
              action: 'reconcileFlows',
              preview: false,
              readOnly: false,
              appliedNow: applied.result.applied,
              account: applied.result.account,
              ...summarize(applied.preview),
              note: applied.result.applied === 0
                ? '没有待应用的 CASH 流水（重复调用不会二次校正）'
                : `已应用 ${applied.result.applied} 条流水，资本 ${applied.result.total >= 0 ? '+' : ''}${applied.result.total}，当日基准 ${applied.result.today >= 0 ? '+' : ''}${applied.result.today}`,
            })
            return
          }
          if (action === 'cash') {
            // 现金可编辑
            const cash = Number(body?.cash)
            if (!Number.isFinite(cash) || cash < 0) { send(res, 400, { ok: false, error: '现金必须是非负数' }); return }
            const next = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('调整现金')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('调整现金')
              const account = withCapitalSingleSource(deps.trading.account())
              const before = account.cash
              const delta = Math.round((cash - before) * 100) / 100
              const base = {
                ...account, cash: Math.round(cash * 100) / 100,
                dayStartEquity: account.dayStartEquity === null ? null : Math.round((account.dayStartEquity + delta) * 100) / 100,
                capital: Math.round((account.capital + delta) * 100) / 100,
                capitalLimit: Math.round((account.capital + delta) * 100) / 100,
              }
              // 本次编辑已同步资本 ⇒ 该 CASH 流水记入幂等账，reconcileFlows 不得再算一次
              const ledgerId = `C${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
              // 旧账本首次出现 cashFlowApplied：历史 CASH 已由旧路径计入资本 ⇒ 一并标记，避免之后预览把它们当待处理
              const legacyIds = account.cashFlowApplied === undefined
                ? previewCashFlows(readPrismLedger(deps.trading.dirOf()) as Parameters<typeof previewCashFlows>[0], [], dayOf(Date.now()), 5_000).rows.map((r) => r.id)
                : []
              const value = markCashFlowsApplied(base, [...legacyIds, ledgerId])
              await deps.trading.saveAll({ account: value, orders: deps.trading.orders(), fills: deps.trading.fills() })
              // 现金是账外注资/提取：必须留痕（审计 A5），否则净值凭空变化且无记录
              appendPrismLedger(deps.trading.dirOf(), {
                id: ledgerId,
                ts: Date.now(), kind: 'manual-adjust', op: 'update', secid: 'CASH',
                before: { qty: before, cost: 1 }, after: { qty: value.cash, cost: 1 },
                note: `现金 ${before} → ${value.cash}（差额 ${Math.round((value.cash - before) * 100) / 100}，账外资金变动）`,
              })
              return value
            })
            // 现金直接编辑是账外注资/提取；不是市场亏损，重置回撤基线
            await store.resetDrawdownBaseline(Date.now())
            await store.saveCapital(next.capital).catch(() => undefined)
            send(res, 200, { ok: true, account: next })
            return
          }
          if (action === 'backfillBenchmark') {
            // 回填历史净值点的基准收盘价（1.000300 日线）：缺失会让「超额/命中率」永远是 —。
            const k = await (deps.kline ?? fetchKline)('1.000300', 101, 250).catch(() => null)
            const closes = new Map<string, number>()
            for (const d of k?.days ?? []) if (typeof d.close === 'number' && d.close > 0) closes.set(d.date, d.close)
            if (closes.size === 0) { send(res, 400, { ok: false, error: '基准日线取数失败，未做任何修改' }); return }
            const out = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('回填基准收盘')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('回填基准收盘')
              const before = deps.trading.equity()
              let filled = 0
              const pointsFixed = before.map((p) => {
                if (typeof p.benchmarkClose === 'number' && p.benchmarkClose > 0) return p
                const c = closes.get(p.day)
                if (c === undefined) return p
                filled += 1
                return { ...p, benchmarkClose: c }
              })
              await deps.trading.saveEquity(pointsFixed)
              return { filled, total: before.length, missing: pointsFixed.filter((p) => typeof p.benchmarkClose !== 'number').map((p) => p.day) }
            })
            send(res, 200, { ok: true, ...out })
            return
          }
          if (action === 'normalizeCostBasis') {
            // 把历史「摊薄成本」归一为买入均价：v0.226.0 起卖出不再改变每股成本，
            // 但旧账本里的 cost 仍是摊薄口径（招商轮船 39.64 vs 均价 18.21）⇒ 一次性对齐。
            const out = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('成本口径归一')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('成本口径归一')
              const account = deps.trading.account()
              const positions = account.positions.map((p) => {
                const avg = typeof p.avgCost === 'number' && p.avgCost > 0 ? p.avgCost : null
                if (avg === null) return p
                return { ...p, cost: avg, netCost: Math.round(avg * p.qty * 100) / 100 }
              })
              // 换成本口径会改变未实现盈亏 ⇒ 已实现必须按恒等式同步，否则 equity ≠ capital+realized+unrealized
              const quotesNow = await quoteLiteOf(deps, positions.map((p) => p.secid)).catch(() => ({}))
              const mv = positions.reduce((a, p) => a + p.qty * (quotesNow[p.secid]?.price ?? p.cost), 0)
              const unrealizedNow = positions.reduce((a, p) => a + (p.qty * (quotesNow[p.secid]?.price ?? p.cost) - (p.netCost ?? p.qty * p.cost)), 0)
              const realizedNow = realizedFromIdentity(account.cash + mv, account.capital, unrealizedNow)
              const value = { ...account, positions, ...(realizedNow === null ? {} : { realized: realizedNow }) }
              await deps.trading.saveAll({ account: value, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return positions.map((p) => ({ secid: p.secid, name: p.name, qty: p.qty, cost: p.cost, netCost: p.netCost }))
            })
            send(res, 200, { ok: true, positions: out })
            return
          }
          if (action === 'backfillAvgCost') {
            const out = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('回填买入均价')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('回填买入均价')
              const account = deps.trading.account()
              const logs = account.copyLogs as ReadonlyArray<{ at: number; after?: string[] }>
              const positions = account.positions.map((p) => ({
                ...p,
                avgCost: avgCostFromHistory(p.secid, logs, deps.trading.fills(), readPrismLedger(dataHome()) as never, p.cost),
              }))
              const value = { ...account, positions }
              await deps.trading.saveAll({ account: value, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return positions.map((p) => ({ secid: p.secid, name: p.name, cost: p.cost, avgCost: p.avgCost }))
            })
            send(res, 200, { ok: true, positions: out })
            return
          }
          if (action === 'rebase') {
            // 账本校平：realized := equity − capital − 未实现盈亏；并把回撤闸门基线挪到当前净值点。
            // 目的：历史 bug 造成的 realized/净值序列失真不再让「累计 −17%」永久冻结新买单。
            const quotes = await quoteLiteOf(deps, deps.trading.account().positions.map((p) => p.secid)).catch(() => ({}))
            const out = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('校平账本')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('校平账本')
              const account = deps.trading.account()
              const rows = account.positions.map((p) => {
                const px = quotes[p.secid]?.price ?? null
                const mv = px === null ? p.qty * p.cost : p.qty * px
                const net = p.netCost ?? p.qty * p.cost
                return { mv, net }
              })
              const equity = rows.reduce((a, r) => a + r.mv, 0) + account.cash
              const unrealized = rows.reduce((a, r) => a + (r.mv - r.net), 0)
              const realized = realizedFromIdentity(equity, account.capital, unrealized)
              if (realized === null) throw new Error('账本数据不完整（净值/本金/未实现盈亏含非法值），已拒绝校平')
              const before = account.realized
              // 不再把 available 全部解锁（审计 C1：当日买入会被校平绕过 T+1）；手工调整已在 update 时解锁
              const value = { ...account, realized }
              await deps.trading.saveAll({ account: value, orders: deps.trading.orders(), fills: deps.trading.fills() })
              await deps.store.patchSettings({ gateBaseAt: Date.now() })
              return { before, after: realized, equity, unrealized, cash: account.cash }
            })
            send(res, 200, { ok: true, ...out })
            return
          }
          if (action === 'resetDrawdown') {
            const settings = await store.resetDrawdownBaseline(Date.now())
            send(res, 200, { ok: true, settings })
            return
          }
          if (action === 'capital') {
            const limit = Number(body?.capitalLimit)
            if (!Number.isFinite(limit) || limit <= 0) {
              send(res, 400, { ok: false, error: '资金上限必须是正数' })
              return
            }
            const next = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('调整资金上限')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('调整资金上限')
              const account = withCapitalSingleSource(deps.trading.account())
              // 资金单源：差额按 `capital`（不是兼容别名）算；capitalLimit 同步同值
              const delta = Math.round((limit - capitalOf(account)) * 100) / 100
              const cash = Math.round((account.cash + delta) * 100) / 100
              if (cash < 0) return { error: '资金上限低于当前持仓成本 + 已用现金，不能把现金改为负数' as const }
              const value = { ...account, capital: limit, capitalLimit: limit, cash, dayStartEquity: account.dayStartEquity === null ? null : Math.round((account.dayStartEquity + delta) * 100) / 100 }
              await deps.trading.saveAll({ account: value, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return { account: value }
            })
            if ('error' in next) { send(res, 400, { ok: false, error: next.error }); return }
            const settings = await store.saveCapital(limit)
            await store.resetDrawdownBaseline(Date.now())
            send(res, 200, { ok: true, account: next.account, settings })
            return
          }
          if (action === 'copy') {
            const rows = await copyRowsOf(deps)
            // 真实持仓为空时按成本复制会把模拟盘清空并重置现金（审计 A2）⇒ 直接拒绝
            if (rows.length === 0) {
              send(res, 400, { ok: false, error: '真实持仓为空：按成本复制会清空模拟盘并重置现金，已拒绝。请先用有持仓的账户，或显式清仓。' })
              return
            }
            const required = Math.round(rows.reduce((sum, r) => sum + Math.round(Math.max(0, r.cost) * 100) / 100 * Math.max(0, r.qty), 0) * 100) / 100
            const copied = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('按成本复制持仓')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('按成本复制持仓')
              const account = withCapitalSingleSource(deps.trading.account())
              const capitalBefore = capitalOf(account)
              const capitalAfter = Math.max(capitalBefore, required)
              const raised = capitalAfter > capitalBefore
              const result = copyAtCost(rows, { ...account, capital: capitalAfter, capitalLimit: capitalAfter }, Date.now())
              // 资金单源：复制后的账户资本与兼容别名同值；复制 = 新账本 ⇒ 不继承旧账本的回撤冻结
              result.account = { ...result.account, capital: capitalAfter, capitalLimit: capitalAfter, buyFreezeReason: null, dayStartEquity: capitalAfter }
              // 复制 = 新账本：旧挂单全部作废（否则旧买单用新现金成交、旧卖单卖掉新持仓）
              for (const o of deps.trading.orders()) {
                if (o.status === 'pending') { o.status = 'cancelled'; o.cancelledAt = Date.now(); o.cancelReason = '复制重置'; o.cancelCode = 'copy-reset' }
              }
              await deps.trading.saveAll({ account: result.account, orders: deps.trading.orders(), fills: deps.trading.fills() })
              return { result, capitalBefore, capitalAfter, raised }
            })
            const settings = await store.saveCapital(copied.capitalAfter)
            await recordEquity(deps)
            send(res, 200, {
              ok: true,
              account: { ...copied.result.account, capital: copied.capitalAfter },
              settings,
              copy: {
                requestedPositions: rows.length,
                copiedPositions: copied.result.account.positions.length,
                required,
                capitalBefore: copied.capitalBefore,
                capitalAfter: copied.capitalAfter,
                raised: copied.raised,
              },
              log: copied.result.log,
              skipped: copied.result.skipped,
            })
            return
          }
          if (action === 'recover') {
            const account = deps.trading.account()
            const rebuilt = rebuildFromOrders(account, deps.trading.orders())
            send(res, 200, { ok: true, fills: rebuilt.fills, cash: rebuilt.cash, note: rebuilt.note })
            return
          }
          if (action === 'repricePending') {
            // 手动操作：只重定价主挂单；自动做T 的配对腿不在本动作内改价，避免破坏 T 对。
            const current = deps.trading.orders().filter((o) => o.status === 'pending' && o.channel !== 'autoT' && (o.filledShares ?? 0) === 0)
            if (current.length === 0) {
              send(res, 200, { ok: true, action: 'repricePending', changed: [], note: '没有可重定价的主挂单' })
              return
            }
            const quotes = await quoteLiteOf(deps, [...new Set(current.map((o) => o.secid))])
            const base: PrismDecision = {
              limits: { singlePct: null, totalPct: null, note: null },
              orders: current.map((o) => ({ secid: o.secid, side: o.side, price: o.price, shares: o.shares, reason: o.reason, ...(o.modelPrice !== undefined ? { modelPrice: o.modelPrice } : {}) })),
              cancel: [], rejects: [], parseError: null,
            }
            const adjusted = await applyTrendAwarePricing(deps, base, quotes, dayOf(Date.now()))
            const bySecidSide = new Map(adjusted.orders.map((o) => [`${o.secid}|${o.side}`, o]))
            const result = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('趋势重定价')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('趋势重定价')
              const account = deps.trading.account()
              const orders = deps.trading.orders().slice()
              let cash = account.cash
              const changed: Array<{ id: string; name: string; oldPrice: number; newPrice: number; reason: string }> = []
              for (const o of orders) {
                if (o.status !== 'pending' || o.channel === 'autoT' || (o.filledShares ?? 0) > 0) continue
                const next = bySecidSide.get(`${o.secid}|${o.side}`)
                if (next === undefined || next.price === o.price) continue
                const delta = o.side === 'buy' ? (next.price - o.price) * o.shares : 0
                if (o.side === 'buy' && delta > cash) continue
                if (o.side === 'buy') cash -= delta
                const oldPrice = o.price
                o.status = 'cancelled'; o.cancelledAt = Date.now(); o.cancelReason = '趋势重定价'; o.cancelCode = 'reprice'
                orders.push({
                  ...o,
                  id: `${o.id}-r${Date.now().toString(36)}`,
                  price: next.price,
                  modelPrice: o.modelPrice ?? oldPrice,
                  decidedAt: Date.now(),
                  status: 'pending',
                  skipCode: undefined,
                  skipReason: undefined,
                  reason: `${o.reason}；趋势重定价 ${oldPrice}→${next.price}`,
                  lastBarTime: undefined,
                })
                changed.push({ id: o.id, name: o.name, oldPrice, newPrice: next.price, reason: '趋势重定价' })
              }
              if (changed.length > 0) await deps.trading.saveAll({ account, orders, fills: deps.trading.fills() })
              return { changed, orders }
            })
            send(res, 200, { ok: true, action: 'repricePending', ...result })
            return
          }
          if (action === 'cancel') {
            const orderId = typeof body?.orderId === 'string' ? body.orderId : ''
            const result = await deps.trading.runExclusive(async () => {
              deps.trading.assertWritable('撤单')
              await deps.trading.reloadForWrite()
              deps.trading.assertWritable('撤单')
              const orders = deps.trading.orders()
              const order = orders.find((o) => o.id === orderId && o.status === 'pending')
              if (order === undefined) return { ok: false as const, error: '没有可撤销的挂单' }
              order.status = 'cancelled'
              order.cancelledAt = Date.now()
              order.cancelReason = '手动撤销'; order.cancelCode = 'manual'
              await deps.trading.saveAll({ account: deps.trading.account(), orders, fills: deps.trading.fills() })
              return { ok: true as const, orders }
            })
            send(res, 200, result)
            return
          }
          if (action === 'match') {
            // v0.267.0：撮合前再查一次回撤冻结与候选池（与落单同口径，不新建旁路）
            const settingsNow = store.settings()
            const gateNow = drawdownGateOf(deps.trading.equity(), store.runs().at(-1)?.drawdown ?? null, Date.now(), {
              dailyLimitPct: typeof settingsNow.maxDDPct === 'number' ? settingsNow.maxDDPct : 3,
              cumulativeLimitPct: typeof settingsNow.maxCumDDPct === 'number' ? settingsNow.maxCumDDPct : 10,
              baseAt: settingsNow.gateBaseAt,
            })
            const poolNow = candidatePoolOf(deps.trading.account().positions, deps.data.watchData().items)
            const result = await matchTick(deps.trading, {
              quotes: (secids) => quoteLiteOf(deps, secids),
              bars: (secid, day) => import('./prismAccount.ts').then((m) => m.fetchOneMinuteBars(secid, day)),
              participationRate: settingsNow.participationRate ?? 0.1,
              gates: {
                buyFreezeReason: gateNow.triggered
                  ? `日回撤 ${gateNow.dailyPct === null ? '—' : `${gateNow.dailyPct.toFixed(2)}%`} / 累计 ${gateNow.cumulativePct === null ? '—' : `${gateNow.cumulativePct.toFixed(2)}%`} 触发冻结（${gateNow.status}）`
                  : null,
                poolReasonOf: (secid) => (poolNow.has(secid) ? null : '候选池外标的（不在「持仓 + 可交易自选」内），拒绝成交'),
              },
            })
            send(res, 200, { ok: true, ...result, trading: tradingOf(deps.trading) })
            return
          }
          send(res, 400, { ok: false, error: '未知 action' })
        } catch (error) {
          // P0-2：账本不可读是**客户端可纠正**的状态（去修复），不是 500
          const status = error instanceof LedgerUnreadableError ? 400 : 500
          send(res, status, { ok: false, error: String((error as Error).message ?? error).slice(0, 160) })
        }
      },
    },
    {
      kind: 'exact',
      path: '/tradewatcher/prism/selftest',
      handler: async (_req, res) => {
        const started = Date.now()
        let ok = false
        let error: string | null = null
        let model: string | null = null
        let text: string | null = null
        let chunks: Array<{ type: string; keys: string[] }> = []
        try {
          const resolved = await import('./prismLlm.ts').then((m) => m.resolvePrismModel(deps.get, deps.store.settings().model ?? null))
          if (resolved.llm === null || resolved.info.provider === null || resolved.info.model === null) {
            error = resolved.info.error ?? '模型不可用'
          } else {
            model = `${resolved.info.provider} / ${resolved.info.model}`
            const r = await import('./prismLlm.ts').then((m) =>
              m.streamText(resolved.llm as never, { provider: resolved.info.provider as string, model: resolved.info.model as string },
                [{ role: 'user', content: '只回复 OK' }], undefined, AbortSignal.timeout(20_000)),
            )
            ok = r.text !== null && r.error === null
            text = r.text
            chunks = r.chunks
            error = r.error
          }
        } catch (e) {
          error = String(e).slice(0, 200)
        }
        send(res, 200, { ok, error, model, elapsedMs: Date.now() - started, text, chunks })
      },
    },
  ]
}
