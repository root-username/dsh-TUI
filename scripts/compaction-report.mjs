import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export function parseSessionText(text) {
  const events = []
  let skippedLines = 0
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let raw
    try {
      raw = JSON.parse(line)
    } catch {
      skippedLines += 1
      continue
    }
    const data = raw.data && typeof raw.data === 'object' ? raw.data : {}
    const event = {
      seq: Number(raw.seq),
      type: String(raw.type ?? ''),
      turn: data.turn === undefined ? null : data.turn,
      at: Number(raw.time ?? 0),
      data,
    }
    if (data.source && typeof data.source.kind === 'string') event.source = data.source.kind
    const usage = data.usage
    if (usage && Number.isInteger(usage.inputTokens)) {
      event.contextTokens = usage.inputTokens + Number(usage.cacheReadTokens ?? 0)
    }
    events.push(event)
  }
  return { events, skippedLines }
}

export function defaultRunZstd(file) {
  const bin = process.env.ZSTD ?? '/opt/homebrew/bin/zstd'
  const result = spawnSync(bin, ['-dc', '--', file], { maxBuffer: 512 * 1024 * 1024 })
  if (result.error) throw new Error(`zstd failed for ${file}: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`zstd exited ${result.status} for ${file}: ${String(result.stderr).trim()}`)
  return String(result.stdout)
}

export function readSessionLog(file, runZstd = defaultRunZstd) {
  return parseSessionText(runZstd(file))
}

export function listSessionFiles(root, sinceMs) {
  const out = []
  for (const slug of readdirSync(root, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue
    const slugDir = join(root, slug.name)
    for (const session of readdirSync(slugDir, { withFileTypes: true })) {
      if (!session.isDirectory()) continue
      const file = join(slugDir, session.name, 'session.v4.jsonl.zstd')
      try {
        if (statSync(file).mtimeMs >= sinceMs) out.push(file)
      } catch {
        continue
      }
    }
  }
  return out.sort()
}

export function sessionMetrics(events, options = {}) {
  const threshold = options.threshold ?? 199229
  const cycles = []
  let current = null
  let lastContext = null
  for (const event of events) {
    // Only assistant/message carries the conversation size; compaction/summary also
    // carries a usage block (its own summarization request ~432k), and reading that
    // would inflate contextAtFire right after a compaction.
    if (event.type === 'assistant/message' && Number.isInteger(event.contextTokens)) lastContext = event.contextTokens
    if (event.type === 'compaction/start') {
      current = {
        compactionId: String(event.data.compactionId ?? ''),
        trigger: event.turn === null ? 'manual' : 'auto',
        contextAtFire: lastContext,
        floorAfter: null,
        overshoot: lastContext === null ? null : lastContext - threshold,
        shadowedTokens: null,
        shadowedRange: null,
        shadowedSeqs: null,
        summaryChars: 0,
        startedSeq: event.seq,
      }
    } else if (event.type === 'compaction/summary' && current && event.data.compactionId === current.compactionId) {
      current.shadowedTokens = Number(event.data.shadowedTokenCount ?? 0) || null
      current.shadowedRange = event.data.shadowedRange ?? null
      current.shadowedSeqs = Array.isArray(event.data.shadowedSeqs) ? event.data.shadowedSeqs : null
      const blocks = Array.isArray(event.data.summary) ? event.data.summary : []
      current.summaryChars = blocks.map((block) => String(block.text ?? '')).join('').length
    } else if (event.type === 'compaction/end' && current && event.data.compactionId === current.compactionId) {
      current.endedSeq = event.seq
      cycles.push(current)
      current = null
    } else if (event.type === 'assistant/message' && Number.isInteger(event.contextTokens)) {
      const last = cycles[cycles.length - 1]
      if (last && last.floorAfter === null && event.seq > last.endedSeq && current === null) last.floorAfter = event.contextTokens
    }
  }
  const auto = cycles.filter((cycle) => cycle.trigger === 'auto')
  const floors = auto.filter((c) => c.floorAfter !== null).map((c) => c.floorAfter).sort((a, b) => a - b)
  return {
    session: options.session ?? '',
    cycles,
    autoFires: auto.length,
    manualFires: cycles.length - auto.length,
    floorP50: median(floors),
    contextAtFireTotal: cycles.reduce((sum, cycle) => sum + (cycle.contextAtFire ?? 0), 0),
  }
}

export function median(values) {
  if (values.length === 0) return null
  const mid = Math.floor(values.length / 2)
  return values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2
}

export function aggregate(reports) {
  const cycles = reports.flatMap((report) => report.cycles)
  const auto = cycles.filter((cycle) => cycle.trigger === 'auto')
  const floors = auto.filter((c) => c.floorAfter !== null).map((c) => c.floorAfter).sort((a, b) => a - b)
  const overshoots = auto.filter((c) => c.overshoot !== null).map((c) => c.overshoot).sort((a, b) => a - b)
  const contextTotal = reports.reduce((sum, report) => sum + report.contextAtFireTotal, 0)
  // nearest-rank percentile: rank = ceil(q * n), 1-based. floor(q * n) would report
  // the maximum as p90 for ten values, which flatters the overshoot.
  const pick = (values, q) => (values.length === 0 ? null : values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * q) - 1))])
  return {
    sessions: reports.length,
    cycles: cycles.length,
    autoFires: auto.length,
    manualFires: cycles.length - auto.length,
    floorP50: median(floors),
    overshootP90: pick(overshoots, 0.9),
    cyclesPerMillionContextTokens: contextTotal === 0 ? null : (cycles.length / contextTotal) * 1e6,
    actionRepeatAfter: null,
    correctiveReplies: 0,
    rereadRateAfter: null,
    rereadRateControl: null,
  }
}

// Cyrillic has no \b in JS: word boundaries are ASCII-only, so the edge is spelled out.
const CORRECTION = /(?:^|[^а-яёa-z])(нет|не так|не трогай|не надо|остановись|стоп|вместо|наоборот|неверно|опять не|я же просил|stop|wrong|do not|don't|instead)(?:[^а-яёa-z]|$)/i

export function recoveryMetrics(events, cycles, options = {}) {
  const window = options.window ?? 10
  const calls = events.filter((event) => event.type === 'tool/call')
  const signature = (event) => `${event.data.name}:${JSON.stringify(event.data.arguments ?? '')}`
  const earlier = new Map()
  for (const call of calls) {
    const key = signature(call)
    earlier.set(key, earlier.get(key) ?? [])
    earlier.get(key).push(call.seq)
  }
  const isRepeat = (call) => (earlier.get(signature(call)) ?? []).some((seq) => seq < call.seq)
  const bucket = (list) => ({ calls: list.length, repeats: list.filter(isRepeat).length })
  const after = []
  const control = []
  for (const cycle of cycles) {
    after.push(...calls.filter((call) => call.seq > cycle.endedSeq).slice(0, window))
    control.push(...calls.filter((call) => call.seq < cycle.startedSeq).slice(-window))
  }
  const corrective = events.filter(
    (event) => event.type === 'user/message' && event.source === 'user' && cycles.some((cycle) => event.seq > cycle.endedSeq) && CORRECTION.test(textOf(event.data)),
  )
  const actionAfter = bucket(after.filter((call) => String(call.data.name ?? '') !== 'read'))
  return {
    rereadAfter: bucket(after.filter((call) => String(call.data.name ?? '') === 'read')),
    rereadControl: bucket(control.filter((call) => String(call.data.name ?? '') === 'read')),
    actionAfter,
    correctiveReplies: corrective.length,
    correctiveSamples: corrective.slice(0, 5).map((event) => textOf(event.data).slice(0, 120)),
  }
}

export function textOf(data) {
  if (typeof data.content === 'string') return data.content
  if (typeof data.message === 'string') return data.message
  // `summary` is the third text carrier: a checkpoint inside the span must come back too,
  // otherwise the restore silently drops the thing it was meant to recover.
  const parts = Array.isArray(data.content) ? data.content
    : Array.isArray(data.message?.content) ? data.message.content
      : Array.isArray(data.summary) ? data.summary
        : []
  return parts
    .map((part) => {
      if (typeof part.text === 'string') return part.text
      // A tool call is part of what happened: dropping it restores the prose and
      // silently loses the actions, which is the half that costs a re-run.
      if (part.type === 'tool-call') return `→ ${part.name} ${JSON.stringify(part.arguments ?? {})}`
      return ''
    })
    .filter((line) => line.length > 0)
    .join('\n')
}

export function definitions() {
  return {
    fires: 'compaction/start events paired with compaction/end by compactionId',
    sessions: 'session files in the window that contain at least one complete cycle',
    contextAtFireTotal: 'sum of contextAtFire over all cycles — the denominator of the frequency metric',
    trigger: 'auto when data.turn is a number, manual when null',
    contextAtFire: 'input+cacheRead of the last assistant/message before the start',
    floorP50: 'median input+cacheRead of the first assistant/message after each automatic cycle',
    overshootP90: 'nearest-rank p90 of contextAtFire minus the configured threshold, automatic cycles only',
    cyclesPerMillionContextTokens: 'cycles divided by (sum of contextAtFire / 1e6) — the only comparable frequency unit',
    rereadRateAfter: 'share of read calls in the 10 calls after a cycle that repeat an earlier identical call',
    rereadRateControl: 'the same share in the 10 calls before the same cycle',
    actionRepeatAfter: 'the same share for non-read tool calls — a re-executed action is the expensive duplicate',
    windowGranularity: '--since filters session files by mtime; events inside a file are not re-filtered',
    correctiveReplies: 'user/message with source.kind=user after a cycle matching a correction keyword — heuristic, count only',
  }
}

export function buildReport(files, options) {
  const runZstd = options.runZstd
  const reports = []
  const recovery = { afterCalls: 0, afterRepeats: 0, controlCalls: 0, controlRepeats: 0, actionCalls: 0, actionRepeats: 0, corrective: 0 }
  for (const file of files) {
    const { events } = readSessionLog(file, runZstd)
    const metrics = sessionMetrics(events, { session: file, threshold: options.threshold })
    if (metrics.cycles.length === 0) continue
    const rec = recoveryMetrics(events, metrics.cycles)
    recovery.afterCalls += rec.rereadAfter.calls
    recovery.afterRepeats += rec.rereadAfter.repeats
    recovery.controlCalls += rec.rereadControl.calls
    recovery.controlRepeats += rec.rereadControl.repeats
    recovery.actionCalls += rec.actionAfter.calls
    recovery.actionRepeats += rec.actionAfter.repeats
    recovery.corrective += rec.correctiveReplies
    reports.push(metrics)
  }
  const report = aggregate(reports)
  report.contextAtFireTotal = reports.reduce((sum, item) => sum + item.contextAtFireTotal, 0)
  report.rereadRateAfter = recovery.afterCalls === 0 ? null : recovery.afterRepeats / recovery.afterCalls
  report.rereadRateControl = recovery.controlCalls === 0 ? null : recovery.controlRepeats / recovery.controlCalls
  report.actionRepeatAfter = recovery.actionCalls === 0 ? null : recovery.actionRepeats / recovery.actionCalls
  report.correctiveReplies = recovery.corrective
  return { report, definitions: definitions() }
}

function parseArgs(argv) {
  const out = { sinceMs: Date.now() - 30 * 86400 * 1000, threshold: 199229, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') out.json = true
    else if (arg === '--since') out.sinceMs = Date.now() - Number(String(argv[++index]).replace('d', '')) * 86400 * 1000
    else if (arg === '--threshold') out.threshold = Number(argv[++index])
  }
  return out
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = parseArgs(process.argv.slice(2))
  const root = `${process.env.HOME}/.dsh/sessions`
  try {
    const files = listSessionFiles(root, options.sinceMs)
    const { report } = buildReport(files, { ...options, sinceMs: options.sinceMs })
    if (options.json) console.log(JSON.stringify({ report, definitions: definitions() }, null, 2))
    else console.table(report)
  } catch (error) {
    // A missing zstd or an unreadable session is an environment failure, not an
    // empty corpus: say so on one line and exit non-zero instead of printing zeros.
    console.error(`compaction-report: ${error.message}`)
    process.exit(2)
  }
}
