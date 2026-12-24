import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const SOURCE_ROOTS = ['src', 'scripts', 'test']

// Bidi overrides, zero-width characters, and a stray BOM are invisible in review.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u
const MERGE_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/u
const TRAILING_WHITESPACE = /[ \t]+$/u
const EMOJI = /[\u{1f300}-\u{1faff}\u{2600}-\u{27bf}]/u
const DASH = /[\u2013\u2014]/u
const DOUBLE_HYPHEN = /--/u
const FENCE = /^\s*(?:```|~~~)/u
const TABLE_SEPARATOR = /^\s*\|?[\s:|-]+\|?\s*$/u

/**
 * @typedef {Object} TextProblem
 * @property {number} line
 * @property {string} message
 */

/**
 * Report source-hygiene problems without rewriting the file. Line endings are
 * accepted as LF or CRLF, and a final newline is required so diffs stay local.
 * @param {string} text
 * @returns {TextProblem[]}
 */
export function checkSourceText(text) {
  /** @type {TextProblem[]} */
  const problems = []
  const lines = text.split(/\r?\n/u)
  // A trailing newline terminates the last line instead of starting an empty one.
  const total = text.endsWith('\n') ? lines.length - 1 : lines.length
  for (let index = 0; index < total; index++) {
    const line = lines[index]
    const lineNumber = index + 1
    if (MERGE_MARKER.test(line)) problems.push({ line: lineNumber, message: 'unresolved merge marker' })
    if (INVISIBLE.test(line)) problems.push({ line: lineNumber, message: 'unexpected invisible control character' })
    if (TRAILING_WHITESPACE.test(line)) problems.push({ line: lineNumber, message: 'trailing whitespace' })
  }
  if (text.length > 0 && !text.endsWith('\n')) {
    problems.push({ line: total, message: 'missing final newline' })
  }
  return problems
}

/**
 * Documentation prose must stay plain: no emoji, dash punctuation, or double
 * hyphens. Fenced blocks, inline code, and table separator rows are syntax, not
 * prose, so command flags do not trip this check.
 * @param {string} text
 * @returns {TextProblem[]}
 */
export function checkDocumentText(text) {
  /** @type {TextProblem[]} */
  const problems = []
  const lines = text.split(/\r?\n/u)
  let fenced = false
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (FENCE.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    if (line.includes('|') && TABLE_SEPARATOR.test(line)) continue
    const prose = line.replace(/`[^`]*`/gu, '')
    const lineNumber = index + 1
    if (EMOJI.test(prose)) problems.push({ line: lineNumber, message: 'emoji in documentation' })
    if (DASH.test(prose)) problems.push({ line: lineNumber, message: 'dash punctuation in documentation' })
    if (DOUBLE_HYPHEN.test(prose)) problems.push({ line: lineNumber, message: 'double hyphen in documentation' })
  }
  return problems
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function collectSources(directory) {
  /** @type {string[]} */
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...collectSources(full))
    else if (/\.(?:js|mjs)$/u.test(entry.name)) files.push(full)
  }
  return files
}

/**
 * @param {string} directory
 * @param {string} extension
 * @returns {string[]}
 */
function filesIn(directory, extension) {
  return readdirSync(directory)
    .filter((name) => name.endsWith(extension))
    .map((name) => join(directory, name))
    .sort()
}

/**
 * @returns {string[]}
 */
function textTargets() {
  return [
    join(root, 'package.json'),
    join(root, 'cordis.patch.yml'),
    join(root, 'tsconfig.json'),
    join(root, '.npmrc'),
    join(root, 'assets', 'NOTICE.md'),
    ...filesIn(root, '.md'),
    ...filesIn(join(root, 'docs'), '.md'),
    ...filesIn(join(root, 'locale'), '.json'),
    ...filesIn(join(root, '.github', 'workflows'), '.yml'),
  ].sort()
}

/**
 * @param {string} label
 * @param {string} script
 * @param {string[]} args
 * @returns {boolean}
 */
function runNodeTool(label, script, args) {
  try {
    execFileSync(process.execPath, [script, ...args], { cwd: root, stdio: 'inherit' })
    return true
  } catch {
    console.error(`${label} failed`)
    return false
  }
}

function main() {
  let failed = false
  /** @type {string[]} */
  const sources = SOURCE_ROOTS.flatMap((directory) => collectSources(join(root, directory))).sort()
  for (const file of sources) {
    const name = relative(root, file)
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' })
    } catch {
      failed = true
      continue
    }
    for (const problem of checkSourceText(readFileSync(file, 'utf8'))) {
      console.error(`${name}:${problem.line}: ${problem.message}`)
      failed = true
    }
  }

  for (const file of textTargets()) {
    const name = relative(root, file)
    const text = readFileSync(file, 'utf8')
    const problems = file.endsWith('.md')
      ? [...checkSourceText(text), ...checkDocumentText(text)]
      : checkSourceText(text)
    for (const problem of problems) {
      console.error(`${name}:${problem.line}: ${problem.message}`)
      failed = true
    }
  }

  const tools = join(root, 'node_modules')
  if (!runNodeTool('TypeScript checkJs', join(tools, 'typescript', 'bin', 'tsc'), ['--noEmit'])) failed = true

  if (failed) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
