/**
 * macOS notification helper build/cache regression.
 *
 * The helper is a shipped Swift source compiled into an ad-hoc signed app
 * bundle on first use. Cache hits must not spawn the compiler, a changed cache
 * key must rebuild, unsupported hosts and missing toolchains must report
 * undefined loudly, and a real macOS host with swiftc must produce a runnable
 * bundle. The real build runs in a throwaway home under the system temp dir;
 * no user profile files are touched.
 *
 * Run: DSH_TUI_TASK_NOTIFICATIONS=off node --import tsx/esm scripts/verify-macos-helper.ts
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-macos-helper-'))
process.on('exit', () => {
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {
    // The fixture is already gone.
  }
})

const { createMacosHelperBuilder, resolveNotifyHelperSources } = await import('../src/ink/notify-helper/macos-helper.js')
const { shippedNotificationIcon } = await import('../src/ink/notify-assets.js')

type ToolResult = { code: number | null, stdout: string, stderr: string }
type Runner = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number },
) => Promise<ToolResult>

const sourcePath = fileURLToPath(new URL('../src/ink/notify-helper/macos/main.swift', import.meta.url))
const plistPath = fileURLToPath(new URL('../src/ink/notify-helper/macos/Info.plist', import.meta.url))

assert.equal(existsSync(sourcePath), true, 'Swift helper source is shipped')
assert.equal(existsSync(plistPath), true, 'helper Info.plist is shipped')
const plist = readFileSync(plistPath, 'utf8')
assert.match(plist, /<key>CFBundleIdentifier<\/key><string>com\.dsh-tui\.notifier<\/string>/u, 'helper uses the stable bundle id')
assert.match(plist, /<key>LSUIElement<\/key><true\/>/u, 'helper runs without a Dock icon')
const icon = shippedNotificationIcon()
assert.ok(icon !== undefined && existsSync(icon), 'shipped notification icon resolves')

const runtimeLayout = join(sandbox, 'runtime-layout')
const runtimeModule = join(runtimeLayout, 'lib/types/ink/notify-helper/macos-helper.js')
const runtimeSource = join(runtimeLayout, 'src/ink/notify-helper/macos/main.swift')
const runtimePlist = join(runtimeLayout, 'src/ink/notify-helper/macos/Info.plist')
mkdirSync(dirname(runtimeSource), { recursive: true })
writeFileSync(runtimeSource, '// fallback source\n', 'utf8')
writeFileSync(runtimePlist, '<plist/>\n', 'utf8')
const runtimeResolved = resolveNotifyHelperSources(pathToFileURL(runtimeModule).href)
assert.equal(runtimeResolved.source, runtimeSource, 'runtime layout falls back to shipped src helper source')
assert.equal(runtimeResolved.plist, runtimePlist, 'runtime layout falls back to shipped src Info.plist')
const packagedSource = join(runtimeLayout, 'lib/types/ink/notify-helper/macos/main.swift')
const packagedPlist = join(runtimeLayout, 'lib/types/ink/notify-helper/macos/Info.plist')
mkdirSync(dirname(packagedSource), { recursive: true })
writeFileSync(packagedSource, '// packaged source\n', 'utf8')
writeFileSync(packagedPlist, '<plist/>\n', 'utf8')
const packagedResolved = resolveNotifyHelperSources(pathToFileURL(runtimeModule).href)
assert.equal(packagedResolved.source, packagedSource, 'packaged lib copy stays the first choice')
assert.equal(packagedResolved.plist, packagedPlist, 'packaged lib Info.plist stays the first choice')

function recordingRunner(calls: string[], failSwiftc = false): Runner {
  return async (file, args) => {
    calls.push(`${file}:${args.join(' ')}`)
    if (file === '/usr/bin/swiftc') {
      if (failSwiftc) return { code: 1, stdout: '', stderr: 'synthetic compiler failure' }
      const output = args[args.indexOf('-o') + 1]!
      mkdirSync(dirname(output), { recursive: true })
      writeFileSync(output, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

async function buildFake(cacheDir: string, calls: string[], failSwiftc = false): Promise<{
  builder: ReturnType<typeof createMacosHelperBuilder>
  logs: string[]
}> {
  const logs: string[] = []
  const builder = createMacosHelperBuilder({
    platform: 'darwin',
    dataDir: cacheDir,
    compiler: '/usr/bin/swiftc',
    run: recordingRunner(calls, failSwiftc),
    log: message => { logs.push(message) },
  })
  return { builder, logs }
}

const cacheDir = join(sandbox, 'cache')
const firstCalls: string[] = []
const first = await buildFake(cacheDir, firstCalls)
const exe = await first.builder.ensure()
const expectedExe = join(cacheDir, 'notify', 'macos', 'DSHTUINotifier.app', 'Contents', 'MacOS', 'dsh-tui-notifier')
assert.equal(exe, expectedExe, 'first use returns the app bundle executable')
assert.equal(existsSync(expectedExe), true, 'compiled executable exists in the app bundle')
accessSync(expectedExe, constants.X_OK)
assert.equal(existsSync(join(cacheDir, 'notify', 'macos', 'helper.hash')), true, 'cache key is written')
assert.ok(firstCalls.some(call => call.startsWith('/usr/bin/swiftc:')), 'cache miss runs swiftc')
assert.ok(firstCalls.some(call => call.startsWith('/usr/bin/codesign:')), 'bundle is ad-hoc signed')
assert.ok(first.logs.some(line => line.includes('compiled')), 'success is logged')

const secondCalls: string[] = []
const second = await buildFake(cacheDir, secondCalls)
assert.equal(await second.builder.ensure(), expectedExe, 'cache hit returns the same path')
assert.deepEqual(secondCalls, [], 'cache hit spawns no compiler or signer')

writeFileSync(join(cacheDir, 'notify', 'macos', 'helper.hash'), 'stale', 'utf8')
const staleCalls: string[] = []
const stale = await buildFake(cacheDir, staleCalls)
assert.equal(await stale.builder.ensure(), expectedExe, 'stale key rebuilds the bundle')
assert.ok(staleCalls.some(call => call.startsWith('/usr/bin/swiftc:')), 'stale cache key runs swiftc again')

const cooldownCalls: string[] = []
const cooldownLogs: string[] = []
const cooldown = createMacosHelperBuilder({
  platform: 'darwin',
  dataDir: join(sandbox, 'cooldown'),
  compiler: '/usr/bin/swiftc',
  run: recordingRunner(cooldownCalls, true),
  log: message => { cooldownLogs.push(message) },
})
assert.equal(await cooldown.ensure(), undefined, 'compiler failure yields no helper')
assert.equal(await cooldown.ensure(), undefined, 'failure keeps yielding no helper')
assert.equal(cooldownCalls.filter(call => call.startsWith('/usr/bin/swiftc:')).length, 1, 'failure cooldown avoids repeated compiler spawns')
assert.ok(cooldownLogs.some(line => line.includes('cooling down')), 'cooldown is logged')

const linuxLogs: string[] = []
const linux = createMacosHelperBuilder({
  platform: 'linux',
  dataDir: join(sandbox, 'linux'),
  run: recordingRunner([]),
  log: message => { linuxLogs.push(message) },
})
assert.equal(await linux.ensure(), undefined, 'non-darwin host yields no helper')
assert.ok(linuxLogs.some(line => line.includes('only available on darwin')), 'non-darwin skip is logged')

const missingLogs: string[] = []
const missing = createMacosHelperBuilder({
  platform: 'darwin',
  dataDir: join(sandbox, 'missing'),
  compiler: join(sandbox, 'missing-swiftc'),
  log: message => { missingLogs.push(message) },
})
assert.equal(await missing.ensure(), undefined, 'missing swiftc yields no helper')
assert.ok(missingLogs.some(line => line.includes('swiftc not found')), 'missing compiler is logged')

if (process.platform === 'darwin' && existsSync('/usr/bin/swiftc')) {
  const real = createMacosHelperBuilder({
    platform: 'darwin',
    dataDir: join(sandbox, 'real'),
    log: () => {},
  })
  const realExe = await real.ensure()
  assert.ok(realExe !== undefined && existsSync(realExe), 'real macOS build produces an executable')
  const diagnose = spawnSync(realExe, ['--diagnose'], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(diagnose.status, 0, 'built helper answers --diagnose')
  const diagnoseJson = JSON.parse(diagnose.stdout.trim()) as { authorization?: string }
  assert.ok(typeof diagnoseJson.authorization === 'string', 'diagnose reports an authorization state')
  const focus = spawnSync(realExe, ['--focus-test'], {
    input: JSON.stringify({ app: '__dsh_missing__', bundleId: '__dsh_missing__', tty: '/dev/does-not-exist', title: '__missing__' }),
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(focus.status, 0, 'focus test exits cleanly without a matching app')
  assert.deepEqual(JSON.parse(focus.stdout.trim()), { ok: false }, 'unknown app does not activate anything')
} else {
  process.stdout.write(`skip: real helper build needs macOS and /usr/bin/swiftc (host ${process.platform})\n`)
}

console.log('PASS: macOS helper')
