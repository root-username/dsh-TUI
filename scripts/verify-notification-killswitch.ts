/**
 * The notification kill switch for automated runs.
 *
 * A PTY test harness looks like an unfocused terminal, so the default level
 * would toast the desktop on every turn. `DSH_TUI_TASK_NOTIFICATIONS=off` must
 * silence every transport for the whole process, whatever the level says, and
 * must not leak into a normal run.
 *
 * Run: node --import tsx/esm scripts/verify-notification-killswitch.ts
 */
import assert from 'node:assert/strict'
import { createTerminalNotifier } from '../src/ink/terminal-notification.js'
import { notificationAlertsEnabled } from '../src/dsh-adapter/plugin.js'

const writes: string[] = []
const stdout = { isTTY: true, write: (chunk: string) => { writes.push(chunk); return true } } as never

process.env.DSH_TUI_TASK_NOTIFICATIONS = 'off'
const silenced = createTerminalNotifier(stdout)
silenced.configure('always', 'bel')
silenced.notify('dsh-TUI · Task complete', 'a test run finished')
assert.deepEqual(writes, [], 'the env switch silences every transport')
assert.equal(notificationAlertsEnabled({ condition: 'always' }, true, false), false, 'the env switch also silences native transports')

delete process.env.DSH_TUI_TASK_NOTIFICATIONS
const live = createTerminalNotifier(stdout)
live.configure('always', 'bel')
live.notify('dsh-TUI · Task complete', 'a real run finished')
assert.equal(writes.length, 1, 'without the switch the notice still leaves the process')
assert.equal(notificationAlertsEnabled({ condition: 'always' }, true, false), true, 'without the switch native alerts stay enabled')

console.log('PASS: DSH_TUI_TASK_NOTIFICATIONS=off silences the notifier')
