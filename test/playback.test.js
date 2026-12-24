import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

import {
  DEFAULT_VOLUME,
  LINUX_FAILURE_COOLDOWN_MS,
  LOADING_VOLUME,
  WINDOWS_REPEAT_COOLDOWN_MS,
  afplayArguments,
  createPlayer,
} from '../src/playback.js'

function harness(platform, systemRoot, signal, { withKill = false, env, now, ...options } = {}) {
  const calls = []
  const play = createPlayer({ platform, systemRoot, signal, env, now, ...options, spawnProcess(command, args, spawnOptions) {
    const child = new EventEmitter()
    child.unref = () => {}
    if (withKill) child.kill = (sig) => {
      child.killed = (child.killed ?? 0) + 1
      child.killSignals = [...(child.killSignals ?? []), sig]
    }
    calls.push({ command, args, options: spawnOptions, child })
    return child
  } })
  return { calls, play }
}

const fileName = (path) => path.split(/[\\/]/).at(-1)

test('only the loading cue uses 0.85 volume; other cues use 1.0', () => {
  assert.equal(LOADING_VOLUME, 0.85)
  assert.equal(DEFAULT_VOLUME, 1)
  assert.deepEqual(afplayArguments('loading.m4a', '/assets/loading.m4a'), ['-v', '0.85', '/assets/loading.m4a'])
  for (const asset of ['chime.m4a', 'success.m4a', 'error.m4a', 'bloom.m4a']) {
    assert.deepEqual(afplayArguments(asset, `/assets/${asset}`), ['-v', '1', `/assets/${asset}`])
  }
})

test('macOS preserves the original cue and quieter loading volume', () => {
  const { calls, play } = harness('darwin')
  play('loading.m4a')
  assert.equal(calls[0].command, '/usr/bin/afplay')
  assert.deepEqual(calls[0].args.slice(0, 2), ['-v', '0.85'])
  assert.equal(fileName(calls[0].args[2]), 'loading.m4a')
})

test('Windows uses built-in PowerShell with an isolated WAV path and no visible console', () => {
  const { calls, play } = harness('win32', 'D:\\Windows')
  play('chime.m4a')
  const [call] = calls
  assert.equal(call.command, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.ok(call.args.includes('-NoProfile'))
  assert.ok(call.args.includes('-NonInteractive'))
  assert.match(call.args.at(-1), /SoundPlayer.*\$env:DSH_SOUND_FILE.*PlaySync/)
  assert.equal(fileName(call.options.env.DSH_SOUND_FILE), 'chime.wav')
  assert.equal(call.options.windowsHide, true)
  assert.notEqual(call.options.shell, true)
})

test('Windows environment matching is case-insensitive for a shallow-copied Host environment', () => {
  const env = {
    SYSTEMROOT: 'D:\\Windows',
    systemdrive: 'D:',
    windir: 'D:\\Windows',
    USERPROFILE: 'D:\\Users\\tester',
    appdata: 'D:\\Users\\tester\\AppData\\Roaming',
    localappdata: 'D:\\Users\\tester\\AppData\\Local',
    PATH: 'D:\\tools',
    path2: 'ignored',
  }
  const { calls, play } = harness('win32', undefined, undefined, { env })
  play('chime.m4a')
  const [call] = calls
  assert.equal(call.command, 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.equal(call.options.env.SystemRoot, 'D:\\Windows')
  assert.equal(call.options.env.SystemDrive, 'D:')
  assert.equal(call.options.env.WINDIR, 'D:\\Windows')
  assert.equal(call.options.env.USERPROFILE, env.USERPROFILE)
  assert.equal(call.options.env.APPDATA, env.appdata)
  assert.equal(call.options.env.LOCALAPPDATA, env.localappdata)
  assert.equal(call.options.env.PATH, env.PATH)
})

test('Windows PowerShell can load the bundled WAV without an audio device', { skip: process.platform !== 'win32' }, () => {
  const { calls, play } = harness('win32', process.env.SystemRoot)
  play('chime.m4a')
  const [{ command, args, options }] = calls
  const loadArgs = [...args.slice(0, -1), args.at(-1).replace('.PlaySync()', '.Load()')]
  const result = spawnSync(command, loadArgs, { ...options, stdio: 'pipe', encoding: 'utf8', timeout: 15_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})

test('Linux tries PipeWire, PulseAudio, then ALSA on launch or playback failure', () => {
  const { calls, play } = harness('linux')
  play('bloom.m4a')
  calls[0].child.emit('error', new Error('ENOENT'))
  calls[0].child.emit('close', -2)
  calls[1].child.emit('close', 1)
  calls[2].child.emit('close', 1)

  assert.deepEqual(calls.map(({ command }) => command), ['pw-play', 'paplay', 'aplay'])
  for (const call of calls) {
    assert.equal(call.args.length, 1)
    assert.equal(fileName(call.args[0]), 'bloom.wav')
  }
})

test('an asynchronous player spawn failure is logged for diagnosis', () => {
  const logged = []
  const { calls, play } = harness('darwin', undefined, undefined, {
    logger: { debug: (message, error) => logged.push([message, error]) },
  })
  play('chime.m4a')
  const failure = new Error('ENOENT')
  calls[0].child.emit('error', failure)
  assert.deepEqual(logged, [['sound: player spawn failed', failure]])
})

test('Linux caches total player failure and backs off before retrying', () => {
  let now = 1_000
  const { calls, play } = harness('linux', undefined, undefined, { now: () => now })
  play('chime.m4a')
  for (let index = 0; index < calls.length; index++) calls[index].child.emit('close', 1)
  assert.equal(calls.length, 3)

  play('error.m4a')
  assert.equal(calls.length, 3, 'the cooldown must not spawn doomed players')
  now += LINUX_FAILURE_COOLDOWN_MS
  play('bloom.m4a')
  assert.equal(calls.length, 4, 'the first player is retried after the cooldown')
  for (let index = 3; index < calls.length; index++) calls[index].child.emit('close', 1)
  assert.equal(calls.length, 6, 'all players are retried after the cooldown')
})

test('Linux cooldown releases through a timer without an injected clock', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, play } = harness('linux')
  play('chime.m4a')
  for (let index = 0; index < calls.length; index++) calls[index].child.emit('close', 1)
  assert.equal(calls.length, 3)
  play('error.m4a')
  assert.equal(calls.length, 3, 'the cooldown blocks the retry')
  t.mock.timers.tick(LINUX_FAILURE_COOLDOWN_MS)
  play('bloom.m4a')
  assert.equal(calls.length, 4, 'the cooldown timer re-enables playback')
})

test('Linux does not enter the failure cooldown for an intentional stop', () => {
  const { calls, play } = harness('linux', undefined, undefined, { now: () => 0 })
  play('chime.m4a')
  calls[0].child.emit('close', null, 'SIGTERM')
  play('error.m4a')
  assert.equal(calls.length, 2, 'the next cue retries the preferred player')
  assert.equal(calls[1].command, 'pw-play')
})

test('a Linux fallback stops when another cue already armed the failure cooldown', () => {
  const { calls, play } = harness('linux')
  play('chime.m4a')
  play('error.m4a')
  assert.deepEqual(calls.map(({ command }) => command), ['pw-play', 'pw-play'])

  calls[1].child.emit('close', 1)
  calls[2].child.emit('close', 1)
  calls[3].child.emit('close', 1)
  assert.equal(calls.length, 4, 'the second cue exhausted every player and armed the cooldown')

  calls[0].child.emit('close', 1)
  assert.equal(calls.length, 4, 'the older cue must not start a doomed fallback')
})

test('Windows skips a rapid repeat of the same cue', () => {
  let now = 0
  const { calls, play } = harness('win32', 'C:\\Windows', undefined, { now: () => now })
  play('chime.m4a')
  play('chime.m4a')
  assert.equal(calls.length, 1)
  now += 1_000
  play('chime.m4a')
  assert.equal(calls.length, 2)
  play('error.m4a')
  assert.equal(calls.length, 3)
})

test('Windows repeat cooldown releases through a timer without an injected clock', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, play } = harness('win32', 'C:\\Windows')
  play('chime.m4a')
  play('chime.m4a')
  assert.equal(calls.length, 1)
  t.mock.timers.tick(WINDOWS_REPEAT_COOLDOWN_MS)
  play('chime.m4a')
  assert.equal(calls.length, 2)
})

test('a Windows playback dropped by the concurrency cap does not consume the repeat cooldown', () => {
  const { calls, play } = harness('win32', 'C:\\Windows', undefined, { now: () => 0 })
  for (const asset of ['loading.m4a', 'chime.m4a', 'error.m4a', 'success.m4a']) play(asset)
  assert.equal(calls.length, 4, 'the first four cues fill every playback slot')

  play('chime.m4a')
  assert.equal(calls.length, 4, 'the cap rejects the fifth playback')
  calls[0].child.emit('close', 0)
  play('chime.m4a')
  assert.equal(calls.length, 5, 'a rejected playback must not suppress the next cue')
})

test('aborting clears pending Linux cooldown and Windows repeat timers', (t) => {
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const timers = []
  const cleared = []
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    const handle = realSetTimeout(callback, delay, ...args)
    timers.push({ handle, delay })
    return handle
  })
  t.mock.method(globalThis, 'clearTimeout', (handle) => {
    if (handle !== undefined) cleared.push(handle)
    return realClearTimeout(handle)
  })

  const windowsController = new AbortController()
  const windows = harness('win32', 'C:\\Windows', windowsController.signal, { now: () => 0 })
  windows.play('chime.m4a')
  const repeatTimer = timers.find(({ delay }) => delay === WINDOWS_REPEAT_COOLDOWN_MS)?.handle
  assert.notEqual(repeatTimer, undefined)
  windowsController.abort()
  assert.ok(cleared.includes(repeatTimer), 'the Windows repeat timer must be cleared')
  // Close the simulated child so abort's SIGKILL escalation timer is cleared.
  for (const { child } of windows.calls) child.emit('close', null, 'SIGTERM')

  timers.length = 0
  cleared.length = 0
  const linuxController = new AbortController()
  const linux = harness('linux', undefined, linuxController.signal)
  linux.play('chime.m4a')
  for (const { child } of linux.calls) child.emit('close', 1)
  const cooldownTimer = timers.find(({ delay }) => delay === LINUX_FAILURE_COOLDOWN_MS)?.handle
  assert.notEqual(cooldownTimer, undefined)
  linuxController.abort()
  assert.ok(cleared.includes(cooldownTimer), 'the Linux cooldown timer must be cleared')
})

test('an already-aborted signal registers no listener and spawns nothing', () => {
  let listeners = 0
  const signal = { aborted: true, addEventListener: () => { listeners++ } }
  const calls = []
  const play = createPlayer({
    platform: 'darwin',
    signal,
    spawnProcess(command, args, options) {
      const child = new EventEmitter()
      child.unref = () => {}
      calls.push({ command, args, options, child })
      return child
    },
  })
  play('chime.m4a')
  assert.equal(listeners, 0)
  assert.deepEqual(calls, [])
})

test('POSIX playback kills the detached process group before falling back to the child', () => {
  const groupKills = []
  const childKills = []
  const controller = new AbortController()
  let child
  const play = createPlayer({
    platform: 'darwin',
    signal: controller.signal,
    killProcess: (pid, signal) => { groupKills.push([pid, signal]) },
    spawnProcess() {
      child = new EventEmitter()
      child.pid = 4242
      child.unref = () => {}
      child.kill = (signal) => { childKills.push(signal) }
      return child
    },
  })
  play('chime.m4a')
  controller.abort()
  assert.deepEqual(groupKills, [[-4242, 'SIGTERM']])
  assert.deepEqual(childKills, [])
  child.emit('close', 0)
})

test('a failed process-group kill falls back to killing the child', () => {
  const childKills = []
  const controller = new AbortController()
  let child
  const play = createPlayer({
    platform: 'darwin',
    signal: controller.signal,
    killProcess: () => { throw new Error('ESRCH') },
    spawnProcess() {
      child = new EventEmitter()
      child.pid = 4242
      child.unref = () => {}
      child.kill = (signal) => { childKills.push(signal) }
      return child
    },
  })
  play('chime.m4a')
  controller.abort()
  assert.deepEqual(childKills, ['SIGTERM'])
  child.emit('close', 0)
})

test('disposing a Linux player suppresses pending fallbacks and new cues', () => {
  const controller = new AbortController()
  const { calls, play } = harness('linux', undefined, controller.signal)
  play('chime.m4a')
  controller.abort()
  calls[0].child.emit('close', 1)
  play('error.m4a')
  assert.deepEqual(calls.map(({ command }) => command), ['pw-play'])
})

test('Linux does not replay a cue after successful playback', () => {
  const { calls, play } = harness('linux')
  play('error.m4a')
  calls[0].child.emit('close', 0)
  assert.equal(calls.length, 1)
})

test('Linux reuses ALSA across subsequent cues when it is the only working player', () => {
  const { calls, play } = harness('linux')
  const attempts = []
  for (const asset of ['bloom', 'error', 'chime']) {
    const first = calls.length
    play(`${asset}.m4a`)
    for (let i = first; i < calls.length; i++) {
      assert.equal(fileName(calls[i].args[0]), `${asset}.wav`)
      calls[i].child.emit('close', calls[i].command === 'aplay' ? 0 : 1)
    }
    attempts.push(calls.slice(first).map(({ command }) => command))
  }
  assert.deepEqual(attempts, [['pw-play', 'paplay', 'aplay'], ['aplay'], ['aplay']])
})

test('Linux falls back from a failed preferred player without retrying it for the same cue', () => {
  const { calls, play } = harness('linux')
  play('chime.m4a')
  calls[0].child.emit('close', 1)
  calls[1].child.emit('close', 0)

  play('error.m4a')
  assert.equal(calls[2].command, 'paplay')
  calls[2].child.emit('error', new Error('ENOENT'))
  calls[2].child.emit('close', -2)
  calls[3].child.emit('close', 1)
  calls[4].child.emit('close', 0)
  assert.deepEqual(calls.slice(2).map(({ command }) => command), ['paplay', 'pw-play', 'aplay'])
  assert.ok(calls.slice(2).every(({ args }) => fileName(args[0]) === 'error.wav'))

  play('bloom.m4a')
  assert.equal(calls[5].command, 'aplay')
})

test('Linux overlapping cues keep a newer success even if an older cue must fall back', () => {
  const { calls, play } = harness('linux')
  play('loading.m4a')
  calls[0].child.emit('close', 1)
  calls[1].child.emit('close', 0)

  play('chime.m4a')
  play('error.m4a')
  assert.deepEqual(calls.slice(2).map(({ command }) => command), ['paplay', 'paplay'])
  calls[3].child.emit('close', 0)
  calls[2].child.emit('close', 1)
  assert.equal(calls[4].command, 'pw-play')
  assert.equal(fileName(calls[4].args[0]), 'chime.wav')

  play('bloom.m4a')
  assert.equal(calls[5].command, 'paplay')
  calls[4].child.emit('close', 0)

  play('success.m4a')
  assert.equal(calls[6].command, 'paplay')
})

test('unsupported platforms stay silent', () => {
  const { calls, play } = harness('freebsd')
  play('chime.m4a')
  assert.deepEqual(calls, [])
})

test('aborting the player terminates every in-flight child and escalates hung ones to SIGKILL', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const controller = new AbortController()
  const { calls, play } = harness('darwin', undefined, controller.signal, { withKill: true })
  play('chime.m4a')
  play('error.m4a')
  assert.deepEqual(calls.map(({ child }) => child.killed), [undefined, undefined])
  controller.abort()
  assert.deepEqual(calls.map(({ child }) => child.killSignals), [['SIGTERM'], ['SIGTERM']])

  calls[0].child.emit('close', null, 'SIGTERM')
  t.mock.timers.tick(1_000)
  assert.deepEqual(calls[0].child.killSignals, ['SIGTERM'])
  assert.deepEqual(calls[1].child.killSignals, ['SIGTERM', 'SIGKILL'])
})

test('concurrent playback is capped and a closed child frees a slot', () => {
  const { calls, play } = harness('darwin', undefined, undefined, { withKill: true })
  for (let i = 0; i < 6; i++) play('chime.m4a')
  assert.equal(calls.length, 4)
  calls[0].child.emit('close', 0)
  play('chime.m4a')
  assert.equal(calls.length, 5)
})

test('a hung child is killed once the playback timeout elapses', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, play } = harness('darwin', undefined, undefined, { withKill: true })
  play('chime.m4a')
  t.mock.timers.tick(9_999)
  assert.equal(calls[0].child.killed, undefined)
  t.mock.timers.tick(1)
  assert.equal(calls[0].child.killed, 1)
})

test('a throwing kill never breaks abort or timeout cleanup', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const throwingChild = () => {
    const child = new EventEmitter()
    child.unref = () => {}
    child.kill = () => { throw new Error('kill failed') }
    return child
  }

  const controller = new AbortController()
  const abortedCalls = []
  const abortingPlayer = createPlayer({
    platform: 'darwin',
    signal: controller.signal,
    spawnProcess(command, args, options) {
      abortedCalls.push({ command, args, options })
      return throwingChild()
    },
  })
  abortingPlayer('chime.m4a')
  assert.doesNotThrow(() => controller.abort())
  assert.equal(abortedCalls.length, 1)
  assert.doesNotThrow(() => t.mock.timers.tick(1_000))

  const calls = []
  const play = createPlayer({
    platform: 'darwin',
    spawnProcess(command, args, options) {
      calls.push({ command, args, options })
      return throwingChild()
    },
  })
  for (let i = 0; i < 4; i++) play('chime.m4a')
  assert.doesNotThrow(() => t.mock.timers.tick(10_000))
  play('chime.m4a')
  assert.equal(calls.length, 4, 'a throwing kill is not proof of exit')
  assert.doesNotThrow(() => t.mock.timers.tick(1_000))
})

test('timed-out children keep their concurrency slots until they close', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, play } = harness('darwin', undefined, undefined, { withKill: true })
  for (let i = 0; i < 4; i++) play('chime.m4a')
  assert.equal(calls.length, 4)
  play('chime.m4a')
  assert.equal(calls.length, 4, 'the cap holds before the timeout')

  t.mock.timers.tick(10_000)
  assert.deepEqual(calls.map(({ child }) => child.killed), [1, 1, 1, 1])
  play('chime.m4a')
  assert.equal(calls.length, 4, 'a terminate request does not free the slot')

  // An exited child is not force-killed; the still-running ones are.
  calls[0].child.emit('close', 0)
  play('chime.m4a')
  assert.equal(calls.length, 5, 'one close releases exactly one slot')
  t.mock.timers.tick(1_000)
  play('chime.m4a')
  assert.equal(calls.length, 5, 'a force-kill request does not free the slot')
  assert.deepEqual(calls[0].child.killSignals, ['SIGTERM'])
  assert.deepEqual(calls.slice(1, 4).map(({ child }) => child.killSignals), [
    ['SIGTERM', 'SIGKILL'],
    ['SIGTERM', 'SIGKILL'],
    ['SIGTERM', 'SIGKILL'],
  ])
})

test('Windows rejects remote, rootless, forward-slash, bare-drive, and parent-traversing SystemRoot values', () => {
  for (const systemRoot of [
    '\\\\attacker\\share',
    '\\Windows',
    'C:\\Windows\\..\\evil',
    'C:/Windows',
    'C:\\Windows/System32',
    'C:\\',
    'C:\\\\',
    'C:\\.',
    'C:\\   ',
    '/tmp',
  ]) {
    const { calls, play } = harness('win32', systemRoot)
    play('chime.m4a')
    assert.deepEqual(calls, [], systemRoot)
  }
})

test('player processes receive only the platform environment allowlist', () => {
  const windowsEnv = {
    USERPROFILE: 'C:\\Users\\tester',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
  }
  const linuxEnv = {
    XDG_CONFIG_HOME: '/home/tester/.config',
    PIPEWIRE_REMOTE: 'pipewire-0',
    PULSE_SINK: 'alsa_output.test',
    ALSA_CARD: '1',
  }
  const hostEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/tester',
    SystemRoot: 'C:\\Windows',
    ...windowsEnv,
    ...linuxEnv,
    OPENAI_API_KEY: 'host-OPENAI_API_KEY',
    DEEPSEEK_API_KEY: 'host-DEEPSEEK_API_KEY',
    DSH_SOUND_TEST_SECRET: 'host-DSH_SOUND_TEST_SECRET',
    DSH_SOUND_FILE: 'host-DSH_SOUND_FILE',
  }

  for (const platform of ['darwin', 'linux']) {
    const { calls, play } = harness(platform, undefined, undefined, { env: hostEnv })
    play('chime.m4a')
    const env = calls[0].options.env
    assert.equal(env.PATH, hostEnv.PATH, platform)
    assert.equal(env.HOME, hostEnv.HOME, platform)
    if (platform === 'linux') {
      for (const [key, value] of Object.entries(linuxEnv)) assert.equal(env[key], value, key)
    } else {
      for (const key of Object.keys(linuxEnv)) assert.equal(Object.hasOwn(env, key), false, key)
    }
    for (const key of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'DSH_SOUND_TEST_SECRET', 'DSH_SOUND_FILE']) {
      assert.equal(Object.hasOwn(env, key), false, `${platform} ${key}`)
    }
  }

  const { calls, play } = harness('win32', undefined, undefined, { env: hostEnv })
  play('chime.m4a')
  const env = calls[0].options.env
  for (const [key, value] of Object.entries(windowsEnv)) {
    assert.equal(env[key], value, key)
  }
  assert.equal(env.PATH, hostEnv.PATH)
  for (const key of ['OPENAI_API_KEY', 'DEEPSEEK_API_KEY', 'DSH_SOUND_TEST_SECRET']) {
    assert.equal(Object.hasOwn(env, key), false, key)
  }
  // DSH_SOUND_FILE is injected per playback, never inherited from the Host.
  assert.equal(fileName(env.DSH_SOUND_FILE), 'chime.wav')
  assert.notEqual(env.DSH_SOUND_FILE, 'host-DSH_SOUND_FILE')
})

test('only bundled cue assets reach the player', () => {
  const { calls, play } = harness('darwin')
  play('../../../etc/passwd')
  play('unknown.m4a')
  play(undefined)
  assert.deepEqual(calls, [])
})

test('a Linux playback timeout keeps the preferred player and does not fall back', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { calls, play } = harness('linux', undefined, undefined, { withKill: true })
  play('chime.m4a')
  calls[0].child.emit('close', 1)
  calls[1].child.emit('close', 0)

  play('error.m4a')
  assert.equal(calls[2].command, 'paplay')
  t.mock.timers.tick(10_000)

  assert.equal(calls.length, 3, 'a timeout must not launch a fallback player')
  assert.equal(calls[2].child.killed, 1)
  calls[2].child.emit('close', null, 'SIGTERM')
  t.mock.timers.tick(1_000)
  assert.deepEqual(calls[2].child.killSignals, ['SIGTERM'], 'the escalation timer is cleared on close')

  play('bloom.m4a')
  assert.equal(calls[3].command, 'paplay', 'the preferred player is retained after a timeout')
})

test('a synchronously throwing spawn falls through to the next Linux player', () => {
  const calls = []
  let attempts = 0
  const play = createPlayer({
    platform: 'linux',
    spawnProcess(command, args, options) {
      attempts++
      if (attempts === 1) throw new Error('EACCES')
      const child = new EventEmitter()
      child.unref = () => {}
      calls.push({ command, args, options, child })
      return child
    },
  })
  assert.doesNotThrow(() => play('chime.m4a'))
  assert.deepEqual(calls.map(({ command }) => command), ['paplay'])
  assert.equal(fileName(calls[0].args[0]), 'chime.wav')
})

test('a terminated player keeps the preferred player and does not fall back', () => {
  const { calls, play } = harness('linux')
  play('chime.m4a')
  calls[0].child.emit('close', 1)
  calls[1].child.emit('close', 0)
  play('error.m4a')
  assert.equal(calls[2].command, 'paplay')
  calls[2].child.emit('close', null, 'SIGTERM')
  assert.equal(calls.length, 3)
  play('bloom.m4a')
  assert.equal(calls[3].command, 'paplay')
})

test('a real missing Linux player fails closed and arms the cooldown', async () => {
  let now = 0
  const attempts = []
  let child
  const play = createPlayer({
    platform: 'linux',
    now: () => now,
    players: ['dsh-sound-player-that-does-not-exist'],
    spawnProcess(command, args, options) {
      attempts.push(command)
      child = spawn(command, args, options)
      return child
    },
  })
  play('chime.m4a')
  await once(child, 'error')
  await delay(0)
  play('error.m4a')
  assert.equal(attempts.length, 1, 'the cooldown suppresses a repeated doomed spawn')
  now += LINUX_FAILURE_COOLDOWN_MS
  play('bloom.m4a')
  assert.equal(attempts.length, 2, 'the cooldown expires')
  await once(child, 'error')
})

test('a real player subprocess receives only the platform environment allowlist', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-sound-env-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const output = join(directory, 'environment.json')
  const script = `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.env))`
  let child
  const play = createPlayer({
    platform: 'darwin',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      OPENAI_API_KEY: 'host-secret',
      DSH_SOUND_FILE: 'host.wav',
    },
    spawnProcess(_command, _args, options) {
      child = spawn(process.execPath, ['-e', script], { ...options, stdio: 'ignore' })
      return child
    },
  })
  play('chime.m4a')
  await once(child, 'exit')
  const environment = JSON.parse(readFileSync(output, 'utf8'))
  if (process.env.PATH !== undefined) assert.equal(environment.PATH, process.env.PATH)
  if (process.env.HOME !== undefined) assert.equal(environment.HOME, process.env.HOME)
  if (process.env.TMPDIR !== undefined) assert.equal(environment.TMPDIR, process.env.TMPDIR)
  assert.equal(Object.hasOwn(environment, 'OPENAI_API_KEY'), false)
  assert.equal(Object.hasOwn(environment, 'DSH_SOUND_FILE'), false)
})

test('aborting playback terminates a real child', { skip: process.platform === 'win32' }, async () => {
  const controller = new AbortController()
  let child
  const play = createPlayer({
    platform: 'darwin',
    signal: controller.signal,
    spawnProcess(_command, _args, options) {
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { ...options, stdio: 'ignore' })
      return child
    },
  })
  play('chime.m4a')
  const exit = once(child, 'exit')
  controller.abort()
  const [, signal] = await exit
  assert.equal(signal, 'SIGTERM')
})

test('a real hung child escalates from SIGTERM to SIGKILL after the timeout', { skip: process.platform === 'win32' }, async (t) => {
  const script = "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: true })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  // Wait until the SIGTERM handler is installed before createPlayer starts the
  // timeout countdown, so a slow CI start cannot turn the SIGKILL into SIGTERM.
  await once(child.stdout, 'data')
  const play = createPlayer({
    platform: 'darwin',
    playbackTimeoutMs: 800,
    killEscalationMs: 300,
    spawnProcess() {
      return child
    },
  })
  play('chime.m4a')
  const [, signal] = await once(child, 'exit')
  assert.equal(signal, 'SIGKILL')
})

test('a real process group termination reaches a wrapped grandchild', { skip: process.platform === 'win32' }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-sound-group-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const marker = join(directory, 'grandchild-terminated')
  const grandchild = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'term'); process.exit(0) }); process.stdout.write('ready'); setInterval(() => {}, 1000)`
  const parent = `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: ['ignore', 'pipe', 'ignore'] }); child.stdout.once('data', () => process.stdout.write('ready')); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`
  const controller = new AbortController()
  const ready = Promise.withResolvers()
  let child
  const play = createPlayer({
    platform: 'darwin',
    signal: controller.signal,
    spawnProcess(_command, _args, options) {
      child = spawn(process.execPath, ['-e', parent], { ...options, stdio: ['ignore', 'pipe', 'ignore'] })
      child.stdout.once('data', () => ready.resolve())
      return child
    },
  })
  play('chime.m4a')
  await ready.promise
  const exit = once(child, 'exit')
  controller.abort()
  const [, signal] = await exit
  assert.equal(signal, 'SIGKILL')
  for (let attempt = 0; attempt < 100 && !existsSync(marker); attempt++) await delay(20)
  assert.equal(existsSync(marker), true, 'the grandchild must receive the group SIGTERM')
})
