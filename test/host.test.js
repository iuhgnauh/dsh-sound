import assert from 'node:assert/strict'
import test from 'node:test'

import { apply, inject, name } from '../src/index.js'
import { install } from '../src/plugin.js'

test('the plugin declares its identity and only hard-requires root classification', () => {
  assert.equal(name, 'sound')
  assert.deepEqual(inject, ['agents', 'subagents'])
})

test('apply installs semantic prompt, status and committed-turn listeners', () => {
  const root = { id: 'root' }
  const calls = []
  let cleanup
  const ctx = {
    agents: { get: (id) => id === root.id ? root : undefined },
    subagents: { rootOf: (agent) => agent },
    get: (key) => key === 'goals' ? { get: () => undefined } : undefined,
    on(event, listener, options) { calls.push({ event, listener, options }) },
    effect(fn) { cleanup = fn(); return cleanup },
  }

  apply(ctx)

  assert.deepEqual(calls.map((call) => call.event), [
    'agent/inbox/inserted',
    'agent/status',
    'goal/changed',
    'session/event',
    'session/disposed',
    'agent/disposed',
    'user-questions/request',
    'approval/request',
  ])
  for (const call of calls) assert.equal(typeof call.listener, 'function')
  assert.ok(calls.every((call) => call.options.global === true))
  assert.equal(calls[6].options.prepend, true)
  assert.equal(calls[7].options.prepend, true)
  cleanup()
})

test('missing optional Goal service does not prevent plugin installation', () => {
  const calls = []
  const ctx = {
    agents: { get: () => undefined },
    subagents: { rootOf: () => undefined },
    get: () => { throw new Error('optional service unavailable') },
    on(event) { calls.push(event) },
    effect(fn) { fn() },
  }
  assert.doesNotThrow(() => apply(ctx))
  assert.ok(calls.includes('agent/status'))
})

test('reply completion consults the late-mounted and replacement Goal services', async () => {
  const root = { id: 'root', status: 'running' }
  const listeners = new Map()
  const gate = Promise.withResolvers()
  const reads = []
  let goalService
  let cleanup
  const ctx = {
    agents: { get: () => root },
    subagents: {
      rootOf: (agent) => agent,
      waitForTreeWork: () => gate.promise,
    },
    get: (key) => key === 'goals' ? goalService : undefined,
    on(event, listener) { listeners.set(event, listener) },
    effect(fn) { cleanup = fn() },
  }
  apply(ctx)
  goalService = { get() { reads.push('mounted'); return undefined } }
  listeners.get('session/event')(root, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  root.status = 'idle'
  listeners.get('agent/status')({ agent: root, status: 'idle' })
  goalService = { get() { reads.push('replacement'); return { phase: 'active' } } }
  gate.resolve(false)
  await new Promise(setImmediate)
  cleanup()

  assert.deepEqual(reads, ['mounted', 'replacement'])
})

test('install disposer cancels in-flight tree waits and aborts playback', async (t) => {
  const abort = t.mock.fn()
  const controller = { signal: new AbortController().signal, abort }
  const root = { id: 'root', status: 'running' }
  const listeners = new Map()
  const gate = Promise.withResolvers()
  const reads = []
  let cleanup
  const ctx = {
    agents: { get: () => root },
    subagents: {
      rootOf: (agent) => agent,
      waitForTreeWork: () => gate.promise,
    },
    get: (key) => key === 'goals' ? { get() { reads.push('read'); return undefined } } : undefined,
    on(event, listener) { listeners.set(event, listener) },
    effect(fn) { cleanup = fn() },
  }
  install(ctx, { controller, createPlayback: () => () => {} })

  listeners.get('session/event')(root, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  root.status = 'idle'
  listeners.get('agent/status')({ agent: root, status: 'idle' })
  assert.deepEqual(reads, ['read'])

  cleanup()
  assert.equal(abort.mock.callCount(), 1)

  gate.resolve(false)
  await new Promise(setImmediate)
  // Post-wait Goal recheck and playback must not run after disposal.
  assert.deepEqual(reads, ['read'])
  assert.equal(listeners.get('user-questions/request')({ agent: root }, () => 'delegated'), 'delegated')
})
