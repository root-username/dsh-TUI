/**
 * verify-drift-repair-clean — healing a healthy log must not rewrite it.
 *
 * `repairDriftSourcesInLog` decompressed and RECOMPRESSED every zstd frame
 * before it checked whether anything needed repair, then discarded all of it
 * on the clean path. On a 29 MB / 50 491-frame log that is 713 ms of zstd
 * compression thrown away per call, and resume calls the healer three times.
 *
 * Both directions are asserted: a clean log reports `clean` and keeps its
 * bytes, a log that really carries a source-less drift row is still repaired.
 * A third case covers the persisted marker's own failure modes: the same path
 * with new bytes (a drift row appended between two calls) must be healed, not
 * skipped, and a marker whose hash does not cover the file it names is not
 * trusted at all.
 *
 * Run: node --import tsx/esm scripts/verify-drift-repair-clean.tsx
 */
const [assertModule, { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, existsSync }, { tmpdir }, { join }, { zstdCompressSync }, { repairDriftSourcesInLog, scanDriftSourcesInLog }, { RELEASE_DRIFT_HEADING }] = await Promise.all([
  import('node:assert/strict'), import('node:fs'), import('node:os'), import('node:path'),
  import('node:zlib'), import('../src/dsh-adapter/compat/driftSourceRepair.js'),
  import('../src/dsh-adapter/release-drift.js'),
])

const assert = assertModule.default
const dir = mkdtempSync(join(tmpdir(), 'drift-clean-'))

const frame = (lines: string[]) => zstdCompressSync(Buffer.from(lines.join('\n') + '\n'))
const healthyRow = (seq: number) => JSON.stringify({ seq, type: 'user/message', data: { text: `row ${seq}` } })
const driftRow = (seq: number) => JSON.stringify({
  seq,
  type: 'agent/inbox/spliced',
  data: { inserted: [{ role: 'user', content: [{ type: 'text', text: `${RELEASE_DRIFT_HEADING}\nrestart notice` }] }] },
})

try {
  const cleanLog = join(dir, 'clean.v4.jsonl.zstd')
  writeFileSync(cleanLog, Buffer.concat([
    frame([healthyRow(1), healthyRow(2)]),
    frame([healthyRow(3)]),
  ]))
  const cleanBefore = readFileSync(cleanLog)

  const first = await repairDriftSourcesInLog(cleanLog)
  console.log(`clean first  ${JSON.stringify(first)}`)
  assert.equal(first.repaired, 0, 'a healthy log has nothing to repair')
  assert.equal(first.skipped, 'clean', 'a healthy log must report why it did no work')
  assert.deepEqual(readFileSync(cleanLog), cleanBefore, 'a healthy log must keep its bytes')
  assert.equal(existsSync(cleanLog + '.bak-drift-repair'), false, 'a healthy log gets no backup')

  const second = await repairDriftSourcesInLog(cleanLog)
  console.log(`clean second ${JSON.stringify(second)}`)
  assert.equal(second.repaired, 0)
  assert.equal(second.skipped, 'verified', 'a verified log repeats no decode: the sidecar answers from one stat')

  // The sidecar is keyed on the file's identity, not on the session: a log that
  // grew a drift row between two calls must not be skipped. A marker that
  // answered for bytes it never saw would leave the row unhealed forever.
  appendFileSync(cleanLog, frame([driftRow(99)]))
  const afterAppend = await repairDriftSourcesInLog(cleanLog)
  console.log(`clean+drift  ${JSON.stringify(afterAppend)}`)
  assert.equal(afterAppend.repaired, 1, 'a log that changed between calls is healed again')
  assert.deepEqual(scanDriftSourcesInLog(cleanLog), [], 'the appended source-less row is repaired')

  // Same length, different bytes: the hash, not the byte count, is what makes
  // the prefix trustworthy, so a log rewritten underneath a marker is rescanned.
  const forgedLog = join(dir, 'forged.v4.jsonl.zstd')
  writeFileSync(forgedLog, Buffer.concat([frame([healthyRow(1)]), frame([driftRow(2)])]))
  const forgedSize = readFileSync(forgedLog).length
  writeFileSync(forgedLog + '.drift-verified', JSON.stringify({
    version: 1, size: forgedSize, mtimeMs: 1, sha256: '0'.repeat(64),
  }))
  const forged = await repairDriftSourcesInLog(forgedLog)
  console.log(`forged       ${JSON.stringify(forged)}`)
  assert.equal(forged.repaired, 1, 'a marker whose hash does not cover the bytes is not trusted')

  const driftLog = join(dir, 'drift.v4.jsonl.zstd')
  writeFileSync(driftLog, Buffer.concat([
    frame([healthyRow(1)]),
    frame([driftRow(2)]),
  ]))
  const repaired = await repairDriftSourcesInLog(driftLog)
  console.log(`drift        ${JSON.stringify(repaired)}`)
  assert.equal(repaired.repaired, 1, 'a source-less drift row is still repaired')
  assert.equal(typeof repaired.backup, 'string', 'the pre-repair log is kept')
  assert.equal(existsSync(repaired.backup), true)
  assert.deepEqual(scanDriftSourcesInLog(driftLog), [], 'the repaired log no longer carries a source-less drift row')

  console.log('drift repair clean path PASS')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
