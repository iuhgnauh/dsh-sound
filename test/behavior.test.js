import assert from 'node:assert/strict'
import test from 'node:test'

import { createHarness, settle } from './helpers.js'

const setup = (options = {}) => createHarness({ initialStatus: 'idle', ...options })

const event = (type, data = {}) => ({ type, data })
const turnEnd = (s, reason, turn = 1) => s.onSessionEvent(s.rootSession, event('turn/end', { turn, reason: { kind: reason } }))
const status = (s, value) => {
  s.root.status = value
  s.onAgentStatus({ agent: s.root, status: value })
  return settle()
}

test('plays loading only for accepted root human API prompts with rpcId', () => {
  const s = setup()
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user', rpcId: 'rpc-1' } } })
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'goal', rpcId: 'goal-1' } } })
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'schedule', rpcId: 'schedule-1' } } })
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user' } } })
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user' }, rpcId: 'wrong-location' } })
  s.onInboxInserted({ agent: s.child, message: { source: { kind: 'user', rpcId: 'rpc-child' } } })
  assert.deepEqual(s.played, ['loading.m4a'])
})

test('non-turn session events are filtered before root-agent lookup', () => {
  const s = setup()
  let lookups = 0
  s.agents.get = () => { lookups++; return s.root }
  s.onSessionEvent(s.rootSession, event('user/message'))
  assert.equal(lookups, 0)
})

test('normal completion waits for root idle and uses final turn outcome', async () => {
  const s = setup()
  await status(s, 'running')
  turnEnd(s, 'completed')
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('a queued multi-turn reply is announced once, only after the final idle edge', async () => {
  const s = setup()
  await status(s, 'running')
  turnEnd(s, 'completed', 1)
  await status(s, 'running')
  turnEnd(s, 'completed', 2)
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('active armed goal continuation is not reported as success', async () => {
  const s = setup({ getGoal: () => ({ phase: 'active', activation: 'armed' }) })
  await status(s, 'running')
  turnEnd(s, 'completed')
  await status(s, 'idle')
  assert.deepEqual(s.played, [])
})

test('a null Goal service response does not suppress an ordinary completion', async () => {
  const s = setup({ getGoal: () => null })
  await status(s, 'running')
  turnEnd(s, 'completed')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('redelivered inbound messages with the same rpcId play loading once', () => {
  const s = setup()
  const payload = { agent: s.root, message: { source: { kind: 'user', rpcId: 'rpc-1' } } }
  s.onInboxInserted(payload)
  s.onInboxInserted({ ...payload })
  s.onInboxInserted({ agent: s.root, message: { source: { kind: 'user', rpcId: 'rpc-2' } } })
  assert.deepEqual(s.played, ['loading.m4a', 'loading.m4a'])
})

test('clearing a Goal with an empty ref clears blocked dedup state', () => {
  const goal = { id: 'g1', revision: 1, phase: 'blocked' }
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal } })
  assert.deepEqual(s.played, ['bloom.m4a'])
  s.onGoalChanged({ agent: s.root, change: { operation: 'clear', ref: { id: undefined, revision: undefined } } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal } })
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('completed goal is reported once after the agent becomes idle', async () => {
  const s = setup({ getGoal: () => ({ phase: 'complete', activation: 'disarmed' }) })
  await status(s, 'running')
  turnEnd(s, 'completed')
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  await status(s, 'running')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('explicit Goal complete waits for idle even without a turn outcome', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  assert.deepEqual(s.played, ['success.m4a'])
  await status(s, 'running')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['success.m4a'])
})

test('Goal complete received while already idle is reported after tree verification', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  // The plugin did not observe an idle transition; the live Agent remains authoritative.
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('paused, blocked, active-disarmed goals and missing goal service fail closed', async () => {
  for (const goal of [
    { phase: 'paused', activation: 'disarmed' },
    { phase: 'blocked', activation: 'disarmed' },
    { phase: 'active', activation: 'disarmed' },
  ]) {
    const s = setup({ getGoal: () => goal })
    await status(s, 'running')
    turnEnd(s, 'completed')
    await status(s, 'idle')
    assert.deepEqual(s.played, [])
  }
  const unavailable = setup({ goals: false })
  await status(unavailable, 'running')
  turnEnd(unavailable, 'completed')
  await status(unavailable, 'idle')
  assert.deepEqual(unavailable.played, [])
})

test('final errors and blocked endings use distinct cues', async () => {
  const retry = setup()
  turnEnd(retry, 'completed')
  await status(retry, 'idle')
  assert.deepEqual(retry.played, ['chime.m4a'])

  const failure = setup()
  await status(failure, 'running')
  turnEnd(failure, 'error')
  assert.deepEqual(failure.played, [])
  await status(failure, 'idle')
  assert.deepEqual(failure.played, ['error.m4a'])

  const blocked = setup()
  await status(blocked, 'running')
  turnEnd(blocked, 'blocked')
  await status(blocked, 'idle')
  assert.deepEqual(blocked.played, ['bloom.m4a'])
})

test('final turn error takes precedence over a competing Goal completion', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  turnEnd(s, 'error')
  await status(s, 'idle')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { ...goal } } })
  await settle()
  assert.deepEqual(s.played, ['error.m4a'])
})

test('a new explicit completion can play after a final error while the Agent stays idle', async () => {
  let goal = { id: 'goal-1', phase: 'complete', revision: 2 }
  const s = setup({ getGoal: () => goal })
  const complete = () => s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await status(s, 'running')
  complete()
  turnEnd(s, 'error')
  await status(s, 'idle')
  complete()
  await settle()
  assert.deepEqual(s.played, ['error.m4a'])

  s.onGoalChanged({ agent: s.root, change: { operation: 'clear', ref: { id: goal.id, revision: 3 } } })
  goal = { id: 'goal-2', phase: 'active', revision: 1 }
  s.onGoalChanged({ agent: s.root, change: { operation: 'create', goal } })
  goal = { ...goal, phase: 'complete', revision: 2 }
  complete()
  complete()
  await settle()
  complete()
  await settle()
  assert.deepEqual(s.played, ['error.m4a', 'success.m4a'])
})

test('the first explicit Goal completion after a final error is not suppressed', async () => {
  const goal = { id: 'goal-1', phase: 'complete', revision: 2 }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  turnEnd(s, 'error')
  await status(s, 'idle')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, ['error.m4a', 'success.m4a'])
})

test('stale idle status delivery cannot play a completion while the Agent is running', async () => {
  const s = setup()
  await status(s, 'running')
  turnEnd(s, 'completed')

  // A preceding idle listener synchronously woke the Agent before this callback
  // received the original idle event.
  s.onAgentStatus({ agent: s.root, status: 'idle' })

  assert.equal(s.root.status, 'running')
  assert.deepEqual(s.played, [])

  // The stale edge must not consume the outcome; the real idle edge still does.
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
})

test('stale idle status delivery cannot play Goal success while the Agent is running', async () => {
  const goal = { id: 'goal-1', phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })

  // A preceding idle listener synchronously woke the Agent before this callback
  // received the original idle event.
  s.onAgentStatus({ agent: s.root, status: 'idle' })

  assert.equal(s.root.status, 'running')
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  assert.deepEqual(s.played, ['success.m4a'])
})

test('status and session disposal races cancel stale outcomes', async () => {
  const s = setup()
  await status(s, 'running')
  turnEnd(s, 'completed')
  await status(s, 'running')
  await status(s, 'idle')
  assert.deepEqual(s.played, [])

  await status(s, 'running')
  turnEnd(s, 'completed')
  s.onSessionDisposed(s.rootSession)
  await status(s, 'idle')
  assert.deepEqual(s.played, [])
})

test('waiting cues remain independent and always delegate', async () => {
  const s = setup()
  let calls = 0
  const next = async () => { calls++; return 'ok' }
  assert.equal(await s.onWaiting({ agent: s.root }, next), 'ok')
  assert.equal(await s.onWaiting({ agent: s.child }, next), 'ok')
  assert.equal(await s.onWaiting({}, next), 'ok')
  assert.equal(calls, 3)
  assert.deepEqual(s.played, ['bloom.m4a'])
})


test('blocked turn ending consumes prior Goal completion across duplicate idle deliveries', async () => {
  let goal = { id: 'g1', revision: 1, phase: 'active' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  s.onSessionEvent(s.rootSession, { type: 'turn/start', seq: 1 })
  s.onSessionEvent(s.rootSession, { type: 'turn/end', seq: 2, data: { reason: { kind: 'blocked' } } })
  goal = { id: 'g1', revision: 2, phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal, ref: goal } })

  await status(s, 'idle')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('a Goal completion arriving while a blocked turn is already idle stays a waiting cue', async () => {
  const goal = { id: 'goal-1', revision: 1, phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  turnEnd(s, 'blocked')
  s.root.status = 'idle'
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, [])
  await status(s, 'idle')
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('an ordinary reply does not consume a later explicit Goal completion of the same Goal', async () => {
  let goal = { id: 'goal-1', revision: 1, phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  turnEnd(s, 'completed')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['chime.m4a'])
  goal = { id: 'goal-1', revision: 2, phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, ['chime.m4a', 'success.m4a'])
})

test('a same-revision or unrevisioned explicit completion survives an ordinary reply', async () => {
  for (const revision of [1, undefined]) {
    const goal = revision === undefined
      ? { id: 'goal-1', phase: 'complete' }
      : { id: 'goal-1', revision, phase: 'complete' }
    const s = setup({ getGoal: () => goal })
    await status(s, 'running')
    turnEnd(s, 'completed')
    await status(s, 'idle')
    assert.deepEqual(s.played, ['chime.m4a'], String(revision))
    s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
    await settle()
    assert.deepEqual(s.played, ['chime.m4a', 'success.m4a'], String(revision))
  }
})

test('an anonymous Goal reports its first block and completion without undefined matches', async () => {
  let goal
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  turnEnd(s, 'error')
  // A competing anonymous completion during the error is suppressed once.
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { phase: 'complete' } } })
  await status(s, 'idle')
  assert.deepEqual(s.played, ['error.m4a'])

  const blocked = { phase: 'blocked' }
  goal = blocked
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: blocked } })
  assert.deepEqual(s.played, ['error.m4a', 'bloom.m4a'])

  const completed = { phase: 'complete' }
  goal = completed
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: completed } })
  await settle()
  assert.deepEqual(s.played, ['error.m4a', 'bloom.m4a', 'success.m4a'])
})

test('an anonymous Goal completion redelivered as the same object sounds once', async () => {
  const goal = { phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})

test('an unrevisioned Goal is not permanently suppressed after a competing error', async () => {
  let goal = { id: 'goal-1', phase: 'active' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  goal = { id: 'goal-1', phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  turnEnd(s, 'error')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['error.m4a'])

  goal = { id: 'goal-1', phase: 'active' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'edit', goal } })
  goal = { id: 'goal-1', phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await settle()
  assert.deepEqual(s.played, ['error.m4a', 'success.m4a'])
})

test('a new turn clears a suppressed unrevisioned Goal completion', async () => {
  let goal = { id: 'goal-1', phase: 'active' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  goal = { id: 'goal-1', phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  turnEnd(s, 'error')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['error.m4a'])

  await status(s, 'running')
  s.onSessionEvent(s.rootSession, event('turn/start', { turn: 2 }))
  s.onSessionEvent(s.rootSession, event('turn/end', { turn: 2, reason: { kind: 'completed' } }))
  goal = { id: 'goal-1', phase: 'complete' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await status(s, 'idle')
  assert.deepEqual(s.played, ['error.m4a', 'success.m4a'])
})

test('a blocked turn ending suppresses a competing Goal completion redelivery', async () => {
  const goal = { id: 'goal-1', revision: 1, phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  turnEnd(s, 'blocked')
  await status(s, 'idle')
  assert.deepEqual(s.played, ['bloom.m4a'])

  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { ...goal } } })
  await settle()
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('a Goal completion consumed by a waiting cue stays silent when redelivered', async () => {
  const goal = { id: 'goal-1', revision: 1, phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  await status(s, 'running')
  turnEnd(s, 'blocked')
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
  await status(s, 'idle')
  assert.deepEqual(s.played, ['bloom.m4a'])

  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { ...goal } } })
  await settle()
  assert.deepEqual(s.played, ['bloom.m4a'])
})

test('an unrevisioned Goal announces again after leaving blocked and re-blocking', () => {
  let goal = { id: 'goal-1', phase: 'blocked' }
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { ...goal } } })
  assert.deepEqual(s.played, ['bloom.m4a'])

  goal = { id: 'goal-1', phase: 'active' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'resume', goal } })
  goal = { id: 'goal-1', phase: 'blocked' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal } })
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('an unrevisioned blocked Goal can re-announce in a new turn', () => {
  const goal = { id: 'goal-1', phase: 'blocked' }
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal } })
  assert.deepEqual(s.played, ['bloom.m4a'])

  s.onSessionEvent(s.rootSession, event('turn/start', { turn: 2 }))
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { ...goal } } })
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('an anonymous Goal block does not clobber dedup for an existing blocked Goal', () => {
  const blocked = { id: 'goal-1', revision: 2, phase: 'blocked' }
  const s = setup({ getGoal: () => blocked })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: blocked } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { phase: 'blocked' } } })
  s.onGoalChanged({ agent: s.root, change: { operation: 'block', goal: { ...blocked } } })
  assert.deepEqual(s.played, ['bloom.m4a', 'bloom.m4a'])
})

test('aborted and max-tokens turn endings suppress redelivery of a competing Goal completion', async () => {
  for (const kind of ['aborted', 'max-tokens']) {
    const goal = { id: 'goal-1', revision: 1, phase: 'complete' }
    const s = setup({ getGoal: () => goal })
    await status(s, 'running')
    s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal } })
    turnEnd(s, kind)
    await status(s, 'idle')
    s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { ...goal } } })
    await settle()
    assert.deepEqual(s.played, [], kind)
  }
})

test('an unrelated Goal change does not replay a reported completion', async () => {
  const completed = { id: 'goal-1', revision: 1, phase: 'complete' }
  let goal = completed
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: completed } })
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])

  goal = { id: 'goal-2', revision: 1, phase: 'active' }
  s.onGoalChanged({ agent: s.root, change: { operation: 'edit', goal } })
  await settle()

  goal = completed
  s.onGoalChanged({ agent: s.root, change: { operation: 'complete', goal: { ...completed } } })
  await settle()
  assert.deepEqual(s.played, ['success.m4a'], 'a redelivered completion must stay deduplicated')
})

test('an identity-free change ref still announces a present anonymous Goal completion', async () => {
  const goal = { phase: 'complete' }
  const s = setup({ getGoal: () => goal })
  s.onGoalChanged({
    agent: s.root,
    change: { operation: 'complete', ref: { id: undefined, revision: undefined }, goal },
  })
  await settle()
  assert.deepEqual(s.played, ['success.m4a'])
})
