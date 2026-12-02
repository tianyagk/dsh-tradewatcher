/**
 * v0.206.x 三个 UI/功能问题的回归断言：
 *   ① 左栏（人类列）可纵向滚动，持仓列表吃满剩余高度、footer 常驻；
 *   ② 右栏「持仓 / 挂单」两个 tab 有间距与点击区，374px 栏宽不换行；
 *   ③ 底条「决策周期」是 300/600/1200/1800/3600 的 <select>，默认 600s（v0.209.0 起真正驱动自动调度）。
 *
 * 只做静态对拍（仓库无 React 运行时）：CSS 解析数字 + 页面源码字符串；
 * 不写任何"看起来像"的演示值。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { intervalSecOf, statusFactsOf, INTERVAL_OPTIONS } from './prismDeskSide.ts'
import { PRISM_DEFAULT_INTERVAL_SEC } from '../shared/prism.ts'

const PAGE = readFileSync(new URL('./PrismPage.tsx', import.meta.url), 'utf8')
const CSS = readFileSync(new URL('./styles.ts', import.meta.url), 'utf8')

const blockOf = (selector: string): string => {
  const at = CSS.indexOf(`${selector}{`)
  assert.ok(at >= 0, `找不到样式块 ${selector}`)
  const end = CSS.indexOf('}', at)
  return CSS.slice(at, end + 1)
}

test('① 左栏：整列纵向滚动；持仓列表自然展开，footer 常驻', () => {
  const col = blockOf('.tw-ad-col')
  assert.match(col, /overflow-y:auto/, '列必须可纵向滚动（overflow-y:auto）')
  assert.ok(!/overflow:hidden/.test(col), '不得再用 overflow:hidden 裁掉持仓卡底部')
  const card = blockOf('.tw-ad-col-human .tw-ad-pos-card')
  assert.match(card, /flex:0 0 auto/)
  assert.match(card, /min-height:0/)
  const list = blockOf('.tw-ad-col-human .tw-ad-pos-list')
  assert.match(list, /flex:0 0 auto/)
  assert.match(list, /max-height:none/)
  assert.match(list, /overflow:visible/)
  assert.ok(!/max-height:46vh/.test(list), '桌面端不得再用 46vh 死高（8 行在 1700×1200 要能看到）')
  const foot = blockOf('.tw-ad-pos-foot')
  assert.match(foot, /flex:0 0 auto/, 'footer 不得被列表挤掉')
  // footer 在 JSX 里位于 posList 之后（同级），不在滚动容器内部
  const listAt = PAGE.indexOf('posList,')
  const footAt = PAGE.indexOf("'data-role': 'ad-pos-foot'")
  assert.ok(listAt > 0 && footAt > listAt, '「＋ 添加持仓 / 浮盈合计」必须在列表之后同级渲染')
  assert.match(PAGE, /className: 'tw-ad-card tw-ad-pos-card'/)
})

test('② 右栏 tab：gap ≥6px、每 tab padding ≥4px 10px 且不换行，374px 栏宽放得下', () => {
  const tabs = blockOf('.tw-ad-ptabs')
  const gap = Number(/gap:(\d+)px/.exec(tabs)?.[1])
  assert.ok(gap >= 6, `tab gap 必须 ≥6px（实际 ${gap}px）`)
  assert.match(tabs, /flex-wrap:nowrap/)
  const tab = blockOf('.tw-ad-pt')
  const pad = /padding:(\d+)px (\d+)px/.exec(tab)
  assert.ok(pad !== null, 'tab 必须有 padding')
  assert.ok(Number(pad[1]) >= 4 && Number(pad[2]) >= 10, `tab padding 必须 ≥4px 10px（实际 ${pad[0]}）`)
  const minW = Number(/min-width:(\d+)px/.exec(tab)?.[1])
  assert.ok(minW >= 64, `tab 最小宽度必须存在且合理（实际 ${minW}px）`)
  assert.match(tab, /white-space:nowrap/)
  assert.match(blockOf('.tw-ad-pt.on'), /inset 0 -2px 0 var\(--tw-accent\)/, '选中态必须有底线（不只靠颜色）')
  // 374px 栏宽：卡片左右各 1px 边框 + head 左右各 10px 内边距
  const inner = 374 - 2 - 20
  assert.ok(minW * 2 + gap + 2 * 2 + 2 <= inner, `两个 tab + gap 必须 ≤ ${inner}px（tab ${minW}×2 + gap ${gap}）`)
})

test('③ 决策周期下拉正好 5 个选项（300/600/1200/1800/3600）；缺失 / 非法值一律回 600', () => {
  assert.equal(PRISM_DEFAULT_INTERVAL_SEC, 600)
  assert.deepEqual([...INTERVAL_OPTIONS], [300, 600, 1200, 1800, 3600], '旧档 900 必须被替换')
  assert.equal(INTERVAL_OPTIONS.length, 5, '下拉选项正好 5 个')
  for (const want of [300, 600, 1200, 1800, 3600]) assert.ok(INTERVAL_OPTIONS.includes(want), `必须含 ${want}`)
  assert.equal(intervalSecOf(null), 600, '未保存（无 settings）⇒ 600s')
  assert.equal(intervalSecOf({}), 600, '旧宿主无 intervalSec ⇒ 600s')
  assert.equal(intervalSecOf({ intervalSec: undefined }), 600)
  assert.equal(intervalSecOf({ intervalSec: 700 }), 600, '非法值不得透传')
  assert.equal(intervalSecOf({ intervalSec: 900 }), 600, '旧档 900 已移除 ⇒ 回 600')
  assert.equal(intervalSecOf({ intervalSec: 600.5 }), 600)
  for (const s of INTERVAL_OPTIONS) assert.equal(intervalSecOf({ intervalSec: s }), s)
})

test('④ 底条 story：传 intervalSec 显示 600s / 1800s；不传仍按 times 列表（兼容旧调用）', () => {
  const base = {
    feed: null, model: null, modelProvider: null, temperature: null,
    times: ['09:35', '11:20', '13:10', '14:40'], constraintVersion: null, blockedToday: null,
  }
  assert.equal(statusFactsOf(base)[3].value, '09:35 · 11:20 · 13:10 · 14:40', '未传 intervalSec 的旧路径不变')
  assert.equal(statusFactsOf({ ...base, intervalSec: 600 })[3].value, '600s')
  assert.equal(statusFactsOf({ ...base, intervalSec: 1200 })[3].value, '1200s')
  assert.equal(statusFactsOf({ ...base, intervalSec: 1800 })[3].value, '1800s')
  assert.equal(statusFactsOf({ ...base, intervalSec: 3600 })[3].value, '3600s')
  assert.equal(statusFactsOf({ ...base, intervalSec: 700 })[3].value, '600s', '非法回包值不得回显成 700s')
  assert.equal(statusFactsOf({ ...base, intervalSec: 900 })[3].value, '600s', '旧档 900 回 600')
  assert.match(statusFactsOf({ ...base, intervalSec: 600 })[3].title ?? '', /交易时段/, 'title 必须说清只在交易时段触发')
})

test('⑤ 页面：底条渲染 <select>（5 档，标签 600s 形式），默认 600，修改后提交并刷新', () => {
  assert.match(PAGE, /'data-role': 'ad-interval'/)
  assert.match(PAGE, /React\.createElement\('select'/)
  assert.match(PAGE, /INTERVAL_OPTIONS\.map/)
  assert.match(PAGE, /\$\{s\}s/)
  assert.match(PAGE, /const \[intervalSec, setIntervalSec\] = React\.useState<number>\(PRISM_DEFAULT_INTERVAL_SEC\)/)
  // 旧宿主只认 times：必须带一份有效时点（空数组会被拒或清空时点）
  assert.match(PAGE, /const timesForSave = settings\?\.times !== undefined && settings\.times\.length > 0 \? settings\.times\.slice\(\) : \[/)
  assert.match(PAGE, /api\.prismSetInterval\(next, timesForSave\)/)
  assert.match(PAGE, /if \(r\.ok\) \{ load\(\); return \}/, '保存成功后必须重新拉回包')
  assert.match(CSS, /\.tw-ad-sb-select\{[^}]*height:28px/)
})

test('⑥ interval 请求必须同时带 times（旧宿主只认 times，单独发 intervalSec 会报「times 必须是 HH:MM 数组」）', () => {
  const API = readFileSync(new URL('./api.ts', import.meta.url), 'utf8')
  const block = API.slice(API.indexOf('prismSetInterval'), API.indexOf('prismSetIndustryLimits'))
  assert.match(block, /times\?: string\[\]/, '签名必须接受 times')
  assert.match(block, /if \(Array\.isArray\(times\)\) body\.times = times/, '必须把 times 并入请求体')
  assert.ok(!/JSON\.stringify\(\{ action: 'settings', intervalSec \}\)/.test(block), '不得只发 intervalSec')
})

test('⑦ 底条 select 不得被裁切（min-width ≥ 88px 且有右侧留白给箭头）', () => {
  const CSS = readFileSync(new URL('./styles.ts', import.meta.url), 'utf8')
  const m = CSS.match(/\.tw-ad-sb-select\{([^}]*)\}/)
  assert.ok(m, '必须存在 .tw-ad-sb-select 规则')
  assert.match(m[1], /min-width:88px/)
  assert.match(m[1], /padding:0 24px 0 8px/)
  assert.match(m[1], /height:28px/)
  assert.match(m[1], /line-height:26px/)
})
