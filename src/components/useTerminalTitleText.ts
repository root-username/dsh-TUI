import React from 'react'
import type { BackgroundJobState, ChatRow, SubagentState } from '../adapter/ports/channel-view.js'
import { createTurnLatch, foldTurnLatch, type TurnLatch } from '../channel/turn-latch.js'
import { liveChildCount, terminalTitleState, terminalTitleText, waitsOnChild } from './terminalTitle.js'

/**
 * The channel facts the tab title reads, taken as one object so the hook — not
 * its caller — decides which field carries which fact. `ChannelUi` satisfies it
 * structurally; the optional fields are what a verify stub may predate.
 */
export interface TabTitleChannel {
  /** Identity of the session on screen; a switch is a resume of another tab. */
  readonly sessionId: string
  /** Changes on every live Agent rebind. */
  readonly agentBindingGeneration: number
  readonly status: 'starting' | 'idle' | 'running' | 'disposed'
  /** A turn is running. */
  readonly working: boolean
  /** Turn ends seen live since adoption; absent on older stubs. */
  readonly liveTurnEnds?: number
  /** Short session label the title carries. */
  readonly sessionTitle: string
  readonly rows: readonly ChatRow[]
  readonly subagents?: readonly SubagentState[]
  readonly backgroundJobs?: readonly BackgroundJobState[]
}

/**
 * The terminal tab title: a state glyph, then the session title.
 *
 * State comes from activity the user can act on — a live turn, a call holding
 * it on a child, children that will report back — and from the shared turn
 * latch, which keeps a resumed or untouched tab `neutral` until this tab has
 * actually run something. No timer and no animation: the title changes on those
 * transitions only, so a settled tab writes it once and goes quiet.
 * @param channel - the session the title describes.
 * @returns the title string for `useTerminalTitle`.
 */
export function useTerminalTitleText(channel: TabTitleChannel): string {
  const latchRef = React.useRef<TurnLatch>(createTurnLatch(channel.sessionId, channel.agentBindingGeneration))

  // `status === 'running'` counts like `working`: both report the same live
  // turn (the OSC 7501 hook reads them the same way), and a tab saying "at
  // rest" while the terminal's own status record says "working" is wrong twice.
  // Neither one arms the latch, though: it answers "has this tab run a turn
  // here", and a phase claim is not a turn.
  const working = channel.working || channel.status === 'running'
  const folded = foldTurnLatch(latchRef.current, {
    sessionId: channel.sessionId,
    generation: channel.agentBindingGeneration,
    liveTurnEnds: channel.liveTurnEnds ?? 0,
  })
  // Written after the render: a render only ever READS the latch, and folding a
  // stale one still lands on the right answer (it resets across sessions, and
  // `sawTurn` only ever turns on). The latch landing a render late still has to
  // paint: nothing else repaints a settled tab, so a fold that changes forces
  // one render. Otherwise the tab keeps `neutral` until some animation tick
  // happens to repaint it, and a quiet session shows the wrong glyph.
  const [, rerender] = React.useReducer((renders: number) => renders + 1, 0)
  React.useEffect(() => {
    if (folded.latch === latchRef.current) return
    latchRef.current = folded.latch
    rerender()
  }, [folded.latch])

  return terminalTitleText(
    terminalTitleState({
      working,
      waitingOnChild: working && waitsOnChild(channel.rows),
      liveChildren: liveChildCount(channel.backgroundJobs, channel.subagents),
      sawTurn: folded.latch.sawTurn,
    }),
    channel.sessionTitle,
  )
}
