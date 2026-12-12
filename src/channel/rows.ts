/**
 * The only sanctioned way to change a transcript's composition.
 *
 * Rows are shared with the renderer's snapshots and mutated in place while a
 * session streams, so a snapshot has to know whether the LIST moved: a row that
 * left leaves no mark behind, and a row that arrived at a free index may have
 * been projected long ago. `markChannelCompositionChanged` moves that counter;
 * these helpers are where the counter is moved, so a structural edit cannot be
 * added without it. `scripts/verify-read-view-delta-cost.ts` checks that no
 * source outside this file mutates a row list structurally.
 *
 * Reads need nothing from here: they see the same array they always saw.
 */
import { markChannelCompositionChanged } from '../adapter/channel/read-view.js'
import type { ChatRow } from '../adapter/ports/channel-view.js'

/** A transcript row list, owned by the projection that fills it. */
type RowList = ChatRow[]

export function appendRowTo(rows: RowList, row: ChatRow): void {
  rows.push(row)
  markChannelCompositionChanged(rows)
}

export function insertRowAt(rows: RowList, index: number, row: ChatRow): void {
  rows.splice(index, 0, row)
  markChannelCompositionChanged(rows)
}

export function removeRowAt(rows: RowList, index: number): void {
  if (index < 0 || index >= rows.length) return
  rows.splice(index, 1)
  markChannelCompositionChanged(rows)
}

export function removeRowRange(rows: RowList, index: number, count: number): void {
  if (count <= 0) return
  rows.splice(index, count)
  markChannelCompositionChanged(rows)
}

export function prependRows(rows: RowList, incoming: readonly ChatRow[]): void {
  if (incoming.length === 0) return
  rows.unshift(...incoming)
  markChannelCompositionChanged(rows)
}

export function clearRows(rows: RowList): void {
  if (rows.length === 0) return
  rows.length = 0
  markChannelCompositionChanged(rows)
}
