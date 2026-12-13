/**
 * Rows the terminal has already pushed above the viewport.
 *
 * Two places need this number and they MUST agree: the renderer's diff loop
 * (`log-update.ts`), which skips rows that live in scrollback, and
 * `use-terminal-viewport.ts`, which decides whether an element is still on
 * screen. An element at the boundary that one treats as scrollback and the
 * other as visible either keeps animating forever or triggers a full reset on
 * every frame (the content-change flicker).
 *
 * `contentHeight` is the laid-out height of the frame, `viewportHeight` the
 * number of rows the terminal shows, and `cursorRestore` the extra row the
 * frame-end cursor restore scrolls away (0 or 1). The result is NOT clamped:
 * callers that need a floor apply their own, because the renderer also takes
 * the anchored pad into account in the same `Math.max`.
 */
export const scrollbackRowsOf = (
  contentHeight: number,
  viewportHeight: number,
  cursorRestore = 0,
): number => contentHeight - viewportHeight + cursorRestore
