/**
 * 资金单源 + reconcileFlows 幂等（v0.267.0）
 *
 * 口径：
 *   · `account.capital` 是唯一累计投入资本；`capitalLimit` 只是兼容展示别名（同值）；
 *   · GET 不得用 `settings.capital` 覆盖账户真实值；
 *   · reconcileFlows 默认**只读预览**，`confirm:true` 才执行；按 CASH 流水 id 记已应用，
 *     重复调用（含重启后）不得二次修改 capital/dayStartEquity。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { DataStore } from './store.ts'
import { PrismStore } from './prismStore.ts'
import { PrismTradingStore, applyCashFlows, previewCashFlows, reconcileCapitalOnWrite, withCapitalSingleSource } from './prismAccount.ts'
import { makePrismRoutes } from './prismRoutes.ts'
import { appendPrismLedger } from './prismDeskWrite.ts'
import type { PrismAccount } from '../shared/prism.ts'

const fakeData = (): DataStore => ({
  portData: () => ({ groups: [], items: [] }),
  watchData: () => ({ groups: [], items: [] }),
  ledgerEntries: () => [],
} as unknown as DataStore)

const quotes = async (): Promise<Record<string, { name: string; price: number; prev: number }>> => ({})

const call = async (store: PrismStore, trading: PrismTradingStore, method: 'GET' | 'POST', body?: unknown): Promise<Record<string, any>> => {
  const route = makePrismRoutes({ store, trading, data: fakeData(), get: () => undefined, quotes: quotes as never }).find((r) => r.path === '/tradewatcher/prism')
  let text = ''
  const res = { setHeader: () => undefined, end: (s: string) => { text = s }, statusCode: 200 } as unknown as ServerResponse
  const req = method === 'GET'
    ? ({ method } as IncomingMessage)
    : ({ method, [Symbol.asyncIterator]: async function* () { yield Buffer.from(JSON.stringify(body)) } } as unknown as IncomingMessage)
  await route?.handler(req, res)
  return JSON.parse(text) as Record<string, any>
}

const accountOf = (over: Partial<PrismAccount> = {}): PrismAccount => ({
  day: '2026-12-01', capital: 1_500_000, capitalLimit: 1_500_000, cash: 1_500_000,
  realized: 0, dayStartEquity: 1_500_000, positions: [], copiedAt: null, copyLogs: [], ...over,
})

const cashRow = (id: string, ts: number, before: number, after: number): { id: string; ts: number; kind: 'manual-adjust'; op: 'update'; secid: 'CASH'; before: { qty: number; cost: number }; after: { qty: number; cost: number }; note: string } =>
  ({ id, ts, kind: 'manual-adjust', op: 'update', secid: 'CASH', before: { qty: before, cost: 1 }, after: { qty: after, cost: 1 }, note: `现金 ${before} → ${after}` })

test('① 单源：capital 优先、capitalLimit 只做同值别名；旧调用只改 capitalLimit 视为改资本', () => {
  const legacy = { capital: 1_900_000, capitalLimit: 1_500_000 } as PrismAccount
  assert.equal(withCapitalSingleSource(legacy).capitalLimit, 1_900_000, 'capitalLimit 必须跟 capital 同值')
  const missing = { capitalLimit: 800_000 } as PrismAccount
  assert.equal(withCapitalSingleSource(missing).capital, 800_000, '缺 capital ⇒ 用 capitalLimit 补齐')
  // 旧调用（只改 capitalLimit、不动 capital）按改资本处理
  const prev = accountOf()
  const next = reconcileCapitalOnWrite(prev, { ...prev, capitalLimit: 2_000_000 })
  assert.equal(next.capital, 2_000_000)
  assert.equal(next.capitalLimit, 2_000_000)
  // 新调用（改 capital）覆盖 capitalLimit
  const next2 = reconcileCapitalOnWrite(prev, { ...prev, capital: 1_800_000, capitalLimit: 1_500_000 })
  assert.equal(next2.capitalLimit, 1_800_000)
})

test('② GET 不再用 settings.capital 覆盖账户真实值', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-get-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    // settings 写着 200 万（历史遗留），账户真实资本 150 万
    await store.saveCapital(2_000_000)
    await trading.saveAccount(accountOf({ cashFlowApplied: [] }), { explicitReset: true })
    const got = await call(store, trading, 'GET')
    assert.equal(got['state']['settings']['capital'], 2_000_000)
    assert.equal(got['state']['account']['capital'], 1_500_000, '账户真实值不能被 settings.capital 覆盖')
    assert.equal(got['state']['account']['capitalLimit'], 1_500_000, 'capitalLimit 与 capital 同值')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('③ reconcileFlows 默认只读预览：给差异 + 应用状态，不写账本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-preview-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    await trading.saveAccount(accountOf({ cashFlowApplied: [] }), { explicitReset: true })
    const now = Date.now()
    appendPrismLedger(dir, cashRow('c1', now - 86_400_000, 1_500_000, 1_600_000)) // 昨日 +10 万
    appendPrismLedger(dir, cashRow('c2', now, 1_600_000, 1_750_000))              // 今日 +15 万
    const accountFile = join(dir, 'prism-account.json')
    const beforeBytes = await readFile(accountFile, 'utf8')
    const res = await call(store, trading, 'POST', { action: 'reconcileFlows' })
    assert.equal(res['ok'], true)
    assert.equal(res['preview'], true, '默认必须是只读预览')
    assert.equal(res['flowTotal'], 250_000)
    assert.equal(res['flowToday'], 150_000)
    assert.deepEqual(res['applied'], { count: 0, total: 0 })
    assert.equal(res['pending']['count'], 2)
    assert.equal(await readFile(accountFile, 'utf8'), beforeBytes, '预览不得写账户文件')
    assert.equal(trading.account().capital, 1_500_000)
    assert.equal(trading.account().dayStartEquity, 1_500_000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('④ reconcileFlows confirm 只应用一次：重复调用/重启后都不得二次校正', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-confirm-'))
  try {
    let store = new PrismStore(dir); let trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    await trading.saveAccount(accountOf({ cashFlowApplied: [] }), { explicitReset: true })
    const now = Date.now()
    appendPrismLedger(dir, cashRow('c1', now - 86_400_000, 1_500_000, 1_600_000))
    appendPrismLedger(dir, cashRow('c2', now, 1_600_000, 1_750_000))
    const first = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true })
    assert.equal(first['preview'], false)
    assert.equal(first['appliedNow'], 2)
    assert.equal(first['account']['capital'], 1_750_000)
    assert.equal(first['account']['capitalLimit'], 1_750_000, 'capitalLimit 必须同步')
    assert.equal(first['account']['dayStartEquity'], 1_650_000, '当日基准只加今日流入')
    assert.deepEqual(first['account']['cashFlowApplied'], ['c1', 'c2'])
    const again = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true })
    assert.equal(again['appliedNow'], 0)
    assert.equal(again['flowTotal'], 0)
    assert.equal(again['account']['capital'], 1_750_000, '重复 confirm 不得再加一次')
    assert.equal(again['account']['dayStartEquity'], 1_650_000)
    // 进程重启后再 confirm 一次：幂等账在账户里，仍然不动
    store = new PrismStore(dir); trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    const afterRestart = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true })
    assert.equal(afterRestart['appliedNow'], 0)
    assert.equal(afterRestart['account']['capital'], 1_750_000)
    assert.equal(afterRestart['account']['dayStartEquity'], 1_650_000)
    assert.deepEqual(afterRestart['account']['cashFlowApplied'], ['c1', 'c2'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑤ 现金编辑已同步资本 ⇒ 它的 CASH 流水被记为已应用，reconcile 不会二次算', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-cash-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    await trading.saveAccount(accountOf(), { explicitReset: true })
    const cashRes = await call(store, trading, 'POST', { action: 'cash', cash: 1_700_000 })
    assert.equal(cashRes['ok'], true)
    assert.equal(cashRes['account']['cash'], 1_700_000)
    assert.equal(cashRes['account']['capital'], 1_700_000, '现金差 +20 万同步资本')
    assert.equal(cashRes['account']['capitalLimit'], 1_700_000)
    assert.equal(cashRes['account']['dayStartEquity'], 1_700_000)
    assert.deepEqual(cashRes['account']['cashFlowApplied'].length, 1, '本次现金流水必须记为已应用')
    const reconcile = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true })
    assert.equal(reconcile['appliedNow'], 0, '已落账的现金流水不得被 reconcile 再算一次')
    assert.equal(reconcile['flowTotal'], 0)
    assert.equal(reconcile['account']['capital'], 1_700_000)
    assert.equal(reconcile['account']['dayStartEquity'], 1_700_000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑥ 旧流水没有 id：用内容指纹做稳定幂等键（同一条只应用一次）', async () => {
  const entries = [
    { secid: 'CASH', ts: 1_000, before: { qty: 100 }, after: { qty: 150 } },
    { secid: 'CASH', ts: 1_000, before: { qty: 100 }, after: { qty: 150 } },
    { secid: '1.600519', ts: 1_000, before: { qty: 0 }, after: { qty: 100 } },
  ]
  const preview = previewCashFlows(entries, [], '2026-12-01')
  assert.equal(preview.pendingRows.length, 2)
  assert.equal(preview.total, 100)
  assert.equal(preview.pendingRows[0]?.id, 'legacy:1000:100:150')
  const applied = applyCashFlows(accountOf(), preview, Date.parse('2026-12-01T10:00:00+08:00'))
  assert.equal(applied.account.capital, 1_500_100)
  assert.deepEqual(applied.account.cashFlowApplied, ['legacy:1000:100:150'])
  const second = previewCashFlows(entries, applied.account.cashFlowApplied ?? [], '2026-12-01')
  assert.equal(second.pendingRows.length, 0, '同一指纹不得再次进入待应用')
  assert.equal(applyCashFlows(applied.account, second).applied, 0)
})

test('⑦ capital 动作以 capital 为差额基准，capitalLimit/settings 同步', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-cap-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    // 账户真实资本 180 万（cash 也 180 万），capitalLimit 是旧值 150 万
    await trading.saveAccount(accountOf({ capital: 1_800_000, capitalLimit: 1_800_000, cash: 1_800_000, dayStartEquity: 1_800_000 }), { explicitReset: true })
    const res = await call(store, trading, 'POST', { action: 'capital', capitalLimit: 2_000_000 })
    assert.equal(res['account']['capital'], 2_000_000)
    assert.equal(res['account']['capitalLimit'], 2_000_000)
    assert.equal(res['account']['cash'], 2_000_000, '差额按 capital(180万) 算 ⇒ +20 万')
    assert.equal(res['account']['dayStartEquity'], 2_000_000)
    assert.equal(res['settings']['capital'], 2_000_000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑧ 旧账本无 cashFlowApplied：默认不重算历史，显式 includeLegacy 才迁移', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-legacy-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    await trading.saveAccount(accountOf(), { explicitReset: true })
    appendPrismLedger(dir, cashRow('old1', Date.now() - 86_400_000, 1_500_000, 1_600_000))
    const preview = await call(store, trading, 'POST', { action: 'reconcileFlows' })
    assert.equal(preview['legacy'], true)
    assert.equal(preview['pending']['count'], 0, '旧账本默认把历史 CASH 视为已应用')
    assert.equal(trading.account().capital, 1_500_000)
    const refused = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true })
    assert.equal(refused['ok'], false)
    assert.equal(trading.account().capital, 1_500_000)
    const migrated = await call(store, trading, 'POST', { action: 'reconcileFlows', confirm: true, includeLegacy: true })
    assert.equal(migrated['ok'], true)
    assert.equal(migrated['appliedNow'], 1)
    assert.equal(trading.account().capital, 1_600_000)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('⑨ 旧账本首次现金编辑：历史 CASH 一并记为已应用，后续 reconcile 不再重复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prismcf-cash-legacy-'))
  try {
    const store = new PrismStore(dir); const trading = new PrismTradingStore(dir)
    await store.init(); await trading.init()
    await trading.saveAccount(accountOf(), { explicitReset: true })
    appendPrismLedger(dir, cashRow('old1', Date.now() - 86_400_000, 1_500_000, 1_600_000))
    const res = await call(store, trading, 'POST', { action: 'cash', cash: 1_550_000 })
    assert.equal(res['ok'], true)
    assert.ok((trading.account().cashFlowApplied ?? []).includes('old1'), '历史 CASH 必须被标记，不能被后续 reconcile 重算')
    const preview = await call(store, trading, 'POST', { action: 'reconcileFlows' })
    assert.equal(preview['legacy'], false)
    assert.equal(preview['pending']['count'], 0)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
