/**
 * HarnessConfig shape previously re-exported from agent-eval.
 * Still used internally by agent-eval's sandbox harness; not on the 2.0
 * public barrel. Starter keeps a matching local type for compose→eval.
 */

export interface HarnessConfig {
  /** Setup command (e.g. "pnpm install"). Non-zero exit fails the run. */
  setupCommand?: string
  /** Run command (e.g. "pnpm build"). */
  runCommand?: string
  /** Test command (e.g. "pnpm test --run"). Drives the test count + pass count. */
  testCommand?: string
  cwd?: string
  /** Max wall-clock per phase in ms. Default 10 minutes. */
  timeoutMs?: number
  /** Captured stdout + stderr cap, default 16 MiB; excess is dropped. */
  maxOutputBytes?: number
  image?: string
  env?: Record<string, string>
}
