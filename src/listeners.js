/**
 * Listener state machine for native sound cues. The plugin entry only wires
 * these handlers; all session ownership, deduplication, and tree waiting live
 * here so they can be tested without a Host.
 */

import {
  assetForCue,
  nextCueOnAgentStatus,
  nextCueOnGoalChange,
  nextCueOnTurnEnd,
  resolveSuccessCandidate,
  shouldSuppressOrdinaryCompletion,
} from './logic.js'

// Both request identities and inbound rpcIds share one bounded FIFO policy.
const DEDUP_LIMIT = 512

/**
 * @typedef {import('./logic.js').Goal} Goal
 * @typedef {import('./logic.js').GoalRef} GoalRef
 * @typedef {import('./logic.js').PendingState} PendingState
 * @typedef {import('./logic.js').SuccessCandidate} SuccessCandidate
 * @typedef {import('./logic.js').Transition} Transition
 */

/**
 * @typedef {Object} Logger
 * @property {(message: string, error?: unknown) => void} [debug]
 */

/**
 * @typedef {Object} Agent
 * @property {string} id
 * @property {string} [status]
 * @property {object | undefined} [session]
 */

/**
 * @typedef {Object} AgentsService
 * @property {(id: string) => Agent | undefined} get
 */

/**
 * @typedef {Object} SubagentsService
 * @property {(agent: Agent) => Agent | undefined} rootOf
 * @property {(agent: Agent) => Promise<boolean>} [waitForTreeWork]
 */

/**
 * @typedef {Object} GoalsService
 * @property {(agent: Agent) => Goal | null | undefined} get
 */

/**
 * @typedef {Object} DedupState
 * @property {Set<string>} calls
 * @property {Set<string>} inboxRpcIds
 * @property {WeakSet<object>} requests
 * @property {WeakSet<object>} endEvents
 * @property {number | undefined} lastEndSeq
 * @property {number | undefined} lastEndTurn
 * @property {GoalRef | undefined} blockedGoal
 * @property {GoalRef | undefined} reportedGoal
 * @property {GoalRef | undefined} suppressedCompletion
 */

/**
 * @typedef {Object} ObserverState
 * @property {'idle' | 'verifying'} status
 * @property {boolean} recheck
 */

/**
 * @typedef {Object} AgentState
 * @property {Agent} agent
 * @property {object | undefined} session
 * @property {number} generation
 * @property {ObserverState} observer
 * @property {PendingState} pending
 * @property {DedupState} dedup
 */

/**
 * @typedef {{ status: 'root', agent: Agent } | { status: 'not-root' | 'error' }} RootLookup
 */

/**
 * @typedef {Object} SessionEvent
 * @property {string} [type]
 * @property {number} [seq]
 * @property {{ turn?: number, reason?: unknown }} [data]
 */

/**
 * @typedef {Object} ListenerDependencies
 * @property {AgentsService} agents
 * @property {SubagentsService} subagents
 * @property {() => GoalsService | null | undefined} getGoals
 * @property {(asset: string) => void} play
 * @property {Logger} [logger]
 */

/**
 * @param {Logger | undefined} logger
 * @param {string} message
 * @param {unknown} error
 */
function debug(logger, message, error) {
  try {
    logger?.debug?.(message, error)
  } catch {
    /* Debug logging is best-effort and must never affect request or turn flow. */
  }
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * Find the first plan-review intent callId in one pass. Requests that already
 * carry an identity never pay for an intermediate questions array.
 * @param {unknown[] | undefined} questions
 * @returns {string | undefined}
 */
function planReviewCallId(questions) {
  if (!Array.isArray(questions)) return undefined
  for (const question of questions) {
    const intent = /** @type {{ intent?: { kind?: unknown, callId?: unknown } } | null | undefined} */ (question)?.intent
    if (intent?.kind === 'plan-review') return nonEmptyString(intent.callId)
  }
  return undefined
}

/**
 * @param {Agent} agent
 * @returns {AgentState}
 */
function createAgentState(agent) {
  return {
    agent,
    session: agent.session,
    generation: 0,
    observer: { status: 'idle', recheck: false },
    pending: { kind: 'none' },
    dedup: {
      calls: new Set(),
      inboxRpcIds: new Set(),
      requests: new WeakSet(),
      endEvents: new WeakSet(),
      lastEndSeq: undefined,
      lastEndTurn: undefined,
      blockedGoal: undefined,
      reportedGoal: undefined,
      suppressedCompletion: undefined,
    },
  }
}

/**
 * @param {SuccessCandidate | undefined} a
 * @param {SuccessCandidate | undefined} b
 * @returns {boolean}
 */
function sameSuccessCandidate(a, b) {
  if (!a || !b) return false
  return a.asset === b.asset
    && a.goalId === b.goalId
    && a.goalRevision === b.goalRevision
    && a.goalPhase === b.goalPhase
}

/**
 * @param {AgentState} state
 * @param {object | null | undefined} session
 * @returns {boolean}
 */
function ownsSession(state, session) {
  return (state.agent.session ?? state.session) === session
}

/**
 * @param {AgentState} state
 */
function invalidateOutcome(state) {
  state.generation++
  state.pending = { kind: 'none' }
}

/**
 * @param {AgentState} state
 */
function recordTurnStart(state) {
  state.dedup.calls.clear()
  state.dedup.suppressedCompletion = undefined
  if (state.dedup.blockedGoal?.revision === undefined) state.dedup.blockedGoal = undefined
  invalidateOutcome(state)
}

/**
 * Committed positions are monotonic; old redelivery must not revive a cue.
 * @param {DedupState} dedup
 * @param {SessionEvent} event
 * @returns {boolean}
 */
function recordCommittedTurnEnd(dedup, event) {
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) {
    if (dedup.lastEndSeq !== undefined && event.seq <= dedup.lastEndSeq) return false
    dedup.lastEndSeq = event.seq
    return true
  }
  const turn = event.data?.turn
  if (typeof turn === 'number' && Number.isFinite(turn)) {
    if (dedup.lastEndTurn !== undefined && turn <= dedup.lastEndTurn) return false
    dedup.lastEndTurn = turn
    return true
  }
  if (dedup.endEvents.has(event)) return false
  dedup.endEvents.add(event)
  return true
}

/**
 * Bound a FIFO cache so a long session cannot grow it without limit.
 * @template T
 * @param {Set<T>} set
 * @param {T} value
 * @param {number} limit
 */
function rememberBounded(set, value, limit) {
  if (set.size >= limit) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(value)
}

/**
 * Apply the common fields every transition carries. Suppression is an exact
 * value rather than a patch so callers cannot overwrite it inconsistently.
 * @param {AgentState} state
 * @param {Transition} next
 */
function applyTransition(state, next) {
  if (next.incrementGeneration) state.generation++
  state.pending = next.pending
  state.dedup.suppressedCompletion = next.suppressedCompletion
}

/**
 * Session and agent ownership checks share one state map. Keeping them together
 * prevents stale same-id sessions from rebinding a live root.
 * @param {Object} options
 * @param {AgentsService} options.agents
 * @param {SubagentsService} options.subagents
 * @param {Map<string, AgentState>} options.turns
 * @param {WeakSet<object>} options.disposedSessions
 * @param {WeakMap<object, Agent>} options.sessionAgents
 * @param {() => boolean} options.isDisposed
 * @param {Logger | undefined} options.logger
 */
function createOwnership({ agents, subagents, turns, disposedSessions, sessionAgents, isDisposed, logger }) {
  /**
   * @param {Agent} agent
   * @returns {AgentState}
   */
  const stateFor = (agent) => {
    let state = turns.get(agent.id)
    if (!state || state.agent !== agent || (agent.session !== undefined && agent.session !== state.session)) {
      state = createAgentState(agent)
      turns.set(agent.id, state)
    }
    return state
  }

  /**
   * @param {Agent} agent
   * @param {AgentState} state
   * @returns {boolean}
   */
  const currentState = (agent, state) => turns.get(agent.id) === state
    && (agent.session === undefined || agent.session === state.session)

  /**
   * @param {Agent | null | undefined} agent
   * @returns {'root' | 'not-root' | 'error'}
   */
  const classifyAgent = (agent) => {
    if (isDisposed() || !agent) return 'not-root'
    if (agent.session !== undefined && disposedSessions.has(agent.session)) return 'not-root'
    try {
      return agents.get(agent.id) === agent && subagents.rootOf(agent) === agent ? 'root' : 'not-root'
    } catch (error) {
      debug(logger, 'sound: root classification failed', error)
      return 'error'
    }
  }

  /**
   * @param {Agent | null | undefined} agent
   * @returns {boolean}
   */
  const isRoot = (agent) => classifyAgent(agent) === 'root'

  /**
   * @param {{ id?: string } | null | undefined} session
   * @returns {RootLookup}
   */
  const lookupRootForSession = (session) => {
    if (isDisposed() || session?.id === undefined) return { status: 'not-root' }
    let agent
    try {
      agent = agents.get(session.id)
    } catch (error) {
      debug(logger, 'sound: session owner lookup failed', error)
      return { status: 'error' }
    }
    const status = classifyAgent(agent)
    if (status === 'root') return agent !== undefined ? { status: 'root', agent } : { status: 'not-root' }
    return { status }
  }

  /**
   * A session disposal may only clear state that either belongs to this exact
   * session object or has no session binding yet. A state already rebound to a
   * newer session, or proven to belong to another root, stays untouched.
   * @param {{ id?: string } | null | undefined} session
   */
  const disposeSession = (session) => {
    const sessionId = session?.id
    if (sessionId === undefined) return
    const isSessionObject = session !== null && typeof session === 'object'
    if (isSessionObject) disposedSessions.add(session)
    const state = turns.get(sessionId)
    if (!state) return
    if (isSessionObject) {
      const bound = sessionAgents.get(session)
      if (bound !== undefined && bound !== state.agent) return
    }
    const agentSession = state.agent.session
    if (agentSession !== undefined && agentSession !== session) return
    const classification = classifyAgent(state.agent)
    if (classification === 'error') return
    if (classification === 'not-root' || state.session === undefined || ownsSession(state, session)) {
      turns.delete(sessionId)
    }
  }

  /**
   * @param {{ agent?: Agent } | null | undefined} payload
   */
  const disposeAgent = (payload) => {
    const agent = payload?.agent
    if (agent && turns.get(agent.id)?.agent === agent) turns.delete(agent.id)
  }

  return { stateFor, currentState, classifyAgent, isRoot, lookupRootForSession, disposeSession, disposeAgent }
}

/**
 * The detached success observer joins one tree wait at a time, rechecks Goals
 * after settlement, and never announces from stale work.
 * @param {Object} options
 * @param {SubagentsService} options.subagents
 * @param {() => GoalsService | null | undefined} options.getGoals
 * @param {(asset: string) => void} options.safePlay
 * @param {ReturnType<typeof createOwnership>} options.ownership
 * @param {Logger | undefined} options.logger
 */
function createSuccessObserver({ subagents, getGoals, safePlay, ownership, logger }) {
  /**
   * @param {Agent} agent
   * @param {AgentState} state
   * @returns {SuccessCandidate | undefined}
   */
  const successCandidate = (agent, state) => {
    const pending = state.pending
    if (pending.kind !== 'complete' && pending.kind !== 'goal-complete') return undefined
    let goal
    try {
      const goals = getGoals()
      if (!goals || typeof goals.get !== 'function') {
        // A missing optional service consumes the tentative outcome too; a
        // late mount must not revive a cue that is no longer current.
        invalidateOutcome(state)
        return undefined
      }
      goal = goals.get(agent)
    } catch (error) {
      debug(logger, 'sound: Goal read failed', error)
      // Invariant: a failed Goal read always consumes the tentative outcome.
      // Pre-wait and post-wait checks must agree, otherwise a stale cue can
      // survive recovery and play after the Goal state changed.
      invalidateOutcome(state)
      return undefined
    }
    // Suppression consumes this turn's ordinary completion; a later clear must
    // not turn it back into a cue. Null means "no Goal", never suppression.
    if (pending.kind === 'complete' && shouldSuppressOrdinaryCompletion(goal)) {
      state.pending = { kind: 'none' }
      return undefined
    }
    return resolveSuccessCandidate(pending, goal)
  }

  /**
   * @param {Agent} agent
   * @returns {Promise<boolean>}
   */
  const awaitTreeWork = async (agent) => {
    const waitForTreeWork = subagents.waitForTreeWork
    if (typeof waitForTreeWork !== 'function') return false
    try {
      // The boolean reports whether work was joined, not completion.
      await waitForTreeWork(agent)
      return true
    } catch (error) {
      debug(logger, 'sound: tree work observation failed', error)
      return false
    }
  }

  /**
   * @param {AgentState} state
   * @param {SuccessCandidate} candidate
   * @param {boolean} available
   * @param {SuccessCandidate | undefined} current
   */
  const finishSuccessCheck = (state, candidate, available, current) => {
    const goalRef = state.pending.kind === 'goal-complete' ? state.pending.ref : undefined
    state.pending = { kind: 'none' }
    if (!available || !sameSuccessCandidate(candidate, current)) return
    if (candidate.asset === assetForCue('goal-complete')) {
      // Keep the original ref so an anonymous Goal's redelivered object can be recognized.
      state.dedup.reportedGoal = goalRef ?? { id: candidate.goalId, revision: candidate.goalRevision }
    }
    if (candidate.asset !== undefined) safePlay(candidate.asset)
  }

  /**
   * @param {Agent} agent
   * @param {AgentState} state
   * @returns {SuccessCandidate | undefined}
   */
  const nextCandidate = (agent, state) => {
    if (state.observer.status !== 'verifying' || !state.observer.recheck) return undefined
    state.observer.recheck = false
    if (!ownership.currentState(agent, state) || !ownership.isRoot(agent) || agent.status !== 'idle') return undefined
    return successCandidate(agent, state)
  }

  /**
   * @param {Agent} agent
   * @param {AgentState} state
   */
  const checkSuccess = (agent, state) => {
    if (state.observer.status === 'verifying') {
      state.observer.recheck = true
      return
    }
    if (!ownership.currentState(agent, state) || !ownership.isRoot(agent) || agent.status !== 'idle') return
    let candidate = successCandidate(agent, state)
    if (!candidate) return
    state.observer = { status: 'verifying', recheck: false }
    // agent/status is emit: this detached observer never holds up the Agent loop.
    void (async () => {
      try {
        while (candidate) {
          const generation = state.generation
          const available = await awaitTreeWork(agent)
          if (!ownership.currentState(agent, state)) return
          if (!ownership.isRoot(agent)) {
            if (state.generation === generation) invalidateOutcome(state)
            return
          }
          // A newer idle/Goal event requests another pass on this same observer.
          if (state.generation !== generation) {
            candidate = nextCandidate(agent, state)
            continue
          }
          if (agent.status !== 'idle') {
            invalidateOutcome(state)
            return
          }
          // A failed join cannot report success, so it must not read Goals again.
          finishSuccessCheck(state, candidate, available, available ? successCandidate(agent, state) : undefined)
          candidate = nextCandidate(agent, state)
        }
      } finally {
        state.observer = { status: 'idle', recheck: false }
      }
    })()
  }

  return { checkSuccess }
}

/**
 * Build event handlers. Success requires an authoritative idle root, a current
 * completion result, and settled progressing work throughout its subagent tree.
 * @param {ListenerDependencies} dependencies
 */
export function createSoundListeners({ agents, subagents, getGoals, play, logger }) {
  /** @type {Map<string, AgentState>} */
  const turns = new Map()
  /** @type {WeakSet<object>} */
  const disposedSessions = new WeakSet()
  /** @type {WeakMap<object, Agent>} */
  const sessionAgents = new WeakMap()
  let disposed = false

  const isDisposed = () => disposed
  const ownership = createOwnership({
    agents,
    subagents,
    turns,
    disposedSessions,
    sessionAgents,
    isDisposed,
    logger,
  })
  const { stateFor, classifyAgent, isRoot, lookupRootForSession, disposeSession, disposeAgent } = ownership

  /**
   * @param {string | undefined} asset
   */
  const safePlay = (asset) => {
    if (asset === undefined) return
    try {
      play(asset)
    } catch (error) {
      // Playback is best-effort and must not affect agent requests or turns.
      debug(logger, 'sound: playback failed', error)
    }
  }

  const observer = createSuccessObserver({ subagents, getGoals, safePlay, ownership, logger })

  /**
   * @param {{ agent?: Agent, message?: { source?: { kind?: unknown, rpcId?: unknown } } } | null | undefined} payload
   */
  const onInboxInserted = (payload) => {
    const agent = payload?.agent
    const message = payload?.message
    const rpcId = nonEmptyString(message?.source?.rpcId)
    if (!agent || !isRoot(agent) || message?.source?.kind !== 'user' || rpcId === undefined) return
    const state = stateFor(agent)
    if (state.dedup.inboxRpcIds.has(rpcId)) return
    rememberBounded(state.dedup.inboxRpcIds, rpcId, DEDUP_LIMIT)
    safePlay(assetForCue('loading'))
  }

  /**
   * @param {{ id?: string } | null | undefined} session
   * @param {SessionEvent | null | undefined} event
   */
  const onSessionEvent = (session, event) => {
    if (event?.type !== 'turn/start' && event?.type !== 'turn/end') return
    const isSessionObject = session !== null && typeof session === 'object'
    // A disposed session's queued event is stale even if its id was reused.
    if (isSessionObject && disposedSessions.has(session)) return

    const sessionId = session?.id
    const lookup = lookupRootForSession(session)
    if (lookup.status !== 'root') {
      if (sessionId === undefined) return
      const state = turns.get(sessionId)
      if (!state || !ownsSession(state, session)) return
      if (lookup.status === 'not-root') turns.delete(sessionId)
      else if (event.type === 'turn/start') recordTurnStart(state)
      // A transient lookup failure cannot prove the end is stale. Invalidate the
      // old outcome so recovery does not play a cue for an ended turn.
      else invalidateOutcome(state)
      return
    }
    const agent = lookup.agent
    if (isSessionObject) {
      const owner = sessionAgents.get(session)
      if (owner !== undefined && owner !== agent) return
    }
    // The live root's current session is authoritative: a late event from an
    // older session with the same id must not overwrite it or its turn state.
    if (agent.session !== undefined && agent.session !== session) return

    const state = stateFor(agent)
    if (agent.session === undefined && state.session !== undefined && state.session !== session) return
    state.session = session ?? undefined
    if (isSessionObject) sessionAgents.set(session, agent)

    if (event.type === 'turn/start') {
      recordTurnStart(state)
      return
    }

    if (!recordCommittedTurnEnd(state.dedup, event)) return
    const next = nextCueOnTurnEnd(state.pending, event.data?.reason, {
      observerStatus: state.observer.status,
      agentStatus: agent.status ?? '',
      suppressedCompletion: state.dedup.suppressedCompletion,
    })
    applyTransition(state, next)
    if (next.checkSuccess) observer.checkSuccess(agent, state)
  }

  /**
   * @param {{ agent?: Agent, change?: unknown } | null | undefined} payload
   */
  const onGoalChanged = (payload) => {
    const agent = payload?.agent
    const change = payload?.change
    if (!agent || !change || typeof change !== 'object' || !isRoot(agent)) return
    const state = stateFor(agent)
    const next = nextCueOnGoalChange(state.pending, change, {
      agentStatus: agent.status ?? '',
      observerStatus: state.observer.status,
      reportedGoal: state.dedup.reportedGoal,
      suppressedCompletion: state.dedup.suppressedCompletion,
      blockedGoal: state.dedup.blockedGoal,
    })
    state.dedup.reportedGoal = next.reportedGoal
    state.dedup.blockedGoal = next.blockedGoal
    applyTransition(state, next)
    if (next.immediateCue !== undefined) safePlay(assetForCue(next.immediateCue))
    if (next.checkSuccess) observer.checkSuccess(agent, state)
  }

  /**
   * @param {{ agent?: Agent, status?: string } | null | undefined} payload
   */
  const onAgentStatus = (payload) => {
    const agent = payload?.agent
    const status = payload?.status
    const classification = classifyAgent(agent)
    if (classification !== 'root') {
      const state = agent ? turns.get(agent.id) : undefined
      if (state && agent && state.agent === agent) {
        if (classification === 'not-root') turns.delete(agent.id)
        else if (status === 'running' && agent.status === status) invalidateOutcome(state)
      }
      return
    }
    if (!agent || status === undefined || agent.status !== status) return
    const state = stateFor(agent)
    const next = nextCueOnAgentStatus(state.pending, status, {
      suppressedCompletion: state.dedup.suppressedCompletion,
    })
    applyTransition(state, next)
    if (next.cue !== undefined) {
      safePlay(assetForCue(next.cue))
    } else if (next.checkSuccess) {
      observer.checkSuccess(agent, state)
    }
  }

  /**
   * @param {{ agent?: Agent, signal?: AbortSignal, callId?: unknown, wait?: { callId?: unknown }, questions?: unknown[] } | null | undefined} request
   * @param {() => unknown} next
   * @returns {unknown}
   */
  const onWaiting = (request, next) => {
    try {
      const agent = request?.agent
      if (agent && !request.signal?.aborted && isRoot(agent)) {
        const state = stateFor(agent)
        // A present request identity makes the question scan unnecessary.
        const callId = nonEmptyString(request.callId)
          ?? nonEmptyString(request.wait?.callId)
          ?? planReviewCallId(request.questions)
        // A question's local id and a shared turn signal are not request identities.
        if (callId) {
          if (!state.dedup.calls.has(callId)) {
            rememberBounded(state.dedup.calls, callId, DEDUP_LIMIT)
            safePlay(assetForCue('waiting'))
          }
        } else if (!state.dedup.requests.has(request)) {
          state.dedup.requests.add(request)
          safePlay(assetForCue('waiting'))
        }
      }
    } catch (error) {
      // An attention cue is best-effort; delegation must always run.
      debug(logger, 'sound: attention cue failed', error)
    }
    return next()
  }

  return {
    onInboxInserted,
    onSessionEvent,
    onAgentStatus,
    onGoalChanged,
    onWaiting,
    onSessionDisposed: disposeSession,
    onAgentDisposed: disposeAgent,
    dispose: () => {
      disposed = true
      turns.clear()
    },
  }
}
