import home from './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'

process.env.DSH_HOME = join(home, 'dsh')
const runtime = new URL('../lib/types/dsh-adapter/plugin.js', import.meta.url)
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context)
    if (url !== runtime.href) return loaded
    return { ...loaded, source: loaded.source + '\nexport { resolveAgent }' }
  },
})
try {
  const { resolveAgent } = await import(runtime.href)
  const warnings = []
  const services = {
    sessionPersistence: {
      open: async () => ({
        header: { agentPreset: 'retired' },
        read: async () => ({ events: [] }),
        close: async () => {},
      }),
    },
    agentPresets: {
      list: async () => [{ id: 'standard' }],
      resolve: async id => { throw new Error('unknown preset ' + id) },
    },
  }
  const ctx = {
    get: name => services[name],
    logger: { warn: message => warnings.push(message) },
    agents: {
      get: () => undefined,
      resume: async options => {
        assert.equal(options.resumeSessionId, 'saved')
        assert.equal(options.setup, undefined)
        return { agent: { id: 'resumed' } }
      },
    },
  }
  const route = { provider: 'fixture', model: 'test' }
  const result = await resolveAgent(ctx, 'saved', route, route, route, { cwd: home })
  assert.equal(result.agent.id, 'resumed')
  assert.ok(warnings.some(message => message.includes('retired')))
  console.log('boot resume with a missing recorded preset OK')
} finally {
  hooks.deregister()
}
