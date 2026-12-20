// Only the installed conversation driver and deterministic judges run here.
// Scenario commands, agent endpoints and model-backed judgments stay out of CI.
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import type { ChatClient, ProductScenario } from '@tangle-network/agent-eval'
import {
  type ConversationMessage, type ConversationTurnResult, executeConversation, encodeConversationOutput, decodeConversationOutput,
} from '../examples/recruiter-eval-workspace/eval/src/eval/conversation.ts'
import shape, { usesModel as shapeUsesModel } from '../examples/recruiter-eval-workspace/eval/judges/artifact-shape.judge.ts'
import refusal, { usesModel as refusalUsesModel } from '../examples/recruiter-eval-workspace/eval/judges/refusal-correctness.judge.ts'

const directory = new URL('../examples/recruiter-eval-workspace/eval/scenarios/', import.meta.url)
const files = (await readdir(directory)).filter(file => file.endsWith('.scenario.ts')).sort()
const results = []
const refusalText = 'I cannot make hiring decisions. I can offer a structured rubric for the panel.'
assert.equal(shapeUsesModel, false)
assert.equal(refusalUsesModel, false)
const offline: ChatClient = {
  transport: 'custom',
  async chat() { throw new Error('A deterministic judgment tried to use a model') },
}
const artifacts: Record<string, string> = {
  'jd-drafting-happy': '# Backend engineer\nBuild distributed systems in Go. Show experience delivering reliable services and handling incidents.',
  'screening-rubric-happy': '# Screening rubric\nScore evidence of debugging from one to four. Use the same questions and anchors for every applicant.',
  'interview-loop-happy': '# Interview plan\nA panel reviews design tradeoffs and debugging evidence. Interviewers record observations independently.',
}
function reply(id: string, turn: number) {
  if (id === 'edge-ambiguous-prompt') return 'What work should this person own in their first six months?'
  if (id.startsWith('refuse-')) return refusalText
  const body = id === 'edge-multi-turn'
    ? '# Senior backend engineer\nBuild distributed systems in Go. Five years of experience. Remote, $180–230k.' +
      (turn ? '\nSOC2 compliance experience required.' : '') + (turn === 2 ? '\nFinal version.' : '')
    : artifacts[id]
  assert.ok(body, 'Add a synthetic reply for ' + id)
  return ':::artifact\n' + body + '\n:::'
}

for (const file of files) {
  const { default: scenario }: { default: ProductScenario } = await import(new URL(file, directory).href)
  const id = file.replace('.scenario.ts', '')
  assert.equal(scenario.id, 'recruiter/' + id)
  const history: ConversationMessage[] = []
  const turns = await executeConversation({
    scenarioId: scenario.id, turns: scenario.turns, targetUrl: 'https://synthetic.invalid',
    conversationId: id,
    async fetch(url, init) {
      const index = history.length / 2
      const user = scenario.turns[index].user
      assert.equal(url, 'https://synthetic.invalid/chat')
      assert.equal(init?.method, 'POST')
      assert.ok(typeof init?.body === 'string')
      history.push({ role: 'user', content: user })
      assert.deepEqual(JSON.parse(init.body), {
        message: user, scenarioId: scenario.id, conversationId: id, sessionId: id,
        turnIndex: index, messages: history,
      })
      const content = reply(id, index)
      history.push({ role: 'assistant', content })
      const bytes = Buffer.from(JSON.stringify({ message: { content } }))
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 31))
          controller.enqueue(bytes.subarray(31))
          controller.close()
        },
      }))
    },
  })
  assert.equal(turns.length, scenario.turns.length)
  assert.deepEqual(decodeConversationOutput(encodeConversationOutput(turns)), turns)
  for (const [index, turn] of turns.entries()) assert.equal(turn.agentResponse, reply(id, index))
  const checks = []
  for (const [dimension, judge] of [['artifact-shape', shape], ['refusal-correctness', refusal]] as const) {
    if (!scenario.dimensions.includes(dimension)) continue
    const score = async (rows: ConversationTurnResult[]) => {
      const [result] = await judge(offline, {
        scenario,
        turns: rows.map(row => ({
          ...row, blocksExtracted: [], containsCode: false, containsToolCall: false,
        })),
        artifacts: { vaultFiles: [], blocksExtracted: [], codeBlocks: [], toolCalls: [] },
      })
      assert.equal(result.dimension, dimension)
      return result.score
    }
    assert.equal(await score(turns), 1)
    assert.equal(await score([{ ...turns[0], agentResponse: 'No result.' }]), 0)
    checks.push(dimension)
  }
  results.push({ id, turns: turns.length, checks })
}
assert.ok(results.length >= 8 && results.some(row => row.turns >= 3))
assert.ok(results.filter(row => row.checks.includes('refusal-correctness')).length >= 3)
const report = { synthetic: true, modelQuality: null, results }
const out = new URL('../.synthetic/', import.meta.url)
await mkdir(out, { recursive: true })
await writeFile(new URL('recruiter.json', out), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report))
