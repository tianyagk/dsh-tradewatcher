/**
 * 棱镜研判管线（批次 2）：4 路并行分析（技术面 / 外盘 / 大宗 / 信息面）+ 1 次汇总。
 * v0.220.0：技术面改为指数技术指标（量能/动量），新闻解读统一收口到信息面。
 *
 * 输入：真实持仓（只读，来自既有持仓核算）、`prism-skeleton.md`、金十 24h 新闻、
 * 本插件行情摘要（既有行情链，**不接新源**）。
 * 失败：该路留痕（`error`）并继续；**不自动重试**。结果落 `prism-runs.json`。
 */
import {
  PRISM_ANALYSIS_META,
  type PrismAnalysis,
  type PrismDecision,
  type PrismNewsItem,
  type PrismRun,
} from '../shared/prism.ts'
import type { PrismStore } from './prismStore.ts'
import { beijingIsoOf, dayOf } from './time.ts'
import { resolvePrismModel, streamText, type LlmStreamFace } from './prismLlm.ts'
import { parseDecisionDetailed } from './prismAccount.ts'
import { PRISM_DECISION_RULES, PRISM_DECISION_SCHEMA, PRISM_EVIDENCE_RULES, PRISM_FACTOR_LEGEND, PRISM_RULES_VERSION } from './prismDecisionRules.ts'
import { createHash } from 'node:crypto'
import { canonical } from './backup.ts'

export interface PrismInputs {
  positions: string
  quotes: string
  /** 账户快照：总资产/现金/持仓市值/仓位/可买额度/当日成交笔数/未成交挂单（数字+单位） */
  account: string
  news: PrismNewsItem[]
  skeleton: string
  /** 行业暴露 + 单票权重（P-10；无数据时说明，不猜行业） */
  exposure?: string
  /**
   * v0.214.0：【ETF 按产品合并】段落（同键 ETF = 同一条腿，名称列表 + 合计权重 + 合计市值）。
   * 自带标题，缺省 ⇒ 提示词里不出这一段（旧调用方行为不变）。
   */
  products?: string
  /** v0.220.0：【指数技术面】段落（中证1000/2000、沪深300、科创50、科创半导体ETF 的指标/量能/动量） */
  tech?: string
  /** v0.254.0：【因子表】持仓 + 自选的核心因子（日线 PIT + 现价） */
  factors?: string
  /** v0.221.0：【候选池】段落（持仓 + 自选；技术/动量/估值已算好，叙事状态由模型判断） */
  candidates?: string
  /** v0.221.2：【约束（用户配置，硬边界）】——与骨架冲突时以此为准 */
  limits?: string
  /** v0.241.0：【自动做T·可计划标的】 */
  autoT?: string
  /** P0-4：【本轮时点与节奏】周期/轮次/距收盘 */
  round?: string
  /** 组合目标（用户设定） */
  goal?: string
  /** 标的策略表（按类型给不同 playbook） */
  strategy?: string
  /** 目标仓位与缺口/现金拖累 */
  targetGap?: string
  /** 闸门复位后的再风险提示 */
  reRisk?: string
  /** P1-4：【上一轮决策与计划状态】 */
  plan?: string
  /** P1-7：【外盘与大宗】只读事实 */
  macro?: string
  /** 市场风格代理（宽基 vs 自选分组） */
  style?: string
  /** v0.226.0：【回撤闸门】引擎判定，模型必须看到 */
  drawdown?: string
}

export interface PrismPipelineDeps {
  get: (name: string) => unknown
  /** 页面配置的模型；缺省用 agentDefaultModel */
  model?: { provider: string; model: string } | null
  now?: () => number
  signal?: AbortSignal
}

export const ACCOUNT_PROMPT_FIELDS = ['总资产：', '现金：', '持仓市值：', '当前仓位占比：', '可买额度：', '当日已成交笔数：', '未成交挂单：'] as const

/** 决策自检：orders 为空必须给 note（否则"为什么不下单"只存在汇总里） */
export function decisionProblems(decision: PrismDecision | null): string[] {
  if (decision === null) return ['decision 为 null']
  const bad: string[] = []
  const note = decision.note ?? ''
  if (note.trim() === '') bad.push('note 为空')
  if (decision.orders.length === 0) {
    if (!/买|加仓|建仓/.test(note)) bad.push('orders=[] 但 note 未说明不买/不加仓')
    if (!/卖|减仓|清仓|止损/.test(note)) bad.push('orders=[] 但 note 未说明不卖/减仓/止损')
    if (decision.reasonCode === undefined || decision.reasonCode === null || decision.reasonCode === '') bad.push('orders=[] 但未给 reasonCode')
  }
  // P0-1：`totalPct === null` 是合法值（settings 未配置 maxPosPct ⇒ 引擎不按总仓裁剪），不再算空值
  if (decision.limits.singlePct === null) bad.push('limits 有空值')
  const targetIds = new Set((decision.targets ?? []).map((t) => t.secid))
  const missingTargets = [...new Set((decision.watchPlans ?? []).map((p) => p.secid).filter((secid) => !targetIds.has(secid)))]
  if (missingTargets.length > 0) bad.push(`watchPlans 缺少 targets：${missingTargets.join('、')}`)
  return bad
}

/** 构建注入的版本；测试直跑（无 esbuild define）回落 dev，禁止手写版本常量 */
export function prismCodeVersion(): string {
  try { return typeof __TW_VERSION__ === 'string' ? __TW_VERSION__ : 'dev' } catch { return 'dev' }
}

/** 骨架 + settings 参数（剔除运行时水位 lastFired / lastAutoAt）的全 sha256；改配置即变，跨日/跨轮不变 */
export function mandateHashOf(skeleton: string, settings: Record<string, unknown>): string {
  const params: Record<string, unknown> = {}
  // lastAutoAt 每跑完一轮都会变：它是运行水位，不是「授权参数」⇒ 不得掺进 mandateHash
  for (const [k, v] of Object.entries(settings)) if (k !== 'lastFired' && k !== 'lastAutoAt') params[k] = v
  return createHash('sha256').update(canonical({ skeleton, params })).digest('hex')
}

const compileInput = (inputs: PrismInputs, withNews = true): string => {
  // R-10：新闻按 24h 全量给（store 本身只保留 24h）；不静默截断
  const news = inputs.news.map((n) => `- ${n.time} ${n.text}`).join('\n') + (inputs.news.length === 0 ? '' : `\n—（共 ${inputs.news.length} 条，24h 全量）`)
  return [
    '【研判骨架】',
    inputs.skeleton.trim() || '—',
    ...(inputs.round !== undefined && inputs.round.trim() !== '' ? [inputs.round] : []),
    ...(inputs.goal !== undefined && inputs.goal.trim() !== '' ? [inputs.goal] : []),
    ...(inputs.strategy !== undefined && inputs.strategy.trim() !== '' ? [inputs.strategy] : []),
    ...(inputs.targetGap !== undefined && inputs.targetGap.trim() !== '' ? [inputs.targetGap] : []),
    ...(inputs.reRisk !== undefined && inputs.reRisk.trim() !== '' ? [inputs.reRisk] : []),
    ...(inputs.plan !== undefined && inputs.plan.trim() !== '' ? [inputs.plan] : []),
    ...(inputs.macro !== undefined && inputs.macro.trim() !== '' ? [inputs.macro] : []),
    ...(inputs.style !== undefined && inputs.style.trim() !== '' ? [inputs.style] : []),
    '【账户快照（模拟盘，唯一账户事实源；可买额度已由引擎扣最低现金留存/费用预留并按整手取整）】',
    inputs.account || '—（未取到账户快照）',
    ...(inputs.tech !== undefined && inputs.tech.trim() !== '' ? [inputs.tech] : []),
    ...(inputs.factors !== undefined && inputs.factors.trim() !== '' ? [inputs.factors] : []),
    PRISM_FACTOR_LEGEND,
    ...(inputs.candidates !== undefined && inputs.candidates.trim() !== '' ? [inputs.candidates] : []),
    ...(inputs.limits !== undefined && inputs.limits.trim() !== '' ? [inputs.limits] : []),
    ...(inputs.drawdown !== undefined && inputs.drawdown.trim() !== '' ? [inputs.drawdown] : []),
    '【真实账户持仓（只读参考 —— 禁止用于计算棱镜仓位/权重）】',
    inputs.positions || '—',
    // 同键 ETF 合并成一行：让模型看见「这两只是同一条腿」，不重复建仓
    ...(inputs.products !== undefined && inputs.products.trim() !== '' ? [inputs.products] : []),
    '【行业暴露（市值 ÷ 总资产；未穿透单列）】',
    inputs.exposure || '—（未取到行业归属）',
    '【行情摘要】',
    inputs.quotes || '—',
    '【金十快讯（24h）】',
    withNews ? (news || '—（24h 内没有取到新闻）') : '—（本段不解读新闻；新闻统一由信息面分析，见该段）',
  ].join('\n')
}

/** 4 路并行 + 1 汇总；任何一路失败只留痕 */
export async function runPrismAnalysis(
  store: PrismStore,
  slot: string,
  inputs: PrismInputs,
  deps: PrismPipelineDeps,
): Promise<PrismRun> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const resolved = resolvePrismModel(deps.get, deps.model)
  const base: PrismRun = {
    slot,
    day: dayOf(startedAt),
    at: beijingIsoOf(startedAt),
    reports: [],
    startedAt,
    finishedAt: null,
    analyses: PRISM_ANALYSIS_META.map((m) => ({ key: m.key, label: m.label, text: null, error: null })),
    summary: null,
    decision: null,
    error: null,
    codeVersion: prismCodeVersion(),
    promptVersion: PRISM_RULES_VERSION,
    rulesHash: createHash('sha256').update(PRISM_RULES_VERSION + '\n' + PRISM_DECISION_RULES + '\n' + PRISM_FACTOR_LEGEND + '\n' + PRISM_EVIDENCE_RULES).digest('hex').slice(0, 16),
    mandateHash: mandateHashOf(store.skeleton(), store.settings() as unknown as Record<string, unknown>),
  }
  if (resolved.llm === null || resolved.info.provider === null || resolved.info.model === null) {
    const run: PrismRun = {
      ...base,
      finishedAt: now(),
      error: resolved.info.error ?? '模型不可用',
      decision: null,
      analyses: base.analyses.map((a) => ({ ...a, error: resolved.info.error ?? '模型不可用' })),
    }
    await store.saveRun(run)
    return run
  }
  const llm = resolved.llm as LlmStreamFace
  const model = { provider: resolved.info.provider, model: resolved.info.model }
  const contextAll = compileInput(inputs)                    // 信息面：带新闻
  const contextNoNews = compileInput(inputs, false)          // 其余三路：不带新闻（新闻解读只出现在信息面）
  const analyses: PrismAnalysis[] = await Promise.all(
    PRISM_ANALYSIS_META.map(async (meta) => {
      const context = meta.key === 'info' ? contextAll : contextNoNews
      const result = await streamText(
        llm,
        model,
        [{
          role: 'user',
          content: `${context}\n\n【任务】${meta.prompt}`
            // 输出契约：统一三行摘要块，且每行必须带主语（否则决策流卡片只显示「均线：5812.32 低于…」这种无主语句子）
            + '\n【输出格式·必守】正文之后另起三行（不要加粗、不要编号）：'
            + '\n观察：<本段对象名>…（对象名必须写出来：技术面写指数名，外盘写资产名，大宗写品种名，信息面写事件名）'
            + '\n推理：<同一对象>…（说明依据与方向，不得只说结论）'
            + '\n结论：<同一对象>…（这一段自己的结论；不要写「降低风险暴露/只降一条腿」这类组合级动作，那属于汇总）',
        }],
        '你是严谨的市场研判助手。只依据给定材料，缺失就写 — 并给一句原因；不写免责声明。',
        deps.signal,
      )
      return { key: meta.key, label: meta.label, text: result.text, error: result.error }
    }),
  )
  const usable = analyses.filter((a) => a.text !== null)
  let summary: string | null = null
  let summaryError: string | null = null
  if (usable.length === 0) {
    summaryError = '四路分析都没有产出 ⇒ 汇总跳过'
  } else {
    const digest = usable.map((a) => `【${a.label}】\n${a.text}`).join('\n\n')
    const res = await streamText(
      llm,
      model,
      [{
        role: 'user',
        content: `${contextNoNews}\n\n${inputs.autoT !== undefined && inputs.autoT.trim() !== '' ? inputs.autoT + '\n\n' : ''}【四路结论】\n${digest}\n\n【任务】把四路结论汇总成 3 行：结论 / 分歧 / 盯什么；每行不超过 50 字，不要编号、不要加粗。` +
          '\n仓位上限一律「回显」【约束（用户配置，硬边界）】里的值：limits.singlePct = 单票上限、limits.totalPct = 最大总仓位（未设置 ⇒ 写 95，默认值），不得自行计算或改写；引擎按权威值裁剪。' +
          '\n【强制·因子表】技术面/波动/位置/动量一律以【因子表】的引擎值为准（前复权、已完成 bar）；不得自行从 K 线重算，缺数写 — + 原因；因子表不构成买卖建议，只作事实依据。' +
          '\n' + PRISM_EVIDENCE_RULES +
          '\n' + PRISM_DECISION_RULES + '\n' +
          '\n' + PRISM_DECISION_SCHEMA,
      }],
      '你是严谨的市场研判助手。只依据给定材料，缺失就写 — 并给一句原因；不写免责声明。',
      deps.signal,
    )
    summary = res.text
    summaryError = res.error
  }
  const parsed = parseDecisionDetailed(summary)
  const decision: PrismDecision | null = parsed.decision
    ?? (summary === null
      ? null
      : { limits: { singlePct: null, totalPct: null, note: null }, orders: [], cancel: [], rejects: [], parseError: parsed.parseError })
  /**
   * P0-8：解析失败/有委托或计划被丢弃时，**必须让 `run.error` 非空**——
   * 旧实现只把 `parseError` 藏在 `decision` 里，0 笔会被当成「模型没动作」，用户看不到解析失败。
   */
  const parseFailure = parsed.parseError ?? decision?.parseError ?? null
  const parseErrorText = parseFailure === null ? null : `决策解析失败：${parseFailure}`
  const run: PrismRun = {
    slot,
    day: dayOf(startedAt),
    at: beijingIsoOf(startedAt),
    reports: analyses.map((a) => ({ role: a.label, text: a.text, error: a.error })),
    startedAt,
    finishedAt: now(),
    analyses,
    summary,
    decision,
    error: summaryError ?? parseErrorText,
    ...(decision === null ? {} : { noteProblems: decisionProblems(decision) }),
    // R-23：不猜 token，只记录字符与调用次数
    usage: { inputChars: contextAll.length + contextNoNews.length * 3 + (summary?.length ?? 0), outputChars: analyses.reduce((n, a) => n + (a.text?.length ?? 0), 0) + (summary?.length ?? 0), calls: 5 },
    codeVersion: base.codeVersion,
    promptVersion: base.promptVersion,
    rulesHash: base.rulesHash,
    mandateHash: base.mandateHash,
  }
  await store.saveRun(run)
  return run
}
