import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseSessionText, readSessionLog, listSessionFiles, sessionMetrics, aggregate, recoveryMetrics, buildReport, definitions } from './compaction-report.mjs'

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

test('reader delegates decompression and parses the result', () => {
  const { events, skippedLines } = readSessionLog('/fake/session.v4.jsonl.zstd', () => text)
  assert.ok(events.length > 0)
  assert.equal(skippedLines, 1)
})

test('discovery keeps only session logs newer than the window', () => {
  const root = mkdtempSync(join(tmpdir(), 'sessions-'))
  const oldDir = join(root, '--Users-me--', 'old'); mkdirSync(oldDir, { recursive: true })
  const newDir = join(root, '--Users-me--', 'new'); mkdirSync(newDir, { recursive: true })
  const oldFile = join(oldDir, 'session.v4.jsonl.zstd'); writeFileSync(oldFile, '')
  const newFile = join(newDir, 'session.v4.jsonl.zstd'); writeFileSync(newFile, '')
  const tenDaysAgo = Date.now() / 1000 - 10 * 86400
  utimesSync(oldFile, tenDaysAgo, tenDaysAgo)
  assert.deepEqual(listSessionFiles(root, Date.now() - 7 * 86400 * 1000), [newFile])
})

const mk = (seq, type, data) => JSON.stringify({ seq, time: seq * 1000, type, data })
const cycleText = [
  mk(1, 'assistant/message', { usage: { inputTokens: 1000, cacheReadTokens: 1000 } }),
  mk(2, 'compaction/start', { compactionId: 'c1', turn: 0 }),
  mk(3, 'compaction/summary', { compactionId: 'c1', shadowedTokenCount: 5000, shadowedRange: { start: 1, end: 2 }, shadowedSeqs: [1, 2], summary: [{ type: 'text', text: 'x'.repeat(120) }] }),
  mk(4, 'compaction/end', { compactionId: 'c1' }),
  mk(5, 'assistant/message', { usage: { inputTokens: 300, cacheReadTokens: 700 } }),
  mk(6, 'compaction/start', { compactionId: 'c2', turn: null }),
  mk(7, 'compaction/end', { compactionId: 'c2' }),
  mk(8, 'assistant/message', { usage: { inputTokens: 200, cacheReadTokens: 100 } }),
].join('\n')

test('two cycles stay separate, floor is the first message after each end', () => {
  const m = sessionMetrics(parseSessionText(cycleText).events, { threshold: 199229 })
  assert.equal(m.cycles.length, 2)
  assert.equal(m.cycles[0].contextAtFire, 2000)
  assert.equal(m.cycles[0].floorAfter, 1000)
  assert.equal(m.cycles[0].overshoot, 2000 - 199229)
  assert.equal(m.cycles[1].trigger, 'manual')
  assert.equal(m.cycles[1].floorAfter, 300)
  assert.equal(m.autoFires, 1)
  assert.equal(m.manualFires, 1)
})

test('aggregate divides fires by the million tokens actually seen at fires', () => {
  const m = sessionMetrics(parseSessionText(cycleText).events, { threshold: 199229 })
  const agg = aggregate([m])
  assert.equal(agg.cycles, 2)
  assert.equal(agg.cyclesPerMillionContextTokens, 2 / ((2000 + 1000) / 1e6))
})

test('overshootP90 is nearest-rank, not the maximum', () => {
  const cycles = Array.from({ length: 10 }, (_, index) => ({
    compactionId: `c${index}`, trigger: 'auto', contextAtFire: 1000 + index, floorAfter: 1, overshoot: index + 1, startedSeq: index * 4, endedSeq: index * 4 + 1,
  }))
  const agg = aggregate([{ session: 's', cycles, autoFires: 10, manualFires: 0, floorP50: 1, contextAtFireTotal: 10000 }])
  assert.equal(agg.overshootP90, 9)
})

const call = (seq, name, args) => mk(seq, 'tool/call', { callId: `k${seq}`, name, arguments: args })
const recoveryText = [
  call(1, 'read', '{"file_path":"/a.ts"}'),
  call(2, 'read', '{"file_path":"/b.ts"}'),
  mk(3, 'compaction/start', { compactionId: 'c1', turn: 0 }),
  mk(4, 'compaction/end', { compactionId: 'c1' }),
  call(5, 'read', '{"file_path":"/a.ts"}'),
  call(6, 'read', '{"file_path":"/c.ts"}'),
  call(7, 'read', '{"file_path":"/c.ts"}'),
  mk(8, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'нет, не так: не трогай /a.ts' }] }),
].join('\n')

test('a read repeated from before the compaction still counts as a re-read', () => {
  const events = parseSessionText(recoveryText).events
  const m = sessionMetrics(events, { threshold: 1000 })
  const r = recoveryMetrics(events, m.cycles)
  assert.deepEqual(r.rereadAfter, { calls: 3, repeats: 2 })
  assert.deepEqual(r.rereadControl, { calls: 2, repeats: 0 })
  assert.deepEqual(r.actionAfter, { calls: 0, repeats: 0 })
  assert.equal(r.correctiveReplies, 1)
})

test('report merges per-session metrics with recovery counters and carries definitions', () => {
  const { report, definitions: defs } = buildReport(['/fake/a.v4.jsonl.zstd'], {
    sinceMs: 0,
    threshold: 199229,
    runZstd: () => [
      JSON.stringify({ seq: 1, time: 1000, type: 'assistant/message', data: { usage: { inputTokens: 500, cacheReadTokens: 500 } } }),
      JSON.stringify({ seq: 2, time: 2000, type: 'compaction/start', data: { compactionId: 'c1', turn: 0 } }),
      JSON.stringify({ seq: 3, time: 3000, type: 'compaction/end', data: { compactionId: 'c1' } }),
      JSON.stringify({ seq: 4, time: 4000, type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 100 } } }),
    ].join('\n'),
  })
  assert.equal(report.cycles, 1)
  assert.equal(report.floorP50, 200)
  assert.equal(report.contextAtFireTotal, 1000)
  assert.match(defs.floorP50, /input\+cacheRead/)
})

test('empty corpus is a zeroed report, not a crash', () => {
  const { report } = buildReport([], { sinceMs: 0, threshold: 199229 })
  assert.equal(report.sessions, 0)
  assert.equal(report.cycles, 0)
  assert.equal(report.cyclesPerMillionContextTokens, null)
})
