/** 复盘演进：把骨架前后版本做成只读行级 diff，供决策流「演进」tab 展示。 */
export type ReviewDiffKind = 'add' | 'del' | 'ctx'
export interface ReviewDiffLine {
  kind: ReviewDiffKind
  text: string
  oldNo: number | null
  newNo: number | null
}
export interface ReviewDiff {
  lines: ReviewDiffLine[]
  added: number
  removed: number
}

const split = (text: string): string[] => text.replace(/\r\n?/g, '\n').split('\n')

/** 行级 LCS diff；只用于展示，不做任何写回。 */
export function reviewDiffOf(before: string, after: string, context = 1): ReviewDiff {
  const a = split(before)
  const b = split(after)
  const n = a.length
  const m = b.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const raw: ReviewDiffLine[] = []
  let i = 0, j = 0, oldNo = 1, newNo = 1
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'ctx', text: a[i]!, oldNo, newNo }); i += 1; j += 1; oldNo += 1; newNo += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      raw.push({ kind: 'del', text: a[i]!, oldNo, newNo: null }); i += 1; oldNo += 1
    } else {
      raw.push({ kind: 'add', text: b[j]!, oldNo: null, newNo }); j += 1; newNo += 1
    }
  }
  while (i < n) { raw.push({ kind: 'del', text: a[i]!, oldNo, newNo: null }); i += 1; oldNo += 1 }
  while (j < m) { raw.push({ kind: 'add', text: b[j]!, oldNo: null, newNo }); j += 1; newNo += 1 }
  const changed = new Set<number>()
  raw.forEach((line, idx) => { if (line.kind !== 'ctx') changed.add(idx) })
  const keep = new Set<number>()
  for (const idx of changed) {
    for (let k = Math.max(0, idx - context); k <= Math.min(raw.length - 1, idx + context); k += 1) keep.add(k)
  }
  const lines = raw.filter((_, idx) => keep.has(idx))
  return {
    lines,
    added: raw.filter((x) => x.kind === 'add').length,
    removed: raw.filter((x) => x.kind === 'del').length,
  }
}
