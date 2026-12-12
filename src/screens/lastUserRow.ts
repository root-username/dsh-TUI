/**
 * The id of the last user-authored row, computed incrementally.
 *
 * Finding that id by filtering the whole transcript costs a pass over every row
 * on every frame, so one frame's cost follows the session's length. Rows are
 * append-only while a session streams, so the answer only has to look at what
 * was added since the previous call; a replaced, reordered or shortened array
 * falls back to a full scan. The anchor check (the one row before the resume
 * point) is what catches a replacement that kept the length.
 */
export interface UserRow {
  readonly id: number
  readonly kind: string
  readonly label?: string
}

/** What the previous call already examined, so the next one can resume there. */
export interface LastUserRowScan {
  /** Ids of the rows examined so far: the scan resumes after `scanned`. */
  readonly scanned: number
  /** The id last found, or -1 when the transcript has no user row. */
  readonly id: number
  /** The id of the last examined row, used to detect a replaced array. */
  readonly anchorId: number | undefined
  /** The composition counter when this scan was taken: a rearrangement that
   *  kept the length (a replaced middle row) moves it, and the resume point
   *  stops being trustworthy without its own witness. */
  readonly compositionRevision: number
}

const isUserRow = (row: UserRow): boolean => row.kind === 'user' && row.label !== 'team-message'

/**
 * @param rows - The live transcript, append-only while a session streams.
 * @param previous - The previous result, or undefined for the first call.
 * @param compositionRevision - The channel's composition counter (see
 *   `markChannelCompositionChanged`): rows rearranged without growing the list.
 * @returns The last user row's id plus what to resume from next time.
 */
export function lastUserRowId(
  rows: readonly UserRow[],
  previous: LastUserRowScan | undefined,
  compositionRevision: number,
): LastUserRowScan {
  let from = 0
  let id = -1
  if (previous !== undefined && rows.length >= previous.scanned) {
    const anchor = previous.scanned > 0 ? rows[previous.scanned - 1] : undefined
    // Resuming is safe when the examined rows are still the same rows: an
    // append leaves them alone, while a rearrangement that kept the length is
    // exactly the case the anchor cannot see.
    const sameRows = previous.compositionRevision === compositionRevision || rows.length > previous.scanned
    if (sameRows && (previous.scanned === 0 || anchor?.id === previous.anchorId)) {
      from = previous.scanned
      id = previous.id
    }
  }
  for (let index = from; index < rows.length; index += 1) {
    const row = rows[index]
    if (row !== undefined && isUserRow(row)) id = row.id
  }
  const last = rows.length > 0 ? rows[rows.length - 1] : undefined
  return { scanned: rows.length, id, anchorId: last?.id, compositionRevision }
}
