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
