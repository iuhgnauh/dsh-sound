import assert from 'node:assert/strict'
import test from 'node:test'

import { checkDocumentText, checkSourceText } from '../scripts/check.mjs'

const lf = String.fromCharCode(10)
const cr = String.fromCharCode(13)
const emoji = String.fromCodePoint(0x1f600)
const emDash = String.fromCodePoint(0x2014)
const tableSeparator = ['|---|---|', '| a | b |'].join(lf)

test('source checks accept LF and CRLF without changing the source', () => {
  for (const newline of [lf, cr + lf]) {
    assert.deepEqual(checkSourceText(['const value = 1', '', 'export { value }', ''].join(newline)), [])
  }
})

test('source checks report conflicts, invisible controls, trailing whitespace, and missing newlines', () => {
  const bidi = String.fromCodePoint(0x202e)
  assert.deepEqual(checkSourceText(['<<<<<<< current', `const message = '${bidi}' `, '>>>>>>> incoming'].join(lf)), [
    { line: 1, message: 'unresolved merge marker' },
    { line: 2, message: 'unexpected invisible control character' },
    { line: 2, message: 'trailing whitespace' },
    { line: 3, message: 'unresolved merge marker' },
    { line: 3, message: 'missing final newline' },
  ])
})

test('document checks reject emoji, dash punctuation, and double hyphens in prose', () => {
  const document = [
    '# Title',
    '',
    'Plain -- prose',
    'Use `--flag` in inline code',
    '```sh',
    'npm ci --ignore-scripts',
    '```',
    tableSeparator,
    `Emoji ${emoji}`,
    `Dash ${emDash}`,
    '',
  ].join(lf)
  assert.deepEqual(checkDocumentText(document), [
    { line: 3, message: 'double hyphen in documentation' },
    { line: 10, message: 'emoji in documentation' },
    { line: 11, message: 'dash punctuation in documentation' },
  ])
})
