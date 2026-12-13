/**
 * Two roots in one process: every renderer lookup settles on its own output.
 *
 * A process can hold more than one Ink root — a harness, an embedder, a second
 * `render()` on another stream. `instances.get(process.stdout)` then hands a
 * component either nothing or a sibling's renderer, and the damage is silent:
 * Ctrl+L redraws nothing, `clearScrollbackAndRedraw` erases the neighbour's
 * history, a hyperlink handler is installed on the wrong root. `useLiveInk()`
 * reads the stream from the app, so each root resolves itself.
 *
 * Oracle:
 * - each of two roots resolves its own renderer, and they are different objects;
 * - the plain `process.stdout` lookup does not agree with them (the divergence
 *   the hook exists to remove);
 * - the actions Chat drives through the resolved renderer — Ctrl+L,
 *   `clearScrollbackAndRedraw`, the hyperlink handler — stay on its own stream
 *   and never reach the sibling, while the removed lookup repaints the sibling;
 * - closing one root leaves the survivor resolving itself;
 * - two renders on the same stream still share one renderer;
 * - under the default App context the lookup yields nothing, so a component
 *   outside a root does nothing instead of throwing;
 * - no file under `src/` uses the removed lookup, so a new call site cannot
 *   hide until a second root exists to expose it.
 *
 * Run: node --import tsx/esm scripts/verify-two-root-ownership.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'

const [{ PassThrough, Writable }, React, { render, Box, Text }, { default: instances }, { useLiveInk }, { settled }] =
  await Promise.all([
    import('node:stream'),
    import('react'),
    import('../src/ui.js'),
    import('../src/ink/instances.js'),
    import('../src/ink/hooks/use-live-ink.js'),
    import('./lib/term-test.mjs'),
  ])

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

class FakeStdout extends Writable {
  columns = 80
  rows = 24
  isTTY = true
  chunks: string[] = []
  _write(chunk: unknown, _enc: BufferEncoding, cb: () => void): void {
    this.chunks.push(String(chunk))
    cb()
  }
}

class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this {
    return this
  }
  ref(): this {
    return this
  }
  unref(): this {
    return this
  }
}

const seen: unknown[] = []

function Probe({ slot }: { slot: number }): React.ReactNode {
  const ink = useLiveInk()
  seen[slot] = ink
  return (
    <Box>
      <Text>probe-{slot}</Text>
    </Box>
  )
}

const stdoutA = new FakeStdout() as never as NodeJS.WriteStream
const stdoutB = new FakeStdout() as never as NodeJS.WriteStream
const fakeA = stdoutA as never as FakeStdout
const fakeB = stdoutB as never as FakeStdout
const stdin = () => new FakeStdin() as never
const options = (stdout: NodeJS.WriteStream) => ({
  stdout,
  stdin: stdin(),
  stderr: new FakeStdout() as never,
  exitOnCtrlC: false,
  patchConsole: false,
})

function writtenSince(before: string[], now: string[]): string {
  return now.slice(before.length).join('')
}

const first = await render(<Probe slot={0} />, options(stdoutA))
const second = await render(<Probe slot={1} />, options(stdoutB))
await settled(() => seen[0] !== undefined && seen[1] !== undefined)

const rendererA = instances.get(stdoutA)
const rendererB = instances.get(stdoutB)
check(
  'each of two roots resolves its own renderer',
  seen[0] !== undefined && seen[1] !== undefined && seen[0] === rendererA && seen[1] === rendererB && seen[0] !== seen[1],
  `first=${seen[0] === rendererA} second=${seen[1] === rendererB} distinct=${seen[0] !== seen[1]}`,
)

const legacy = instances.get(process.stdout) ?? instances.values().next().value
check(
  'the process.stdout lookup disagrees with the second root',
  legacy !== rendererB && legacy === rendererA,
  `legacy=${legacy === rendererA ? 'first' : legacy === rendererB ? 'second' : 'undefined'}`,
)

// The actions Chat drives through the renderer it resolves. Each one is a
// direct write to `options.stdout`, so a wrong resolution lands in the
// neighbour's terminal: Ctrl+L repaints the other screen, `/new` wipes the
// other history, a hyperlink click is handled by a root that never drew the
// link. Asserted per action because the hook is only as good as its consumers.
async function ownStreamOnly(
  name: string,
  act: (renderer: typeof rendererA) => void,
  expectText = '',
): Promise<void> {
  const aBefore = [...fakeA.chunks]
  const bBefore = [...fakeB.chunks]
  act(rendererA)
  await settled(() => fakeA.chunks.length > aBefore.length)
  const own = writtenSince(aBefore, fakeA.chunks)
  const leaked = fakeB.chunks.length - bBefore.length
  check(
    `${name} stays on its own stream`,
    own.length > 0 && leaked === 0 && own.includes(expectText),
    `own=+${own.length} sibling=${leaked === 0 ? 'untouched' : `+${leaked}`}`,
  )
}

await ownStreamOnly('ctrl+l redraw', renderer => renderer?.forceRedraw(), '\x1b[2J')
// `csi(3,'J')`: only the destructive /new path asks for the scrollback too.
await ownStreamOnly('clearScrollbackAndRedraw', renderer => renderer?.clearScrollbackAndRedraw(), '\x1b[3J')

const handled: string[] = []
if (seen[0]) seen[0].onHyperlinkClick = url => handled.push(url)
check(
  'the hyperlink handler binds to the root that renders the link',
  seen[1]?.onHyperlinkClick === undefined && seen[0]?.onHyperlinkClick !== undefined,
  `sibling=${seen[1]?.onHyperlinkClick === undefined ? 'unset' : 'set'}`,
)
if (seen[0]) seen[0].onHyperlinkClick = undefined

// The same action through the lookup the conversion removed, taken from the
// second root's side: it repaints the first root's screen and leaves its own
// untouched. This is the failure the hook exists to prevent, reproduced.
{
  const aBefore = [...fakeA.chunks]
  const bBefore = [...fakeB.chunks]
  const legacyFromSecond = instances.get(process.stdout) ?? instances.values().next().value
  legacyFromSecond?.forceRedraw()
  await settled(() => fakeA.chunks.length > aBefore.length)
  const wrongRoot = writtenSince(aBefore, fakeA.chunks).length > 0
  const ownRoot = writtenSince(bBefore, fakeB.chunks).length > 0
  check(
    'the removed lookup repaints the sibling root, not its own',
    wrongRoot && !ownRoot,
    `sibling=${wrongRoot ? 'repainted' : 'untouched'} own=${ownRoot ? 'repainted' : 'untouched'}`,
  )
}

check(
  'a component outside any root resolves nothing',
  instances.get(process.stdout) === undefined,
  `default-context=${instances.get(process.stdout) === undefined ? 'undefined' : 'a renderer'}`,
)

first.unmount()
instances.delete(stdoutA)
second.rerender(<Probe slot={1} />)
check(
  'closing a sibling leaves the survivor resolving itself',
  await settled(() => seen[1] === rendererB),
  `resolved=${seen[1] === rendererB ? 'own' : 'none or sibling'}`,
)

const shared = await render(<Probe slot={2} />, options(stdoutB))
check(
  'two renders on one stream share one renderer',
  await settled(() => seen[2] === rendererB) && instances.size === 1,
  `same=${seen[2] === rendererB} registry=${instances.size}`,
)
shared.unmount()

second.unmount()
instances.delete(stdoutB)

// The mechanism is only half of it: a new call site can reintroduce the global
// lookup and no runtime probe would notice until a second root exists. The
// source is the other oracle — the pattern is banned outright.
{
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const offenders: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (path.endsWith('.ts') || path.endsWith('.tsx')) {
        if (readFileSync(path, 'utf8').includes('instances.get(process.stdout)')) offenders.push(path)
      }
    }
  }
  walk('src')
  check('no source file resolves a renderer from process.stdout', offenders.length === 0, offenders.join(', '))
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
