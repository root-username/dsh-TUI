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
