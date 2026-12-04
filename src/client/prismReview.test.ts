import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewDiffOf } from './prismReview.ts'

test('复盘演进 diff：标出新增/删除行并保留上下文', () => {
  const d = reviewDiffOf('规则A\n旧规则B\n规则C', '规则A\n新规则B\n规则C')
  assert.equal(d.added, 1)
  assert.equal(d.removed, 1)
  assert.equal(d.lines.some((x) => x.kind === 'del' && x.text === '旧规则B'), true)
  assert.equal(d.lines.some((x) => x.kind === 'add' && x.text === '新规则B'), true)
  assert.equal(d.lines.some((x) => x.kind === 'ctx' && x.text === '规则A'), true)
})

test('复盘演进 diff：相同文本不产生变更行', () => {
  const d = reviewDiffOf('同一行\n第二行', '同一行\n第二行')
  assert.equal(d.added, 0)
  assert.equal(d.removed, 0)
  assert.equal(d.lines.length, 0)
})
