import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CUE_ASSETS,
  assetForCue,
  cueForTurnEnd,
  goalRefForPending,
  nextCueOnAgentStatus,
  nextCueOnGoalChange,
  nextCueOnTurnEnd,
  resolveSuccessCandidate,
  shouldSuppressOrdinaryCompletion,
} from '../src/logic.js'

test('completed, error, and blocked turns produce semantic cues', () => {
  assert.equal(cueForTurnEnd({ kind: 'completed' }), 'complete')
  assert.equal(cueForTurnEnd({ kind: 'error' }), 'error')
  assert.equal(cueForTurnEnd({ kind: 'blocked' }), 'waiting')
  for (const reason of [{ kind: 'aborted' }, { kind: 'max-tokens' }, undefined]) {
    assert.equal(cueForTurnEnd(reason), undefined)
  }
})

test('ordinary, explicit Goal, loading, failure, and waiting cues resolve from one table', () => {
  assert.equal(assetForCue('loading'), 'loading.m4a')
  assert.equal(assetForCue('complete'), 'chime.m4a')
  assert.equal(assetForCue('goal-complete'), 'success.m4a')
  assert.equal(assetForCue('error'), 'error.m4a')
  assert.equal(assetForCue('waiting'), 'bloom.m4a')
  assert.equal(assetForCue('submit'), undefined)
  assert.equal(assetForCue('toString'), undefined)
  assert.deepEqual(Object.values(CUE_ASSETS).sort(), [
    'bloom.m4a',
    'chime.m4a',
    'error.m4a',
    'loading.m4a',
    'success.m4a',
  ])
})

test('pure state transitions suppress competing goal completion on error without mutating inputs', () => {
  const goal1 = { id: 'g1', revision: 1, phase: 'complete' }
  const goal2 = { id: 'g1', revision: 2, phase: 'complete' }
  const initial = Object.freeze({ kind: 'none' })

  const blocked = nextCueOnGoalChange(initial, {
    operation: 'block',
    goal: { id: 'g1', revision: 1, phase: 'blocked' },
  }, {
    agentStatus: 'running',
    reportedGoal: undefined,
    suppressedCompletion: undefined,
    blockedGoal: undefined,
  })
  assert.equal(blocked.immediateCue, 'waiting')
  assert.deepEqual(blocked.blockedGoal, { id: 'g1', revision: 1 })

  const afterGoal1 = nextCueOnGoalChange(initial, { operation: 'complete', goal: goal1 }, {
    agentStatus: 'running',
    reportedGoal: undefined,
    suppressedCompletion: undefined,
    blockedGoal: blocked.blockedGoal,
  })
  assert.deepEqual(afterGoal1.pending, { kind: 'goal-complete', ref: goal1 })
  assert.equal(afterGoal1.blockedGoal, undefined)
  assert.equal(goalRefForPending(afterGoal1.pending), goal1)

  const afterError = nextCueOnTurnEnd(afterGoal1.pending, { kind: 'error' }, {
    observerStatus: 'idle',
    agentStatus: 'running',
  })
  assert.deepEqual(afterError.pending, { kind: 'error' })
  assert.deepEqual(afterError.suppressedCompletion, goal1)

  const onIdle = nextCueOnAgentStatus(afterError.pending, 'idle')
  assert.deepEqual(onIdle, {
    pending: { kind: 'none' },
    incrementGeneration: true,
    suppressedCompletion: undefined,
    checkSuccess: false,
    cue: 'error',
  })

  const suppressedRepeat = nextCueOnGoalChange(onIdle.pending, { operation: 'complete', goal: goal1 }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: afterError.suppressedCompletion,
  })
  assert.equal(suppressedRepeat.checkSuccess, false)

  const newerRevision = nextCueOnGoalChange(onIdle.pending, { operation: 'complete', goal: goal2 }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: afterError.suppressedCompletion,
  })
  assert.equal(newerRevision.checkSuccess, true)
  assert.deepEqual(resolveSuccessCandidate(newerRevision.pending, goal2), {
    asset: 'success.m4a',
    goalId: 'g1',
    goalRevision: 2,
    goalPhase: 'complete',
  })
})

test('blocked, aborted, and max-tokens turn endings suppress their competing Goal completion', () => {
  const goal = { id: 'g1', revision: 2, phase: 'complete' }
  const blocked = nextCueOnTurnEnd({ kind: 'goal-complete', ref: goal }, { kind: 'blocked' }, {
    observerStatus: 'idle',
    agentStatus: 'running',
  })
  assert.deepEqual(blocked.pending, { kind: 'waiting' })
  assert.deepEqual(blocked.suppressedCompletion, goal)
  assert.equal(blocked.checkSuccess, false)

  for (const kind of ['aborted', 'max-tokens']) {
    const ended = nextCueOnTurnEnd({ kind: 'goal-complete', ref: goal }, { kind }, {
      observerStatus: 'idle',
      agentStatus: 'running',
    })
    assert.deepEqual(ended.pending, { kind: 'none' }, kind)
    assert.deepEqual(ended.suppressedCompletion, goal, kind)
    assert.equal(ended.checkSuccess, false, kind)
  }
})

test('consuming a waiting cue suppresses its competing Goal completion and increments generation', () => {
  const goal = { id: 'g1', revision: 2, phase: 'complete' }
  const consumed = nextCueOnAgentStatus({ kind: 'waiting', goalCompletion: goal }, 'idle')
  assert.deepEqual(consumed.pending, { kind: 'none' })
  assert.equal(consumed.incrementGeneration, true)
  assert.equal(consumed.checkSuccess, false)
  assert.equal(consumed.cue, 'waiting')
  assert.deepEqual(consumed.suppressedCompletion, goal)
})

test('a non-complete change of a waiting Goal clears its stale completion reference', () => {
  const goalCompletion = { id: 'g1', revision: 1 }
  const waiting = { kind: 'waiting', goalCompletion }

  const changed = nextCueOnGoalChange(waiting, { operation: 'edit', goal: { id: 'g1', revision: 2, phase: 'active' } })
  assert.deepEqual(changed.pending, { kind: 'waiting' })
  const idle = nextCueOnAgentStatus(changed.pending, 'idle')
  assert.deepEqual(idle.pending, { kind: 'none' })
  assert.equal(idle.suppressedCompletion, undefined)
  assert.equal(idle.cue, 'waiting')

  const otherGoal = nextCueOnGoalChange(waiting, { operation: 'edit', goal: { id: 'g2', revision: 1, phase: 'active' } })
  assert.deepEqual(otherGoal.pending, waiting, 'an unrelated Goal must not clear the reference')
  const cleared = nextCueOnGoalChange(waiting, { operation: 'clear', ref: { id: undefined, revision: undefined } })
  assert.deepEqual(cleared.pending, { kind: 'waiting' }, 'an identity-free clear drops the stale reference')
})

test('a non-complete change of the suppressed or blocked Goal clears its tracking', () => {
  const goal = { id: 'g1', revision: 2, phase: 'complete' }
  const active = { id: 'g1', revision: 3, phase: 'active' }
  const sameGoal = nextCueOnGoalChange({ kind: 'none' }, { operation: 'edit', goal: active }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: goal,
    blockedGoal: { id: 'g1', revision: 1 },
  })
  assert.equal(sameGoal.suppressedCompletion, undefined)
  assert.equal(sameGoal.blockedGoal, undefined)

  const otherGoal = nextCueOnGoalChange({ kind: 'none' }, { operation: 'edit', goal: { id: 'g2', revision: 1, phase: 'active' } }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: goal,
    blockedGoal: { id: 'g1', revision: 1 },
  })
  assert.deepEqual(otherGoal.suppressedCompletion, goal)
  assert.deepEqual(otherGoal.blockedGoal, { id: 'g1', revision: 1 })

  const unrevisioned = nextCueOnGoalChange({ kind: 'none' }, { operation: 'edit', goal: { id: 'g1', phase: 'active' } }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: { id: 'g1', phase: 'complete' },
    blockedGoal: { id: 'g1', revision: undefined },
  })
  assert.equal(unrevisioned.suppressedCompletion, undefined)
  assert.equal(unrevisioned.blockedGoal, undefined)
})

test('a clear change with an empty ref clears blocked and suppressed Goal tracking', () => {
  const cleared = nextCueOnGoalChange({ kind: 'none' }, {
    operation: 'clear',
    ref: { id: undefined, revision: undefined },
  }, {
    agentStatus: 'idle',
    reportedGoal: { id: 'g1', revision: 1 },
    suppressedCompletion: { id: 'g1', revision: 1 },
    blockedGoal: { id: 'g1', revision: 1 },
  })
  assert.equal(cleared.blockedGoal, undefined)
  assert.equal(cleared.suppressedCompletion, undefined)
  assert.equal(cleared.reportedGoal, undefined)
})


test('only a present unfinished Goal suppresses an ordinary completion', () => {
  assert.equal(shouldSuppressOrdinaryCompletion(null), false)
  assert.equal(shouldSuppressOrdinaryCompletion(undefined), false)
  assert.equal(shouldSuppressOrdinaryCompletion({ phase: 'active' }), true)
  assert.equal(shouldSuppressOrdinaryCompletion({ phase: 'paused' }), true)
  assert.equal(shouldSuppressOrdinaryCompletion({ phase: 'blocked' }), true)
  assert.equal(shouldSuppressOrdinaryCompletion({ phase: 'complete' }), false)
})

test('every transition exposes the unified core fields', () => {
  const transitions = [
    nextCueOnTurnEnd({ kind: 'none' }, { kind: 'error' }, {
      observerStatus: 'idle',
      agentStatus: 'running',
      suppressedCompletion: { id: 'g1', revision: 1 },
    }),
    nextCueOnGoalChange({ kind: 'none' }, { operation: 'edit', goal: { id: 'g1', revision: 1, phase: 'active' } }, {
      agentStatus: 'idle',
      observerStatus: 'idle',
      reportedGoal: undefined,
      suppressedCompletion: { id: 'g1', revision: 1 },
      blockedGoal: undefined,
    }),
    nextCueOnAgentStatus({ kind: 'none' }, 'idle', { suppressedCompletion: { id: 'g1', revision: 1 } }),
  ]
  for (const transition of transitions) {
    assert.equal(typeof transition.incrementGeneration, 'boolean')
    assert.equal(typeof transition.checkSuccess, 'boolean')
    assert.equal(Object.hasOwn(transition, 'suppressedCompletion'), true)
    assert.equal(Object.hasOwn(transition, 'pending'), true)
  }
  assert.deepEqual(transitions[0].suppressedCompletion, { id: 'g1', revision: 1 })
  assert.deepEqual(transitions[2].suppressedCompletion, { id: 'g1', revision: 1 })
})

test('non-object Goal changes leave every tracked outcome untouched', () => {
  const pending = { kind: 'goal-complete', ref: { id: 'g1', revision: 1 } }
  const reportedGoal = { id: 'g1', revision: 1 }
  const suppressedCompletion = { id: 'g1', revision: 2 }
  const blockedGoal = { id: 'g1', revision: 3 }
  for (const change of [null, undefined, 'complete', 42, true]) {
    const next = nextCueOnGoalChange(pending, change, {
      agentStatus: 'idle',
      reportedGoal,
      suppressedCompletion,
      blockedGoal,
    })
    assert.deepEqual(next, {
      pending,
      reportedGoal,
      suppressedCompletion,
      blockedGoal,
      immediateCue: undefined,
      incrementGeneration: false,
      checkSuccess: false,
    }, String(change))
  }
})

test('an unrelated Goal change preserves reported completion identity', () => {
  const reportedGoal = { id: 'g1', revision: 1 }
  const context = { reportedGoal, suppressedCompletion: undefined, blockedGoal: undefined }

  const unrelated = nextCueOnGoalChange({ kind: 'none' }, {
    operation: 'edit',
    goal: { id: 'g2', revision: 1, phase: 'active' },
  }, context)
  assert.equal(unrelated.reportedGoal, reportedGoal, 'an unrelated Goal must not clear reported dedup')

  const sameGoal = nextCueOnGoalChange({ kind: 'none' }, {
    operation: 'edit',
    goal: { id: 'g1', revision: 2, phase: 'active' },
  }, context)
  assert.equal(sameGoal.reportedGoal, undefined)

  const anonymousClear = nextCueOnGoalChange({ kind: 'none' }, {
    operation: 'clear',
    ref: { id: undefined, revision: undefined },
  }, context)
  assert.equal(anonymousClear.reportedGoal, undefined)
})

test('an identity-free change ref defers to the present Goal object', () => {
  const goal = { phase: 'complete' }
  const next = nextCueOnGoalChange({ kind: 'none' }, {
    operation: 'complete',
    ref: { id: undefined, revision: undefined },
    goal,
  }, {
    agentStatus: 'idle',
    reportedGoal: undefined,
    suppressedCompletion: undefined,
    blockedGoal: undefined,
  })
  assert.equal(next.pending.kind, 'goal-complete')
  assert.equal(goalRefForPending(next.pending), goal)
  assert.deepEqual(resolveSuccessCandidate(next.pending, goal), {
    asset: 'success.m4a',
    goalId: undefined,
    goalRevision: undefined,
    goalPhase: 'complete',
  })
})
