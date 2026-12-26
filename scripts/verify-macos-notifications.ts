/**
 * Native macOS notification transport: resolver, plate payload, focus target
 * and the helper process contract. No real banner, no real helper spawn.
 *
 * Run: DSH_TUI_TASK_NOTIFICATIONS=off node --import tsx/esm scripts/verify-macos-notifications.ts
 */
import assert from 'node:assert/strict'
import { Config } from '../src/dsh-adapter/index.js'
import { configValues } from '../src/dsh-adapter/compat/settings.js'
import { getNotificationProtocol, resolveNotificationMethod } from '../src/ink/terminal.js'
import {
  buildMacosHelperPayload,
  createMacosNotifier,
  MACOS_DIVIDER,
  resolveFocusTarget,
  type MacosFocusTarget,
  type MacosNotificationInput,
  type MacosNotificationResult,
} from '../src/ink/terminal-notification-macos.js'
import { SETTING_DEFINITIONS } from '../src/settings/definitions.js'
import { setLang } from '../src/i18n.js'
import {
  createInterruptionAnnouncer,
  deliverTaskCompletionOnMacos,
  macosNoticeTitle,
  questionNotice,
  shouldPrewarmMacosHelper,
} from '../src/dsh-adapter/plugin.js'
import type { PluginManagerView } from '../src/dsh-adapter/plugin-manager.js'

assert.equal(resolveNotificationMethod('auto', 'darwin', {}), 'macos', 'auto on local macOS picks the native transport')
const sshEnv = { SSH_CONNECTION: '1 2 3 4' }
assert.equal(
  resolveNotificationMethod('auto', 'darwin', sshEnv),
  getNotificationProtocol(),
  'auto over SSH keeps notifying the attached terminal',
)
assert.equal(resolveNotificationMethod('macos', 'darwin', sshEnv), 'macos', 'explicit macOS works over SSH')
assert.equal(resolveNotificationMethod('macos', 'linux', {}), getNotificationProtocol(), 'macOS method falls back off macOS')
assert.equal(resolveNotificationMethod('macos', 'win32', {}), 'windows', 'macOS method falls back to Windows toast on win32')
assert.equal(resolveNotificationMethod('windows', 'darwin', {}), getNotificationProtocol(), 'explicit Windows keeps its terminal fallback off Windows')
assert.equal(resolveNotificationMethod('osc9', 'darwin', {}), 'osc9')
assert.equal(resolveNotificationMethod('bel', 'darwin', {}), 'bel')

assert.equal(
  configValues(Config({ notificationMethod: 'macos' })).notificationMethod,
  'macos',
  'Config accepts the macOS notification method',
)
assert.ok(
  (SETTING_DEFINITIONS.notificationMethod.options ?? []).some(option => option.value === 'macos'),
  '/settings exposes the macOS notification method',
)

const base: MacosNotificationInput = { kind: 'done', title: '🟢 DONE · Task complete' }

const done = buildMacosHelperPayload({
  ...base,
  sessionId: 'session-1',
  sessionTitle: 'Notification check',
  message: '**Done**\x1b[31m!\x1b[0m',
  focus: { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', tty: '/dev/ttys001', title: 'Check' },
})
assert.equal(done.title, '🟢 DONE · Task complete')
assert.equal(done.subtitle, '❯ Notification check', 'done shows the session name on the second line')
assert.equal(done.body, `${MACOS_DIVIDER}\n**Done**!`, 'body keeps markdown, strips ANSI and sits under the divider')
assert.equal(done.group, 'dsh-tui-session-1-done')
assert.equal(done.thread, 'dsh-tui-session-1')
assert.equal(done.sound, undefined, 'done is silent')
assert.deepEqual(done.focus, { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', tty: '/dev/ttys001', title: 'Check' })

const error = buildMacosHelperPayload({
  kind: 'error',
  title: '🔴 ERROR · Turn failed',
  sessionTitle: 'Session',
  sessionId: 's2',
  message: 'boom',
})
assert.equal(error.subtitle, '❯ Session')
assert.equal(error.sound, 'Basso')
assert.equal(error.group, 'dsh-tui-s2-error')

for (const kind of ['approval', 'question', 'plan-review'] as const) {
  const payload = buildMacosHelperPayload({
    kind,
    title: `title-${kind}`,
    sessionTitle: 'Should not be the subtitle for an interruption',
    sessionId: 's3',
    message: 'body',
  })
  assert.equal(payload.subtitle, undefined, `${kind} keeps its session name inside the body`)
  assert.equal(payload.sound, 'Tink', `${kind} uses the warning sound`)
  assert.equal(payload.group, `dsh-tui-s3-${kind}`)
  assert.equal(payload.thread, 'dsh-tui-s3')
}

const noMessage = buildMacosHelperPayload({ kind: 'done', title: 'title' })
assert.equal(noMessage.body, undefined, 'an empty message has no divider or body')
assert.equal(noMessage.group, 'dsh-tui-session-done')
assert.equal(noMessage.thread, 'dsh-tui-session')

const longText = 'x'.repeat(260)
const clipped = buildMacosHelperPayload({ kind: 'question', title: 'q', message: longText })
assert.equal(clipped.body, `${MACOS_DIVIDER}\n${'x'.repeat(199)}…`, 'the macOS body keeps 200 graphemes including ellipsis')

const ghostty = resolveFocusTarget({ TERM_PROGRAM: 'Ghostty' }, 'My session', () => '/dev/ttys042')
assert.deepEqual(ghostty, {
  app: 'Ghostty',
  bundleId: 'com.mitchellh.ghostty',
  tty: '/dev/ttys042',
  title: 'My session',
})
assert.deepEqual(
  resolveFocusTarget({ TERM: 'xterm-ghostty' }, '', () => undefined),
  { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty' },
  'Ghostty is detected from TERM without a title or tty',
)
assert.deepEqual(
  resolveFocusTarget({ GHOSTTY_RESOURCES_DIR: '/opt/ghostty' }, '  a\x1b[0m  b  ', () => undefined),
  { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', title: 'a b' },
)
for (const [program, app, bundleId] of [
  ['iTerm.app', 'iTerm2', 'com.googlecode.iterm2'],
  ['Apple_Terminal', 'Terminal', 'com.apple.Terminal'],
  ['WezTerm', 'WezTerm', 'org.wezfurlong.wezterm'],
  ['kitty', 'kitty', 'net.kovidgoyal.kitty'],
  ['WarpTerminal', 'Warp', 'dev.warp.Warp-Stable'],
] as const) {
  assert.deepEqual(
    resolveFocusTarget({ TERM_PROGRAM: program }, 'Title', () => '/dev/ttys009'),
    { app, bundleId, tty: '/dev/ttys009', title: 'Title' },
  )
}
assert.equal(resolveFocusTarget({ TERM_PROGRAM: 'vscode' }, 'Title', () => '/dev/ttys009'), undefined, 'unknown terminals get no focus target')

async function notifierCase(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  input?: Partial<MacosNotificationInput>
  canDispatch?: () => boolean
  ensure?: () => Promise<string | undefined>
  run?: (exe: string, payload: string) => Promise<{ code: number | null, stdout: string, stderr: string }>
} = {}) {
  let ensureCalls = 0
  let helperInput: string | undefined
  let helperExe: string | undefined
  const notifier = createMacosNotifier({
    platform: options.platform ?? 'darwin',
    env: options.env ?? {},
    ensureHelper: options.ensure ?? (async () => {
      ensureCalls += 1
      return '/tmp/DSHTUINotifier.app/Contents/MacOS/dsh-tui-notifier'
    }),
    runHelper: options.run ?? (async (exe, payload) => {
      helperExe = exe
      helperInput = payload
      return { code: 0, stdout: '{"ok":true}\n', stderr: '' }
    }),
    log: () => {},
  })
  const result = await notifier.notify({
    kind: 'done',
    title: '🟢 DONE · Task complete',
    sessionId: 'session-a',
    message: 'done',
    canDispatch: options.canDispatch,
    ...options.input,
  })
  return { result, ensureCalls, helperInput, helperExe }
}

{
  const { result, ensureCalls } = await notifierCase({ platform: 'linux' })
  assert.deepEqual(result, { status: 'unavailable', reason: 'not-darwin' })
  assert.equal(ensureCalls, 0)
}
{
  const { result, ensureCalls } = await notifierCase({ env: { DSH_TUI_TASK_NOTIFICATIONS: 'off' } })
  assert.deepEqual(result, { status: 'suppressed' })
  assert.equal(ensureCalls, 0, 'killswitch prevents helper compilation')
}
{
  const { result, ensureCalls } = await notifierCase({ input: { externalNotifierActive: true } })
  assert.deepEqual(result, { status: 'yielded' })
  assert.equal(ensureCalls, 0, 'external notifier skips helper compilation')
}
{
  const { result, ensureCalls } = await notifierCase({ canDispatch: () => false })
  assert.deepEqual(result, { status: 'suppressed' })
  assert.equal(ensureCalls, 0, 'a suppressed notice never compiles the helper')
}
{
  let dispatched = true
  let runCalls = 0
  const { result } = await notifierCase({
    canDispatch: () => dispatched,
    ensure: async () => {
      dispatched = false
      return '/tmp/helper'
    },
    run: async () => {
      runCalls += 1
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  assert.deepEqual(result, { status: 'suppressed' })
  assert.equal(runCalls, 0, 'dispatch is rechecked after the helper await')
}
{
  const { result } = await notifierCase({ ensure: async () => undefined })
  assert.deepEqual(result, { status: 'unavailable', reason: 'helper-unavailable' })
}
{
  const { result } = await notifierCase({ run: async () => ({ code: 3, stdout: '{"reason":"denied"}', stderr: '' }) })
  assert.deepEqual(result, { status: 'unavailable', reason: 'permission-denied', detail: '{"reason":"denied"}' })
}
{
  const { result } = await notifierCase({ run: async () => ({ code: 1, stdout: '', stderr: 'add failed' }) })
  assert.deepEqual(result, { status: 'unavailable', reason: 'helper-failed', detail: 'add failed' })
}
{
  const { result } = await notifierCase({ run: async () => { throw new Error('spawn failed') } })
  assert.deepEqual(result, { status: 'unavailable', reason: 'helper-failed', detail: 'Error: spawn failed' })
}
{
  const { result, helperInput, helperExe } = await notifierCase()
  assert.deepEqual(result, { status: 'shown' })
  assert.equal(helperExe, '/tmp/DSHTUINotifier.app/Contents/MacOS/dsh-tui-notifier')
  const payload = JSON.parse(helperInput ?? '{}') as ReturnType<typeof buildMacosHelperPayload>
  assert.equal(payload.group, 'dsh-tui-session-a-done')
  assert.equal(payload.title, '🟢 DONE · Task complete')
  assert.equal(payload.body, `${MACOS_DIVIDER}\ndone`)
}


setLang('en')
for (const [kind, expected] of [
  ['done', '🟢 DONE · Task complete'],
  ['error', '🔴 ERROR · Turn failed'],
  ['approval', '🟡 APPROVAL · Approval needed'],
  ['question', '🟡 QUESTION · Waiting for your answer'],
  ['plan-review', '🔵 PLAN REVIEW · Plan review'],
] as const) {
  assert.equal(macosNoticeTitle(kind), expected, `${kind} has a single status emoji and a short headline`)
}

assert.deepEqual(
  questionNotice([{ id: 'q', question: 'Which one?' }]),
  { titleKey: 'question-notification', kind: 'question', message: 'Which one?', yieldToExternal: true },
  'an ordinary question carries the question kind and yields to an external notifier',
)
assert.deepEqual(
  questionNotice([{ id: 'plan', question: 'Approve?', intent: { kind: 'plan-review', approve: 'Approve' } }]),
  { titleKey: 'plan-review-notification', kind: 'plan-review', message: 'Approve?', yieldToExternal: false },
  'a plan review carries its own kind and opts out of yielding',
)

function pluginInventory(active: boolean) {
  let calls = 0
  const manager = {
    listPlugins: async () => {
      calls += 1
      return [{ enabled: active, fiberPhase: 'active', moduleName: '@baobaolaodie/cc-dsh-notifier' }]
    },
  } as unknown as Pick<PluginManagerView, 'listPlugins'>
  return { manager, calls: () => calls }
}

function macosDelivery(options: {
  result?: MacosNotificationResult
  canDispatch?: () => boolean
  pluginManager?: Pick<PluginManagerView, 'listPlugins'>
  focus?: () => MacosFocusTarget | undefined
} = {}) {
  const notified: MacosNotificationInput[] = []
  const terminal: Array<{ title: string; message: string }> = []
  const delivery = {
    pluginManager: options.pluginManager,
    canDispatch: options.canDispatch ?? (() => true),
    notify: async (input: MacosNotificationInput): Promise<MacosNotificationResult> => {
      notified.push(input)
      return options.result ?? { status: 'shown' }
    },
    terminal: (title: string, message: string) => { terminal.push({ title, message }) },
    focus: options.focus,
    sessionId: 'session-a',
  }
  return { delivery, notified, terminal }
}

{
  const inventory = pluginInventory(true)
  const { delivery, notified, terminal } = macosDelivery({ pluginManager: inventory.manager })
  await deliverTaskCompletionOnMacos(
    { kind: 'done', title: 'dsh-TUI · Task complete', message: 'reply', sessionTitle: 'Session' },
    'dsh',
    delivery,
  )
  assert.equal(inventory.calls(), 1, 'ordinary DSH notices check the external inventory once')
  assert.equal(notified.length, 1)
  assert.equal(notified[0]!.externalNotifierActive, true, 'an active external notifier receives the notice first')
  assert.equal(notified[0]!.title, '🟢 DONE · Task complete')
  assert.equal(notified[0]!.sessionTitle, 'Session')
  assert.equal(notified[0]!.sessionId, 'session-a')
  assert.equal(notified[0]!.message, 'reply')
  assert.equal(notified[0]!.kind, 'done')
  assert.deepEqual(terminal, [], 'a shown notice does not ring the terminal fallback')
}
{
  const inventory = pluginInventory(true)
  const { delivery, notified } = macosDelivery({ pluginManager: inventory.manager })
  await deliverTaskCompletionOnMacos(
    { kind: 'plan-review', title: 'dsh-TUI · Plan review', message: 'plan?', sessionTitle: 'Session', yieldToExternal: false },
    'dsh',
    delivery,
  )
  assert.equal(inventory.calls(), 0, 'a plan review opts out before reading the external inventory')
  assert.equal(notified[0]!.externalNotifierActive, false)
  assert.equal(notified[0]!.kind, 'plan-review')
}
{
  const inventory = pluginInventory(false)
  const { delivery, notified } = macosDelivery({ pluginManager: inventory.manager })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'dsh', delivery)
  assert.equal(inventory.calls(), 1)
  assert.equal(notified[0]!.externalNotifierActive, false, 'a disabled external plugin does not own the notice')
}
{
  const inventory = pluginInventory(true)
  const { delivery, notified } = macosDelivery({ pluginManager: inventory.manager })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'claude', delivery)
  assert.equal(inventory.calls(), 0, 'a non-DSH backend never consults the DSH plugin inventory')
  assert.equal(notified[0]!.externalNotifierActive, false)
}
{
  const inventory = pluginInventory(true)
  const { delivery, notified } = macosDelivery({ pluginManager: inventory.manager, canDispatch: () => false })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'dsh', delivery)
  assert.equal(inventory.calls(), 0, 'a suppressed notice skips the inventory and helper')
  assert.equal(notified.length, 0)
}
{
  const inventory = pluginInventory(true)
  let checks = 0
  const { delivery, notified } = macosDelivery({
    pluginManager: inventory.manager,
    canDispatch: () => { checks += 1; return checks === 1 },
  })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'dsh', delivery)
  assert.equal(inventory.calls(), 1)
  assert.equal(notified.length, 0, 'dispatch is rechecked after the inventory await')
}
{
  const focus: MacosFocusTarget = { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty', tty: '/dev/ttys001', title: 'Session' }
  const { delivery, notified } = macosDelivery({ focus: () => focus })
  await deliverTaskCompletionOnMacos({ kind: 'approval', title: 't', message: 'm' }, 'claude', delivery)
  assert.deepEqual(notified[0]!.focus, focus, 'the focus target reaches the helper payload')
  assert.equal(notified[0]!.title, '🟡 APPROVAL · Approval needed')
}
{
  const { delivery, terminal } = macosDelivery({ result: { status: 'unavailable', reason: 'helper-unavailable' } })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 'dsh-TUI · Task complete', message: 'reply' }, 'claude', delivery)
  assert.deepEqual(terminal, [{ title: 'dsh-TUI · Task complete', message: 'reply' }], 'unavailable native delivery rings the terminal fallback')
}
{
  const { delivery, terminal } = macosDelivery({ result: { status: 'unavailable', reason: 'permission-denied', detail: 'denied' } })
  let checks = 0
  delivery.canDispatch = () => { checks += 1; return checks === 1 }
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'claude', delivery)
  assert.deepEqual(terminal, [], 'a switch turned off during delivery suppresses the fallback')
}
for (const result of [{ status: 'yielded' }, { status: 'suppressed' }] as const) {
  const { delivery, terminal } = macosDelivery({ result })
  await deliverTaskCompletionOnMacos({ kind: 'done', title: 't', message: 'm' }, 'claude', delivery)
  assert.deepEqual(terminal, [], `${result.status} notices never ring the terminal fallback`)
}

{
  const recorded: MacosNotificationInput[] = []
  const terminalNotices: Array<{ title: string; message: string }> = []
  const inventory = pluginInventory(true)
  const announcer = createInterruptionAnnouncer({
    notifier: {
      configure: () => undefined,
      notify: (title: string, message = '') => { terminalNotices.push({ title, message }) },
    } as never,
    settings: () => ({ condition: 'always', method: 'macos' }),
    alertsEnabled: () => true,
    platform: 'darwin',
    sessionId: () => 'session-a',
    ownerCurrent: () => true,
    pluginManager: () => inventory.manager,
    toast: (async () => { throw new Error('windows toast must not run on macOS') }) as never,
    jumpback: {} as never,
    macos: async input => {
      recorded.push(input)
      return { status: 'shown' }
    },
  })
  announcer('dsh-TUI · Approval needed', 'Session: Bash: write access', 'dsh', {
    kind: 'approval',
    sessionTitle: 'Session',
    stillWaiting: () => true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0]!.kind, 'approval')
  assert.equal(recorded[0]!.title, '🟡 APPROVAL · Approval needed')
  assert.equal(recorded[0]!.sessionTitle, 'Session')
  assert.equal(recorded[0]!.message, 'Session: Bash: write access')
  assert.equal(recorded[0]!.externalNotifierActive, true)
  assert.deepEqual(terminalNotices, [], 'an interruption delivered natively never rings the terminal path')
}
{
  const recorded: MacosNotificationInput[] = []
  const inventory = pluginInventory(true)
  const announcer = createInterruptionAnnouncer({
    notifier: { configure: () => undefined, notify: () => undefined } as never,
    settings: () => ({ condition: 'always', method: 'macos' }),
    alertsEnabled: () => true,
    platform: 'darwin',
    sessionId: () => 'session-a',
    ownerCurrent: () => true,
    pluginManager: () => inventory.manager,
    toast: (async () => { throw new Error('not used') }) as never,
    jumpback: {} as never,
    macos: async input => {
      recorded.push(input)
      return { status: 'shown' }
    },
  })
  announcer('dsh-TUI · Plan review', 'plan body', 'dsh', {
    kind: 'plan-review',
    sessionTitle: 'Session',
    yieldToExternal: false,
    stillWaiting: () => true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0]!.kind, 'plan-review')
  assert.equal(recorded[0]!.title, '🔵 PLAN REVIEW · Plan review')
  assert.equal(recorded[0]!.externalNotifierActive, false, 'a plan review stays in-house even with an external plugin')
  assert.equal(inventory.calls(), 0)
}
{
  let calls = 0
  const announcer = createInterruptionAnnouncer({
    notifier: { configure: () => undefined, notify: () => undefined } as never,
    settings: () => ({ condition: 'always', method: 'macos' }),
    alertsEnabled: () => true,
    platform: 'darwin',
    sessionId: () => 'session-a',
    ownerCurrent: () => true,
    pluginManager: () => pluginInventory(true).manager,
    toast: (async () => { throw new Error('not used') }) as never,
    jumpback: {} as never,
    macos: async () => {
      calls += 1
      return { status: 'shown' }
    },
  })
  announcer('dsh-TUI · Approval needed', 'body', 'dsh', {
    kind: 'approval',
    sessionTitle: 'Session',
    stillWaiting: () => false,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(calls, 0, 'an answered interruption is dropped at dispatch')
}
{
  const terminalNotices: Array<{ title: string; message: string }> = []
  const announcer = createInterruptionAnnouncer({
    notifier: {
      configure: () => undefined,
      notify: (title: string, message = '') => { terminalNotices.push({ title, message }) },
    } as never,
    settings: () => ({ condition: 'always', method: 'macos' }),
    alertsEnabled: () => true,
    platform: 'darwin',
    sessionId: () => 'session-a',
    ownerCurrent: () => true,
    pluginManager: () => undefined,
    toast: (async () => ({ status: 'unavailable', reason: 'not-used' })) as never,
    jumpback: {} as never,
    macos: async () => ({ status: 'unavailable', reason: 'helper-unavailable' }),
  })
  announcer('dsh-TUI · Approval needed', 'body', 'claude', {
    kind: 'approval',
    sessionTitle: 'Session',
    stillWaiting: () => true,
  })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(terminalNotices, [{ title: 'dsh-TUI · Approval needed', message: 'body' }], 'an unavailable helper rings the terminal bell')
}

assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'auto' }, true, 'darwin', {}), true, 'local macOS auto prewarms')
assert.equal(shouldPrewarmMacosHelper({ condition: 'unfocused', method: 'macos' }, true, 'darwin', {}), true, 'explicit macOS prewarms')
assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'auto' }, true, 'darwin', { SSH_CONNECTION: 'remote' }), false, 'auto over SSH stays on the terminal protocol')
assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'macos' }, true, 'darwin', { DSH_TUI_TASK_NOTIFICATIONS: 'off' }), false, 'the killswitch gates prewarm')
assert.equal(shouldPrewarmMacosHelper({ condition: 'off', method: 'macos' }, true, 'darwin', {}), false, 'off skips prewarm')
assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'macos' }, false, 'darwin', {}), false, 'a non-TTY host skips prewarm')
assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'auto' }, true, 'linux', {}), false, 'non-macOS platforms skip prewarm')
assert.equal(shouldPrewarmMacosHelper({ condition: 'always', method: 'osc9' }, true, 'darwin', {}), false, 'an explicit terminal protocol skips prewarm')

console.log('PASS: macOS notifications')
