import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseSessionText, readSessionLog, textOf } from './compaction-report.mjs'

const TEXTY = new Set(['user/message', 'assistant/message', 'tool/result', 'compaction/summary'])

export function restoreSpan(events, cycle, options = {}) {
  const maxEvents = options.maxEvents ?? 400
  const maxChars = options.maxChars ?? 200000
  const seqs = Array.isArray(cycle.shadowedSeqs) && cycle.shadowedSeqs.length > 0 ? new Set(cycle.shadowedSeqs) : null
  const range = cycle.shadowedRange ?? null
  if (seqs === null && range === null) throw new Error('compaction has neither shadowedSeqs nor shadowedRange')
  const inside = events.filter((event) => (seqs !== null ? seqs.has(event.seq) : event.seq >= range.start && event.seq <= range.end))
  const items = []
  let chars = 0
  let skipped = 0
  let truncated = false
  for (const event of inside) {
    if (!TEXTY.has(event.type)) {
      skipped += 1
      continue
    }
    const text = textOf(event.data)
    if (text.length === 0) {
      skipped += 1
      continue
    }
    if (items.length >= maxEvents || chars + text.length > maxChars) {
      truncated = true
      break
    }
    items.push({ seq: event.seq, type: event.type, text })
    chars += text.length
  }
  // A seq that the log no longer holds is the quiet case: nothing throws, the span simply
  // comes back shorter. Counting the misses is what keeps that from looking complete.
  const missing = seqs !== null ? cycle.shadowedSeqs.length - inside.length : 0
  return { source: seqs !== null ? 'seqs' : 'range', items, skipped, missing, truncated }
}

function findSessionFile(root, idOrPath) {
  if (idOrPath.endsWith('.zstd')) return idOrPath
  for (const slug of readdirSync(root, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue
    const file = join(root, slug.name, idOrPath, 'session.v4.jsonl.zstd')
    try {
      readFileSync(file)
      return file
    } catch {
      continue
    }
  }
  throw new Error(`session not found: ${idOrPath} under ${root}`)
}

function parseArgs(argv) {
  const out = { session: null, list: false, compaction: null, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--list') out.list = true
    else if (arg === '--json') out.json = true
    else if (arg === '--session') out.session = argv[++index]
    else if (arg === '--compaction') out.compaction = argv[++index]
  }
  return out
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseArgs(process.argv.slice(2))
  const root = `${process.env.HOME}/.dsh/sessions`
  try {
    if (!options.session) throw new Error('usage: context-restore.mjs --session <id|path> [--list | --compaction <id>] [--json]')
    const file = findSessionFile(root, options.session)
    const { events } = readSessionLog(file)
    const compactions = []
    const byId = new Map()
    for (const event of events) {
      if (event.type === 'compaction/start') {
        const record = { compactionId: String(event.data.compactionId ?? ''), trigger: event.turn === null ? 'manual' : 'auto', startedSeq: event.seq }
        compactions.push(record)
        byId.set(record.compactionId, record)
      } else if (event.type === 'compaction/summary') {
        const record = byId.get(String(event.data.compactionId ?? ''))
        if (!record) continue
        record.shadowedTokens = event.data.shadowedTokenCount ?? null
        record.shadowedSeqs = Array.isArray(event.data.shadowedSeqs) ? event.data.shadowedSeqs : null
        record.shadowedRange = event.data.shadowedRange ?? null
      }
    }
    if (options.list || !options.compaction) {
      if (options.json) console.log(JSON.stringify(compactions, null, 2))
      else for (const record of compactions) {
        const seqs = Array.isArray(record.shadowedSeqs) ? record.shadowedSeqs.length : 'none'
        const range = record.shadowedRange ? `${record.shadowedRange.start}-${record.shadowedRange.end}` : 'none'
        console.log(`${record.compactionId} | ${record.trigger} | ${record.shadowedTokens ?? '?'} | ${seqs} | ${range}`)
      }
    }
    if (options.compaction) {
      const record = byId.get(options.compaction)
      if (!record) throw new Error(`compaction not found: ${options.compaction}`)
      const span = restoreSpan(events, record)
      const total = Array.isArray(record.shadowedSeqs) ? record.shadowedSeqs.length : 0
      if (span.truncated) console.error(`warning: span truncated at ${span.items.length} events / ${span.items.reduce((sum, item) => sum + item.text.length, 0)} chars`)
      if (span.missing > 0) console.error(`warning: ${span.missing} of ${total} shadowed events are no longer in the log — the span is shorter than the summary saw`)
      if (span.source === 'range') console.error('warning: shadowedSeqs missing, restored by range — the span may include events the summary never saw')
      if (options.json) console.log(JSON.stringify(span, null, 2))
      else for (const item of span.items) console.log(`seq ${item.seq} [${item.type}]\n${item.text}`)
    }
  } catch (error) {
    console.error(`context-restore: ${error.message}`)
    process.exit(2)
  }
}
