/**
 * Self-heal for drift restart notices written without a producer source
 * (release-restart.ts before ba4101a4). The v4 reader admits only
 * producer-owned sources, so a log carrying such a row cannot resume on any
 * release; every disk-read door heals before the core read. Only rows with
 * the drift signature are rewritten; the pre-repair log is kept beside it.
 * The rewrite holds the session's kernel write lease (the core flocks an
 * always-empty session.lock, so file size is not ownership) and skips on
 * contention; an undecodable log is left alone — heal must never be the
 * first thrower, and never rewrite under an active writer.
 *
 * The verdict is monotone: a frame that was clean stays clean, so only bytes
 * APPENDED since the last verified pass can carry a new drift row. A sidecar
 * records how many bytes were verified and the hash that vouches for them,
 * which turns a resume of a grown log from "decompress every frame again"
 * (538 ms on 29 MB) into "hash the prefix, read the new tail".
 * @module
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { RELEASE_DRIFT_HEADING } from '../release-drift.js'
import { findSessionLogFileAnyEncoding, zstdFrames } from './sessionLog.js'

const BACKUP_SUFFIX = '.bak-drift-repair'
const VERIFIED_SUFFIX = '.drift-verified'
const ZSTD_MAGIC = 0xfd2fb528

/** Logs already found clean in this process, keyed by path + bytes + mtime. */
const cleanLogs = new Set<string>()

/** The byte prefix a previous pass verified clean, and the hash proving it. */
export interface VerifiedPrefix {
  readonly version: 1
  readonly size: number
  readonly mtimeMs: number
  readonly sha256: string
}

const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')

/** Read the sidecar; anything unreadable or from another version is "no proof". */
function readVerified(log: string): VerifiedPrefix | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(log + VERIFIED_SUFFIX, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Record<string, unknown>
    const { version, size, mtimeMs, sha256 } = record
    if (version !== 1 || typeof size !== 'number' || typeof mtimeMs !== 'number' || typeof sha256 !== 'string') return undefined
    return { version: 1, size, mtimeMs, sha256 }
  } catch {
    return undefined
  }
}

/**
 * Record the whole file as verified. A failure only costs the next resume the
 * full pass, so it stays quiet: heal must never be the first thrower.
 */
function writeVerified(log: string, bytes: Buffer): void {
  try {
    const marker: VerifiedPrefix = { version: 1, size: bytes.length, mtimeMs: statSync(log).mtimeMs, sha256: sha256Of(bytes) }
    writeFileSync(log + VERIFIED_SUFFIX, JSON.stringify(marker))
  } catch { /* the next pass re-verifies the whole log */ }
}

export interface DriftHealResult {
  readonly repaired: number
  readonly backup?: string
  readonly skipped?: string
}

const validSource = (source: unknown): boolean =>
  source !== null && typeof source === 'object'
  && typeof (source as { kind?: unknown }).kind === 'string'
  && (source as { kind: string }).kind.length > 0
  && (source as { kind: string }).kind !== 'plugin'

const isDriftMessage = (message: unknown): boolean => {
  if (message === null || typeof message !== 'object') return false
  const m = message as { role?: unknown; content?: unknown }
  if (m.role !== 'user' || !Array.isArray(m.content)) return false
  const block = m.content[0] as { type?: unknown; text?: unknown } | undefined
  return block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(RELEASE_DRIFT_HEADING)
}

const driftSlots = (row: Record<string, unknown>): { message: Record<string, unknown>; index: number }[] => {
  if (row['type'] !== 'agent/inbox/spliced') return []
  const data = row['data'] as { inserted?: unknown } | undefined
  if (!Array.isArray(data?.inserted)) return []
  return data.inserted
    .map((message, index) => ({ message, index }))
    .filter((slot): slot is { message: Record<string, unknown>; index: number } =>
      slot.message !== null && typeof slot.message === 'object')
}

/** Stamp the producer on source-less drift rows; returns the rewritten lines. */
const rewriteLines = (lines: readonly string[]): { out: string[]; repaired: number } => {
  let repaired = 0
  const out = lines.map(line => {
    if (!line.includes('agent/inbox/spliced')) return line
    let row: unknown
    try { row = JSON.parse(line) } catch { return line }
    if (row === null || typeof row !== 'object') return line
    const envelope = row as Record<string, unknown>
    let touched = false
    for (const { message } of driftSlots(envelope)) {
      if (isDriftMessage(message) && !validSource(message['source'])) {
        message['source'] = { kind: 'release-drift' }
        touched = true
        repaired += 1
      }
    }
    return touched ? JSON.stringify(envelope) : line
  })
  return { out, repaired }
}

/** Physical lines per frame; a plaintext body drops its unterminated tail. */
const physicalLines = (buf: Buffer): { frames: Buffer[]; plaintext?: string[] } => {
  if (buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC) {
    return { frames: [...zstdFrames([buf])] }
  }
  const text = buf.toString('utf8')
  const segments = text.split('\n')
  if (!text.endsWith('\n')) segments.pop()
  return { frames: [], plaintext: segments.filter(line => line.length > 0) }
}

type Guard = { readonly held: true; readonly close: () => Promise<void> } | { readonly held: false; readonly reason: string }

/**
 * The session directory's kernel write lease, the same flock the core writer
 * holds. Resolved from the persistence package's tree so the addon matches
 * the installed core; unavailable addon or win32 means "cannot prove free".
 */
async function lockGuard(dir: string): Promise<Guard> {
  if (process.platform === 'win32') return { held: false, reason: 'lock unavailable' }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    const anchor = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-persistence-jsonl')
    const flockPath = createRequire(anchor).resolve('@deepseek-ai/node-addon-system/flock')
    const { tryLockExclusive } = await import(flockPath) as { tryLockExclusive(fd: number): Promise<void> }
    handle = await open(join(dir, 'session.lock'), 'w')
    try {
      await tryLockExclusive(handle.fd)
    } catch {
      await handle.close()
      return { held: false, reason: 'live owner' }
    }
    const held = handle
    return { held: true, close: () => held.close() }
  } catch {
    if (handle !== undefined) await handle.close().catch(() => undefined)
    return { held: false, reason: 'lock unavailable' }
  }
}

/** Source-less drift notices in one log, as {seq, index} per inserted slot. */
export function scanDriftSourcesInLog(log: string): { seq: number; index: number }[] {  const found: { seq: number; index: number }[] = []
  let parts: { frames: Buffer[]; plaintext?: string[] }
  try { parts = physicalLines(readFileSync(log)) } catch { return found }
  const lineSets = parts.plaintext !== undefined
    ? [parts.plaintext]
    : parts.frames.map(frame => zstdDecompressSync(frame).toString('utf8').split('\n').filter(line => line.length > 0))
  for (const lines of lineSets) {
    for (const line of lines) {
      if (!line.includes('agent/inbox/spliced')) continue
      let row: unknown
      try { row = JSON.parse(line) } catch { continue }
      if (row === null || typeof row !== 'object') continue
      const envelope = row as Record<string, unknown>
      for (const { message, index } of driftSlots(envelope)) {
        if (isDriftMessage(message) && !validSource(message['source'])) {
          found.push({ seq: envelope['seq'] as number, index })
        }
      }
    }
  }
  return found
}

/** Rewrite only the source-less drift rows, under the kernel write lease. */
export async function repairDriftSourcesInLog(log: string): Promise<DriftHealResult> {
  const guard = await lockGuard(dirname(log))
  if (!guard.held) return { repaired: 0, skipped: guard.reason }
  try {
    // Unchanged bytes cannot have grown a drift row, and the sidecar proves it
    // without a decode: one stat instead of the 538 ms a 29 MB log costs to
    // decompress frame by frame. The decision stays under the lease: a writer
    // that appended a row between an unlocked stat and this return would be
    // left unhealed, and the lock costs nothing next to that.
    const verified = readVerified(log)
    let before: Stats
    try { before = statSync(log) } catch { return { repaired: 0, skipped: 'absent' } }
    if (verified !== undefined && verified.size === before.size && verified.mtimeMs === before.mtimeMs) {
      return { repaired: 0, skipped: 'verified' }
    }
    let buf: Buffer
    let mtimeMs: number
    // The stat belongs inside this try: a file that vanished between the read
    // and the stat must report "absent", not throw out of a heal whose contract
    // is to never be the first thrower.
    try {
      buf = readFileSync(log)
      mtimeMs = statSync(log).mtimeMs
    } catch { return { repaired: 0, skipped: 'absent' } }
    // Same bytes as a previous clean pass cannot have grown a drift row, so a
    // second call in one process repeats no decode: resume reaches the healer
    // through three doors and only the first has anything to do.
    const memoKey = `${log}:${buf.length}:${mtimeMs}`
    if (cleanLogs.has(memoKey)) return { repaired: 0, skipped: 'unchanged' }
    let parts: { frames: Buffer[]; plaintext?: string[] }
    try { parts = physicalLines(buf) } catch { return { repaired: 0, skipped: 'undecodable' }
    }
    // How far an earlier pass already proved clean. The hash covers the bytes
    // the marker counts, so a log rewritten underneath the marker (a migration,
    // a repair by another release) falls back to the whole-file pass instead of
    // trusting a stale offset. A plaintext log gets no prefix: its "frames" are
    // lines, and a partially written line would not be a line at all.
    const known = parts.plaintext === undefined && verified !== undefined && verified.size > 0
      && verified.size <= buf.length && sha256Of(buf.subarray(0, verified.size)) === verified.sha256
      ? verified.size
      : 0
    // One pass, not two: the scan that answers "was anything repaired" is the
    // same pass that builds the output, and a frame with nothing to repair keeps
    // its original bytes. Recompressing every frame and discarding it cost 713
    // ms of zstd on a healthy 50k-frame log.
    let repaired = 0
    const chunks: Buffer[] = []
    if (parts.plaintext !== undefined) {
      const { out, repaired: n } = rewriteLines(parts.plaintext)
      if (n > 0) {
        repaired = n
        chunks.push(Buffer.from(out.join('\n') + '\n'))
      }
    } else {
      let offset = 0
      for (const frame of parts.frames) {
        // A frame wholly below the verified prefix keeps its bytes untouched
        // and is never decompressed: only what was appended can be poisoned.
        if (offset + frame.length <= known) {
          chunks.push(frame)
          offset += frame.length
          continue
        }
        const text = zstdDecompressSync(frame).toString('utf8')
        const lines = text.split('\n').filter(line => line.length > 0)
        const { out, repaired: n } = rewriteLines(lines)
        offset += frame.length
        if (n === 0) { chunks.push(frame); continue }
        repaired += n
        // Frame boundaries survive: the bounded reader caps per-frame output.
        chunks.push(zstdCompressSync(Buffer.from(out.join('\n') + (text.endsWith('\n') ? '\n' : ''))))
      }
    }
    if (repaired === 0) {
      cleanLogs.add(memoKey)
      writeVerified(log, buf)
      return { repaired: 0, skipped: 'clean' }
    }
    const backup = log + BACKUP_SUFFIX
    if (!existsSync(backup)) writeFileSync(backup, buf)
    const staged = log + '.tmp-drift-repair'
    const healed = Buffer.concat(chunks)
    writeFileSync(staged, healed)
    renameSync(staged, log)
    writeVerified(log, healed)
    return { repaired, backup }
  } finally {
    await guard.close()
  }
}

/** Heal one session's located log (any encoding); absent or torn log is a no-op. */
export async function healSessionDriftSources(sessionId: string): Promise<DriftHealResult> {
  try {
    const file = findSessionLogFileAnyEncoding(sessionId)
    if (file === undefined) return { repaired: 0 }
    return await repairDriftSourcesInLog(file.path)
  } catch { return { repaired: 0 } }
}
