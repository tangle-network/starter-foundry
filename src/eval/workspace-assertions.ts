/**
 * Workspace assertion helpers previously exported from agent-eval ≤0.145.3.
 * agent-eval 2.0 removed them; starter owns the thin projection over its own
 * WorkspaceSnapshot (see agent-eval CHANGELOG 0.149.x).
 */

export interface WorkspaceSnapshot {
  /** Vault files: logical path → content */
  files: Record<string, string>
  /** DB rows: table name → array of rows (post-validation) */
  rows: Record<string, Array<Record<string, unknown>>>
  /** KV entries: key → value */
  kv: Record<string, string>
  /** Free-form blob metadata for large binaries */
  blobs?: Record<
    string,
    {
      size: number
      hash?: string
      mimeType?: string
    }
  >
}

export interface WorkspaceAssertionResult {
  pass: boolean
  /** 0..1 — partial credit for assertions that admit it */
  score: number
  detail?: string
}

export interface WorkspaceAssertion {
  name: string
  description?: string
  check(snapshot: WorkspaceSnapshot): WorkspaceAssertionResult
}

/**
 * Assert a path is present in the snapshot's `files`/`blobs` maps.
 * Named apart from `src/lib/fs.ts#fileExists` (async disk probe).
 */
export function workspaceFileExists(path: string): WorkspaceAssertion {
  return {
    name: `file_exists:${path}`,
    check(snapshot) {
      const pass = path in snapshot.files || Boolean(snapshot.blobs && path in snapshot.blobs)
      return {
        pass,
        score: pass ? 1 : 0,
        detail: pass ? undefined : `No file at ${path}`,
      }
    },
  }
}

/** Run many assertions; return aggregate pass + mean score + per-assertion details. */
export function runAssertions(
  snapshot: WorkspaceSnapshot,
  assertions: WorkspaceAssertion[],
): {
  pass: boolean
  score: number
  results: Array<{ assertion: string; result: WorkspaceAssertionResult }>
} {
  const results = assertions.map((assertion) => ({
    assertion: assertion.name,
    result: assertion.check(snapshot),
  }))
  const pass = results.every((r) => r.result.pass)
  const score =
    results.length === 0
      ? 0
      : results.reduce((sum, r) => sum + r.result.score, 0) / results.length
  return { pass, score, results }
}
