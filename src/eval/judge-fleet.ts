/**
 * Judge-fleet helpers previously exported from agent-eval ≤0.145.3.
 * agent-eval 2.0 dropped the public SandboxJudge API; starter owns a
 * minimal local runner that execs each spec's testCommand and returns
 * the same result shape invokeJudgeFleet already consumes.
 */

import { cpus } from 'node:os'
import { spawn } from 'node:child_process'

import type { SandboxDriver } from '@tangle-network/agent-eval'

import type { HarnessConfig } from './harness-config.js'

export type SandboxJudgeKind = 'compiler' | 'test' | 'linter' | 'security'

export interface SandboxJudgeSpec {
  id: string
  kind: SandboxJudgeKind
  config: HarnessConfig
}

export interface SandboxPhaseResult {
  phase: 'setup' | 'run' | 'test'
  exitCode: number
  stdout: string
  stderr: string
  wallMs: number
  testsTotal?: number
  testsPassed?: number
  killedByTimeout?: boolean
  outputTruncated?: boolean
}

export interface SandboxHarnessResult {
  passed: boolean
  setup?: SandboxPhaseResult
  run?: SandboxPhaseResult
  test?: SandboxPhaseResult
  totalWallMs: number
  score: number
}

export interface SandboxJudgeResult {
  id: string
  kind: SandboxJudgeKind
  passed: boolean
  score: number
  summary: string
  detail: SandboxHarnessResult
}

export interface JudgeFleetOptions {
  driver?: SandboxDriver
  parallel?: boolean
  concurrency?: number
}

export function compilerJudge(id: string, config: HarnessConfig): SandboxJudgeSpec {
  return { id, kind: 'compiler', config }
}

export function testJudge(id: string, config: HarnessConfig): SandboxJudgeSpec {
  return { id, kind: 'test', config }
}

export function linterJudge(id: string, config: HarnessConfig): SandboxJudgeSpec {
  return { id, kind: 'linter', config }
}

export function securityJudge(id: string, config: HarnessConfig): SandboxJudgeSpec {
  return { id, kind: 'security', config }
}

function renderJudgeSummary(kind: SandboxJudgeKind, detail: SandboxHarnessResult): string {
  if (!detail.passed) return `${kind} judge failed`
  if (detail.test?.testsTotal) {
    return `${kind} judge passed ${detail.test.testsPassed}/${detail.test.testsTotal} tests`
  }
  return `${kind} judge passed`
}

async function execPhase(
  phase: SandboxPhaseResult['phase'],
  command: string | undefined,
  config: HarnessConfig,
  driver?: SandboxDriver,
): Promise<SandboxPhaseResult | undefined> {
  if (!command) return undefined
  if (driver) {
    return driver.exec(phase, command, config)
  }
  const timeoutMs = config.timeoutMs ?? 600_000
  const maxOutputBytes = config.maxOutputBytes ?? 16 * 1024 * 1024
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: config.cwd,
      env: { ...process.env, ...config.env },
      shell: true,
    })
    let stdout = ''
    let stderr = ''
    let truncated = false
    let killedByTimeout = false
    const timer = setTimeout(() => {
      killedByTimeout = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (target === 'stdout') {
        if (Buffer.byteLength(stdout) + chunk.length > maxOutputBytes) {
          truncated = true
          return
        }
        stdout += text
      } else {
        if (Buffer.byteLength(stderr) + chunk.length > maxOutputBytes) {
          truncated = true
          return
        }
        stderr += text
      }
    }
    child.stdout?.on('data', (c: Buffer) => append('stdout', c))
    child.stderr?.on('data', (c: Buffer) => append('stderr', c))
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({
        phase,
        exitCode: code ?? 1,
        stdout,
        stderr,
        wallMs: Date.now() - started,
        killedByTimeout,
        outputTruncated: truncated,
      })
    })
  })
}

async function runJudgeSpec(
  spec: SandboxJudgeSpec,
  driver?: SandboxDriver,
): Promise<SandboxJudgeResult> {
  const setup = await execPhase('setup', spec.config.setupCommand, spec.config, driver)
  if (setup && (setup.exitCode !== 0 || setup.killedByTimeout)) {
    const detail: SandboxHarnessResult = {
      passed: false,
      setup,
      totalWallMs: setup.wallMs,
      score: 0,
    }
    return {
      id: spec.id,
      kind: spec.kind,
      passed: false,
      score: 0,
      summary: renderJudgeSummary(spec.kind, detail),
      detail,
    }
  }

  const run = await execPhase('run', spec.config.runCommand, spec.config, driver)
  if (run && (run.exitCode !== 0 || run.killedByTimeout)) {
    const totalWallMs = (setup?.wallMs ?? 0) + run.wallMs
    const detail: SandboxHarnessResult = {
      passed: false,
      setup,
      run,
      totalWallMs,
      score: 0,
    }
    return {
      id: spec.id,
      kind: spec.kind,
      passed: false,
      score: 0,
      summary: renderJudgeSummary(spec.kind, detail),
      detail,
    }
  }

  const test = await execPhase('test', spec.config.testCommand, spec.config, driver)
  const totalWallMs = (setup?.wallMs ?? 0) + (run?.wallMs ?? 0) + (test?.wallMs ?? 0)
  const passed = Boolean(test) && test!.exitCode === 0 && !test!.killedByTimeout
  const detail: SandboxHarnessResult = {
    passed,
    setup,
    run,
    test,
    totalWallMs,
    score: passed ? 1 : 0,
  }
  return {
    id: spec.id,
    kind: spec.kind,
    passed,
    score: detail.score,
    summary: renderJudgeSummary(spec.kind, detail),
    detail,
  }
}

export async function runJudgeFleet(
  specs: SandboxJudgeSpec[],
  options: JudgeFleetOptions = {},
): Promise<SandboxJudgeResult[]> {
  if (options.parallel === false) {
    const results: SandboxJudgeResult[] = []
    for (const spec of specs) results.push(await runJudgeSpec(spec, options.driver))
    return results
  }
  const concurrency = Math.max(1, options.concurrency ?? cpus().length)
  const results = new Array<SandboxJudgeResult>(specs.length)
  let cursor = 0
  async function worker() {
    while (true) {
      const i = cursor++
      if (i >= specs.length) return
      results[i] = await runJudgeSpec(specs[i]!, options.driver)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, specs.length) }, () => worker()),
  )
  return results
}
