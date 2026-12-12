/**
 * The turn rail's list: every user-row turn in conversation order, with its
 * preview, and — for the turns inside the painted window — a measured top.
 *
 * Building the list walks the whole transcript, so it cannot run on every
 * frame: an active stream re-measures its growing row on each commit and bumps
 * the geometry version, and a list keyed on geometry paid the full walk per
 * commit (12k rows, 3k turns on a long session — `isTurnRow` alone was 0.93 ms
 * a frame). The walk's real inputs are the row list and the window's
 * MEMBERSHIP; only the tops follow the heights. Split that way, an appended row
 * or a touched turn rebuilds the list and a growing reply does not: the
 * per-frame pass re-derives the window's tops, which is a bounded amount of
 * work no matter how long the transcript is.
 */
import type { ChatRow } from '../dsh-adapter/channel.js'
import type { TimelineTurn } from '../ink/timeline-rail.js'

/** A row that opens a turn on the rail and the pinned header: a user row, but
 *  not an Agent Teams peer message (never the human's prompt). */
export function isTurnRow(row: ChatRow): boolean {
  return row.kind === 'user' && row.label !== 'team-message'
}

/** One turn, before its top is known. */
export interface TurnEntry {
  /** ChatRow id of the user message (jump/preview target). */
  readonly id: number
  /** Position in the source `rows` array. */
  readonly rowIndex: number
  /** Position in the painted window, or -1 while the turn is folded away. */
  readonly windowIndex: number
  readonly preview: string
}

export interface TurnRailState {
  /** The structure inputs this list was built from (see MessageList). */
  readonly key: string
  readonly entries: readonly TurnEntry[]
  /** One slot per entry: folded turns are final, measured slots wait for a top. */
  readonly settled: ReadonlyArray<TimelineTurn | undefined>
  /** Entry slots whose top comes from the window's geometry. */
  readonly measuredSlots: readonly number[]
  /** Last applied tops and the list handed out, so a frame whose tops did not
   *  move reuses the same array instead of allocating one. */
  applied: { tops: number[]; turns: TimelineTurn[] } | undefined
}

/** Row visits of the structural walk, for the gates. */
let walkVisits = 0
export const turnWalkVisits = (): number => walkVisits
export const resetTurnWalkVisits = (): void => {
  walkVisits = 0
}

/**
 * Walk the transcript into the rail's turn list.
 *
 * @param state.key - The structure key: it must change whenever a turn row's
 *   content, the row count, the window's membership or the language changes.
 * @param state.rows - The whole transcript, in display order.
 * @param state.windowIndexById - Row id → position in the painted window.
 * @param state.previewOf - A turn row's capped preview (cached by the caller).
 */
export function buildTurnRail(input: {
  key: string
  rows: readonly ChatRow[]
  windowIndexById: ReadonlyMap<number, number>
  previewOf: (row: ChatRow) => string
}): TurnRailState {
  const entries: TurnEntry[] = []
  const settled: (TimelineTurn | undefined)[] = []
  const measuredSlots: number[] = []
  for (let index = 0; index < input.rows.length; index += 1) {
    walkVisits += 1
    const row = input.rows[index]!
    if (!isTurnRow(row)) continue
    const windowIndex = input.windowIndexById.get(row.id) ?? -1
    const preview = input.previewOf(row)
    const entry: TurnEntry = { id: row.id, rowIndex: index, windowIndex, preview }
    entries.push(entry)
    if (windowIndex >= 0) {
      measuredSlots.push(entries.length - 1)
      settled.push(undefined)
    } else {
      // Folded turns are above the viewport: their tops are unknown until the
      // history is revealed, and a -1 top is what makes the click reveal first.
      settled.push({ id: row.id, top: -1, preview, folded: true })
    }
  }
  return { key: input.key, entries, settled, measuredSlots, applied: undefined }
}

/**
 * Apply the window's tops to a built list. Only the measured slots allocate;
 * everything folded away is reused, and an unchanged frame returns the very
 * array it returned last time.
 *
 * @param topOf - A measured turn's content-space top (the caller reads the
 *   window's prefix sums).
 */
export function turnRailTurns(state: TurnRailState, topOf: (entry: TurnEntry) => number): TimelineTurn[] {
  const applied = state.applied
  const tops = new Array<number>(state.measuredSlots.length)
  let same = applied !== undefined && applied.tops.length === tops.length
  for (let slot = 0; slot < tops.length; slot += 1) {
    const entry = state.entries[state.measuredSlots[slot]!]!
    const top = topOf(entry)
    tops[slot] = top
    if (same && applied!.tops[slot] !== top) same = false
  }
  if (same) return applied!.turns
  const turns = state.settled.slice()
  for (let slot = 0; slot < tops.length; slot += 1) {
    const index = state.measuredSlots[slot]!
    const entry = state.entries[index]!
    turns[index] = { id: entry.id, top: tops[slot]!, preview: entry.preview }
  }
  const out = turns as TimelineTurn[]
  state.applied = { tops, turns: out }
  return out
}
