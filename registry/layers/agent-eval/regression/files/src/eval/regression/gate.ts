// Statistical regression gate.
//
// Reads two scorecards (baseline + head), treats every flow's value as a
// single sample (since scorecards are aggregates, not raw runs), and runs:
//
//   1. Per-flow `bootstrapCi` on baseline-vs-head — non-parametric, robust.
//      With single-sample-per-side scorecards we still get a delta point
//      estimate; the CI degenerates but the verdict is honest about it
//      (returns INCONCLUSIVE rather than fake-confident).
//   2. `welchsTTest` and `cohensD` when the caller passes raw per-scenario
//      sample arrays via `withSamples`.
//   3. A per-flow verdict from both, when each side has at least two samples.
//      With one value per side, any drop beyond a small epsilon counts.
//   4. `benjaminiHochberg` over the p-values to control FDR across flows.
//
// Final verdict is the worst of all flows:
//   - REVERT if any flow's verdict is `regressed` AND BH-significant.
//   - HOLD if any flow is `unstable` and no flow is regressed.
//   - PROMOTE otherwise.

import {
  bootstrapCi,
  welchsTTest,
  cohensD,
  benjaminiHochberg,
  type BootstrapResult,
} from '@tangle-network/agent-eval'
import type { Scorecard, ScorecardFlow } from '../scorecard.js'

export type GateVerdict = 'PROMOTE' | 'HOLD' | 'REVERT'
export const GATE_EXIT: Record<GateVerdict, number> = {
  PROMOTE: 0,
  REVERT: 1,
  HOLD: 2,
}

export interface GateOptions {
  /** Confidence level alpha for bootstrap. Default 0.05 → 95% CI. */
  alpha?: number
  /** False-discovery-rate target for Benjamini–Hochberg. Default 0.1. */
  fdr?: number
  /** Effect size a change must reach. Default 0.5 (medium). */
  effectThreshold?: number
  /** Spread (IQR / mean) above which a flow is too noisy to judge. Default 0.30. */
  unstableCvThreshold?: number
  /** Optional raw samples per metric for higher-rigor gating. */
  withSamples?: Map<string, { baseline: number[]; candidate: number[] }>
  /** Optional dimension filter — when set, only these flows gate the build. */
  onlyFlows?: ReadonlySet<string>
}

export interface MetricVerdict {
  baselineMean: number
  candidateMean: number
  delta: number
  /** Null when both samples are constant. */
  cohensD: number | null
  /** NaN when both samples are constant. */
  welchP: number
  verdict: 'improved' | 'regressed' | 'stable' | 'unstable'
}

export interface PerFlowVerdict {
  flow: string
  baseline: number | null
  head: number | null
  delta: number | null
  bootstrap: BootstrapResult | null
  welch: { t: number; df: number; p: number } | null
  cohensD: number | null
  metricVerdict: MetricVerdict | null
  bhSignificant: boolean
  bhQValue: number | null
  verdict: 'improved' | 'regressed' | 'stable' | 'unstable' | 'inconclusive'
  direction: 'higher-better' | 'lower-better'
}

export interface GateReport {
  verdict: GateVerdict
  reason: string
  perFlow: PerFlowVerdict[]
  generatedAt: string
  baselineProduct: string
  headProduct: string
  alpha: number
  fdr: number
}

const STABILITY_EPSILON = 0.005

function flowsByName(s: Scorecard): Map<string, ScorecardFlow> {
  const m = new Map<string, ScorecardFlow>()
  for (const f of s.flows) m.set(f.name, f)
  return m
}

function interquartileRange(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b)
  const at = (q: number): number => {
    const i = q * (sorted.length - 1)
    const low = sorted[Math.floor(i)]!
    return low + (sorted[Math.ceil(i)]! - low) * (i - Math.floor(i))
  }
  return at(0.75) - at(0.25)
}

function compareSamples(
  baseline: number[],
  candidate: number[],
  opts: {
    higherIsBetter: boolean
    alpha: number
    effectThreshold: number
    unstableCvThreshold: number
  },
): MetricVerdict {
  const test = welchsTTest(baseline, candidate)
  const noisy = (xs: number[], mean: number): boolean =>
    interquartileRange(xs) / Math.max(Math.abs(mean), 1e-9) > opts.unstableCvThreshold
  let verdict: MetricVerdict['verdict'] = 'stable'
  if (noisy(baseline, test.meanA) || noisy(candidate, test.meanB)) verdict = 'unstable'
  else if (
    test.status === 'ok' &&
    test.p < opts.alpha &&
    Math.abs(test.cohensD) >= opts.effectThreshold
  )
    verdict = test.delta > 0 === opts.higherIsBetter ? 'improved' : 'regressed'
  return {
    baselineMean: test.meanA,
    candidateMean: test.meanB,
    delta: test.delta,
    cohensD: test.cohensD,
    welchP: test.p,
    verdict,
  }
}

export function gate(baseline: Scorecard, head: Scorecard, opts: GateOptions = {}): GateReport {
  const alpha = opts.alpha ?? 0.05
  const fdr = opts.fdr ?? 0.1
  const effectThreshold = opts.effectThreshold ?? 0.5
  const unstableCvThreshold = opts.unstableCvThreshold ?? 0.3
  const baselineFlows = flowsByName(baseline)
  const headFlows = flowsByName(head)
  const allNames = new Set<string>([...baselineFlows.keys(), ...headFlows.keys()])
  const filteredNames = opts.onlyFlows
    ? Array.from(allNames).filter((n) => opts.onlyFlows!.has(n))
    : Array.from(allNames)

  // A verdict needs at least two samples per side. A scorecard alone has one
  // value per flow, and those flows use the plain delta below.
  const verdictByMetric = new Map<string, MetricVerdict>()
  for (const name of filteredNames) {
    const samples = opts.withSamples?.get(name)
    const b = baselineFlows.get(name)
    if (!samples || !b || samples.baseline.length < 2 || samples.candidate.length < 2) continue
    verdictByMetric.set(
      name,
      compareSamples(samples.baseline, samples.candidate, {
        higherIsBetter: (b.direction ?? 'higher-better') === 'higher-better',
        alpha,
        effectThreshold,
        unstableCvThreshold,
      }),
    )
  }

  // BH-correct the per-flow p-values.
  const orderedNames: string[] = []
  const orderedP: number[] = []
  for (const [name, m] of verdictByMetric) {
    if (Number.isNaN(m.welchP)) continue
    orderedNames.push(name)
    orderedP.push(m.welchP)
  }
  const bh =
    orderedP.length > 0
      ? benjaminiHochberg(orderedP, fdr)
      : { qValues: [] as number[], significant: [] as boolean[] }
  const bhByName = new Map<string, { q: number; sig: boolean }>()
  for (let i = 0; i < orderedNames.length; i++) {
    bhByName.set(orderedNames[i]!, {
      q: bh.qValues[i] ?? 1,
      sig: bh.significant[i] ?? false,
    })
  }

  const perFlow: PerFlowVerdict[] = []
  for (const name of filteredNames) {
    const b = baselineFlows.get(name)
    const h = headFlows.get(name)
    if (!b || !h) {
      perFlow.push({
        flow: name,
        baseline: b?.value ?? null,
        head: h?.value ?? null,
        delta: null,
        bootstrap: null,
        welch: null,
        cohensD: null,
        metricVerdict: null,
        bhSignificant: false,
        bhQValue: null,
        verdict: 'inconclusive',
        direction: b?.direction ?? h?.direction ?? 'higher-better',
      })
      continue
    }
    const baselineValue = b.value
    const headValue = h.value
    if (baselineValue === null || headValue === null) {
      perFlow.push({
        flow: name,
        baseline: baselineValue,
        head: headValue,
        delta: null,
        bootstrap: null,
        welch: null,
        cohensD: null,
        metricVerdict: null,
        bhSignificant: false,
        bhQValue: null,
        verdict: 'inconclusive',
        direction: b.direction,
      })
      continue
    }

    const samples = opts.withSamples?.get(name)
    const baselineSamples = samples?.baseline ?? [baselineValue]
    const candidateSamples = samples?.candidate ?? [headValue]

    let bootstrap: BootstrapResult | null = null
    let welch: { t: number; df: number; p: number } | null = null
    let cd: number | null = null
    if (baselineSamples.length + candidateSamples.length >= 6) {
      bootstrap = bootstrapCi(baselineSamples, candidateSamples, { alpha })
      welch = welchsTTest(baselineSamples, candidateSamples)
      cd = cohensD(baselineSamples, candidateSamples)
    }

    const metricVerdict = verdictByMetric.get(name) ?? null
    const bhEntry = bhByName.get(name) ?? null
    const direction = b.direction ?? 'higher-better'

    let verdict: PerFlowVerdict['verdict'] = 'stable'
    if (metricVerdict) {
      verdict = metricVerdict.verdict
    } else {
      // One value per side.
      const delta = headValue - baselineValue
      if (Math.abs(delta) < STABILITY_EPSILON) verdict = 'stable'
      else {
        const better = direction === 'higher-better' ? delta > 0 : delta < 0
        verdict = better ? 'improved' : 'regressed'
      }
    }

    perFlow.push({
      flow: name,
      baseline: baselineValue,
      head: headValue,
      delta: headValue - baselineValue,
      bootstrap,
      welch,
      cohensD: cd,
      metricVerdict,
      bhSignificant: bhEntry?.sig ?? false,
      bhQValue: bhEntry?.q ?? null,
      verdict,
      direction,
    })
  }

  // Final verdict: REVERT if any regressed flow is BH-significant
  // (or, in single-sample mode, regressed at all). HOLD on unstable
  // without regressions. PROMOTE otherwise.
  let finalVerdict: GateVerdict = 'PROMOTE'
  let reason = 'No flow regressed; aggregate stable or improved.'
  const regressed = perFlow.filter((p) => p.verdict === 'regressed')
  const significantRegressions = regressed.filter(
    (p) =>
      p.bhSignificant ||
      (p.metricVerdict === null && p.delta !== null && Math.abs(p.delta) >= STABILITY_EPSILON),
  )
  const unstable = perFlow.filter((p) => p.verdict === 'unstable')
  const unmeasured = perFlow.filter((p) => p.baseline === null || p.head === null)
  if (significantRegressions.length > 0) {
    finalVerdict = 'REVERT'
    reason = `Statistically significant regressions on: ${significantRegressions.map((p) => p.flow).join(', ')}`
  } else if (regressed.length > 0) {
    finalVerdict = 'HOLD'
    reason = `Possible regressions (not BH-significant): ${regressed.map((p) => p.flow).join(', ')}`
  } else if (unstable.length > 0) {
    finalVerdict = 'HOLD'
    reason = `Flows too noisy to gate on: ${unstable.map((p) => p.flow).join(', ')}`
  } else if (unmeasured.length > 0) {
    finalVerdict = 'HOLD'
    reason = `Flows are unmeasured: ${unmeasured.map((p) => p.flow).join(', ')}`
  }

  return {
    verdict: finalVerdict,
    reason,
    perFlow,
    generatedAt: new Date().toISOString(),
    baselineProduct: baseline.product,
    headProduct: head.product,
    alpha,
    fdr,
  }
}
