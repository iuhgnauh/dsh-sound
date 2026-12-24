/**
 * Native sound cues for DeepSeek Harness.
 *
 * The plugin observes committed turns and Agent lifecycle transitions. Sounds
 * are best-effort and never participate in request or turn control flow.
 */

import { install } from './plugin.js'

export const name = 'sound'
export const inject = ['agents', 'subagents']

/**
 * @param {import('./plugin.js').PluginContext} ctx
 * @returns {void}
 */
export function apply(ctx) {
  install(ctx)
}
