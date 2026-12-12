/**
 * verify-row-offsets — the mount window's prefix scan costs a height lookup per
 * row, so it must not run when neither the heights nor the window moved.
 *
 * The counter is a height lookup, which is exactly the per-row work: the scan
 * runs on every render, and on a 12k-row session that is 12000 Map reads a frame
 * for geometry that did not change. The reference scan below is the loop this
 * helper replaced — it is counted in the same run, so the gate states what the
 * incremental version saves instead of asserting it in prose.
 *
 * Run: node --import tsx/esm scripts/verify-row-offsets.ts
 */
import { strict as assert } from 'node:assert'
import { rowOffsets, type RowOffsetsScan } from '../src/screens/rowOffsets.js'
import type { ChatRow } from '../src/dsh-adapter/channel.js'

const ROWS = 12000
const HEIGHT = 3
const FALLBACK = 1

const rows = Array.from({ length: ROWS }, (_, index) => ({ id: index + 1, kind: 'assistant', text: '' })) as unknown as ChatRow[]
const heights = new Map<number, number>()
for (let index = 0; index < ROWS; index += 1) if (index % 3 === 0) heights.set(index + 1, HEIGHT)
const heightOf = (row: ChatRow): number => heights.get(row.id) ?? FALLBACK
const expectedTotal = rows.reduce((sum, row) => sum + heightOf(row), 0)

let lookups = 0
const counted = (row: ChatRow): number => { lookups += 1; return heightOf(row) }

/** The scan this helper replaced: one height lookup per row, every render. */
const referenceScan = (): number => {
  let total = 0
  for (let index = 0; index < rows.length; index += 1) total += counted(rows[index]!)
  return total
}
lookups = 0
assert.equal(referenceScan(), expectedTotal, 'the reference scan sums every row')
const referenceLookups = lookups
assert.equal(referenceLookups, ROWS, `the loop this helper replaced costs a lookup per row, ${referenceLookups}`)

let scan: RowOffsetsScan | undefined
lookups = 0
scan = rowOffsets(undefined, rows, counted, 1, 1)
const firstLookups = lookups
assert.equal(scan.total, expectedTotal, 'the first scan sums every row')
assert.equal(scan.offsets.length, ROWS, 'every row has a top')
assert.equal(scan.offsets[1], heightOf(rows[0]!), 'the second row starts below the first')
assert.equal(firstLookups, ROWS, `the first scan reads one height per row, read ${firstLookups}`)

// Same heights, same window: the geometry cannot have changed.
lookups = 0
const unchanged = rowOffsets(scan, rows, counted, 1, 1)
const unchangedLookups = lookups
assert.equal(unchangedLookups, 0, `an unchanged window must not read a single height, read ${unchangedLookups}`)
assert.equal(unchanged, scan, 'an unchanged window reuses the scan')
assert.equal(unchanged.total, expectedTotal, 'the reused scan keeps its total')

// A measured height changed: the whole scan is rebuilt, and the sums follow.
heights.set(4, HEIGHT + 2)
lookups = 0
const remeasured = rowOffsets(unchanged, rows, counted, 2, 1)
const remeasuredLookups = lookups
assert.equal(remeasuredLookups, ROWS, `a new generation rescans, read ${remeasuredLookups}`)
assert.equal(remeasured.total, expectedTotal + 2, 'the total follows the measured height')
assert.equal(remeasured.offsets[4], remeasured.offsets[3]! + HEIGHT + 2, 'the rows below moved down')

// A rebuilt window can reorder the same rows: lengths match, versions differ.
// The scan reuses its buffer, so the previous tops are copied out first.
const remeasuredTops = remeasured.offsets.slice()
const remeasuredTotal = remeasured.total
const reordered = [...rows]
reordered.reverse()
lookups = 0
const rebuilt = rowOffsets(remeasured, reordered as unknown as ChatRow[], counted, 2, 2)
assert.equal(lookups, ROWS, 'a rebuilt window rescans')
assert.equal(rebuilt.offsets.length, ROWS, 'the rebuilt window keeps a top per row')
assert.equal(rebuilt.total, remeasuredTotal, 'a reorder keeps the total')
assert.notEqual(rebuilt.offsets[1], remeasuredTops[1], 'a reorder moves the rows')

// An appended row extends the scan and starts at the previous total.
const longer = [...reordered, { id: ROWS + 100, kind: 'user', text: '' }] as unknown as ChatRow[]
lookups = 0
const grown = rowOffsets(rebuilt, longer, counted, 2, 2)
assert.equal(lookups, ROWS + 1, 'an appended row rescans')
assert.equal(grown.offsets[ROWS], rebuilt.total, 'the appended row starts at the previous total')
assert.equal(grown.total, rebuilt.total + FALLBACK, 'the appended row adds its height')

// The eviction contract. MessageList keeps a bounded height cache and drops the
// oldest entry when it fills up; the helper trusts the version pair, so a
// dropped height that does NOT bump the generation would leave the previous
// sums in place — the geometry the user sees after Ctrl+O or a width change.
// The case pins both halves: eviction alone serves the old scan (this is the
// contract every mutation site in MessageList upholds by bumping), and the bump
// that follows it makes the new geometry appear.
heights.delete(4)
lookups = 0
const evictedOnly = rowOffsets(grown, longer, counted, 2, 2)
assert.equal(evictedOnly, grown, 'the helper trusts the versions: eviction alone is invisible to it')
assert.equal(lookups, 0, 'an eviction without a new generation reads no height')
lookups = 0
const evictedAndBumped = rowOffsets(grown, longer, counted, 3, 2)
assert.equal(lookups, ROWS + 1, 'an eviction with a new generation rescans')
assert.equal(evictedAndBumped.total, grown.total - (HEIGHT + 2) + FALLBACK, 'the evicted height falls back to the estimate')

console.log(
  `referenceLookups=${referenceLookups} first=${firstLookups} unchanged=${unchangedLookups} ` +
  `remeasured=${remeasuredLookups} total=${grown.total}`,
)
console.log('PASS')
