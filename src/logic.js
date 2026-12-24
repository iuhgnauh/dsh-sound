/** Pure semantic cue decisions and state transitions for the native sound plugin. */

export const CUE_ASSETS = Object.freeze({
  loading: 'loading.m4a',
  complete: 'chime.m4a',
  'goal-complete': 'success.m4a',
  error: 'error.m4a',
  waiting: 'bloom.m4a',
})

/**
 * @typedef {Object} GoalRef
 * @property {string | undefined} [id]
 * @property {number | undefined} [revision]
 */

/**
 * @typedef {Object} Goal
 * @property {string} [id]
 * @property {number} [revision]
 * @property {string} phase
 * @property {string} [activation]
 */

/** @typedef {{ kind: 'none' }} PendingNone */
/** @typedef {{ kind: 'complete' }} PendingComplete */
/** @typedef {{ kind: 'goal-complete', ref: GoalRef }} PendingGoalComplete */
/** @typedef {{ kind: 'waiting', goalCompletion?: GoalRef }} PendingWaiting */
/** @typedef {{ kind: 'error' }} PendingError */

/**
 * The only pending shapes the listener state machine may hold. Keeping this a
 * closed union makes illegal combinations unrepresentable.
 * @typedef {PendingNone | PendingComplete | PendingGoalComplete | PendingWaiting | PendingError} PendingState
 */

/**
 * Every transition returns the same core fields. `suppressedCompletion` is the
 * exact next value, not a patch: undefined clears the suppression cache.
 * @typedef {Object} Transition
 * @property {PendingState} pending
 * @property {boolean} incrementGeneration
 * @property {GoalRef | undefined} suppressedCompletion
 * @property {boolean} checkSuccess
 */

/**
 * @typedef {Transition & {
 *   reportedGoal: GoalRef | undefined,
 *   blockedGoal: GoalRef | undefined,
 *   immediateCue: string | undefined,
 * }} GoalTransition
 */

/**
 * @typedef {Transition & {
 *   cue?: string,
 * }} AgentStatusTransition
 */

/**
 * @typedef {Object} TurnEndContext
 * @property {'idle' | 'verifying'} [observerStatus]
 * @property {string} [agentStatus]
 * @property {GoalRef | undefined} [suppressedCompletion]
 */

/**
 * @typedef {Object} GoalChangeContext
 * @property {string} [agentStatus]
 * @property {'idle' | 'verifying'} [observerStatus]
 * @property {GoalRef | undefined} [reportedGoal]
 * @property {GoalRef | undefined} [suppressedCompletion]
 * @property {GoalRef | undefined} [blockedGoal]
 */

/**
 * Map a final turn result; cancellation and token limits stay silent.
 * @param {unknown} reason
 * @returns {string | undefined}
 */
export function cueForTurnEnd(reason) {
  const kind = reason !== null && typeof reason === 'object' ? /** @type {{ kind?: unknown }} */ (reason).kind : undefined
  if (kind === 'completed') return 'complete'
  if (kind === 'error') return 'error'
  if (kind === 'blocked') return 'waiting'
  return undefined
}

/**
 * Choose an asset by meaning, never by execution duration.
 * @param {string} cue
 * @returns {string | undefined}
 */
export function assetForCue(cue) {
  return Object.hasOwn(CUE_ASSETS, cue) ? CUE_ASSETS[/** @type {keyof typeof CUE_ASSETS} */ (cue)] : undefined
}

/**
 * Ordinary completion is suppressed only by a present, unfinished Goal. A null
 * Goal response means "no Goal" and must never consume the completion cue.
 * @param {Goal | null | undefined} goal
 * @returns {boolean}
 */
export function shouldSuppressOrdinaryCompletion(goal) {
  return goal != null && goal.phase !== 'complete'
}

/**
 * @param {GoalRef | null | undefined} ref
 * @param {GoalRef | null | undefined} other
 * @returns {boolean}
 */
function sameGoalRef(ref, other) {
  if (!ref || !other) return false
  // Anonymous refs have no identity beyond the object itself; two different
  // undefined ids must not compare equal.
  if (ref === other) return true
  if (ref.id === undefined || other.id === undefined) return false
  return ref.id === other.id && ref.revision === other.revision
}

/**
 * Compare Goal identity only, ignoring revisions and the absent-id case.
 * @param {GoalRef | null | undefined} ref
 * @param {GoalRef | null | undefined} other
 * @returns {boolean}
 */
function sameGoalIdentity(ref, other) {
  if (!ref || !other) return false
  if (ref.id === undefined || other.id === undefined) return ref === other
  return ref.id === other.id
}

/**
 * @param {PendingState} pending
 * @returns {GoalRef | undefined}
 */
export function goalRefForPending(pending) {
  if (pending.kind === 'goal-complete') return pending.ref
  if (pending.kind === 'waiting') return pending.goalCompletion
  return undefined
}

/**
 * @param {PendingState} pending
 * @param {unknown} reason
 * @param {TurnEndContext} [context]
 * @returns {Transition}
 */
export function nextCueOnTurnEnd(pending, reason, { observerStatus = 'idle', agentStatus = '', suppressedCompletion } = {}) {
  const cue = cueForTurnEnd(reason)
  const prevGoal = goalRefForPending(pending)
  const suppressed = prevGoal ?? suppressedCompletion

  if (cue === 'error') {
    return {
      pending: { kind: 'error' },
      incrementGeneration: true,
      suppressedCompletion: suppressed,
      checkSuccess: false,
    }
  }
  if (cue === 'waiting') {
    // A blocked turn consumes any competing completion; remember it so a
    // redelivered complete change stays silent.
    return {
      pending: { kind: 'waiting' },
      incrementGeneration: true,
      suppressedCompletion: suppressed,
      checkSuccess: false,
    }
  }
  if (cue === 'complete') {
    return {
      pending: prevGoal ? { kind: 'goal-complete', ref: prevGoal } : { kind: 'complete' },
      incrementGeneration: true,
      suppressedCompletion,
      checkSuccess: observerStatus === 'verifying' && agentStatus === 'idle',
    }
  }
  // Aborted and token-limited turns discard any competing completion as well.
  return {
    pending: { kind: 'none' },
    incrementGeneration: true,
    suppressedCompletion: suppressed,
    checkSuccess: false,
  }
}

/**
 * @param {PendingState} pending
 * @param {unknown} change
 * @param {GoalChangeContext} [context]
 * @returns {GoalTransition}
 */
export function nextCueOnGoalChange(
  pending,
  change,
  { agentStatus = '', observerStatus = 'idle', reportedGoal, suppressedCompletion, blockedGoal } = {},
) {
  if (!change || typeof change !== 'object') {
    return {
      pending,
      reportedGoal,
      suppressedCompletion,
      blockedGoal,
      immediateCue: undefined,
      incrementGeneration: false,
      checkSuccess: false,
    }
  }

  const typedChange = /** @type {{ operation?: unknown, goal?: Goal | null, ref?: GoalRef | null }} */ (change)
  // An identity-free ref cannot identify its Goal across objects; a present
  // Goal object is the only reference that can match the service response.
  const changeRef = typedChange.ref?.id === undefined && typedChange.goal != null
    ? typedChange.goal
    : typedChange.ref ?? typedChange.goal ?? undefined
  const operation = typedChange.operation
  const clearWithoutIdentity = operation === 'clear' && (changeRef === undefined || changeRef.id === undefined)
  let immediateCue
  let nextBlockedGoal = blockedGoal

  if (operation === 'block' && typedChange.goal?.phase === 'blocked') {
    if (changeRef?.id === undefined) {
      // Anonymous Goal refs have no identity; announce without clobbering dedup.
      immediateCue = 'waiting'
    } else {
      const blockedRevision = blockedGoal?.revision
      const changeRevision = changeRef.revision
      // Revisions are compared only when present; an unrevisioned redelivery in
      // the same turn must not announce again. This replaces the old -1 sentinel.
      const isNewBlock = blockedGoal?.id !== changeRef.id
        || (changeRevision !== undefined && (blockedRevision === undefined || changeRevision > blockedRevision))
      if (isNewBlock) {
        nextBlockedGoal = { id: changeRef.id, revision: changeRevision }
        immediateCue = 'waiting'
      }
    }
  } else if (clearWithoutIdentity || sameGoalIdentity(blockedGoal, changeRef)) {
    nextBlockedGoal = undefined
  }

  if (operation !== 'complete' || typedChange.goal?.phase !== 'complete') {
    const suppressOrdinary = pending.kind === 'complete' && shouldSuppressOrdinaryCompletion(typedChange.goal ?? null)
    // A waiting turn keeps its cue, but a non-complete change of the remembered
    // Goal makes that completion stale before idle can suppress a later one.
    const clearWaitingCompletion = pending.kind === 'waiting'
      && pending.goalCompletion !== undefined
      && (clearWithoutIdentity || sameGoalIdentity(pending.goalCompletion, changeRef))
    const nextPending = pending.kind === 'goal-complete' || suppressOrdinary
      ? /** @type {PendingState} */ ({ kind: 'none' })
      : clearWaitingCompletion
        ? /** @type {PendingState} */ ({ kind: 'waiting' })
        : pending
    // A Goal that left complete invalidates its suppressed completion; without
    // this an unrevisioned Goal could stay suppressed across later activations.
    const nextSuppressed = clearWithoutIdentity || sameGoalIdentity(suppressedCompletion, changeRef)
      ? undefined
      : suppressedCompletion
    return {
      pending: nextPending,
      // Keep the reported completion unless this exact Goal changed; clearing it
      // on an unrelated Goal lets a redelivered completion sound again.
      reportedGoal: clearWithoutIdentity || sameGoalIdentity(reportedGoal, changeRef) ? undefined : reportedGoal,
      suppressedCompletion: nextSuppressed,
      blockedGoal: nextBlockedGoal,
      immediateCue,
      incrementGeneration: true,
      // A non-complete Goal change still invalidates an in-flight tree wait, so
      // an ordinary completed turn must be rechecked instead of swallowed.
      checkSuccess: observerStatus === 'verifying' && agentStatus === 'idle' && nextPending.kind === 'complete',
    }
  }

  if (sameGoalRef(reportedGoal, changeRef) || sameGoalRef(suppressedCompletion, changeRef)) {
    return {
      pending,
      reportedGoal,
      suppressedCompletion,
      blockedGoal: nextBlockedGoal,
      immediateCue,
      incrementGeneration: false,
      checkSuccess: false,
    }
  }
  if (pending.kind === 'error') {
    // Only the exact competing completion is suppressed, not later Goal mutations.
    return {
      pending,
      reportedGoal,
      suppressedCompletion: changeRef,
      blockedGoal: nextBlockedGoal,
      immediateCue,
      incrementGeneration: false,
      checkSuccess: false,
    }
  }

  const currentGoal = goalRefForPending(pending)
  const changed = !sameGoalRef(currentGoal, changeRef)
  const nextPending = changed
    ? (pending.kind === 'waiting'
        ? /** @type {PendingState} */ ({ kind: 'waiting', goalCompletion: changeRef })
        : /** @type {PendingState} */ ({ kind: 'goal-complete', ref: changeRef }))
    : pending

  return {
    pending: nextPending,
    reportedGoal,
    suppressedCompletion,
    blockedGoal: nextBlockedGoal,
    immediateCue,
    incrementGeneration: changed,
    checkSuccess: agentStatus === 'idle' && nextPending.kind !== 'waiting',
  }
}

/**
 * @param {PendingState} pending
 * @param {string} status
 * @param {{ suppressedCompletion?: GoalRef }} [context]
 * @returns {AgentStatusTransition}
 */
export function nextCueOnAgentStatus(pending, status, { suppressedCompletion } = {}) {
  if (status === 'running') {
    return {
      pending: { kind: 'none' },
      incrementGeneration: true,
      suppressedCompletion,
      checkSuccess: false,
    }
  }
  if (status !== 'idle') {
    return {
      pending,
      incrementGeneration: false,
      suppressedCompletion,
      checkSuccess: false,
    }
  }
  if (pending.kind === 'error') {
    return {
      pending: { kind: 'none' },
      incrementGeneration: true,
      suppressedCompletion,
      checkSuccess: false,
      cue: 'error',
    }
  }
  if (pending.kind === 'waiting') {
    // Waiting consumes the turn outcome, including any goalCompletion observed before idle,
    // so duplicate idle deliveries remain idempotent. Record the competing completion
    // so a redelivered complete change cannot play success.
    return {
      pending: { kind: 'none' },
      incrementGeneration: true,
      suppressedCompletion: pending.goalCompletion ?? suppressedCompletion,
      checkSuccess: false,
      cue: 'waiting',
    }
  }
  return {
    pending,
    incrementGeneration: false,
    suppressedCompletion,
    checkSuccess: true,
  }
}

/**
 * @typedef {Object} SuccessCandidate
 * @property {string | undefined} asset
 * @property {string | undefined} [goalId]
 * @property {number | undefined} [goalRevision]
 * @property {string | undefined} [goalPhase]
 */

/**
 * @param {PendingState} pending
 * @param {Goal | null | undefined} goal
 * @returns {SuccessCandidate | undefined}
 */
export function resolveSuccessCandidate(pending, goal) {
  if (pending.kind === 'error' || pending.kind === 'none' || pending.kind === 'waiting') return undefined
  const goalRef = goalRefForPending(pending)

  if (goalRef) {
    if (goal == null || !sameGoalRef(goal, goalRef) || goal.phase !== 'complete') return undefined
    return {
      asset: assetForCue('goal-complete'),
      goalId: goal.id,
      goalRevision: goal.revision,
      goalPhase: goal.phase,
    }
  }
  if (pending.kind !== 'complete' || shouldSuppressOrdinaryCompletion(goal)) return undefined
  return { asset: assetForCue('complete'), goalId: goal?.id, goalPhase: goal?.phase }
}
