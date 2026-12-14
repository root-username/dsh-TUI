import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseSessionText } from './compaction-report.mjs'

const text = readFileSync(new URL('./compaction-fixtures/session-sample.jsonl', import.meta.url), 'utf8')

test('parser keeps millisecond time, drops the bad line and counts it', () => {
  const { events, skippedLines } = parseSessionText(text)
  assert.equal(skippedLines, 1)
  const first = JSON.parse(text.split('\n')[0])
  assert.equal(events[0].at, first.time)
  assert.ok(events.every((event) => event.at > 0))
})

test('parser exposes context size and the user source', () => {
  const { events } = parseSessionText(text)
  const assistant = events.find((event) => event.type === 'assistant/message' && event.data.usage && event.data.usage.cacheReadTokens)
  assert.equal(assistant.contextTokens, assistant.data.usage.inputTokens + assistant.data.usage.cacheReadTokens)
  const user = events.find((event) => event.type === 'user/message')
  assert.equal(user.source, user.data.source.kind)
})

test('auto and manual compactions are distinguishable by turn', () => {
  const auto = parseSessionText(JSON.stringify({ seq: 1, time: 1, type: 'compaction/start', data: { compactionId: 'a', turn: 0 } })).events[0]
  const manual = parseSessionText(JSON.stringify({ seq: 1, time: 1, type: 'compaction/start', data: { compactionId: 'b', turn: null } })).events[0]
  assert.equal(auto.turn, 0)
  assert.equal(manual.turn, null)
})
