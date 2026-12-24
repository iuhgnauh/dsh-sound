import assert from 'node:assert/strict'
import test from 'node:test'

import { createSoundListeners } from '../src/listeners.js'
import { createHarness, settle } from './helpers.js'

function setup() {
  const h = createHarness({ initialStatus: 'running' })
  const status = (value) => {
    h.root.status = value
    h.onAgentStatus({ agent: h.root, status: value })
  }
  const event = (type, kind, turn = 1, seq = turn * 2) => h.onSessionEvent(h.session, {
    type, seq, time: type === 'turn/start' ? 0 : 60_000, data: { turn, reason: { kind } },
  })
  const change = (operation, next) => {
    h.setGoal(next)
    h.onGoalChanged({ agent: h.root, change: { operation, goal: next, ref: { id: next?.id, revision: next?.revision } } })
  }
  return { ...h, status, event, change }
}

test('ordinary completion always chimes, including long replies and already-complete goals', async () => {
  for (const completedGoal of [false, true]) {
    const s = setup()
    if (completedGoal) s.change('edit', { id: 'g', revision: 1, phase: 'complete' })
    s.event('turn/start')
    s.event('turn/end', 'completed')
    s.status('idle')
    await settle()
    assert.deepEqual(s.played, ['chime.m4a'])
  }
})

test('clearing a Goal does not replay a previously suppressed ordinary completion', async () => {
  const s = setup()
  s.change('pause', { id: 'g', revision: 1, phase: 'paused' })
  s.event('turn/end', 'completed')
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, [])

  s.change('clear', undefined)
  await settle()
  assert.deepEqual(s.played, [])

  s.event('turn/start', undefined, 2, 3)
  s.status('running')
  s.event('turn/end', 'completed', 2, 4)
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('an idle notification with no completion does not read Goals', () => {
  const s = setup()
  const read = test.mock.method(s.goals, 'get')
  try {
    s.status('idle')
    assert.equal(read.mock.callCount(), 0)
  } finally {
    read.mock.restore()
  }
})

test('explicit Goal completion alone selects success', async () => {
  const s = setup()
  s.change('complete', { id: 'g', revision: 1, phase: 'complete' })
  s.event('turn/end', 'completed')
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('waiting call identities deduplicate redelivery across event types when a shared callId exists', () => {
  const s = setup()
  let delegated = 0
  const next = () => { delegated++; return 'ok' }
  const signal = new AbortController().signal
  const approval = { agent: s.root, toolName: 'bash', callId: 'call-1', signal }
  const question = { agent: s.root, questions: [{ id: 'q' }], wait: { callId: 'call-1' }, signal }
  assert.equal(s.onWaiting(approval, next), 'ok')
  s.onWaiting({ ...approval }, next)
  s.onWaiting(question, next)
  s.onWaiting({ ...question }, next)
  s.onWaiting({ ...approval, callId: 'call-2' }, next)
  assert.equal(delegated, 5)
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('unidentified waiting requests use object identity, not question IDs or text', () => {
  const s = setup()
  const first = { agent: s.root, questions: [{ id: 'q', question: 'same' }] }
  const second = { agent: s.root, questions: [{ id: 'q', question: 'same' }] }
  s.onWaiting(first, () => {})
  s.onWaiting(first, () => {})
  s.onWaiting(second, () => {})
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('shared signals do not merge independently identified or unidentified requests', () => {
  const s = setup()
  const signal = new AbortController().signal
  s.onWaiting({ agent: s.root, toolName: 'bash', signal }, () => {})
  s.onWaiting({ agent: s.root, questions: [{ id: 'approval' }], signal }, () => {})
  s.onWaiting({ agent: s.root, callId: 'a', signal }, () => {})
  s.onWaiting({ agent: s.root, callId: 'b', signal }, () => {})
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a', 'bloom.m4a', 'bloom.m4a'])
})

test('blocked turn announces only its final idle and committed identity once', () => {
  const s = setup()
  s.event('turn/end', 'blocked')
  assert.deepEqual(s.played, [])
  s.status('idle')
  s.status('idle')
  s.event('turn/end', 'blocked')
  s.status('idle')
  assert.deepEqual(s.played, ['bloom.m4a'])
  s.status('running')
  s.event('turn/start', undefined, 2, 3)
  s.event('turn/end', 'blocked', 2, 4)
  s.status('idle')
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('Goal blocking announces each distinct revision once, while pause and cancellation stay silent', () => {
  const s = setup()
  const blocked = { id: 'g', revision: 3, phase: 'blocked' }
  s.change('block', blocked)
  s.change('block', { ...blocked })
  s.change('pause', { ...blocked, revision: 4, phase: 'paused' })
  s.change('block', { ...blocked, revision: 5 })
  s.event('turn/end', 'aborted')
  s.status('idle')
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('attention events from child agents or aborted requests stay silent and always delegate', () => {
  const s = setup()
  let delegated = 0
  const next = () => { delegated++ }
  const aborted = AbortSignal.abort()
  s.onWaiting({ agent: s.child, callId: 'c' }, next)
  s.onWaiting({ agent: s.root, callId: 'a', signal: aborted }, next)
  s.onGoalChanged({ agent: s.child, change: { operation: 'block', goal: { id: 'g', revision: 1, phase: 'blocked' } } })
  s.onSessionEvent({ id: s.child.id }, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'blocked' } } })
  assert.equal(delegated, 2)
  assert.deepEqual(s.played, [])
})

test('plan-review call identity participates in the same request deduplication', () => {
  const s = setup()
  const question = { agent: s.root, questions: [{ id: 'q', intent: { kind: 'plan-review', callId: 'plan' } }] }
  s.onWaiting(question, () => {})
  s.onWaiting({ ...question }, () => {})
  s.onWaiting({ agent: s.root, toolName: 'review', callId: 'plan' }, () => {})
  s.onWaiting({ ...question, wait: { callId: 'different-wait' } }, () => {})
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('request identity caches are turn-scoped for calls and released by session disposal', () => {
  const s = setup()
  const request = { agent: s.root, callId: 'call' }
  const unidentified = { agent: s.root, questions: [{ id: 'q' }] }
  s.onWaiting(request, () => {})
  s.onWaiting(unidentified, () => {})
  s.onWaiting(unidentified, () => {})
  s.event('turn/start')
  s.onWaiting(request, () => {})
  s.onSessionDisposed(s.session)
  s.onWaiting(unidentified, () => {})
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a', 'bloom.m4a', 'bloom.m4a'])
})

test('a stale session disposal keeps a live root rebound to the same id', () => {
  const first = { id: 'same', status: 'running' }
  const second = { id: 'same', status: 'running' }
  const oldSession = { id: 'same' }
  const newSession = { id: 'same' }
  const played = []
  let live = first
  const listeners = createSoundListeners({
    agents: { get: () => live },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })
  listeners.onSessionEvent(oldSession, {
    type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  live = second
  listeners.onSessionEvent(newSession, { type: 'turn/start', seq: 2, data: { turn: 2 } })
  listeners.onSessionEvent(newSession, {
    type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'blocked' } },
  })

  listeners.onSessionDisposed(oldSession)
  second.status = 'idle'
  listeners.onAgentStatus({ agent: second, status: 'idle' })
  assert.deepEqual(played, ['bloom.m4a'])

  // Disposing the current session still clears its pending cue.
  second.status = 'running'
  listeners.onAgentStatus({ agent: second, status: 'running' })
  listeners.onSessionEvent(newSession, {
    type: 'turn/end', seq: 4, data: { turn: 3, reason: { kind: 'blocked' } },
  })
  listeners.onSessionDisposed(newSession)
  second.status = 'idle'
  listeners.onAgentStatus({ agent: second, status: 'idle' })
  assert.deepEqual(played, ['bloom.m4a'])
})

test('Goal block uses ref revision and falls back to goal revision without ref', () => {
  const s = setup()
  const goal = { id: 'g', revision: 1, phase: 'blocked' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal, ref: { id: 'g', revision: 2 } } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { ...goal, revision: 2 } } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { ...goal, revision: 3 } } })
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('blocked turn fallback identities deduplicate without a committed sequence', () => {
  for (const withTurn of [false, true]) {
    const s = setup()
    const end = { type: 'turn/end', data: { ...(withTurn ? { turn: 1 } : {}), reason: { kind: 'blocked' } } }
    s.onSessionEvent(s.session, end)
    s.status('idle')
    s.onSessionEvent(s.session, withTurn ? { ...end } : end)
    s.status('idle')
    assert.deepEqual(s.played, ['bloom.m4a'])
  }
})

test('malformed waiting requests never throw and still delegate', () => {
  const s = setup()
  const requests = [
    null,
    undefined,
    {},
    { agent: s.root, questions: 'invalid' },
    { agent: s.root, questions: [null] },
    { agent: s.root, questions: [{ intent: null }] },
  ]
  let delegated = 0
  const next = () => { delegated++; return 'ok' }
  for (const request of requests) {
    assert.doesNotThrow(() => assert.equal(s.onWaiting(request, next), 'ok'))
  }
  assert.equal(delegated, requests.length)
})

test('non-finite sequence numbers cannot revive a redelivered turn ending', () => {
  const s = setup()
  const end = { type: 'turn/end', seq: Number.NaN, data: { reason: { kind: 'blocked' } } }
  s.onSessionEvent(s.session, end)
  s.status('idle')
  s.onSessionEvent(s.session, end)
  s.status('idle')
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('missing event, session, or agent payloads are ignored without throwing', () => {
  const s = setup()
  assert.doesNotThrow(() => s.onInboxInserted())
  assert.doesNotThrow(() => s.onGoalChanged())
  assert.doesNotThrow(() => s.onAgentStatus())
  assert.doesNotThrow(() => s.onSessionEvent(undefined, undefined))
  assert.doesNotThrow(() => s.onSessionEvent({}, undefined))
  assert.doesNotThrow(() => s.onSessionDisposed(undefined))
  assert.doesNotThrow(() => s.onSessionDisposed({}))
  assert.doesNotThrow(() => s.onAgentDisposed(undefined))
  assert.doesNotThrow(() => s.onAgentDisposed({}))
  assert.deepEqual(s.played, [])
})

test('a late event from a disposed same-id session cannot replace the live root session', async () => {
  const first = { id: 'same', status: 'running' }
  const second = { id: 'same', status: 'running' }
  const oldSession = { id: 'same' }
  const newSession = { id: 'same' }
  const played = []
  let live = first
  const listeners = createSoundListeners({
    agents: { get: () => live },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  // The old session is disposed before its queued turn event arrives.
  listeners.onSessionDisposed(oldSession)
  listeners.onSessionEvent(oldSession, {
    type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'blocked' } },
  })

  live = second
  listeners.onSessionEvent(newSession, { type: 'turn/start', seq: 2, data: { turn: 1 } })
  listeners.onSessionEvent(oldSession, {
    type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'blocked' } },
  })
  second.status = 'idle'
  listeners.onAgentStatus({ agent: second, status: 'idle' })
  assert.deepEqual(played, [], 'the stale event must not leave a waiting cue')

  // The new session still owns the state.
  listeners.onSessionEvent(newSession, {
    type: 'turn/end', seq: 4, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  second.status = 'idle'
  listeners.onAgentStatus({ agent: second, status: 'idle' })
  assert.deepEqual(played, ['bloom.m4a'])
})

test('turn sequence tracking resets when a root rebinds to a new session', () => {
  const firstSession = { id: 'root' }
  const secondSession = { id: 'root' }
  const root = { id: 'root', status: 'running', session: firstSession }
  const played = []
  const listeners = createSoundListeners({
    agents: { get: () => root },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(firstSession, {
    type: 'turn/end', seq: 100, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  root.session = secondSession
  listeners.onSessionEvent(secondSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.onSessionEvent(secondSession, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  assert.deepEqual(played, ['bloom.m4a'])
})

test('a late event from an older same-id session cannot rebind a newer root session', async () => {
  const oldSession = { id: 'same' }
  const newSession = { id: 'same' }
  const root = { id: 'same', status: 'running', session: newSession }
  const played = []
  const listeners = createSoundListeners({
    agents: { get: () => root },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(newSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.onSessionEvent(oldSession, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  assert.deepEqual(played, [], 'the older session must not overwrite the bound one')

  listeners.onSessionEvent(newSession, {
    type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  assert.deepEqual(played, ['bloom.m4a'])
})

test('waiting preserves delegate returns and errors, including after disposal', async () => {
  const s = setup()
  const request = { agent: s.root, callId: 'call' }
  const failure = new Error('delegate failed')
  const pending = Promise.reject(failure)
  assert.equal(s.onWaiting(request, () => pending), pending)
  await assert.rejects(pending, error => error === failure)
  assert.throws(() => s.onWaiting(request, () => { throw failure }), error => error === failure)
  s.dispose()
  assert.equal(s.onWaiting({ agent: s.root, callId: 'new' }, () => 'delegated'), 'delegated')
  s.change('block', { id: 'g', revision: 1, phase: 'blocked' })
  s.event('turn/end', 'blocked')
  s.status('idle')
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('waiting call dedup cache stays bounded across a long session', () => {
  const s = setup()
  for (let i = 0; i < 513; i++) s.onWaiting({ agent: s.root, callId: `call-${i}` }, () => {})
  assert.equal(s.played.length, 513)
  s.onWaiting({ agent: s.root, callId: 'call-512' }, () => {})
  assert.equal(s.played.length, 513)
  s.onWaiting({ agent: s.root, callId: 'call-0' }, () => {})
  assert.equal(s.played.length, 514)
})

test('stale session disposal does not wipe a newly rebound live root before its first session event', async () => {
  for (const attachSession of [false, true]) {
    const first = { id: 'same', status: 'running' }
    const oldSession = { id: 'same' }
    const newSession = { id: 'same' }
    const second = attachSession
      ? { id: 'same', status: 'running', session: newSession }
      : { id: 'same', status: 'running' }
    const goal = { id: 'g1', revision: 1, phase: 'complete' }
    const played = []
    let live = first
    const listeners = createSoundListeners({
      agents: { get: () => live },
      subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
      getGoals: () => ({ get: () => goal }),
      play: (asset) => played.push(asset),
    })

    listeners.onSessionEvent(oldSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
    live = second
    // The rebound root records a pending Goal completion before its first session event.
    listeners.onGoalChanged({ agent: second, change: { operation: 'complete', goal } })
    listeners.onSessionDisposed(oldSession)

    second.status = 'idle'
    listeners.onAgentStatus({ agent: second, status: 'idle' })
    await settle()
    assert.deepEqual(played, ['success.m4a'], `attachSession=${attachSession}`)
  }
})

test('disposing the current session clears its pending state even if the same root still caches an old session', async () => {
  const ownSession = { id: 'root' }
  const previousSession = { id: 'root' }
  const root = { id: 'root', status: 'running', session: previousSession }
  const goal = { id: 'g1', revision: 1, phase: 'complete' }
  const played = []
  const listeners = createSoundListeners({
    agents: { get: () => root },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => goal }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(previousSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  root.session = ownSession
  listeners.onGoalChanged({ agent: root, change: { operation: 'complete', goal } })
  listeners.onSessionDisposed(ownSession)
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  await settle()
  assert.deepEqual(played, [])
})

test('an undisposed stale session cannot overwrite a rebound root without agent.session', () => {
  const first = { id: 'same', status: 'running' }
  const second = { id: 'same', status: 'running' }
  const oldSession = { id: 'same' }
  const newSession = { id: 'same' }
  const played = []
  let live = first
  const listeners = createSoundListeners({
    agents: { get: () => live },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(oldSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  live = second
  listeners.onSessionEvent(newSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  // Late event from the still-undisposed oldSession must not overwrite second's session.
  listeners.onSessionEvent(oldSession, {
    type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'blocked' } },
  })
  second.status = 'idle'
  listeners.onAgentStatus({ agent: second, status: 'idle' })
  assert.deepEqual(played, [])
})

test('a new turn cannot play the preceding turn after a transient classification failure', async () => {
  let failLookup = false
  const root = { id: 'root', status: 'running' }
  const session = { id: 'root' }
  const played = []
  const listeners = createSoundListeners({
    agents: {
      get: (id) => {
        if (failLookup) throw new Error('transient agents failure')
        return id === root.id ? root : undefined
      },
    },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(session, {
    type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } },
  })
  failLookup = true
  listeners.onSessionEvent(session, { type: 'turn/start', seq: 2, data: { turn: 2 } })
  listeners.onAgentStatus({ agent: root, status: 'running' })
  failLookup = false

  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  await settle()
  assert.deepEqual(played, [])

  listeners.onSessionEvent(session, { type: 'turn/end', seq: 3, data: { turn: 2, reason: { kind: 'completed' } } })
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  await settle()
  assert.deepEqual(played, ['chime.m4a'])
})

test('null and non-object payloads are ignored without throwing', () => {
  const s = setup()
  for (const bad of [null, undefined, 'bad', 42]) {
    assert.doesNotThrow(() => s.onInboxInserted(bad))
    assert.doesNotThrow(() => s.onGoalChanged(bad))
    assert.doesNotThrow(() => s.onAgentStatus(bad))
    assert.doesNotThrow(() => s.onSessionEvent(bad, bad))
    assert.doesNotThrow(() => s.onSessionDisposed(bad))
    assert.doesNotThrow(() => s.onAgentDisposed(bad))
  }
  assert.deepEqual(s.played, [])
})

test('missing or null change in onGoalChanged does not drop pending Goal completion', async () => {
  const goal = { id: 'g1', revision: 1, phase: 'complete' }
  const s = setup()
  s.change('complete', goal)
  s.onGoalChanged({ agent: s.root })
  s.onGoalChanged({ agent: s.root, change: null })
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('empty or whitespace callId falls through to wait.callId and plan-review intent.callId', () => {
  const s = setup()
  s.onWaiting({ agent: s.root, callId: '', wait: { callId: 'call-1' } }, () => {})
  s.onWaiting({ agent: s.root, callId: '   ', wait: { callId: 'call-1' } }, () => {})
  s.onWaiting({
    agent: s.root,
    callId: '',
    wait: { callId: ' ' },
    questions: [{ id: 'q', intent: { kind: 'plan-review', callId: 'call-1' } }],
  }, () => {})
  s.onWaiting({
    agent: s.root,
    callId: '',
    questions: [{ id: 'q', intent: { kind: 'plan-review', callId: 'call-2' } }],
  }, () => {})
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('disposing a session clears pending state for a root without agent.session', async () => {
  const root = { id: 'root', status: 'running' }
  const session = { id: root.id }
  const goal = { id: 'g1', revision: 1, phase: 'complete' }
  const played = []
  const listeners = createSoundListeners({
    agents: { get: () => root },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => goal }),
    play: (asset) => played.push(asset),
  })

  listeners.onGoalChanged({ agent: root, change: { operation: 'complete', goal } })
  listeners.onSessionDisposed(session)
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  await settle()
  assert.deepEqual(played, [])
})

test('a non-complete turn/end during a transient lookup error invalidates stale completion', async () => {
  let failLookup = false
  const root = { id: 'root', status: 'running' }
  const session = { id: root.id }
  const played = []
  const listeners = createSoundListeners({
    agents: {
      get: (id) => {
        if (failLookup) throw new Error('transient agents failure')
        return id === root.id ? root : undefined
      },
    },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })

  listeners.onSessionEvent(session, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  failLookup = true
  listeners.onSessionEvent(session, { type: 'turn/end', seq: 2, data: { turn: 2, reason: { kind: 'error' } } })
  failLookup = false
  root.status = 'idle'
  listeners.onAgentStatus({ agent: root, status: 'idle' })
  await settle()
  assert.deepEqual(played, [])
})

test('inbound rpcId deduplication stays bounded', () => {
  const s = setup()
  for (let i = 0; i < 513; i++) {
    s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user', rpcId: `rpc-${i}` } } })
  }
  assert.equal(s.played.length, 513)
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user', rpcId: 'rpc-512' } } })
  assert.equal(s.played.length, 513)
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user', rpcId: 'rpc-0' } } })
  assert.equal(s.played.length, 514)
})

test('a throwing play function stays best-effort and emits debug logs', async () => {
  const root = { id: 'root', status: 'running' }
  const session = { id: root.id }
  const debug = test.mock.fn()
  const listeners = createSoundListeners({
    agents: { get: () => root },
    subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
    getGoals: () => ({ get: () => undefined }),
    play: () => { throw new Error('audio device missing') },
    logger: { debug },
  })
  listeners.onSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  root.status = 'idle'
  assert.doesNotThrow(() => listeners.onAgentStatus({ agent: root, status: 'idle' }))
  await settle()
  assert.ok(debug.mock.callCount() > 0)
})

test('a throwing waiting-payload getter still delegates', () => {
  const s = setup()
  const request = { agent: s.root }
  Object.defineProperty(request, 'questions', { get() { throw new Error('boom') } })
  let delegated = 0
  assert.equal(s.onWaiting(request, () => { delegated++; return 'ok' }), 'ok')
  assert.equal(delegated, 1)
  assert.deepEqual(s.played, [])
})

test('a present callId does not scan questions for a plan-review identity', () => {
  const s = setup()
  const request = { agent: s.root, callId: 'call-1' }
  Object.defineProperty(request, 'questions', { get() { throw new Error('questions must not be read') } })
  s.onWaiting(request, () => {})
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('non-object Goal changes are ignored without dropping pending completion', async () => {
  const goal = { id: 'g1', revision: 1, phase: 'complete' }
  const s = setup()
  s.change('complete', goal)
  s.onGoalChanged({ agent: s.root, change: 'invalid' })
  s.onGoalChanged({ agent: s.root, change: 42 })
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('statuses other than running and idle leave the pending outcome untouched', async () => {
  const s = setup()
  s.event('turn/end', 'completed')
  s.root.status = 'paused'
  s.onAgentStatus({ agent: s.root, status: 'paused' })
  assert.deepEqual(s.played, [])
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})
