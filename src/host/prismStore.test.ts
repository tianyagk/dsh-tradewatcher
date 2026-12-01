import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PrismStore } from './prismStore.ts'
import { PRISM_DEFAULT_SKELETON, PRISM_DEFAULT_TIMES, PRISM_RUNS_KEEP, type PrismRun } from '../shared/prism.ts'

/** 最小可用 run：仅测试窗口/归档行为，不关心分析正文 */
const runAt = (startedAt: number, extra: Partial<PrismRun> = {}): PrismRun => ({
  slot: 'manual',
  day: '2026-12-01',
  at: new Date(startedAt).toISOString(),
  reports: [{ role: '技术面', text: '初始', error: null }],
  startedAt,
  finishedAt: startedAt,
  analyses: [{ key: 'a-macro', label: '技术面', text: '初始', error: null }],
  summary: '初始汇总',
  decision: { limits: { singlePct: null, totalPct: null, note: null }, orders: [], cancel: [], rejects: [], parseError: null },
  error: null,
  ...extra,
})

test('④ 骨架：首次打开写默认值；可读写', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-store-'))
  try {
    const store = new PrismStore(dir)
    await store.init()
    assert.equal(store.skeleton(), PRISM_DEFAULT_SKELETON)
    const disk = await readFile(join(dir, 'prism-skeleton.md'), 'utf8')
    assert.equal(disk, PRISM_DEFAULT_SKELETON, '首次打开必须落盘默认骨架')
    await store.saveSkeleton('自定义骨架\n第二行')
    const again = new PrismStore(dir)
    await again.init()
    assert.equal(again.skeleton(), '自定义骨架\n第二行', '重启后读到用户编辑的骨架')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('③ 时点：默认四个、可增删、水位落盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-store2-'))
  try {
    const store = new PrismStore(dir)
    await store.init()
    assert.deepEqual(store.settings().times, [...PRISM_DEFAULT_TIMES])
    const saved = await store.saveTimes(['09:35', '10:00', '14:40'])
    assert.deepEqual(saved.times, ['09:35', '10:00', '14:40'])
    await store.markFired('2026-10-22', '09:35')
    const again = new PrismStore(dir)
    await again.init()
    assert.deepEqual(again.settings().times, ['09:35', '10:00', '14:40'])
    assert.deepEqual(again.settings().lastFired['2026-10-22'], ['09:35'], '水位必须跨重启保留')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑤ 归档：初始快照入档 → replaceRun 按 startedAt 换成最终版本（只有一条）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-store-archive-'))
  try {
    const store = new PrismStore(dir)
    await store.init()
    // ① 塞满 20 条窗口，再保存本轮初始快照（pipeline.saveRun 的时机）
    for (let i = 0; i < PRISM_RUNS_KEEP; i += 1) await store.saveRun(runAt(1_000 + i))
    const targetStart = 900_000
    const initial = runAt(targetStart, { summary: '初始汇总' })
    await store.saveRun(initial)
    // ② 继续写入 20 条 ⇒ 初始快照被挤出窗口、归档
    for (let i = 0; i < PRISM_RUNS_KEEP; i += 1) await store.saveRun(runAt(2_000 + i))
    assert.equal(store.runs().some((r) => r.startedAt === targetStart), false, '初始快照必须已被挤出窗口')
    const archiveFile = join(dir, 'prism-runs-archive.jsonl')
    const before = (await readFile(archiveFile, 'utf8')).split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as PrismRun)
    const initialInArchive = before.filter((r) => r.startedAt === targetStart)
    assert.equal(initialInArchive.length, 1, '初始快照应已入档')
    assert.equal(initialInArchive[0]?.placement, undefined, '入档的初始快照还没有 placement')

    // ③ 路由完成闸门/落单后 replaceRun：最终版本必须替换归档里那一条
    const final = runAt(targetStart, {
      summary: '最终汇总',
      placement: { placed: 1, skipped: 1, rejects: [{ secid: '1.600519', reason: '去重' }] },
      drawdown: {
        dailyPct: -1.2, cumulativePct: -2.3, peak: 1_000, triggered: true,
        dailyTriggered: false, cumulativeTriggered: true, targetTotalPct: 95,
        cashMinPct: 5, freezeRound: true, status: '已拒新买单', n: 3, reason: '累计回撤', at: targetStart,
      },
      decision: {
        limits: { singlePct: null, totalPct: null, note: null },
        orders: [],
        cancel: [],
        rejects: [{ secid: '1.600519', side: 'buy', price: 10, shares: 100, reason: '闸门拒绝' }],
        parseError: null,
      },
      error: '最终错误',
    })
    await store.replaceRun(final)

    const after = (await readFile(archiveFile, 'utf8')).split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as PrismRun)
    const finalInArchive = after.filter((r) => r.startedAt === targetStart)
    assert.equal(finalInArchive.length, 1, '归档同一 startedAt 只允许一条（初始版本被替换，不是追加）')
    assert.equal(finalInArchive[0]?.summary, '最终汇总')
    assert.deepEqual(finalInArchive[0]?.placement, final.placement)
    assert.deepEqual(finalInArchive[0]?.drawdown, final.drawdown)
    assert.deepEqual(finalInArchive[0]?.decision?.rejects, final.decision?.rejects)
    assert.equal(finalInArchive[0]?.error, '最终错误')
    // 其它历史 run 不能被误删（不是「整份重写只剩一条」）
    assert.equal(after.some((r) => r.startedAt === 1_000), true, '更早的历史归档必须保留')
    // 归档读取侧同样只有一条最终版本
    const readBack = (await store.archivedRuns()).filter((r) => r.startedAt === targetStart)
    assert.equal(readBack.length, 1)
    assert.deepEqual(readBack[0]?.placement, final.placement)
    assert.equal(store.runs().some((r) => r.startedAt === targetStart), true, '最终版本同时留在 20 条实时窗口')

    // ④ 未入档的最终版本也直接 upsert（不必等窗口挤出）
    const directStart = 1_111_111
    await store.replaceRun(runAt(directStart, { summary: '直接最终版' }))
    const direct = (await store.archivedRuns()).filter((r) => r.startedAt === directStart)
    assert.equal(direct.length, 1, 'replaceRun 必须把最终版 upsert 到归档')
    assert.equal(direct[0]?.summary, '直接最终版')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('⑥ 归档读取：坏行逐行跳过并留痕、同 startedAt 去重（后写为准）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'prism-store-archive2-'))
  const warnings: unknown[][] = []
  const originalWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const store = new PrismStore(dir)
    await store.init()
    const initial = runAt(500, { summary: '初始汇总' })
    const final = runAt(500, { summary: '最终汇总' })
    const other = runAt(700, { summary: '另一轮' })
    await writeFile(join(dir, 'prism-runs-archive.jsonl'), [
      JSON.stringify(initial),
      '{"slot": "manual", 这行是坏的',
      JSON.stringify(final),
      'null',
      JSON.stringify(other),
      '',
    ].join('\n'), 'utf8')

    const all = await store.archivedRuns()
    assert.equal(all.length, 2, '坏行跳过，不因一行坏丢光全部')
    assert.equal(all.find((r) => r.startedAt === 500)?.summary, '最终汇总', '同一 startedAt 以最后一条为准')
    assert.equal(all.find((r) => r.startedAt === 700)?.summary, '另一轮')
    assert.equal(warnings.length, 1, '坏行必须留痕（不是静默跳过）')
    assert.match(String(warnings[0]?.[0]), /2 行不可用/)
    assert.match(String(warnings[0]?.[0]), /2,4/, '留痕要带坏行行号，便于定位')

    // 整个文件都坏：只能返回空，但同样必须留痕
    await writeFile(join(dir, 'prism-runs-archive.jsonl'), '完全不是 JSONL\n', 'utf8')
    assert.deepEqual(await store.archivedRuns(), [])
    assert.equal(warnings.length, 2, '全坏也要留痕（不静默丢光）')
  } finally {
    console.warn = originalWarn
    await rm(dir, { recursive: true, force: true })
  }
})
