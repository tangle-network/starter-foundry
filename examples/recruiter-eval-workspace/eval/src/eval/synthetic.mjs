// Exercise just the conversation protocol. Never import scenario commands or start an agent.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'

const baseline = process.argv.includes('--baseline')
const { executeConversation, decodeConversationOutput, encodeConversationOutput } =
  baseline ? await import('../../.synthetic/baseline.ts') : await import('./conversation.ts')
const messages = ['Draft the plan', 'Keep the review and add a deadline']
const answers = ['Review the draft', 'Review the draft by Friday ✓']
let requests = 0
const options = {
  targetUrl: 'https://synthetic.invalid', scenarioId: 'revision', conversationId: 'draft',
  turns: messages.map(user => ({ user })),
  async fetch(url, init) {
    const index = requests++
    assert.equal(url, 'https://synthetic.invalid/chat')
    const body = JSON.parse(init.body)
    assert.equal(init.method, 'POST')
    assert.equal(body.message, messages[index])
    assert.equal(body.conversationId, 'draft')
    assert.equal(body.turnIndex, index)
    assert.deepEqual(body.messages.filter(m => m.role === 'assistant').map(m => m.content), answers.slice(0, index))
    const bytes = Buffer.from(JSON.stringify({ reply: answers[index] }))
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, -4))
      controller.enqueue(bytes.subarray(-4))
      controller.close()
    } }))
  },
}
const turns = await executeConversation(options)
assert.equal(requests, 2)
assert.deepEqual(turns.map(t => t.agentResponse), answers)
assert.deepEqual(decodeConversationOutput(encodeConversationOutput(turns)), turns)
await assert.rejects(executeConversation({ ...options, fetch: async () => new Response('', { status: 429 }) }), /429/)
await assert.rejects(executeConversation({ ...options, fetch: async () => new Response('') }), /no content/)

const flows = ['history', 'text', 'trace', 'refusal', 'empty'].map(name => ({
  name, value: 1, target: 1, status: 'pass', productValueClaim: 'Fixture protocol only', direction: 'higher-better',
}))
const result = { product: 'synthetic-conversation', timestamp: new Date().toISOString(),
  aggregate: 1, coverage: '5/5', flows, synthetic: true, modelQuality: null }
await mkdir('.synthetic', { recursive: true })
const path = baseline ? '.synthetic/baseline.json' : '.synthetic/head.json'
await writeFile(path, JSON.stringify(result, null, 2) + '\n')
console.log('Synthetic conversation assertions passed', path)
