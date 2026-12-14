/**
 * How long does the drift-source healer cost on a resume of a real long log?
 *
 * The healer scans the whole session log by construction (decompress every
 * frame, split lines, look for `agent/inbox/spliced`), and resume reaches it
 * through three doors. This probe times the pass on a copy, and times the two
 * cheaper shapes the same bytes admit: frame decode alone and line scan alone.
 *
 * Run: node --import tsx/esm scripts/probe-drift-heal-cost.tsx <log.zstd>
 */
import { appendFileSync, copyFileSync, readFileSync, rmSync } from 'node:fs'
import { zstdCompressSync } from 'node:zlib'

const source = process.argv[2]
if (source === undefined) {
  console.error('usage: probe-drift-heal-cost.tsx <session.v4.jsonl.zstd>')
  process.exit(2)
}
const copy = '/tmp/drift-heal-probe.zstd'
copyFileSync(source, copy)

const bytes = readFileSync(copy)
console.log(`log: ${(bytes.length / 1024 / 1024).toFixed(1)} MB`)

const time = async (label: string, run: () => unknown | Promise<unknown>): Promise<unknown> => {
  const started = performance.now()
  const out = await run()
  console.log(`${label}: ${(performance.now() - started).toFixed(0)} ms`)
  return out
}

const { repairDriftSourcesInLog, scanDriftSourcesInLog } = await import('../src/dsh-adapter/compat/driftSourceRepair.js')

const repair = await time('repairDriftSourcesInLog (cold, as resume does)', () => repairDriftSourcesInLog(copy))
console.log('  →', JSON.stringify(repair))
await time('repairDriftSourcesInLog (second door, same process)', () => repairDriftSourcesInLog(copy))
await time('scanDriftSourcesInLog', () => scanDriftSourcesInLog(copy))

// The resume after a session grew a turn: the tail is new, everything before it
// was verified in an earlier process.
appendFileSync(copy, zstdCompressSync(Buffer.from('{"seq":1,"type":"user/message","data":{"text":"appended"}}\n')))
await time('repairDriftSourcesInLog (one appended frame)', () => repairDriftSourcesInLog(copy))
await time('scanDriftSourcesInLog (whole file, for comparison)', () => scanDriftSourcesInLog(copy))

await time('raw read (node:fs)', () => readFileSync(copy))
rmSync(copy, { force: true })
rmSync(copy + '.drift-verified', { force: true })
