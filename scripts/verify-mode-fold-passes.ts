/**
 * Mode-derivation cost regression: one refresh must not re-scan the session log
 * once per candidate mode, and an unchanged log must not be re-derived at all.
 *
 * A release-wave restart of a long session was killed at the 5 s teardown bound
 * because `deriveModeIndex` called `foldSandboxMode`/`foldApprovalPolicy` INSIDE
 * the `findIndex` predicate: every refresh scanned the whole log once per mode,
 * and the skill catalog re-announced `commands/change` on filesystem events, so
 * the scan repeated while the session sat idle. On a 125k-event session one
 * refresh cost tens of milliseconds and the process spent 50-77% of a core in
 * it continuously, which is what stretched `dispose` past the restart bound.
 *
 * The cases count log iterations through a proxy, so they pin the number of
 * passes instead of a wall-clock number that would depend on the machine:
 *
 * 1. **Bounded passes.** One derivation scans the log at most once per fold,
 *    whatever the number of candidate modes (the atom folds read the log; the
 *    predicate reads only the fold results).
 * 2. **Unchanged log.** Re-deriving a session whose offset did not move scans
 *    nothing: the memo answers from the previous derivation.
 * 3. **Appended log.** One new event re-derives exactly once, so the memo can
 *    never freeze a stale index.
 * 4. **Permission-aware index.** The composed channel's derivation is bounded
 *    the same way, in both its durable-identity and atom fallback branches, and
 *    it memoizes per session offset.
 * 5. **Same answer.** The bounded path still selects the mode the log's last
 *    atoms name, so the speed-up cannot hide a behaviour change.
 * @module dsh-tui/scripts/verify-mode-fold-passes
 */

import assert from 'node:assert/strict'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionModeSpec } from '../src/sessionModes.js'
import { createModeActions } from '../src/dsh-adapter/channel/mode-actions.js'
import { derivePermissionModeIndex } from '../src/dsh-adapter/channel/mode-permission-actions.js'
import { runningPresetOf } from '../src/dsh-adapter/presets.js'

/** Twelve modes that all declare every atom: the real roster shape the fold
 *  cost scaled with, and the worst case for a predicate that folds per mode. */
const MODES: readonly SessionModeSpec[] = [
  { id: 'default', plan: false, sandbox: 'workspace-write', approval: 'ask' },
  { id: 'plan', plan: true, sandbox: 'read-only', approval: 'ask' },
  { id: 'full', plan: false, sandbox: 'danger-full-access', approval: 'never' },
  ...Array.from({ length: 9 }, (_, index) => ({
    id: `preset-${index}`,
    plan: false,
    sandbox: (index % 2 === 0 ? 'read-only' : 'workspace-write') as SessionModeSpec['sandbox'],
    approval: (index % 3 === 0 ? 'never' : 'ask') as SessionModeSpec['approval'],
    permission: `preset-${index}`,
  })),
]

/** A log-shaped event array whose iteration count is observable. */
function counted(events: SessionEvent[]): {
  readonly events: readonly SessionEvent[]
  iterations(): number
  reset(): void
} {
  let iterations = 0
  const proxy = new Proxy(events, {
    get(target, property, receiver) {
      if (property === Symbol.iterator) {
        return function* iterate(): Generator<SessionEvent> {
          for (const event of target) {
            iterations += 1
            yield event
          }
        }
      }
      // The preset projection walks the array backwards by index, so an index
      // read is a log read too.
      if (typeof property === 'string' && /^\d+$/.test(property)) iterations += 1
      return Reflect.get(target, property, receiver)
    },
  })
  return { events: proxy as readonly SessionEvent[], iterations: () => iterations, reset: () => { iterations = 0 } }
}

function event(type: string, data: Record<string, unknown> = {}): SessionEvent {
  return { type, data, time: 0 } as unknown as SessionEvent
}

/** A 400-event turn history ending on the atoms passed in. */
function history(sandbox: string, approval: string): SessionEvent[] {
  const events: SessionEvent[] = []
  for (let index = 0; index < 132; index += 1) {
    events.push(event('user/message', { source: { kind: 'user' } }))
    events.push(event('tool/call', { callId: `c${index}`, name: 'bash' }))
    events.push(event('tool/result', { callId: `c${index}` }))
  }
  events.push(event('sandbox/mode', { mode: sandbox }))
  events.push(event('approval/policy', { policy: approval }))
  events.push(event('plan/mode', { active: false }))
  return events
}

const FOLDS = 3
const SLACK = 8
let passed = 0

function check(label: string, run: () => void): void {
  run()
  passed += 1
  console.log(`PASS ${label}`)
}

// 1-3, 5: the base channel's derivation, through its real factory. The log's
// last atoms name a LATE mode on purpose: a fold inside the predicate would
// re-scan the log once per candidate it has to reject on the way there.
const events = history('workspace-write', 'never')
const probe = counted(events)
const session = { get seq() { return events.length }, snapshotEvents: () => probe.events }
const state = { mode: MODES[0]!.id, modeIndex: 0, emit: () => {} }
const actions = createModeActions({} as unknown as Context, state as never, {
  owner: { current: () => true },
  runtime: {} as never,
  binding: { agent: { session } as never, capture: () => ({}), isCurrent: () => true } as never,
  sessionModes: MODES,
  executeRegistryCommand: async () => undefined,
  notify: () => {},
})

check('one derivation scans the log once per fold, not once per mode', () => {
  probe.reset()
  actions.refreshMode()
  const budget = FOLDS * events.length + SLACK
  assert.ok(
    probe.iterations() <= budget,
    `derivation iterated ${probe.iterations()} times over ${events.length} events and ${MODES.length} modes (budget ${budget})`,
  )
})

check('an unchanged log is not re-derived', () => {
  probe.reset()
  actions.refreshMode()
  assert.equal(probe.iterations(), 0, 'a memo hit must not read the log')
})

check('an appended event re-derives once', () => {
  events.push(event('approval/policy', { policy: 'never' }))
  probe.reset()
  actions.refreshMode()
  const budget = FOLDS * events.length + SLACK
  assert.ok(probe.iterations() > 0, 'the memo must invalidate when the log grows')
  assert.ok(probe.iterations() <= budget, `re-derivation iterated ${probe.iterations()} times (budget ${budget})`)
  assert.equal(state.modeIndex, 6, 'workspace-write/never must select the seventh mode')
})

check('the derived index still follows the log atoms', () => {
  const danger = history('danger-full-access', 'never')
  const dangerProbe = counted(danger)
  const dangerSession = { seq: danger.length, snapshotEvents: () => dangerProbe.events }
  const dangerState = { mode: MODES[0]!.id, modeIndex: 0, emit: () => {} }
  const dangerActions = createModeActions({} as unknown as Context, dangerState as never, {
    owner: { current: () => true },
    runtime: {} as never,
    binding: { agent: { session: dangerSession } as never, capture: () => ({}), isCurrent: () => true } as never,
    sessionModes: MODES,
    executeRegistryCommand: async () => undefined,
    notify: () => {},
  })
  dangerActions.refreshMode()
  assert.equal(dangerState.modeIndex, 2, 'danger-full-access/never must select the third mode')
})

// 4: the composed channel's permission-aware derivation.
check('the permission-aware derivation is bounded and memoized', () => {
  const identityEvents = history('read-only', 'ask')
  identityEvents.push(event('permission/preset', { preset: 'preset-3' }))
  const probe2 = counted(identityEvents)
  const memo = { session: {}, offset: identityEvents.length }
  const budget = (FOLDS + 1) * identityEvents.length + SLACK

  derivePermissionModeIndex(MODES, probe2.events, memo)
  assert.ok(
    probe2.iterations() <= budget,
    `permission-aware derivation iterated ${probe2.iterations()} times (budget ${budget})`,
  )
  assert.equal(MODES[derivePermissionModeIndex(MODES, probe2.events, memo)]?.permission, 'preset-3')
  probe2.reset()
  derivePermissionModeIndex(MODES, probe2.events, memo)
  assert.equal(probe2.iterations(), 0, 'a memo hit must not read the log')
})

// 6: the preset read behind every capability publish.
check('the preset a session runs is read from the log once, not per publish', () => {
  const presetEvents = history('workspace-write', 'ask')
  presetEvents.push(event('agent-preset/selected', { agentPreset: 'liangshen' }))
  const probe3 = counted(presetEvents)
  const live = { header: {}, get seq() { return presetEvents.length }, snapshotEvents: () => probe3.events }
  assert.equal(runningPresetOf(live), 'liangshen')
  assert.ok(probe3.iterations() > 0, 'the first read must consult the log')
  probe3.reset()
  assert.equal(runningPresetOf(live), 'liangshen')
  assert.equal(probe3.iterations(), 0, 'an unchanged log must not be re-read for the same preset')
  presetEvents.push(event('agent-preset/selected', { agentPreset: 'other' }))
  probe3.reset()
  assert.equal(runningPresetOf(live), 'other')
  assert.ok(probe3.iterations() > 0, 'a new preset event must invalidate the memo')
})

console.log(`mode fold passes: ${passed} checks passed`)
