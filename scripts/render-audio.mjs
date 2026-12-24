import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CUE_ASSETS } from '../src/logic.js'
import { LOADING_VOLUME } from '../src/playback.js'

/** @typedef {[start: number, duration: number, frequency: number]} Note */

/** One synthesis recipe per semantic cue in CUE_ASSETS. */
/** @type {Record<string, Note[]>} */
const NOTES_BY_CUE = {
  loading: [[0, 0.11, 587], [0.09, 0.15, 784]],
  complete: [[0, 0.36, 784]],
  'goal-complete': [[0, 0.25, 523], [0.12, 0.28, 659], [0.24, 0.4, 880]],
  error: [[0, 0.18, 440], [0.13, 0.26, 330]],
  waiting: [[0, 0.34, 440], [0.16, 0.4, 660]],
}

const SAMPLE_RATE = 44_100
const CHANNELS = 1
const BITS_PER_SAMPLE = 16
const PCM_FORMAT = 1
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8
const CHANNEL_BYTES_PER_FRAME = CHANNELS * BYTES_PER_SAMPLE
const WAV_HEADER_BYTES = 44
const WAV_FMT_CHUNK_BYTES = 16
const ATTACK_SECONDS = 0.012
const SECOND_HARMONIC_GAIN = 0.18
const MASTER_GAIN = 0.2
const PCM_MAX = 32_767
const PCM_MIN = -32_768
const ASSETS = fileURLToPath(new URL('../assets/', import.meta.url))

/**
 * Build a mono 16-bit PCM WAV from additive sine notes.
 * @param {Note[]} notes
 * @param {number} gain
 * @returns {Buffer}
 */
function pcmWav(notes, gain) {
  const end = Math.max(...notes.map(([start, duration]) => start + duration))
  const samples = Math.ceil(end * SAMPLE_RATE)
  const dataBytes = samples * CHANNEL_BYTES_PER_FRAME
  const wav = Buffer.alloc(WAV_HEADER_BYTES + dataBytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(WAV_FMT_CHUNK_BYTES, 16)
  wav.writeUInt16LE(PCM_FORMAT, 20)
  wav.writeUInt16LE(CHANNELS, 22)
  wav.writeUInt32LE(SAMPLE_RATE, 24)
  wav.writeUInt32LE(SAMPLE_RATE * CHANNEL_BYTES_PER_FRAME, 28)
  wav.writeUInt16LE(CHANNEL_BYTES_PER_FRAME, 32)
  wav.writeUInt16LE(BITS_PER_SAMPLE, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(dataBytes, 40)

  for (let index = 0; index < samples; index++) {
    let sample = 0
    for (const [start, duration, frequency] of notes) {
      const time = index / SAMPLE_RATE - start
      if (time < 0 || time >= duration) continue
      const attack = Math.min(1, time / ATTACK_SECONDS)
      const decay = (1 - time / duration) ** 2
      const phase = 2 * Math.PI * frequency * time
      sample += (Math.sin(phase) + SECOND_HARMONIC_GAIN * Math.sin(2 * phase)) * attack * decay
    }
    const scaled = Math.round(sample * gain * MASTER_GAIN * PCM_MAX)
    wav.writeInt16LE(Math.max(PCM_MIN, Math.min(PCM_MAX, scaled)), WAV_HEADER_BYTES + index * BYTES_PER_SAMPLE)
  }
  return wav
}

if (process.platform !== 'darwin') throw new Error('Rendering M4A requires macOS afconvert.')
const scratch = mkdtempSync(join(tmpdir(), 'dsh-sound-render-'))
try {
  for (const [cue, asset] of Object.entries(CUE_ASSETS)) {
    const notes = NOTES_BY_CUE[cue]
    if (!notes) throw new Error(`Missing synthesis notes for cue: ${cue}`)
    const base = asset.replace(/\.m4a$/u, '')
    const source = join(scratch, `${base}.wav`)
    const fullGain = pcmWav(notes, 1)
    writeFileSync(source, fullGain)
    execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '64000', source, join(ASSETS, asset)])
    writeFileSync(join(ASSETS, `${base}.wav`), cue === 'loading' ? pcmWav(notes, LOADING_VOLUME) : fullGain)
  }
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
