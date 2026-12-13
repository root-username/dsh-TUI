/**
 * Semantic accent rendering: an answer line that opens with one of the three
 * markers carries one status. With color the renderer replaces the emoji with
 * a one-cell glyph, paints the line in the theme's semantic hue, and leaves
 * the explanation below as body text; without color the emoji stays and no
 * ANSI is emitted. Everything else — code fences, mid-sentence markers, plain
 * prose — renders exactly as before.
 *
 * Run: node --import tsx/esm scripts/verify-highlight-accent.tsx
 */

process.env.DSH_TUI_LANG = 'en'
process.env.FORCE_COLOR = '3'

const [
  assertModule,
  React,
  { renderToScreen },
  { cellAtIndex },
  { stringWidth },
  { TerminalSizeContext },
  { Box, Text },
  { Markdown },
  { getActiveTheme },
  accent,
  figures,
  chalkModule,
] = await Promise.all([
  import('node:assert/strict'),
  import('react'),
  import('../src/ink/render-to-screen.js'),
  import('../src/ink/screen.js'),
  import('../src/ink/stringWidth.js'),
  import('../src/ink/components/TerminalSizeContext.js'),
  import('../src/ui.js'),
  import('../src/components/Markdown.js'),
  import('../src/theme.js'),
  import('../src/terminal-utils/accent.js'),
  import('../src/terminal-utils/figures.js'),
  import('chalk'),
])
const assert = assertModule.default
const { ACCENT_MARKS, readAccent } = accent
const { BLACK_CIRCLE } = figures

const theme = getActiveTheme()
const WIDTH = 60
const rows: string[] = []

function snap(el: React.ReactElement, width = WIDTH) {
  const wrapped = (
    <TerminalSizeContext.Provider value={{ columns: width, rows: 40 }}>
      <Box flexDirection="column" width={width}>{el}</Box>
    </TerminalSizeContext.Provider>
  )
  const rendered = renderToScreen(wrapped, width)
  const out: string[] = []
  for (let y = 0; y < Math.max(1, rendered.height); y++) {
    let line = ''
    for (let x = 0; x < width; x++) line += cellAtIndex(rendered.screen, y * width + x).char
    out.push(line.trimEnd())
  }
  return { rows: out, screen: rendered.screen }
}

/** Style id of the first cell holding `ch` on row 0. */
function styleOfFirstChar(screen: ReturnType<typeof snap>['screen'], ch: string): number {
  for (let x = 0; x < WIDTH * 40; x++) {
    if (cellAtIndex(screen, x).char === ch) return cellAtIndex(screen, x).styleId
  }
  throw new Error(`character ${JSON.stringify(ch)} not on screen`)
}

function styleOfRow(screen: ReturnType<typeof snap>['screen'], row: number): number {
  return cellAtIndex(screen, row * WIDTH).styleId
}

function check(name: string, fn: () => void): void {
  fn()
  rows.push(`PASS  ${name}`)
}

// ── the vocabulary itself ────────────────────────────────────────────────────

check('vocabulary: three markers, three distinct kinds, one-cell glyphs', () => {
  assert.equal(ACCENT_MARKS.length, 3)
  assert.equal(new Set(ACCENT_MARKS.map(mark => mark.marker)).size, 3)
  assert.deepEqual([...ACCENT_MARKS.map(mark => mark.kind)].sort(), ['error', 'success', 'warning'])
  for (const mark of ACCENT_MARKS) assert.equal(stringWidth(mark.glyph), 1, `${mark.glyph} is one cell`)
  // The assistant row already prints its own bullet; an accent glyph equal to it
  // reads as a stray duplicate dot instead of a status.
  for (const mark of ACCENT_MARKS) {
    assert.notEqual(mark.glyph, BLACK_CIRCLE, `${mark.glyph} is not the row bullet`)
  }
})

check('detect: marker opens the line', () => {
  assert.equal(readAccent('🟢 **Execution 0%.**')?.kind, 'success')
  assert.equal(readAccent('🔴 **Blocked by one cause.**')?.kind, 'error')
  assert.equal(readAccent('🟡 **Depends on the staging run.**')?.kind, 'warning')
})

check('detect: markup before the marker still counts', () => {
  assert.equal(readAccent('  **🟢 **Execution done.**')?.kind, 'success')
  assert.equal(readAccent('> 🟢 **Quote line.**')?.kind, 'success')
  assert.equal(readAccent('- 🟢 **List line.**')?.kind, 'success')
})

check('detect: marker inside the sentence is not an accent', () => {
  assert.equal(readAccent('Result: 🟢 **done**'), undefined)
  assert.equal(readAccent('The 🟡 case is open.'), undefined)
})

// ── colored rendering ───────────────────────────────────────────────────────

for (const mark of ACCENT_MARKS) {
  check(`paint: ${mark.kind} line takes the theme hue and the glyph`, () => {
    const shot = snap(<Markdown>{`${mark.marker} **Execution 0% — no edits yet.**\n\nDetails stay ordinary.`}</Markdown>)
    assert.ok(shot.rows[0]?.startsWith(mark.glyph), `row 0 starts with ${mark.glyph}: ${shot.rows[0]}`)
    assert.ok(!shot.rows[0]?.includes(mark.marker), 'emoji is gone: one signal only')
    const glyphStyle = styleOfFirstChar(shot.screen, mark.glyph)
    const ref = snap(<Text color={theme[mark.kind]}>x</Text>)
    assert.equal(glyphStyle, styleOfFirstChar(ref.screen, 'x'), 'glyph takes the theme color')
    // The explanation line below keeps body styling.
    const detailRow = shot.rows.findIndex(row => row.startsWith('Details'))
    assert.ok(detailRow > 0, 'explanation rendered below')
    assert.equal(styleOfRow(shot.screen, detailRow), 0, 'explanation is plain text')
  })
}

check('paint: bold phrase keeps bold on top of the hue', () => {
  const shot = snap(<Markdown>{'🟢 **Execution 0% — no edits yet.**'}</Markdown>)
  const phraseStyle = styleOfFirstChar(shot.screen, 'E')
  const plain = snap(<Text>E</Text>)
  const colored = snap(<Text color={theme.success}>E</Text>)
  assert.notEqual(phraseStyle, styleOfFirstChar(plain.screen, 'E'), 'phrase is not default style')
  assert.notEqual(phraseStyle, styleOfFirstChar(colored.screen, 'E'), 'phrase keeps bold')
})

check('paint: marker wrapped in bold is still recognized', () => {
  const shot = snap(<Markdown>{'**🟢 Execution 0% — no edits yet.**'}</Markdown>)
  assert.ok(shot.rows[0]?.startsWith('✓'), `glyph replaces the emoji: ${shot.rows[0]}`)
})

check('paint: blockquote accent line is painted', () => {
  const shot = snap(<Markdown>{'> 🟢 **Execution 0% — no edits yet.**'}</Markdown>)
  assert.ok(shot.rows[0]?.includes('✓'), `glyph present: ${shot.rows[0]}`)
})

// ── things that must not change ─────────────────────────────────────────────

check('untouched: fenced code keeps every marker', () => {
  const shot = snap(<Markdown>{'```\n🟢 **not an accent**\n```'}</Markdown>)
  const text = shot.rows.join('\n')
  assert.ok(text.includes('🟢'), 'marker survives inside a code fence')
  assert.ok(!text.includes('✓'), 'no glyph inside a code fence')
})

check('untouched: mid-sentence marker', () => {
  const shot = snap(<Markdown>{'Result: 🟢 **done**'}</Markdown>)
  assert.ok(shot.rows[0]?.includes('🟢'), `marker kept: ${shot.rows[0]}`)
})

check('untouched: plain message renders as before', () => {
  const shot = snap(<Markdown>{'Ordinary answer.\n\nSecond paragraph.'}</Markdown>)
  assert.deepEqual(shot.rows.filter(Boolean), ['Ordinary answer.', 'Second paragraph.'])
})

check('narrow terminal: no overflow, glyph stays one cell', () => {
  const shot = snap(<Markdown>{'🟢 **Execution 0% — no edits yet.**'}</Markdown>, 24)
  assert.ok(shot.rows[0]?.includes('✓'))
  for (const row of shot.rows) assert.ok(stringWidth(row) <= 24, `row fits: ${JSON.stringify(row)}`)
})

check('list item marker: documented fallback, no crash', () => {
  const shot = snap(<Markdown>{'- 🟢 **Execution 0% — no edits yet.**'}</Markdown>)
  assert.ok(shot.rows.join('\n').includes('🟢'), 'tight-list text keeps the emoji')
})

// ── monochrome ──────────────────────────────────────────────────────────────

check('monochrome: emoji stays, no ANSI is emitted', () => {
  const chalk = chalkModule.default ?? chalkModule
  const saved = chalk.level
  chalk.level = 0
  try {
    const shot = snap(<Markdown>{'🟢 **Execution 0% — no edits yet.**'}</Markdown>)
    assert.ok(shot.rows[0]?.includes('🟢'), 'emoji is the only signal without color')
    assert.equal(styleOfFirstChar(shot.screen, '🟢'), 0, 'no style applied in monochrome')
  } finally {
    chalk.level = saved
  }
})

process.stdout.write(rows.join('\n') + '\n')
process.stdout.write(`accent rendering regression passed (${rows.length} checks)\n`)
