#!/usr/bin/env node
// Exercise the HTTP contract and save one agent-eval trace per scenario.
// CI supplies local streamed responses and stores protocol evidence separately.
// Outside CI an operator can choose an existing service or start the scaffold.
//
// Usage:
//   node tests/eval/run-eval.mjs
//   node tests/eval/run-eval.mjs --no-spawn --base http://localhost:3000
//   node tests/eval/run-eval.mjs --threshold 0.8

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  InMemoryTraceStore,
  TraceEmitter,
} from '@tangle-network/agent-eval'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const argv = process.argv.slice(2)
const arg = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const SYNTHETIC = argv.includes('--synthetic')
if ((process.env.CI || process.env.GITHUB_ACTIONS || process.env.GITHUB_RUN_ID) && !SYNTHETIC) {
  throw new Error('CI requires --synthetic. It cannot start or connect to an agent.')
}
if (SYNTHETIC && (argv.includes('--base') || argv.includes('--no-spawn'))) {
  throw new Error('Synthetic checks own the target')
}
const NO_SPAWN = argv.includes('--no-spawn')
const PORT = Number(process.env.EVAL_PORT ?? '3100')
const LIVE_BASE = arg('--base', `http://127.0.0.1:${PORT}`)
const THRESHOLD = Number(arg('--threshold', process.env.EVAL_THRESHOLD ?? '0.7'))
const START_CMD = process.env.EVAL_START_CMD ?? 'pnpm start'

async function loadScenarios() {
  const raw = await readFile(resolve(ROOT, 'tests/eval/scenarios.json'), 'utf8')
  return JSON.parse(raw)
}

async function waitForReady(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return true
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

// Use the same HTTP parser for both paths. Never pass a scenario to a shell
// or follow a redirect out of the selected service.
async function checkHttp(scenario, base) {
  const url = new URL(scenario.path ?? '/', base)
  if (url.origin !== new URL(base).origin) throw new Error('Scenario changed target origin')
  const post = scenario.kind === 'http-post'
  if (!post && scenario.kind !== 'http-get') throw new Error('Unsupported scenario kind')
  const response = await fetch(url, {
    method: post ? 'POST' : 'GET',
    ...(post ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(scenario.body ?? {}) } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(scenario.timeoutMs ?? 15_000),
  })
  const text = await response.text()
  const expect = scenario.assert ?? {}
  if (expect.status !== undefined && response.status !== expect.status)
    throw new Error(`Expected ${expect.status}, got ${response.status}`)
  if (expect.statusIn && !expect.statusIn.includes(response.status))
    throw new Error(`Unexpected status ${response.status}`)
  if (expect.minResponseChars !== undefined && text.length < expect.minResponseChars)
    throw new Error('Response too short')
  if (expect.requireJson || expect.jsonShape) {
    let value
    try { value = JSON.parse(text) } catch { throw new Error('Expected JSON') }
    for (const [key, types] of Object.entries(expect.jsonShape ?? {})) {
      const field = value && Object.hasOwn(value, key) ? value[key] : undefined
      const actual = Array.isArray(field) ? 'array' : field === null ? 'null' : typeof field
      if (![types].flat().includes(actual)) throw new Error(`Unexpected ${key} type ${actual}`)
    }
  }
}

async function runAgentSubprocess() {
  const [cmd, ...args] = START_CMD.split(' ')
  const env = { ...process.env, PORT: String(PORT) }
  const child = spawn(cmd, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += String(d) })
  return { child, getStderr: () => stderr }
}

// Local protocol peer, independent of the scaffold's app and its credentials.
async function syntheticService() {
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.method === 'GET' && req.url === '/health') return res.end('{"status":"ok"}')
    if (req.method !== 'POST' || req.url !== '/run') {
      res.statusCode = 404
      return res.end('{"error":"unsupported synthetic route"}')
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let task
    try { task = JSON.parse(Buffer.concat(chunks).toString()).task } catch { task = null }
    if (typeof task !== 'string' || !task.trim()) {
      res.statusCode = 422
      return res.end('{"error":"missing task"}')
    }
    res.write('{"messages":[],"draft":')
    res.end(JSON.stringify('Synthetic draft for ' + task) + '}')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server
}

async function main() {
  const { scenarios } = await loadScenarios()
  if (!scenarios.length || scenarios.some(s => !Number.isFinite(s.weight ?? 1) || (s.weight ?? 1) <= 0))
    throw new Error('Expected scenarios with positive weights')
  if (!Number.isFinite(THRESHOLD) || THRESHOLD < 0 || THRESHOLD > 1)
    throw new Error('Threshold must be between 0 and 1')
  let agentProc = null
  const fixture = SYNTHETIC ? await syntheticService() : null
  const BASE = fixture ? 'http://127.0.0.1:' + fixture.address().port : LIVE_BASE
  try {
    if (!fixture && !NO_SPAWN) {
      agentProc = await runAgentSubprocess()
      const ready = await waitForReady(BASE)
      if (!ready) {
        console.error(`[run-eval] agent did not respond on ${BASE} within 30s`)
        console.error(agentProc.getStderr().slice(-1200))
        process.exit(2)
      }
    }

    const store = new InMemoryTraceStore()
    const results = []
    for (const s of scenarios) {
      const trace = new TraceEmitter(store)
      await trace.startRun({ scenarioId: s.id, tags: { weight: String(s.weight ?? 1), synthetic: String(SYNTHETIC) } })
      let failureClass = 'success'
      let stderr = ''
      try {
        await checkHttp(s, BASE)
      } catch (error) {
        failureClass = error.name === 'TimeoutError' ? 'timeout' : 'format_drift'
        stderr = error.message
      }
      const passed = failureClass === 'success'
      const score = Number(passed)
      await trace.endRun({ pass: passed, score, failureClass })
      const run = await store.getRun(trace.runId)
      if (run?.outcome?.pass !== passed) throw new Error('Scenario outcome was not saved')
      results.push({
        id: s.id, description: s.description ?? null, passed, score, failureClass,
        weight: s.weight ?? 1, exitCode: passed ? 0 : 1, stderr, runId: trace.runId,
      })
      console.log(`  ${passed ? '✓' : '✗'} ${s.id} — ${passed ? 'ok' : stderr}`)
    }

    const totalWeight = results.reduce((a, r) => a + r.weight, 0) || 1
    const weighted = results.reduce((a, r) => a + r.score * r.weight, 0)
    const aggregate = weighted / totalWeight
    const scorecard = {
      timestamp: new Date().toISOString(),
      baseUrl: BASE,
      synthetic: SYNTHETIC,
      aggregate,
      passCount: results.filter((r) => r.passed).length,
      totalCount: results.length,
      threshold: THRESHOLD,
      results,
      tracedRuns: await store.listRuns(),
    }

    const outDir = resolve(ROOT, SYNTHETIC ? '.synthetic/http' : '.evolve/eval')
    if (!existsSync(outDir)) await mkdir(outDir, { recursive: true })
    await writeFile(resolve(outDir, 'latest.json'), JSON.stringify(scorecard, null, 2))
    await writeFile(
      resolve(outDir, `${scorecard.timestamp.replace(/[:.]/g, '-')}.json`),
      JSON.stringify(scorecard, null, 2),
    )
    console.log(`\naggregate=${aggregate.toFixed(3)} pass=${scorecard.passCount}/${scorecard.totalCount} threshold=${THRESHOLD}`)
    process.exitCode = aggregate < THRESHOLD ? 1 : 0
  } finally {
    fixture?.close()
    if (agentProc?.child && !agentProc.child.killed) {
      try { agentProc.child.kill('SIGTERM') } catch {}
    }
  }
}

main().catch((err) => {
  console.error('[run-eval] fatal:', err)
  process.exit(2)
})
