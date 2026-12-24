import { spawn } from 'node:child_process'
import { join, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CUE_ASSETS, assetForCue } from './logic.js'

export const LOADING_VOLUME = 0.85
export const DEFAULT_VOLUME = 1

const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url))
const LINUX_PLAYERS = ['pw-play', 'paplay', 'aplay']
/** @type {Set<string>} */
const ALLOWED_ASSETS = new Set(Object.values(CUE_ASSETS))
const MAX_CONCURRENT_PLAYBACK = 4
const PLAYBACK_TIMEOUT_MS = 10_000
const KILL_ESCALATION_MS = 1_000
// Three failed spawns cost a burst of processes; retry support only after a pause.
export const LINUX_FAILURE_COOLDOWN_MS = 60_000
// Windows cold starts pay PowerShell and CLR startup; collapse identical bursts.
export const WINDOWS_REPEAT_COOLDOWN_MS = 250
// Pass the path as data, never as part of the PowerShell program.
const PLAY_WAV = "$ErrorActionPreference = 'Stop'; [System.Media.SoundPlayer]::new($env:DSH_SOUND_FILE).PlaySync()"

/**
 * @typedef {Object} Logger
 * @property {(message: string, error?: unknown) => void} [debug]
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
    /* Debug logging is best-effort and must never affect playback. */
  }
}

/**
 * Play the prompt-accepted loading cue slightly quieter than completion and attention cues.
 * @param {string} asset
 * @param {string} assetPath
 * @returns {string[]}
 */
export function afplayArguments(asset, assetPath) {
  const volume = asset === assetForCue('loading') ? LOADING_VOLUME : DEFAULT_VOLUME
  return ['-v', String(volume), assetPath]
}

/** @type {Record<string, readonly string[]>} */
const ENVIRONMENT_KEYS = {
  darwin: ['PATH', 'HOME', 'TMPDIR'],
  linux: [
    'PATH',
    'HOME',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
    'PULSE_SERVER',
    'PULSE_COOKIE',
    'PULSE_SINK',
    'PIPEWIRE_RUNTIME_DIR',
    'PIPEWIRE_REMOTE',
    'ALSA_CONFIG_PATH',
    'ALSA_CARD',
    'DBUS_SESSION_BUS_ADDRESS',
  ],
  win32: [
    'SystemRoot',
    'SystemDrive',
    'WINDIR',
    'TEMP',
    'TMP',
    'PATHEXT',
    'ComSpec',
    // PowerShell 5.1 and the .NET CLR resolve their profile and runtime paths
    // from these; DSH_SOUND_FILE is injected per playback instead.
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'PATH',
    'ProgramFiles',
  ],
}

/**
 * Only a local drive-letter SystemRoot subdirectory may provide the PowerShell path.
 * @param {string | undefined} systemRoot
 * @returns {string | undefined}
 */
function windowsPowerShellPath(systemRoot) {
  if (typeof systemRoot !== 'string') return undefined
  if (systemRoot.includes('\0') || systemRoot.includes('/')) return undefined
  if (systemRoot.split('\\').includes('..')) return undefined
  const normalized = win32.normalize(systemRoot)
  // Reject UNC, rootless, forward-slash, and bare drive-root paths (e.g. C:\).
  if (!/^[A-Za-z]:\\/.test(systemRoot) || !/^[A-Za-z]:\\[^\\]/.test(normalized)) return undefined
  if (normalized.slice(3).trim().length === 0) return undefined
  return win32.join(normalized, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/**
 * Terminate best-effort; one failing child must not abort wider cleanup. POSIX
 * children are detached into their own process group so wrapper grandchild
 * processes are terminated with the group first.
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals | undefined} signal
 * @param {{ processGroup?: boolean, killProcess?: (pid: number, signal?: NodeJS.Signals) => void, logger?: Logger }} [options]
 */
function killQuietly(child, signal, { processGroup = false, killProcess = process.kill, logger } = {}) {
  if (processGroup && typeof child.pid === 'number' && child.pid > 0) {
    try {
      killProcess(-child.pid, signal)
      return
    } catch (error) {
      debug(logger, 'sound: process-group kill failed, falling back to child', error)
    }
  }
  try {
    child.kill(signal)
  } catch (error) {
    debug(logger, 'sound: child kill failed', error)
  }
}

/**
 * Read one environment key, matching case-insensitively on Windows. A shallow
 * copy of process.env preserves the original key casing, so exact lookup is not
 * reliable there.
 * @param {Record<string, string | undefined> | undefined} source
 * @param {string} key
 * @param {boolean} caseInsensitive
 * @returns {string | undefined}
 */
function environmentValue(source, key, caseInsensitive) {
  if (!source) return undefined
  if (source[key] !== undefined) return source[key]
  if (!caseInsensitive) return undefined
  const normalized = key.toLowerCase()
  for (const candidate of Object.keys(source)) {
    if (candidate.toLowerCase() === normalized) return source[candidate]
  }
  return undefined
}

/**
 * Pass only what a system player needs, never the whole Host environment.
 * @param {string} platform
 * @param {Record<string, string | undefined> | undefined} source
 * @returns {Record<string, string>}
 */
function minimalEnvironment(platform, source) {
  /** @type {Record<string, string>} */
  const env = {}
  for (const key of ENVIRONMENT_KEYS[platform] ?? []) {
    const value = environmentValue(source, key, platform === 'win32')
    if (value !== undefined) env[key] = value
  }
  return env
}

/**
 * @typedef {Object} PlayerOptions
 * @property {string} [platform]
 * @property {Record<string, string | undefined>} [env]
 * @property {string} [systemRoot]
 * @property {typeof spawn} [spawnProcess]
 * @property {AbortSignal} [signal]
 * @property {Logger} [logger]
 * @property {number} [playbackTimeoutMs]
 * @property {number} [killEscalationMs]
 * @property {() => number} [now]
 * @property {number} [linuxCooldownMs]
 * @property {number} [windowsRepeatCooldownMs]
 * @property {string[]} [players]
 * @property {(pid: number, signal?: NodeJS.Signals) => void} [killProcess]
 */

/**
 * @typedef {Object} PlayerState
 * @property {number} cue
 * @property {string | undefined} player
 */

/**
 * Create the best-effort native player. Every spawn is isolated, bounded, and
 * reaped on timeout, abort, or Host shutdown.
 * @param {PlayerOptions} [options]
 * @returns {(asset: unknown) => void}
 */
export function createPlayer({
  platform = process.platform,
  env = process.env,
  systemRoot,
  spawnProcess = spawn,
  signal,
  logger,
  playbackTimeoutMs = PLAYBACK_TIMEOUT_MS,
  killEscalationMs = KILL_ESCALATION_MS,
  now = Date.now,
  linuxCooldownMs = LINUX_FAILURE_COOLDOWN_MS,
  windowsRepeatCooldownMs = WINDOWS_REPEAT_COOLDOWN_MS,
  players = LINUX_PLAYERS,
  killProcess = process.kill,
} = {}) {
  const windows = platform === 'win32'
  const root = systemRoot === undefined ? environmentValue(env, 'SystemRoot', windows) : systemRoot
  const powershell = windows ? windowsPowerShellPath(root) : undefined
  const options = {
    stdio: /** @type {const} */ ('ignore'),
    detached: !windows,
    windowsHide: true,
    env: minimalEnvironment(platform, env),
  }
  // Keep each slot until the child closes, even after requesting termination.
  /** @type {Map<import('node:child_process').ChildProcess, () => void>} */
  const activeChildren = new Map()

  let linuxCue = 0
  /** @type {PlayerState} */
  let preference = { cue: 0, player: undefined }
  /** @type {number | undefined} */
  let linuxBlockedUntil
  /** @type {NodeJS.Timeout | undefined} */
  let linuxCooldownTimer
  /** @type {{ asset: string | undefined, at: number }} */
  let lastWindowsCue = { asset: undefined, at: Number.NEGATIVE_INFINITY }
  /** @type {NodeJS.Timeout | undefined} */
  let windowsRepeatTimer

  const clearLinuxCooldown = () => {
    clearTimeout(linuxCooldownTimer)
    linuxCooldownTimer = undefined
    linuxBlockedUntil = undefined
  }

  const armLinuxCooldown = () => {
    const deadline = now() + linuxCooldownMs
    linuxBlockedUntil = deadline
    clearTimeout(linuxCooldownTimer)
    // A timer releases the cache even when tests or a suspended Host do not
    // advance the injected clock, and when the wall clock moves backwards.
    linuxCooldownTimer = setTimeout(() => {
      linuxCooldownTimer = undefined
      if (linuxBlockedUntil === deadline) linuxBlockedUntil = undefined
    }, linuxCooldownMs)
    linuxCooldownTimer.unref?.()
  }

  const linuxCooldownActive = () => linuxBlockedUntil !== undefined && now() < linuxBlockedUntil

  const killAll = () => {
    clearLinuxCooldown()
    clearTimeout(windowsRepeatTimer)
    windowsRepeatTimer = undefined
    lastWindowsCue = { asset: undefined, at: Number.NEGATIVE_INFINITY }
    for (const terminate of activeChildren.values()) terminate()
  }

  if (signal != null && !signal.aborted) signal.addEventListener('abort', killAll, { once: true })

  /**
   * @param {string} command
   * @param {string[]} args
   * @param {{ stdio: 'ignore', detached: boolean, windowsHide: boolean, env: Record<string, string> }} spawnOptions
   * @param {(code?: number | null, termSignal?: NodeJS.Signals | null) => void} [onClose]
   * @returns {boolean} whether a child actually started
   */
  function start(command, args, spawnOptions, onClose) {
    if (activeChildren.size >= MAX_CONCURRENT_PLAYBACK) return false
    /** @type {import('node:child_process').ChildProcess} */
    let child
    try {
      child = spawnProcess(command, args, spawnOptions)
    } catch (error) {
      debug(logger, 'sound: player spawn failed', error)
      onClose?.()
      return false
    }
    /** @type {NodeJS.Timeout | undefined} */
    let escalation
    let settled = false
    let terminating = false

    const clearEscalation = () => {
      clearTimeout(escalation)
      escalation = undefined
    }

    const scheduleEscalation = () => {
      if (settled) return
      escalation = setTimeout(() => {
        escalation = undefined
        if (!settled) killQuietly(child, 'SIGKILL', { processGroup: !windows, killProcess, logger })
      }, killEscalationMs)
      escalation.unref?.()
    }

    const terminate = () => {
      if (terminating) return
      terminating = true
      clearTimeout(timeout)
      killQuietly(child, 'SIGTERM', { processGroup: !windows, killProcess, logger })
      scheduleEscalation()
    }

    /**
     * @param {number | null} code
     * @param {NodeJS.Signals | null} termSignal
     */
    const settle = (code, termSignal) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      clearEscalation()
      activeChildren.delete(child)
      // An intentional stop says nothing about Linux player support.
      onClose?.(code, terminating ? 'SIGTERM' : termSignal)
    }

    const timeout = setTimeout(terminate, playbackTimeoutMs)
    timeout.unref?.()
    activeChildren.set(child, terminate)

    child.on('error', (error) => {
      debug(logger, 'sound: player spawn failed', error)
      // Failed spawn has no child to account for. Errors after spawn or while
      // killing are not proof that a player has exited.
      if (!terminating && child.pid === undefined) settle(null, null)
    })
    child.once('close', settle)
    child.unref()
    return true
  }

  return (asset) => {
    if (signal?.aborted) return
    if (typeof asset !== 'string' || !ALLOWED_ASSETS.has(asset)) return
    if (platform === 'darwin') {
      start('/usr/bin/afplay', afplayArguments(asset, join(ASSETS, asset)), options)
      return
    }
    if (platform !== 'linux' && !powershell) return

    const wavPath = join(ASSETS, asset.replace(/\.m4a$/, '.wav'))
    if (powershell) {
      const timestamp = now()
      if (windowsRepeatCooldownMs > 0
        && lastWindowsCue.asset === asset
        && timestamp - lastWindowsCue.at < windowsRepeatCooldownMs) return
      const started = start(powershell, ['-NoProfile', '-NonInteractive', '-Command', PLAY_WAV], {
        ...options,
        env: { ...options.env, DSH_SOUND_FILE: wavPath },
      })
      // A playback rejected by the cap must not consume the repeat cooldown.
      if (!started || windowsRepeatCooldownMs <= 0) return
      lastWindowsCue = { asset, at: timestamp }
      clearTimeout(windowsRepeatTimer)
      windowsRepeatTimer = setTimeout(() => {
        windowsRepeatTimer = undefined
        lastWindowsCue = { asset: undefined, at: Number.NEGATIVE_INFINITY }
      }, windowsRepeatCooldownMs)
      windowsRepeatTimer.unref?.()
      return
    }

    if (linuxCooldownActive()) return
    const cue = ++linuxCue
    const preferred = preference.player
    const candidates = preferred && preferred !== players[0]
      ? [preferred, ...players.filter((player) => player !== preferred)]
      : players
    /**
     * @param {number} index
     */
    const tryPlayer = (index) => {
      if (signal?.aborted) return
      const command = candidates[index]
      if (!command) return
      start(command, [wavPath], options, (code, termSignal) => {
        // A terminated child or Host shutdown says nothing about player support.
        if (termSignal || signal?.aborted) return
        // Older overlapping cues can finish after a newer cue changed the preference.
        if (cue >= preference.cue && (code === 0 || command === preference.player)) {
          preference = { cue, player: code === 0 ? command : undefined }
        }
        if (code !== 0) {
          if (index + 1 < candidates.length) {
            // A concurrent cue may have armed the cooldown after this cue began;
            // a fallback spawn now would only repeat a known-dead player.
            if (linuxCooldownActive()) return
            tryPlayer(index + 1)
            return
          }
          // Every player failed on its own; skip the doomed spawn burst until
          // the cooldown expires or the Host restarts.
          armLinuxCooldown()
          return
        }
        clearLinuxCooldown()
      })
    }
    tryPlayer(0)
  }
}
