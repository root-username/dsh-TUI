import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { patchCompactionPrompt, MARKER } from '/Users/username/.claude/dotfiles/dsh/bin/patch-dsh-compaction-prompt.mjs'

const fixture = readFileSync(new URL('./compaction-fixtures/prompt-anchor.js', import.meta.url), 'utf8')

test('patch adds one marker, one section and one rule, and is idempotent', () => {
  const once = patchCompactionPrompt(fixture)
  assert.equal(once.split(MARKER).length - 1, 1)
  assert.match(once, /## Constraints and Corrections \(verbatim\)/)
  assert.equal(patchCompactionPrompt(once), once)
})

test('missing anchor fails loudly instead of shipping an unpatched prompt', () => {
  assert.throws(() => patchCompactionPrompt('export const x = 1\n'), /anchor missing/)
})

const insideArray = (extra) => fixture.replace(/\n\]\s*$/, `\n\t${extra}\n]`)

test('a lone marker or a lone section is refused, not trusted as done', () => {
  assert.throws(() => patchCompactionPrompt(insideArray(`"${MARKER}",`)), /partial patch/)
  assert.throws(() => patchCompactionPrompt(insideArray('"## Constraints and Corrections (verbatim)",')), /partial patch/)
})

test('losing either anchor separately fails loudly', () => {
  const withoutSectionAnchor = fixture.replace('\t"## Critical Context",', '')
  const withoutRuleAnchor = fixture.replace('\t"- Output only the checkpoint text: do not call any tool or take any other action.",', '')
  assert.throws(() => patchCompactionPrompt(withoutSectionAnchor), /anchor missing/)
  assert.throws(() => patchCompactionPrompt(withoutRuleAnchor), /anchor missing/)
})

test('a patched text that later lost an anchor is refused, not passed through', () => {
  const once = patchCompactionPrompt(fixture)
  const damaged = once.replace('\t"## Critical Context",', '')
  assert.throws(() => patchCompactionPrompt(damaged), /anchor missing/)
})

test('an anchor commented out with // does not count as an anchor', () => {
  const damaged = fixture.replace(
    '\t"- Output only the checkpoint text: do not call any tool or take any other action.",',
    '\t// "- Output only the checkpoint text: do not call any tool or take any other action.",',
  )
  assert.notEqual(damaged, fixture)
  assert.throws(() => patchCompactionPrompt(damaged), /anchor missing/)
})

test('a commented copy of an anchor is left alone', () => {
  const file = `\t// "## Critical Context",\n${fixture}`
  const once = patchCompactionPrompt(file)
  assert.match(once, /\t\/\/ "## Critical Context",/)
  assert.equal(once.split('## Constraints and Corrections (verbatim)').length - 1, 1)
})

test('a duplicated anchor is refused, not patched twice', () => {
  const doubled = fixture.replace('\t"## Critical Context",', '\t"## Critical Context",\n\t"## Critical Context",')
  assert.notEqual(doubled, fixture)
  assert.throws(() => patchCompactionPrompt(doubled), /anchor missing/)
})
