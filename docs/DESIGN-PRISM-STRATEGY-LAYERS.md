# 设计稿：棱镜模拟盘「按标的风格分层 + 条件触发」决策模型

> 状态：**仅设计，不改代码**。相关实现文件：`src/host/prismRoutes.ts`、`prismDecisionRules.ts`、
> `prismPipeline.ts`、`src/shared/prism.ts`（另涉及 `prismGates.ts`、`prismScheduler.ts`、`calendar.ts`、
> `prismAccount.ts` 的既有闸门）。本文只给建模方案与优先级。

## 0. 结论先行

1. **20 轮 `orders=0` 不是模型看空，而是系统没给模型可计算的「该做多少」。**
   `strategyRowOf()` 只产出散文（`target: '按配置' / '具体比例未配置'`），没有目标权重数字；
   `decisionProblems()` 只在 `orders=[]` 时检查 note 有没有写「不买/不卖」两段话 —— 「合规空转」是当前
   规则下的理性最优解，不是模型的判断失误。
2. **60% 现金与 +1.5%/月、+18%/年 在算术上不相容。** 现金 60% ⇒ 风险资产要 3.75%/月、45%/年。
   这条「现金拖累方程」必须每轮注入，把空转定性为**目标不可行**，而不是风格不明。
3. **5 分钟一轮 × 每轮 5 次模型调用，是把「计划」和「执行」压在同一个时钟里。**
   拆成 计划钟（LLM：日频 / 事件频） + 执行钟（引擎：逐笔盯条件），才可能既少空转又不烧钱。

一句话方案：**分类算出来（规则表） → 目标权重算出来（缺口） → 计划落成条件单（引擎盯） → 只在下单/失效时叫模型**。

## 1. 标的分类：维度与判定规则

### 1.1 现状为什么不可计算

`strategyRowOf(name, group)` 输入是名称正则 + 分组名，输出 `{kind, target, playbook}` 三个字符串：

| 现象 | 后果 |
| --- | --- |
| `target` 是「按配置 / 未配置 / 轻仓」 | 没有数值 ⇒ 无法算缺口 ⇒ 模型只能"观察" |
| 长鑫、招商轮船写死 `name.includes(...)` | 加一只票要改代码；同类票（VLCC 分组）走另一条分支 |
| playbook 是自由文本 | 无法回测、无法审计模型是否遵守 |
| 分类不在 run 里落盘 | 事后无法回答"这轮它把这只票当什么在做" |

### 1.2 判定维度（8 维，尽量用已有因子）

| # | 维度 | 取值 | 数据来源 |
| --- | --- | --- | --- |
| D1 | 收益来源 | 事件兑现 / 周期均值回归 / 景气趋势 / 股息+估值 / 市场 beta / 日内波动 | 人工标注 + 行业表 |
| D2 | 持有期下限 | 日内 / 5 日 / 20 日 / 季度 / 年度 | 由 D1 派生 |
| D3 | 主驱动变量 | 事件日历 / 商品或运价 / 相对强度 / 股息率-利率 / 指数估值分位 / 日内量价 | 日历 + 因子 |
| D4 | 波动 | `atrPct`、`atrRank120`、`amp20Pct` | 现有 `factorMetricsOf` |
| D5 | 流动性 | `adv20`、`tickPct`、预计成交分钟 | 现有 |
| D6 | 估值锚 | PE / PB（现有）、股息率、PB 5 年分位 | 前两项现有；后两项**新增** |
| D7 | 组合角色 | 核心 / 卫星 / 战术 / 现金替代 | 由类别派生 |
| D8 | 事件绑定 | 有无 `CalEvent`、距今交易日、状态 | 现有 `CalendarStore`，**尚未接入棱镜** |

### 1.3 判定规则（first-match，优先级从高到低）

| 优先级 | 类别 | 判定式（全部可算） |
| --- | --- | --- |
| P0 | **宽基** | 名称/跟踪指数 ∈ {沪深300, 中证500/1000/2000, 上证50, 科创50, 创业板, A50}，或 ETF 且跟踪其中之一 |
| P1 | **事件驱动** | 存在 `CalEvent(symbol=secid)` 且类型 ∈ {index_inclusion, approval, unlock, policy, earnings} 且 `0 ≤ 距事件交易日 ≤ 60` 且 importance ≥ 2 |
| P2 | **价值红利** | 股息率 ≥ max(3.0%, 10Y 国债 + 1.5pct) 且 PB 5 年分位 ≤ 60 且 `atrPct ≤ 3.0` |
| P3 | **周期长持** | 行业 ∈ {航运/油运, 煤炭, 有色, 化工, 钢铁, 养殖} 且存在可跟踪景气价（运价/商品价）且 60 日动量方向与景气方向一致 |
| P4 | **题材成长** | 分组/行业 ∈ 主题表 且 `ret60 > 0` 且 `adv20 ≥ 1 亿` |
| P5 | **短线** | `atrPct ≥ 4.0` 且 `adv20 ≥ 2 亿` 且（PE ≤ 0 或 PB ≥ 8 或无估值）且 `amp20Pct ≥ 4.0` |
| P6 | **观察** | 以上都不命中：**不配权重**，但必须带「升级条件」（满足 X 转 P3/P4），否则就是又一个空转入口 |

规则细节（防止误分类）：

- **红利 ETF 不算宽基**：收益来源是股息不是 beta，走 P2。宽基只收"买 beta"的仓位。
- **事件类会自动降级**：`eventRef.status = passed` 后 5 个交易日，回落到底层类别（P2/P3/P4），
  不靠模型记性。事件延期（`CalEvent.changes` 非空）时重置天数，不重置仓位。
- **置信度**：`classConfidence = 命中维度数 / 该类维度数`。< 0.6 ⇒ 取更保守的上一级类别（P0 除外），
  并标 `low-confidence`（只影响仓位上限，不阻止建仓）。
- **模型可覆盖但必须留痕**：`classSource = rule | llm-override | manual`，覆盖要写 `overrideReason`；
  `classOverrideRate` 本身是 4.x 的行为指标（> 20% 说明规则表有问题）。

### 1.4 与现有硬约束的关系

分类只决定「目标权重带」和「节奏」，**不能突破**：`perStockPct`、`maxPosPct`（默认 95）、
`stopLossPct`、`minCashPct`、`industryLimits`、委托价 ±3%、整手 100、单笔 ≥ 5000 元且单边费 ≤ 0.2%、
每轮 4 买 / 2 T、止损用 `avgCost`（不是摊薄成本）。所有目标权重进 `clampDecision` 之前先做
`min(目标, 单票上限, 行业上限, 总仓剩余)`。

## 2. 每类的参数表

参数必须**数据化**（`PrismClassParams`，带 `version`），不写进提示词散文。

### 2.1 主表

| 类 | 目标权重（占总资产） | 单票 | 建仓节奏 | 加仓触发 | 止盈 | 止损 | 做T | 复核 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 宽基 | 合计 25–40% | ≤15%（ETF 可 20%） | 3 批：回撤 ≥3%/6%/9%，或每 5 交易日一批 | 只在低于目标权重带时补 | 权重带 ±5pct 再平衡，**无价格止盈** | 无个股止损，只受组合回撤闸门 | 不做（仓位超带且 ATR 分位 >70 时仅允许反T） | 季度 |
| 价值红利 | 合计 ≤25% | 8–12% | 首批 50%（股息率 ≥4% 或 PB 分位 ≤30），其余两批各 25% | 每跌 1.5×ATR 加 25% | 股息率 <2.5% 或权重超带 20% ⇒ 减 1/3 | **逻辑止损**（分红下调 / ROE<8% / 负债恶化）；价格 −10% 只触发复核，不市价止损 | 不做 | 半年 + 分红公告 |
| 周期长持 | 合计 ≤20% | 6–10% | 首批 60%（`pos20 ≤ 35` 且景气价在成本线上方），第二批等季报/运价确认 | 仅逻辑验证后，且距 20 日高点 ≥8% | 景气价 90 分位 + `ret60 > 40%` ⇒ 减 1/2 | 均价 −8%，或景气价跌破现金盈亏平衡 ⇒ 减半（不清仓） | 允许：1 次/日，≤底仓 20%，沿用 `AUTO_T_RULES` | 季报 |
| 事件驱动 | 事件窗口内 4–8%（最多 10%） | ≤10% | T−20~T−5 两批（60/40），事件日不交易 | 只在回踩 MA10/MA20 且未拥挤时 | 事件后 5 日或 +12%；T+1~T+2 先减 50% | 事件取消/延期/权重低于预期 ⇒ 次日减半；价格 −6% | 事件前**禁止**；事件后仅允许反T | 事件日 |
| 题材成长 | 合计 ≤15% | 3–6% | 首批 1/3（收盘 > MA20 且量比 >1.2），其余回踩 MA20 不破再加 | L2 确认 + 非拥挤（`pos20<90` 且换手 <2×均值） | +15% 减 1/3，+25% 再减 1/3，余下 trailing 8% | 收盘破 MA60 或 −8%，先到先执行 | 允许：≤底仓 10%，仅趋势确认态 | 月度 |
| 短线 | 合计 ≤6% | ≤3% | 单批，只在 09:35–10:30 / 13:05–14:00 | 不加仓 | +4~6% 或冲高回落破 VWAP | −3%，或次日未走强即出；**时间止损 3 日** | 不做（T 就是策略本身） | 每日收盘 |

**目标现金** = `max(minCashPct, 8%)`。当前 60% 现金 ⇒ 缺口约 52pct，必须走下面的部署阶梯。

### 2.2 类别上限是「独占上限」，不是「同时上限」

六类上限相加 116% > `maxPosPct`（95）。冲突时按**瀑布式优先级**裁剪：
宽基 → 价值红利 → 周期长持 → 事件驱动 → 题材成长 → 短线。
即：高优先类先占额度，低优先类只能吃剩余；短线永远最后。

### 2.3 禁忌（写死，进规则文件）

| 类 | 禁忌 |
| --- | --- |
| 宽基 | 用宽基当"避险"反复进出；在指数普涨日追加；把红利 ETF 当宽基 |
| 价值红利 | 用价格止损卖掉逻辑未变的底仓；追题材；在分红除权日做T |
| 周期长持 | 运价/商品脉冲顶部加仓；用 T 改变净持仓；财报前一日做T；把周期底仓当成长股补跌 |
| 事件驱动 | 事件日追高；把"纳入/获批"当永久逻辑；事件后不设退出；事件前做正T（丢底仓） |
| 题材成长 | 拥挤度高位加仓；单一消息日打满；跌破 MA60 还补 |
| 短线 | 隔夜重仓；跌停接刀；亏损加仓摊平；把短线仓改口成"长期看好" |

### 2.4 部署阶梯（专治 60% 现金）

每周最多部署 `(cash − 目标现金) × 25%`，单日不超过 2 个批次；顺序：宽基 → 价值 → 周期 → 事件（按事件窗口）→ 题材 → 短线。
把"今天买不买"换成"这周必须部署多少"，这是最直接的 anti-idle：不够就是未完成任务，不是判断。

## 3. 空仓/低仓时的条件触发计划

### 3.1 双层时钟（先解决 5 分钟一轮的成本结构）

| 时钟 | 频率 | 谁做 | 触发条件 |
| --- | --- | --- | --- |
| 计划钟 | 日频（09:20 / 12:50）+ 事件 | LLM | 开盘前、触发成交后、计划失效后、importance=3 新闻、回撤状态变化 |
| 执行钟 | 30 秒节拍（`PrismScheduler` 已有 tick） | 引擎纯函数 | 逐条 `evaluateTriggers()`，**不调模型** |

结果：一天 LLM 调用从 ~240 次降到 ~10–20 次；5 分钟轮次保留为"检查点"，无实质变化时写
`PrismRoundTrace{llmCalled:false, reason:'no-change'}`，**空转变成被设计的 NOOP，而不是失败**。

### 3.2 触发器 schema

```
PrismTriggerPlan {
  id, version, secid, class,
  purpose: build | add | trim | exit | t-open | t-close,
  when: { kind: priceLte|priceGte|pctChg|pos20Lte|ret5Gte|maCross|volRatioGte|eventDays|time,
          value, ref: last|prevClose|avgCost|ma20|ma60, k: <ATR 倍数> },
  limit: { maxPrice, minPrice },            // 成交价保护，与 ±3% 闸一致
  size: { shares | pctOfGap, maxChaseAtr }, // 追价上限 0.5 ATR
  window: { from:'09:35', to:'11:15'|'14:30', days: today|D1..D5 },
  invalidIf: [ priceBelow | eventPassed | gateDrawdown | dataStale(min) | classChanged | superseded ],
  expireAt / expireRound,
  status: armed | fired | expired | invalidated | cancelled
}
```

触发价必须**由结构推出**，不准拍脑袋：

- 建仓：`buyTrigger = min(MA20, 锚) − k·ATR14`，`k ∈ {0, 0.5, 1.0}` 对应三批。
- 减仓：`sellTrigger = max(MA20 + 0.8·ATR14, avgCost × (1 + 目标收益率))`。
- **3% 可达性检查**：触发价距现价 >3% 时（clamp 必拒），计划标 `far`，只做"到期复核"，
  不产生挂单 —— 避免"挂不上 → 模型放弃"的死循环。
- 同一计划只改版本、不重挂（沿用现有 `pairId` 回显思想）；触发器成交计入当轮预算（4 买 / 2 T），
  同一轮多条触发按 `gap` 降序取前 4。

### 3.3 失效条件（六条，缺一不可）

1. **时间**：`expireAt` 默认 3 个交易日 —— 到期强制复核，不许无限挂。
2. **价格证伪**：`priceBelow`（建仓计划的逻辑破位价）。
3. **事件后置**：`eventPassed` ⇒ 计划作废，转评估。
4. **闸门**：`drawdown.triggered` ⇒ 所有 build/add 转 `suspended`（复用现有 `applyDrawdownGate`）。
5. **数据**：quote 超 10 分钟或 bar 未更新 ⇒ `dataStale`，不成交、不重挂。
6. **版本**：新计划 `superseded` 旧版。

### 3.4 空转的判定与升级（核心机制）

定义：`gap_i = w*_i − w_i`；`G = Σ max(0, gap_i)`（只统计"可建仓"类，不含观察/短线）；
`C = cash% − 目标现金%`。

- **R1 缺口义务**：`G ≥ 3%` 且 `C ≥ 5%` 且闸门未触发时，`orders=[]` 必须同时满足：
  (a) note 带结构化 `reasonCode ∈ {NO_TRIGGER_HIT, EVENT_PENDING, DATA_MISSING, THESIS_INVALID, GATE}`；
  (b) 至少新增/续期 1 条 `armed` 计划。否则本轮标 `IDLE_VIOLATION`，进复盘计数。
- **R2 连续空转升级**：连续 3 轮无成交 ⇒ 强制"计划轮"（只输出计划，禁止下单）；
  连续 6 轮 ⇒ 触发 `relax`（建仓触发价上移 0.5 ATR 或窗口延长 30 分钟，一次，留痕）；
  连续 12 轮 ⇒ 升级"目标复核"：模型必须在 `targetReview` 里三选一（降目标 / 提触发价 / 换标的）并写理由。
- **R3 现金拖累方程**：每轮注入 `现金 c ⇒ 组合目标 r 需要风险资产 r/(1−c)`；
  `c = 60%` 时：月度 1.5% 需 3.75%，年度 18% 需 45% ⇒ 结论写成"当前现金比例下目标不可行"。
- **R4 合法空转白名单**（防止把风控当空转）：闸门触发、停牌/涨跌停、数据缺失、事件待定 ≤5 日、
  全类目标已满。其余一律不算。

### 3.5 两个具体例子

**长鑫科技（事件驱动 · 指数纳入，事件日 E）**

| 阶段 | 触发 | 动作 |
| --- | --- | --- |
| T−15 ~ T−10 | 价格 ≤ MA20 − 0.5ATR 且 `pos20 ≤ 50` | 买 40% 目标仓 |
| T−10 ~ T−3 | `ret5 > 8%`（拥挤）⇒ 不追，改回踩 MA10 买 30%；否则 T−5 前买 30% | 买 30% |
| 事件日 T | 不交易（不追、不卖） | — |
| T+1 ~ T+2 | 开盘涨幅 >5% ⇒ 减 2/3；否则减 50% | 卖 |
| 失效 | 纳入延期/撤销、权重低于预期 30%、事件前 20 日涨幅 >25% | 只留观察仓 ≤2% |

**招商轮船（周期长持 · VLCC）**

- 底仓 8%；T 只动 ≤20% 底仓、1 次/日，沿用 `AUTO_T_RULES`（ATR≥1%、atrRank≥40、amp≥1.2%、价差≥1.2%）。
- 加仓：TCE 站上盈亏平衡 **且** 季报未证伪 **且** 距 20 日高点 ≥8%。
- 减仓：TCE 90 分位 + `ret60>40%` ⇒ 减 1/2；否则不动。
- 止损：均价 −8% 或 TCE 跌破现金成本 ⇒ **减半**（周期底仓保留）。
- 复核：`reviewBy = 2027-04-30`（把现有散文"等 2027Q1 财报"变成日期）。
- 禁忌：运价脉冲日做正T、用 T 改变净持仓、财报前一日做T。

## 4. 新增数据字段、状态机、可回测指标

### 4.1 新增字段（分三层，优先复用）

**共享层 `src/shared/prism.ts`**

| 类型 | 关键字段 |
| --- | --- |
| `PrismClass` | `'broad' \| 'value' \| 'cycle' \| 'event' \| 'theme' \| 'short' \| 'watch'` |
| `PrismInstrumentProfile` | `secid, class, confidence, source, classVersion, role, tEligible, targetPct, band{min,max}, eventRef, thesisId, reviewBy, updatedAt` |
| `PrismTriggerPlan` | 见 3.2 |
| `PrismClassParams` | `version, byClass{ target, single, tranches[], stopLoss, takeProfit, t{enabled,maxPct}, taboos[] }` |
| `PrismRoundTrace` | `roundId, at, llmCalled, skipReason, idleStreak, gapPct, cashPct, orders, fills, activePlans, reasonCodes[], classOverrides[]` |
| `PrismEventRef` | `eventId, type, date, status, daysToEvent, source`（**复用 `CalEvent`，不新建源**） |

**宿主层**

- `prismProfileStore.ts`：profile / plan / params 落盘，原子写 + `ReadGuard`（照 `PrismStore` 模式）。
- `prismGap.ts`：`gapOf(profile, account, prices)` 纯函数。
- `prismTriggers.ts`：`evaluateTriggers(plans, quotes, bars, gates, now)` 纯函数，可单测；
  成交仍走 `placeDecision()`，**复用全部闸门**（不新开旁路）。
- 事件接入：`calendar.ts` 已有 `CalendarStore` + `CalEvent.symbol/category/changes/link`，
  只在 `prismInputsOf` 增加【事件日历（30 日）】段。**这是当前最大的免费缺口：数据已有，棱镜没读。**

### 4.2 状态机

**标的生命周期**（每只一份 profile）

```
UNSEEN → WATCH ──首批触发──▶ BUILDING(t1..t3) ──达目标带──▶ HOLD
HOLD ──超带/止盈──▶ TRIM ──▶ HOLD | EXIT → CLOSED
HOLD/BUILDING ──事件前 N 日──▶ EVENT_WINDOW → POST_EVENT → HOLD | TRIM
任意状态 ──闸门/数据缺失/停牌──▶ SUSPENDED ──恢复──▶ 回原状态
WATCH ──到期未触发──▶ REVIEW（改价 / 换标的 / 降目标）
```

**轮次状态机**

```
CHECK ──有实质变化?──▶ PLAN_DUE → ARMED → TRIGGERED → EXECUTING → SETTLED
   └──无变化──▶ NOOP（不调模型，不记失败）
ARMED ──到期/证伪/闸门──▶ EXPIRED | INVALIDATED → PLAN_DUE
NOOP 连续 3 → FORCE_PLAN；连续 6 → REVIEW(relax)；连续 12 → TARGET_REVIEW
```

这套状态机是"20 轮空转"的直接解药：`NOOP` 是被设计的，`ARMED` 才是承诺。

### 4.3 可回测指标

| 指标 | 公式 | 健康区间 | 用途 |
| --- | --- | --- | --- |
| 行动率 | 有成交轮次 / 总轮次 | 10–25% | 0% 是病，100% 是过度交易 |
| 最长空转 | 连续零成交轮次的 P95 | ≤4 轮 | 直接对应本问题 |
| 缺口闭合 | Σ(gap 减少) / Σ(gap 初值) / 日 | ≥30%/周 | 目标是否在被执行 |
| 部署延迟 | 计划日 → 首笔成交日 | ≤3 交易日 | 60% 现金的核心 |
| 触发命中率 | fired / armed | 20–60% | <20% ⇒ 锚太远，该 relax |
| 触发质量 | 触发后 5 日相对基准（含费） | >0 且 t>1 | 计划值不值 |
| 改单率 | 版本变更 / 计划 | ≤30%/日 | 计划稳定性 |
| 做T净额/胜率 | 已有 `AutoTResultRec.net` | 净额>0 占比 ≥60% | 已有数据 |
| 成本 | 换手、费/成交额、implementation shortfall | 费 ≤0.2%/边 | 已有闸门 |
| 风险 | maxDD、Ulcer、beta、TE、超额、IR | 见 5.3 | 已有 `evaluationOf` |
| 行为 | `classOverrideRate`、`IDLE_VIOLATION` 数 | 覆盖 ≤20%；违规 →0 | 规则表是否好用 |
| 效率 | LLM 调用 / 成交笔数 | ≤5 | 成本 |

全部指标只用 `PrismEquityPoint` + `fills` + `PrismRoundTrace` + `PrismTriggerPlan`，不需要新行情源；
回放沿用 `factorMetricsOf` 的 PIT 口径（已完成 bar、前复权），与 `evaluationOf` 的非重叠窗口 + embargo 一致。

## 5. 如何验证「个性化策略」确实优于统一模板

### 5.1 三个先说清的问题

1. 不能用"实盘一个月的收益"证明：样本太少、路径依赖。
2. 不能重新生成 LLM 决策做回测（不可复现）；只能**回放已记录决策**，且只在
   `mandateHash` + `codeVersion` 相同的 run 之间比较（字段已存在，`PrismRun` 里有）。
3. 分层优势可能来自"分类正确"或"执行更勤"，必须拆开归因，否则无法指导下一步改哪里。

### 5.2 设计：影子组合 + 配对比较

同一候选池、同一行情、同一闸门，跑 4 个影子账本（互不影响真实账本）：

| 账本 | 策略 |
| --- | --- |
| S0 | 统一模板（现状：一套规则、无类目标） |
| S1 | 分层规则（只用第 2 节的目标权重 + 缺口义务，不给 LLM 自由） |
| S2 | 分层 + 条件触发（完整模型） |
| S3 | 消融：S2 去掉做T（或去掉事件类），看是哪一类在贡献 |

比较单位：**标的-日**，配对差 `d = r_S2 − r_S0`，5 日 block bootstrap 求 95% CI。
样本：≥60 交易日 / ≥30 个非重叠窗口（与 `EVAL_MIN_SAMPLE = 30`、`EMBARGO_DAYS = 1` 对齐）。

### 5.3 判定门槛（先写死，避免事后挑指标）

个性化成立需**同时**满足：

1. 超额（含费）S2 − S0 ≥ +1.0%/月，且 95% CI 下界 > 0；
2. IR 提升 ≥0.2，或 maxDD 不劣化（≤ S0 + 1pct）；
3. 三项稳健性：a) 去掉最好的 5% 交易日仍成立；b) 起点平移 ±5 日仍成立；
   c) 按类等权（不是按资金）仍成立 —— 防止"长鑫一只票扛全部"；
4. 归因：事件类贡献 > 50% 时，必须用事件子样本单独复核，不能算整体胜利。

### 5.4 评分框架（只用于配置排序，不用于选股）

```
Score = 0.35·z(Excess_fee) + 0.25·z(IR) + 0.20·z(−MaxDD)
      + 0.10·z(−Turnover) + 0.10·z(ExecQuality)
ExecQuality = 1 − mean(|成交价 − 到达价|) / ATR
```

- `z` 只在同一批配置内标准化，不跨市场比较。
- **否决项**：任一硬约束违反（单票/总仓/止损/费用）> 0 次 ⇒ 该配置不参与排序。
- **边界**：这个分数**不进候选池、不进提示词做选股** —— 与 2026-11-23 的裁决
  （候选池只给客观指标、不做选股评分）保持一致；它只出现在复盘/回测面板。

### 5.5 分类器本身的验证（分层是否有意义）

对每一类，比较"类规则"与"通用规则（±8% 止损 + 20 日持有）"的 MAE/MFE、命中率、持有期收益、换手成本。
若某类的类规则不优于通用规则 ⇒ 该类不该存在，合并回通用。这比整体收益更快出结论（每类 20–30 样本即可），
也能直接回答"事件类和周期类到底值不值这么多规则"。

## 6. 优先级

| 级别 | # | 改动 | 落点 | 预期效果 |
| --- | --- | --- | --- | --- |
| **P0** | 1 | 参数表数值化 + `gapOf()` + 【目标与缺口】段（含现金拖累方程） | `prismRoutes.ts`（`strategyContextOf`）、`prismPipeline.ts` | 模型第一次看到"该买多少" |
| **P0** | 2 | `decisionProblems` 加 `reasonCode` / `IDLE_VIOLATION`；`PrismRoundTrace` 落盘 | `prismPipeline.ts`、`shared/prism.ts` | 空转可计数、可归因 |
| **P0** | 3 | 无实质变化不调模型（`materialChangeOf`：>0.5ATR / importance=3 / 闸门变化 / 计划触发） | `prismScheduler.ts`、`prismPipeline.ts` | 调用成本 ↓~80%，NOOP 合法化 |
| **P1** | 4 | `prismTriggers.ts` + 失效条件 + 3% 可达性检查；`PrismTriggerPlan` 落盘 | 新文件 + `prismAccount.placeDecision` | 条件单能真正盯盘 |
| **P1** | 5 | 【事件日历】接入 `CalendarStore`；事件类判定自动化 + 自动降级 | `prismRoutes.prismInputsOf` | 事件驱动从散文变日期 |
| **P1** | 6 | `PrismClassParams` 数据化 + 版本号 + 覆盖留痕 | 新 store | 参数可回测、可调 |
| **P2** | 7 | 影子账本 S0–S3 + 回放脚本；per-class 归因进 `PrismEvaluation` | `prismEval.ts` | 能证明分层有效 |
| **P2** | 8 | 复盘面板：行动率/空转/触发命中/触发质量/成本 | client | 每天看得见 |
| **P2** | 9 | `relax` 规则从写死升级为按 `triggerHitRate` 自适应 | `prismTriggers.ts` | 锚自动贴近 |

**明确不做**：不重写四路分析；不引入情绪/资金流新数据源；不让 LLM 直接输出目标权重（必须来自参数表）；
不在候选池加评分排序；不改现有闸门的判定口径。

## 7. 风险与反对意见（自检）

| 反对 | 回应 |
| --- | --- |
| 分层参数是拍脑袋 | 用 S3 消融 + 5.5 分类器验证证伪；参数进 `version`，回测可追 |
| 条件单会机械执行错误判断 | 六条失效条件 + 3% 可达性 + 闸门 `suspended` + 每日复核窗口 |
| 减少 LLM 调用会漏突发 | 保留三种强制唤醒：importance=3 新闻、价格 >0.5ATR、闸门状态变化 |
| 缺口义务会逼模型乱买 | 缺口只在"可建仓类"内算，且仍受全部硬闸门；R4 列出合法空转 |
| 影子账本不能代表真实成交 | 影子账本只做相对比较（S2 vs S0），同一套撮合与费用口径，不比绝对收益 |
