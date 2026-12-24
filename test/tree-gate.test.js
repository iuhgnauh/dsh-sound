import assert from 'node:assert/strict'
import test from 'node:test'

import { createSoundListeners } from '../src/listeners.js'
import { createHarness, settle } from './helpers.js'

function setup(options = {}) {
  const h = createHarness({ initialStatus: 'running', gated: true, ...options })
  const status = (value) => {
    h.root.status = value
    return h.onAgentStatus({ agent: h.root, status: value })
  }
  const end = (kind = 'completed') => h.onSessionEvent(h.session, {
    type: 'turn/end', time: 4000, data: { reason: { kind } },
  })
  const goalChanged = (next, operation = 'complete') => {
    h.setGoal(next)
    h.onGoalChanged({ agent: h.root, change: { operation, goal: next } })
  }
  return { ...h, status, end, goalChanged }
}

test('root idle stays silent until the tree gate settles, regardless of its boolean result', async () => {
  for (const joined of [false, true]) {
    const s = setup()
    s.end()
    assert.equal(s.status('idle'), undefined, 'emit listener must not return the tree wait')
    assert.deepEqual(s.played, [])
    assert.equal(s.waits.length, 1)
    s.waits[0].resolve(joined)
    await settle()
    assert.deepEqual(s.played, ['chime.m4a'])
  }
})

test('descendant and external work remain delegated to one tree gate', async () => {
  const descendant = Promise.withResolvers()
  const external = Promise.withResolvers()
  const s = setup({ waitForTreeWork: async () => {
    await Promise.all([descendant.promise, external.promise])
    return true
  } })
  s.end()
  s.status('idle')
  descendant.resolve()
  await settle()
  assert.deepEqual(s.played, [])
  external.resolve()
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('settlement waking the parent invalidates the old cue until its new outcome and idle', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.status('running')
  s.waits[0]?.resolve(true)
  await settle()
  assert.deepEqual(s.played, [])
  s.end()
  s.status('idle')
  s.waits[1]?.resolve(false)
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('a new turn finishing during the old wait is rechecked without concurrent waits', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.status('running')
  s.onSessionEvent(s.session, { type: 'turn/start', time: 0 })
  s.end()
  s.status('idle')
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 1)
  s.waits[0].resolve(true)
  await settle()
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 2)
  s.waits[1].resolve(false)
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'], 'only the latest turn is reported')
})

test('explicit Goal completion shares the tree gate and duplicate events sound once', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ goal })
  s.status('idle')
  s.goalChanged(goal)
  s.goalChanged(goal)
  s.status('idle')
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 1)
  s.waits[0].resolve(true)
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
  s.goalChanged(goal)
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
  assert.equal(s.waits.length, 1)
})

test('ordinary duplicate idle events do not duplicate waits or cues', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.status('idle')
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 1)
  s.waits[0].resolve(false)
  await settle()
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
  assert.equal(s.waits.length, 1)
})

test('error preempts an in-flight success without waiting for descendants', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.status('running')
  s.end('error')
  s.status('idle')
  assert.deepEqual(s.played, ['error.m4a'])
  s.waits[0]?.resolve(true)
  await settle()
  assert.deepEqual(s.played, ['error.m4a'])
})

test('cancelled, blocked, and token-limited new turns discard stale success and Goal cues', async () => {
  for (const kind of ['aborted', 'blocked', 'max-tokens']) {
    const goal = { id: 'goal-1', phase: 'complete' }
    const s = setup({ goal })
    s.goalChanged(goal)
    s.end()
    s.status('idle')
    s.status('running')
    s.end(kind)
    s.status('idle')
    s.waits[0]?.resolve(true)
    await settle()
    assert.deepEqual(s.played, kind === 'blocked' ? ['bloom.m4a'] : [], kind)
  }
})

test('session disposal, Agent disposal, replacement, and plugin disposal invalidate pending waits', async () => {
  for (const invalidate of [
    (s) => s.onSessionDisposed(s.session),
    (s) => s.onAgentDisposed({ agent: s.root }),
    (s) => s.replaceRoot(),
    (s) => s.dispose(),
  ]) {
    const s = setup()
    s.end()
    s.status('idle')
    invalidate(s)
    s.waits[0]?.resolve(true)
    await settle()
    assert.deepEqual(s.played, [])
  }
})

test('missing, throwing, and rejecting tree APIs fail closed for ordinary and Goal success', async () => {
  for (const api of [undefined, () => { throw new Error('unavailable') }, async () => { throw new Error('unavailable') }]) {
    for (const explicit of [false, true]) {
      const goal = explicit ? { id: 'goal-1', phase: 'complete' } : undefined
      const s = setup({ goal })
      s.subagents.waitForTreeWork = api
      if (explicit) s.goalChanged(goal)
      else s.end()
      assert.doesNotThrow(() => s.status('idle'))
      await settle()
      assert.deepEqual(s.played, [])
    }
  }
})

test('Goal service is rechecked after waiting, including replacement and failures', async () => {
  for (const nextGoal of [undefined, { id: 'other', phase: 'complete' }, { id: 'goal-1', phase: 'paused' }, { id: 'goal-1', phase: 'active' }]) {
    const goal = { id: 'goal-1', phase: 'complete' }
    const s = setup({ goal })
    s.goalChanged(goal)
    s.status('idle')
    s.setGoal(nextGoal)
    s.waits[0]?.resolve(true)
    await settle()
    assert.deepEqual(s.played, [])
  }
})

test('Goal complete to paused or active and back needs a fresh completion check', async () => {
  for (const phase of ['paused', 'active']) {
    const goal = { id: 'goal-1', phase: 'complete' }
    const s = setup({ goal })
    s.goalChanged(goal)
    s.status('idle')
    s.goalChanged({ ...goal, phase }, phase === 'paused' ? 'pause' : 'resume')
    s.goalChanged(goal)
    assert.deepEqual(s.played, [])
    s.waits[0]?.resolve(true)
    await settle()
    assert.deepEqual(s.played, [])
    assert.equal(s.waits.length, 2)
    s.waits[1].resolve(false)
    await settle()
    assert.deepEqual(s.played, ['success.m4a'])
  }
})


test('two roots wait and announce independently; stale instances cannot clear a live root', async () => {
  const roots = [{ id: 'a', status: 'running' }, { id: 'b', status: 'running' }]
  const gates = new Map()
  const played = []
  const s = createSoundListeners({
    agents: { get: (id) => roots.find((root) => root.id === id) },
    subagents: {
      rootOf: (root) => root,
      waitForTreeWork: (root) => {
        const gate = Promise.withResolvers()
        gates.set(root.id, gate)
        return gate.promise
      },
    },
    getGoals: () => ({ get: () => undefined }),
    play: (asset) => played.push(asset),
  })
  const sessions = new Map(roots.map((root) => [root.id, { id: root.id }]))
  s.onSessionEvent(sessions.get('a'), { type: 'turn/start', time: 0 })
  for (const root of roots) {
    s.onSessionEvent(sessions.get(root.id), { type: 'turn/end', time: 4000, data: { reason: { kind: 'completed' } } })
    root.status = 'idle'
    s.onAgentStatus({ agent: root, status: 'idle' })
  }
  assert.equal(gates.size, 2)
  const stale = { ...roots[0] }
  s.onAgentDisposed({ agent: stale })
  s.onAgentStatus({ agent: stale, status: 'idle' })
  gates.get('b').resolve(false)
  await settle()
  assert.deepEqual(played, ['chime.m4a'])
  gates.get('a').resolve(true)
  await settle()
  assert.deepEqual(played, ['chime.m4a', 'chime.m4a'])
})

test('a rejected obsolete wait does not discard a newer completed turn', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.status('running')
  s.end()
  s.status('idle')
  s.waits[0].reject(new Error('old observation failed'))
  await settle()
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 2)
  s.waits[1].resolve(false)
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('Goal read failures after waiting suppress both ordinary and explicit success', async () => {
  for (const explicit of [false, true]) {
    const goal = explicit ? { id: 'goal-1', phase: 'complete' } : undefined
    let failed = false
    const s = setup({ getGoal: () => {
      if (failed) throw new Error('Goal unavailable')
      return goal
    } })
    if (explicit) s.goalChanged(goal)
    else s.end()
    s.status('idle')
    failed = true
    s.waits[0].resolve(false)
    await settle()
    assert.deepEqual(s.played, [])
  }
})


test('a missing Goal service consumes the tentative outcome instead of reviving it on mount', async () => {
  for (const explicit of [false, true]) {
    const root = { id: 'root', status: 'running' }
    const session = { id: root.id }
    const played = []
    let mounted = false
    const goal = { id: 'goal-1', phase: 'complete' }
    const listeners = createSoundListeners({
      agents: { get: () => root },
      subagents: { rootOf: (agent) => agent, waitForTreeWork: async () => false },
      getGoals: () => mounted ? { get: () => goal } : undefined,
      play: (asset) => played.push(asset),
    })

    listeners.onSessionEvent(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    if (explicit) listeners.onGoalChanged({ agent: root, change: { operation: 'complete', goal } })
    root.status = 'idle'
    listeners.onAgentStatus({ agent: root, status: 'idle' })
    await settle()
    assert.deepEqual(played, [], `missing service, explicit=${explicit}`)

    mounted = true
    root.status = 'idle'
    listeners.onAgentStatus({ agent: root, status: 'idle' })
    await settle()
    assert.deepEqual(played, [], `stale outcome revived after mount, explicit=${explicit}`)
  }
})

test('a live running root observed after awaiting requires a new outcome, not only another idle', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  s.root.status = 'running'
  s.waits[0].resolve(true)
  await settle()
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 1)
  s.end()
  s.status('idle')
  s.waits[1].resolve(false)
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('completed turn/end arriving during an idle Goal tree wait still plays Goal success', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ goal })
  s.status('idle')
  s.goalChanged(goal)
  assert.equal(s.waits.length, 1)
  assert.deepEqual(s.played, [])

  s.end('completed')
  assert.equal(s.waits.length, 1)
  assert.deepEqual(s.played, [])

  s.waits[0].resolve(true)
  await settle()
  assert.equal(s.waits.length, 2)
  assert.deepEqual(s.played, [])

  s.waits[1].resolve(false)
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('turn/end without event data is ignored safely without throwing', () => {
  const s = setup()
  assert.doesNotThrow(() => s.onSessionEvent(s.session, { type: 'turn/end' }))
  assert.deepEqual(s.played, [])
})

test('a Goal that suppresses ordinary completion during the wait stays silent after clearing', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  assert.equal(s.waits.length, 1)
  s.goalChanged({ id: 'g', phase: 'paused' }, 'pause')
  s.goalChanged(undefined, 'clear')
  s.waits[0].resolve(false)
  await settle()
  assert.equal(s.waits.length, 1, 'an already suppressed cue does not start another wait')
  assert.deepEqual(s.played, [])
})

test('an unrelated Goal change during the tree wait does not swallow an ordinary completion', async () => {
  const s = setup()
  s.end()
  s.status('idle')
  assert.equal(s.waits.length, 1)
  s.goalChanged(undefined, 'clear')
  s.waits[0].resolve(false)
  await settle()
  assert.deepEqual(s.played, [])
  assert.equal(s.waits.length, 2)
  s.waits[1].resolve(false)
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
  s.status('idle')
  await settle()
  assert.deepEqual(s.played, ['chime.m4a'])
  assert.equal(s.waits.length, 2)
})

test('a pre-wait Goal read failure consumes the tentative outcome', async () => {
  let failed = true
  const s = createHarness({ initialStatus: 'running', getGoal: () => {
    if (failed) throw new Error('Goal unavailable')
    return undefined
  } })
  const end = () => s.onSessionEvent(s.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const status = (value) => {
    s.root.status = value
    s.onAgentStatus({ agent: s.root, status: value })
  }
  end()
  status('idle')
  failed = false
  status('idle')
  await settle()
  assert.deepEqual(s.played, [])
})

test('a failed tree wait does not read Goals a second time after settlement', async (t) => {
  const s = setup({ waitForTreeWork: async () => { throw new Error('tree unavailable') } })
  const read = t.mock.method(s.goals, 'get')
  s.end()
  s.status('idle')
  await settle()
  assert.equal(read.mock.callCount(), 1, 'the settled check skips the Goals read when no wait was joined')
  assert.deepEqual(s.played, [])
})
