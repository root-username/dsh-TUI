/**
 * Interaction budget for a long transcript: every way a user moves through a
 * 6k-row session must cost a viewport-sized commit, not the distance travelled.
 *
 * The regression this guards: a seek into a row folded behind the recent-rows
 * window mounted every row between the target and the window it left — a rail
 * click on an old turn laid out 4500 rows and blocked the main thread for
 * 0.82 s. The same class of widening can come back through any of these paths
 * (scroll burst, fold reveal, folded seek, measured seek, fold back, jump to
 * the tail), so each one is measured instead of the single reported instance.
 *
 * Run: node --import tsx/esm scripts/verify-transcript-interaction-budget.tsx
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
class Stdout extends Writable {
  columns = columns
  rows = height
  isTTY = true
  _write(chunk: unknown, _encoding: BufferEncoding, done: () => void): void {
    term.write(String(chunk))
    done()
  }
}
class Stdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

const TURNS = 1500
const rows: ChatRow[] = []
for (let turn = 0; turn < TURNS; turn++) {
  rows.push({ id: rows.length + 1, kind: 'user', text: `PROMPT ${turn}` } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'assistant', text: `ANSWER ${turn}\nsecond line\nthird line` } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'tool', text: '' } as ChatRow)
  rows.push({ id: rows.length + 1, kind: 'assistant', text: `REPLY ${turn}` } as ChatRow)
}
const turnRow = (turn: number): ChatRow =>
  rows.find(row => row.kind === 'user' && row.text === `PROMPT ${turn}`)!
const BUDGET = 3 * height

const mounted = new Map<number, DOMElement>()
let peak = 0
const registerRowRef = (id: number, el: DOMElement | null): void => {
  if (el) mounted.set(id, el)
  else mounted.delete(id)
  peak = Math.max(peak, mounted.size)
}
const noop = (): void => {}
const expandedRows = new Set<number>()
let handle: ScrollBoxHandle | null = null

function Harness({ showAll, forceMount }: { showAll: boolean; forceMount: number | null }): ReactNode {
  const { columns: terminalWidth } = useTerminalSize()
  const [scroll, setScroll] = React.useState<ScrollBoxHandle | null>(null)
  handle = scroll
  // Chat lands a seek once the row's ref exists (the force-mount frame).
  React.useLayoutEffect(() => {
    if (forceMount === null || scroll === null) return
    const el = mounted.get(forceMount)
    if (el !== undefined) scroll.scrollToElement(el)
  })
  return <Box height={height} flexDirection="column">
    <ScrollBox ref={setScroll} height={height} flexDirection="column" stickyScroll>
      <MessageList rows={rows} expanded={false} expandedRows={expandedRows}
        selectedId={null} onToggleRow={noop} model="test" showAll={showAll} onToggleAll={noop}
        fullscreen historyPaintEnabled={false} scrollHandle={scroll} terminalWidth={terminalWidth}
        registerRowRef={registerRowRef} forceMountRowId={forceMount} />
    </ScrollBox>
  </Box>
}

const stdout = new Stdout()
const stdin = new Stdin()
const instance = await render(
  <AlternateScreen><Harness showAll={false} forceMount={null} /></AlternateScreen>,
  {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false, patchConsole: false,
  },
)
const screen = (): string => viewportLines(term).join('\n')
const report: string[] = []

/** Runs one interaction and asserts it stayed inside the budget. */
async function step(name: string, run: () => void | Promise<void>, landed: () => boolean): Promise<void> {
  peak = mounted.size
  await run()
  assert.ok(await settled(landed), `${name}: the content it moves to is painted`)
  assert.ok(peak <= BUDGET, `${name} mounted ${peak} of ${rows.length} rows (budget ${BUDGET})`)
  report.push(`${name}=${peak}`)
}

try {
  assert.ok(await settled(() => screen().includes(`REPLY ${TURNS - 1}`)), 'the folded tail paints first')
  assert.ok(mounted.size <= BUDGET, `a folded tail mounts a viewport, got ${mounted.size}`)

  // A rail tick for an old turn, from a folded tail: Chat.revealAndSeekRow
  // expands the fold and forces the row into the window in ONE commit. This is
  // the reported regression, and it runs first so the viewport is still at the
  // tail where a reader actually is when they click the rail.
  await step('folded seek', () => {
    instance.rerender(<AlternateScreen><Harness showAll forceMount={turnRow(12).id} /></AlternateScreen>)
  }, () => screen().includes('PROMPT 12'))

  // A rail tick for a turn whose row already sits in the window: coordinate jump.
  await step('measured seek', () => {
    instance.rerender(<AlternateScreen><Harness showAll forceMount={turnRow(30).id} /></AlternateScreen>)
  }, () => screen().includes('PROMPT 30'))

  // Fold back to the recent-rows window.
  await step('fold away', () => {
    instance.rerender(<AlternateScreen><Harness showAll={false} forceMount={null} /></AlternateScreen>)
  }, () => screen().includes(`REPLY ${TURNS - 1}`))

  await step('scroll burst', () => {
    const scroll = handle!
    for (let n = 0; n < 3; n++) scroll.scrollBy(-height)
  }, () => screen().includes('PROMPT') === true)

  // Jump to the tail from a scrolled-up position.
  await step('jump to tail', () => {
    handle!.scrollToBottom()
  }, () => screen().includes(`REPLY ${TURNS - 1}`))

  // The fold divider's "show previous messages": reveal the history, no seek.
  await step('fold reveal', () => {
    instance.rerender(<AlternateScreen><Harness showAll forceMount={null} /></AlternateScreen>)
  }, () => screen().includes('PROMPT') === true)

  console.log(`PASS: interaction budget (${rows.length} rows, ${TURNS} turns, budget ${BUDGET} mounted; ${report.join(' ')})`)
} finally {
  await instance.unmount()
}
