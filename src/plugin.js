/**
 * Internal plugin installation seam. Tests inject a playback factory and
 * controller so the default plugin entry stays a pure production composition.
 */

import { createSoundListeners } from './listeners.js'
import { createPlayer } from './playback.js'

/**
 * @typedef {Object} PluginContext
 * @property {import('./listeners.js').AgentsService} agents
 * @property {import('./listeners.js').SubagentsService} subagents
 * @property {import('./listeners.js').Logger} [logger]
 * @property {(key: string) => unknown} [get]
 * @property {(event: string, listener: (...args: never[]) => unknown, options?: Record<string, unknown>) => unknown} on
 * @property {(effect: () => () => void, label?: string) => unknown} effect
 */

/**
 * @typedef {Object} InstallDependencies
 * @property {(options: { signal: AbortSignal, logger?: import('./listeners.js').Logger }) => (asset: string) => void} [createPlayback]
 * @property {{ signal: AbortSignal, abort: () => void }} [controller]
 */

/**
 * @param {PluginContext} ctx
 * @param {InstallDependencies} [dependencies]
 * @returns {void}
 */
export function install(ctx, { createPlayback = createPlayer, controller = new AbortController() } = {}) {
  const playback = controller
  const logger = ctx.logger
  const listeners = createSoundListeners({
    agents: ctx.agents,
    subagents: ctx.subagents,
    getGoals: () => /** @type {import('./listeners.js').GoalsService | null | undefined} */ (ctx.get?.('goals')),
    play: createPlayback({ signal: playback.signal, logger }),
    logger,
  })
  ctx.on('agent/inbox/inserted', listeners.onInboxInserted, { global: true })
  ctx.on('agent/status', listeners.onAgentStatus, { global: true })
  ctx.on('goal/changed', listeners.onGoalChanged, { global: true })
  ctx.on('session/event', listeners.onSessionEvent, { global: true })
  ctx.on('session/disposed', listeners.onSessionDisposed, { global: true })
  ctx.on('agent/disposed', listeners.onAgentDisposed, { global: true })
  ctx.on('user-questions/request', listeners.onWaiting, { global: true, prepend: true })
  ctx.on('approval/request', listeners.onWaiting, { global: true, prepend: true })
  ctx.effect(() => () => {
    listeners.dispose()
    playback.abort()
  }, 'sound: lifecycle')
}
