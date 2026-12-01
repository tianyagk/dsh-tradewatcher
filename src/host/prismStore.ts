/**
 * 棱镜的本地状态（批次 1+2）：调度设置 / 骨架 / 金十新闻 / 研判运行。
 *
 * 落盘（`DSH_HOME/dsh-tradewatcher/`）：
 *   · `prism-settings.json`  `{times, intervalSec, lastAutoAt, lastFired}`（`updateJsonLocked`；读失败走 `ReadGuard`，不覆写）
 *   · `prism-skeleton.md`    纯文本（`writeFileAtomic`；首次打开写默认骨架）
 *   · `prism-news.json`      `{status, items}`（保留 24h）
 *   · `prism-runs.json`      `{runs}`（保留最近 20 次）
 *   · `prism-runs-archive.jsonl`  完整 run（replaceRun 的最终版；同 startedAt 只留一条）
 *
 * 坏文件先隔离（`.corrupt-*`）再重建；单进程只允许一个实例（由 core 内核持有）。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  PRISM_DEFAULT_CAPITAL,
  PRISM_DEFAULT_INTERVAL_SEC,
  PRISM_DEFAULT_SKELETON,
  PRISM_DEFAULT_TIMES,
  PRISM_INTERVAL_OPTIONS,
  PRISM_NEWS_KEEP_MS,
  PRISM_RUNS_KEEP,
  type PrismNewsItem,
  type PrismNewsStatus,
  type PrismRun,
  type PrismSettings,
  type PrismTarget,
} from '../shared/prism.ts'
import { dataHome } from './store.ts'
import { readJsonForUpdate, updateJsonLocked, withFileLock } from './lock.ts'
import { ReadGuard, quarantineFile } from './readGuard.ts'
import { writeFileAtomic } from './atomic.ts'
import { beijingIsoOf, dayOf, parseMarketStamp } from './time.ts'

const DEFAULT_STATUS: PrismNewsStatus = { state: 'idle', pages: 0, lastSeenId: null, fetchedAt: null, reason: null, items: 0 }

const defaultSettings = (): PrismSettings => ({ times: [...PRISM_DEFAULT_TIMES], intervalSec: PRISM_DEFAULT_INTERVAL_SEC, lastFired: {}, model: null, capital: PRISM_DEFAULT_CAPITAL, participationRate: 0.1, industryLimits: {}, maxBuyOrdersPerRound: 4, maxTPlansPerRound: 2, minOrderYuan: 10_000, regularOrderMinYuan: 30_000, regularOrderMaxYuan: 50_000, coreOrderMinYuan: 50_000, coreOrderMaxYuan: 100_000 })

/** 合法决策周期：只认 `PRISM_INTERVAL_OPTIONS`（300 / 600 / 1200 / 1800 / 3600）；其余（含旧文件缺字段、旧的 900）⇒ 600 */
const intervalSecOf = (v: unknown): number => (
  typeof v === 'number' && (PRISM_INTERVAL_OPTIONS as readonly number[]).includes(v) ? v : PRISM_DEFAULT_INTERVAL_SEC
)

/** 自动做T 账本（只存计划/成交/结算，成交金额仍以主账本 fills 为准） */
export interface AutoTPlanRec {
  id: string; secid: string; name: string; day: string
  direction: 'buy-first' | 'sell-first'
  buyPrice: number | null; sellPrice: number | null; shares: number
  status: 'planned' | 'waiting' | 'open-filled' | 'done' | 'aborted'
  observe: string | null; reasoning: string | null; conclusion: string | null
  pairId?: string
  /** 强制回补失败原因（有值 ⇒ 净持仓可能偏离，需次日处理） */
  failReason?: string
  /** v0.252.0：门槛结果（t-gate-v2） */
  gateCode?: string
  gateDetail?: string
  gateVersion?: string
  spreadPct?: number | null
  netYuan?: number | null
  at: number
}
export interface AutoTTradeRec {
  id: string; planId: string; secid: string; side: 'buy' | 'sell'
  shares: number; price: number; at: number; leg: 'open' | 'close'; forced?: boolean
}
export interface AutoTResultRec {
  id: string; planId: string; secid: string; day: string
  buyPrice: number; sellPrice: number; shares: number; fees: number; net: number; at: number
}
export interface AutoTRecon { day: string; secid: string; openQty: number; closeQty: number; diff: number; at: number }
export interface AutoTFile { plans: AutoTPlanRec[]; trades: AutoTTradeRec[]; results: AutoTResultRec[]; recons?: AutoTRecon[] }

/** P1-4/P1-3：每轮决策的持久化计划状态（跨进程/重启可见，供下一轮提示词回灌） */
export interface PrismReviewRec {
  day: string
  at: number
  summary: string | null
  error: string | null
  skeletonBefore: string
  skeletonAfter: string | null
  model: { provider: string; model: string } | null
}

export interface PrismPlanState {
  day: string
  updatedAt: number
  roundType: string
  note: string | null
  mainOrderIds: string[]
  tPlanPairIds: string[]
  watchPlans?: Array<{ secid: string; side: 'buy' | 'sell'; triggerPrice: number; shares: number; expireAt?: string | null; invalid?: string | null; reason?: string | null }>
}

export class PrismStore {
  private readonly dir: string
  private readonly guard = new ReadGuard()
  private settingsValue: PrismSettings = defaultSettings()
  private skeletonValue = PRISM_DEFAULT_SKELETON
  private newsStatus: PrismNewsStatus = { ...DEFAULT_STATUS }
  private newsItems: PrismNewsItem[] = []
  private runsValue: PrismRun[] = []
  /** 归档里已出现过的 `startedAt`（懒加载一次，之后随追加/替换更新，避免每次读写整份 JSONL） */
  private archivedStartsValue: Set<number> | null = null
  private archivedStartsLoading: Promise<Set<number>> | null = null
  private autoTValue: AutoTFile = { plans: [], trades: [], results: [] }
  private planStateValue: PrismPlanState | null = null
  private reviewsValue: PrismReviewRec[] = []
  private targetsValue: PrismTarget[] = []
  private initialized = false

  constructor(dir = dataHome()) {
    this.dir = dir
  }

  private pathOf(name: string): string {
    return join(this.dir, name)
  }

  async init(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    await mkdir(this.dir, { recursive: true })
    await this.loadSettings()
    await this.loadNews()
    await this.loadRuns()
    await this.loadAutoT()
    await this.loadTargets()
    try {
      this.skeletonValue = await readFile(this.pathOf('prism-skeleton.md'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.guard.markUnreadable(this.pathOf('prism-skeleton.md'), error)
      }
      // 首次打开：写默认骨架（用户可编辑）
      if (this.guard.reasonOf(this.pathOf('prism-skeleton.md')) === null) {
        await writeFileAtomic(this.pathOf('prism-skeleton.md'), PRISM_DEFAULT_SKELETON).catch(() => undefined)
      }
    }
  }

  private async loadJson<T>(name: string): Promise<T | null> {
    const file = this.pathOf(name)
    try {
      const disk = await readJsonForUpdate(file, 'null')
      this.guard.clear(file)
      if (disk === null || typeof disk !== 'object') return null
      return disk as T
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const reason = this.guard.markUnreadable(file, error)
        console.warn(`[tradewatcher] 棱镜状态读不到（${file}）：${reason}`)
      }
      return null
    }
  }

  private async loadSettings(): Promise<void> {
    const disk = await this.loadJson<{ times?: unknown; intervalSec?: unknown; lastAutoAt?: unknown; lastFired?: unknown; model?: unknown; capital?: unknown; participationRate?: unknown; industryLimits?: unknown; perStockPct?: unknown; stopLossPct?: unknown; perOrderYuan?: unknown; maxPosPct?: unknown; maxDDPct?: unknown; minCashPct?: unknown; maxCumDDPct?: unknown; gateBaseAt?: unknown; autoT?: unknown; maxBuyOrdersPerRound?: unknown; maxTPlansPerRound?: unknown; lastReviewDay?: unknown; minOrderYuan?: unknown; regularOrderMinYuan?: unknown; regularOrderMaxYuan?: unknown; coreOrderMinYuan?: unknown; coreOrderMaxYuan?: unknown }>('prism-settings.json')
    if (disk === null) return
    // 严格 HH:MM（旧正则 ^\d{2}:\d{2}$ 会放过 99:99）
    const times = Array.isArray(disk.times) ? disk.times.filter((t): t is string => typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t)) : []
    const capital = typeof disk.capital === 'number' && Number.isFinite(disk.capital) && disk.capital > 0 ? disk.capital : PRISM_DEFAULT_CAPITAL
    const participationRate = typeof disk.participationRate === 'number' && Number.isFinite(disk.participationRate) && disk.participationRate > 0 && disk.participationRate <= 1 ? disk.participationRate : 0.1
    const industryLimits: Record<string, number> = {}
    if (disk.industryLimits !== null && typeof disk.industryLimits === 'object' && !Array.isArray(disk.industryLimits)) {
      for (const [name, v] of Object.entries(disk.industryLimits as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) industryLimits[name] = v
      }
    }
    const lastFired: Record<string, string[]> = {}
    if (disk.lastFired !== null && typeof disk.lastFired === 'object') {
      for (const [day, slots] of Object.entries(disk.lastFired as Record<string, unknown>)) {
        if (/^\d{4}-\d{2}-\d{2}$/.test(day) && Array.isArray(slots)) {
          lastFired[day] = slots.filter((s): s is string => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s))
        }
      }
    }
    // v0.244.1：autoT 开关必须读回（否则重启后开关全丢、界面又变回「已关闭」）
    const rawAutoT = disk.autoT
    let autoT: { enabled: boolean; positions: Record<string, { enabled: boolean }> } | undefined
    if (rawAutoT !== null && typeof rawAutoT === 'object' && !Array.isArray(rawAutoT)) {
      const o = rawAutoT as { enabled?: unknown; positions?: unknown }
      const positions: Record<string, { enabled: boolean }> = {}
      if (o.positions !== null && typeof o.positions === 'object' && !Array.isArray(o.positions)) {
        for (const [secid, v] of Object.entries(o.positions as Record<string, unknown>)) {
          if (!/^[0-9]{1,3}\.[A-Za-z0-9]+$/.test(secid)) continue
          const flag = v !== null && typeof v === 'object' ? (v as { enabled?: unknown }).enabled : undefined
          if (typeof flag === 'boolean') positions[secid] = { enabled: flag }
        }
      }
      autoT = { enabled: o.enabled === true || Object.values(positions).some((p) => p.enabled), positions }
    }
    const rawModel = disk.model
    const model =
      rawModel !== null && rawModel !== undefined && typeof rawModel === 'object' &&
      typeof (rawModel as { provider?: unknown }).provider === 'string' &&
      typeof (rawModel as { model?: unknown }).model === 'string'
        ? { provider: (rawModel as { provider: string }).provider, model: (rawModel as { model: string }).model }
        : null
    // 百分比类约束只接受 0–100；金额类只接受 ≥0（负数此前会被原样收下，让裁剪阈值变成负值）
    const pctOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null)
    const moneyOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
    this.settingsValue = {
      times: times.length > 0 ? times : [...PRISM_DEFAULT_TIMES],
      // 旧文件没有 intervalSec / 值非法（含旧档位 900）⇒ 600（不是"未设置"，界面按 600s 显示）
      intervalSec: intervalSecOf(disk.intervalSec),
      // 旧文件没有 lastAutoAt ⇒ 视为从未自动跑过（调度器按「本时段首次」立即触发一次）
      lastAutoAt: typeof disk.lastAutoAt === 'number' && Number.isFinite(disk.lastAutoAt) && disk.lastAutoAt > 0 ? disk.lastAutoAt : undefined,
      lastFired, model, capital, participationRate, industryLimits,
      // v0.203.0：约束六字段（旧文件没有 ⇒ null，不猜）
      perStockPct: pctOrNull(disk.perStockPct),
      stopLossPct: pctOrNull(disk.stopLossPct),
      perOrderYuan: moneyOrNull(disk.perOrderYuan),
      maxPosPct: pctOrNull(disk.maxPosPct),
      maxDDPct: pctOrNull(disk.maxDDPct),
      minCashPct: pctOrNull(disk.minCashPct),
      // v0.224.1：这两个字段以前没进 init ⇒ 每次重启都丢（回撤闸门基线失效、累计阈值回默认）
      maxCumDDPct: pctOrNull(disk.maxCumDDPct),
      gateBaseAt: typeof disk.gateBaseAt === 'number' && Number.isFinite(disk.gateBaseAt) && disk.gateBaseAt > 0 ? disk.gateBaseAt : undefined,
      maxBuyOrdersPerRound: typeof disk.maxBuyOrdersPerRound === 'number' && disk.maxBuyOrdersPerRound >= 1 && disk.maxBuyOrdersPerRound <= 20 ? Math.floor(disk.maxBuyOrdersPerRound) : 4,
      maxTPlansPerRound: typeof disk.maxTPlansPerRound === 'number' && disk.maxTPlansPerRound >= 1 && disk.maxTPlansPerRound <= 10 ? Math.floor(disk.maxTPlansPerRound) : 2,
      ...(autoT === undefined ? {} : { autoT }),
      ...(typeof disk.lastReviewDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(disk.lastReviewDay) ? { lastReviewDay: disk.lastReviewDay } : {}),
      ...(typeof disk.minOrderYuan === 'number' && Number.isFinite(disk.minOrderYuan) && disk.minOrderYuan >= 0 ? { minOrderYuan: disk.minOrderYuan } : {}),
      ...(typeof disk.regularOrderMinYuan === 'number' && Number.isFinite(disk.regularOrderMinYuan) && disk.regularOrderMinYuan >= 0 ? { regularOrderMinYuan: disk.regularOrderMinYuan } : {}),
      ...(typeof disk.regularOrderMaxYuan === 'number' && Number.isFinite(disk.regularOrderMaxYuan) && disk.regularOrderMaxYuan >= 0 ? { regularOrderMaxYuan: disk.regularOrderMaxYuan } : {}),
      ...(typeof disk.coreOrderMinYuan === 'number' && Number.isFinite(disk.coreOrderMinYuan) && disk.coreOrderMinYuan >= 0 ? { coreOrderMinYuan: disk.coreOrderMinYuan } : {}),
      ...(typeof disk.coreOrderMaxYuan === 'number' && Number.isFinite(disk.coreOrderMaxYuan) && disk.coreOrderMaxYuan >= 0 ? { coreOrderMaxYuan: disk.coreOrderMaxYuan } : {}),
    }
  }

  private async loadNews(): Promise<void> {
    const disk = await this.loadJson<{ status?: unknown; items?: unknown }>('prism-news.json')
    if (disk === null) return
    const items = Array.isArray(disk.items) ? disk.items.filter(isNewsItem).map((it) => ({ ...it, important: it.important === true })) : []
    const cutoff = Date.now() - PRISM_NEWS_KEEP_MS
    // 与 prismNews 共用同一个时间解析（旧实现用 Date.parse，格式一变就静默清空）
    this.newsItems = items.filter((it) => {
      const ts = parseMarketStamp(it.time)
      return Number.isFinite(ts) && ts >= cutoff
    })
    const st = disk.status as Partial<PrismNewsStatus> | undefined
    if (st !== undefined && typeof st === 'object' && typeof st.state === 'string') {
      this.newsStatus = {
        state: st.state as PrismNewsStatus['state'],
        pages: typeof st.pages === 'number' ? st.pages : 0,
        lastSeenId: typeof st.lastSeenId === 'string' ? st.lastSeenId : null,
        fetchedAt: typeof st.fetchedAt === 'number' ? st.fetchedAt : null,
        reason: typeof st.reason === 'string' ? st.reason : null,
        items: this.newsItems.length,
      }
    }
  }

  private async loadAutoT(): Promise<void> {
    const reviewDisk = await this.loadJson<{ reviews?: unknown }>('prism-reviews.json')
    if (reviewDisk !== null && Array.isArray(reviewDisk.reviews)) {
      const cutoff = dayOf(Date.now() - 60 * 86_400_000)
      this.reviewsValue = reviewDisk.reviews.filter((x): x is PrismReviewRec => {
        if (x === null || typeof x !== 'object') return false
        const r = x as Record<string, unknown>
        return typeof r['day'] === 'string' && r['day'] >= cutoff && typeof r['at'] === 'number'
      }).map((r) => r as PrismReviewRec)
    }
    const planDisk = await this.loadJson<{ plan?: unknown }>('prism-plan.json')
    if (planDisk !== null && typeof planDisk.plan === 'object' && planDisk.plan !== null) {
      const p = planDisk.plan as Record<string, unknown>
      if (typeof p['day'] === 'string' && typeof p['updatedAt'] === 'number' && p['day'] >= dayOf(Date.now() - 7 * 86_400_000)) {
        this.planStateValue = {
          day: p['day'], updatedAt: p['updatedAt'], roundType: typeof p['roundType'] === 'string' ? p['roundType'] : '常规执行',
          note: typeof p['note'] === 'string' ? p['note'] : null,
          mainOrderIds: Array.isArray(p['mainOrderIds']) ? p['mainOrderIds'].filter((x): x is string => typeof x === 'string') : [],
          tPlanPairIds: Array.isArray(p['tPlanPairIds']) ? p['tPlanPairIds'].filter((x): x is string => typeof x === 'string') : [],
          ...(Array.isArray(p['watchPlans']) ? { watchPlans: p['watchPlans'] as NonNullable<PrismPlanState['watchPlans']> } : {}),
        }
      }
    }

    const disk = await this.loadJson<{ plans?: unknown; trades?: unknown; results?: unknown }>('prism-autot.json')
    if (disk === null) return
    const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
    this.autoTValue = {
      plans: arr(disk.plans) as AutoTPlanRec[],
      trades: arr(disk.trades) as AutoTTradeRec[],
      results: arr(disk.results) as AutoTResultRec[],
    }
  }

  autoT(): AutoTFile {
    return JSON.parse(JSON.stringify(this.autoTValue)) as AutoTFile
  }

  planState(): PrismPlanState | null {
    return this.planStateValue === null ? null : JSON.parse(JSON.stringify(this.planStateValue)) as PrismPlanState
  }

  reviews(): PrismReviewRec[] { return this.reviewsValue.slice() }

  async saveReview(next: PrismReviewRec): Promise<void> {
    this.reviewsValue = [...this.reviewsValue.filter((r) => r.day !== next.day), next].slice(-60)
    await updateJsonLocked(this.pathOf('prism-reviews.json'), () => ({ v: 1, reviews: this.reviewsValue })).catch(() => undefined)
  }

  async savePlanState(next: PrismPlanState): Promise<void> {
    this.planStateValue = next
    await updateJsonLocked(this.pathOf('prism-plan.json'), () => ({ v: 1, plan: next })).catch(() => undefined)
  }

  /** 写入自动做T 账本（计划/成交/结算）；与主三账本分开，失败不影响主账 */
  /** R-14：保存每轮动作预算（新买入主单 / T 计划上限） */
  async saveBudget(maxBuyOrdersPerRound: number, maxTPlansPerRound: number): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, maxBuyOrdersPerRound, maxTPlansPerRound }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  /** 记录 16:00 复盘已跑（按北京日期） */
  async markReview(day: string): Promise<void> {
    this.settingsValue = { ...this.settingsValue, lastReviewDay: day }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
  }

  async saveAutoT(next: AutoTFile): Promise<void> {
    this.autoTValue = next
    await updateJsonLocked(this.pathOf('prism-autot.json'), () => ({ v: 1, ...next })).catch(() => undefined)
  }

  private async loadRuns(): Promise<void> {
    const disk = await this.loadJson<{ runs?: unknown }>('prism-runs.json')
    if (disk === null) return
    const rawRuns = Array.isArray(disk.runs) ? disk.runs.filter(isRun).slice(-PRISM_RUNS_KEEP) : []
    this.runsValue = rawRuns.map(normalizeRunOf)
  }

  settings(): PrismSettings {
    return JSON.parse(JSON.stringify(this.settingsValue)) as PrismSettings
  }

  /**
   * 保存调度设置：`times`（手动重放时点）与 `intervalSec`（自动决策周期，秒）可单独或同时更新。
   *
   * ⚠ `times` 自 v0.209.0 起**只服务手动「重放今日」**，不再参与自动调度；
   * 自动决策由 `PrismScheduler.intervalDue` 按 `intervalSec` 在交易时段内周期触发。
   */
  async saveSchedule(patch: { times?: string[]; intervalSec?: number }): Promise<PrismSettings> {
    const next: PrismSettings = { ...this.settingsValue }
    if (patch.times !== undefined) {
      next.times = [...new Set(patch.times.map((t) => t.trim()))].filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)).sort()
    }
    if (patch.intervalSec !== undefined) next.intervalSec = patch.intervalSec
    this.settingsValue = next
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...next })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  /** 通用设置补丁（v0.222.0）：仅用于回撤闸门基线等少量字段，避免再加一堆专用方法 */
  async patchSettings(patch: Partial<PrismSettings>): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, ...patch }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  /** 兼容旧调用：只更新时点（行为与 v0.206.0 完全一致） */
  async saveTimes(times: string[]): Promise<PrismSettings> {
    return this.saveSchedule({ times })
  }

  /** 保存资金上限（与账户同值；入金/改上限走这里） */
  /** 手工入金/出金/持仓修正后重置回撤基线：这些动作不是市场亏损，不应触发回撤闸门 */
  async resetDrawdownBaseline(at: number = Date.now()): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, gateBaseAt: at }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  async saveCapital(capital: number): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, capital }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  /** 保存行业上限（名称 → 百分比；空对象即清空） */
  /** v0.203.0：持久化约束六字段（只覆盖传入的非 null 值） */
  async saveConstraints(patch: Partial<Record<'perStockPct' | 'stopLossPct' | 'perOrderYuan' | 'maxPosPct' | 'maxDDPct' | 'minCashPct', number | null>>): Promise<PrismSettings> {
    const current = this.settings()
    const next: PrismSettings = { ...current, ...patch }
    this.settingsValue = next
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...next })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return next
  }

  async saveIndustryLimits(limits: Record<string, number>): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, industryLimits: limits }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
    return this.settings()
  }

  /** 保存研判/自检模型（provider/model 由路由先做未知 provider 校验） */
  async saveModel(provider: string, model: string): Promise<PrismSettings> {
    this.settingsValue = { ...this.settingsValue, model: { provider, model } }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch(() => undefined)
    return this.settings()
  }

  async markFired(day: string, slot: string): Promise<void> {
    const slots = new Set(this.settingsValue.lastFired[day] ?? [])
    slots.add(slot)
    this.settingsValue.lastFired = { ...this.settingsValue.lastFired, [day]: [...slots].sort() }
    // 只保留今天（避免文件无限增长）
    const keep: Record<string, string[]> = { [day]: this.settingsValue.lastFired[day] as string[] }
    this.settingsValue.lastFired = keep
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch(() => undefined)
  }

  /**
   * 记录一次**自动**决策的触发时刻（epoch ms）并落盘。
   *
   * 由 `PrismScheduler` 在每轮 run **跑完**后调用（失败也写：避免 30 秒节拍重试风暴）；
   * 进程重启后 `intervalDue` 读它来判周期 —— 不会立刻重复触发（除非已超周期）。
   * 手动补跑不调用本方法。
   */
  async markAutoFired(at: number): Promise<void> {
    if (!Number.isFinite(at) || at <= 0) return
    this.settingsValue = { ...this.settingsValue, lastAutoAt: at }
    await updateJsonLocked(this.pathOf('prism-settings.json'), () => ({ v: 1, ...this.settingsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-settings.json'), error)
    })
  }

  skeleton(): string {
    return this.skeletonValue
  }

  async saveSkeleton(text: string): Promise<void> {
    this.skeletonValue = text
    await writeFileAtomic(this.pathOf('prism-skeleton.md'), text)
  }

  news(): { status: PrismNewsStatus; items: PrismNewsItem[] } {
    return { status: { ...this.newsStatus, items: this.newsItems.length }, items: this.newsItems.slice() }
  }

  async saveNews(items: PrismNewsItem[], status: PrismNewsStatus): Promise<void> {
    const cutoff = Date.now() - PRISM_NEWS_KEEP_MS
    const merged = new Map<string, PrismNewsItem>()
    for (const it of [...items, ...this.newsItems]) {
      if (!isNewsItem(it)) continue
      const ts = parseMarketStamp(it.time)
      if (!Number.isFinite(ts) || ts < cutoff) continue
      merged.set(it.id, it)
    }
    this.newsItems = [...merged.values()].sort((a, b) => (a.time < b.time ? 1 : -1))
    this.newsStatus = { ...status, items: this.newsItems.length }
    await updateJsonLocked(this.pathOf('prism-news.json'), () => ({ v: 1, status: this.newsStatus, items: this.newsItems })).catch(() => undefined)
  }

  runs(): PrismRun[] {
    return this.runsValue.slice()
  }

  /** 智能体给出的目标仓位（按 secid 合并；只保留最近 200 条） */
  targets(): PrismTarget[] { return this.targetsValue.slice() }

  async saveTargets(next: Array<{ secid: string; targetPct: number; kind?: string; reason?: string; name?: string }>): Promise<void> {
    if (next.length === 0) return
    const now = Date.now()
    const map = new Map<string, PrismTarget>(this.targetsValue.map((t) => [t.secid, t]))
    for (const t of next) {
      if (!/^\d{1,3}\.[A-Za-z0-9]+$/.test(t.secid) || !Number.isFinite(t.targetPct) || t.targetPct < 0 || t.targetPct > 100) continue
      const prev = map.get(t.secid)
      map.set(t.secid, {
        secid: t.secid,
        name: t.name ?? prev?.name ?? t.secid,
        kind: t.kind ?? prev?.kind ?? '未分类',
        targetPct: Math.round(t.targetPct * 100) / 100,
        reason: t.reason ?? prev?.reason ?? '',
        updatedAt: now,
        source: 'agent' as const,
      })
    }
    this.targetsValue = [...map.values()].slice(-200)
    await updateJsonLocked(this.pathOf('prism-targets.json'), () => ({ v: 1, targets: this.targetsValue })).catch((error) => {
      this.guard.markUnreadable(this.pathOf('prism-targets.json'), error)
    })
  }

  private async loadTargets(): Promise<void> {
    const disk = await this.loadJson<{ targets?: unknown }>('prism-targets.json')
    if (disk === null || !Array.isArray(disk.targets)) return
    this.targetsValue = disk.targets.filter((x): x is PrismTarget => {
      if (x === null || typeof x !== 'object') return false
      const r = x as Record<string, unknown>
      return typeof r['secid'] === 'string' && typeof r['targetPct'] === 'number' && Number.isFinite(r['targetPct'])
    }).map((x): PrismTarget => ({ ...x, source: x.source === 'user' ? 'user' : 'agent' })).slice(-200)
  }

  private archivePath(): string { return this.pathOf('prism-runs-archive.jsonl') }

  /**
   * 归档索引：文件里出现过的 `startedAt`（坏行忽略，读取侧另行留痕）。
   * 懒加载一次；之后的追加/替换同步维护。用于判断「追加」还是「覆盖」，避免每次
   * 归档都重写整份 JSONL（真实归档按 40KB/轮增长）。
   */
  private async archivedStarts(): Promise<Set<number>> {
    if (this.archivedStartsValue !== null) return this.archivedStartsValue
    if (this.archivedStartsLoading === null) {
      this.archivedStartsLoading = (async () => {
        const starts = new Set<number>()
        let raw = ''
        try {
          raw = await readFile(this.archivePath(), 'utf8')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        for (const line of raw.split('\n')) {
          if (line.trim() === '') continue
          try {
            const parsed = JSON.parse(line) as unknown
            if (isRun(parsed)) starts.add(parsed.startedAt)
          } catch { /* 坏行交给 archivedRuns 留痕；索引只需要能识别的行 */ }
        }
        return starts
      })()
    }
    try {
      const starts = await this.archivedStartsLoading
      this.archivedStartsValue = starts
      return starts
    } finally {
      this.archivedStartsLoading = null
    }
  }

  /** 追加若干 run（调用方须已确认这些 `startedAt` 不在归档索引里） */
  private async appendArchive(runs: PrismRun[]): Promise<void> {
    await withFileLock(this.archivePath(), async () => {
      await mkdir(this.dir, { recursive: true }).catch(() => undefined)
      const lines = runs.map((r) => `${JSON.stringify(normalizeRunOf(r))}\n`).join('')
      await appendFile(this.archivePath(), lines, 'utf8')
    })
  }

  /**
   * 用最终版本覆盖归档里同一 `startedAt` 的行（不新增）。
   *
   * 返回值：是否至少命中并替换了一条。没有匹配行 ⇒ 不写盘，由调用方决定是否追加。
   * 坏行原样保留（读取侧跳过并留痕），不因一行坏就整份丢弃；
   * 读-改-写放在文件锁内，避免与另一进程的归档追加互相覆盖。
   */
  private async replaceArchiveLines(runs: PrismRun[]): Promise<boolean> {
    if (runs.length === 0) return false
    const latest = new Map<number, PrismRun>()
    for (const r of runs) latest.set(r.startedAt, normalizeRunOf(r))
    return await withFileLock(this.archivePath(), async () => {
      let raw = ''
      try {
        raw = await readFile(this.archivePath(), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const out: string[] = []
      const seen = new Set<number>()
      let matched = false
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue
        let parsed: unknown = null
        try { parsed = JSON.parse(line) as unknown } catch { /* 坏行原样保留，读取侧跳过并留痕 */ }
        if (parsed !== null && isRun(parsed)) {
          const start = (parsed as PrismRun).startedAt
          const replacement = latest.get(start)
          if (replacement !== undefined) {
            matched = true
            if (!seen.has(start)) {
              out.push(`${JSON.stringify(replacement)}\n`)
              seen.add(start)
            }
            continue
          }
        }
        out.push(`${line}\n`)
      }
      if (!matched) return false
      const next = out.join('')
      if (next !== raw) await writeFileAtomic(this.archivePath(), next)
      const starts = this.archivedStartsValue
      if (starts !== null) for (const run of latest.values()) starts.add(run.startedAt)
      return true
    })
  }

  /** 把被 20 条窗口挤出的完整 run 写入归档（同日 startedAt 已在档 ⇒ 不重复追加） */
  private async archiveRuns(evicted: PrismRun[]): Promise<void> {
    if (evicted.length === 0) return
    try {
      const starts = await this.archivedStarts()
      const fresh = evicted.filter((r) => !starts.has(r.startedAt))
      if (fresh.length === 0) return
      await this.appendArchive(fresh)
      for (const r of fresh) starts.add(r.startedAt)
    } catch (error) {
      console.warn(`[tradewatcher] 棱镜归档写入失败（${String((error as Error)?.message ?? error)}）：${evicted.length} 条 run 未归档`)
    }
  }

  /**
   * 最终版本 upsert：归档没有同 `startedAt` ⇒ 追加；有 ⇒ 覆盖。
   *
   * `prismRoutes` 完成闸门/落单后调用 `replaceRun`，这里保证归档里留下的是带
   * `placement`/`drawdown`/`rejects` 的最终版，而不是 `prismPipeline.saveRun` 时的初始快照。
   * 未入档也立即写最终版 ⇒ 16:00 复盘（`archivedRuns` + 实时窗口合并去重）看到的一定是最终版。
   */
  private async upsertArchivedRun(run: PrismRun): Promise<void> {
    try {
      const starts = await this.archivedStarts()
      if (starts.has(run.startedAt)) {
        const replaced = await this.replaceArchiveLines([run])
        if (replaced) return
      }
      await this.appendArchive([run])
      starts.add(run.startedAt)
    } catch (error) {
      console.warn(`[tradewatcher] 棱镜归档更新失败（startedAt=${run.startedAt}）：${String((error as Error)?.message ?? error)}`)
    }
  }

  /**
   * 盘后回看：完整归档（可按 day >= since 过滤）。
   *
   * - 同一 `startedAt` 只返回一条，以文件中**最后一条**为准（旧格式可能留下「初始行 + 最终行」，最终行后写）；
   * - 坏行/形状不符的行逐行跳过，并 `console.warn` 报出数量与行号 —— 不静默丢光；
   * - 文件读不到（非 ENOENT）也留痕，返回空数组而不是假装「没有历史」。
   */
  async archivedRuns(sinceDay?: string): Promise<PrismRun[]> {
    let raw: string
    try {
      raw = await readFile(this.archivePath(), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn(`[tradewatcher] 棱镜归档读不到（${this.archivePath()}）：${String((error as Error)?.message ?? error)}`)
      }
      return []
    }
    const byStart = new Map<number, PrismRun>()
    const lines = raw.split('\n')
    let bad = 0
    const badAt: number[] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (line.trim() === '') continue
      let parsed: unknown = null
      try { parsed = JSON.parse(line) as unknown } catch { parsed = null }
      if (parsed === null || !isRun(parsed)) {
        bad += 1
        if (badAt.length < 5) badAt.push(i + 1)
        continue
      }
      if (sinceDay !== undefined && String((parsed as { day?: unknown }).day) < sinceDay) continue
      const run = normalizeRunOf(parsed)
      // 去重：后写覆盖前写（同一轮只保留最终版本）
      byStart.delete(run.startedAt)
      byStart.set(run.startedAt, run)
    }
    if (bad > 0) {
      console.warn(`[tradewatcher] 棱镜归档有 ${bad} 行不可用（已跳过；行号 ${badAt.join(',')}${bad > badAt.length ? ' …' : ''}），其余 ${byStart.size} 条可读`)
    }
    return [...byStart.values()]
  }

  /** 同一轮（startedAt 相同）替换：盘后 rejects 等后置信息要能落盘；归档按 startedAt upsert 为最终版 */
  async replaceRun(run: PrismRun): Promise<void> {
    run = normalizeRunOf(run)
    const i = this.runsValue.findIndex((r) => r.startedAt === run.startedAt)
    if (i >= 0) this.runsValue[i] = run
    else {
      const before = this.runsValue
      this.runsValue = [...before, run].slice(-PRISM_RUNS_KEEP)
      await this.archiveRuns(before.slice(0, Math.max(0, before.length + 1 - PRISM_RUNS_KEEP)))
    }
    // 初始快照可能已被挤出窗口并归档：按 startedAt 用最终版本覆盖，保证归档只有带 placement/drawdown/rejects 的那一版
    await this.upsertArchivedRun(run)
    await updateJsonLocked(this.pathOf('prism-runs.json'), () => ({ v: 1, runs: this.runsValue })).catch(() => undefined)
  }

  async saveRun(run: PrismRun): Promise<void> {
    const normalized = normalizeRunOf(run)
    const i = this.runsValue.findIndex((r) => r.startedAt === normalized.startedAt)
    if (i >= 0) {
      this.runsValue[i] = normalized
    } else {
      const before = this.runsValue
      this.runsValue = [...before, normalized].slice(-PRISM_RUNS_KEEP)
      await this.archiveRuns(before.slice(0, Math.max(0, before.length + 1 - PRISM_RUNS_KEEP)))
    }
    await updateJsonLocked(this.pathOf('prism-runs.json'), () => ({ v: 1, runs: this.runsValue })).catch(() => undefined)
  }

  async quarantine(): Promise<void> {
    for (const name of ['prism-settings.json', 'prism-news.json', 'prism-runs.json']) {
      const file = this.pathOf(name)
      try {
        JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        if (error instanceof SyntaxError) await quarantineFile(file)
      }
    }
  }
}

/** run 归一：读盘与写盘共用，保证「重启前后形状一致」（审计：归一化只在启动做） */
export function normalizeRunOf(r: PrismRun): PrismRun {
  return {
    ...r,
    day: typeof r.day === 'string' ? r.day : dayOf(r.startedAt),
    at: typeof r.at === 'string' ? r.at : beijingIsoOf(r.startedAt),
    reports: Array.isArray(r.reports) && r.reports.length > 0
      ? r.reports
      : (r.analyses ?? []).map((a) => ({ role: a.label, text: a.text, error: a.error })),
    decision: r.decision === null || r.decision === undefined
      ? null
      : { ...r.decision, rejects: r.decision.rejects ?? [], parseError: r.decision.parseError ?? null },
  }
}

const isNewsItem = (v: unknown): v is PrismNewsItem => {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  // important 缺省视为 false（旧文件/上游缺字段不该整条丢，审计：news 形状差异）
  return typeof o['id'] === 'string' && typeof o['time'] === 'string' && typeof o['text'] === 'string'
}

const isRun = (v: unknown): v is PrismRun => {
  if (v === null || typeof v !== 'object') return false
  const o = v as Record<string, unknown>
  return typeof o['slot'] === 'string' && typeof o['startedAt'] === 'number' && Array.isArray(o['analyses'])
}
