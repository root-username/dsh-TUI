/**
 * The chat-scoped `/hc` command (handoff-control): the TUI's half of a contract with
 * the DSH Stop hooks. Both sides preserve the legacy skip-file format.
 * A sibling `.astra` file (`off`, then a nonempty owner on line 2) is an
 * externally managed override; the TUI reads it without modifying it.
 *
 *   ~/.claude/.state/hs-mode/<session>.hs
 *     line 1  once | on
 *     line 2  epoch SECONDS; 0 for `on` (no expiry)
 *
 * `once` covers the turn in progress (the step the user is in), `on` covers
 * every later turn until `/hc --on`. A missing, unreadable or expired file is
 * `off`: the controller must never be silenced by a stale token.
 *
 * Both modes silence every Stop ping, not just the handoff controller: a turn
 * the owner asked to read first must not be pushed into work by a neighbour
 * gate either.
 *
 * The TTL distinguishes who asked. A manual `/hc` writes `once` with the long
 * ceiling below; a trigger word (`/ss`, `//`, `/simple`, `/?`) asks for a quick
 * summary, so its token lives {@link TRIGGER_TTL_SEC} — a turn still working
 * when it ends is judged by the full flow instead of escaping it. The DSH
 * adapter reads the same token to decide whether the prompt's trigger word
 * still stands.
 *
 * The hook half is `~/.claude/hooks/_hs-mode.sh`; both sides read this format.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, watchFile, unwatchFile, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Legacy storage: `on` skips checks; the public `/hc --off` writes it.
export type HandoffSkipMode = 'off' | 'once' | 'on'

export interface HandoffControlState {
  mode: 'on' | 'off' | 'once'
  managed: boolean
}

/**
 * The prompt suffix that silences a Stop ping, named by the rule it hit.
 *
 * `//`, `/ss`, `/simple` and `/?` are the owner's levers, and the hooks honour
 * them on their own (`~/.claude/hooks/_stop-optout.sh`, its package copy and
 * `stop-dispatch.py`, kept in step by a parity test). The TUI repeats the four
 * rules for one reason only: a silenced turn that looks like a silent one is
 * the complaint `/hc` was built to answer, so the footer chip and a toast name
 * the lever instead of leaving the user guessing. The hooks still decide.
 *
 * The order below is the hooks' order, so the name shows the rule that fired
 * rather than the first one that would have.
 */
export type HandoffSkipTrigger = '// tail' | '// alone' | '/ss' | '/simple' | '/?'

export const HANDOFF_SKIP_DIR = join(homedir(), '.claude', '.state', 'hs-mode')
/** A one-shot token outlives a turn by orders of magnitude, never a day. */
export const ONCE_TTL_SEC = 2 * 60 * 60
/**
 * How long a trigger word's promise of a summary stands. Past it the turn is
 * work, and the Stop hooks judge it like any other (owner's 35 s, 2026-12-13).
 */
export const TRIGGER_TTL_SEC = 35
// Session ids are uuids; a dash-only body keeps `..` and slashes out of the path.
const SAFE_ID = /^[0-9a-f][0-9a-f-]{7,63}$/u

function normalize(sessionId: string | undefined): string | undefined {
  if (typeof sessionId !== 'string') return undefined
  const id = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  return SAFE_ID.test(id) ? id : undefined
}

export function handoffSkipPath(sessionId: string | undefined, dir: string = HANDOFF_SKIP_DIR): string | undefined {
  const id = normalize(sessionId)
  return id === undefined ? undefined : join(dir, `${id}.hs`)
}

export function readHandoffSkip(sessionId: string | undefined, now: number = Date.now(), dir: string = HANDOFF_SKIP_DIR): HandoffSkipMode {
  const path = handoffSkipPath(sessionId, dir)
  if (path === undefined) return 'off'
  try {
    const [mode, expiry] = readFileSync(path, 'utf8').split('\n')
    if (mode === 'on') return 'on'
    if (mode !== 'once') return 'off'
    const until = Number(expiry)
    return Number.isFinite(until) && until > Math.floor(now / 1000) ? 'once' : 'off'
  } catch {
    return 'off'
  }
}

/** Public control state: `on` checks, `off` silences every Stop return ping. */
export function readHandoffControl(sessionId: string | undefined, now: number = Date.now(), dir: string = HANDOFF_SKIP_DIR): HandoffControlState {
  const id = normalize(sessionId)
  if (id !== undefined) {
    try {
      const [mode, owner] = readFileSync(join(dir, `${id}.astra`), 'utf8').split('\n')
      if (mode === 'off' && owner !== undefined && owner.trim() !== '') return { mode: 'off', managed: true }
    } catch { /* Missing or unreadable overrides do not disable checks. */ }
  }
  const legacy = readHandoffSkip(sessionId, now, dir)
  return { mode: legacy === 'on' ? 'off' : legacy === 'off' ? 'on' : 'once', managed: false }
}

/** Poll both files even when their directory does not exist yet. */
export function watchHandoffControl(sessionId: string | undefined, onChange: () => void, dir: string = HANDOFF_SKIP_DIR): () => void {
  const id = normalize(sessionId)
  if (id === undefined) return () => undefined
  const paths = ['hs', 'astra'].map(extension => join(dir, `${id}.${extension}`))
  for (const path of paths) watchFile(path, { interval: 250, persistent: false }, onChange)
  return () => { for (const path of paths) unwatchFile(path, onChange) }
}

export function writeHandoffSkip(
  sessionId: string | undefined,
  mode: 'once' | 'on',
  now: number = Date.now(),
  dir: string = HANDOFF_SKIP_DIR,
  ttlSec: number = ONCE_TTL_SEC,
): boolean {
  const path = handoffSkipPath(sessionId, dir)
  if (path === undefined) return false
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A hook may read at any instant: write a sibling and rename, so it never
    // sees half a file.
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, `${mode}\n${mode === 'once' ? Math.floor(now / 1000) + ttlSec : 0}\n`, { mode: 0o600 })
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

/** The token a trigger word arms: one turn long, and only as long as a summary would take. */
export function armTriggerHandoffSkip(sessionId: string | undefined, now: number = Date.now(), dir: string = HANDOFF_SKIP_DIR): boolean {
  return writeHandoffSkip(sessionId, 'once', now, dir, TRIGGER_TTL_SEC)
}

export function clearHandoffSkip(sessionId: string | undefined, dir: string = HANDOFF_SKIP_DIR): void {
  const path = handoffSkipPath(sessionId, dir)
  if (path === undefined) return
  // A missing file is the goal: the caller is clearing, not probing.
  rmSync(path, { force: true })
}

/**
 * Which lever, if any, the prompt pulls. Mirrors the hook rules one for one,
 * including their order and their refusal to treat a trailing newline as the
 * end of the text: `"x //\n"` is a prompt about `//`, not a request for silence.
 */
export function handoffSkipTrigger(text: string): HandoffSkipTrigger | undefined {
  if (text === '') return undefined
  // " //" strictly last, preceded by a non-blank character.
  if (/\S \/\/$/u.test(text)) return '// tail'
  const lead = text.replace(/^\s+/u, '')
  // Bare //, with any blanks around it.
  if (lead.replace(/\s+$/u, '') === '//') return '// alone'
  if (/^\/ss(?:\s|$)/u.test(lead)) return '/ss'
  for (const token of text.split(/\s+/u)) {
    if (token === '/simple') return '/simple'
    if (token === '/?') return '/?'
  }
  return undefined
}
