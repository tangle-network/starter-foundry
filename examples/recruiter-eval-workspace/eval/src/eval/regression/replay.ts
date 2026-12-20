// Read and compare identical, synthetic observations through both scorecard implementations.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import * as current from '../scorecard.js'
import type { Scorecard, ScorecardFlow } from '../scorecard.js'

const previous: typeof current = await import(pathToFileURL('.synthetic/main-scorecard.ts').href)
function flow(name: string, value: number | null, target: number, direction: ScorecardFlow['direction']): ScorecardFlow {
  const pass = value !== null && (direction === 'higher-better' ? value >= target : value <= target)
  return { name, value, target, direction, status: value === null ? 'skip' : pass ? 'pass' : 'fail',
    productValueClaim: 'Synthetic comparison only' }
}
function sample(first: boolean): Scorecard {
  return {
    product: 'synthetic', timestamp: '2026-01-01T00:00:00.000Z', aggregate: null, coverage: '2/3',
    flows: [
      flow('completion', first ? 0.5 : 1, 1, 'higher-better'),
      flow('latency', first ? 2 : 4, 3, 'lower-better'),
      flow('quality', null, 1, 'higher-better'),
    ],
  }
}
async function replay(lib: typeof current, path: string) {
  const before = sample(true)
  const after = sample(false)
  await lib.writeScorecard(path, after)
  const saved = await lib.readScorecard(path)
  assert.deepEqual(saved, after)
  return lib.diffScorecards(before, saved)
}
const expected = await replay(previous, '.synthetic/expected.json')
const actual = await replay(current, '.synthetic/candidate.json')
await writeFile('.synthetic/diff.json', JSON.stringify({ synthetic: true, modelQuality: null, expected, actual }, null, 2))
assert.equal(actual.aggregateDelta, null)
assert.deepEqual(actual.perFlow.map(flow => flow.status), ['improved', 'regressed', 'unmeasured'])
assert.deepEqual(actual, expected)
console.log('Both scorecard implementations preserved the missing observation and both metric directions.')
