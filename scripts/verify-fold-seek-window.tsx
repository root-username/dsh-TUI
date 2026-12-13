/**
 * A rail click on a turn folded behind the recent-rows window reveals the
 * history and seeks that row. The seek used to mount every row between the
 * target and the current window — on a 6k-row session that is a 4500-row
 * commit (measured 0.82 s of blocked main thread at 6000 rows), which the
 * user reads as the side timeline freezing the app.
 *
 * The seek may only mount the target plus the content a viewport covers: the
 * rows in between are never laid out, and `scrollToElement` lands the target
 * on its rendered top, so the rows above only affect the spacer and measure
 * again when the user scrolls into them.
 *
 * Run: node --import tsx/esm scripts/verify-fold-seek-window.tsx
 */
import './lib/fake-home.mjs'
import '../src/force-production-react.js'
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'
process.env.DSH_TUI_TASK_NOTIFICATIONS = 'off'

import type { ChatRow } from '../src/dsh-adapter/channel.js'
import type { DOMElement } from '../src/ink/dom.js'
import type { ScrollBoxHandle } from '../src/ui.js'
import type { ReactNode } from 'react'
import assert from 'node:assert/strict'

const [React, { PassThrough, Writable }, { Terminal }, ui, { MessageList }] = await Promise.all([
  import('react'), import('node:stream'), import('@xterm/headless'),
  import('../src/ui.js'), import('../src/components/MessageList.js'),
])
const { Box, ScrollBox, AlternateScreen, render, useTerminalSize } = ui
const { settled, viewportLines } = await import('./lib/term-test.mjs')

const columns = 100
const height = 36
const term = new Terminal({ cols: columns, rows: height, allowProposedApi: true })
const frames: string[][] = []
class Stdout extends Writable {
  columns = columns
  rows = height
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, done: () => void): void {
    term.write(String(chunk))
    frames.push(viewportLines(term))
    done()
  }
}
class Stdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

const TURNS = 500
const rows: ChatRow[] = []
for (let turn = 0; turn < TURNS; turn++) {
  rows.push({ id: rows.length + 1, kind: 'user', text: `PROMPT ${turn}` } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'assistant', text: `ANSWER ${turn}\nsecond line\nthird line` } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'tool', text: '' } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'assistant', text: `REPLY ${turn}` } as ChatRow)
}
const TARGET_TURN = 12
const TARGET_ROW = rows.find(row => row.kind === 'user' && row.text === `PROMPT ${TARGET_TURN}`)!

const mounted = new Map<number, DOMElement>()
let peak = 0
const registerRowRef = (id: number, el: DOMElement | null): void => {
  if (el) mounted.set(id, el)
  else mounted.delete(id)
  peak = Math.max(peak, mounted.size)
}
const noop = (): void => {}
const expandedRows = new Set<number>()

function Harness({ showAll, forceMount, onToggleAll }: { showAll: boolean; forceMount: number | null; onToggleAll: () => void }): ReactNode {
  const { columns: terminalWidth } = useTerminalSize()
  const [scroll, setScroll] = React.useState<ScrollBoxHandle | null>(null)
  // Chat lands the seek once the row's ref exists (the force-mount frame).
  React.useLayoutEffect(() => {
    if (forceMount === null || scroll === null) return
    const el = mounted.get(forceMount)
    if (el !== undefined) scroll.scrollToElement(el)
  })
  return <Box height={height} flexDirection="column">
    <ScrollBox ref={setScroll} height={height} flexDirection="column" stickyScroll>
      <MessageList rows={rows} expanded={false} expandedRows={expandedRows}
        selectedId={null} onToggleRow={noop} model="test" showAll={showAll} onToggleAll={onToggleAll}
        fullscreen historyPaintEnabled={false} scrollHandle={scroll}
        registerRowRef={registerRowRef} forceMountRowId={forceMount} />
    </ScrollBox>
  </Box>
}

const stdout = new Stdout()
const stdin = new Stdin()
const instance = await render(
  <AlternateScreen><Harness showAll={false} forceMount={null} onToggleAll={noop} /></AlternateScreen>,
  {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false,
  },
)
const screen = (): string => viewportLines(term).join('\n')

// `/` search seeks a row without expanding the fold first (Chat.seekRow):
// the row is behind the recent-rows window, so the seek alone finds nothing.
// The list has to peel the fold itself, or the jump dies silently.
let revealed = false
const searchSeek = (seek: number | null): ReactNode => (
  <AlternateScreen>
    <Harness showAll={revealed} forceMount={seek} onToggleAll={() => {
      revealed = true
      setTimeout(() => instance.rerender(searchSeek(seek)), 0)
    }} />
  </AlternateScreen>
)

try {
  assert.ok(await settled(() => screen().includes(`REPLY ${TURNS - 1}`)), 'the folded tail paints first')
  assert.ok(mounted.size <= 3 * height, `a folded tail mounts a viewport, got ${mounted.size}`)

  // Exactly what Chat.revealAndSeekRow does for a rail tick on an old turn:
  // expand the fold, then seek the row.
  peak = mounted.size
  instance.rerender(<AlternateScreen><Harness showAll forceMount={TARGET_ROW.id} onToggleAll={noop} /></AlternateScreen>)
  assert.ok(await settled(() => screen().includes(`PROMPT ${TARGET_TURN}`)), 'the seek paints the clicked turn')
  // The mount bound is the point: the seek must not lay out the rows between
  // the target and the window it left (4500 rows, 0.82 s before this gate).
  assert.ok(
    peak <= 3 * height,
    `a seek into folded history mounts the target and a viewport, not the whole path: ${peak} of ${rows.length} rows`,
  )
  // The clicked prompt owns the top of the transcript; the row keeps its
  // one-line top margin, so it may sit on the second screen line.
  assert.ok(
    viewportLines(term).slice(0, 3).join('\n').includes(`PROMPT ${TARGET_TURN}`),
    `the clicked turn sits at the top, got: ${JSON.stringify(viewportLines(term).slice(0, 3))}`,
  )

  instance.rerender(<AlternateScreen><Harness showAll forceMount={null} onToggleAll={noop} /></AlternateScreen>)
  const seekPeak = Math.max(peak, mounted.size)
  assert.ok(await settled(() => mounted.size <= 3 * height),
    `clearing the seek releases the window, ${mounted.size} rows stayed mounted`)

  // Third: a search seek lands on a folded row with the fold still closed.
  revealed = false
  instance.rerender(searchSeek(null))
  assert.ok(await settled(() => !screen().includes(`PROMPT ${TARGET_TURN}`)),
    'the closed fold hides the old turn again')
  peak = mounted.size
  instance.rerender(searchSeek(TARGET_ROW.id))
  assert.ok(await settled(() => screen().includes(`PROMPT ${TARGET_TURN}`)),
    'a seek into a folded row reveals the history and paints that row')
  assert.ok(peak <= 3 * height,
    `the revealed search seek still mounts a viewport, got ${peak} of ${rows.length}`)
  assert.ok(viewportLines(term).slice(0, 3).join('\n').includes(`PROMPT ${TARGET_TURN}`),
    `the searched turn sits at the top, got: ${JSON.stringify(viewportLines(term).slice(0, 3))}`)

  console.log(
    `PASS: fold seek window (${rows.length} rows, ${TURNS} turns; peak ${Math.max(seekPeak, peak)} mounted rows, ` +
    `target ${TARGET_ROW.id} on the top row)`,
  )
} finally {
  await instance.unmount()
}
