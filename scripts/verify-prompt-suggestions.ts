import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { Writable, PassThrough } from 'node:stream'
import React from 'react'
import { render } from '../src/ui.js'
import { PromptInput } from '../src/components/PromptInput.js'
import type { ChannelUi } from '../src/adapter/channel/ui-policy.js'
import {
  PromptSuggestions, confirmationPayloads, editSuggestionOrigins, suggestionIsRequested,
  bindSuggestionDelivery, captureSuggestionDelivery, confirmSuggestionDelivery, withSuggestionDelivery,
  type SuggestionIO, type SuggestionSnapshot,
} from '../src/channel/promptSuggestions.js'

const draft: SuggestionSnapshot = {
  session: 'session', draft: 'draft', text: 'a😀c', cursor: 3,
  phase: 'started', context: [],
}

test('Alt+E works in both layouts and leaves other modifier chords alone', () => {
  assert(suggestionIsRequested('e', { meta: true }))
  assert(suggestionIsRequested('у', { meta: true }))
  assert(!suggestionIsRequested('e', { meta: true, ctrl: true }))
  assert(!suggestionIsRequested('e', { meta: false }))
})

test('cut, move and retype preserve only tracked fragments using scalar offsets', () => {
  const initial = { ids: ['one'], spans: [{ id: 'one', start: 1, end: 4, source: 0 }] }
  const cut = editSuggestionOrigins(initial, 1, 4, 0)
  const inserted = editSuggestionOrigins(cut, 0, 0, 3, initial.spans.map(span => ({ ...span, start: 0, end: 3 })))
  const removed = editSuggestionOrigins(inserted, 2, 3, 0)
  const retyped = editSuggestionOrigins(removed, 2, 2, 1)
  assert.deepEqual(confirmationPayloads(retyped, '😀xa', '😀xa'), [
    { suggestion_id: 'one', text: '😀xa', spans: [{ start: 0, end: 1, source_start: 0, source_end: 1, confidence: 'proven' }] },
  ])
})

test('only the latest request can display and actual display latency comes from the client', async () => {
  const jobs: { fields: Record<string, unknown>, resolve: (value: unknown) => void, signal: AbortSignal }[] = []
  const events: Record<string, unknown>[] = []
  const io: SuggestionIO = (command, fields, signal) => {
    if (command === 'event') {
      events.push(fields)
      return Promise.resolve({})
    }
    return new Promise(resolve => jobs.push({ fields, resolve, signal: signal! }))
  }
  let live: ReturnType<PromptSuggestions['current']>
  const controller = new PromptSuggestions(io, value => { live = value })
  controller.request(draft, 'manual')
  assert.equal(jobs.length, 1)
  controller.request(draft, 'manual')
  controller.request(draft, 'manual')
  assert(jobs[0]!.signal.aborted)
  await wait(125)
  assert.equal(jobs.length, 2)
  assert.equal(jobs[1]!.fields.mode, 'alternate')
  assert.equal(jobs[1]!.fields.text_before_cursor, 'a😀')
  assert.equal(jobs[1]!.fields.text_after_cursor, 'c')
  jobs[0]!.resolve({ status: 'generated', suggestion_id: jobs[0]!.fields.suggestion_id, text: 'late' })
  jobs[1]!.resolve({ status: 'generated', suggestion_id: jobs[1]!.fields.suggestion_id, text: 'new' })
  await wait(0)
  assert.equal(live?.text, 'new')
  assert.equal(events.filter(event => event.event === 'displayed').length, 0)
  controller.displayed(draft)
  assert.equal(controller.current(draft)?.text, 'new')
  controller.invalidate('edited')
  assert.equal(controller.current(draft), undefined)
  await wait(0)
  assert(events.some(event => event.before_start === true))
  assert(events.some(event => event.event === 'displayed' && Number(event.elapsed_ms) >= 100))
})

test('inactive known modes cause no child launch', () => {
  const controller = new PromptSuggestions(() => { throw new Error('ineligible request started') }, () => {})
  assert.equal(controller.request({ ...draft, phase: 'active' }, 'manual'), false)
  assert.equal(controller.request({ ...draft, phase: 'offline' }, 'auto'), false)
  assert.equal(controller.request({ ...draft, phase: 'interrupted' }, 'auto'), false)
})

test('only the persisted native ID submits the recovered editor spans', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-composer-suggestions-'))
  const cli = join(dir, 'cli.py')
  const events = join(dir, 'events.jsonl')
  const previous = process.env.DSH_TUI_SUGGESTIONS_CLI
  process.env.DSH_TUI_SUGGESTIONS_CLI = cli
  try {
    await writeFile(cli, [
      'import json, sys',
      'from pathlib import Path',
      'with Path(__file__).with_name("events.jsonl").open("a") as sink:',
      '    print(json.dumps(json.load(sys.stdin)), file=sink)',
      'print("{}")',
    ].join('\n'))
    const text = '😀 original'
    const origins = { ids: ['suggestion'], spans: [{ id: 'suggestion', start: 0, end: 2, source: 0, original: '😀' }] }
    const staged = withSuggestionDelivery('session', origins, text, text, () => captureSuggestionDelivery('session', text))
    await bindSuggestionDelivery('native', staged)
    confirmSuggestionDelivery('other-session', 'native', text)
    confirmSuggestionDelivery('session', 'other-id', text)
    confirmSuggestionDelivery('session', 'native', text)
    confirmSuggestionDelivery('session', 'native', text)
    for (let attempt = 0; attempt < 30; attempt++) {
      const lines = (await readFile(events, 'utf8')).trim().split('\n')
      if (lines.length < 2) {
        await wait(20)
        continue
      }
      const payloads = lines.map(line => JSON.parse(line) as { event: string; submission_id: string; spans: unknown })
      assert.deepEqual(payloads.map(row => [row.event, row.submission_id]), [['submitting', 'native'], ['sent', 'native']])
      assert.deepEqual(payloads[1]!.spans, [{ start: 0, end: 1, source_start: 0, source_end: 1, confidence: 'proven' }])
      return
    }
    assert.fail('native confirmation was not recorded')
  } finally {
    if (previous === undefined) delete process.env.DSH_TUI_SUGGESTIONS_CLI
    else process.env.DSH_TUI_SUGGESTIONS_CLI = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Alt+E previews at the actual editor caret and Tab inserts between both sides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-composer-replay-'))
  const cli = join(dir, 'cli.py')
  const previous = process.env.DSH_TUI_SUGGESTIONS_CLI
  process.env.DSH_TUI_SUGGESTIONS_CLI = cli
  await writeFile(cli, [
    'import json, sys',
    'from pathlib import Path',
    'data = json.load(sys.stdin)',
    'with Path(__file__).with_name("events.jsonl").open("a") as sink:',
    '    print(json.dumps({"command": sys.argv[1], **data}), file=sink)',
    'if sys.argv[1] == "generate" and data["route"] == "manual":',
    '    print(json.dumps({"status":"generated","suggestion_id":data["suggestion_id"],"text":"PROVEN "}))',
    'else:',
    '    print("{}")',
  ].join('\n'))
  const frames: string[] = []
  const stdout = Object.assign(new Writable({ write(chunk, _, done) { frames.push(String(chunk)); done() } }), {
    columns: 100, rows: 30, isTTY: true,
  })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
  })
  const submitted: string[] = []
  const channel = {
    sessionId: 'session-replay', agentId: 'session-replay', cwd: process.cwd(), ready: true,
    working: false, cancelPending: false, pending: [], notifications: [], commandList: [],
    mode: { id: 'default', plan: false }, modeIndex: 0,
    rows: [{ id: 1, kind: 'user', text: 'Question' }, { id: 2, kind: 'assistant', text: 'Answer' }],
    listFiles: async () => [], notify() {},
    submit(text: string) { submitted.push(text) },
  } as unknown as ChannelUi
  const view = await render(React.createElement(PromptInput, {
    channel, helpOpen: false, onToggleHelp() {}, onRunCommand: () => false, selectionActive: false,
  }), { stdin, stdout, exitOnCtrlC: false, patchConsole: false })
  try {
    await wait(340)
    stdin.write('alpha omega')
    await wait(90)
    stdin.write('\x1b[D'.repeat(5))
    await wait(90)
    stdin.write('\x1be')
    for (let attempt = 0; attempt < 30 && !frames.some(frame => frame.includes('PROVEN')); attempt++) await wait(40)
    assert(frames.some(frame => frame.includes('PROVEN')), 'Tab hint was never rendered')
    stdin.write('\t')
    await wait(100)
    stdin.write('\r')
    await wait(150)
    assert.deepEqual(submitted, ['alpha PROVEN omega'])
    const records: Record<string, unknown>[] = (await readFile(join(dir, 'events.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line))
    const manual = records.find(event => event.command === 'generate' && event.route === 'manual')
    assert.equal(manual?.text_before_cursor, 'alpha ')
    assert.equal(manual?.text_after_cursor, 'omega')
    assert(records.some(event => event.suggestion_id === manual?.suggestion_id && event.event === 'displayed'))
    assert(records.some(event => event.suggestion_id === manual?.suggestion_id && event.event === 'accepted'))
  } finally {
    view.unmount()
    if (previous === undefined) delete process.env.DSH_TUI_SUGGESTIONS_CLI
    else process.env.DSH_TUI_SUGGESTIONS_CLI = previous
    await rm(dir, { recursive: true, force: true })
  }
})
