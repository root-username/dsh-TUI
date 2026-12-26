import { spawnSync } from 'node:child_process'
import { execFileNoThrow } from '../utils/execFileNoThrow.js'
import { logForDebugging } from '../utils/debug.js'
import { ensureMacosHelper } from './notify-helper/macos-helper.js'
import { notificationText } from './terminal-notification.js'

export type MacosNotificationKind = 'done' | 'error' | 'approval' | 'question' | 'plan-review'

export interface MacosFocusTarget {
  app?: string
  bundleId?: string
  tty?: string
  title?: string
}

export interface MacosHelperPayload {
  title: string
  subtitle?: string
  body?: string
  group: string
  thread: string
  sound?: string
  focus?: MacosFocusTarget
}

export interface MacosNotificationInput {
  kind: MacosNotificationKind
  title: string
  sessionTitle?: string
  sessionId?: string
  message?: string
  focus?: MacosFocusTarget
  externalNotifierActive?: boolean
  canDispatch?: () => boolean
}

export type MacosNotificationFailure =
  | 'not-darwin'
  | 'helper-unavailable'
  | 'permission-denied'
  | 'helper-failed'
  | 'unexpected'

export type MacosNotificationResult =
  | { status: 'shown' }
  | { status: 'yielded' }
  | { status: 'suppressed' }
  | { status: 'unavailable', reason: MacosNotificationFailure, detail?: string }

export interface MacosNotifierOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  ensureHelper?: () => Promise<string | undefined>
  runHelper?: (
    exe: string,
    payload: string,
  ) => Promise<{ code: number | null, stdout: string, stderr: string }>
  log?: (message: string, fields?: Record<string, unknown>) => void
}

export const MACOS_DIVIDER = '────────────'

const MACOS_SOUND: Record<MacosNotificationKind, string | undefined> = {
  done: undefined,
  error: 'Basso',
  approval: 'Tink',
  question: 'Tink',
  'plan-review': 'Tink',
}

const TERM_PROGRAMS: Record<string, { app: string, bundleId: string }> = {
  ghostty: { app: 'Ghostty', bundleId: 'com.mitchellh.ghostty' },
  'iterm.app': { app: 'iTerm2', bundleId: 'com.googlecode.iterm2' },
  apple_terminal: { app: 'Terminal', bundleId: 'com.apple.Terminal' },
  wezterm: { app: 'WezTerm', bundleId: 'org.wezfurlong.wezterm' },
  kitty: { app: 'kitty', bundleId: 'net.kovidgoyal.kitty' },
  warpterminal: { app: 'Warp', bundleId: 'dev.warp.Warp-Stable' },
}

/** Shape one notification into the helper's stdin contract. */
export function buildMacosHelperPayload(input: MacosNotificationInput): MacosHelperPayload {
  const sessionKey = input.sessionId || 'session'
  const session = notificationText(input.sessionTitle ?? '')
  const subtitle = (input.kind === 'done' || input.kind === 'error') && session !== ''
    ? `❯ ${session}`
    : undefined
  const text = notificationText(input.message ?? '', 200)
  const payload: MacosHelperPayload = {
    title: input.title,
    group: `dsh-tui-${sessionKey}-${input.kind}`,
    thread: `dsh-tui-${sessionKey}`,
  }
  if (subtitle !== undefined) payload.subtitle = subtitle
  if (text !== '') payload.body = `${MACOS_DIVIDER}\n${text}`
  const sound = MACOS_SOUND[input.kind]
  if (sound !== undefined) payload.sound = sound
  if (input.focus !== undefined) payload.focus = input.focus
  return payload
}

/** The controlling terminal device, normalized to the form Ghostty exposes. */
export function controllingTty(): string | undefined {
  if (!process.stdout.isTTY) return undefined
  const result = spawnSync('/bin/ps', ['-o', 'tty=', '-p', String(process.pid)], { encoding: 'utf8' })
  const tty = result.stdout.trim()
  if (tty === '' || tty === '?' || tty === '??') return undefined
  return tty.startsWith('/dev/') ? tty : `/dev/${tty}`
}

/** Resolve the terminal tab a click should focus, from the environment and title. */
export function resolveFocusTarget(
  env: NodeJS.ProcessEnv,
  sessionTitle: string,
  readTty: () => string | undefined = controllingTty,
): MacosFocusTarget | undefined {
  const program = env.TERM_PROGRAM?.toLowerCase()
  const terminal = program === undefined ? undefined : TERM_PROGRAMS[program]
  const resolved = terminal ?? (
    env.TERM === 'xterm-ghostty' || env.GHOSTTY_RESOURCES_DIR !== undefined
      ? TERM_PROGRAMS.ghostty
      : undefined
  )
  if (resolved === undefined) return undefined
  const target: MacosFocusTarget = { app: resolved.app, bundleId: resolved.bundleId }
  const tty = readTty()
  const title = notificationText(sessionTitle)
  if (tty !== undefined && tty !== '') target.tty = tty
  if (title !== '') target.title = title
  return target
}

const defaultRunHelper = (exe: string, payload: string) =>
  execFileNoThrow(exe, ['--deliver'], { input: payload, timeout: 15_000 })

/** Native macOS notification transport, with injected ports for regression tests. */
export function createMacosNotifier(options: MacosNotifierOptions = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const ensureHelper = options.ensureHelper ?? ensureMacosHelper
  const runHelper = options.runHelper ?? defaultRunHelper
  const log = options.log ?? logForDebugging
  return {
    async notify(input: MacosNotificationInput): Promise<MacosNotificationResult> {
      if (platform !== 'darwin') return { status: 'unavailable', reason: 'not-darwin' }
      if (env.DSH_TUI_TASK_NOTIFICATIONS === 'off') return { status: 'suppressed' }
      if (input.externalNotifierActive === true) return { status: 'yielded' }
      if (input.canDispatch?.() === false) return { status: 'suppressed' }
      const exe = await ensureHelper()
      if (exe === undefined) return { status: 'unavailable', reason: 'helper-unavailable' }
      if (input.canDispatch?.() === false) return { status: 'suppressed' }
      let result: { code: number | null, stdout: string, stderr: string }
      try {
        result = await runHelper(exe, JSON.stringify(buildMacosHelperPayload(input)))
      } catch (error) {
        log('macOS notification helper threw', { detail: String(error) })
        return { status: 'unavailable', reason: 'helper-failed', detail: String(error) }
      }
      if (result.code === 0) return { status: 'shown' }
      if (result.code === 3) {
        return { status: 'unavailable', reason: 'permission-denied', detail: result.stdout.trim() }
      }
      const detail = (result.stderr.trim() || result.stdout.trim()).slice(0, 500)
      log('macOS notification helper failed', { code: result.code, detail })
      return { status: 'unavailable', reason: 'helper-failed', detail }
    },
  }
}

const defaultNotifier = createMacosNotifier()

/** Show one notification through the cached macOS helper. */
export function notifyMacosNotification(input: MacosNotificationInput): Promise<MacosNotificationResult> {
  return defaultNotifier.notify(input)
}
