/**
 * Semantic accents in assistant answers.
 *
 * The answer contract asks the model for at most a few lines that open with
 * one of three markers, each carrying one status: reached, blocked, or still
 * conditional. The marker is the model-facing half of that contract; this
 * module is the display half — it recognizes the marker at the start of a
 * line and repaints the line in the theme's semantic color.
 *
 * A colored terminal shows one signal only: the marker is replaced by a
 * one-cell glyph and the wording takes the theme hue, so the line is not
 * marked twice (emoji plus fill plus frame — the noise the contract forbids).
 * A terminal without color keeps the emoji, which is then the only signal
 * left.
 */

import chalk from 'chalk'
import { colorize } from '../ink/colorize.js'
import { getActiveTheme } from '../theme.js'

/** Theme role an accent maps to. */
export type AccentKind = 'success' | 'error' | 'warning'

/** One model-facing marker and its monochrome color replacement. */
export interface AccentMark {
  /** The marker the contract names. */
  readonly marker: string
  /** Theme role the marker means. */
  readonly kind: AccentKind
  /** One-cell replacement shown when the terminal has color. */
  readonly glyph: string
}

/**
 * The accent vocabulary. The answer contract names exactly these three
 * markers, so a change here is a change to the prompt text as well
 * (scripts/verify-highlight-accent.tsx cross-checks both).
 */
export const ACCENT_MARKS: readonly AccentMark[] = [
  { marker: '\u{1F7E2}', kind: 'success', glyph: '\u25CF' }, // 🟢 → ●
  { marker: '\u{1F534}', kind: 'error', glyph: '\u25B2' }, // 🔴 → ▲
  { marker: '\u{1F7E1}', kind: 'warning', glyph: '\u25C6' }, // 🟡 → ◆
]

/**
 * Markdown that may legitimately open an accent line before the marker: a
 * blockquote level, a list bullet or ordinal, and an emphasis delimiter (a
 * model may wrap the whole line in bold, putting the marker inside it).
 */
const MARK_PREFIX = /^[ \t]*(?:>[ \t]*)*(?:(?:[-*+][ \t]+|\d+[.)][ \t]+))?(?:\*\*|__)?/

/** ANSI SGR runs the marker can sit behind once the line is rendered. */
const ANSI_HEAD = /^(?:[ \t]*)((?:\u001B\[[0-9;]*m)*)/

/** A leading marker on a markdown line, with what the line means. */
export interface LeadingAccent {
  readonly kind: AccentKind
  readonly mark: AccentMark
}

/**
 * Read the accent marker that opens a source line.
 * @param raw - One markdown line (a paragraph's raw text).
 * @returns The marker's meaning, or undefined when the line carries none.
 */
export function readAccent(raw: string): LeadingAccent | undefined {
  const start = MARK_PREFIX.exec(raw)?.[0].length ?? 0
  const rest = raw.slice(start)
  for (const mark of ACCENT_MARKS) {
    if (rest.startsWith(mark.marker)) return { kind: mark.kind, mark }
  }
  return undefined
}

/** Theme color for one accent kind. */
export function accentColor(kind: AccentKind): string {
  const theme = getActiveTheme()
  return kind === 'success' ? theme.success : kind === 'error' ? theme.error : theme.warning
}

/**
 * Repaint the accent line of a rendered paragraph.
 *
 * Only the first line changes: the contract keeps the explanation on the
 * lines below, and those stay ordinary body text. Without color the line is
 * returned untouched — the emoji is then the single signal.
 * @param rendered - The paragraph as rendered by the markdown token walk.
 * @param accent - The accent read from the paragraph's source line.
 * @returns The paragraph with its accent line repainted.
 */
export function paintAccentLine(rendered: string, accent: LeadingAccent): string {
  if (chalk.level === 0) return rendered
  const breakAt = rendered.indexOf('\n')
  const head = breakAt === -1 ? rendered : rendered.slice(0, breakAt)
  const tail = breakAt === -1 ? '' : rendered.slice(breakAt)
  const ansi = ANSI_HEAD.exec(head)?.[1] ?? ''
  const body = head.slice(ansi.length)
  if (!body.startsWith(accent.mark.marker)) return rendered
  const glyph = accent.mark.glyph + body.slice(accent.mark.marker.length)
  return colorize(ansi + glyph, accentColor(accent.kind), 'foreground') + tail
}
