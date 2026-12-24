import assert from 'node:assert/strict'

import { createSoundListeners } from '../src/listeners.js'

export const settle = () => new Promise((resolve) => setImmediate(resolve))

export function createHarness(options = {}) {
  const initialStatus = options.initialStatus ?? 'idle'
  const root = { id: 'root', status: initialStatus }
  const child = { id: 'child', status: initialStatus }
  const session = { id: root.id }
  const childSession = { id: child.id }
  const played = []
  const waits = []
  let goal = options.goal
  let liveRoot = root

  const agents = {
    get: (id) => {
      if (id === liveRoot.id) return liveRoot
      if (id === child.id) return child
      return undefined
    },
  }
  const subagents = {
    rootOf: (agent) => agent === child ? liveRoot : agent,
    waitForTreeWork: options.waitForTreeWork ?? (options.gated
      ? (agent) => {
          assert.equal(agent, root)
          const gate = Promise.withResolvers()
          waits.push(gate)
          return gate.promise
        }
      : async () => false),
  }
  const goals = { get: options.getGoal ?? (() => goal) }
  const listeners = createSoundListeners({
    agents,
    subagents,
    getGoals: () => options.goals === false ? undefined : goals,
    play: (asset) => played.push(asset),
  })

  return {
    ...listeners,
    root,
    child,
    session,
    rootSession: session,
    childSession,
    played,
    waits,
    agents,
    subagents,
    goals,
    setGoal: (next) => { goal = next },
    replaceRoot: () => { liveRoot = { ...root } },
  }
}
