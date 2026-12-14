import test from 'node:test'
import assert from 'node:assert/strict'
import { restoreSpan } from './context-restore.mjs'

const ev = (seq, type, data) => ({ seq, type, data })

test('restore uses the authoritative seq list and keeps verbatim text of both messages', () => {
  const events = [
    ev(1, 'user/message', { content: [{ type: 'text', text: 'keep this exact wording' }] }),
    ev(2, 'assistant/message', { message: { content: [{ type: 'text', text: 'second message text' }] } }),
    ev(3, 'hook/claude-code', { hook: 'stop' }),
    ev(4, 'user/message', { content: [{ type: 'text', text: 'outside the span' }] }),
  ]
  const out = restoreSpan(events, { shadowedSeqs: [1, 2, 3] }, { maxEvents: 10, maxChars: 1000 })
  assert.equal(out.source, 'seqs')
  assert.equal(out.items.length, 2)
  assert.equal(out.items[0].text, 'keep this exact wording')
  assert.equal(out.items[1].text, 'second message text')
  assert.equal(out.skipped, 1)
})

test('restore falls back to the range when the seq list is absent and truncates loudly', () => {
  const events = [ev(1, 'user/message', { content: [] }), ev(2, 'user/message', { content: [{ type: 'text', text: 'x'.repeat(500) }] })]
  const out = restoreSpan(events, { shadowedSeqs: null, shadowedRange: { start: 1, end: 2 } }, { maxEvents: 10, maxChars: 100 })
  assert.equal(out.source, 'range')
  assert.equal(out.truncated, true)
  assert.equal(out.items.length, 0)
})

test('a span that fits is returned whole and not flagged as truncated', () => {
  const events = [ev(1, 'user/message', { content: [{ type: 'text', text: 'short one' }] })]
  const out = restoreSpan(events, { shadowedSeqs: [1] }, { maxEvents: 10, maxChars: 100 })
  assert.equal(out.items.length, 1)
  assert.equal(out.truncated, false)
})

test('a nested checkpoint summary is restored, not silently dropped', () => {
  const events = [ev(1, 'compaction/summary', { summary: [{ type: 'text', text: 'важно' }] })]
  const out = restoreSpan(events, { shadowedSeqs: [1] }, { maxEvents: 5, maxChars: 100 })
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].text, 'важно')
  assert.equal(out.skipped, 0)
})

test('a shadowed seq that is no longer in the log is counted, not silently forgotten', () => {
  const events = [ev(1, 'user/message', { content: [{ type: 'text', text: 'kept' }] })]
  const out = restoreSpan(events, { shadowedSeqs: [1, 2] }, { maxEvents: 10, maxChars: 100 })
  assert.equal(out.items.length, 1)
  assert.equal(out.missing, 1)
  assert.equal(out.truncated, false)
})
