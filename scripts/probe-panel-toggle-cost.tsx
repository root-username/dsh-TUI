/**
 * How long does ⌘/ (the side-panel shortcut) take to change the frame on a
 * loaded long session?
 *
 * The reported shape: the key does nothing for seconds, the panel then flashes
 * for a fraction of it, and a second press closes it again — the keypress was
 * handled promptly and the RENDER it queued was what blocked. So this probe
 * measures the commit a toggle schedules, not the keystroke path.
 *
 * Run: node --import tsx/esm scripts/probe-panel-toggle-cost.tsx
 * Env: TURNS (default 400), PANELS (default btw), SHOWALL=1 to reveal history.
 */
import './lib/fake-home.mjs'
import '../src/force-production-react.js'
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'
process.env.DSH_TUI_TASK_NOTIFICATIONS = 'off'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, { render, AlternateScreen }, { Chat }, { QuestionStore }, { LOCAL_COMMANDS, completeCommands }, prefs, keymap] =
  await Promise.all([
    import('node:stream'),
    import('react'),
    import('@xterm/headless'),
    import('../src/ui.js'),
    import('../src/screens/Chat.js'),
    import('../src/dsh-adapter/questions.js'),
    import('../src/commands.js'),
    import('../src/tuiDisplayPrefs.js'),
    import('../src/utils/keymap.js'),
  ])

const COLS = Number(process.env.COLS ?? 120)
const ROWS = Number(process.env.ROWS ?? 40)
const TURNS = Number(process.env.TURNS ?? 400)
const PANELS = process.env.PANELS ?? 'btw'
const INLINE = process.env.INLINE === '1'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS; rows = ROWS; isTTY = true
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

const md = (n: number): string =>
  `### Step ${n}\n\nBody paragraph with **bold**, \`code\` and a list:\n\n- first point about parsing input\n- second point about visiting nodes\n- third point about source maps\n\n\`\`\`ts\nexport function fold${n}(node: Node): Node {\n  if (node.kind === 'num') return node\n  const lhs = fold${n}(node.lhs)\n  const rhs = fold${n}(node.rhs)\n  return { ...node, lhs, rhs }\n}\n\`\`\`\n\nConclusion: safe to inline.`

const rows: any[] = []
let id = 0
for (let turn = 1; turn <= TURNS; turn++) {
  rows.push({ id: ++id, kind: 'user', text: `Implement module ${turn} and cover the edge cases.` })
  rows.push({ id: ++id, kind: 'reasoning', text: `Reasoning ${turn}: `.padEnd(1600, 'inspect the input shape, then walk nodes; bounds are empty input, deep nesting, cycles.') })
  for (let t = 0; t < 2; t++) {
    rows.push({
      id: ++id, kind: 'tool', text: '',
      tool: {
        callId: `t${turn}-${t}`, name: t ? 'Bash' : 'Read',
        argsText: t ? '{"command": "node --check mod.js"}' : `{"file_path": "/src/mod${turn}.ts"}`,
        argsFull: '{}', status: 'ok', startedAt: 0, durationMs: 30,
        resultText: Array.from({ length: 40 }, (_, i) => `  line ${i}: module ${turn}-${t} ok depth=${i}`).join('\n'),
      },
    })
  }
  rows.push({ id: ++id, kind: 'assistant', text: md(turn) + '\n\n' + md(turn + 1000) })
}

const listeners = new Set<() => void>()
const channel: any = {
  whaleIdle: false,
  sessionId: 'probe-session', backgroundJobs: [], jobs: [], lastUsage: undefined,
  version: 0, rows, status: 'idle', sessionTitle: 'probe', agentId: 'probe',
  model: 'deepseek-v4-flash', provider: 'deepseek', reasoningEffort: 'max', effortLevels: [],
  tokens: { input: 0, output: 0 }, cwd: '/tmp/demo', displayCwd: '/tmp/demo', gitBranch: 'main',
  working: false, spinnerMode: 'requesting', responseChars: 0, activeToolCount: 0, turnStart: 0,
  pending: [], commandList: LOCAL_COMMANDS, notifications: [], mode: { plan: false, sandbox: undefined },
  activityFrames: 'moon8', agentPreset: undefined, subagents: [], lastUserText: `Implement module ${TURNS}`,
  scrollGutter: 'timeline', whale: true, todos: [], goal: undefined,
  subscribe(cb: () => void) { listeners.add(cb); return () => listeners.delete(cb) },
  submit: () => {}, cancel: () => {}, clear: () => {}, notify: () => {},
  listModels: () => Promise.resolve([]), listSessions: () => Promise.resolve([]),
  deleteSession: () => Promise.resolve(true), renameSessionTo: () => Promise.resolve(true),
  setResumeTarget: () => {}, loadOlder: () => {}, mcpStatus: () => [], pushLocal: () => {},
  sideQuestion: () => Promise.resolve(''),
  commandCompletions: (input: string) => completeCommands(input),
}

prefs.applySidePanelPanels(PANELS)
prefs.applySidePanelSplitEnabled(true)
prefs.applySidePanelOpen(false)
keymap.setKeymapOverrides({ sidePanel: 'alt+b' })

const frames: any[] = []
const t0 = performance.now()
const input = new FakeStdin()
const inst = await render(
  <AlternateScreen><Chat channel={channel} questionStore={new QuestionStore()} fullscreen={!INLINE} /></AlternateScreen>,
  {
    stdout: new FakeStdout() as any, stdin: input as any, stderr: new FakeStderr() as any,
    exitOnCtrlC: false, patchConsole: false,
    onFrame: (f: any) => { frames.push({ at: performance.now() - t0, ...f }) },
  },
)

/** Waits until the renderer has stopped producing frames. */
async function quiet(ms = 500): Promise<number> {
  let last = -1, rounds = 0
  while (rounds < Math.ceil(ms / 100)) {
    await sleep(100)
    if (frames.length === last) rounds++
    else { rounds = 0; last = frames.length }
  }
  return performance.now() - t0
}

const openAt = await quiet()
console.log(`fixture: ${rows.length} rows / ${TURNS} turns, ${COLS}x${ROWS}, panels=${PANELS}, opened in ${openAt.toFixed(0)}ms`)
console.log(`prefs: splitEnabled=${prefs.getSidePanelSplitEnabled()} open=${prefs.getSidePanelOpen()} panels=${prefs.getSidePanelPanels()}`)
console.log(`keymap: sidePanel matches alt+b = ${keymap.actionMatches('sidePanel', 'b', { meta: true } as any)}`)
const { viewportLines } = await import('./lib/term-test.mjs')
console.log('screen head:\n' + viewportLines(term, ROWS).slice(0, 10).map(l => '|' + l + '|').join('\n'))

/** One toggle: the same live-store write the hotkey performs, so the measured
 *  cost is the render it schedules (the keystroke path itself is microseconds). */
async function toggle(label: string, open: boolean): Promise<void> {
  await quiet(300)
  frames.length = 0
  const pressedAt = performance.now()
  prefs.applySidePanelOpen(open)
  await quiet(600)
  const finishAt = performance.now()
  const first = frames.find(f => f.durationMs > 0)
  const ms = frames.map(f => f.durationMs)
  const commit = frames.map(f => f.phases?.commit ?? 0)
  const yoga = frames.map(f => f.phases?.yoga ?? 0)
  const renderer = frames.map(f => f.phases?.renderer ?? 0)
  const visited = Math.max(...frames.map(f => f.phases?.yogaVisited ?? 0), 0)
  const measured = Math.max(...frames.map(f => f.phases?.yogaMeasured ?? 0), 0)
  const patches = Math.max(...frames.map(f => f.phases?.patches ?? 0), 0)
  const live = Math.max(...frames.map(f => f.phases?.yogaLive ?? 0), 0)
  const sum = (a: number[]) => a.reduce((s, x) => s + x, 0)
  console.log(`${label}: frames=${frames.length} wall=${(finishAt - pressedAt).toFixed(0)}ms firstPaint=+${(first ? first.at - (pressedAt - t0) : -1).toFixed(0)}ms maxFrame=${Math.max(...ms, 0).toFixed(1)}ms sumFrame=${sum(ms).toFixed(0)}ms commit=${sum(commit).toFixed(0)}ms yoga=${sum(yoga).toFixed(0)}ms renderer=${sum(renderer).toFixed(0)}ms visited=${visited} measured=${measured} patches=${patches} yogaLive=${live}`)
}

if (process.env.SHOWALL === '1') {
  frames.length = 0
  const at = performance.now()
  input.write('\x05')
  await quiet(600)
  console.log(`showAll (ctrl+e): frames=${frames.length} wall=${(performance.now() - at).toFixed(0)}ms maxFrame=${Math.max(...frames.map(f => f.durationMs), 0).toFixed(1)}ms`)
}

// WARM: a working session, not a freshly opened one. Scroll through the
// transcript and stream a few rows the way a live turn does, so the mounted
// window and the caches are in the shape hours of use leave behind.
if (process.env.WARM === '1') {
  frames.length = 0
  const at = performance.now()
  for (let round = 0; round < 6; round += 1) {
    for (let i = 0; i < 60; i++) { input.write('\x1b[<64;90;30M'); await sleep(6) }
    await sleep(60)
    for (let i = 0; i < 60; i++) { input.write('\x1b[<65;90;30M'); await sleep(6) }
    await sleep(60)
  }
  const streamRow = rows[rows.length - 1]!
  streamRow.streaming = true
  const base = streamRow.text
  for (let chunk = 1; chunk <= 40; chunk++) {
    streamRow.text = base + '\n\nstreamed paragraph '.repeat(chunk)
    channel.version++
    listeners.forEach(l => l())
    await sleep(33)
  }
  streamRow.streaming = undefined
  await quiet(600)
  console.log(`warm-up: frames=${frames.length} wall=${(performance.now() - at).toFixed(0)}ms maxFrame=${Math.max(...frames.map(f => f.durationMs), 0).toFixed(1)}ms`)
}

// SCROLLUP=<n>: park the reader in the middle of the history — the position a
// loaded session is read from, and the one where a width change has to
// re-derive a window that is not the sticky tail.
if (process.env.SCROLLUP !== undefined) {
  frames.length = 0
  const at = performance.now()
  const steps = Number(process.env.SCROLLUP)
  for (let i = 0; i < steps; i++) { input.write('\x1b[<64;90;30M'); if (i % 20 === 0) await sleep(1) }
  await quiet(900)
  console.log(`scroll up ${steps}: frames=${frames.length} wall=${(performance.now() - at).toFixed(0)}ms maxFrame=${Math.max(...frames.map(f => f.durationMs), 0).toFixed(1)}ms`)
  console.log('scrolled screen (first 6 rows):\n' + viewportLines(term, ROWS).slice(0, 6).map(l => '|' + l + '|').join('\n'))
}

await toggle('open ', true)
console.log('opened screen (first 14 rows):\n' + viewportLines(term, ROWS).slice(0, 14).map(l => '|' + l + '|').join('\n'))
await toggle('close', false)
await toggle('open#2 ', true)
await toggle('close#2', false)


await inst.unmount()
process.exit(0)
