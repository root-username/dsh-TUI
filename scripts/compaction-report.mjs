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
