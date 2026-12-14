/**
 * perf-resume-pty — wall time of a real cold resume, measured under a PTY.
 *
 * The TUI refuses to boot without a terminal (src/ink/terminal.ts), and a
 * resume of a long session is exactly what users call "opening lags". This
 * probe launches the installed profile against a COPY of a session log in an
 * isolated HOME, so the drift healer can rewrite at will without touching the
 * user's store, and reports time to first paint, time to session adoption, time
 * to a usable prompt and time to a clean exit — plus p50/p95 over repeats.
 *
 * Readiness is certified, never guessed: the probe fails when the requested
 * session is not the adopted one, when the first-launch wizard stays open, when
 * the prompt does not paint or when `/quit` is not accepted. A run that cannot
 * reach the prompt is a FAIL, not a quiet measurement.
 *
 * Run: node scripts/perf-resume-pty.mjs [--session <id>] [--reps 5] [--keep]
 * Env: DSH_TUI_NODE_PTY for hosts where node-pty does not resolve from dsh.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import xterm from '@xterm/headless'
import { viewportLines } from './lib/term-test.mjs'

// Readiness is a state of the screen and of the injection endpoint, never a
// pause in the output stream: the first-launch wizard in an isolated HOME
// paints and then goes quiet, which is indistinguishable from a settled
// conversation when only byte timing is watched.
const PROMPT = '\u276f'
const WIZARD_TITLE = 'Welcome to dsh-TUI'
/** The fullscreen button in the panel bar: only an open side panel draws it. */
const PANEL_BAR = '\u2922'

const argv = process.argv.slice(2)
const flag = name => argv.indexOf(name)
const opt = (name, fallback) => {
  const at = flag(name)
  return at >= 0 ? argv[at + 1] : fallback
}
const reps = Number(opt('--reps', '5'))
const keep = flag('--keep') >= 0
// `--toggle` measures the side-panel shortcut on the resumed session instead of
// the resume itself: the reported symptom is that ⌘/ "does nothing" for seconds
// on a loaded session and the column then flashes open and shut.
const toggle = flag('--toggle') >= 0
// `--scrollup <n>` parks the reader in the history with n wheel-up events before
// the shortcut is measured. The panel's width change re-flows the transcript, so
// the position of the reader decides which mount window it re-flows.
const scrollUp = Number(opt('--scrollup', '0'))
// `--tui-lib <dir>` swaps the installed package's build for a working tree's
// `lib`, so the same probe measures before and after a source change.
const tuiLib = opt('--tui-lib', undefined)
// `--runtime-root <dir>` boots a different (isolated or cloned) runtime root
// instead of the installed one, so a candidate release can be measured
// without publishing it.
const runtimeRoot = opt('--runtime-root', undefined)

const executable = name => {
  const found = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, name)).find(existsSync)
  if (found === undefined) throw new Error(`missing launcher: ${name}`)
  return found
}
const dshEntry = realpathSync(executable('dsh'))

const pty = (() => {
  const override = process.env.DSH_TUI_NODE_PTY
  if (override !== undefined) return createRequire(override)('node-pty')
  // node-pty is a native dependency of the installed dsh, not of this
  // repository. A launcher shim sits in `<prefix>/bin` while the packages it
  // loads live beside that directory, so resolution has to leave the shim's
  // own folder: `<prefix>/node_modules`, `<prefix>/lib/node_modules` (npm
  // prefix) and `<prefix>/install/global/node_modules` (bun) are the shapes a
  // global install takes. Both the PATH entry and its real target are walked:
  // bun's entry is a symlink out of its install, so only the entry names the
  // prefix.
  const shim = executable('dsh')
  const anchors = [shim, join(process.cwd(), 'index.js')]
  const starts = [dirname(shim), dirname(realpathSync(shim))]
  for (let dir of starts) {
    for (let depth = 0; depth < 4; depth += 1) {
      anchors.push(join(dir, 'node_modules', 'index.js'))
      anchors.push(join(dir, 'lib', 'node_modules', 'index.js'))
      anchors.push(join(dir, 'install', 'global', 'node_modules', 'index.js'))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  const tried = []
  for (const anchor of anchors) {
    try { return createRequire(anchor)('node-pty') } catch (error) { tried.push(`${anchor}: ${error.message}`) }
  }
  throw new Error(`cannot resolve node-pty; set DSH_TUI_NODE_PTY\n${tried.join('\n')}`)
})()

const sourceHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = join(sourceHome, 'profiles', 'dsh-tui')
if (!existsSync(profile)) throw new Error(`no installed dsh-tui profile at ${profile}`)

/** Locate a session id in the real store and return { id, workspace, log }. */
function locate(id) {
  const root = join(sourceHome, 'sessions')
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory()) continue
    if (id !== undefined && workspace.name.includes('') && !existsSync(join(root, workspace.name, id))) continue
    const sessions = id === undefined ? [] : [id]
    for (const session of sessions) {
      const dir = join(root, workspace.name, session)
      if (!existsSync(dir)) continue
      const log = readdirSync(dir).find(name => name.startsWith('session.v4') && name.endsWith('.zstd'))
      if (log !== undefined) return { id: session, workspace: workspace.name, log: join(dir, log) }
    }
  }
  if (id === undefined) {
    // heaviest session overall
    let best
    for (const workspace of readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      for (const session of readdirSync(join(root, workspace.name), { withFileTypes: true })) {
        if (!session.isDirectory()) continue
        for (const name of readdirSync(join(root, workspace.name, session.name))) {
          if (!name.startsWith('session.v4') || !name.endsWith('.zstd')) continue
          const file = join(root, workspace.name, session.name, name)
          const size = readFileSync(file).length
          if (best === undefined || size > best.size) best = { id: session.name, workspace: workspace.name, log: file, size }
        }
      }
    }
    if (best === undefined) throw new Error('no session log found in the store')
    return best
  }
  throw new Error(`session ${id} not found under ${root}`)
}

const target = locate(opt('--session', undefined))
console.log(`session ${target.id} (${(readFileSync(target.log).length / 1024 / 1024).toFixed(1)} MB) in ${target.workspace}`)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function once(rep) {
  const root = mkdtempSync(join(tmpdir(), `resume-${rep}-`))
  const dshHome = join(root, '.dsh')
  const targetProfile = join(dshHome, 'profiles', 'dsh-tui')
  mkdirSync(targetProfile, { recursive: true, mode: 0o700 })
  for (const file of ['cordis.yml', 'cordis.patch.yml', 'package.json']) {
    if (existsSync(join(profile, file))) cpSync(join(profile, file), join(targetProfile, file))
  }
  if (tuiLib === undefined) {
    symlinkSync(join(profile, 'node_modules'), join(targetProfile, 'node_modules'), 'dir')
  } else {
    // A node_modules tree whose only real difference is the tui package build.
    const modules = join(targetProfile, 'node_modules')
    mkdirSync(join(modules, '@mkdir-username'), { recursive: true })
    for (const entry of readdirSync(join(profile, 'node_modules'))) {
      if (entry === '@mkdir-username' || entry.startsWith('.')) continue
      symlinkSync(join(profile, 'node_modules', entry), join(modules, entry), 'dir')
    }
    for (const entry of readdirSync(join(profile, 'node_modules', '@mkdir-username'))) {
      if (entry === 'dsh-tui') continue
      symlinkSync(join(profile, 'node_modules', '@mkdir-username', entry), join(modules, '@mkdir-username', entry), 'dir')
    }
    const patched = join(root, 'patched-tui')
    cpSync(join(profile, 'node_modules', '@mkdir-username', 'dsh-tui'), patched, {
      recursive: true,
      verbatimSymlinks: true,
      filter: source => !source.includes(`${join('dsh-tui', 'lib')}`),
    })
    symlinkSync(tuiLib, join(patched, 'lib'), 'dir')
    symlinkSync(patched, join(modules, '@mkdir-username', 'dsh-tui'), 'dir')
  }
  const fallback = join(sourceHome, 'profiles', 'node_modules')
  if (existsSync(fallback)) symlinkSync(fallback, join(dshHome, 'profiles', 'node_modules'), 'dir')
  // The launcher boots the managed runtime release; link it read-only instead
  // of copying, so the probe measures the same build a user runs.
  for (const shared of ['runtime', 'bin']) {
    const from = shared === 'runtime' && runtimeRoot !== undefined ? runtimeRoot : join(sourceHome, shared)
    if (existsSync(from)) symlinkSync(from, join(dshHome, shared), 'dir')
  }
  const sessionDir = join(dshHome, 'sessions', target.workspace, target.id)
  mkdirSync(sessionDir, { recursive: true })
  const copiedLog = join(sessionDir, 'session.v4.jsonl.zstd')
  copyFileSync(target.log, copiedLog)
  // The drift verdict a real resume reads: it travels with the log, so a probe
  // that dropped it would measure the first-ever scan instead of the resume.
  if (existsSync(`${target.log}.drift-verified`)) copyFileSync(`${target.log}.drift-verified`, `${copiedLog}.drift-verified`)
  writeFileSync(join(sessionDir, 'session.lock'), '')

  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    DSH_HOME: dshHome,
    DSH_TUI_TASK_NOTIFICATIONS: 'off',
    DSH_TELEMETRY_MODE: 'DISABLED',
    // The measured shortcut is super+/; without the extended keyboard protocol
    // the app sends/receives only the legacy Ctrl+_ byte and the key never
    // matches the binding.
    DSH_TUI_FORCE_EXTENDED_KEYS: '1',
    TERM: 'xterm-256color',
    NODE_ENV: 'production',
  }
  // The launcher picks the release through DSH_RUNTIME_ROOT: point it at the
  // linked root so an isolated or cloned release is the one that boots.
  if (runtimeRoot !== undefined) env.DSH_RUNTIME_ROOT = join(dshHome, 'runtime')
  for (const key of ['DSH_TUI_RESUME_SESSION', 'DSH_TUI_RESTART_CHILD', 'DSH_TUI_RESTART_SESSION']) delete env[key]

  const startedAt = performance.now()
  const terminal = new xterm.Terminal({ cols: 100, rows: 32, scrollback: 1000, allowProposedApi: true })
  const screen = () => viewportLines(terminal).join('\n')
  const child = pty.spawn(process.execPath, [dshEntry, '--profile', 'dsh-tui', '--resume', target.id], {
    name: 'xterm-256color', cols: 100, rows: 32, cwd: process.cwd(), env,
  })
  let firstByte = 0
  let lastByte = startedAt
  let bytes = 0
  let output = ''
  let exit
  child.onData(data => {
    bytes += data.length
    output = (output + data).slice(-8000)
    terminal.write(data)
    const now = performance.now()
    if (firstByte === 0) firstByte = now - startedAt
    lastByte = now
  })
  child.onExit(event => { exit = event })

  // Readiness, not silence. The requested session must be the adopted one, the
  // first-launch wizard must be gone and the prompt must be painted: silence
  // arrives earlier, while the transcript is still being assembled, so a pause
  // in the byte stream reports a mid-startup moment as the usable screen.
  const discovery = join(root, '.dsh-tui', 'inject', 'servers.json')
  const servers = () => {
    try { return JSON.parse(readFileSync(discovery, 'utf8')) } catch { return [] }
  }
  const waitUntil = async (pred, timeoutMs) => {
    const until = performance.now() + timeoutMs
    while (performance.now() < until) {
      if (exit !== undefined) return false
      if (pred()) return true
      await sleep(25)
    }
    return false
  }
  const waitExit = async timeoutMs => {
    const until = performance.now() + timeoutMs
    while (performance.now() < until && exit === undefined) await sleep(25)
    return exit !== undefined
  }

  const adoptedOk = await waitUntil(() => servers().some(record => record.sessionId === target.id), 60_000)
  const adoptMs = Math.round(performance.now() - startedAt)

  // The injection endpoint appears with the adoption, which in an isolated HOME
  // is also when the first-launch wizard opens over the prompt. An Esc that
  // lands before the wizard binds its keys is dropped: repeat until it closes.
  if (adoptedOk && screen().includes(WIZARD_TITLE)) {
    for (let attempt = 0; attempt < 10 && screen().includes(WIZARD_TITLE); attempt += 1) {
      child.write('\x1b')
      await waitUntil(() => !screen().includes(WIZARD_TITLE), 500)
    }
  }
  const wizardClosed = !screen().includes(WIZARD_TITLE)

  const promptOk = adoptedOk && await waitUntil(() => screen().includes(PROMPT), 15_000)
  const readyMs = Math.round(performance.now() - startedAt)
  const lastOutputMs = Math.round(lastByte - startedAt)

  // ⌘/ latency, measured from the keypress to the panel bar on the screen. The
  // marker is the fullscreen button the bar owns, so a widened chat alone does
  // not count as an opened panel.
  let toggleMs = null
  let toggleCloseMs = null
  let scrolledMs = null
  let scrolledTo = null
  if (toggle && adoptedOk && wizardClosed && promptOk) {
    const quietAgain = () => waitUntil(() => performance.now() - lastByte > 400, 20_000)
    // Kitty CSI-u is what a terminal with extended keys sends for super+/.
    const shortcut = '\u001b[47;9u'
    await quietAgain()
    if (scrollUp > 0) {
      const before = screen()
      const startedScroll = performance.now()
      for (let i = 0; i < scrollUp; i++) child.write('\u001b[<64;60;20M')
      await quietAgain()
      scrolledMs = Math.round(performance.now() - startedScroll)
      scrolledTo = before === screen() ? 'unchanged' : 'moved'
    }
    const pressedAt = performance.now()
    child.write(shortcut)
    if (await waitUntil(() => screen().includes(PANEL_BAR), 120_000)) {
      toggleMs = Math.round(performance.now() - pressedAt)
      await quietAgain()
      const closedAt = performance.now()
      child.write(shortcut)
      if (await waitUntil(() => !screen().includes(PANEL_BAR), 120_000)) {
        toggleCloseMs = Math.round(performance.now() - closedAt)
      }
    }
  }

  let toExit = 0
  let silentTailMs = 0
  let quitEchoed = false
  let exited = exit !== undefined
  // `readyMs` stops at the prompt's first paint, which is the frame's job, not the
  // session's: the echoed keystrokes prove the input line actually accepted them.
  // Kept beside `readyMs` so a caller can tell "drawn" from "typable".
  let acceptedInputMs = null
  if (adoptedOk && wizardClosed && promptOk) {
    child.write('/quit')
    quitEchoed = await waitUntil(() => screen().includes('/quit'), 5000)
    if (quitEchoed) acceptedInputMs = Math.round(performance.now() - startedAt)
    if (quitEchoed) {
      child.write('\r')
      exited = await waitExit(20_000)
    }
    toExit = Math.round(performance.now() - startedAt)
    // How much of the shutdown was spent with no terminal output at all: a long
    // silent tail means the process waits on something instead of working.
    silentTailMs = Math.round(performance.now() - lastByte)
  }
  const accepted = adoptedOk && wizardClosed && promptOk && quitEchoed && exited && exit?.exitCode === 0

  const logBytes = existsSync(copiedLog) ? readFileSync(copiedLog).length : 0
  const result = {
    rep,
    accepted,
    adoptedOk,
    wizardClosed,
    promptOk,
    quitEchoed,
    firstPaintMs: Math.round(firstByte),
    adoptMs,
    readyMs,
    acceptedInputMs,
    lastOutputMs,
    exitMs: toExit,
    bytes,
    exitCode: exit?.exitCode ?? null,
    logBytes,
    logUnchanged: logBytes === readFileSync(target.log).length,
    silentTailMs,
    toggleMs,
    toggleCloseMs,
    scrolledMs,
    scrolledTo,
  }
  const finalScreen = screen()
  const records = servers()
  if (exit === undefined) {
    child.kill()
    if (!await waitExit(3000)) child.kill('SIGKILL')
  }
  terminal.dispose()
  if (!keep) rmSync(root, { recursive: true, force: true })
  else console.log(`kept HOME at ${root}`)
  if (!accepted) {
    console.log(`--- output tail (rep ${rep}) ---`)
    console.log(output.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '').slice(-2500))
    console.log(`--- screen (rep ${rep}) ---`)
    console.log(finalScreen)
    console.log(`--- injection records (rep ${rep}) ---`)
    console.log(JSON.stringify(records))
    console.log('--- end ---')
  }
  return result
}

const results = []
for (let rep = 1; rep <= reps; rep += 1) {
  const result = await once(rep)
  results.push(result)
  console.log(JSON.stringify(result))
}

const quartile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]
}
for (const key of ['firstPaintMs', 'adoptMs', 'readyMs', 'acceptedInputMs', 'exitMs', ...(toggle ? ['toggleMs', 'toggleCloseMs'] : [])]) {
  const values = results.map(r => r[key]).filter(value => value !== null)
  if (values.length === 0) {
    console.log(`${key.padEnd(13)} (no accepted rep)`)
    continue
  }
  console.log(`${key.padEnd(13)} p50=${quartile(values, 0.5)} p95=${quartile(values, 0.95)} min=${Math.min(...values)} max=${Math.max(...values)}`)
}
const bad = results.filter(r => r.exitCode !== 0 || !r.accepted)
if (bad.length > 0) {
  console.log(`FAIL ${bad.length}/${results.length} reps did not resume: ${JSON.stringify(bad)}`)
  process.exit(1)
}
console.log('resume probe PASS')
