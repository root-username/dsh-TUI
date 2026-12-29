import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { sanitizeEditableText } from '../utils/inputPaste.js'

export type SuggestionPhase = 'empty' | 'started' | 'interrupted' | 'active' | 'offline' | 'unknown'
type Route = 'auto' | 'manual'
export type SuggestionCommand = 'generate' | 'event' | 'last' | 'history' | 'stats' | 'profile'
export type SuggestionIO = (command: SuggestionCommand, fields: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
export interface SuggestionSnapshot {
  readonly session: string
  readonly draft: string
  readonly text: string
  readonly cursor: number
  readonly phase: SuggestionPhase
  readonly context: unknown
  readonly cwd?: string
}

export interface SuggestionSpan {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly source: number
  readonly original?: string
}

export interface SuggestionOrigins {
  readonly ids: readonly string[]
  readonly spans: readonly SuggestionSpan[]
}

export const NO_ORIGINS: SuggestionOrigins = { ids: [], spans: [] }

export const scalarOffset = (text: string, offset: number): number => [...text.slice(0, offset)].length

export function editSuggestionOrigins(
  origins: SuggestionOrigins, start: number, end: number, inserted: number, added: readonly SuggestionSpan[] = [],
): SuggestionOrigins {
  if (origins.ids.length === 0 && added.length === 0) return origins
  const delta = inserted - (end - start)
  const spans: SuggestionSpan[] = []
  for (const span of origins.spans) {
    if (span.start < start) spans.push({ ...span, end: Math.min(span.end, start) })
    if (span.end > end) {
      const offset = Math.max(end, span.start)
      spans.push({ ...span, start: offset + delta, end: span.end + delta, source: span.source + offset - span.start })
    }
  }
  for (const span of added) spans.push({ ...span, start: span.start + start, end: span.end + start })
  return { ids: [...new Set([...origins.ids, ...added.map(span => span.id)])], spans: spans.sort((a, b) => a.start - b.start) }
}

export function cutSuggestionOrigins(origins: SuggestionOrigins, start: number, end: number): readonly SuggestionSpan[] {
  return origins.spans.flatMap(span => {
    const lo = Math.max(start, span.start)
    const hi = Math.min(end, span.end)
    return lo < hi ? [{ ...span, start: lo - start, end: hi - start, source: span.source + lo - span.start }] : []
  })
}

interface Confirmation {
  readonly suggestion_id: string
  readonly text: string
  readonly spans: readonly {
    start: number
    end: number
    source_start: number
    source_end: number
    confidence: 'proven'
  }[]
}

export function confirmationPayloads(origins: SuggestionOrigins, draft: string, submitted: string): Confirmation[] {
  const trimStart = draft.length - draft.trimStart().length
  const same = draft.trim() === submitted
  const spans = same ? cutSuggestionOrigins(origins, trimStart, trimStart + submitted.length) : []
  return origins.ids.map(id => ({
    suggestion_id: id,
    text: submitted,
    spans: spans.filter(span => span.id === id).map(span => {
      const original = span.original ?? submitted.slice(span.start, span.end)
      return {
        start: scalarOffset(submitted, span.start), end: scalarOffset(submitted, span.end),
        source_start: scalarOffset(original, span.source),
        source_end: scalarOffset(original, span.source + span.end - span.start),
        confidence: 'proven',
      }
    }),
  }))
}

export function suggestionIsRequested(input: string, key: { meta?: boolean; ctrl?: boolean; super?: boolean; shift?: boolean }): boolean {
  return key.meta === true && !key.ctrl && !key.super && !key.shift && /^[eу]$/iu.test(input)
}

export function configuredSuggestionIO(): SuggestionIO | undefined {
  const cli = process.env.DSH_TUI_SUGGESTIONS_CLI
  if (!cli || !isAbsolute(cli) || !existsSync(cli)) return undefined
  return (command, fields, signal) => new Promise(resolve => {
    const timeout = command === 'generate' ? 55_000 : command === 'event' ? 1_500 : 10_000
    const child = execFile('python3', [cli, command], { signal, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(undefined)
      try {
        resolve(JSON.parse(stdout) as unknown)
      } catch {
        resolve(undefined)
      }
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify(fields))
  })
}

let eventWrites: Promise<unknown> = Promise.resolve()
export function recordSuggestionEvent(io: SuggestionIO, fields: Record<string, unknown>): Promise<unknown> {
  eventWrites = eventWrites.then(() => io('event', fields)).catch(() => undefined)
  return eventWrites
}

interface Delivery {
  readonly session: string
  readonly entries: readonly Confirmation[]
  readonly origins: SuggestionOrigins
}
let dispatching: Delivery | undefined
const pending = new Map<string, Delivery>()

export function withSuggestionDelivery<T>(session: string, origins: SuggestionOrigins, draft: string, submitted: string, run: () => T): T {
  if (!session || origins.ids.length === 0) return run()
  const previous = dispatching
  const start = draft.length - draft.trimStart().length
  const spans = draft.trim() === submitted ? cutSuggestionOrigins(origins, start, start + submitted.length) : []
  dispatching = { session, entries: confirmationPayloads(origins, draft, submitted), origins: { ids: origins.ids, spans } }
  try {
    return run()
  } finally {
    dispatching = previous
  }
}

export function captureSuggestionDelivery(session: string, submitted: string): Delivery | undefined {
  if (dispatching?.session !== session || dispatching.entries[0]?.text !== submitted) return undefined
  const result = dispatching
  dispatching = undefined
  return result
}

export function bindSuggestionDelivery(id: string, delivery: Delivery | undefined): Promise<unknown> | undefined {
  if (delivery === undefined) return
  if (pending.size >= 300) {
    const oldest = pending.keys().next()
    if (!oldest.done) pending.delete(oldest.value)
  }
  pending.set(id, delivery)
  const io = configuredSuggestionIO()
  if (!io) return undefined
  for (const entry of delivery.entries) {
    recordSuggestionEvent(io, { ...entry, event: 'submitting', session_id: delivery.session, submission_id: id })
  }
  return eventWrites
}

export function confirmSuggestionDelivery(session: string, id: string, text: string): void {
  const delivery = pending.get(id)
  if (delivery?.session !== session) return
  pending.delete(id)
  const io = configuredSuggestionIO()
  if (!io) return
  for (const entry of delivery.entries) {
    const spans = text === entry.text ? entry.spans : []
    recordSuggestionEvent(io, { ...entry, text, spans, event: 'sent', session_id: session, submission_id: id })
  }
}

export function removeSuggestionDelivery(id: string): SuggestionOrigins {
  const delivery = pending.get(id)
  pending.delete(id)
  return delivery?.origins ?? NO_ORIGINS
}

export function retrySuggestionDelivery<T>(id: string, run: () => T): T {
  const delivery = pending.get(id)
  if (delivery === undefined) return run()
  pending.delete(id)
  const previous = dispatching
  dispatching = delivery
  try {
    return run()
  } finally {
    dispatching = previous
  }
}
interface Request {
  readonly snapshot: SuggestionSnapshot
  readonly route: Route
  readonly id: string
  readonly started: number
  readonly epoch: number
  readonly mode: 'automatic' | 'insert' | 'alternate'
  readonly previous: readonly string[]
  child?: AbortController
}

export interface PromptSuggestion {
  readonly id: string
  readonly text: string
}

const sameDraft = (a: SuggestionSnapshot, b: SuggestionSnapshot): boolean =>
  a.session === b.session && a.draft === b.draft && a.text === b.text && a.cursor === b.cursor

export class PromptSuggestions {
  private attempt: Request | undefined
  private preview: { request: Request; value: PromptSuggestion; shown: boolean } | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private lastManual = -Infinity

  constructor(private readonly io: SuggestionIO, private readonly publish: (view?: PromptSuggestion) => void) {}

  current(snapshot: SuggestionSnapshot): PromptSuggestion | undefined {
    if (this.preview && sameDraft(this.preview.request.snapshot, snapshot)) return this.preview.value
  }

  request(snapshot: SuggestionSnapshot, route: Route): boolean {
    const { phase, session, draft, text } = snapshot
    if (!session || ['active', 'unknown', 'offline'].includes(phase) || (phase === 'interrupted' && route === 'auto')) return false
    if (route === 'auto' && (this.attempt || this.preview)) return false
    const shown = this.current(snapshot)
    const replacing = route === 'manual' && (shown !== undefined || (this.attempt !== undefined && sameDraft(this.attempt.snapshot, snapshot)))
    this.invalidate('superseded')
    const started = performance.now()
    const delay = route === 'manual' && started - this.lastManual < 100
    if (route === 'manual') this.lastManual = started
    const request: Request = {
      snapshot: { ...snapshot, session, draft }, route,
      id: randomUUID(), started, epoch: Date.now(),
      mode: replacing ? 'alternate' : text ? 'insert' : 'automatic',
      previous: shown ? [shown.text] : [],
    }
    this.attempt = request
    if (delay) this.timer = setTimeout(() => this.launch(request), 100)
    else this.launch(request)
    return true
  }

  private fields(request: Request): Record<string, unknown> {
    const { snapshot, id, epoch, route, mode } = request
    return {
      suggestion_id: id, session_id: snapshot.session, draft_id: snapshot.draft,
      route, mode, conversation_state: snapshot.phase, requested_at_ms: epoch,
    }
  }

  private launch(request: Request): void {
    if (request !== this.attempt) return
    this.timer = undefined
    const child = new AbortController()
    request.child = child
    const { snapshot, previous } = request
    void this.io('generate', {
      ...this.fields(request), context: snapshot.context, project_path: snapshot.cwd,
      codex_executable: process.env.DSH_TUI_SUGGESTIONS_CODEX,
      text_before_cursor: snapshot.text.slice(0, snapshot.cursor), text_after_cursor: snapshot.text.slice(snapshot.cursor),
      previous_suggestions: previous,
    }, child.signal).then(result => {
      if (this.attempt !== request || child.signal.aborted) return
      this.attempt = undefined
      if (typeof result !== 'object' || result === null || !('text' in result) || typeof result.text !== 'string'
        || !('status' in result) || result.status !== 'generated' || !('suggestion_id' in result) || result.suggestion_id !== request.id) return
      if (sanitizeEditableText(result.text) !== result.text) return
      const value = { id: request.id, text: result.text }
      this.preview = { request, value, shown: false }
      this.publish(value)
    }).catch(() => {
      if (this.attempt === request) this.attempt = undefined
    })
  }

  displayed(snapshot: SuggestionSnapshot): void {
    const preview = this.preview
    if (!preview || preview.shown || !sameDraft(preview.request.snapshot, snapshot)) return
    preview.shown = true
    recordSuggestionEvent(this.io, { ...this.fields(preview.request), event: 'displayed', elapsed_ms: Math.round(performance.now() - preview.request.started) })
  }

  accept(snapshot: SuggestionSnapshot): PromptSuggestion | undefined {
    const preview = this.preview
    if (!preview?.shown || !sameDraft(preview.request.snapshot, snapshot)) return undefined
    this.preview = undefined
    this.publish()
    recordSuggestionEvent(this.io, {
      ...this.fields(preview.request), event: 'accepted', text: preview.value.text,
      insertion_start: scalarOffset(snapshot.text, snapshot.cursor),
      source_start: 0, source_end: scalarOffset(preview.value.text, preview.value.text.length),
    })
    return preview.value
  }

  invalidate(reason: string): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    const attempt = this.attempt
    this.attempt = undefined
    if (attempt) {
      attempt.child?.abort()
      recordSuggestionEvent(this.io, { ...this.fields(attempt), event: 'cancelled', before_start: attempt.child === undefined, reason })
    }
    const preview = this.preview
    if (preview) {
      this.preview = undefined
      this.publish()
      recordSuggestionEvent(this.io, { ...this.fields(preview.request), event: reason === 'superseded' ? 'replaced' : 'cancelled', reason })
    }
  }
}
