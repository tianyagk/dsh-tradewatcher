import assert from 'node:assert/strict'
import test from 'node:test'
import { PRISM_DECISION_RULES, PRISM_EVIDENCE_RULES, PRISM_FACTOR_LEGEND, PRISM_RULES_VERSION } from './prismDecisionRules.ts'

test('rules-v3：五个因子有释义且明确不是门槛', () => {
  assert.equal(PRISM_RULES_VERSION, 'rules-v3')
  for (const name of ['ADX14', 'BBW20', 'MFI14', 'OBV20', 'RVOL']) assert.ok(PRISM_FACTOR_LEGEND.includes(name), `缺 ${name} 释义`)
  assert.match(PRISM_FACTOR_LEGEND, /不在任何引擎门槛里/)
  assert.match(PRISM_FACTOR_LEGEND, /不得单独构成买入或卖出理由/)
  assert.match(PRISM_FACTOR_LEGEND, /ADX 上穿 25 所以走强/)
  assert.doesNotMatch(PRISM_FACTOR_LEGEND, /(ADX|MFI|BBW|OBV|RVOL)[^\n]{0,24}(≥|>|<|超过)\s*\d/)
})

test('rules-v3：证据规则包含反重复计票、冲突全序、因果三件套', () => {
  assert.match(PRISM_EVIDENCE_RULES, /四路一致.*只算 1 条证据/)
  assert.match(PRISM_EVIDENCE_RULES, /信息面.*唯一可以.*发起/)
  assert.match(PRISM_EVIDENCE_RULES, /机制 \+ 可观测中间量 \+ 若中间量反转/)
  assert.match(PRISM_EVIDENCE_RULES, /缺一层就是缺/)
  assert.ok(PRISM_DECISION_RULES.includes('【强制·自动做T】'))
})
