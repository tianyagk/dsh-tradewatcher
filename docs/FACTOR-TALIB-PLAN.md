# 棱镜因子库补充方案（TA-Lib 参考版）

> 状态：**P1 已实施（v0.271.0）**；P2/P3 仍只设计。基线 `dsh-tradewatcher v0.270.2`。
> 参考：[TA-Lib Functions](https://ta-lib.org/functions/)（官方函数总表）、[TA-Lib Python docs](https://ta-lib.github.io/ta-lib-python/)（函数分组与参数）。
> 关系：本文补 `docs/FACTOR-SPEC.md`、`docs/FACTOR-ADDITIONS-MODEL.md` 之后仍未覆盖的**趋势强度、波动压缩、量价流、统计相对强弱**；不重复已有的 `ATR / AMP20 / RSI / MA / RET / POS20 / EFF20 / ADV20 / ONSHARE20`。
> 一句话：**TA-Lib 是公式字典，不是依赖；先补 6 个有增量的因子，其余按影子验证排队。**

---

## 0. 结论摘要

| 项 | 结论 |
|---|---|
| 是否引入 TA-Lib 运行时依赖 | **不引入**。TA-Lib 是 C 原生库，跨平台安装/构建成本高；棱镜只需要少量纯函数，用 TypeScript 按 TA-Lib 公式实现并做 golden test 对照 |
| 首期补充 | **6 个 P1 因子**：`TRD.ADX14`、`TRD.DI14`、`VOL.BBW20`、`MOM.MFI14`、`LIQ.OBV20`、`LIQ.RVOL` |
| 二期补充 | **5 个 P2 因子**：`TRD.AROON25`、`TRD.LINREG_SLOPE20`、`RS.BETA60`、`LIQ.ADOSC`、`INT.VWAPDEV`（VWAPDEV 沿用已有 SPEC，不新造） |
| 不建议补 | 61 个 `CDL*` 形态、`HT_*` 周期、`NATR/ATR`、`ROC/MOM`、`STOCH/WILLR/CCI`、`BBANDS %B` 等重复/不稳定项；见 §5 |
| 因子输出版本 | **`factor-v2`**（只增字段，不改旧字段）；`t-gate-v2` 的 16 个原因码和阈值**不动** |
| 新门槛 | 若将来要把新因子用于下单，必须单开 **`t-gate-v3`**，不能在本次顺手改门槛 |
| 首期数据成本 | 0 个新数据源；全部复用 `DayBar` 日 K + 现有行情/分时；`VWAPDEV` 复用现有分时和 `amount` |
| 首期计算成本 | 单标的 < 1 ms；80 只热缓存 < 100 ms；不增加 `/prism` GET 的阻塞取数 |

### 0.1 为什么不直接照搬 TA-Lib

TA-Lib 有 200+ 函数，但棱镜的因子层不是“指标大全”，而是**给决策和做 T 门槛提供可复算状态量**。直接照搬会带来三类问题：

1. **重复**：`NATR` 与现有 `atrPct`、`ROC/MOM` 与 `ret20`、`STOCH/WILLR/CCI` 与 `rsi14`/`pos20` 高度重叠；
2. **不稳定**：`HT_*`（Hilbert Transform）对窗口和噪声敏感，形态识别 `CDL*` 有 61 个函数，容易变成过拟合；
3. **数据不成立**：TA-Lib 的形态/价格变换假设连续、干净的 OHLC；棱镜的日 K 有未完成 bar、前复权、停牌、涨跌停和成交量单位问题，必须先过数据门。

---

## 1. 现状盘点

### 1.1 当前 `prismFactors.ts` 已经有的值

| 类别 | 现有字段 | 说明 |
|---|---|---|
| 趋势 | `ret5 / ret20 / ret60`、`ma20 / ma60`、`distMa20Pct / distMa60Pct`、`eff20` | 动量、均线偏离、路径效率 |
| 波动 | `atrPct`、`atrRank120`、`amp20Pct` | ATR 水平/分位、日均振幅 |
| 位置 | `pos20` | 20 日区间位置 |
| 动量振荡 | `rsi14` | 当前是**简单平均**口径，不是 TA-Lib 的 Wilder RSI |
| 流动性 | `adv20` | 20 日均成交额（vol×close×100） |
| 结构 | `onshare20` | 隔夜波动贡献 |
| 执行 | `tickPct`、`distLimitUpPct`、`distLimitDownPct` | 一跳、涨跌停距离 |
| 元数据 | `bars` | 已完成 bar 数 |

### 1.2 现有文档已经排队的因子

`docs/FACTOR-ADDITIONS-MODEL.md` 已给出：`INT.VWAPDEV`、`VOL.ONSHARE20`、`LIQ.RVOL`、`VOL.VOLCHG`、`RS.SECTOR1`、`SEN.LEVTEMP`、`POS.DISTATR20`、`POS.GAP20` 等。

本文不重复这些结论，只补 **TA-Lib 能提供、且现有文档没有覆盖**的部分：

- 趋势**方向强度**：ADX / DI（不是又一条均线）；
- 波动**压缩/扩张**：BBW（不是 ATR 水平）；
- 量价**资金流**：MFI、OBV；
- 统计**相对关系**：BETA、CORREL、线性回归斜率；
- 已有但未实现的 `VWAPDEV`、`RVOL` 继续按原优先级推进。

### 1.3 现状缺口

| 缺口 | 现状 | 影响 |
|---|---|---|
| 趋势强度没有方向 | `eff20` 只说明“单边程度”，不区分上涨/下跌 | 同样高 EFF，可能是强涨也可能是强跌 |
| 波动没有“压缩”维度 | ATR/AMP 只给水平 | 无法区分“高波动趋势”与“低波动挤压” |
| 量价流只有 `ADV20` | 没有 MFI/OBV | 看不到“价格涨但资金不跟”的背离 |
| 相对基准只有收益差 | 没有 BETA/CORREL | 无法判断超额来自 beta 还是选股 |
| 日内执行只有 `VWAPDEV` 规划 | 未实现 | 做 T 的触发价缺少日内锚 |

---

## 2. 选择原则

新增因子必须同时过五道门，缺一不补：

| 门 | 问题 | 判据 |
|---|---|---|
| G1 有真值 | 数据是现在能观测到的真值吗？ | 不用回填、插值、当前值反推历史 |
| G2 有含义 | 一句话能说清它回答什么问题？ | 回答“状态/可执行性”，不是“会不会涨” |
| G3 有增量 | 与现有因子的横截面 \|Spearman ρ\| 是否 < 0.7？ | 或能改变一个决策边界 |
| G4 可复算 | 公式、窗口、单位、复权、缺失写死？ | 缺数返回 `null` + 原因，不用 0/50 顶替 |
| G5 可维护 | 纯 TS、无新数据源、单标的 < 1 ms？ | 不引入原生库、不增加阻塞取数 |

> G3 的 0.7 是工程挡重复阈值，不是统计定论。过门只代表“值得进因子表和影子日志”，不代表有效，更不代表可以进门槛。

---

## 3. 因子总表

### 3.1 P1：首期 6 个（影子 + 展示，不直接下单）

| # | ID | TA-Lib 参考 | 公式 / 参数 | 窗口 | 单位 | 消费者 | 补的理由 |
|---|---|---|---|---|---|---|---|
| 1 | `TRD.ADX14` | `ADX` | Wilder 平滑的 ADX(14) | 14（需约 28 根） | 0–100 | 主 / T | 趋势强度，且不依赖均线排列 |
| 2 | `TRD.DI14` | `PLUS_DI` / `MINUS_DI` | `+DI14`、`-DI14`；方向由两者之差给出 | 14 | 0–100 | 主 / T | 与 ADX 同批算，回答“强的是哪一边” |
| 3 | `VOL.BBW20` | `BBANDS` + `BBW` | `(Upper−Lower)/Middle×100`，20 日、2σ | 20 | % | 主 / T | 波动压缩/扩张，和 ATR 水平正交 |
| 4 | `MOM.MFI14` | `MFI` | 典型价 `(H+L+C)/3` 的量价资金流 | 14 | 0–100 | 主 / T | 量价背离，RSI 不含成交量 |
| 5 | `LIQ.OBV20` | `OBV` | OBV 的 20 日斜率，按 20 日均量归一 | 20 + 1 | ratio / % | 主 | 累积量能方向，和单日量比不同 |
| 6 | `LIQ.RVOL` | `RVOL`（TA-Lib 新版） | 当日量 / 20 日均量；盘中用同时点累计量 | 20 | ratio | 主 / T | 现有 `ADV20` 只有规模，没有“今天是否放量” |

> `INT.VWAPDEV` 已在 `FACTOR-ADDITIONS-MODEL` 的“先补”列表中，本文不在 P1 重复计数；实现时与 `RVOL` 同批接入。

### 3.2 P2：二期 5 个（先影子，不进门槛）

| # | ID | TA-Lib 参考 | 公式 / 参数 | 窗口 | 单位 | 用途 |
|---|---|---|---|---|---|---|
| 7 | `TRD.AROON25` | `AROON` / `AROONOSC` | Aroon Up/Down，`AROONOSC=Up−Down` | 25 | −100–100 | 趋势新鲜度：刚创新高 vs 长期横盘 |
| 8 | `TRD.LINREG_SLOPE20` | `LINEARREG_SLOPE` | 20 日收盘线性回归斜率，除以 `close` 归一 | 20 | %/日 | 趋势斜率，和 EFF 互补 |
| 9 | `RS.BETA60` | `BETA` | 60 日个股收益对沪深300收益的 β | 60 | ratio | 区分 beta 收益和选股收益 |
| 10 | `LIQ.ADOSC` | `ADOSC` | Chaikin A/D 振荡器（3/10） | 10 + 3 | 元 | 量价累积的短期变化 |
| 11 | `INT.VWAPDEV` | `VWAP`（TA-Lib 新版，或自算） | `(P−VWAP)/VWAP×100` | 当日分时 | % | 日内执行锚，做 T 触发价 |

### 3.3 P3：观察队列（不排期，先攒数据）

| ID | TA-Lib | 为什么排队 |
|---|---|---|
| `VOL.CHOP14` | `CHOP` | 与 `eff20` 高度可能重叠；先验证 ρ |
| `LIQ.CMF20` | `CMF` | 与 MFI 可能重复；二选一 |
| `LIQ.EFI13` | `EFI` | 量价方向，需和 OBV 比增量 |
| `VOL.MASSI` | `MASSI` | 反转类，样本外稳定性未知 |
| `VOL.CVI` | `CVI` | 波动变化，与 BBW/ATR 可能重复 |
| `MOM.STOCHRSI` | `STOCHRSI` | 只是 RSI 的再变换，展示可以，入库优先级低 |

### 3.4 明确不补

| 类别 | 代表函数 | 不补原因 |
|---|---|---|
| 均线族 | `SMA/EMA/WMA/DEMA/TEMA/KAMA/HMA/...` | 现有 MA20/MA60 已覆盖趋势；再加只是换平滑方式，不改变决策边界 |
| 动量重复 | `MOM/ROC/ROCP/ROCR/ROCR100` | 与 `ret5/20/60` 数学等价或高度相关 |
| 振荡器重复 | `RSI/STOCH/STOCHF/WILLR/CCI/CMO/ULTOSC` | RSI14 已有；其余是同一价格序列的再表达，先证明增量再加 |
| 波动水平重复 | `ATR/NATR/TRANGE/STDDEV/VAR` | `atrPct`/`amp20Pct` 已经覆盖；`NATR` 只是 ATR/close |
| 布林 %B | `BBANDS` 的 `%B` | `%B` 与 `pos20` 高相关；只取 **BBW 带宽** |
| 形态识别 | `CDL*`（61 个） | 参数/窗口多、可解释性差、容易过拟合；最多做 UI 标签，不做因子分数 |
| 周期 | `HT_*` | 需要长窗口，相位不连续，噪声敏感；不适合作为稳定状态量 |
| 价格变换 | `AVGPRICE/MEDPRICE/TYPPRICE/WCLPRICE` | 是中间量，不是独立因子 |
| 数学变换 | `ACOS/ASIN/...` | 不构成金融含义 |
| SAR | `SAR/SAREXT` | 它是**止损/触发规则**，不是状态因子；放触发器层，不放因子表 |

---

## 4. P1 因子定义（可直接实现）

### 4.1 `TRD.ADX14` / `TRD.DI14`

TA-Lib 参考：`ADX`、`PLUS_DI`、`MINUS_DI`。

```text
TR_t   = max(H_t−L_t, |H_t−C_{t−1}|, |L_t−C_{t−1}|)
+DM_t  = H_t−H_{t−1}  if (H_t−H_{t−1}) > (L_{t−1}−L_t) and > 0 else 0
−DM_t  = L_{t−1}−L_t  if (L_{t−1}−L_t) > (H_t−H_{t−1}) and > 0 else 0

ATR14  = Wilder(TR, 14)
+DI14  = 100 × Wilder(+DM,14) / ATR14
−DI14  = 100 × Wilder(−DM,14) / ATR14
DX     = 100 × |+DI14 − −DI14| / (+DI14 + −DI14)
ADX14  = Wilder(DX, 14)
```

| 项 | 规定 |
|---|---|
| 数据 | 日 K，fq=1，**只用已完成 bar** |
| 最少 bar | `2×14` 根；不足 ⇒ `null`，原因「日K不足28根」 |
| 输出 | `adx14`、`plusDi14`、`minusDi14`、`diDirection: 'up'/'down'/'flat'` |
| 缺失 | ATR=0 或 `+DI + −DI = 0` ⇒ `null`，不写 0 |
| 读法 | ADX 高 = 趋势强，不区分方向；方向看 DI；ADX 低 = 震荡，不直接等于“不能做 T” |
| 不能用于 | 预测涨跌；单独作为买卖信号 |

### 4.2 `VOL.BBW20`

TA-Lib 参考：`BBANDS`、`BBW`。

```text
Middle = SMA(C, 20)
SD     = 20 日总体标准差（TA-Lib 默认 2σ）
Upper  = Middle + 2×SD
Lower  = Middle − 2×SD
BBW20  = (Upper − Lower) / Middle × 100
```

| 项 | 规定 |
|---|---|
| 数据 | 日 K，fq=1，已完成 bar |
| 最少 bar | 20 |
| 输出 | `bbw20`（%），可选 `bbUpper/bbLower` 仅供图 |
| 缺失 | `Middle<=0` 或 SD 不可算 ⇒ `null` |
| 读法 | BBW 低 = 波动压缩/等待方向；BBW 高 = 扩张/拥挤；不直接给方向 |
| 与 ATR 区别 | ATR 是绝对波幅，BBW 是**相对均值的带宽**；两者相关性需在影子期验证 |

> `%B` 不加入因子表：`%B=(P−Lower)/(Upper−Lower)` 与 `pos20` 都是“区间位置”，信息重复；图里可以留 `%B` 作为展示。

### 4.3 `MOM.MFI14`

TA-Lib 参考：`MFI`。

```text
TP_t   = (H_t + L_t + C_t) / 3
MF_t   = TP_t × V_t
pos_t  = MF_t if TP_t > TP_{t−1} else 0
neg_t  = MF_t if TP_t < TP_{t−1} else 0
MFI14  = 100 − 100 / (1 + Σpos14 / Σneg14)
```

| 项 | 规定 |
|---|---|
| 数据 | 日 K，fq=1；`V` 单位手，**MFI 是比率，单位不影响结果** |
| 最少 bar | 15 |
| 输出 | `mfi14`（0–100） |
| 缺失 | 14 日内全无有效量 ⇒ `null`；`negSum=0` ⇒ 100；`posSum=0` ⇒ 0 |
| 读法 | 80/20 只作观察，不单独当超买超卖信号；重点看价格新高而 MFI 不新高（量价背离） |

### 4.4 `LIQ.OBV20`

TA-Lib 参考：`OBV`。

```text
OBV_t = OBV_{t−1} + V_t   if C_t > C_{t−1}
      = OBV_{t−1} − V_t   if C_t < C_{t−1}
      = OBV_{t−1}         if C_t = C_{t−1}

OBV_SLOPE20 = (OBV_t − OBV_{t−20}) / (mean(V,20) × 20) × 100
```

| 项 | 规定 |
|---|---|
| 数据 | 日 K，fq=1，`V` 单位手；只使用有量的 bar |
| 最少 bar | 21，且 20 日均量 > 0 |
| 输出 | `obvSlope20`（%），正=累积量能向上，负=向下 |
| 缺失 | 均量为 0 或有效量不足 ⇒ `null` |
| 读法 | 与价格方向一起看：价涨/OBV 不涨 = 量价背离；不单独作为买卖信号 |

### 4.5 `LIQ.RVOL`

TA-Lib 参考：`RVOL`。

```text
日频： RVOL = V_t / mean(V_{t−20..t−1})
盘中： RVOL = 今日累计量(到当前分钟) / 过去 20 个交易日同一分钟累计量的中位数
```

| 项 | 规定 |
|---|---|
| 数据 | 日 K 的 `vol`（手）或分时累计量；分时量单位需先标定（手/股） |
| 最少样本 | 20 个完整交易日；盘中基线不足 ⇒ `null` |
| 输出 | `rvol`（ratio，1.0=平时） |
| 缺失 | 基线为 0 或当日量缺失 ⇒ `null`；禁止用 1.0 冒充 |
| 读法 | 只描述“相对自己平时的量能”，不是“放量必涨” |

### 4.6 `INT.VWAPDEV`（沿用已有规划，P1 同期）

```text
VWAP = Σ(price_i × vol_i) / Σvol_i
VWAPDEV = (P_t / VWAP_t − 1) × 100
```

- 只使用当日分时，按时间戳聚合，不按点数；
- `amount` 可用时优先 `Σamount / Σvol`，不可用时用 `Σ(price×vol)/Σvol` 并标 `approx=true`；
- `vol` 单位必须先按标的标定（手 vs 股），否则 VWAP 会差 100 倍；
- 早盘样本不足（<15 分钟）⇒ `null`，原因「分时样本不足」。

---

## 5. P2 定义（简版）

### 5.1 `TRD.AROON25`

```text
AroonUp   = 100 × (25 − 距25日最高点的天数) / 25
AroonDown = 100 × (25 − 距25日最低点的天数) / 25
AROONOSC  = AroonUp − AroonDown
```

输出 `aroonOsc25`（−100..100）。用途：判断趋势“新鲜度”；不替代 ADX。

### 5.2 `TRD.LINREG_SLOPE20`

TA-Lib `LINEARREG_SLOPE(C,20)`，再除以 `C_t` 归一为 `%/日`。与 `eff20` 的区别：EFF 是路径效率，斜率给方向与速度。

### 5.3 `RS.BETA60`

TA-Lib `BETA(assetReturns, benchmarkReturns, 60)`；输出 β 和 `CORREL60`。必须使用同一交易日、同复权口径的收益；基准缺失 ⇒ `null`。

### 5.4 `LIQ.ADOSC`

TA-Lib `ADOSC`（3/10）：`AD = Σ(((C−L)−(H−C))/(H−L)×V)`，再取快慢 EMA 差。只在成交量完整时算。

### 5.5 `INT.VWAPDEV`

已在 §4.6。

---

## 6. 工程实现方案

### 6.1 模块划分

新增 `src/host/prismTalib.ts`（名字可改，但必须是纯函数模块）：

```ts
export interface TalibFactorInput {
  bars: readonly DayBar[]       // 已完成的 fq=1 日K
  benchmark?: readonly DayBar[] // 仅 BETA/CORREL
  intraday?: readonly TrendPoint[] // 仅 VWAPDEV/RVOL
  assetType: AssetType
  cutoff?: string
}

export interface TalibFactorValues {
  adx14: number | null
  plusDi14: number | null
  minusDi14: number | null
  bbw20: number | null
  mfi14: number | null
  obvSlope20: number | null
  rvol: number | null
  vwapDev: number | null
  aroonOsc25?: number | null
  linregSlope20?: number | null
  beta60?: number | null
  correl60?: number | null
}
```

约束：

- 每个函数接收 `readonly DayBar[]` 和 `cutoff`，内部先 `barsAt()`；
- 不读文件、不取网络、不写状态；
- 所有返回值 `number | null`，不返回 `NaN`；
- 与现有 `factorMetricsOf` 分开：**旧字段一个不改**，新字段追加；
- `factorMetricsOf` 负责组合旧 + 新，输出 `factorVersion:'factor-v2'`。

### 6.2 数据适配

复用现有 `fetchKline(secid, 101, 140, 1)` 的缓存，但必须：

1. 只使用 `date < today` 的已完成 bar；
2. 不使用盘中 `liveTodayBarOf` 补出的未完成 bar；
3. 统一 fq=1；指数用 fq=0 且不参与可交易因子；
4. `V` 按手处理；分时量先标定手/股；
5. `cutoff` 只用于 PIT/回放，生产用最后 final bar。

### 6.3 输出与日志

`prismFactorLog.ts`：

- `version` 从 `t-gate-v2` 保持不动；
- 新增 `factorVersion: 'factor-v2'`；
- `factors` 对象增加新字段；
- 旧日志仍可读，缺字段按 `null` 展示，不重算历史。

### 6.4 UI

因子抽屉当前列已经很多，建议分两级：

**默认列（一眼判断）**

`标的 | ATR% | ATR分位 | ADX14 | DI方向 | BBW20 | MFI14 | RVOL | 20日位置 | 动作`

**展开列（研究）**

`OBV斜率 | AROON | 线性斜率 | BETA60 | CORREL60 | ADV20 | ONSHARE20 | 数据bar | 缺失原因`

交互：

- 因子分组筛选：趋势 / 波动 / 量价 / 结构 / 统计；
- 每个数值 `title` 写公式版本、窗口、复权、缺失原因；
- 不把 61 个形态标签塞进表格；形态只做详情页展示，不做分数。

### 6.5 提示词接入

只给智能体 **8 个摘要值**，不给全表：

```text
【因子摘要（factor-v2，PIT，fq=1）】
- 趋势：ADX14 28.4（强趋势）｜DI+ 31.2 / DI− 12.1（偏多）
- 波动：ATR14% 4.6｜ATR分位 72｜BBW20 8.9（扩张）
- 量价：MFI14 61.3｜RVOL 1.8｜OBV20 +2.4%（量价同向）
- 位置：POS20 76｜VWAPDEV +0.8%（盘中）
- 缺失：BETA60 —（基准不足60日）
```

每个值必须带 `asOf` 和 `factorVersion`；不做“综合分”。

---

## 7. 验证与验收

### 7.1 Golden test

用 TA-Lib Python（或 C）对以下合成序列生成基准：

1. 单调上涨 120 根；
2. 震荡 120 根；
3. 含跳空/涨跌停 120 根；
4. 常数序列（ADX/BBW/RSI 退化边界）；
5. 真实 5 只标的（股票/ETF/指数各至少 1 只）。

容差：

- 价格类：绝对误差 `≤1e-6`；
- 百分比类：`≤1e-4`；
- 输出 `null` 的样本必须一致，不能一边 `null` 一边 0。

### 7.2 PIT / 无前视

- 对同一序列，比较 `talibFactorsOf(bars, cutoff=D)` 与只喂 `bars[date<=D]` 的结果，必须完全一致；
- 禁止 `slice(-N)`；所有窗口基于 `cutoff`；
- 盘中只允许 `P` 替换，不允许历史 bar 替换。

### 7.3 正交性

在 49–80 只样本上计算 Spearman ρ：

- 新因子 vs 现有同组因子 `|ρ| ≥ 0.7` ⇒ 只展示，不进决策摘要；
- `ADX` vs `eff20`、`BBW` vs `ATR%`、`MFI` vs `RSI14` 必须单独报告；
- 相关性结论写入 `docs/FACTOR-VALIDATION.md` 的快照，不写死为永久结论。

### 7.4 缺失与边界

- 空数组、1 根、不足窗口、零方差、零成交量、停牌、除权跳空；
- 不允许 `NaN` 序列化；
- 任何缺失都带 reason，UI 显示 `—` + title，不显示 0。

### 7.5 性能

- 单标的单次 < 1 ms；
- 80 只热缓存 < 100 ms；
- 不新增网络请求；`/prism` GET 不做阻塞 K 线拉取。

### 7.6 验收命令

```bash
npm run check
# 2068+ 测试，双时区；build 73
# 新增 prismTalib.test.ts：golden / PIT / 缺失 / 正交性样本
```

---

## 8. 分期与工作量

### Phase 0：数据与口径（1–2 天）

- 修/确认 `dailyFinal`、fq=1、未完成 bar 过滤；
- 标定分时 `vol` 手/股；
- 建 golden fixture 生成脚本（只读研究目录，不进生产）。

**DoD**：同一序列 TA-Lib 对照通过；PIT 切片一致；无 `NaN`。

### Phase 1：6 个 P1 因子（3–5 天）

- `ADX14/DI14`、`BBW20`、`MFI14`、`OBV20`、`RVOL`；
- 与 `VWAPDEV` 同批接入（VWAPDEV 依赖分时质量）。
- 只写因子表/影子日志/UI，**不改任何下单门槛**。

**DoD**：因子表可见；日志有 `factor-v2`；影子期 10 个交易日；相关性报告；无决策变化。

### Phase 2：5 个 P2 因子（3–5 天）

- `AROON25`、`LINREG_SLOPE20`、`BETA60/CORREL60`、`ADOSC`；
- 先只展示，不进摘要。

### Phase 3：决策接入（单独评审）

- 选择 2–3 个通过影子验证的因子进提示词摘要；
- 任何门槛变化另开 `t-gate-v3`；
- 不把“因子表增加”直接等同于“策略参数改变”。

---

## 9. 风险与处置

| 风险 | 处置 |
|---|---|
| TA-Lib 与现有 ATR/RSI 口径不同 | **不覆盖旧字段**；新增 `atrWild14`/`rsiWild14` 必须另起 ID，旧 `atrPct/rsi14` 保持 |
| 成交量单位手/股混用 | 先标定；MFI/OBV 比率可容忍比例，VWAP/ADV 必须标单位 |
| 前复权与未完成 bar | 复用 `dailyFinal` 规则；禁止 `slice(-N)` |
| 指标太多导致 UI/提示词膨胀 | 默认 9 列；高级列折叠；提示词只给 8 个摘要 |
| 相关性高、只是换公式 | 影子期先算 ρ；`|ρ|≥0.7` 只展示，不进摘要 |
| 形态/周期过拟合 | `CDL*` 不做因子分数；`HT_*` 不进首批 |
| 新因子被误当买卖信号 | UI 标注“状态量，不生成买卖建议”；不写综合评分 |

---

## 10. 推荐落地顺序

1. **先做 `TRD.ADX14/DI14` + `VOL.BBW20` + `MOM.MFI14`**：都在日 K 上，数据完整，最能补“趋势方向/波动压缩/量价”三个空白；
2. **再做 `LIQ.OBV20` + `LIQ.RVOL` + `INT.VWAPDEV`**：需要成交量/分时质量，先修单位再上线；
3. **P2 只做展示**：`AROON`、`LINREG`、`BETA/CORREL`、`ADOSC`；
4. **最后才讨论门槛**：任何 `ADX > 25`、`BBW < 分位`、`MFI > 80` 之类规则都必须单独做 `t-gate-v3` 和样本外验证，不能夹在因子表里偷偷生效。

> 结论：**先补 6 个，不补 200 个。** 棱镜需要的是可解释、可复算、和现有因子不重复的状态量；TA-Lib 只提供公式参考，不提供“越多越好”的理由。

---

## 11. 实施记录

- 2026-12-04：P1 已落地 `prismTalib.ts`（ADX/DI、BBW、MFI、OBV、RVOL），接入 `FactorMetrics`、因子表、因子摘要与 `prism-factor` 日志；输出 `factor-v2`。
- 未改 `t-gate-v2`，未新增下单门槛；VWAPDEV 沿用现有 `intradayFactorsOf`。
- 测试：`npm run check` 通过，2072 / 2072 × 2 时区，build 73。
