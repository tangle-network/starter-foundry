// Tests for the agent-eval-harness-ts family + the three base eval layers
// it composes (agent-eval:scenarios / agent-eval:judge-rubric /
// agent-eval:regression). These are static-shape tests — they verify the
// registry shape, manifest contracts, file presence, and key invariants
// that would silently degrade quality if drifted.
//
// Regression bait — each test names the bug it would catch:
//
//   - Manifest declares files[] entries that don't exist on disk
//     (silent compose breakage, validate-registry catches some but not the
//      cross-file consistency between manifest + tieredKeywords).
//   - Family ships agent.json + AGENTS.md but AGENTS.md lacks required
//     frontmatter keys → agents-md-valid fails at scaffold time, but only
//     if a consumer actually composes the family. Test it here in CI.
//   - Layer manifests claim provides[]/requires[] but the chain breaks
//     (regression DAG: regression requires scenarios; judge-rubric requires
//      scenarios). If a refactor drops a `requires`, the harness composes
//      but the gate has no scenarios to read.
//   - Tier1 keywords overlap with another family — routing ambiguity.
//   - The runner's TS imports an export that no longer exists in
//     @tangle-network/agent-eval (covered by typecheck).
//   - The auto-research scaffold must keep the multi-shot adapter as
//     the product-agent default, not regress to prompt-only evolution.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')
const FAMILY_DIR = join(REPO, 'registry/families/agent-eval-harness-ts')
const RESEARCH_FAMILY_DIR = join(REPO, 'registry/families/agent-research-harness-ts')
const LAYERS_DIR = join(REPO, 'registry/layers/agent-eval')
const REGISTRY_LAYERS_DIR = join(REPO, 'registry/layers')
const AGENT_EVAL_PACKAGE = '@tangle-network/agent-eval'
// Move this only when every generated install root moves to the same release.
const AGENT_EVAL_VERSION = '2.0.29'

interface FamilyManifest {
  id: string
  description: string
  tags: string[]
  taxonomy?: { language?: string; runtime?: string; surface?: string }
  files: Array<{ source: string; target: string }>
  validationChecks?: Array<{ type: string; path?: string }>
  tieredKeywords?: { tier1?: string[]; tier2?: string[]; tier3?: string[] }
  defaults?: Record<string, unknown>
}

interface LayerManifest {
  id: string
  group?: string
  slot?: string
  description: string
  appliesTo?: string[]
  provides?: string[]
  requires?: string[]
  files: Array<{ source: string; target: string }>
  validationChecks?: Array<{ type: string; path?: string }>
  tieredKeywords?: { tier1?: string[] }
  packageDeps?: {
    dependencies?: Record<string, string>
  }
}

interface PackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  scripts?: Record<string, string>
}

interface WorkspaceConfig {
  minimumReleaseAgeExclude?: string[]
}

function loadFamilyManifest(): FamilyManifest {
  return JSON.parse(readFileSync(join(FAMILY_DIR, 'manifest.json'), 'utf8')) as FamilyManifest
}

function loadLayerManifest(layerId: string): LayerManifest {
  return JSON.parse(
    readFileSync(join(LAYERS_DIR, layerId, 'manifest.json'), 'utf8'),
  ) as LayerManifest
}

function findManifestFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return findManifestFiles(path)
    return entry.isFile() && entry.name === 'manifest.json' ? [path] : []
  })
}

test('agent-eval-harness-ts family exists with required shape', () => {
  const mf = loadFamilyManifest()
  assert.equal(mf.id, 'agent-eval-harness-ts', 'family id matches dir name')
  assert.equal(mf.taxonomy?.language, 'typescript')
  assert.equal(mf.taxonomy?.runtime, 'node')
  assert.equal(mf.taxonomy?.surface, 'eval-runner')
  // Description is the dispatcher's primary signal; > 60 chars enforces
  // operators write a real description, not a one-liner that strands routing.
  assert.ok(mf.description.length > 60, 'family description must be substantive')
})

test('every file declared in family manifest.files exists on disk', () => {
  const mf = loadFamilyManifest()
  const missing: string[] = []
  for (const f of mf.files) {
    const p = join(FAMILY_DIR, f.source)
    if (!existsSync(p)) missing.push(f.source)
  }
  assert.deepEqual(
    missing,
    [],
    `family manifest declares files[] that don't exist:\n  ${missing.join('\n  ')}`,
  )
})

test('AGENTS.md has frontmatter with required keys', () => {
  const agentsMd = readFileSync(join(FAMILY_DIR, 'files/AGENTS.md'), 'utf8')
  assert.ok(agentsMd.startsWith('---\n'), 'AGENTS.md must start with YAML frontmatter')
  const closeIdx = agentsMd.indexOf('\n---', 4)
  assert.notEqual(closeIdx, -1, 'AGENTS.md frontmatter must close')
  const block = agentsMd.slice(4, closeIdx)
  for (const required of ['name', 'role', 'domain', 'version']) {
    assert.match(
      block,
      new RegExp(`(^|\\n)${required}:`),
      `AGENTS.md frontmatter must declare ${required}`,
    )
  }
  // Body invariants — the muffled-gate pattern: a doc without explicit
  // refusal/sections is a silent rubber-stamp. Force at least Role + How.
  const sections = [...agentsMd.matchAll(/^##\s+(.+)$/gm)].map((m) => m[1])
  assert.ok(
    sections.length >= 2,
    `AGENTS.md must have at least 2 ## sections; got ${sections.length}`,
  )
})

test('agent.json points systemPromptFile at AGENTS.md', () => {
  const agentJson = JSON.parse(readFileSync(join(FAMILY_DIR, 'files/agent.json'), 'utf8'))
  assert.equal(
    agentJson.prompt?.systemPromptFile,
    'AGENTS.md',
    'agent.json must declare systemPromptFile: AGENTS.md',
  )
  assert.equal(
    agentJson.permissions?.network,
    'deny',
    'eval harness must default to network: deny — gates router access through the harness, not free-form fetch',
  )
})

test('the independently installed recruiter example matches its own frozen lock', () => {
  const dir = join(REPO, 'examples/recruiter-eval-workspace')
  const manifest = JSON.parse(readFileSync(join(dir, 'eval/package.json'), 'utf8')) as PackageJson
  const lock = parseYaml(readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8'))
  const pin = manifest.dependencies?.[AGENT_EVAL_PACKAGE]
  assert.equal(pin, '0.135.1')
  assert.equal(lock.importers.eval.dependencies[AGENT_EVAL_PACKAGE].version.split('(')[0], pin)
})

test('all generated agent-eval dependency pins match the current cohort', () => {
  const packageFiles = [
    join(REPO, 'package.json'),
    join(FAMILY_DIR, 'files/package.json'),
    join(RESEARCH_FAMILY_DIR, 'files/package.json'),
  ]
  for (const packageFile of packageFiles) {
    const pkg = JSON.parse(readFileSync(packageFile, 'utf8')) as PackageJson
    const version =
      pkg.dependencies?.[AGENT_EVAL_PACKAGE] ?? pkg.devDependencies?.[AGENT_EVAL_PACKAGE]
    assert.equal(
      version,
      AGENT_EVAL_VERSION,
      `${relative(REPO, packageFile)} must pin ${AGENT_EVAL_PACKAGE} ${AGENT_EVAL_VERSION}; got ${version}`,
    )
  }

  const layerPins = findManifestFiles(REGISTRY_LAYERS_DIR).flatMap((manifestFile) => {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as LayerManifest
    const version = manifest.packageDeps?.dependencies?.[AGENT_EVAL_PACKAGE]
    return version === undefined ? [] : [{ manifestFile, version }]
  })
  assert.ok(
    layerPins.length >= 5,
    `expected at least 5 agent-eval layer pins; got ${layerPins.length}: ${
      layerPins.map(({ manifestFile }) => relative(REPO, manifestFile)).join(', ') || '(none)'
    }`,
  )
  for (const { manifestFile, version } of layerPins) {
    assert.equal(
      version,
      AGENT_EVAL_VERSION,
      `${relative(REPO, manifestFile)} must pin ${AGENT_EVAL_PACKAGE} ${AGENT_EVAL_VERSION}; got ${version}`,
    )
  }

  const workspaceFiles = [
    join(REPO, 'pnpm-workspace.yaml'),
    join(FAMILY_DIR, 'files/pnpm-workspace.yaml'),
    join(RESEARCH_FAMILY_DIR, 'files/pnpm-workspace.yaml'),
  ]
  for (const workspaceFile of workspaceFiles) {
    const workspace = parseYaml(readFileSync(workspaceFile, 'utf8')) as WorkspaceConfig
    const pins = (workspace.minimumReleaseAgeExclude ?? []).filter((entry) =>
      entry.startsWith(`${AGENT_EVAL_PACKAGE}@`),
    )
    assert.deepEqual(
      pins,
      [`${AGENT_EVAL_PACKAGE}@${AGENT_EVAL_VERSION}`],
      `${relative(REPO, workspaceFile)} must exclude exactly ${AGENT_EVAL_PACKAGE}@${AGENT_EVAL_VERSION}`,
    )
  }
})

test('agent-eval template wires eval scripts', () => {
  const pkg = JSON.parse(
    readFileSync(join(FAMILY_DIR, 'files/package.json'), 'utf8'),
  ) as PackageJson
  assert.ok(pkg.scripts?.eval, 'pnpm eval script must be wired')
  assert.ok(pkg.scripts?.['eval:gate'], 'pnpm eval:gate script must be wired')
})

test('research template runs TypeScript tests through tsx', () => {
  const packageFile = join(RESEARCH_FAMILY_DIR, 'files/package.json')
  assert.ok(existsSync(packageFile), 'agent-research-harness-ts family must exist')
  const pkg = JSON.parse(readFileSync(packageFile, 'utf8')) as PackageJson
  assert.match(
    pkg.scripts?.test ?? '',
    /^tsx --test\b.*--test-concurrency=1\b.*tests\/\*\.test\.ts$/,
  )
})

test('runner.ts imports the agent-eval primitives we claim to compose', () => {
  const src = readFileSync(join(FAMILY_DIR, 'files/src/eval/runner.ts'), 'utf8')
  for (const symbol of [
    'FileSystemTraceStore',
    'fileExperimentStore',
    'SubprocessSandboxDriver',
    'runTestGradedScenario',
  ]) {
    assert.match(
      src,
      new RegExp(`\\b${symbol}\\b`),
      `runner.ts must import ${symbol} from @tangle-network/agent-eval`,
    )
  }
})

test('family ships ordered conversation and run-bound judge modules', () => {
  const targets = new Set(loadFamilyManifest().files.map((file) => file.target))
  for (const target of [
    'src/eval/conversation.ts',
    'src/eval/conversation-cli.ts',
    'src/eval/judge-client.ts',
    'src/eval/judge-policy.ts',
  ]) {
    assert.ok(targets.has(target), `${target} must be composed into generated eval projects`)
  }
})

test('runner.ts wires the capture-integrity directives', () => {
  // Each primitive maps to one of the four directives in
  // SKILL.md § Capture integrity. Removing one reintroduces the
  // shipped-bug class (raw events lost / wrong route used silently /
  // partial capture undetected). The template must wire them by default
  // — see registry/families/agent-eval-harness-ts/files/AGENTS.md.
  const src = readFileSync(join(FAMILY_DIR, 'files/src/eval/runner.ts'), 'utf8')
  for (const symbol of [
    'FileSystemRawProviderSink', // Directive 1
    'assertLlmRoute', // Directive 2
    'assertRunCaptured', // Directive 3
  ]) {
    assert.match(
      src,
      new RegExp(`\\b${symbol}\\b`),
      `runner.ts must wire ${symbol} (capture-integrity directive)`,
    )
  }
  // The /traces subpath is the canonical import path for the integrity
  // surface — main barrel doesn't re-export FileSystemRawProviderSink.
  assert.match(
    src,
    /@tangle-network\/agent-eval\/traces/,
    'runner.ts must import integrity primitives from the /traces subpath',
  )
})

test('campaign.ts wraps runEvalCampaign with capture integrity by construction', () => {
  const path = join(FAMILY_DIR, 'files/src/eval/campaign.ts')
  assert.ok(existsSync(path), 'campaign.ts must ship with the eval-harness template')
  const src = readFileSync(path, 'utf8')
  // EvalCampaign + replay is the canonical entrypoint for benchmark sweeps.
  assert.match(
    src,
    /\brunEvalCampaign\b/,
    'campaign.ts must import runEvalCampaign from agent-eval',
  )
  // Capture integrity wired by construction — see eval-campaign.ts in agent-eval
  assert.match(
    src,
    /\bFileSystemRawProviderSink\b/,
    'campaign.ts must wire FileSystemRawProviderSink via rawSinkFactory',
  )
  assert.match(
    src,
    /rawSinkFactory/,
    'campaign.ts must pass rawSinkFactory so every run gets per-run raw capture',
  )
})

test('CI runs a synthetic conversation and isolates its evidence', () => {
  const yml = readFileSync(join(FAMILY_DIR, 'files/.github/workflows/eval.yml'), 'utf8')
  assert.match(yml, /pnpm typecheck/, 'eval CI must run pnpm typecheck')
  assert.match(yml, /pnpm eval:synthetic/)
  assert.doesNotMatch(yml, /secrets\.|EVAL_TARGET_BASE_URL/)
  assert.match(yml, /upload-artifact/)
  assert.match(yml, /\.synthetic\/head\.json/)
  assert.doesNotMatch(yml, /\.evolve\//)
})

test('scenarios layer provides eval:scenarios and applies to harness families', () => {
  const mf = loadLayerManifest('scenarios')
  assert.deepEqual(mf.provides, ['eval:scenarios'])
  assert.deepEqual(
    (mf.appliesTo ?? []).slice().sort(),
    ['agent-eval-harness-ts', 'agent-research-harness-ts'].sort(),
    'agent-eval:scenarios must apply to both TS harness families post-consolidation',
  )
  // Verify the loader file exists and has a load function.
  const loader = readFileSync(
    join(LAYERS_DIR, 'scenarios/files/src/eval/scenario-loader.ts'),
    'utf8',
  )
  assert.match(loader, /export async function loadScenarios/)
})

test('judge-rubric layer requires eval:scenarios and exposes a rubric runner', () => {
  const mf = loadLayerManifest('judge-rubric')
  assert.deepEqual(mf.provides, ['eval:judge-rubric'])
  assert.deepEqual(mf.requires, ['eval:scenarios'])
  assert.deepEqual(
    (mf.appliesTo ?? []).slice().sort(),
    ['agent-eval-harness-ts', 'agent-research-harness-ts'].sort(),
  )
  const runner = readFileSync(
    join(LAYERS_DIR, 'judge-rubric/files/src/eval/judges/rubric-runner.ts'),
    'utf8',
  )
  for (const symbol of [
    'buildRubricJudge',
    'calibrateRubric',
    'isCiGating',
    'CI_GATING_THRESHOLDS',
  ]) {
    assert.match(
      runner,
      new RegExp(`export\\b[\\s\\S]*?\\b${symbol}\\b`),
      `${symbol} must be exported`,
    )
  }
})

test('regression layer requires eval:scenarios and ships gate + CLI + workflow', () => {
  const mf = loadLayerManifest('regression')
  assert.deepEqual(mf.provides, ['eval:regression'])
  assert.deepEqual(mf.requires, ['eval:scenarios'])
  assert.deepEqual(
    (mf.appliesTo ?? []).slice().sort(),
    ['agent-eval-harness-ts', 'agent-research-harness-ts'].sort(),
  )
  // gate.ts must use the statistical primitives the manifest claims.
  const gate = readFileSync(
    join(LAYERS_DIR, 'regression/files/src/eval/regression/gate.ts'),
    'utf8',
  )
  for (const symbol of [
    'bootstrapCi',
    'welchsTTest',
    'cohensD',
    'compareToBaseline',
    'benjaminiHochberg',
  ]) {
    assert.match(gate, new RegExp(`\\b${symbol}\\b`), `gate.ts must use ${symbol}`)
  }
  // CLI must declare the three exit codes the README documents.
  const cli = readFileSync(join(LAYERS_DIR, 'regression/files/src/eval/regression/cli.ts'), 'utf8')
  assert.match(cli, /GATE_EXIT/, 'CLI must use the GATE_EXIT map for exit codes')
  // CI compares synthetic observations without running an agent.
  const yml = readFileSync(
    join(LAYERS_DIR, 'regression/files/.github/workflows/regression-gate.yml'),
    'utf8',
  )
  assert.match(yml, /origin\/main/, 'regression CI must compare against origin/main')
  assert.match(yml, /node --import tsx src\/eval\/regression\/replay\.ts/)
  assert.match(yml, /pnpm eval:synthetic --compare/)
  assert.doesNotMatch(yml, /pnpm eval:gate|secrets\./)
  assert.ok(
    mf.files.some((file) => file.target === 'src/eval/scorecard.ts'),
    'the regression layer must provide nullable scorecard support to both families',
  )
})

test('every layer file declared in manifest.files exists on disk', () => {
  for (const layerId of ['scenarios', 'judge-rubric', 'regression']) {
    const mf = loadLayerManifest(layerId)
    const missing: string[] = []
    for (const f of mf.files) {
      const p = join(LAYERS_DIR, layerId, f.source)
      if (!existsSync(p)) missing.push(f.source)
    }
    assert.deepEqual(
      missing,
      [],
      `agent-eval:${layerId} declares files[] that don't exist:\n  ${missing.join('\n  ')}`,
    )
  }
})

test('auto-research layer exports the campaign optimizer + run-analysis bridge', () => {
  const loop = readFileSync(
    join(LAYERS_DIR, 'auto-research/files/src/eval/auto-research/loop.ts'),
    'utf8',
  )
  assert.match(loop, /\brunOptimization\b/, 'loop must import runOptimization')
  assert.match(
    loop,
    /export async function runMultiShotTrajectoryOptimization/,
    'loop must expose the scaffold-level multi-shot wrapper',
  )
  assert.match(
    loop,
    /promot|holdout|actionable side/i,
    'loop docs must preserve promotion/ASI semantics for generated harnesses',
  )

  // Current run-analysis bridge: analyzeRuns is the canonical post-sweep
  // primitive for evidence-backed launch decision reports.
  assert.match(
    loop,
    /\banalyzeRuns\b/,
    'loop must import analyzeRuns from @tangle-network/agent-eval/contract',
  )
  assert.match(
    loop,
    /@tangle-network\/agent-eval\/contract/,
    'loop must import the run-analysis bridge from the /contract subpath',
  )
  assert.match(
    loop,
    /export async function analyzeOptimization\b/,
    'loop must expose analyzeOptimization as the scaffold-level run-analysis entrypoint',
  )

  const barrel = readFileSync(
    join(LAYERS_DIR, 'auto-research/files/src/eval/auto-research/index.ts'),
    'utf8',
  )
  assert.match(
    barrel,
    /\brunMultiShotTrajectoryOptimization\b/,
    'barrel must re-export the multi-shot wrapper',
  )
  assert.match(barrel, /\banalyzeOptimization\b/, 'barrel must re-export the RL-bridge wrapper')
})

test('tier1 keywords are eval-suffixed multi-word phrases (no bare nouns)', () => {
  // Per Gen-15 W1 spec: tier1 keywords must be eval-suffixed multi-word phrases
  // like `eval-harness-ts`, never bare nouns like `eval` or `rubric`. Bare
  // nouns explode tier1 overlap — a `rubric` tier1 collides with every
  // judge-rubric variant the registry will ever ship.
  const FAMILY_BARE_BANLIST = new Set(['eval', 'rubric', 'judge', 'scenario', 'gate', 'harness'])
  const family = loadFamilyManifest()
  const familyTier1 = family.tieredKeywords?.tier1 ?? []
  assert.ok(familyTier1.length > 0, 'family must declare tier1 keywords')
  for (const kw of familyTier1) {
    assert.ok(
      !FAMILY_BARE_BANLIST.has(kw),
      `family tier1 keyword "${kw}" is a bare noun — must be multi-word eval-suffixed phrase`,
    )
    assert.ok(kw.includes('-') || kw.includes(' '), `family tier1 "${kw}" must be multi-word`)
  }
  for (const layerId of ['scenarios', 'judge-rubric', 'regression']) {
    const mf = loadLayerManifest(layerId)
    const t1 = mf.tieredKeywords?.tier1 ?? []
    for (const kw of t1) {
      assert.ok(
        !FAMILY_BARE_BANLIST.has(kw),
        `layer ${layerId} tier1 keyword "${kw}" is a bare noun — banned`,
      )
    }
  }
})

test('no tier1 keyword collisions across new family + layers + existing registry', () => {
  // Per the muffled-gate / overlap-routing pattern: two families (or family
  // + layer) sharing a tier1 keyword strand routing — operator prompts that
  // hit the keyword resolve nondeterministically. Surface every overlap.
  const newKeywords = new Map<string, string[]>()
  const family = loadFamilyManifest()
  for (const kw of family.tieredKeywords?.tier1 ?? []) {
    newKeywords.set(kw, ['family:agent-eval-harness-ts'])
  }
  for (const layerId of ['scenarios', 'judge-rubric', 'regression']) {
    const mf = loadLayerManifest(layerId)
    for (const kw of mf.tieredKeywords?.tier1 ?? []) {
      const arr = newKeywords.get(kw) ?? []
      arr.push(`layer:agent-eval:${layerId}`)
      newKeywords.set(kw, arr)
    }
  }
  // Walk every family in the registry and check overlap with our new tier1s.
  const FAMILIES = readdirSync(join(REPO, 'registry/families')).filter(
    (f) => !f.startsWith('.') && f !== 'agent-eval-harness-ts',
  )
  const collisions: string[] = []
  for (const fam of FAMILIES) {
    const mfPath = join(REPO, 'registry/families', fam, 'manifest.json')
    if (!existsSync(mfPath)) continue
    const mf = JSON.parse(readFileSync(mfPath, 'utf8'))
    const t1: string[] = mf.tieredKeywords?.tier1 ?? []
    for (const kw of t1) {
      if (newKeywords.has(kw)) {
        collisions.push(`"${kw}" — ${fam} <-> ${newKeywords.get(kw)!.join(',')}`)
      }
    }
  }
  assert.deepEqual(
    collisions,
    [],
    `tier1 keyword collisions (routing ambiguity):\n  ${collisions.join('\n  ')}`,
  )
})
