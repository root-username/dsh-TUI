/**
 * verify-timeline-turns — the rail's turn list walks the whole transcript, so it
 * must not follow the heights: an active stream re-measures its growing row on
 * every commit, and while the list was keyed on that geometry a 12k-row session
 * paid a full walk per frame (`isTurnRow` alone measured 0.93 ms a frame).
 *
 * Two halves, both counted rather than asserted in prose:
 *  - the helper: a structure key rebuilds the walk, a geometry-only change
 *    re-derives the window's tops without visiting a single row;
 *  - the wiring: MessageList's turn memo key must not carry the geometry
 *    version. The source scan has a positive control, so a renamed const makes
 *    it fail loudly instead of passing vacuously.
 *
 * Run: node --import tsx/esm scripts/verify-timeline-turns.ts
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import {
  buildTurnRail,
  isTurnRow,
  resetTurnWalkVisits,
  turnRailTurns,
  turnWalkVisits,
  type TurnRailState,
} from '../src/screens/timelineTurns.js'
import type { ChatRow } from '../src/dsh-adapter/channel.js'

const ROWS = 12001
const WINDOW = 120
const HEIGHT = 3

const rows: ChatRow[] = Array.from({ length: ROWS }, (_, index) => ({
  id: index + 1,
  kind: index % 4 === 0 ? 'user' : 'assistant',
  text: index % 4 === 0 ? `turn ${index}` : 'reply',
})) as unknown as ChatRow[]

const windowIndexById = new Map<number, number>()
for (let index = ROWS - WINDOW; index < ROWS; index += 1) windowIndexById.set(rows[index]!.id, index - (ROWS - WINDOW))

let previews = 0
const previewOf = (row: ChatRow): string => {
  previews += 1
  return row.text.slice(0, 40)
}

/** The walk the helper replaced: every row, every frame. */
let referenceVisits = 0
let referenceTurns = 0
for (let index = 0; index < rows.length; index += 1) {
  referenceVisits += 1
  if (isTurnRow(rows[index]!)) referenceTurns += 1
}
assert.equal(referenceVisits, ROWS, `the walk this helper replaced visits every row, ${referenceVisits}`)
assert.equal(referenceTurns, 3001, `the transcript holds one turn every four rows, ${referenceTurns}`)

resetTurnWalkVisits()
previews = 0
const built = buildTurnRail({ key: 'structure-1', rows, windowIndexById, previewOf })
assert.equal(turnWalkVisits(), ROWS, `the first build walks the transcript once, ${turnWalkVisits()}`)
assert.equal(built.entries.length, referenceTurns, 'every turn row reaches the rail')
assert.equal(previews, referenceTurns, 'one preview per turn, none for the rows that are not turns')
assert.equal(built.measuredSlots.length, 30, `the window holds 30 turns, ${built.measuredSlots.length}`)
const folded = built.entries.filter((entry) => entry.windowIndex < 0).length
assert.equal(folded, 2971, `folded turns keep a -1 top, ${folded} folded`)
assert.equal(built.settled[0]!.top, -1, 'a folded turn carries top -1')
assert.equal(built.settled[0]!.folded, true, 'a folded turn is marked folded')
assert.equal(built.settled[built.measuredSlots[0]!], undefined, 'a measured slot waits for its top')

// A streamed reply grows: heights move, the row list does not, membership does
// not. The list must serve the frame without visiting a single row.
const topsOf = (state: TurnRailState, shift: number): number[] =>
  turnRailTurns(state, (entry) => entry.windowIndex * HEIGHT + shift).map((turn) => turn.top)

resetTurnWalkVisits()
const first = turnRailTurns(built, (entry) => entry.windowIndex * HEIGHT + 11)
const firstTops = first.map((turn) => turn.top)
assert.equal(turnWalkVisits(), 0, `a geometry-only frame walks no rows, walked ${turnWalkVisits()}`)
assert.equal(first.length, referenceTurns, 'the rail still covers the whole conversation')
const headSlot = built.measuredSlots[0]!
const headEntry = built.entries[headSlot]!
assert.equal(firstTops[headSlot], headEntry.windowIndex * HEIGHT + 11, 'a measured top comes from the window')
assert.equal(firstTops[0], -1, 'a folded top stays unknown')
assert.equal(first[0]!.folded, true, 'a folded turn stays folded')

// Nothing moved at all: the same array, no allocation.
const second = turnRailTurns(built, (entry) => entry.windowIndex * HEIGHT + 11)
assert.equal(second, first, 'an unchanged frame reuses the rail array')

// The measured row grew by one line: only the window's tops follow.
const grown = turnRailTurns(built, (entry) => entry.windowIndex * HEIGHT + 12)
assert.notEqual(grown, first, 'a moved top produces a new array')
assert.equal(turnWalkVisits(), 0, 'a moved top still walks no rows')
assert.equal(grown[headSlot]!.top, headEntry.windowIndex * HEIGHT + 12, 'the window top follows the geometry')
assert.equal(grown[0], first[0], 'the folded turns are the very same objects')
assert.deepEqual(topsOf(built, 12), grown.map((turn) => turn.top), 'every top is re-derived for the window only')

// An appended turn changes the row count: the walk runs again.
const appended = [...rows, { id: ROWS + 5, kind: 'user', text: 'fresh prompt' }] as unknown as ChatRow[]
resetTurnWalkVisits()
previews = 0
const rebuilt = buildTurnRail({ key: 'structure-2', rows: appended, windowIndexById, previewOf })
assert.equal(turnWalkVisits(), ROWS + 1, `an appended turn rewaks the transcript, ${turnWalkVisits()}`)
assert.equal(rebuilt.entries.length, referenceTurns + 1, 'the appended turn reaches the rail')
assert.equal(previews, referenceTurns + 1, 'one preview per turn on the rebuild')

// A turn row replaced in place (rewind, re-adopt): the same length, a new key.
const replaced = [...rows]
replaced[0] = { id: 1, kind: 'user', text: 'rewritten prompt' } as ChatRow
resetTurnWalkVisits()
const rewritten = buildTurnRail({ key: 'structure-3', rows: replaced, windowIndexById, previewOf })
assert.equal(turnWalkVisits(), ROWS, 'a replaced turn row rebuilds the previews')
assert.equal(rewritten.entries[0]!.preview, 'rewritten prompt', 'the rail preview follows the row')

// The window may slide over the same rows: membership is the key's job, and the
// rebuilt list must move turns between measured and folded.
const higherWindow = new Map<number, number>()
for (let index = 0; index < WINDOW; index += 1) higherWindow.set(rows[index]!.id, index)
const slid = buildTurnRail({ key: 'structure-4', rows, windowIndexById: higherWindow, previewOf })
assert.equal(slid.measuredSlots.length, 30, 'the slid window still holds its turns')
assert.equal(slid.entries[0]!.windowIndex, 0, 'the head turn is measured now')
assert.equal(slid.settled[0], undefined, 'a turn that entered the window drops its folded object')
assert.equal(slid.entries[slid.entries.length - 1]!.windowIndex, -1, 'a turn that left the window folds')

// The wiring: MessageList must key the rail on structure, not on heights.
const source = readFileSync(new URL('../src/components/MessageList.tsx', import.meta.url), 'utf8')
const keyLine = /const railKey = [^\n]+/.exec(source)
assert.ok(keyLine !== null, 'MessageList builds the rail key on one line')
const structural = (line: string): boolean =>
  line.includes('visGenRef') && line.includes('rows.length') && !line.includes('heightsVersionRef')
assert.equal(
  structural('const railKey = `${visGenRef.current}:${heightsVersionRef.current}:${rows.length}`'),
  false,
  'the check would reject a geometry-keyed rail',
)
assert.equal(
  structural('const railKey = `${visGenRef.current}:${rows.length}:${columns}:${lang}`'),
  true,
  'the check accepts a structure-keyed rail',
)
assert.equal(structural(keyLine![0]), true, `the rail key must follow structure only, found: ${keyLine![0]}`)
assert.equal(/buildTurnRail/.test(source), true, 'MessageList builds the rail through the helper')
assert.equal(/turnRailTurns/.test(source), true, 'MessageList applies the tops through the helper')

console.log(
  `referenceVisits=${referenceVisits} firstBuild=${ROWS} geometryFrames=0 turns=${referenceTurns} ` +
  `windowTurns=${built.measuredSlots.length} folded=${folded}`,
)
console.log('PASS')
