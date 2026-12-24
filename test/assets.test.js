import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { CUE_ASSETS } from '../src/logic.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const assets = Object.values(CUE_ASSETS)

test('every bundled M4A cue is present, non-empty, and an ISO base media container', async () => {
  for (const asset of assets) {
    const path = join(root, 'assets', asset)
    const info = await stat(path)
    assert.equal(info.isFile(), true, asset)
    assert.ok(info.size > 0, asset)
    const data = await readFile(path)
    assert.equal(data.toString('ascii', 4, 8), 'ftyp', asset)
  }
})

test('every cue also ships as playable 16-bit PCM WAV', async () => {
  for (const asset of assets) {
    const wav = asset.replace(/\.m4a$/, '.wav')
    const data = await readFile(join(root, 'assets', wav))
    assert.equal(data.toString('ascii', 0, 4), 'RIFF', wav)
    assert.equal(data.toString('ascii', 8, 16), 'WAVEfmt ', wav)
    assert.equal(data.readUInt16LE(20), 1, wav)
    assert.equal(data.readUInt16LE(34), 16, wav)
    assert.equal(data.toString('ascii', 36, 40), 'data', wav)
    assert.ok(data.readUInt32LE(40) > 0, wav)
    assert.equal(data.readUInt32LE(40), data.length - 44, wav)
  }
})

test('afplay is available on macOS', { skip: process.platform !== 'darwin' }, async () => {
  await access('/usr/bin/afplay', constants.X_OK)
})
