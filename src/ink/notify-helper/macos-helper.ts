import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileNoThrow } from '../../utils/execFileNoThrow.js'
import { logForDebugging } from '../../utils/debug.js'
import { DATA_DIR } from '../../utils/paths.js'
import { shippedNotificationIcon } from '../notify-assets.js'

const SOURCE_CANDIDATES = [
  './macos/main.swift',
  '../../../../src/ink/notify-helper/macos/main.swift',
] as const
const PLIST_CANDIDATES = [
  './macos/Info.plist',
  '../../../../src/ink/notify-helper/macos/Info.plist',
] as const

/** Resolves shipped helper files from lib/types/ink/notify-helper or the package src fallback. */
export function resolveNotifyHelperSources(
  moduleUrl: string = import.meta.url,
  exists: (path: string) => boolean = existsSync,
): { source: string | undefined, plist: string | undefined } {
  const find = (candidates: readonly string[]): string | undefined => {
    for (const relative of candidates) {
      const path = fileURLToPath(new URL(relative, moduleUrl))
      if (exists(path)) return path
    }
    return undefined
  }
  return { source: find(SOURCE_CANDIDATES), plist: find(PLIST_CANDIDATES) }
}

const RESOLVED_SOURCES = resolveNotifyHelperSources()
const HELPER_BUNDLE = 'DSHTUINotifier.app'
const HELPER_EXE = 'Contents/MacOS/dsh-tui-notifier'
const COMPILE_TIMEOUT_MS = 60_000
const SIGN_TIMEOUT_MS = 30_000
const ICON_TIMEOUT_MS = 15_000
const FAILURE_COOLDOWN_MS = 5 * 60_000
const FORMAT_VERSION = 'v1'
const SOUNDS = ['Basso', 'Tink'] as const
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

export interface MacosHelperOptions {
  platform?: NodeJS.Platform
  dataDir?: string
  compiler?: string
  run?: (
    file: string,
    args: readonly string[],
    options?: { timeout?: number },
  ) => Promise<{ code: number | null, stdout: string, stderr: string }>
  log?: (message: string, fields?: Record<string, unknown>) => void
  now?: () => number
}

interface ToolResult {
  code: number | null
  stdout: string
  stderr: string
}

const defaultRun = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number },
): Promise<ToolResult> => execFileNoThrow(file, [...args], { timeout: options?.timeout })

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Builds and caches the macOS notification app bundle on first use. */
export function createMacosHelperBuilder(options: MacosHelperOptions = {}): { ensure(): Promise<string | undefined> } {
  const platform = options.platform ?? process.platform
  const dataDir = options.dataDir ?? DATA_DIR
  const run = options.run ?? defaultRun
  const log = options.log ?? logForDebugging
  const now = options.now ?? Date.now
  const root = join(dataDir, 'notify', 'macos')
  const bundle = join(root, HELPER_BUNDLE)
  const exe = join(bundle, HELPER_EXE)
  const hashFile = join(root, 'helper.hash')
  let inFlight: Promise<string | undefined> | undefined
  let lastFailure: { key: string, at: number } | undefined

  function cacheHit(key: string): boolean {
    if (!existsSync(exe)) return false
    try {
      return readFileSync(hashFile, 'utf8').trim() === key
    } catch {
      return false
    }
  }

  async function build(): Promise<string | undefined> {
    if (platform !== 'darwin') {
      log('notify macos helper: only available on darwin', { platform })
      return undefined
    }
    const resolvedSource = RESOLVED_SOURCES.source
    const resolvedPlist = RESOLVED_SOURCES.plist
    if (resolvedSource === undefined || resolvedPlist === undefined) {
      log('notify macos helper: source unreadable', { detail: `helper sources not found; looked for ${SOURCE_CANDIDATES.join(', ')}` })
      return undefined
    }
    let source: string
    let plist: string
    try {
      source = readFileSync(resolvedSource, 'utf8')
      plist = readFileSync(resolvedPlist, 'utf8')
    } catch (error) {
      log('notify macos helper: source unreadable', { detail: detailOf(error) })
      return undefined
    }
    const icon = shippedNotificationIcon()
    let iconHash = 'no-icon'
    if (icon !== undefined) {
      try {
        iconHash = sha256(readFileSync(icon))
      } catch (error) {
        log('notify macos helper: icon unreadable', { icon, detail: detailOf(error) })
      }
    }
    const compiler = options.compiler ?? '/usr/bin/swiftc'
    if (options.run === undefined && !existsSync(compiler)) {
      log('notify macos helper: swiftc not found', { compiler })
      return undefined
    }
    const key = sha256([source, plist, iconHash, compiler, FORMAT_VERSION].join('\0'))
    if (cacheHit(key)) return exe
    if (lastFailure !== undefined && lastFailure.key === key
      && now() - lastFailure.at < FAILURE_COOLDOWN_MS) {
      log('notify macos helper: a recent build failure is still cooling down', { compiler })
      return undefined
    }
    try {
      mkdirSync(root, { recursive: true })
    } catch (error) {
      log('notify macos helper: cache directory unusable', { dir: root, detail: detailOf(error) })
      return undefined
    }

    let stage: string
    try {
      stage = mkdtempSync(join(root, 'stage-'))
    } catch (error) {
      log('notify macos helper: stage directory unusable', { dir: root, detail: detailOf(error) })
      return undefined
    }
    const stageApp = join(stage, HELPER_BUNDLE)
    const stageExe = join(stageApp, HELPER_EXE)
    const resources = join(stageApp, 'Contents', 'Resources')
    const fail = (detail: unknown): undefined => {
      try {
        rmSync(stage, { recursive: true, force: true })
      } catch {
        // The stage is diagnostic litter at worst.
      }
      lastFailure = { key, at: now() }
      log('notify macos helper: build failed', { detail: detailOf(detail) })
      return undefined
    }

    try {
      mkdirSync(dirname(stageExe), { recursive: true })
      mkdirSync(resources, { recursive: true })
      writeFileSync(join(stageApp, 'Contents', 'Info.plist'), plist, 'utf8')
    } catch (error) {
      return fail(error)
    }

    for (const sound of SOUNDS) {
      const sourceSound = `/System/Library/Sounds/${sound}.aiff`
      if (existsSync(sourceSound)) {
        try {
          copyFileSync(sourceSound, join(resources, `${sound}.aiff`))
        } catch (error) {
          log('notify macos helper: sound copy failed', { sound, detail: detailOf(error) })
        }
      }
    }

    if (icon !== undefined && existsSync('/usr/bin/sips') && existsSync('/usr/bin/iconutil')) {
      try {
        const iconset = join(stage, 'AppIcon.iconset')
        mkdirSync(iconset, { recursive: true })
        for (const size of [16, 32, 128, 256, 512]) {
          for (const suffix of ['', '@2x']) {
            const pixels = suffix === '@2x' ? size * 2 : size
            const output = join(iconset, `icon_${size}x${size}${suffix}.png`)
            const result = await run('/usr/bin/sips', ['-z', String(pixels), String(pixels), icon, '--out', output], { timeout: ICON_TIMEOUT_MS })
            if (result.code !== 0) throw new Error(`sips failed for ${size}${suffix}`)
          }
        }
        const icns = join(resources, 'AppIcon.icns')
        const result = await run('/usr/bin/iconutil', ['-c', 'icns', iconset, '-o', icns], { timeout: ICON_TIMEOUT_MS })
        if (result.code !== 0) throw new Error('iconutil failed')
      } catch (error) {
        log('notify macos helper: icon generation skipped', { detail: detailOf(error) })
      }
    }

    const compiled = await run(compiler, [
      '-O', '-framework', 'UserNotifications', '-framework', 'AppKit', '-o', stageExe, resolvedSource,
    ], { timeout: COMPILE_TIMEOUT_MS })
    if (compiled.code !== 0) {
      return fail(compiled.stderr.trim() || compiled.stdout.trim() || `swiftc exited ${compiled.code}`)
    }

    const signed = await run('/usr/bin/codesign', [
      '--force', '--sign', '-', '--timestamp=none', stageApp,
    ], { timeout: SIGN_TIMEOUT_MS })
    if (signed.code !== 0) {
      return fail(signed.stderr.trim() || signed.stdout.trim() || `codesign exited ${signed.code}`)
    }

    const previous = join(root, `previous-${process.pid}-${randomBytes(4).toString('hex')}.app`)
    let movedPrevious = false
    try {
      if (existsSync(bundle)) {
        renameSync(bundle, previous)
        movedPrevious = true
      }
      renameSync(stageApp, bundle)
    } catch (error) {
      if (movedPrevious && !existsSync(bundle) && existsSync(previous)) {
        try {
          renameSync(previous, bundle)
        } catch {
          // Keep the old app if it could not be restored; the build failed loudly.
        }
      }
      return fail(error)
    }
    if (movedPrevious) {
      try {
        rmSync(previous, { recursive: true, force: true })
      } catch {
        // A leftover previous bundle is harmless.
      }
    }
    try {
      rmSync(stage, { recursive: true, force: true })
    } catch {
      // The stage is empty after moving the app out.
    }
    try {
      writeFileSync(hashFile, key, 'utf8')
    } catch (error) {
      log('notify macos helper: compiled but the cache key was not written', { hash: hashFile, detail: detailOf(error) })
    }
    if (existsSync(LSREGISTER)) {
      const registered = await run(LSREGISTER, ['-f', bundle], { timeout: ICON_TIMEOUT_MS })
      if (registered.code !== 0) {
        log('notify macos helper: lsregister skipped', { detail: registered.stderr.trim() })
      }
    }
    lastFailure = undefined
    log('notify macos helper: compiled', { exe, compiler })
    return exe
  }

  return {
    ensure(): Promise<string | undefined> {
      if (inFlight !== undefined) return inFlight
      inFlight = build()
        .catch((error: unknown) => {
          log('notify macos helper: build threw', { detail: detailOf(error) })
          return undefined
        })
        .finally(() => {
          inFlight = undefined
        })
      return inFlight
    },
  }
}

const defaultBuilder = createMacosHelperBuilder()

/** The cached helper path, compiling the app bundle first when the cache is cold. */
export function ensureMacosHelper(): Promise<string | undefined> {
  return defaultBuilder.ensure()
}
