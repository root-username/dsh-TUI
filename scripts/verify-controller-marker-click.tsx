/**
 * Exercise controller actions through Chat, the headless terminal and the command registry.
 *
 * Run: node --import tsx/esm scripts/verify-controller-marker-click.tsx
 */
import fakeHome from './lib/fake-home.mjs'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TuiMentionHost } from '../src/dsh-adapter/mention-providers.js'
import type { FileCandidate } from '../src/utils/fileSuggestions.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { settled, viewportLines } from './lib/term-test.mjs'

process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, { render, AlternateScreen }, { Chat }, { QuestionStore }, { completeCommands, LOCAL_COMMANDS }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/screens/Chat.js'),
  import('../src/dsh-adapter/questions.js'),
  import('../src/commands.js'),
])
const [{ Context }, { CommandRuntime }, { Session, SessionId }, { createExternalCommandInvoker }, { createComposerImages }, { createChannelOwner }] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-commands'),
  import('@deepseek-ai/dsh-session'),
  import('../src/dsh-adapter/channel/external-commands.js'),
  import('../src/dsh-adapter/channel/composer-images.js'),
  import('../src/dsh-adapter/channel/owner.js'),
])

const mode = process.argv[2] ?? 'full'
const startsWithMouse = process.argv[4] === 'on'
if (mode === 'disabled') process.env.DSH_TUI_DISABLE_MOUSE = '1'
else delete process.env.DSH_TUI_DISABLE_MOUSE
const COLS = Number(process.argv[3] ?? 68)
const ROWS = mode === 'full' ? 44 : 64
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
const stdout = new FakeStdout()
const stderr = new FakeStderr()
const stdin = new FakeStdin()

function screenLines(): string[] {
  return viewportLines(term)
}
/** SGR клик: press+release в одну клетку (1-indexed). */
function clickCell(col1: number, row1: number): void {
  stdin.write(`\x1b[<0;${col1};${row1}M`)
  stdin.write(`\x1b[<0;${col1};${row1}m`)
}

const calls: string[] = []
const notifications: string[] = []
const ctx = new Context()
const commands = new CommandRuntime(ctx)
const session = Session.create(SessionId('controller-marker-click'))
const agent = { id: session.id, session, ctx }
const owner = createChannelOwner()
const unregister = commands.register({
  name: 'handoff-rate',
  description: 'Rate the controller verdict',
  handler({ rawInput }) {
    calls.push(rawInput.trim())
    return { kind: 'success' }
  },
})
const { invoke } = createExternalCommandInvoker(ctx, {
  commandService: commands,
  runtime: { mode: 'legacy', slices: [] },
  agent: () => agent as never,
  capture: () => 0,
  bindingCurrent: () => true,
  allows: () => true,
  composer: createComposerImages(ctx, owner, { generation: () => 0 }),
  attachments: () => undefined,
  notify: text => notifications.push(text),
})
const fileQueries: string[] = []
const providerQueries: string[] = []
for (const index of [0, 17, 91]) writeFileSync(join(fakeHome, `${index}-artifact.txt`), 'fixture')
const mentionProviders = {
  register() { throw new Error('registration is outside this fixture') },
  size: () => 1,
  async complete(query: string) {
    providerQueries.push(query)
    return '91'.startsWith(query) ? [{
      id: 'matching-provider',
      kind: 'provided' as const,
      providerId: 'fixture',
      section: 'Fixture',
      label: '91 reference',
      insertText: 'provider replacement',
    }] : []
  },
} satisfies TuiMentionHost
const listeners = new Set<() => void>()
const markerRow = {
  id: 1,
  kind: 'notice',
  text: 'Почему: [точная причина](literal) ' + 'проверка '.repeat(8) + 'перенос\n\n'
    + 'Действие: продолжить\nДлинная строка ' + 'x'.repeat(1020) + ' Длинный хвост\n'
    + 'Последняя строка',
  controllerTitle: '⚖ Контролёр №4: MISSED_ACTION 0.9 · клик — оценить',
  action: { command: 'handoff-rate', input: '4 @0' },
  seq: 0,
}
const legacyRow = {
  id: 3,
  kind: 'notice',
  text: markerRow.controllerTitle.replace('MISSED_ACTION 0.9', 'OBLIGATION'),
  action: { command: 'handoff-rate', input: '4 @17' },
  seq: 17,
}
const channel: any = {
  whaleIdle: false,
  version: 0,
  rows: [
    { id: 0, kind: 'assistant', text: 'Ответ до контролёра' },
    markerRow,
    { id: 2, kind: 'assistant', text: 'Ответ после контролёра' },
    { id: 4, kind: 'notice', noticeTitle: 'Adjacent notice', text: 'Adjacent body' },
    ...(mode === 'full' ? [] : [legacyRow]),
  ],
  status: 'idle',
  ready: true,
  agentBindingGeneration: 0,
  sessionTitle: 'probe',
  agentId: 'probe',
  model: 'deepseek-v4-flash',
  provider: 'deepseek',
  reasoningEffort: 'max',
  effortLevels: [],
  tokens: { input: 0, output: 0 },
  cwd: '/tmp/demo',
  displayCwd: '/tmp/demo',
  gitBranch: 'main',
  working: false,
  spinnerMode: 'requesting',
  responseChars: 0,
  activeToolCount: 0,
  turnStart: 0,
  pending: [],
  commandList: [...LOCAL_COMMANDS, { name: 'handoff-rate', description: 'Оценить вердикт контролёра', external: true }],
  notifications: [],
  mode: { plan: false, sandbox: undefined },
  activityFrames: 'moon8',
  agentPreset: undefined,
  subscribe(cb: () => void) { listeners.add(cb); return () => listeners.delete(cb) },
  submit: () => {},
  cancel: () => {},
  clear: () => {},
  notify: (text: string) => notifications.push(text),
  listModels: () => Promise.resolve([]),
  async listFileCandidates(query: string): Promise<readonly FileCandidate[]> {
    fileQueries.push(query)
    return readdirSync(fakeHome).filter(name => /^\d+-artifact\.txt$/u.test(name) && name.startsWith(query))
      .map(path => ({ id: path, path, displayPath: path, name: path, kind: 'file', score: 100 }))
  },
  listSessions: () => [],
  setResumeTarget: () => {},
  loadOlder: () => {},
  mcpStatus: () => [],
  pushLocal: () => {},
  commandCompletions: (input: string) => completeCommands(input),
  runExternalCommandOutcome: invoke,
}

const chat = <Chat channel={channel} questionStore={new QuestionStore()} onExit={() => {}} extensionMentions={mentionProviders} />
const withMouse = <AlternateScreen>{chat}</AlternateScreen>
const withoutMouse = <AlternateScreen mouseTracking={false}>{chat}</AlternateScreen>
let mounts = 0
let unmounts = 0
function MountedChat(): React.ReactNode {
  React.useEffect(() => {
    mounts += 1
    return () => { unmounts += 1 }
  }, [])
  return chat
}
const mountedChat = <MountedChat />
const trackingTree = (enabled: boolean) => <AlternateScreen mouseTracking={enabled}>{mountedChat}</AlternateScreen>
const inst = await render(
  mode === 'toggle' ? trackingTree(startsWithMouse) : mode === 'inline' ? chat : mode === 'no-mouse' ? withoutMouse : withMouse,
  { stdout: stdout as any, stdin: stdin as any, stderr: stderr as any, exitOnCtrlC: false, patchConsole: false },
)
await settled(() => screenLines().some(line => line.includes('Adjacent body')))

const lines = screenLines()
const rowIdx = lines.findIndex(l => l.includes('⚖ Контролёр'))
check('маркер контролёра виден в чате', rowIdx >= 0, rowIdx >= 0 ? `строка ${rowIdx}: ${lines[rowIdx]!.trim()}` : '')
if (rowIdx < 0) {
  console.log('=== экран ===')
  for (const [i, l] of lines.entries()) if (l.trim()) console.log(`${String(i).padStart(2)} |${l}`)
  process.exit(1)
}
check('до клика команда не вызывалась', calls.length === 0, JSON.stringify(calls))

if (mode === 'toggle') {
  const { default: instances } = await import('../src/ink/instances.js')
  const renderer = instances.get(stdout as never)
  const hint = `/${markerRow.action.command} ${markerRow.action.input}`
  for (const [index, enabled] of [startsWithMouse, !startsWithMouse, startsWithMouse].entries()) {
    if (index > 0) inst.rerender(trackingTree(enabled))
    const rendererReady = await settled(() => renderer?.isAltScreenMouseTracking === enabled)
    check(`Tracking=${enabled}: the same renderer and Chat stay mounted`,
      rendererReady && instances.get(stdout as never) === renderer && mounts === 1 && unmounts === 0)
    check(`Tracking=${enabled}: the title offers the available exact action`, await settled(() => {
      const current = screenLines()
      const title = current.find(line => line.includes('⚖ Контролёр'))
      return title !== undefined && title.includes('клик — оценить') === enabled
        && current.some(line => line.trim() === hint) === !enabled
    }))
    const current = screenLines()
    const row = current.findIndex(line => line.includes('⚖ Контролёр'))
    const before = calls.length
    if (row >= 0) clickCell(current[row]!.indexOf('Контролёр') + 1, row + 1)
    if (!enabled) {
      await sleep(250) // 固定窗:探针 A forced SGR report must not dispatch when tracking is disabled.
    }
    check(`Tracking=${enabled}: SGR dispatch matches the available action`, row >= 0 && (enabled
      ? await settled(() => calls.length === before + 1 && calls[before] === markerRow.action.input)
      : calls.length === before), JSON.stringify(calls))
  }
  await inst.unmount()
  check('The Chat unmounts once when the terminal closes', mounts === 1 && unmounts === 1)
  unregister()
  owner.dispose()
  console.log(`verify-controller-marker-click: toggle from ${startsWithMouse}, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

if (mode !== 'full') {
  const hint = `/${markerRow.action.command} ${markerRow.action.input}`
  const legacyHint = `/${legacyRow.action.command} ${legacyRow.action.input}`
  const visible = lines.join('\n')
  check(`${mode} ${COLS} columns displays both exact commands`,
    visible.includes(hint) && visible.includes(legacyHint), JSON.stringify(lines.filter(line => line.includes('rate'))))
  check('The click hint is absent when the mouse action is unavailable', !visible.includes('клик — оценить'))
  check('The adjacent notice keeps its own title and body', visible.includes('Adjacent notice') && visible.includes('Adjacent body'))
  check('The original controller body is visible', visible.includes('Почему: [точная причина](literal)')
    && visible.includes('Действие: продолжить') && visible.includes('Последняя строка'))

  clickCell(lines[rowIdx]!.indexOf('Контролёр') + 1, rowIdx + 1)
  await sleep(250) // 固定窗:探针 Incoming mouse bytes must not invoke the command when reporting is disabled.
  check('A controller click does not dispatch when the mouse action is unavailable', calls.length === 0, JSON.stringify(calls))

  const [command, input] = COLS < 60 ? [legacyHint, legacyRow.action.input] : [hint, markerRow.action.input]
  const displayedCommand = lines.find(line => line.trim() === command)?.trim()
  const draftContains = (text: string): boolean =>
    screenLines().some(line => line.includes('❯') && line.includes(text))
  if (displayedCommand !== undefined) {
    if (mode === 'inline') {
      const prefix = displayedCommand.slice(0, displayedCommand.indexOf('@'))
      stdin.write(prefix)
      let typed = prefix
      for (const key of displayedCommand.slice(prefix.length)) {
        stdin.write(key)
        typed += key
        check(`The composer keeps ${typed}`, await settled(() => draftContains(typed)))
      }
    } else {
      stdin.write(`\x1b[200~${displayedCommand}\x1b[201~`)
      check('The pasted draft is visible', await settled(() => draftContains(displayedCommand)))
    }
    check('The event index does not query files or providers',
      fileQueries.length === 0 && providerQueries.length === 0, JSON.stringify({ fileQueries, providerQueries }))
    stdin.write('\r')
  }
  check(`${mode === 'inline' ? 'Typing' : 'Pasting'} the displayed command keeps event ${input}`,
    await settled(() => calls[0] === input),
    JSON.stringify({ calls, draft: screenLines().find(line => line.includes('❯') && line.includes('/handoff-rate')) }))

  delete process.env.DSH_TUI_DISABLE_MOUSE
  inst.rerender(chat)
  await settled(() => screenLines().some(line => line.trim() === hint))
  inst.rerender(withMouse)
  const clickRestored = await settled(() => {
    const current = screenLines()
    return current.some(line => line.includes('⚖ Контролёр')) && !current.some(line => line.trim() === hint)
  })
  const clickLines = screenLines()
  const clickRow = clickLines.findIndex(line => line.includes('⚖ Контролёр'))
  if (clickRestored && clickRow >= 0) clickCell(clickLines[clickRow]!.indexOf('Контролёр') + 1, clickRow + 1)
  check('Switching to mouse reporting restores the controller click',
    clickRestored && await settled(() => calls[1] === markerRow.action.input), JSON.stringify(calls))
  inst.rerender(chat)
  check('Switching back to inline restores the exact event command',
    await settled(() => screenLines().some(line => line.trim() === hint)
      && !screenLines().some(line => line.includes('клик — оценить'))))
  if (mode === 'inline' && COLS >= 60) {
    for (const draft of ['@91', 'Compare @91', '/inspect @91', '/handoff-rate 4 @91-art']) {
      const query = draft.slice(draft.indexOf('@') + 1)
      const seen = fileQueries.length
      const providerSeen = providerQueries.length
      stdin.write(`\x1b[200~${draft}\x1b[201~`)
      check(`File completion stays active for ${draft}`, await settled(() =>
        fileQueries.slice(seen).includes(query) && providerQueries.slice(providerSeen).includes(query)
        && screenLines().some(line => line.includes('91-artifact.txt'))))
      if (draft === '@91') {
        stdin.write('\r')
        check('Enter accepts the matching file for an ordinary mention',
          await settled(() => draftContains('@91-artifact.txt')))
      }
      stdin.write('\x15')
      await settled(() => !draftContains(draft))
    }
    const before = fileQueries.length
    stdin.write('@91')
    check('An ordinary file menu is open before changing the draft',
      await settled(() => fileQueries.slice(before).includes('91')
        && screenLines().some(line => line.includes('91-artifact.txt'))))
    const dispatched = calls.length
    stdin.write('\x15\x1b[200~/handoff-rate 4 @91\x1b[201~\r')
    check('A file menu does not take Enter from a rating command with the same query in the same input batch',
      await settled(() => calls[dispatched] === '4 @91'), JSON.stringify(calls))
  }
  await inst.unmount()
  unregister()
  owner.dispose()
  console.log(`verify-controller-marker-click: ${mode} ${COLS} columns, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
}

check('Fullscreen keeps the original title and click hint',
  lines[rowIdx]?.includes(markerRow.controllerTitle) === true
    && !lines.some(line => line.includes('/handoff-rate 4 @0')), lines[rowIdx])
check('The adjacent notice keeps its own title and body',
  lines.some(line => line.includes('Adjacent notice')) && lines.some(line => line.includes('Adjacent body')))

const whyIdx = lines.findIndex(l => l.includes('Почему: [точная причина](literal)'))
const wrapIdx = lines.findIndex(l => l.includes('перенос'))
const actionIdx = lines.findIndex(l => l.includes('Действие: продолжить'))
const tailIdx = lines.findIndex(l => l.includes('Последняя строка'))
const beforeIdx = lines.findIndex(l => l.includes('Ответ до контролёра'))
const afterIdx = lines.findIndex(l => l.includes('Ответ после контролёра'))
check('до клика видны причина, перенос, действие и конец между ответами',
  beforeIdx >= 0 && beforeIdx < rowIdx && rowIdx < whyIdx && whyIdx < wrapIdx
    && wrapIdx < actionIdx && actionIdx < tailIdx && tailIdx < afterIdx)
check('сверхдлинная строка свёрнута', !lines.some(l => l.includes('Длинный хвост')))

if (whyIdx >= 0) {
  clickCell(lines[whyIdx]!.indexOf('Почему') + 1, whyIdx + 1)
  await sleep(650)
}
check('клик по телу раскрывает длинную строку без вызова оценки',
  screenLines().some(l => l.includes('Длинный хвост')) && calls.length === 0, JSON.stringify(calls))

const clickedLines = screenLines()
const clickedRow = clickedLines.findIndex(l => l.includes('⚖ Контролёр'))
const col1 = clickedLines[clickedRow]!.indexOf('Контролёр') + 1
clickCell(col1, clickedRow + 1)
await sleep(650)

check('клик по заголовку вызвал handoff-rate 4 @0',
  calls.length === 1 && calls[0] === '4 @0', JSON.stringify(calls))

clickCell(col1, clickedRow + 1)
await sleep(500)
check('повторный клик снова вызвал handoff-rate 4 @0',
  calls.length === 2 && calls[1] === '4 @0', JSON.stringify(calls))
check('оба клика прошли без уведомлений', notifications.length === 0, JSON.stringify(notifications))

stdin.write('\x0f')
await sleep(200)
stdin.write('/')
await sleep(200)
stdin.write('Контролёр №4')
await sleep(250)
const searchLine = screenLines().find(line => line.includes('/Контролёр №4'))
check('поиск по заголовку находит один блок контролёра', searchLine?.includes('1/1') === true, searchLine)

await inst.unmount()
unregister()
owner.dispose()
if (process.argv[2] === undefined) {
  for (const scenario of [
    ['inline', '80'], ['inline', '40'], ['no-mouse', '68'], ['disabled', '68'],
    ['toggle', '80', 'off'], ['toggle', '80', 'on'],
  ]) {
    const next = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...scenario], { stdio: 'inherit' })
    if (next.status !== 0) failed += 1
  }
}
console.log(failed === 0 ? 'verify-controller-marker-click: all checks passed' : `verify-controller-marker-click: ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
