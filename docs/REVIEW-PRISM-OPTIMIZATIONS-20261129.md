# 棱镜模块可优化项审查（2026-11-29）

> 基线：`v0.262.0` / `2897616`。只读审查，不改 `src/**`。
> 范围：决策输入、提示词、主决策、自动做T、PlanState、模型选择、棱镜 UI、数据与验收。
> 证据：当前代码 + 本机 live 回包 + `docs/PRD-PRISM-PROMPT-V2.md` / `docs/REVIEW-PRISM-DECISION-LOGIC.md` / `docs/AUDIT-PRISM-UI-POLISH.md` / `docs/AUDIT-AUTOT-HOST.md`。

## 0. 结论

> **落地状态（v0.263.0）**：R-01～R-26 已按本清单实现。R-12 为规则模块 `src/host/prismDecisionRules.ts`（schema 仍在 pipeline）；R-14 为 settings 字段 + `action:'budget'`（暂无 UI 输入框）；R-20 现有 tab tooltip 已标注“全部历史计数”，未新增筛选。其余见 CHANGELOG v0.263.0。


当前版本的主链路已经可用：模型可选、P0 引擎闸门、提示词 v2 基本块、PlanState、撤单码、动作预算、外盘/大宗都已落地。剩余问题集中在**“状态回写一致性、数据真实性、UI 信息可达性”**，不是再重写一遍决策引擎。

建议按三批审核：

- **A 批（先修，约 1–1.5 人日）**：R-01 行业上限回显、R-02 T 日上限重复计数、R-03 强制回补流水缺失、R-04 一腿成交计划状态。
- **B 批（下一批，约 2–3 人日）**：R-05 T 上下文缺 open-filled、R-06 外盘缺符号、R-07 模型保存校验、R-12 新闻上限、R-13 宏观时间戳、R-14 PlanState 错误可见。
- **C 批（体验/技术债，约 3–5 人日）**：R-15～R-26，主要是 UI 和提示词维护性。

## 1. 本次已修复、无需再审的项

| 已修 | 证据 |
| --- | --- |
| P0-1 总仓只认 settings（默认 95%） | `prismAccount.ts` `effectiveTotal`；`prismDecisionP0.test.ts` |
| P0-2 缺价不用成本冒充市值 | `accountSnapshotOf` |
| P0-3 `buyBudget` 扣留存/费用/整手 | `buyBudgetOf` |
| P0-5 autoT 上下文用已完成 bar + 统一门槛 | `autoTContextOf` |
| P0-5b ETF 免印花税 | `evaluateAutoT({isEtf})` |
| P0-7 零股一次性清仓 | `rejectReasonOf` / `clampDecision` |
| P0-8 parseError 升 `run.error` | `prismPipeline.ts` |
| P0-10 候选池白名单 | `applyCandidatePoolGate` |
| P0-11 行业上限只认 settings（裁剪侧） | `clampDecision` 的 `limits.byIndustry` |
| 模型可选（宿主目录） | 底部「决策引擎」下拉；`action:'model'` |
| PlanState 持久化 | `prism-plan.json` |
| 撤单原因码 | `PrismOrder.cancelCode` |
| 每轮动作预算 | `ROUND_BUDGET` |
| 外盘/大宗只读段 | `macroContextOf` |

## 2. 待审核项

### P0：会直接造成错误状态或错误决策

| ID | 问题 | 证据 | 影响 | 建议 | 量 |
| --- | --- | --- | --- | --- | --- |
| R-01 | **行业上限裁剪已改 settings，但 `run.decision.limits.byIndustry` 仍保留模型值** | `runPrismForSlot` 的 limits 归一化只覆盖 `singlePct/totalPct`，未覆盖 `byIndustry`；模型会把“当前暴露”写进该字段 | UI/下一轮读 `limits.byIndustry` 会把模型自报值当上限；裁剪虽不用，但事实源仍矛盾 | 归一化时写 `byIndustry: settings.industryLimits ?? {}`；模型值只放在 `decision.note` 或独立 `observedExposure` | 0.5h |
| R-02 | **T 日上限把 done 计划与 results 重复计数** | `placeAutoTPairs`：`used = results.length + plans.filter(status !== 'completed').length`；`status:'done'` 的计划不在 `completed`，与 result 同时计数 | 完成 1 轮后 `used` 已是 2，同标的当日无法再做第二轮；与「2 次/日」口径不符 | 只数 plans（含 aborted/done/open-filled），或只数 results；二选一，写单测锁定 | 0.5h |
| R-03 | **14:50 强制回补成交不写 `file.trades`** | `prismAccount.ts` deadline 分支 `fills.push(fill)`，但没有 `file.trades.push({forced:true,...})` | 弹窗「今日流水」缺强制回补腿；`forced` 标记永远 false；无法对账 | 强制回补成交后写 `AutoTTradeRec`（`forced:true`，`leg:'close'`），与普通腿同一幂等键 | 1h |
| R-04 | **一腿成交 + 回补腿被撤时，计划仍可能显示 `waiting`** | `autoTPayloadOf`：`alive = pair.some(status==='pending' || 'filled')`，一腿 filled 即 alive | 入口显示「待触发」但实际是 `open-filled`/裸腿；用户按错误状态判断 | `alive` 改为按「两腿都 pending/filled」或显式 `open-filled`；一腿 filled + 另一腿 cancelled ⇒ `open-filled`/`failed` | 1h |

### P1：误导、重复操作、可观测性

| ID | 问题 | 证据 | 影响 | 建议 | 量 |
| --- | --- | --- | --- | --- | --- |
| R-05 | **T 上下文只列 waiting/planned，不列 open-filled/已成交腿** | `autoTContextOf` 的 `activePlans` 过滤 `waiting|planned`；`pendingText` 也不带 `[T]`/leg | 模型不知道已有裸腿，可能再下同标的单或重挂 T | 上下文列 `open-filled`：pairId、方向、两腿状态、已成交股数、剩余股数、expireAt；pending 行加 `[T]` | 2h |
| R-06 | **外盘/大宗清单含 3 个当前取不到数据的代码** | 实测 `fetchQuotes`：`100.N225`/`100.UDI`/`101.CL` 无 name/price；可用的是 `101.CL00Y`、`101.SI00Y`、`100.SX5E`、`100.FCHI` | 段里固定出现 `—（未取到）`，看起来像全链路失败 | 换成实测可用代码（原油 `101.CL00Y`、白银 `101.SI00Y`、欧洲 `100.SX5E`/`100.FCHI`）；保留缺数计数 | 0.5h |
| R-07 | **保存模型只校验 provider，不校验 model 是否在目录** | `action:'model'` 只检查 provider；任意字符串可写盘 | 旧 UI/脚本写入不存在模型，下一轮 run 直接失败 | 目录非空时同时校验 `models[provider]` 包含 model；目录为空允许自由输入 | 0.5h |
| R-08 | **PlanState 的 `mainOrderIds` 是“今日全部主单”，不是本轮** | `savePlanState` 用 `trading.orders().filter(day===...)`，包含前几轮 | 文件随轮次增长；下一轮回灌“上一轮”其实混入全天 | 只取本轮 `result.placement` 对应订单（或按 `startedAt` 过滤）；补单测 | 1h |
| R-09 | **PlanState 写失败被吞** | `savePlanState(...).catch(() => undefined)` | 回灌状态丢失无告警 | 失败写 `run.error` 或 `degraded`，不阻塞主流程 | 0.5h |
| R-10 | **消息 24h“全量”实际提示词只给 24K/500 条** | `compileInput` 的 24K 字符上限；`store.news()` 本身 24h | 用户以为全量，实际尾部被省略 | 明确标注「24h 入库、提示词省略 N 条」；或做重要度排序后全量分页（需 token 预算） | 2h |
| R-11 | **宏观快照没有 asOf/时区/陈旧标记** | `macroCache` 只存 text；行情来自不同交易时段 | 可能把纽约收盘价当当前值 | 每行带 `asOf`/`stale`；缓存 5 分钟；缺时间写 `—` | 1h |
| R-12 | **提示词仍是 14 条强制规则硬编码在 TS 字符串** | `prismPipeline.ts`；`prismRejectDup.test.ts` 锁条数 | 改规则必须改代码+测试；无 `promptVersion` 回滚 | 移到 `src/host/prompts/prism-decision.md`，按版本注入；测试改语义断言 | 4h |
| R-13 | **`decisionProblems` 是死代码** | 仅测试引用，生产未调用 | 解析质量问题无留痕 | 接入 `run.noteProblems` 或 `run.error` | 1h |
| R-14 | **每轮预算 4/2 硬编码** | `ROUND_BUDGET` 常量 | 不同周期/用户无法调；300s 仍可能过密 | 进 settings（带默认/上限），提示词只读引擎值 | 2h |
| R-15 | **撤单原因码已写盘但 UI 不展示** | `cancelCode` 已落 `PrismOrder`；`prismDeskMid` 的 basis 仍优先 `reason` | 用户看不到“为什么撤” | `basis` 优先级 `rejectReason → skipReason → cancelReason → reason`；加 `T` 徽标 | 2h |
| R-16 | **自动做T 弹窗结果列 ≤860px 被隐藏** | `.tw-ad-autot-col-result{display:none}`；结算金额只在该列 | 窄屏看不到唯一金额出口 | 窄屏把结果并入名称下方，或保留一列只显示金额徽标 | 2h |
| R-17 | **决策流列表会裁切最后一张卡和「展开」按钮** | `.tw-ad-feed-list` 固定高度滚动 + `.v` 3 行 clamp + 按钮在卡片底部 | 用户看到“依据只有两行”且无法展开 | 列表底部渐隐+细滚动条；展开按钮移到 clamp 文本上方/右上角 | 3h |
| R-18 | **30s 刷新全量重建决策流/弹窗** | `flowEntries` memo 依赖整个 `state`；`AutoTModal` 每次新 props | 交易时段每 30s 卡顿/重排 | 内容签名 memo；`autoTRows` 等 useMemo；`AutoTModal` React.memo | 3h |
| R-19 | **数字格式三套口径** | 做T胜率 1 位去尾零；绩效胜率 2 位；价差 2 位无符号 | 同屏数字不可比 | 统一 `signedPctOf(v,2)`/胜率 1 位二选一，写成 UI 规范测试 | 2h |
| R-20 | **做T tab 计数是全部历史，底部「风控」是今日** | `prismDeskMid` 全量计数；`blockedTodayOf` 只今日 | 同屏两个口径被读成同一件事 | tab 标题加「全部历史」或加今日筛选；底栏标注「今日」 | 1h |

### P2：技术债/低风险

| ID | 问题 | 建议 | 量 |
| --- | --- | --- | --- |
| R-21 | `prism-plan.json` 无保留/清理策略 | 只保留最近 1 条或 7 天；day 不匹配即忽略（现状） | 0.5h |
| R-22 | 模型目录 60s 缓存无手动刷新 | 状态条加刷新按钮或随页面刷新失效 | 0.5h |
| R-23 | `run.usage` 无 inputChars/outputChars/calls | 在 `run` 落盘统计，用于 token 验收 | 1h |
| R-24 | CSS 死规则：`-webkit-line-clamp:4` 被后面的 3 行规则覆盖 | 删掉 4 行那条 | 0.1h |
| R-25 | 状态条新增模型下拉后窄屏可能挤压 | 加 `max-width` + 省略；实测 1024/860 | 1h |
| R-26 | 旧审计文档（AUDIT-PRISM-UI-POLISH/AUTOT-HOST）与当前代码已有偏差 | 标注“历史基线”，新审计以此文为准；不要逐条重开 | 0.5h |

## 3. 建议的审核顺序

### A 批（建议立即批准）
R-01、R-02、R-03、R-04。理由：都是状态/账本错误，不需要 UI 改动，单测可锁定，风险低。

### B 批（建议下一批）
R-05、R-06、R-07、R-08、R-09、R-10、R-11。理由：影响模型看见什么/用户看见什么；R-10/R-11 涉及 token 与数据源口径，建议先定“24h 全量是否允许 100K 字符”。

### C 批（体验/技术债）
R-12～R-26。其中 R-16/R-17/R-18 属 UI 结构改动，按用户规则应先给 HTML 原型；R-12（提示词文件化）是维护性改造，不改变行为。

## 4. 验收口径

- 账本类（R-01～R-04）：单测 + 一轮模拟盘回放；断言 `limits.byIndustry`、`used`、`trades.forced`、`plan.status`。
- T 上下文（R-05）：检查 prompt 文本包含 `open-filled`/两腿状态；不要求模型一定保留。
- 外盘（R-06/R-11）：每行 `—` 必须写原因；不把缺失当 0。
- 模型（R-07）：非法 model 返回 400；目录空允许自由输入。
- UI（R-15～R-20）：先 HTML 原型验收，再改 `src/client/**`。
- 不设“成交率/胜率提升”目标：现有 45 个 T 计划/11 个 symbol-day 簇、0 个两腿完成，样本不足；只验收状态正确性与可观测性。

## 5. 需要你拍板的三件事

1. **R-10 新闻**：24h 全量允许到 ~100K 字符（token 成本上升），还是保留 24K/500 条 + 省略计数？
2. **R-14 动作预算**：4 笔主单/2 条 T 计划是否做成用户可配置？还是固定值？
3. **R-16～R-18 UI**：是否批准做 HTML 原型（结果列、决策流列表、弹窗性能）？不做原型则只做 A/B 批。
