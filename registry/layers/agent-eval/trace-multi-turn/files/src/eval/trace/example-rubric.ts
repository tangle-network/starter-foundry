/**
 * Example StepRubric set for multi-turn agent eval.
 *
 *   - `outputLengthRubric`  — LLM output is neither empty nor endless.
 *   - `toolSuccessRubric`   — tool calls succeed.
 *   - `toolNonRedundantRubric` — no tool call repeats an earlier one.
 *   - `relevanceRubric`     — LLM span output should reference the user's
 *                             current turn (cheap keyword overlap proxy).
 *   - `progressTowardGoalRubric` — assistant outputs should monotonically
 *                                  reduce the gap between the user's stated
 *                                  goal and the run's intermediate state.
 *
 * Customize for your domain. These are intentionally generic.
 */

import type { StepRubric } from './per-turn-scorer.js'

export const outputLengthRubric = (args: {
  minChars: number
  maxChars: number
  weight?: number
}): StepRubric => ({
  id: 'output-length',
  kinds: ['llm'],
  weight: args.weight ?? 1,
  grade: async ({ step: { span } }) => {
    if (span.kind !== 'llm') return null
    const length = span.output?.length ?? 0
    const score =
      length < args.minChars
        ? length / args.minChars
        : Math.max(0, 1 - Math.max(0, length - args.maxChars) / args.maxChars)
    return { score, rationale: `${length} characters` }
  },
})

export const toolSuccessRubric = (args: { weight?: number } = {}): StepRubric => ({
  id: 'tool-success',
  kinds: ['tool'],
  weight: args.weight ?? 1,
  grade: async ({ step: { span } }) =>
    span.kind !== 'tool'
      ? null
      : span.status === 'error'
        ? { score: 0, rationale: `error: ${span.error ?? 'unknown'}` }
        : { score: 1, rationale: `${span.toolName} ok` },
})

export const toolNonRedundantRubric = (args: { weight?: number } = {}): StepRubric => ({
  id: 'tool-non-redundant',
  kinds: ['tool'],
  weight: args.weight ?? 1,
  grade: async ({ step: { span }, prior }) => {
    if (span.kind !== 'tool') return null
    const call = JSON.stringify([span.toolName, span.args])
    const repeats = prior.filter(
      ({ span: p }) => p.kind === 'tool' && JSON.stringify([p.toolName, p.args]) === call,
    ).length
    return { score: Math.max(0, 1 - repeats * 0.5), rationale: `${repeats} earlier identical calls` }
  },
})

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'as', 'by', 'this', 'that',
  'it', 'its', 'i', 'you', 'we', 'they', 'he', 'she', 'them', 'us', 'me',
])

const tokenize = (s: string): Set<string> => {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOPWORDS.has(t)),
  )
}

const jaccard = (a: Set<string>, b: Set<string>): number => {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const t of a) if (b.has(t)) inter += 1
  return inter / (a.size + b.size - inter)
}

/**
 * Reward LLM responses whose token set overlaps the most recent user turn.
 * Cheap, deterministic, no LLM call. Pairs with stricter LLM-judged rubrics.
 */
export const relevanceRubric = (args: { weight?: number } = {}): StepRubric => ({
  id: 'relevance',
  kinds: ['llm'],
  weight: args.weight ?? 1,
  grade: async (ctx) => {
    const span = ctx.step.span
    if (span.kind !== 'llm') return null
    const lastUser = [...span.messages].reverse().find((m) => m.role === 'user')
    if (!lastUser?.content) return null
    const output = span.output ?? ''
    if (!output) return null
    const score = jaccard(tokenize(lastUser.content), tokenize(output))
    return {
      score,
      rationale: `jaccard=${score.toFixed(3)} between user turn and assistant output`,
    }
  },
})

/**
 * Reward assistant outputs that reference the goal phrase (declared in the
 * scenario's first user message). A flat or decreasing referenceability
 * score across turns indicates topical drift.
 */
export const progressTowardGoalRubric = (args: { goalPhrase: string; weight?: number }): StepRubric => {
  const goalTokens = tokenize(args.goalPhrase)
  return {
    id: 'progress-toward-goal',
    kinds: ['llm'],
    weight: args.weight ?? 1,
    grade: async (ctx) => {
      const span = ctx.step.span
      if (span.kind !== 'llm') return null
      const output = span.output ?? ''
      if (!output) return null
      const overlap = jaccard(goalTokens, tokenize(output))
      return {
        score: overlap,
        rationale: `goal-token overlap=${overlap.toFixed(3)}`,
      }
    },
  }
}

/**
 * Default rubric set.
 * Pass a `goalPhrase` from the scenario's success criteria.
 */
export const defaultStepRubrics = (goalPhrase: string): StepRubric[] => [
  outputLengthRubric({ minChars: 16, maxChars: 4000, weight: 0.5 }),
  toolSuccessRubric({ weight: 1 }),
  toolNonRedundantRubric({ weight: 1 }),
  relevanceRubric({ weight: 1 }),
  progressTowardGoalRubric({ goalPhrase, weight: 1.5 }),
]
