/**
 * verify-last-user-row — finding the last user row must not cost a pass over the
 * whole transcript on every frame.
 *
 * A session streams by appending rows, so the same id can be resumed from where
 * the previous frame stopped looking. The assertion counts element reads through
 * a proxy rather than timing a render: "how many rows did this frame touch" is
 * exact, and it is the number that makes a frame's cost follow the session.
 *
 * The cases that must stay correct while the scan becomes incremental: an
 * unchanged transcript (nothing to read), one appended user row (only the tail),
 * a replaced array of the same length (fall back to a full scan), and a cleared
 * transcript (no stale id).
 *
 * Run: node --import tsx/esm scripts/verify-last-user-row.ts
 */
import { strict as assert } from 'node:assert'
import { channelCompositionRevision, markChannelCompositionChanged } from '../src/adapter/channel/read-view.js'
import { lastUserRowId, type LastUserRowScan, type UserRow } from '../src/screens/lastUserRow.js'

let reads = 0
const counted = (rows: UserRow[]): UserRow[] =>
  new Proxy(rows, {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/u.test(key)) reads += 1
      return Reflect.get(target, key, receiver)
    },
  })

const build = (turns: number): UserRow[] => {
  const rows: UserRow[] = []
  let id = 0
  for (let turn = 0; turn < turns; turn += 1) {
    rows.push({ id: ++id, kind: 'user' })
    rows.push({ id: ++id, kind: 'assistant' })
  }
  return rows
}

const TURNS = 1500
const rows = counted(build(TURNS))
const lastUser = 2 * TURNS - 1

reads = 0
let scan: LastUserRowScan = lastUserRowId(rows, undefined, channelCompositionRevision())
const first = { reads, id: scan.id }
assert.equal(first.id, lastUser, 'the first scan must find the last user row')

reads = 0
scan = lastUserRowId(rows, scan, channelCompositionRevision())
const unchanged = { reads, id: scan.id }
assert.equal(unchanged.id, lastUser, 'an unchanged transcript keeps its answer')
assert.ok(unchanged.reads <= 2, `an unchanged transcript must cost at most the anchor and the tail, cost ${unchanged.reads}`)

rows.push({ id: lastUser + 1, kind: 'assistant' })
markChannelCompositionChanged(rows)
reads = 0
scan = lastUserRowId(rows, scan, channelCompositionRevision())
const appended = { reads, id: scan.id }
assert.equal(appended.id, lastUser, 'a non-user append keeps the answer')
assert.ok(appended.reads <= 3, `an appended row must cost the tail only, cost ${appended.reads}`)

// A rearrangement that kept the length: one row swapped in the middle. The
// anchor at the tail still matches, so only the composition counter can tell
// this from "nothing happened" — and the scan must not trust its resume point.
rows[100] = { id: 5000, kind: 'assistant' }
markChannelCompositionChanged(rows)
reads = 0
scan = lastUserRowId(rows, scan, channelCompositionRevision())
const rewound = { reads, id: scan.id }
assert.equal(rewound.id, lastUser, 'a middle swap leaves the last user row alone')
assert.ok(rewound.reads >= 100, `a same-length rearrangement must be rescanned, cost ${rewound.reads}`)

// Same length, different ids: a session switch rewinds id numbering, so the
// anchor no longer matches and the scan must not trust its resume point.
const replaced = counted(build(TURNS).map((row, index) => ({ ...row, id: index + 1000 })))
reads = 0
scan = lastUserRowId(replaced, scan, channelCompositionRevision())
const afterReplace = { reads, id: scan.id }
assert.equal(afterReplace.id, replaced.length - 2 + 1000, 'a replaced transcript must be rescanned')
assert.ok(afterReplace.reads >= TURNS, `a replaced transcript must be read in full, cost ${afterReplace.reads}`)

reads = 0
scan = lastUserRowId(counted([]), scan, channelCompositionRevision())
assert.equal(scan.id, -1, 'an emptied transcript must not keep a stale id')

console.log(
  `first=${first.reads} unchanged=${unchanged.reads} appended=${appended.reads} ` +
  `rewound=${rewound.reads} replaced=${afterReplace.reads} id=${afterReplace.id}`,
)
console.log('PASS')
