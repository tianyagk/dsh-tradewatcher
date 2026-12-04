/**
 * 棱镜 · AGENT DESK（三栏骨架 + 人类列）
 * 规格：docs/SPEC-PRISM-REBUILD.md / docs/PRISM-DESIGN-DIFF.md §13。
 * 本批：顶部状态条 + 左栏（资产上限卡 / 持仓明细卡）；中/右栏保持 v0.205.1 现状。
 * 红线：数值全部来自 /tradewatcher/prism（同一回包的 desk.* / state.*）；缺失 ⇒ `—` + title 原因。
 * 约束六格的设计稿默认值只做 placeholder（`title="默认值，未保存"`），**不参与任何计算**。
 */
import * as React from 'react'
import { api } from './api.ts'
import { Field, Modal, Skeleton, useEscapeLayer } from './ui'
import { missText, numText } from './uiText.ts'
import { dirClass } from './format.ts'
import { shClockText } from './marketTime.ts'
import { useNow } from './useNow.ts'
import { usePanelVisible } from './usePageIdle.ts'
import { createPrismRefresher } from './prismRefresh.ts'
import { createStateGate } from './prismStateGate.ts'
import { createRequestGen } from './requestGen.ts'
import { clampBatcher, clampOverflowApply } from './clampBatch.ts'
import { positionErrorOf, secidOfCode } from './prismForm.ts'
import { KlineChart, TrendChart } from './kline.tsx'
import { Sparkline } from './charts.tsx'
import { sessionOf } from './sessionAxis.ts'
import { isUsableBaseline } from './trendView.ts'
import type { KlineData, TrendData } from '../shared/model.ts'
import {
  CAP_MAX, CAP_MIN, CAP_STEP, CAP_TICKS, HELP_LINES, LIMIT_FALLBACK,
  codeOf, constraintPayloadOf, constraintVersionOf, constraintsDirtyOf,
  groupOf, pnlPctOf, pnlSumOf, pnlTextOf, pnlToneOf,
  runsBadgeOf, usageOf, wanOf, weightOf, weightTextOf,
} from './prismDesk.ts'
import {
  FLOW_MISSING, FLOW_TABS, fillMarksOf, chartFillMarkersOf, flowChipsOf, flowCountsOf, flowEntriesOf,
  flowTimeOf, flowTimeTitleOf, flowWindowOf, quoteHeadOf, statCellsOf, thesisViewOf,
  type DeskFlowEntry, type DeskFlowTab, type QuoteFacts,
} from './prismDeskMid.ts'
import {
  accountViewOf, blockedTodayOf, autoTChipsOf, autoTCostTextOf, autoTDirectionLabelOf,
  autoTEffectiveCostTextOf, autoTEmptyTextOf, autoTEntryStatusOf, autoTEntryTitleOf, autoTFlowOf, autoTFocusPlanOf,
  autoTJudgeOf, autoTPerPositionTextOf, autoTPillTextOf, autoTPlanResultOf, autoTPlanSettlementOf,
  autoTSpreadPctOf, autoTStateTextOf, autoTSwitchDraftOf, autoTSwitchPatchOf, autoTOf,
  signedMoneyOf, intervalSecOf, orderProgressOf, pendingOrdersOf, perfCellsOf, sparkOf, statusFactsOf,
  INTERVAL_OPTIONS,
} from './prismDeskSide.ts'
import type { PrismAutoT } from './prismDeskSide.ts'
import { PRISM_DEFAULT_INTERVAL_SEC } from '../shared/prism.ts'
import { dailyReturnCalendarOf } from './prismDaily.ts'
import { reviewDiffOf } from './prismReview.ts'

/** 棱镜页面静默刷新间隔：30s（自动决策最短周期 300s，30s 足够及时且不打扰） */
const PRISM_AUTO_REFRESH_MS = 30_000

interface DeskFlowItem { at?: number; action?: string; reason?: string; targetPrice?: number | null; status?: string; origin?: string }
interface DeskThesis { text?: string | null; at?: number | null; kind?: string | null }
interface DeskHolding { secid: string; prevClose?: number | null; dayPnl?: number | null; thesis?: DeskThesis | null }
interface DeskOverview { totalAssets?: number | null; cash?: number | null; positionPct?: number | null; available?: number | null }
interface DeskPerformance { returnPct?: number | null; excessPct?: number | null; maxDrawdown?: number | null; runsCount?: number | null; hitRate?: number | null; tokenUsage?: number | null; monthPct?: number | null; yearPct?: number | null; excessMonthPct?: number | null; targetMonthPct?: number; targetYearPct?: number; monthTargetMet?: boolean | null; yearTargetMet?: boolean | null }
interface DeskLimits { limit?: number | null; used?: number | null; available?: number | null; limitState?: string }
interface DeskPosRow { secid: string; name: string; qty: number; cost: number; price?: number | null; marketValue?: number | null; pnl?: number | null; weight?: number | null }
interface DeskPositions { rows?: DeskPosRow[]; totalAssets?: number | null }
/** v0.212.0：每个持仓一条 HOLD（观察 / 推理 / 结论由宿主算好；`at` 缺失 ⇒ 时间列 `—`） */
interface DeskHoldingAnalysis {
  secid: string
  name?: string | null
  at?: number | null
  observation?: string | null
  reasoning?: string | null
  conclusion?: string | null
  verdict?: string | null
  marketValue?: number | null
}
interface Desk { decisionFlow?: DeskFlowItem[]; holdings?: DeskHolding[]; holdingAnalyses?: DeskHoldingAnalysis[]; overview?: DeskOverview; performance?: DeskPerformance; limits?: DeskLimits; positions?: DeskPositions }


/** 中栏图表的取数状态：`missing` 时界面只写 `—（图未取到）`，原因进 title */
type ChartState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'trend'; trend: TrendData }
  | { kind: 'kline'; kline: KlineData }
  | { kind: 'missing'; reason: string }


/** 设计稿顺序（键 / 标签 / 单位 / 单位位置）；默认值统一取 LIMIT_FALLBACK（只进 placeholder） */
const LIMITS = [
  ['perStockPct', '单票上限', '%', 'post'],
  ['perOrderYuan', '单笔金额上限', '¥', 'pre'],
  ['maxPosPct', '最大总仓位', '%', 'post'],
  ['stopLossPct', '单票止损线', '%', 'post'],
  ['maxDDPct', '日回撤熔断', '%', 'post'],
  ['minCashPct', '最低现金留存', '%', 'post'],
] as const
// 双引号：`prismShell ㉑` 按 `['key'` 计六格条数，键表不能算进去
const LIMIT_KEYS = ["perStockPct", "stopLossPct", "perOrderYuan", "maxPosPct", "maxDDPct", "minCashPct"] as const

/**
 * 决策流单段文本：视觉层最多 3 行，DOM 里保留完整字符串（title 也是全文）。
 * 展开只切换 `is-clamp`，行高不动；按钮是原生 button，键盘可达。
 */
function FlowTextView(props: { text: string | null; label: string }): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const [overflow, setOverflow] = React.useState(false)
  const ref = React.useRef<HTMLSpanElement | null>(null)
  const openRef = React.useRef(open)
  openRef.current = open
  const text = props.text
  // 只有**真实溢出 3 行**才出「展开」：在 890px 宽能放下的短句不制造无效按钮；
  // 374px 窄栏由共用 ResizeObserver 重新测量，同一段会自动变成可展开。
  //
  // AUDIT-CLIENT-PERF P2-5：测量不再"每块一个观察者 + 同步读高度"，而是登记到
  // `clampBatch` 的单例批处理器 —— 一个 ResizeObserver 观察全部文本块，一批里
  // 先写 class、再统一读、最后还原 ⇒ 180 个文本块只强制布局一次。
  React.useLayoutEffect(() => {
    const el = ref.current
    if (el === null || text === null) return undefined
    // 展开态**完全不参与测量**：批测量会临时给元素加 `is-clamp`（读高度用），而展开块一旦被临时夹回
    // 3 行，高度就变 ⇒ ResizeObserver 再触发 ⇒ 再测 ⇒ 「长短缩放」闪烁，按钮也会来回跳。
    // 收起后重新登记并同步测一次即可。
    if (open) return undefined
    const stop = clampBatcher.watch(el, (measured) => {
      setOverflow((prev) => clampOverflowApply(openRef.current, measured, prev))
    })
    // 首测必须同步在 useLayoutEffect 里做：微任务阶段读高度可能还没排版（隐藏页/刚挂载 ⇒ 0 高
    // ⇒ 误判"不溢出"，「展开」按钮永远不出现）。
    clampBatcher.flush()
    return stop
  }, [text, open])
  if (text === null) {
    return React.createElement('span', { className: 'v', title: `本条未给出「${props.label}」段（宿主报告里没有对应段落）` }, FLOW_MISSING)
  }
  const body = React.createElement('span', { ref, className: `v${!open && overflow ? ' is-clamp' : ''}`, title: text }, text)
  if (!overflow) return body
  return React.createElement('span', { className: 'tw-ad-ev-vw' },
    body,
    React.createElement('button', {
      type: 'button',
      className: 'tw-ad-ev-more',
      'data-role': 'ad-flow-expand',
      'aria-expanded': open,
      title: open ? '收起全文' : '展开全文',
      onClick: () => setOpen((v) => !v),
    }, open ? '收起' : '展开'))
}

/** 一行「标签 + 文本」；ANALYZE 用 观察/推理/结论，其余保持 动作/依据/风控 */
function flowRowNode(key: string, label: string, text: string | null): React.ReactElement {
  return React.createElement('div', { key, className: 'tw-ad-ev-r', 'data-role': 'ad-flow-row', 'data-label': label },
    React.createElement('span', { className: 'k' }, label),
    React.createElement(FlowTextView, { text, label }))
}

/** SCAN 的逐组候选判断：按板块一行一条，不在长段落里堆分号 */
function flowScanNode(e: DeskFlowEntry): React.ReactElement | null {
  const items = e.scanList ?? []
  if (items.length === 0) return null
  return React.createElement('div', { className: 'tw-ad-ev-r tw-ad-ev-scanrow', 'data-role': 'ad-flow-scan' },
    React.createElement('span', { className: 'k' }, '板块'),
    React.createElement('div', { className: 'tw-ad-scan-list' }, ...items.map((x, i) => {
      const cls = /回避|不买/.test(x.action) ? 'is-avoid' : /候选|买入/.test(x.action) ? 'is-buy' : /持仓/.test(x.action) ? 'is-hold' : 'is-watch'
      const meta = [x.reason, x.trigger === undefined || x.trigger === null || x.trigger === '' ? null : `触发 ${x.trigger}`, x.expire === undefined || x.expire === null || x.expire === '' ? null : `到期 ${x.expire}`].filter((v): v is string => typeof v === 'string' && v !== '').join(' · ')
      return React.createElement('div', { key: `${x.group}-${i}`, className: 'tw-ad-scan-item' },
        React.createElement('b', null, x.group),
        React.createElement('span', { className: `tw-ad-scan-act ${cls}` }, x.action),
        meta === '' ? null : React.createElement('span', { className: 'tw-ad-scan-meta', title: meta }, meta))
    })))
}

/** SCAN 的条件计划：单列，不混进依据段落 */
function flowWatchNode(e: DeskFlowEntry): React.ReactElement | null {
  const items = e.watchList ?? []
  if (items.length === 0) return null
  return React.createElement('div', { className: 'tw-ad-ev-r tw-ad-ev-scanrow', 'data-role': 'ad-flow-watch' },
    React.createElement('span', { className: 'k' }, '条件单'),
    React.createElement('div', { className: 'tw-ad-scan-list' }, ...items.map((x, i) => {
      const meta = [`${x.side === 'buy' ? '买' : '卖'} ${x.shares} 股`, `触发 ${x.triggerPrice}`, x.expireAt ? `到期 ${x.expireAt}` : null, x.reason].filter((v): v is string => typeof v === 'string' && v !== '').join(' · ')
      return React.createElement('div', { key: `${x.secid}-${i}`, className: 'tw-ad-scan-item' },
        React.createElement('b', null, x.secid),
        React.createElement('span', { className: 'tw-ad-scan-act is-plan' }, '条件'),
        React.createElement('span', { className: 'tw-ad-scan-meta', title: meta }, meta))
    })))
}

/** 决策流单条（时间轴卡）：徽标 / 标题 / 时间 + 三段落 + chips + 风控结论 */
function flowEntryNode(e: DeskFlowEntry): React.ReactElement {
  const chips = flowChipsOf(e)
  // ANALYZE（报告三要素）与 HOLD（持仓分析三要素）都走「观察 / 推理 / 结论」；其余保持动作/依据/风控
  const rows = e.kind === 'ANALYZE' || e.kind === 'HOLD'
    ? [
        flowRowNode('observation', '观察', e.three?.observation ?? null),
        flowRowNode('reasoning', '推理', e.three?.reasoning ?? null),
        flowRowNode('conclusion', '结论', e.three?.conclusion ?? null),
      ]
    : [
        flowRowNode('action', '动作', e.action),
        flowRowNode('basis', '依据', e.basis),
        flowScanNode(e),
        flowWatchNode(e),
        flowRowNode('risk', '风控', e.risk),
      ].filter((x): x is React.ReactElement => x !== null)
  return React.createElement('article', { key: e.id, className: `tw-ad-ev is-${e.kind.toLowerCase()}`, 'data-role': 'ad-flow-item', 'data-kind': e.kind, 'data-scope': e.scope ?? null },
    React.createElement('div', { className: 'tw-ad-ev-rail' }, React.createElement('i', { className: 'tw-ad-ev-dot' })),
    React.createElement('div', { className: 'tw-ad-ev-body' },
      React.createElement('div', { className: 'tw-ad-ev-top' },
        React.createElement('span', { className: `tw-ad-tag is-${e.kind.toLowerCase()}` }, e.kind),
        e.channel === 'autoT' ? React.createElement('span', { className: 'tw-ad-tag is-t', title: '自动做T 委托' }, 'T') : null,
        React.createElement('span', { className: 'tw-ad-ev-title' }, e.title),
        // 正文 `MM-DD HH:MM`（北京时间，一律带月日）；title 给完整 `YYYY-MM-DD HH:MM:SS`
        React.createElement('span', { className: 'tw-ad-ev-time', title: flowTimeTitleOf(e.at), 'data-role': 'ad-flow-time' }, flowTimeOf(e.at))),
      React.createElement('div', { className: 'tw-ad-ev-rows' }, ...rows),
      React.createElement('div', { className: 'tw-ad-ev-foot' },
        ...chips.map((c) => React.createElement('span', { key: c.kind, className: 'tw-ad-pill' }, c.text)),
        React.createElement('span', { className: `tw-ad-pill ${e.verdict === 'block' ? 'blk' : 'ok'}`, 'data-role': 'ad-flow-verdict' }, e.verdictLabel ?? (e.verdict === 'block' ? '风控拦截' : '风控通过')))))
}

/** 量容器真实像素（挂载即量 + ResizeObserver 跟随）；图表按像素绘制，不靠 CSS 拉伸 */
function useBoxWidth(initial: number, min = 280): [(el: HTMLElement | null) => void, number] {
  const [width, setWidth] = React.useState(initial)
  const ro = React.useRef<ResizeObserver | null>(null)
  const ref = React.useCallback((el: HTMLElement | null): void => {
    ro.current?.disconnect()
    ro.current = null
    if (el === null) return
    const update = (): void => setWidth(Math.max(min, Math.floor(el.clientWidth - 2)))
    update()
    if (typeof ResizeObserver === 'undefined') return
    const obs = new ResizeObserver(update)
    obs.observe(el)
    ro.current = obs
  }, [min])
  return [ref, width]
}

const LOGO_PROPS: React.SVGProps<SVGSVGElement> = {
  viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2,
  strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}

/**
 * 顶部状态条的时钟**叶子**（AUDIT-CLIENT-PERF P1-3）。
 *
 * 之前 `useNow(1000)` 挂在 `PrismPage` 根节点上：秒针每跳一次就 `setState`，整个三栏
 * （顶栏/上限卡/持仓/详情/总览/右栏/绩效/状态条，约 300 个元素）跟着重渲染 —— 而全页只有这 8 个字符的
 * 时钟需要 1s 精度。现在 1s 的 state 只活在这个子树里，根组件一整天都不会因为秒针重渲。
 */
export function AgentClock(): React.ReactElement {
  const now = useNow(1000)
  return React.createElement('div', { className: 'tw-ad-clock', 'data-role': 'ad-clock', title: '北京时间' }, shClockText(now))
}


/** 自动做T 弹窗：只读统计 + 逐只开关（唯一人工操作） */
interface AutoTRow { secid: string; name: string; qty: number; available: number | null; cost: number | null }

const AutoTModal = React.memo(function AutoTModal(props: {
  autoT: PrismAutoT | null
  rows: AutoTRow[]
  draft: Record<string, boolean>
  saved: Record<string, boolean>
  saving: boolean
  error: string | null
  redUp: boolean
  onToggle: (secid: string, enabled: boolean) => void
  onMinimize: () => void
  onClose: () => void
}): React.ReactElement {
  useEscapeLayer(() => { if (!props.saving) props.onClose() })
  const dialogRef = React.useRef<HTMLElement | null>(null)
  React.useEffect(() => { dialogRef.current?.querySelector<HTMLElement>('button:not([disabled])')?.focus() }, [])
  // 焦点陷阱 + 关闭后归还焦点（a11y）
  React.useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent): void => {
      const el = dialogRef.current
      if (e.key !== 'Tab' || el === null) return
      const list = [...el.querySelectorAll<HTMLElement>('button:not([disabled]),[href],input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null)
      if (list.length === 0) return
      const first = list[0]
      const last = list[list.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); prev?.focus?.() }
  }, [])
  const a = props.autoT
  const chips = autoTChipsOf(a)
  const focusPlan = autoTFocusPlanOf(a)
  const flow = autoTFlowOf(a)
  const none = a === null
  const stateClass = none || !a.enabled ? 'is-off' : a.state === 'paused' ? 'is-paused' : 'is-running'
  const spread = autoTSpreadPctOf(focusPlan)
  const tri: Array<[string, string | null]> = focusPlan === null
    ? []
    : [['观察', focusPlan.observe], ['推理', focusPlan.reasoning], ['结论', focusPlan.conclusion]]
  const metaOf = (label: string, value: string, title: string | null): React.ReactElement =>
    React.createElement('div', { key: label, title: title ?? undefined },
      React.createElement('span', { className: 'k' }, label),
      React.createElement('span', { className: 'v' }, value))
  return React.createElement('div', {
    className: 'tw-ad-autot-mask',
    onMouseDown: (e: React.MouseEvent) => { if (e.target === e.currentTarget && !props.saving) props.onClose() },
  },
  React.createElement('section', {
    ref: dialogRef, className: 'tw-ad-autot', role: 'dialog', 'aria-modal': 'true', 'aria-label': '自动做T',
    'data-role': 'ad-autot-modal',
  },
  React.createElement('header', { className: 'tw-ad-autot-head' },
    React.createElement('div', null, React.createElement('h2', null, '自动做T')),
    React.createElement('div', { className: 'right' },
      React.createElement('span', { className: `tw-ad-autot-state ${stateClass}`, 'data-role': 'ad-autot-state' }, autoTStateTextOf(a)),
      props.saving ? React.createElement('span', { className: 'tw-ad-autot-saving' }, '保存中…') : null,
      React.createElement('button', {
        type: 'button', className: 'tw-ad-autot-icon', title: '最小化', 'aria-label': '最小化自动做T',
        disabled: props.saving, onClick: props.onMinimize,
      }, '—'),
      React.createElement('button', {
        type: 'button', className: 'tw-ad-autot-icon', title: '关闭', 'aria-label': '关闭自动做T',
        disabled: props.saving, onClick: props.onClose,
      }, '×'))),
  React.createElement('div', { className: 'tw-ad-autot-body' },
    none ? React.createElement('div', { className: 'tw-ad-autot-empty', 'data-role': 'ad-autot-empty' },
      React.createElement('b', null, '自动做T 未启用'),
      React.createElement('span', null, '宿主回包没有 autoT 字段；逐只开关暂不开放')) : null,
    React.createElement('div', { className: 'tw-ad-autot-chips', 'data-role': 'ad-autot-chips' },
      ...chips.map((c) => React.createElement('div', { key: c.key, className: 'tw-ad-autot-chip', title: c.title, 'data-chip': c.key },
        React.createElement('div', { className: 'k' }, c.label),
        React.createElement('div', { className: `v ${dirClass(c.tone === 'up' ? 1 : c.tone === 'down' ? -1 : 0, props.redUp)}` }, c.value)))),
    React.createElement('div', { className: 'tw-ad-autot-tablewrap' },
      React.createElement('table', { className: 'tw-ad-autot-table' },
        React.createElement('thead', null,
          React.createElement('tr', null,
            React.createElement('th', null, '标的'),
            React.createElement('th', { className: 'tw-ad-autot-col-qty' }, '底仓 / 可卖'),
            React.createElement('th', { className: 'tw-ad-autot-col-cost' }, '账面成本'),
            React.createElement('th', null, '有效成本'),
            React.createElement('th', { className: 'tw-ad-autot-judge-col' }, '今日计划 / 门槛'),
            React.createElement('th', { className: 'tw-ad-autot-col-result' }, '结果'),
            React.createElement('th', { className: 'tw-ad-autot-switch-col' }, '做T'))),
        React.createElement('tbody', null,
          props.rows.length === 0
            ? React.createElement('tr', null, React.createElement('td', { colSpan: 7, className: 'tw-ad-autot-cell-empty' }, '当前无持仓，无法开启做T'))
            : props.rows.map((row) => {
                const enabled = a !== null && props.draft[row.secid] === true
                const flag = a?.positions[row.secid]
                const judge = autoTJudgeOf(a, row.secid)
                const plan = judge.plan
                const result = autoTPlanResultOf(plan)
                const settle = plan === null ? null : autoTPlanSettlementOf(a, plan)
                const resultText = settle === null ? result.label : `${result.label} ${signedMoneyOf(settle)}`
                const resultTitle = settle === null ? (plan?.status === 'done' ? '今日多计划，宿主未提供单轮净额（不拿成交腿价差冒充）' : result.title) : '今日做T结算（宿主值）'
                const off = flag !== undefined && !flag.hold
                return React.createElement('tr', { key: row.secid, className: off ? 'is-off' : undefined, 'data-secid': row.secid },
                  React.createElement('td', { className: 'tw-ad-autot-name-cell' },
                    React.createElement('b', { title: row.name }, row.name),
                    React.createElement('span', { className: 'tw-ad-autot-code' }, codeOf(row.secid)),
                    React.createElement('span', { className: 'tw-ad-autot-qty-mobile' },
                      `底仓 ${groupOf(row.qty)} · 可卖 ${row.available === null ? '—' : groupOf(row.available)}`),
                    React.createElement('span', { className: 'tw-ad-autot-result-mobile', title: resultTitle }, '结果 ', resultText),
                    enabled
                      ? React.createElement('span', {
                          className: 'tw-ad-autot-sub', 'data-role': 'ad-autot-pos-stat',
                          title: a?.perPosition[row.secid] === undefined ? '宿主未给出该标的累计做T统计' : null,
                        }, autoTPerPositionTextOf(a?.perPosition[row.secid] ?? null))
                      : null),
                  React.createElement('td', { className: 'tw-ad-autot-col-qty', title: row.available === null ? '账户未给出该标的可卖数量' : '底仓 / T+1 可卖' },
                    `${groupOf(row.qty)} / ${row.available === null ? '—' : groupOf(row.available)}`),
                  React.createElement('td', { className: 'tw-ad-autot-col-cost' }, autoTCostTextOf(row.cost)),
                  React.createElement('td', { title: a === null ? '自动做T 未启用，无有效成本' : (a.effectiveCost[row.secid] === undefined || a.effectiveCost[row.secid] === null ? '宿主未给出该标的有效成本' : '有效成本由宿主按做T收益池折算') },
                    autoTEffectiveCostTextOf(a, row.secid)),
                  React.createElement('td', { className: 'tw-ad-autot-judge', title: judge.title },
                    judge.direction === null
                      ? React.createElement('span', { className: judge.muted ? 'muted' : undefined }, judge.text)
                      : [React.createElement('span', { key: 'dir', className: `tw-ad-autot-badge is-plan${judge.direction === '反T' ? ' is-sell' : ' is-buy'}` }, judge.direction),
                          React.createElement('span', { key: 'txt' }, ` ${judge.text}`)]),
                  React.createElement('td', { className: 'tw-ad-autot-col-result' },
                    plan === null
                      ? React.createElement('span', { className: 'muted', title: '今日无做T计划' }, '—')
                      : React.createElement('span', { className: `tw-ad-autot-badge is-${result.tone}`, title: resultTitle }, resultText)),
                  React.createElement('td', { className: 'tw-ad-autot-switch-col' },
                    React.createElement('button', {
                      type: 'button', role: 'switch', 'data-role': 'ad-autot-switch', 'data-secid': row.secid,
                      'aria-label': `自动做T开关 ${row.name}`,
                      'aria-checked': enabled, 'aria-disabled': none || props.saving ? 'true' : 'false',
                      disabled: none || props.saving,
                      className: `tw-ad-autot-switch${enabled ? ' on' : ''}`,
                      title: none ? '自动做T 未启用，开关已禁用' : (enabled ? '关闭该标的自动做T' : '开启该标的自动做T'),
                      onClick: () => props.onToggle(row.secid, !enabled),
                    }, React.createElement('i', { 'aria-hidden': true }))))
              }))))),
    React.createElement('div', { className: 'tw-ad-autot-grid' },
      React.createElement('div', { className: 'tw-ad-autot-panel' },
        React.createElement('h3', null, focusPlan === null ? 'Agent 判断（今日）' : `Agent 判断 · ${focusPlan.name}（今日）`),
        focusPlan === null
          ? React.createElement('div', { className: 'tw-ad-autot-panel-empty' }, autoTEmptyTextOf(a))
          : React.createElement('div', { className: 'tw-ad-autot-tri' },
              ...tri.map(([label, text]) => React.createElement('div', { key: label, className: 'row' },
                React.createElement('span', { className: 'lab' }, label),
                React.createElement('span', { className: 'txt', title: text === null ? `宿主未给出「${label}」段` : text }, text ?? '—')))),
        React.createElement('div', { className: 'tw-ad-autot-meta' },
          metaOf('方向 / 股数', focusPlan === null ? '—' : `${autoTDirectionLabelOf(focusPlan)} · ${focusPlan.shares === null ? '—' : `${groupOf(focusPlan.shares)} 股`}`, focusPlan === null ? '今日无做T计划' : null),
          metaOf('买卖价', focusPlan === null ? '—' : `${focusPlan.buyPrice === null ? '—' : focusPlan.buyPrice.toFixed(2)} / ${focusPlan.sellPrice === null ? '—' : focusPlan.sellPrice.toFixed(2)}`, focusPlan === null ? '今日无做T计划' : null),
          metaOf('价差 / 扣费后净额', `${spread === null ? '—' : `${spread > 0 ? '+' : ''}${spread.toFixed(2)}%`} / ${focusPlan?.netYuan === null || focusPlan?.netYuan === undefined ? '—' : signedMoneyOf(focusPlan.netYuan)}`, '按计划价与双边费用估算，未成交；旧计划可能无净额'))),
      React.createElement('div', { className: 'tw-ad-autot-panel' },
        React.createElement('h3', null, '今日流水'),
        flow.length === 0
          ? React.createElement('div', { className: 'tw-ad-autot-panel-empty' }, a === null ? '—（自动做T 未启用）' : '—（今日无做T流水）')
          : React.createElement('ul', { className: 'tw-ad-autot-tl', 'data-role': 'ad-autot-flow' },
              ...flow.map((e) => React.createElement('li', { key: e.id, 'data-kind': e.kind },
                React.createElement('span', { className: 't', title: e.timeTitle }, e.timeText),
                React.createElement('i', { className: `d is-${e.kind}`, 'aria-hidden': true }),
                React.createElement('span', { className: 'what' },
                  React.createElement('span', { className: `tw-ad-autot-badge is-${e.kind === 'settle' ? 'ok' : e.kind === 'fail' ? 'off' : 'blue'}` }, e.label),
                  ` ${e.text}`),
                React.createElement('span', { className: `a ${dirClass(e.tone === 'up' ? 1 : e.tone === 'down' ? -1 : 0, props.redUp)}`, title: e.kind === 'settle' ? '今日做T结算（宿主值）' : null }, e.amountText))))),
    props.error === null ? null : React.createElement('div', { className: 'tw-ad-autot-err', role: 'alert' }, props.error))))
})

const FACTOR_COLS: Array<{ key: string; label: string; def: boolean; signed?: boolean }> = [
  { key: 'lastClose', label: '收盘', def: true },
  { key: 'atrPct', label: 'ATR%', def: true },
  { key: 'atrRank120', label: 'ATR分位', def: true },
  { key: 'adx14', label: 'ADX14', def: true },
  { key: 'bbw20', label: 'BBW20', def: true },
  { key: 'mfi14', label: 'MFI14', def: true },
  { key: 'obvSlope20', label: 'OBV20', def: false, signed: true },
  { key: 'rvolDaily', label: 'RVOL日', def: false },
  { key: 'amp20Pct', label: '日均振幅', def: true },
  { key: 'distMa20Pct', label: 'MA20偏离', def: true, signed: true },
  { key: 'distMa60Pct', label: 'MA60偏离', def: false, signed: true },
  { key: 'rsi14', label: 'RSI14', def: true },
  { key: 'pos20', label: '20日位置', def: true },
  { key: 'ret', label: '5/20/60日', def: true, signed: true },
  { key: 'eff20', label: '趋势效率', def: false },
  { key: 'vwapDevPct', label: 'VWAP偏离', def: false },
  { key: 'posDay', label: '当日位置', def: false },
  { key: 'rvol', label: '量能节奏', def: false },
  { key: 'onshare20', label: '隔夜贡献', def: false },
  { key: 'adv20', label: 'ADV20(亿)', def: false },
  { key: 'fillMinutes', label: '预计成交(分)', def: false },
  { key: 'distLimitUpPct', label: '距涨停', def: false },
]

function FactorDrawer(props: {
  open: boolean
  rows: Array<Record<string, unknown>>
  error: string | null
  loading: boolean
  cols: Set<string>
  onToggle: (key: string) => void
  onClose: () => void
}): React.ReactElement | null {
  const [filter, setFilter] = React.useState<'all' | 'held' | 'watch'>('all')
  const [q, setQ] = React.useState('')
  const [sel, setSel] = React.useState<string | null>(null)
  if (!props.open) return null
  const num = (v: unknown, d = 2): string => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—')
  const cell = (r: Record<string, unknown>, key: string): string => {
    if (key === 'ret') return `${num(r['ret5'])} / ${num(r['ret20'])} / ${num(r['ret60'])}%`
    if (key === 'pos20' || key === 'rsi14' || key === 'atrRank120' || key === 'eff20') return num(r[key], 0)
    if (key === 'adx14' || key === 'mfi14') return num(r[key], 0)
    if (key === 'rvolDaily') return num(r[key], 2)
    if (key === 'lastClose') return num(r[key], 2)
    if (key === 'adv20') return typeof r[key] === 'number' ? (r[key] as number / 1e8).toFixed(2) : '—'
    if (key === 'fillMinutes') return num(r[key], 1)
    if (key === 'vwapDevPct' || key === 'onshare20' || key === 'distLimitUpPct' || key === 'bbw20' || key === 'obvSlope20') return `${num(r[key])}%`
    return `${num(r[key])}%`
  }
  const byFilter = props.rows.filter((r) => filter === 'all' || (filter === 'held' ? r['held'] === true : r['held'] !== true))
  const rows = byFilter.filter((r) => q.trim() === '' || `${String(r['name'] ?? '')}${String(r['secid'] ?? '')}`.includes(q.trim()))
  const selected = rows.find((r) => r['secid'] === sel) ?? rows[0] ?? null
  const heldCount = props.rows.filter((r) => r['held'] === true).length
  const toneOf = (v: unknown): string => (typeof v === 'number' && Number.isFinite(v) && v !== 0 ? dirClass(v, true) : '')
  const cellTone = (r: Record<string, unknown>, c: { key: string; signed?: boolean }): string => (c.signed === true ? toneOf(c.key === 'ret' ? r['ret5'] : r[c.key]) : '')
  const cellClass = (r: Record<string, unknown>, c: { key: string; signed?: boolean }): string => { const tone = cellTone(r, c); return `c-${c.key}${tone === '' ? '' : ` ${tone}`}` }
  const detail = (k: string, v: string, tone = ''): React.ReactElement => React.createElement('div', { key: k }, React.createElement('span', { className: 'k' }, k), ' ', React.createElement('span', { className: `v${tone === '' ? '' : ` ${tone}`}` }, v))
  return React.createElement('div', { className: 'tw-ad-factor-mask', onMouseDown: (e: React.MouseEvent) => { if (e.target === e.currentTarget) props.onClose() } },
    React.createElement('section', { className: 'tw-ad-factor', role: 'dialog', 'aria-modal': 'true', 'aria-label': '因子库' },
      React.createElement('header', { className: 'tw-ad-factor-head' },
        React.createElement('div', null,
          React.createElement('h2', null, '因子库'),
          React.createElement('p', null, '只提供因子事实，默认进入决策流')),
        React.createElement('div', { className: 'right' },
          React.createElement('span', { className: 'tw-ad-tag is-blue' }, 'factor-v2'),
          React.createElement('button', { type: 'button', className: 'tw-ad-autot-icon', title: '关闭', onClick: props.onClose }, '×'))),
      React.createElement('div', { className: 'tw-ad-factor-chips' },
        React.createElement('div', { className: 'chip' }, React.createElement('span', { className: 'k' }, '覆盖标的'), React.createElement('b', null, String(props.rows.length)), React.createElement('span', { className: 's' }, `持仓 ${heldCount} · 自选 ${props.rows.length - heldCount}`)),
        React.createElement('div', { className: 'chip' }, React.createElement('span', { className: 'k' }, '日线截止'), React.createElement('b', null, String(props.rows[0]?.['asOf'] ?? '—')), React.createElement('span', { className: 's' }, '只用已完成 bar · 前复权')),
        React.createElement('div', { className: 'chip' }, React.createElement('span', { className: 'k' }, '因子版本'), React.createElement('b', null, 'factor-v2'), React.createElement('span', { className: 's' }, '缓存 5 分钟')),
        React.createElement('div', { className: 'chip' }, React.createElement('span', { className: 'k' }, '因子缺失'), React.createElement('b', null, String(props.rows.filter((r) => r['missing'] != null).length)), React.createElement('span', { className: 's' }, '日K 不足 · 已写原因'))),
      React.createElement('div', { className: 'tw-ad-factor-bar' },
        ...(['all', 'held', 'watch'] as const).map((k) => React.createElement('button', {
          key: k, type: 'button', className: `tw-ad-factor-tab${filter === k ? ' on' : ''}`,
          onClick: () => setFilter(k),
        }, k === 'all' ? `全部 ${props.rows.length}` : k === 'held' ? `持仓 ${heldCount}` : `自选 ${props.rows.length - heldCount}`)),
        React.createElement('details', { className: 'tw-ad-factor-picker' },
          React.createElement('summary', null, `显示因子 ${props.cols.size} / ${FACTOR_COLS.length} ▾`),
          React.createElement('div', { className: 'menu' }, ...FACTOR_COLS.map((c) => React.createElement('label', { key: c.key },
            React.createElement('input', { type: 'checkbox', checked: props.cols.has(c.key), onChange: () => props.onToggle(c.key) }), c.label)))),
        React.createElement('input', { className: 'tw-ad-factor-search', placeholder: '搜索名称 / 代码', value: q, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setQ(e.target.value) })),
      props.error !== null
        ? React.createElement('div', { className: 'tw-ad-empty' }, props.error)
        : React.createElement('div', { className: 'tw-ad-factor-table' },
            React.createElement('table', null,
              React.createElement('thead', null, React.createElement('tr', null,
                React.createElement('th', null, '标的'),
                ...FACTOR_COLS.filter((c) => props.cols.has(c.key)).map((c) => React.createElement('th', { key: c.key, className: `c-${c.key}` }, c.label)))),
              React.createElement('tbody', null, ...rows.map((r) => React.createElement('tr', {
                key: String(r['secid']), className: selected?.['secid'] === r['secid'] ? 'is-on' : undefined,
                onClick: () => setSel(String(r['secid'])),
              },
                React.createElement('td', { className: 'name' },
                  React.createElement('b', null, String(r['name'] ?? r['secid'])),
                  React.createElement('span', { className: 'code' }, String(r['secid'])),
                  React.createElement('span', { className: 'sub2' }, r['held'] === true ? `持仓 ${groupOf(Number(r['qty'] ?? 0))} · 可卖 ${r['available'] === null || r['available'] === undefined ? '—' : groupOf(Number(r['available']))}` : '自选 · 未持仓')),
                ...FACTOR_COLS.filter((c) => props.cols.has(c.key)).map((c) => React.createElement('td', { key: c.key, className: cellClass(r, c), title: r['missing'] != null ? String(r['missing']) : undefined }, r['missing'] != null ? '—' : cell(r, c.key)))))))),
      selected === null
        ? null
        : React.createElement('div', { className: 'tw-ad-factor-detail' },
            React.createElement('div', null,
              React.createElement('h3', null, `${String(selected['name'])} · 因子明细`),
              React.createElement('div', { className: 'kv' },
                detail('ATR14', `${num(selected['atrPct'])}%`), detail('ATR分位120', num(selected['atrRank120'], 0)),
                detail('日均振幅20', `${num(selected['amp20Pct'])}%`), detail('一跳占比', `${num(selected['tickPct'], 3)}%`),
                detail('ADX14', num(selected['adx14'], 0)), detail('DI方向', selected['diDirection'] === null || selected['diDirection'] === undefined ? '—' : String(selected['diDirection'])),
                detail('BBW20', `${num(selected['bbw20'])}%`), detail('MFI14', num(selected['mfi14'], 0)),
                detail('OBV20斜率', `${num(selected['obvSlope20'])}%`, toneOf(selected['obvSlope20'])), detail('RVOL日', num(selected['rvolDaily'])),
                detail('MA20偏离', `${num(selected['distMa20Pct'])}%`, toneOf(selected['distMa20Pct'])), detail('RSI14', num(selected['rsi14'], 0)),
                detail('20日位置', num(selected['pos20'], 0)), detail('趋势效率20', num(selected['eff20'], 0)),
                detail('5日收益', `${num(selected['ret5'])}%`, toneOf(selected['ret5'])), detail('20日收益', `${num(selected['ret20'])}%`, toneOf(selected['ret20'])),
                detail('60日收益', `${num(selected['ret60'])}%`, toneOf(selected['ret60'])), detail('数据截止', String(selected['asOf'] ?? '—')))),
            React.createElement('div', { className: 'use' },
              React.createElement('h3', null, '口径与来源'),
              React.createElement('div', null, '日线：前复权，只用已完成 bar。'),
              React.createElement('div', null, '计算：宿主引擎计算并缓存 5 分钟；前端不重算。'),
              React.createElement('div', null, '暴露：因子表默认进入决策流；做T 由主决策管控。'))),
      React.createElement('div', { className: 'tw-ad-factor-foot' }, '前复权 · 已完成 bar · 缺数 —+原因')))
}

export function PrismPage(props: { active?: boolean; redUp?: boolean } = {}): React.ReactElement {
  const redUp = props.redUp !== false
  const [state, setState] = React.useState<Awaited<ReturnType<typeof api.prismState>> | null>(null)
  const [err, setErr] = React.useState<string | null>(null)
  const [self, setSelf] = React.useState<{ ok: boolean; ms: number } | null>(null)
  const [adding, setAdding] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [saveErr, setSaveErr] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState({ code: '510300', shares: '100', cost: '' })
  const [confirmDel, setConfirmDel] = React.useState<string | null>(null)
  const [editSecid, setEditSecid] = React.useState<string | null>(null)
  const [editDraft, setEditDraft] = React.useState({ shares: '', cost: '' })
  const [rowErr, setRowErr] = React.useState<string | null>(null)
  const [fieldErr, setFieldErr] = React.useState<Record<string, string>>({})
  const [cons, setCons] = React.useState({ perStockPct: '', stopLossPct: '', perOrderYuan: '', maxPosPct: '', maxDDPct: '', minCashPct: '' })
  const [capText, setCapText] = React.useState<string | null>(null)
  const [menuFor, setMenuFor] = React.useState<string | null>(null)
  const [helpOpen, setHelpOpen] = React.useState(false)
  /** 自动做T 弹窗：draft 只存逐只开关（关闭时脏值直接提交） */
  const [autoTOpen, setAutoTOpen] = React.useState(false)
  const [factorOpen, setFactorOpen] = React.useState(false)
  const [factorRows, setFactorRows] = React.useState<Array<Record<string, unknown>>>([])
  const [factorErr, setFactorErr] = React.useState<string | null>(null)
  const [factorCols, setFactorCols] = React.useState<Set<string>>(() => new Set(FACTOR_COLS.filter((c) => c.def).map((c) => c.key)))
  const [autoTMin, setAutoTMin] = React.useState(false)
  const [autoTDraft, setAutoTDraft] = React.useState<Record<string, boolean> | null>(null)
  const [autoTSaving, setAutoTSaving] = React.useState(false)
  const [autoTErr, setAutoTErr] = React.useState<string | null>(null)
  const [chartTab, setChartTab] = React.useState<'trend' | 'kline'>('trend')
  const [chart, setChart] = React.useState<ChartState>({ kind: 'idle' })
  const [flowTab, setFlowTab] = React.useState<'all' | DeskFlowTab | 'review'>('all')
  const [panelTab, setPanelTab] = React.useState<'pos' | 'ord'>('pos')
  const [boxRef, boxW] = useBoxWidth(760)
  const capBusy = React.useRef(false)
  /** 页面容器（下面根节点上的 `ref`）：父级不传 `active` 时用它判"在不在视口内" */
  const pageRef = React.useRef<HTMLDivElement | null>(null)
  const containerVisible = usePanelVisible(pageRef)
  /**
   * 本页是否"当前页"（AUDIT-CLIENT-PERF P1-1）——两个信号**同时**成立才算激活：
   *   · 父级 `active`（`index.tsx` 传 `active: page === 'prism'`；`false` 一律不刷）；
   *   · 页面容器与视口相交（`IntersectionObserver` 对 `display:none` 报 `isIntersecting:false`）：
   *     父级不传 `active` 时它就是唯一判据；传了 `true` 时再叠一层，防"面板整体被藏起来"，
   *     以及观察器不可用（`null`）时的失败放行口径与 `idle.ts` 保持一致。
   */
  const isActive = props.active === false ? false : containerVisible

  /**
   * 回包内容指纹闸（AUDIT-CLIENT-PERF P2-4）：宿主每 30s 都给一个**新对象**，
   * 内容没变时也 setState ⇒ 决策流 300+ runs 全量展开 + 60 张卡片重算（约 600–1000 节点）。
   * 这里落地前比一次整包指纹（`prismStateGate.ts`），相同就整条刷新路径都不进渲染。
   */
  type PrismPayload = Awaited<ReturnType<typeof api.prismState>>
  const reqGenRef = React.useRef(createRequestGen())
  const stateGateRef = React.useRef<{ push: (r: PrismPayload) => boolean } | null>(null)
  if (stateGateRef.current === null) stateGateRef.current = createStateGate<PrismPayload>((r) => setState(r))

  /** 只拉行情状态：写操作后刷新用这个（自检是真实 LLM 调用，不能每次保存都跑） */
  const load = React.useCallback((): void => {
    setErr(null)
    const gen = reqGenRef.current.next()
    api.prismState()
      .then((r) => { if (!reqGenRef.current.stale(gen)) stateGateRef.current?.push(r) })
      .catch((e: Error) => { if (!reqGenRef.current.stale(gen)) setErr(e.message) })
  }, [])
  /** 「重放今日」：用当前行情手动重跑一轮（宿主 action:'run'，不占用自动节奏） */
  const [replaying, setReplaying] = React.useState(false)
  const replayToday = React.useCallback((): void => {
    setReplaying(true)
    setErr(null)
    const slot = shClockText(Date.now()).slice(0, 5)
    api.prismRun(slot)
      .then(() => { load() })
      .catch((e: Error) => setErr(`重放失败：${e.message}`))
      .finally(() => { setReplaying(false) })
  }, [load])

  /** 自检：只在挂载时跑一次；宿主侧会真发 llm.stream（最长 20s），不得挂在保存路径上 */
  const loadSelf = React.useCallback((): void => {
    api.prismSelftest().then((r) => setSelf({ ok: r.ok, ms: r.elapsedMs })).catch(() => setSelf(null))
  }, [])
  React.useEffect(() => { load(); loadSelf() }, [load, loadSelf])

  /**
   * 静默刷新：只重拉 `/tradewatcher/prism`，不跑 selftest、不清错、不闪骨架。
   * 自动决策由宿主在交易时段按周期写入，页面必须能自己看到新记录，否则要手动刷新。
   */
  const refresh = React.useCallback((): void => {
    // 请求代号（P1-2）：旧回包晚到不得覆盖新状态（写操作后 30s 窗口内会回退）
    const gen = reqGenRef.current.next()
    api.prismState()
      .then((r) => { if (!reqGenRef.current.stale(gen)) stateGateRef.current?.push(r) })
      .catch((e: Error) => {
        // 账本不可读/degraded 不能被静默吞掉：否则页面永远停在旧数据（审计 UI P1-3）
        if (!reqGenRef.current.stale(gen) && /账本|degraded|unreadable|ledger/i.test(e.message)) setErr(`刷新失败：${e.message}`)
      })
  }, [])
  /**
   * 30s 静默刷新（AUDIT-CLIENT-PERF P1-1）：**只有"本页是当前页"时才建定时器**。
   *
   * 旧实现的守卫只判 `document.visibilityState === 'hidden'`，而宿主切页签用的是 `display:none`
   * （文档一直 visible）⇒ 切到自选/持仓后棱镜仍在 2 次/分请求 `/prism`，整棵隐藏树跟着重渲染。
   * 现在：`isActive !== true` ⇒ effect 直接 return（连 interval 都不建，切走必然停止轮询）；
   * 切回（`isActive` 由 false→true，effect 重跑）⇒ 立即补刷一次；文档由隐藏转可见也补刷一次。
   */
  const loadAlreadyRan = React.useRef<boolean>(isActive)
  React.useEffect(() => {
    if (!isActive) return undefined
    const gate = createPrismRefresher({
      read: () => ({
        active: isActive,
        documentHidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      }),
      refresh,
    })
    const id = setInterval(() => { gate.tick() }, PRISM_AUTO_REFRESH_MS)
    const onVisible = (): void => { gate.activate() }
    document.addEventListener('visibilitychange', onVisible)
    // 切回本页 ⇒ 立即刷一次；"首次挂载就是当前页"时 load() 刚拉过，不重复打同一条路由
    if (!loadAlreadyRan.current) gate.activate()
    loadAlreadyRan.current = false
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible) }
  }, [isActive, refresh])

  // desk 在回包顶层（与 state 同级），不在 state 内——之前读 state.state.desk 恒 undefined，导致四区块全部『未取到』
  const desk = (state as unknown as { desk?: Desk } | null | undefined)?.desk
  const [picked, setPicked] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<{ price: number | null; pct: number | null; prev: number | null; open: number | null; high: number | null; low: number | null; amount: number | null; turnover: number | null; volumeRatio: number | null; name: string | null } | null>(null)
  React.useEffect(() => {
    if (picked === null) { setDetail(null); return }
    let alive = true
    api.detail(picked).then((r) => {
      if (!alive) return
      const q = r.detail as unknown as { price?: number; pct?: number; prev?: number; open?: number; high?: number; low?: number; amount?: number; turnover?: number; volumeRatio?: number; name?: string } | null
      setDetail(q === null ? null : {
        price: q.price ?? null, pct: q.pct ?? null, prev: q.prev ?? null, open: q.open ?? null,
        high: q.high ?? null, low: q.low ?? null, amount: q.amount ?? null, turnover: q.turnover ?? null,
        volumeRatio: q.volumeRatio ?? null, name: q.name ?? null,
      })
    }).catch(() => { if (alive) setDetail(null) })
    return () => { alive = false }
  }, [picked])

  // 分时 / 日K：复用既有 `/tradewatcher/trend` `/tradewatcher/kline`（只读、无新路由）
  React.useEffect(() => {
    if (picked === null) { setChart({ kind: 'idle' }); return }
    let alive = true
    setChart({ kind: 'loading' })
    const reasonOf = (missing: ReadonlyArray<{ note: string }> | undefined, fallback: string): string =>
      (missing !== undefined && missing.length > 0 ? missing[0].note : fallback)
    const job = chartTab === 'trend'
      ? api.trend(picked, 1).then((r): ChartState => (r.trend === null ? { kind: 'missing', reason: reasonOf(r.missing, '分时序列未取到') } : { kind: 'trend', trend: r.trend }))
      : api.kline(picked, 101, 120, 1).then((r): ChartState => (r.kline === null ? { kind: 'missing', reason: reasonOf(r.missing, '日K序列未取到') } : { kind: 'kline', kline: r.kline }))
    job.then((v) => { if (alive) setChart(v) }).catch((e: Error) => { if (alive) setChart({ kind: 'missing', reason: e.message }) })
    return () => { alive = false }
  }, [picked, chartTab])

  const acct = state?.state.account ?? null
  const acctPositions = acct?.positions ?? []
  const repairedNames = React.useRef(false)
  // 手工加的持仓历史上写入 name=secid；用行情名补全一次（旧数据也修）
  React.useEffect(() => {
    if (repairedNames.current) return
    if (!acctPositions.some((p) => p.name === p.secid)) return
    repairedNames.current = true
    api.prismRepairNames().then(() => refresh()).catch(() => undefined)
  }, [acctPositions, refresh])
  /** 自动做T：回包可选字段；缺失 ⇒ null（入口仍显示，弹窗走空态） */
  const autoT = React.useMemo(() => autoTOf(state), [state])
  const fills = state?.state.fills ?? []
  const settings = state?.state.settings ?? null
  // 决策周期：显示回包已保存值；未保存（旧宿主/旧文件）⇒ 600s。宿主按它在交易时段内周期触发。
  const intervalSaved = intervalSecOf(settings)
  const [intervalSec, setIntervalSec] = React.useState<number>(PRISM_DEFAULT_INTERVAL_SEC)
  React.useEffect(() => { setIntervalSec(intervalSaved) }, [intervalSaved])
  // 决策引擎：可选模型来自宿主 llm.listProviders/listModels（与 dsh 服务一致）；保存走 action:'model'
  const modelCatalog = state?.state.modelCatalog ?? null
  // 已保存的 settings.model 优先；state.model 是宿主默认模型，不是棱镜当前选择
  const engineProvider = settings?.model?.provider ?? state?.state.model?.provider ?? null
  const engineModel = settings?.model?.model ?? state?.state.model?.model ?? null
  const [engineSaving, setEngineSaving] = React.useState(false)
  const [engineError, setEngineError] = React.useState<string | null>(null)
  const [engineSaved, setEngineSaved] = React.useState<string | null>(null)
  const engineOptions = React.useMemo(() => {
    const out: Array<{ provider: string; model: string; label: string }> = []
    for (const p of modelCatalog?.providers ?? []) {
      for (const m of modelCatalog?.models?.[p.id] ?? []) out.push({ provider: p.id, model: m, label: `${p.name} / ${m}` })
    }
    if (engineProvider !== null && engineModel !== null && !out.some((x) => x.provider === engineProvider && x.model === engineModel)) {
      out.unshift({ provider: engineProvider, model: engineModel, label: `${engineProvider} / ${engineModel}` })
    }
    return out
  }, [modelCatalog, engineProvider, engineModel])
  const submitEngine = (raw: string): void => {
    const sep = raw.indexOf('\u0000')
    if (sep <= 0) return
    const provider = raw.slice(0, sep)
    const model = raw.slice(sep + 1)
    if (provider === engineProvider && model === engineModel) return
    setEngineSaving(true); setEngineError(null)
    api.prismSetModel(provider, model)
      .then(() => { setEngineSaved(`已保存 ${provider} / ${model}`); refresh() })
      .catch((e: Error) => setEngineError(e.message))
      .finally(() => setEngineSaving(false))
  }

  // 额度以宿主 desk.limits 为准（含费用与口径修正）；本地按 qty×cost 只作兜底，二者不可混用
  const capital = desk?.limits?.limit ?? acct?.capital ?? acct?.capitalLimit ?? null
  const used = desk?.limits?.used ?? null
  const exceeded = (state as unknown as { desk?: { limits?: { limitState?: string } } } | null | undefined)?.desk?.limits?.limitState === 'exceeded'
  const runsCount = desk?.performance?.runsCount ?? null
  const usage = usageOf(capital, used)

  const savedLimitOf = (key: string): number | null => {
    const bag = settings as unknown as Record<string, unknown> | null
    const v = bag === null ? undefined : bag[key]
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  }
  const savedLimits: Record<string, number | null> = {
    perStockPct: savedLimitOf('perStockPct'),
    stopLossPct: savedLimitOf('stopLossPct'),
    perOrderYuan: savedLimitOf('perOrderYuan'),
    maxPosPct: savedLimitOf('maxPosPct'),
    maxDDPct: savedLimitOf('maxDDPct'),
    minCashPct: savedLimitOf('minCashPct'),
  }
  const limitSig = LIMIT_KEYS.map((k) => (savedLimits[k] === null ? '—' : String(savedLimits[k]))).join('|')
  // 回包里的生效值变了 ⇒ 草稿跟着回填（空串 = 宿主无值，界面只显示灰字默认）
  React.useEffect(() => {
    const text = (k: string): string => (savedLimits[k] === null ? '' : String(savedLimits[k]))
    setCons({ perStockPct: text('perStockPct'), stopLossPct: text('stopLossPct'), perOrderYuan: text('perOrderYuan'), maxPosPct: text('maxPosPct'), maxDDPct: text('maxDDPct'), minCashPct: text('minCashPct') })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitSig])

  const run = (p: Promise<{ ok: boolean; error?: string }>): void => {
    setSaving(true); setSaveErr(null)
    p.then((r) => { if (r.ok) { setAdding(false); setConfirmDel(null); load() } else setSaveErr(r.error ?? '保存失败') })
      .catch((e: Error) => setSaveErr(e.message))
      .finally(() => setSaving(false))
  }
  const submitAdd = (): void => {
    const bad = positionErrorOf(draft.code, Number(draft.shares))
    if (bad !== null) { setSaveErr(bad); return }
    run(api.prismPosition({ op: 'add', secid: secidOfCode(draft.code), shares: Number(draft.shares), cost: draft.cost === '' ? undefined : Number(draft.cost) }))
  }
  const submitCons = (): void => {
    const payload = constraintPayloadOf(cons, savedLimits, LIMIT_KEYS)
    if (!payload.ok) { setFieldErr({ [payload.key ?? 'perStockPct']: payload.error ?? '约束不合法' }); return }
    const nums: Array<number | null> = LIMIT_KEYS.map((k) => payload.values[k] ?? null)
    setFieldErr({})
    setSaving(true); setSaveErr(null)
    api.prismConstraints({ perStockPct: nums[0] ?? null, stopLossPct: nums[1] ?? null, perOrderYuan: nums[2] ?? null, maxPosPct: nums[3] ?? null, maxDDPct: nums[4] ?? null, minCashPct: nums[5] ?? null })
      .then((r) => {
        if (r.ok) { load(); return }
        const msg = r.error ?? '保存失败'
        const hit = LIMITS.find(([k]) => msg.includes(k))
        if (hit === undefined) setSaveErr(msg)
        else setFieldErr({ [hit[0]]: msg })
      })
      .catch((e: Error) => setSaveErr(e.message))
      .finally(() => setSaving(false))
  }
  /** 保存决策周期（秒）：成功 ⇒ 重新拉回包（以宿主落盘值为准）；失败 ⇒ 选择框回退并显示原因 */
  const submitInterval = (next: number): void => {
    const prev = intervalSecOf(settings)
    setIntervalSec(next)
    setSaving(true); setSaveErr(null)
    // 旧宿主只认 times：为空数组会被当成「清空时点」甚至报 400。这里必须带一份有效时点。
    const timesForSave = settings?.times !== undefined && settings.times.length > 0 ? settings.times.slice() : ['09:35', '11:15', '13:10', '14:35']
    api.prismSetInterval(next, timesForSave)
      .then((r) => {
        if (r.ok) { load(); return }
        setSaveErr(r.error ?? '保存失败')
        setIntervalSec(prev)
      })
      .catch((e: Error) => { setSaveErr(e.message); setIntervalSec(prev) })
      .finally(() => setSaving(false))
  }
  const editError = ((): string | null => {
    if (editSecid === null) return null
    if (editSecid === 'CASH') {
      const v = Number(editDraft.shares)
      if (!Number.isFinite(v) || v < 0) return '现金必须是非负数'
      return null
    }
    const bad = positionErrorOf(editSecid, Number(editDraft.shares), true)
    if (bad !== null) return bad
    const c = Number(editDraft.cost)
    if (!Number.isFinite(c) || c <= 0) return '成本必须是正数'
    return null
  })()
  const submitUpdate = (): void => {
    if (editSecid === null || editError !== null) return
    setSaving(true); setRowErr(null)
    const p: Promise<{ ok: boolean; error?: string }> = editSecid === 'CASH'
      ? api.prismCash(Number(editDraft.shares))
      : api.prismPosition({ op: 'update', secid: editSecid, shares: Number(editDraft.shares), cost: Number(editDraft.cost) })
    p
      .then((r) => {
        if (r.ok) { setEditSecid(null); load(); return }
        const msg = r.error ?? '保存失败'
        // 宿主比客户端旧时（只重启客户端/只构建了前端）会回「未知 action」——直接说清怎么修
        setRowErr(/未知 action/.test(msg) ? `${msg}：宿主进程未加载新接口，请重启 dsh-web` : msg)
      })
      .catch((e: Error) => setRowErr(e.message))
      .finally(() => setSaving(false))
  }
  const removePos = (secid: string): void => { run(api.prismPosition({ op: 'remove', secid, confirm: true })) }

  // ── 资产上限：金额输入（失焦 / 回车提交 action:'capital'） ──
  const capShown = capText ?? (capital === null ? '' : groupOf(capital))
  const capDirty = capText !== null && capText.trim() !== '' && (capital === null || Math.round(Number(capText)) !== Math.round(capital))
  const capValue = Math.min(CAP_MAX, Math.max(CAP_MIN, ((capText !== null && capText.trim() !== '' ? Number(capText) : capital) ?? 0)))
  const commitCapital = (): void => {
    if (capText === null || capBusy.current) return
    const raw = capText.trim()
    if (raw === '') { setCapText(null); return }
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) { setSaveErr('资产上限必须是非负数'); setCapText(null); return }
    if (capital !== null && Math.round(n) === Math.round(capital)) { setCapText(null); return }
    capBusy.current = true
    setSaving(true); setSaveErr(null)
    api.prismCapital(Math.round(n))
      .then(() => { setCapText(null); load() })
      .catch((e: Error) => { setSaveErr(e.message); setCapText(null) })
      .finally(() => { capBusy.current = false; setSaving(false) })
  }

  const consDirty = constraintsDirtyOf(cons, savedLimits, LIMIT_KEYS)
  const dirty = consDirty || capDirty
  // 金额在失焦/回车时已单独提交（action:'capital'）；这里只下发六格，避免同一笔重复 POST
  const applyAll = (): void => {
    if (!dirty || saving) return
    if (consDirty) submitCons()
  }

  // ── 持仓行：desk.positions.rows（权重分母 = desk.overview.totalAssets）──
  const totalAssets = desk?.overview?.totalAssets ?? null
  const posRows: Array<{ secid: string; name: string; qty: number; cost: number; price?: number | null; pnl: number | null; weight: number | null; kind?: 'cash' }> = desk?.positions?.rows !== undefined
    ? desk.positions.rows.map((r) => ({ ...r, pnl: r.pnl ?? null, weight: weightOf(r.marketValue ?? null, totalAssets) ?? r.weight ?? null }))
    : acctPositions.map((p) => ({ secid: p.secid, name: p.name, qty: p.qty, cost: p.cost, pnl: null as number | null, weight: null as number | null }))
  const floatSum = pnlSumOf(posRows)

  // ── 自动做T：持仓行 / 开关草稿 / 打开与关闭（关闭时脏值直接提交）──
  const autoTRows: AutoTRow[] = React.useMemo(() => posRows
    .filter((r) => r.kind !== 'cash')
    .map((r) => ({
      secid: r.secid,
      name: r.name,
      qty: r.qty,
      cost: r.cost,
      available: acctPositions.find((p) => p.secid === r.secid)?.available ?? null,
    })), [desk?.positions?.rows, acctPositions, totalAssets])
  const autoTSaved = React.useMemo(() => autoTSwitchDraftOf(autoT, autoTRows.map((r) => r.secid)), [autoT, autoTRows])
  /** 草稿只存用户改过的标的；未改的永远跟随宿主最新值（弹窗开着时刷新也不会误提交旧快照） */
  const autoTEffective = React.useMemo(() => ({ ...autoTSaved, ...(autoTDraft ?? {}) }), [autoTSaved, autoTDraft])
  const autoTEntryStatus = autoTEntryStatusOf(autoT)
  const autoTEntryTitle = autoTEntryTitleOf(autoT)
  const loadFactors = React.useCallback(async (): Promise<void> => {
    setFactorErr(null)
    try {
      const r = await api.prismFactors()
      if (!r.ok) { setFactorErr(r.error ?? '因子库加载失败'); return }
      setFactorRows(r.rows)
    } catch (e) { setFactorErr((e as Error).message) }
  }, [])
  const openAutoT = React.useCallback((): void => {
    setAutoTErr(null)
    setAutoTMin(false)
    setAutoTOpen(true)
    setAutoTDraft((prev) => prev ?? {})
  }, [])
  const toggleAutoT = (secid: string, enabled: boolean): void => {
    setAutoTErr(null)
    setAutoTDraft((prev) => ({ ...(prev ?? {}), [secid]: enabled }))
  }
  const minimizeAutoT = (): void => { closeAutoT(true) }
  const closeAutoT = (minimize = false): void => {
    if (autoTSaving) return
    if (autoT === null) {
      setAutoTOpen(false); setAutoTMin(minimize); setAutoTDraft(null); setAutoTErr(null)
      return
    }
    const patch = autoTSwitchPatchOf(autoTEffective, autoTSaved)
    if (patch.ok === false) { setAutoTErr(patch.error); return }
    if (patch.patch.changed === 0) {
      setAutoTOpen(false); setAutoTMin(minimize); setAutoTDraft(null); setAutoTErr(null)
      return
    }
    setAutoTSaving(true); setAutoTErr(null)
    api.prismAutoT({ positions: patch.patch.positions })
      .then((r) => {
        if (!r.ok) { setAutoTErr(r.error ?? '保存失败'); return }
        setAutoTOpen(false); setAutoTMin(minimize); setAutoTDraft(null)
        load()
      })
      .catch((e: Error) => setAutoTErr(e.message))
      .finally(() => setAutoTSaving(false))
  }

  // ── 顶部状态条（56px）──
  const topbar = React.createElement('header', { className: 'tw-ad-top', 'data-role': 'ad-top' },
    React.createElement('div', { className: 'tw-ad-logo' },
      React.createElement('svg', LOGO_PROPS,
        React.createElement('rect', { x: 3.2, y: 8.5, width: 17.6, height: 11, rx: 2.6 }),
        React.createElement('path', { d: 'M12 4.6v3.9M8.4 13.2v2.8M12 12v4M15.6 14v2' }),
        React.createElement('circle', { cx: 12, cy: 4.2, r: 1.3, fill: 'currentColor', stroke: 'none' }))),
    React.createElement('div', { className: 'tw-ad-brand' },
      React.createElement('div', { className: 'tw-ad-title' }, 'AGENT DESK', React.createElement('span', { className: 'tw-ad-badge' }, 'AUTONOMOUS')),
      React.createElement('div', { className: 'tw-ad-sub' }, '自主交易代理 · 人类只设边界')),
    React.createElement('div', { className: 'tw-ad-top-right' },
      React.createElement('span', {
        className: 'tw-ad-status', 'data-role': 'ad-status',
        title: self === null ? '自检未取到' : `自检${self.ok ? '通过' : '失败'} · ${self.ms}ms`,
      }, React.createElement('i', { className: 'tw-ad-dot', 'data-ok': self === null ? 'na' : self.ok ? 'ok' : 'bad' }), '自检'),
      React.createElement('div', { className: 'tw-ad-run', 'data-role': 'ad-run', title: '累计决策轮次' },
        React.createElement('i', { className: 'tw-ad-pulse' }),
        React.createElement('span', { className: 'tw-ad-run-t' }, 'RUNNING'),
        React.createElement('span', { className: 'tw-ad-run-n', 'data-role': 'ad-run-n' }, runsBadgeOf(runsCount))),
      React.createElement(AgentClock, null),
      React.createElement('button', {
        className: 'tw-ad-ibtn', 'data-role': 'ad-pause', disabled: true,
        title: '宿主未提供暂停接口', 'aria-label': '暂停（宿主未提供接口）',
      }, '⏸'),
      React.createElement('div', { className: 'tw-ad-help' },
        React.createElement('button', {
          className: 'tw-ad-ibtn', 'data-role': 'ad-help', 'aria-expanded': helpOpen,
          title: '数据口径', 'aria-label': '数据口径', onClick: () => setHelpOpen(!helpOpen),
        }, '?'),
        helpOpen
          ? React.createElement('div', { className: 'tw-ad-pop', 'data-role': 'ad-help-pop', role: 'tooltip' },
              ...HELP_LINES.map((line) => React.createElement('span', { key: line }, line)))
          : null)))

  // ── 六格：默认值只做灰字 placeholder（title="默认值，未保存"），不回填进草稿 ──
  const limits = React.createElement('div', { className: 'tw-ad-lim-grid', 'data-role': 'ad-limits' },
    ...LIMITS.map(([key, label, unit, unitPos]) => {
      const isDefault = cons[key] === '' && savedLimits[key] === null
      return React.createElement('label', {
        key, className: 'tw-ad-lim', 'data-key': key, 'data-default': isDefault ? '1' : undefined,
        title: isDefault ? '默认值，未保存' : undefined,
      },
      React.createElement('span', { className: 'tw-ad-lim-lab' }, label),
      React.createElement('div', { className: 'tw-ad-lim-f' },
        unitPos === 'pre' ? React.createElement('span', { className: 'tw-ad-suf' }, unit) : null,
        React.createElement('input', {
          type: 'text', inputMode: 'numeric', 'aria-label': label, placeholder: LIMIT_FALLBACK[key],
          value: cons[key as keyof typeof cons],
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setCons({ ...cons, [key]: e.target.value.replace(/[^\d.]/g, '') }),
        }),
        unitPos === 'post' ? React.createElement('span', { className: 'tw-ad-suf' }, unit) : null),
      fieldErr[key] === undefined ? null : React.createElement('span', { className: 'tw-ad-fielderr', 'data-role': 'ad-fielderr' }, fieldErr[key]))
    }))

  const maxPosSaved = savedLimits.maxPosPct
  const cap = React.createElement('section', { className: 'tw-ad-card', 'data-role': 'ad-cap' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('span', { className: 'tw-ad-auth is-human' }, 'HUMAN'),
      React.createElement('h2', null, '资产上限'),
      React.createElement('span', { className: 'tw-ad-sp' }),
      React.createElement('span', { className: 'tw-ad-ver', title: '宿主未提供约束版本号' }, `约束 ${constraintVersionOf(null)}`)),
    React.createElement('div', { className: 'tw-ad-cap-body' },
      React.createElement('div', { className: 'tw-ad-cap-lab' },
        React.createElement('span', null, '账户总资产上限'),
        React.createElement('em', null, 'Agent 可调动的最大资金')),
      React.createElement('div', { className: 'tw-ad-cap-input', 'data-role': 'ad-cap-input' },
        React.createElement('span', { className: 'tw-ad-cur' }, '¥'),
        React.createElement('input', {
          type: 'text', inputMode: 'numeric', spellCheck: false, autoComplete: 'off',
          'aria-label': '账户总资产上限（元）', value: capShown,
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setCapText(e.target.value.replace(/[^\d.]/g, '')),
          onBlur: commitCapital,
          onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') commitCapital() },
        }),
        React.createElement('span', { className: 'tw-ad-unit' }, 'CNY')),
      React.createElement('div', { className: 'tw-ad-range' },
        React.createElement('input', {
          type: 'range', 'data-role': 'ad-cap-range', 'aria-label': '资产上限滑杆（万元）',
          min: CAP_MIN / 1e4, max: CAP_MAX / 1e4, step: CAP_STEP / 1e4,
          value: String(capValue / 1e4),
          style: { background: `linear-gradient(90deg, rgba(240,169,59,.55) ${((capValue - CAP_MIN) / (CAP_MAX - CAP_MIN)) * 100}%, var(--tw-card2) ${((capValue - CAP_MIN) / (CAP_MAX - CAP_MIN)) * 100}%)` },
          onChange: (e: React.ChangeEvent<HTMLInputElement>) => setCapText(String(Math.round(Number(e.target.value) * 1e4))),
          onPointerUp: commitCapital,
          onBlur: commitCapital,
        }),
        React.createElement('div', { className: 'tw-ad-scale' }, ...CAP_TICKS.map((t) => React.createElement('span', { key: t }, t)))),
      limits,
      React.createElement('div', { className: 'tw-ad-usage', 'data-role': 'ad-usage' },
        React.createElement('div', { className: 'tw-ad-usage-row' },
          React.createElement('span', { className: 'k' }, '已用额度'),
          React.createElement('span', { className: 'v', 'data-role': 'ad-usage-val' }, `${usage.usedText} / ${usage.limitText}`)),
        React.createElement('div', { className: `tw-ad-bar${exceeded || usage.exceeded ? ' is-over' : ''}`, 'data-role': 'ad-usage-bar' },
          React.createElement('i', { style: { transform: `scaleX(${usage.ratio === null ? 0 : Math.min(1, usage.ratio)})` } }),
          maxPosSaved === null
            ? null
            : React.createElement('span', { className: 'tw-ad-tick', style: { left: `${Math.min(100, Math.max(0, maxPosSaved))}%` }, title: `最大总仓位刻度 ${maxPosSaved}%（已保存值）` })),
        React.createElement('div', { className: 'tw-ad-note', 'data-role': 'ad-usage-note' },
          exceeded || usage.exceeded ? React.createElement('b', { className: 'tw-ad-over' }, '已用超出上限') : null,
          React.createElement('span', null, usage.noteText))),
      React.createElement('button', {
        className: 'tw-ad-apply', 'data-role': 'ad-apply', disabled: !dirty || saving,
        title: dirty ? '下发给 Agent 决策层' : '与宿主生效值一致，无需下发',
        onClick: applyAll,
      }, saving ? '保存中…' : dirty ? '应用约束 → 下发 Agent' : '约束未变更'),
      saveErr === null ? null : React.createElement('div', { className: 'tw-ad-err', 'data-role': 'ad-err' }, saveErr)))

  // ── 持仓明细：5+1 列（标的 / 持股数 / 成本价 / 权重 / 盈亏 / ⋯）──
  const posList = posRows.length === 0
    ? React.createElement('div', { className: 'tw-ad-empty', 'data-role': 'ad-pos-empty' }, missText('持仓'))
    : React.createElement('div', { className: 'tw-ad-pos-list' },
        ...posRows.map((p) => {
          const editing = editSecid === p.secid
          const tone = pnlToneOf(p.pnl)
          const pctTitle = pnlPctOf(p.price ?? null, p.cost)
          const row = React.createElement('div', {
            key: `${p.secid}-row`, className: `tw-ad-pos-row${picked === p.secid ? ' is-on' : ''}${editing ? ' is-edit' : ''}`,
            role: 'button', tabIndex: 0, 'data-role': 'ad-pos-row',
            onClick: () => { if (p.kind !== 'cash') setPicked(p.secid) },
            onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => { if (p.kind !== 'cash' && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); setPicked(p.secid) } },
          },
          React.createElement('div', { className: 'tw-ad-pos-name' },
            React.createElement('span', { className: 'n', title: p.name }, p.name),
            React.createElement('span', { className: 'tw-ad-pos-code' }, `${codeOf(p.secid)} · `,
              React.createElement('em', { className: 'tw-ad-ind', title: '行业：宿主无单票行业字段' }, '—'))),
          React.createElement('div', { className: 'tw-ad-pos-cell' }, editing
            ? React.createElement('input', { className: 'tw-ad-inline', type: 'number', 'aria-label': `${p.kind === 'cash' ? '金额' : '股数'} ${p.name}`, value: editDraft.shares, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setEditDraft({ ...editDraft, shares: e.target.value }) })
            : numText(p.qty, p.kind === 'cash' ? 2 : 0)),
          React.createElement('div', { className: 'tw-ad-pos-cell' }, p.kind === 'cash'
            ? '—'
            : editing
              ? React.createElement('input', { className: 'tw-ad-inline', type: 'number', 'aria-label': `成本 ${p.name}`, value: editDraft.cost, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setEditDraft({ ...editDraft, cost: e.target.value }) })
              : numText(p.cost, 3)),
          React.createElement('div', { className: 'tw-ad-pos-cell', title: p.weight === null ? '缺现价或总资产，权重不可算' : `权重分母 = 总资产 ${wanOf(totalAssets)}` }, weightTextOf(p.weight)),
          React.createElement('div', { className: `tw-ad-pos-cell tw-ad-pnl is-${tone}`, title: pctTitle === null ? '缺现价或成本，盈亏比例不可算' : `成本 ${numText(p.cost, 3)} · ${pctTitle}` }, pnlTextOf(p.pnl)),
          React.createElement('div', { className: 'tw-ad-pos-more' }, editing ? null : React.createElement('button', {
            className: 'tw-ad-more', 'aria-label': `更多操作 ${p.name}`, 'aria-haspopup': 'menu',
            onClick: (e: React.MouseEvent) => { e.stopPropagation(); setMenuFor(menuFor === p.secid ? null : p.secid) },
          }, '⋯')))
          const errRow = editing && (editError !== null || rowErr !== null)
            ? [React.createElement('div', { key: `${p.secid}-err`, className: 'tw-ad-editbar tw-ad-rowerr', 'data-role': 'ad-rowerr' },
                React.createElement('span', null, editError ?? rowErr))]
            : []
          const editBar = editing
            ? [React.createElement('div', { key: `${p.secid}-bar`, className: 'tw-ad-editbar' },
                React.createElement('button', { className: 'tw-ad-chip', onClick: submitUpdate, disabled: saving || editError !== null, title: editError ?? undefined }, saving ? '保存中…' : '保存'),
                React.createElement('button', { className: 'tw-ad-chip', onClick: () => { setEditSecid(null); setRowErr(null) } }, '取消'))]
            : []
          const menu = menuFor === p.secid
            ? [React.createElement('div', { key: `${p.secid}-menu`, className: 'tw-ad-menu', role: 'menu', 'data-role': 'ad-pos-menu' },
                React.createElement('button', {
                  role: 'menuitem',
                  onClick: () => { setEditSecid(p.secid); setEditDraft({ shares: String(p.qty), cost: String(p.cost) }); setRowErr(null); setMenuFor(null) },
                }, '编辑'),
                ...(p.kind === 'cash' ? [] : [React.createElement('button', {
                  role: 'menuitem',
                  onClick: () => { setConfirmDel(p.secid); setMenuFor(null) },
                }, '移除')]))]
            : []
          return React.createElement('div', { key: `${p.secid}-item`, className: 'tw-ad-pos-item', 'data-secid': p.secid }, row, ...editBar, ...errRow, ...menu)
        }))

  const pos = React.createElement('section', { className: 'tw-ad-card tw-ad-pos-card', 'data-role': 'ad-positions' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('span', { className: 'tw-ad-auth is-human' }, 'HUMAN'),
      React.createElement('h2', null, '持仓明细'),
      React.createElement('span', { className: 'tw-ad-sp' }),
      React.createElement('span', { className: 'tw-ad-hint' }, '股数 / 成本可改')),
    React.createElement('div', { className: 'tw-ad-pos-head' },
      React.createElement('span', null, '标的'), React.createElement('span', null, '持股数'),
      React.createElement('span', null, '成本价'), React.createElement('span', null, '权重'),
      React.createElement('span', null, '盈亏'), React.createElement('span', null, '')),
    posList,
    React.createElement('div', { className: 'tw-ad-pos-foot', 'data-role': 'ad-pos-foot' },
      React.createElement('button', { className: 'tw-ad-add', onClick: () => setAdding(true), disabled: saving }, '＋ 添加持仓'),
      React.createElement('span', { className: 'tw-ad-sum', 'data-role': 'ad-pos-sum', title: floatSum === null ? '存在缺现价的持仓，浮盈合计不可算' : 'Σ 各行盈亏' },
        '浮盈 ', React.createElement('b', { className: `tw-ad-pnl is-${pnlToneOf(floatSum)}` }, pnlTextOf(floatSum)))))

  const human = err !== null
    ? React.createElement('div', { className: 'tw-ad-empty' }, missText('棱镜数据', err))
    : state === null
      ? React.createElement(Skeleton, { lines: 5, height: 26 })
      : React.createElement(React.Fragment, null, cap, pos)

  // ── 中栏 · 个股详情（选中持仓后）──────────────────────────────
  const selRow = picked === null ? null : (posRows.find((p) => p.secid === picked) ?? null)
  const selHold = picked === null ? null : (desk?.holdings?.find((h) => h.secid === picked) ?? null)
  const facts: QuoteFacts = {
    price: detail?.price ?? null,
    prev: detail?.prev ?? selHold?.prevClose ?? null,
    pct: detail?.pct ?? null,
    open: detail?.open ?? null,
    high: detail?.high ?? null,
    low: detail?.low ?? null,
    amount: detail?.amount ?? null,
    turnover: detail?.turnover ?? null,
    volumeRatio: detail?.volumeRatio ?? null,
  }
  const head = quoteHeadOf(facts)
  const cells = statCellsOf(facts, selRow?.qty ?? null)
  // AUDIT-CLIENT-PERF P2-3：成交标记只随 fills/picked 变化重算；fillMarksOf 内部已改成倒序取末 2 条
  const marks = React.useMemo(
    () => (picked === null ? [] : fillMarksOf(fills, picked)),
    [fills, picked],
  )
  // 五日分时图上的 B/S：按当前分时序列的时间范围取成交，避免把窗口外旧成交吸到首点
  const chartMarkers = React.useMemo(() => {
    if (picked === null || chart.kind !== 'trend') return []
    const pts = chart.trend.points
    const first = pts[0]?.t ?? 0
    const last = pts[pts.length - 1]?.t ?? 0
    return chartFillMarkersOf(fills, picked, first, last)
  }, [fills, picked, chart])
  // AI 研判：只认宿主 `desk.holdings[].thesis`（最新委托理由 / 提到该股的组合研判首句）；
  // 没有就如实写「该股暂无研判」，不拿宏观研报或别的股票理由顶替。
  const ai = thesisViewOf(selHold?.thesis ?? null)

  const chartNode = React.useMemo((): React.ReactElement | null => {
    if (picked === null) return null
    if (chart.kind === 'idle' || chart.kind === 'loading') {
      return React.createElement('div', { className: 'tw-ad-chart-load' }, React.createElement(Skeleton, { lines: 3, height: 40 }))
    }
    if (chart.kind === 'missing') {
      return React.createElement('div', { className: 'tw-ad-chart-miss', 'data-role': 'ad-chart-miss', title: chart.reason }, '—（图未取到）')
    }
    if (chart.kind === 'trend') {
      const t = chart.trend
      const points = t.points.map((p) => ({ t: p.t, value: p.price, vol: p.vol, avg: p.avg, label: p.label, amount: p.amount ?? null }))
      return React.createElement(TrendChart, {
        points,
        baseline: isUsableBaseline(t.prePrice) ? t.prePrice : null,
        markers: chartMarkers,
        session: sessionOf(picked),
        width: boxW,
        redUp,
        mainH: 138,
        volH: 34,
        macdH: 34,
      })
    }
    const bars = chart.kline.days.map((d) => ({ date: d.date, open: d.open, close: d.close, high: d.high, low: d.low, vol: d.vol }))
    return React.createElement(KlineChart, { bars, width: boxW, redUp, klt: 101, mainH: 190, volH: 40, macdH: 40 })
  }, [picked, chart, chartMarkers, boxW, redUp])

  const detailCard = React.createElement('section', { className: 'tw-ad-card tw-ad-quote', 'data-role': 'ad-detail' },
    picked === null
      ? [React.createElement('div', { key: 'hd', className: 'tw-ad-card-head' }, React.createElement('h2', null, '个股详情')),
          React.createElement('div', { key: 'em', className: 'tw-ad-empty' }, missText('个股详情', '选择左侧持仓查看'))]
      : detail === null
        ? [React.createElement('div', { key: 'hd', className: 'tw-ad-card-head' }, React.createElement('h2', null, '个股详情')),
            React.createElement('div', { key: 'em', className: 'tw-ad-empty' }, missText('个股详情', '未取到'))]
        : [
            React.createElement('div', { key: 'head', className: 'tw-ad-q-head' },
              React.createElement('div', { className: 'tw-ad-q-id' },
                React.createElement('div', { className: 'tw-ad-q-name' },
                  React.createElement('h1', { title: detail.name ?? '' }, detail.name ?? selRow?.name ?? '—'),
                  React.createElement('span', { className: 'tw-ad-code' }, codeOf(picked)),
                  React.createElement('span', { className: 'tw-ad-ai' }, 'AI 持仓')),
                React.createElement('div', { className: 'tw-ad-q-sub' },
                  React.createElement('span', null, `成本 ${numText(selRow?.cost ?? null, 3)}`),
                  React.createElement('span', null, `持股 ${selRow === null ? '—' : groupOf(selRow.qty)}`),
                  React.createElement('span', null, `权重 ${weightTextOf(selRow?.weight ?? null)}`))),
              React.createElement('div', { className: 'tw-ad-q-px', 'data-role': 'ad-quote-head' },
                React.createElement('div', { className: `tw-ad-q-price is-${head.tone}`, 'data-role': 'ad-price', title: head.title }, head.priceText),
                React.createElement('div', { className: `tw-ad-q-chg is-${head.tone}` },
                  React.createElement('span', null, head.chgText),
                  React.createElement('span', null, head.pctText)))),
            React.createElement('div', { className: 'tw-ad-q-stats', 'data-role': 'ad-quote-stats' },
              ...cells.filter((c) => c.row === 'a').map((c) => React.createElement('div', { key: c.key, title: c.title },
                React.createElement('span', { className: 'k' }, c.label),
                React.createElement('span', { className: 'v' }, c.value))),
              React.createElement('div', { className: 'tw-ad-q-sep' }),
              ...cells.filter((c) => c.row === 'b').map((c) => React.createElement('div', { key: c.key, title: c.title },
                React.createElement('span', { className: 'k' }, c.label),
                React.createElement('span', { className: 'v' }, c.value)))),
            marks.length === 0
              ? null
              : React.createElement('div', { className: 'tw-ad-marks', 'data-role': 'ad-marks' },
                  ...marks.map((m) => React.createElement('span', { key: m.id, className: `tw-ad-mark is-${m.side}` }, m.text))),
            React.createElement('div', { key: 'chart', className: 'tw-ad-chart', ref: boxRef, 'data-role': 'ad-chart' },
              chartNode,
              React.createElement('div', { className: 'tw-ad-chart-tabs', role: 'tablist' },
                React.createElement('button', { role: 'tab', 'aria-selected': chartTab === 'trend', className: chartTab === 'trend' ? 'on' : '', onClick: () => setChartTab('trend') }, '分时'),
                React.createElement('button', { role: 'tab', 'aria-selected': chartTab === 'kline', className: chartTab === 'kline' ? 'on' : '', onClick: () => setChartTab('kline') }, '日K'))),
            React.createElement('div', { key: 'ai', className: 'tw-ad-verdict', 'data-role': 'ad-verdict' },
              React.createElement('span', { className: 'vb' }, 'AI 研判'),
              // 正文：≤3 行折叠 + 展开（FlowTextView 只在真实溢出时出按钮）；title 永远是全文
              React.createElement('div', { className: 'vt', 'data-role': 'ad-thesis' },
                React.createElement(FlowTextView, { text: ai.text, label: '个股研判' })),
              // 右下角：置信度（宿主无字段 ⇒ 恒 — + title）+ 来源标签 / 北京时间
              React.createElement('div', { className: 'side' },
                React.createElement('div', { className: 'conf', title: ai.confidenceTitle }, '置信度',
                  React.createElement('b', { 'data-role': 'ad-confidence', title: ai.confidenceTitle }, ai.confidence)),
                ai.has
                  ? React.createElement('div', {
                      className: 'src', 'data-role': 'ad-thesis-src',
                      title: ai.at === null ? '宿主未给出该条研判的时刻' : `研判时刻（北京时间）${ai.at}`,
                    }, `${ai.source ?? '来源未标注'} · ${ai.at ?? '—'}`)
                  : null)),
          ])

  // ── 中栏 · 决策流（runs / orders / desk.holdingAnalyses 派生；七 tab 计数真实；时间倒序）──
  // R-18：只按内容签名刷新决策流；30s 行情 tick 不应重算 437 条
  const flowSig = React.useMemo(() => {
    const runs = state?.state.runs ?? []
    const orders = state?.state.orders ?? []
    const holdings = desk?.holdingAnalyses ?? []
    return JSON.stringify({
      runs: [runs.length, runs.at(-1)?.startedAt ?? 0],
      orders: orders.map((o) => `${o.id}:${o.status}:${o.filledShares ?? 0}`).join(','),
      holdings: holdings.map((h) => (h as { at?: number }).at ?? 0).join(','),
    })
  }, [state?.state.runs, state?.state.orders, desk?.holdingAnalyses])
  const flowEntries = React.useMemo(
    () => flowEntriesOf({
      runs: state?.state.runs ?? [],
      orders: state?.state.orders ?? [],
      // v0.212.0：每个持仓一条 HOLD（`scope:'holding'`），只读派生，不写回 runs
      holdings: desk?.holdingAnalyses ?? [],
    }),
    [flowSig],
  )
  const flowCounts = React.useMemo(() => flowCountsOf(flowEntries), [flowEntries])
  const flowView = React.useMemo(() => flowWindowOf(flowEntries, flowTab === 'review' ? 'all' : flowTab), [flowEntries, flowTab])
  const reviewRows = React.useMemo(() => (state?.state.reviews ?? []).slice().sort((a, b) => b.day.localeCompare(a.day)).map((r) => ({ review: r, diff: r.skeletonAfter === null ? null : reviewDiffOf(r.skeletonBefore, r.skeletonAfter) })), [state?.state.reviews])
  const reviewCount = reviewRows.length

  // 决策流单屏最多 60 条：用 memo 锁住，避免顶部时钟每秒 tick 把整条时间轴重算一遍
  const feedCard = React.useMemo(() => React.createElement('section', { className: 'tw-ad-card tw-ad-feed', 'data-role': 'ad-flow' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('span', { className: 'tw-ad-auth' }, 'AGENT'),
      React.createElement('h2', null, '决策流'),
      React.createElement('span', { className: 'tw-ad-flow-meta', 'data-role': 'ad-flow-meta' }, `只读 · ${flowCounts.all} 条留痕`),
      React.createElement('span', { className: 'tw-ad-sp' }),
      // 「自动做T」左侧：因子库入口（大改原型已审核）
      React.createElement('button', {
        type: 'button', className: 'tw-ad-fchip', 'data-role': 'ad-factor-entry',
        title: '查看因子库（因子仅提供事实，不生成买卖建议）', onClick: () => { setFactorOpen(true); void loadFactors() },
      }, '因子库'),
      // 「重放今日」左侧：自动做T 入口（状态点 灰=关闭 / 绿=运行中 / 橙=有未完成 T 单）
      React.createElement('button', {
        type: 'button', className: `tw-ad-autot-entry is-${autoTEntryStatus}`,
        'data-role': 'ad-autot-entry', 'aria-haspopup': 'dialog', title: autoTEntryTitle,
        onClick: openAutoT,
      }, React.createElement('i', { className: 'tw-ad-autot-dot', 'aria-hidden': true }), '自动做T'),
      React.createElement('button', {
        className: `tw-ad-fchip${replaying ? ' is-busy' : ''}`,
        'data-role': 'ad-replay',
        disabled: replaying,
        title: replaying ? '正在用当前行情重跑…' : '用当前行情重跑一轮决策（不占用自动节奏）',
        onClick: replayToday,
      }, replaying ? '↻ 重放中…' : '↺ 重放今日')),
    React.createElement('div', { className: 'tw-ad-flow-bar', role: 'tablist', 'data-role': 'ad-flow-bar' },
      ...FLOW_TABS.map((t) => React.createElement('button', {
        key: t.id, type: 'button', role: 'tab', 'aria-selected': flowTab === t.id, 'data-tab': t.id,
        className: `tw-ad-fchip${flowTab === t.id ? ' on' : ''}`,
        title: `${t.label}：全部历史计数（非仅今日）`,
        onClick: () => setFlowTab(t.id),
      }, t.label, React.createElement('b', { className: 'cn', 'data-role': `ad-flow-count-${t.id}` }, String(flowCounts[t.id])))),
      React.createElement('button', {
        key: 'review', type: 'button', role: 'tab', 'aria-selected': flowTab === 'review', 'data-tab': 'review',
        className: `tw-ad-fchip${flowTab === 'review' ? ' on' : ''}`,
        title: '收盘复盘对策略/提示词骨架的修改记录',
        onClick: () => setFlowTab('review'),
      }, '演进', React.createElement('b', { className: 'cn', 'data-role': 'ad-flow-count-review' }, String(reviewCount)))),
    flowTab === 'review'
      ? reviewRows.length === 0
        ? React.createElement('div', { className: 'tw-ad-empty' }, '—（暂无复盘演进）')
        : React.createElement('div', { className: 'tw-ad-review-list', 'data-role': 'ad-review-list' },
            ...reviewRows.map(({ review, diff }, idx) => React.createElement('article', { key: review.day, className: 'tw-ad-review-card' },
              React.createElement('div', { className: 'tw-ad-review-head' },
                React.createElement('b', null, review.day),
                React.createElement('span', { className: 'tw-ad-review-model' }, review.model === null ? '—（未记录模型）' : `${review.model.provider}/${review.model.model}`),
                React.createElement('span', { className: 'tw-ad-review-time' }, shClockText(review.at).slice(0, 5))),
              review.error !== null
                ? React.createElement('div', { className: 'tw-ad-review-err' }, `复盘失败：${review.error}`)
                : React.createElement('div', { className: 'tw-ad-review-summary' }, review.summary ?? '—（无摘要）'),
              diff === null
                ? React.createElement('div', { className: 'tw-ad-review-empty' }, '—（未写入骨架修改）')
                : React.createElement('details', { className: 'tw-ad-review-details', open: idx === 0 },
                    React.createElement('summary', null, `策略/提示词变更 +${diff.added} / −${diff.removed}`),
                    React.createElement('div', { className: 'tw-ad-review-diff' },
                      ...diff.lines.map((line, i) => React.createElement('div', { key: i, className: `tw-ad-review-line is-${line.kind}` },
                        React.createElement('span', { className: 'tw-ad-review-ln' }, line.newNo !== null ? String(line.newNo) : '·'),
                        React.createElement('code', null, line.text))))))))
      : flowEntries.length === 0
      ? React.createElement('div', { className: 'tw-ad-empty' }, missText('决策记录'))
      : React.createElement('div', { className: 'tw-ad-feed-list', 'data-role': 'ad-flow-list' },
          ...flowView.rows.map((e) => flowEntryNode(e)),
          flowView.truncated
            ? React.createElement('div', { key: 'more', className: 'tw-ad-feed-more' }, `仅显示最近 ${flowView.shown} 条 · 共 ${flowView.total} 条`)
            : null)), [flowView, flowCounts, flowTab, flowEntries, reviewRows, reviewCount, replaying, replayToday, autoTEntryStatus, autoTEntryTitle, openAutoT])

  // ── 右栏 · 账户总览（大数 + 今日/累计 + 四格 + 仓位条）──
  const ov = desk?.overview
  // AUDIT-CLIENT-PERF P2-3：账户总览派生同时遍历 rows + equity，只随回包/上限变化重算
  const acctView = React.useMemo(() => accountViewOf({
    totalAssets: ov?.totalAssets ?? null,
    capitalLimit: capital,
    dayStartEquity: acct?.dayStartEquity ?? null,
    cash: ov?.cash ?? null,
    positionPct: ov?.positionPct ?? null,
    rows: desk?.positions?.rows ?? [],
    equity: state?.state.equity ?? [],
    day: acct?.day ?? null,
  }), [state, capital])
  const acctCard = React.createElement('section', { className: 'tw-ad-card tw-ad-acct', 'data-role': 'ad-overview' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('h2', null, '账户总览'),
      React.createElement('span', { className: 'tw-ad-sp' }),
      React.createElement('span', { className: 'tw-ad-ro', 'data-role': 'ad-readonly' }, '只读')),
    ov === undefined
      ? React.createElement('div', { className: 'tw-ad-empty' }, missText('账户数据'))
      : [
          React.createElement('div', { key: 'top', className: 'tw-ad-acct-top' },
            React.createElement('div', { className: 'tw-ad-acct-lab' }, React.createElement('span', null, '总资产（元）')),
            React.createElement('div', { className: 'tw-ad-acct-total', 'data-role': 'ad-total' }, acctView.totalText),
            React.createElement('div', { className: 'tw-ad-acct-pnl', 'data-role': 'ad-daypnl' },
              React.createElement('span', { className: 'k' }, '今日盈亏'),
              React.createElement('span', { className: `d1 is-${acctView.dayTone}` }, acctView.dayText),
              React.createElement('span', { className: `d2 is-${acctView.dayTone}` }, `(${acctView.dayPctText})`),
              React.createElement('span', { className: 'd3', title: '总资产 − 资产上限' },
                '累计 ',
                React.createElement('b', { className: `is-${acctView.cumTone}` }, acctView.cumText),
                ` · ${acctView.cumPctText}`))),
          React.createElement('div', { key: 'grid', className: 'tw-ad-acct-grid', 'data-role': 'ad-acct-grid' },
            ...acctView.cells.map((c) => React.createElement('div', { key: c.key, title: c.title },
              React.createElement('span', null, c.label),
              React.createElement('b', { className: `is-${c.tone}` }, c.value)))),
          React.createElement('div', { key: 'bar', className: 'tw-ad-acct-bar-row' },
            React.createElement('span', { className: 'lb' }, '仓位'),
            React.createElement('div', { className: 'tw-ad-acct-bar', 'data-role': 'ad-pos-bar' },
              React.createElement('i', { style: { transform: `scaleX(${acctView.positionRatio === null ? 0 : Math.min(1, Math.max(0, acctView.positionRatio))})` } }),
              maxPosSaved === null ? null : React.createElement('span', { className: 'tick', style: { left: `${Math.min(100, Math.max(0, maxPosSaved))}%` }, title: `最大总仓位刻度 ${maxPosSaved}%（已保存值）` })),
            React.createElement('span', { className: 'pv', 'data-role': 'ad-pos-pct' }, acctView.positionText)),
        ])

  // ── 右栏 · 持仓 / 挂单（tab 卡）──
  const pending = pendingOrdersOf(state?.state.orders ?? [])
  const perStockSaved = savedLimits.perStockPct
  const panelPanes = panelTab === 'pos'
    ? [
        React.createElement('div', { key: 'h', className: 'tw-ad-rp-head' },
          React.createElement('span', null, '标的'), React.createElement('span', null, '权重'), React.createElement('span', null, '盈亏')),
        posRows.length === 0
          ? React.createElement('div', { key: 'e', className: 'tw-ad-empty' }, missText('持仓'))
          : React.createElement('div', { key: 'l', className: 'tw-ad-rp-list' },
              ...posRows.map((p) => {
                const pctText = pnlPctOf(p.price ?? null, p.cost) ?? '—'
                const over = p.weight !== null && perStockSaved !== null && p.weight * 100 > perStockSaved
                return React.createElement('div', {
                  key: p.secid, className: 'tw-ad-rp-row', role: 'button', tabIndex: 0, 'data-role': 'ad-rp-row', 'data-secid': p.secid,
                  onClick: () => setPicked(p.secid),
                  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPicked(p.secid) } },
                },
                React.createElement('div', { className: 'tw-ad-rp-n' },
                  React.createElement('span', { className: 'a', title: p.name }, p.name),
                  React.createElement('span', { className: 'b' }, codeOf(p.secid))),
                React.createElement('div', { className: `tw-ad-rp-w${over ? ' over' : ''}`, title: over ? `权重 ${weightTextOf(p.weight)} 超单票上限 ${perStockSaved}%` : `权重 = 市值 / 总资产` }, weightTextOf(p.weight)),
                React.createElement('div', { className: `tw-ad-rp-p is-${pnlToneOf(p.pnl)}`, title: `成本 ${numText(p.cost, 3)}` }, pctText))
              })),
      ]
    : [
        React.createElement('div', { key: 'h', className: 'tw-ad-ord-head' },
          React.createElement('span', null, '委托'), React.createElement('span', null, '进度')),
        pending.length === 0
          ? React.createElement('div', { key: 'e', className: 'tw-ad-empty' }, '—（当前无挂单）')
          : React.createElement('div', { key: 'l', className: 'tw-ad-ord-list' },
              ...pending.map((o) => {
                const ratio = orderProgressOf(o)
                return React.createElement('div', { key: o.id, className: 'tw-ad-ord', 'data-role': 'ad-ord-row' },
                  React.createElement('div', { className: 'tw-ad-ord-top' },
                    React.createElement('span', { className: `tw-ad-ord-side is-${o.side}` }, o.side === 'buy' ? 'BUY' : 'SELL'),
                    React.createElement('span', { className: 'tw-ad-ord-name', title: o.name }, o.name),
                    React.createElement('span', { className: 'tw-ad-ord-st' }, '待成交')),
                  React.createElement('div', { className: 'tw-ad-ord-sub' },
                    React.createElement('span', null, `限价 ${numText(o.price, 2)}`),
                    React.createElement('span', null, `数量 ${groupOf(o.shares)}`),
                    React.createElement('span', null, `已成 ${groupOf(o.filledShares ?? 0)}`),
                    React.createElement('span', null, shClockText(o.decidedAt).slice(0, 5))),
                  React.createElement('div', { className: 'tw-ad-ord-prog' }, React.createElement('i', { style: { transform: `scaleX(${ratio})` } })))
              })),
      ]

  const panelCard = React.createElement('section', { className: 'tw-ad-card tw-ad-panel', 'data-role': 'ad-panel' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('div', { className: 'tw-ad-ptabs', role: 'tablist' },
        React.createElement('button', {
          role: 'tab', 'aria-selected': panelTab === 'pos', className: `tw-ad-pt${panelTab === 'pos' ? ' on' : ''}`,
          'data-role': 'ad-tab-pos', onClick: () => setPanelTab('pos'),
        }, '持仓 ', React.createElement('em', null, String(posRows.length))),
        React.createElement('button', {
          role: 'tab', 'aria-selected': panelTab === 'ord', className: `tw-ad-pt${panelTab === 'ord' ? ' on' : ''}`,
          'data-role': 'ad-tab-ord', onClick: () => setPanelTab('ord'),
        }, '挂单 ', React.createElement('em', null, String(pending.length)))),
      React.createElement('span', { className: 'tw-ad-sp' }),
      perStockSaved === null
        ? null
        : React.createElement('span', { className: 'tw-ad-panel-hint', 'data-role': 'ad-cap-hint', title: '单票上限（已保存约束）' }, `权重 / 上限 ${numText(perStockSaved, 0)}%`)),
    ...panelPanes)

  // ── 右栏 · Agent 绩效（四格 + 净值 sparkline）──
  const pf = desk?.performance
  const perfCells = perfCellsOf({
    runsCount: pf?.runsCount ?? null,
    hitRate: pf?.hitRate ?? null,
    maxDrawdown: pf?.maxDrawdown ?? null,
    excessPct: pf?.excessPct ?? null,
  })
  // AUDIT-CLIENT-PERF P2-3：净值 sparkline 只随 equity 数组引用变化重算
  const spark = React.useMemo(() => sparkOf(state?.state.equity ?? []), [state?.state.equity])
  const dailyCalendar = React.useMemo(() => dailyReturnCalendarOf(state?.state.equity ?? [], Date.now()), [state?.state.equity])
  const [sparkRef, sparkW] = useBoxWidth(320, 120)
  const perfCard = React.createElement('section', { className: 'tw-ad-card tw-ad-perf', 'data-role': 'ad-perf' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('h2', null, 'Agent 绩效'),
      React.createElement('span', { className: 'tw-ad-sp' }),
      React.createElement('span', { className: 'tw-ad-hint-2' }, '近 20 交易日')),
    pf === undefined
      ? React.createElement('div', { className: 'tw-ad-empty' }, missText('Agent 绩效'))
      : [
          React.createElement('div', { key: 'g', className: 'tw-ad-perf-row', 'data-role': 'ad-perf-row' },
            ...perfCells.map((c) => React.createElement('div', { key: c.key, title: c.title },
              React.createElement('span', null, c.label),
              React.createElement('b', null, c.value)))),
          React.createElement('div', { key: 'goal', className: 'tw-ad-perf-goal', 'data-role': 'ad-perf-goal' },
            `目标 月度 ≥+${pf.targetMonthPct ?? 1.5}% / 年度 ≥+${pf.targetYearPct ?? 18}% · 本月 ${pf.monthPct == null ? '—' : `${pf.monthPct >= 0 ? '+' : ''}${pf.monthPct.toFixed(2)}%`} · 本年 ${pf.yearPct == null ? '—' : `${pf.yearPct >= 0 ? '+' : ''}${pf.yearPct.toFixed(2)}%`}`),
          spark.has
            ? React.createElement('div', { key: 's', className: 'tw-ad-spark', ref: sparkRef, 'data-role': 'ad-spark' },
                React.createElement(Sparkline, {
                  points: spark.points, width: sparkW, height: 40, up: spark.up,
                  upColor: 'var(--tw-up)', downColor: 'var(--tw-down)',
                }))
            : React.createElement('div', { key: 's', className: 'tw-ad-spark-miss', 'data-role': 'ad-spark-miss', title: '净值点不足 2 个，画不出曲线' }, '—（样本不足）'),
        ])

  const dailyCard = React.createElement('section', { className: 'tw-ad-card tw-ad-daily', 'data-role': 'ad-daily' },
    React.createElement('div', { className: 'tw-ad-card-head' },
      React.createElement('h2', null, '每日收益'),
      React.createElement('span', { className: 'tw-ad-sp' }),
      React.createElement('span', { className: 'tw-ad-daily-month' }, dailyCalendar.monthLabel)),
    React.createElement('div', { className: 'tw-ad-daily-wrap' },
      React.createElement('div', { className: 'tw-ad-daily-grid tw-ad-daily-head' },
        React.createElement('span', null, ''),
        ...['一', '二', '三', '四', '五'].map((d) => React.createElement('span', { key: d }, d))),
      ...dailyCalendar.weeks.map((w) => React.createElement('div', { key: w.label, className: 'tw-ad-daily-grid', 'data-week': w.label },
        React.createElement('span', { className: 'tw-ad-daily-week' }, w.label),
        ...w.cells.map((c, i) => {
          const tone = c.tone === 'up' ? 'var(--tw-up)' : c.tone === 'down' ? 'var(--tw-down)' : c.tone === 'flat' ? 'var(--tw-flat)' : 'transparent'
          const bg = c.level === 0 ? 'transparent' : `color-mix(in srgb, ${tone} ${c.level * 20}%, transparent)`
          return React.createElement('div', {
            key: `${w.label}-${i}`,
            className: `tw-ad-daycell${c.day === null ? ' is-out' : ''}${c.tone === 'up' ? ' is-up' : c.tone === 'down' ? ' is-down' : ''}${c.level > 0 ? ` l${c.level}` : ''}`,
            title: c.title,
            'data-role': 'ad-daycell',
            style: { background: bg, borderColor: c.level === 0 ? 'transparent' : `color-mix(in srgb, ${tone} 32%, transparent)` },
          },
          c.date === null ? null : React.createElement('b', null, String(c.date)),
          c.pct === null ? null : React.createElement('span', { className: 'tw-ad-daypct' }, `${c.pct >= 0 ? '+' : ''}${c.pct.toFixed(1)}`))
        }))),
      dailyCalendar.days === 0
        ? React.createElement('div', { className: 'tw-ad-daily-empty' }, '—（本月暂无净值点）')
        : null))
  // ── 底部状态条（28px）：行情源 / 决策引擎 / T / 决策周期 / 约束版本 / 风控 ──
  // AUDIT-CLIENT-PERF P2-3：状态条里的 blockedTodayOf 要扫全部 runs/orders，整块只随回包/设置/周期重算
  const statusFacts = React.useMemo(() => statusFactsOf({
    feed: null,
    model: state?.state.model?.model ?? settings?.model?.model ?? null,
    modelProvider: state?.state.model?.provider ?? null,
    temperature: null,
    times: settings?.times ?? [],
    intervalSec: intervalSec,
    constraintVersion: null,
    blockedToday: blockedTodayOf(state?.state.orders ?? [], state?.state.runs ?? [], acct?.day ?? null),
  }), [state, settings, intervalSec, acct?.day])
  // 决策周期是唯一可写项：渲染成 300/600/1200/1800/3600 的 <select>（其余项只读）
  const statusItem = (f: (typeof statusFacts)[number], withDot: boolean): React.ReactElement =>
    React.createElement('span', { key: f.key, className: 'tw-ad-sb-item', 'data-fact': f.key, title: f.title ?? undefined },
      ...(withDot ? [React.createElement('i', { key: 'dot', className: `tw-ad-sb-dot${f.value === '—' ? ' is-na' : ''}` })] : []),
      f.label, ' ',
      f.key === 'engine' && engineOptions.length > 0
        ? React.createElement('select', {
            key: 'engine', className: 'tw-ad-sb-select', 'data-role': 'ad-engine', 'aria-label': '决策引擎模型',
            value: engineProvider === null || engineModel === null ? '' : `${engineProvider}\u0000${engineModel}`,
            disabled: saving || engineSaving,
            title: engineError ?? engineSaved ?? (modelCatalog?.error ?? undefined),
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) => submitEngine(e.target.value),
          }, ...engineOptions.map((o) => React.createElement('option', { key: `${o.provider}\u0000${o.model}`, value: `${o.provider}\u0000${o.model}` }, o.label)))
        : f.key === 'cycle'
        ? React.createElement('select', {
            key: 'interval', className: 'tw-ad-sb-select', 'data-role': 'ad-interval', 'aria-label': '决策周期（秒）',
            value: String(intervalSec), disabled: saving,
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) => submitInterval(Number(e.target.value)),
          }, ...INTERVAL_OPTIONS.map((s) => React.createElement('option', { key: s, value: String(s) }, `${s}s`)))
        : React.createElement('b', { key: 'v' }, f.value))
  const statusBar = React.createElement('footer', { className: 'tw-ad-sbar', 'data-role': 'ad-sbar' },
    ...statusFacts.flatMap((f, i) => (i === 0
      ? [statusItem(f, true)]
      : [
          React.createElement('span', { key: `${f.key}-sep`, className: 'tw-ad-sb-sep' }),
          statusItem(f, false),
        ])))

  return React.createElement('div', { className: 'tw-ad-root', 'data-role': 'prism-agentdesk', ref: pageRef },
    topbar,
    React.createElement('div', { className: 'tw-ad-board' },
      React.createElement('div', { className: 'tw-ad-col tw-ad-col-human' },
        React.createElement('div', { className: 'tw-ad-banner' },
          React.createElement('svg', { ...LOGO_PROPS, className: 'tw-ad-lock' },
            React.createElement('rect', { x: 4, y: 10.5, width: 16, height: 10, rx: 2 }),
            React.createElement('path', { d: 'M8 10.5V7a4 4 0 1 1 8 0v3.5' })),
          React.createElement('span', null, '约束与持仓由人类设定，Agent 只执行')),
        human),
      React.createElement('div', { className: 'tw-ad-col' }, state === null ? React.createElement(Skeleton, { lines: 3, height: 40 }) : detailCard, state === null ? null : feedCard),
      React.createElement('div', { className: 'tw-ad-col' }, state === null ? React.createElement(Skeleton, { lines: 2, height: 40 }) : acctCard, state === null ? null : panelCard, state === null ? null : perfCard, state === null ? null : dailyCard)),
    statusBar,
    menuFor === null ? null : React.createElement('button', { className: 'tw-ad-scrim', 'aria-label': '关闭菜单', onClick: () => setMenuFor(null) }),
    adding
      ? React.createElement(Modal, { title: '添加持仓', onClose: () => setAdding(false) },
          React.createElement(Field, { label: '代码' }, React.createElement('input', { placeholder: '510300', 'aria-label': '代码', value: draft.code, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, code: e.target.value }) })),
          React.createElement(Field, { label: '股数' }, React.createElement('input', { type: 'number', 'aria-label': '股数', value: draft.shares, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, shares: e.target.value }) })),
          React.createElement(Field, { label: '成本价' }, React.createElement('input', { type: 'number', 'aria-label': '成本价', value: draft.cost, onChange: (e: React.ChangeEvent<HTMLInputElement>) => setDraft({ ...draft, cost: e.target.value }) })),
          React.createElement('button', { className: 'tw-ad-primary', onClick: submitAdd, disabled: saving }, saving ? '保存中…' : '添加'))
      : null,
    confirmDel === null
      ? null
      : React.createElement(Modal, { title: '移除持仓', onClose: () => setConfirmDel(null) },
          React.createElement('div', { className: 'tw-ad-empty' }, '确认移除该持仓？'),
          React.createElement('button', { className: 'tw-ad-primary', onClick: () => removePos(confirmDel), disabled: saving }, saving ? '保存中…' : '确认移除')),
    React.createElement(FactorDrawer, {
      open: factorOpen,
      rows: factorRows,
      error: factorErr,
      loading: false,
      cols: factorCols,
      onToggle: (key: string) => setFactorCols((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next }),
      onClose: () => setFactorOpen(false),
    }),
    autoTOpen
      ? React.createElement(AutoTModal, {
          autoT,
          rows: autoTRows,
          draft: autoTEffective,
          saved: autoTSaved,
          saving: autoTSaving,
          error: autoTErr,
          redUp,
          onToggle: toggleAutoT,
          onMinimize: minimizeAutoT,
          onClose: closeAutoT,
        })
      : null,
    autoTMin && !autoTOpen
      ? React.createElement('button', {
          type: 'button', className: 'tw-ad-autot-pill', 'data-role': 'ad-autot-pill',
          title: '展开自动做T', 'aria-label': '展开自动做T弹窗', onClick: openAutoT,
        }, autoTPillTextOf(autoT))
      : null)
}
