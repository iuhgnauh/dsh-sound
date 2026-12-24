import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8')

function markdownStructure(markdown) {
  const lines = markdown.split(/\r?\n/u)
  const headingLevels = lines.filter((line) => /^#{1,6}\s+/u.test(line)).map((line) => line.match(/^(#{1,6})/u)[1].length)
  return {
    headingLevels,
    bullets: lines.filter((line) => /^- /u.test(line)).length,
    numbered: lines.filter((line) => /^\d+\.\s+/u.test(line)).length,
    paragraphs: lines.filter((line) => line.trim().length > 0
      && !/^#{1,6}\s+/u.test(line)
      && !/^- /u.test(line)
      && !/^\d+\.\s+/u.test(line)
      && !/^\|/u.test(line)
      && !/^\x60\x60\x60/u.test(line)).length,
  }
}

function tableRows(markdown) {
  return markdown.split(/\r?\n/u).filter((line) => /^\|/u.test(line)).length
}

function codeBlocks(markdown) {
  return (markdown.match(/^\x60\x60\x60/gmu) ?? []).length / 2
}

test('package manifest exports locales and icon and keeps technical identities', () => {
  const pkgPath = path.join(ROOT, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))

  assert.equal(pkg.name, 'dsh-sound')
  assert.equal(pkg.icon, './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.files.includes('locale/*.json'), true)
  assert.equal(pkg.files.includes('icon.svg'), true)
  assert.equal(pkg.files.includes('docs/*.md'), true)
  assert.equal(pkg.files.includes('README.md'), true)
  assert.equal(pkg.files.includes('README.zh-CN.md'), true)
  assert.equal(pkg.keywords.includes('macos'), true)
  assert.equal(pkg.keywords.includes('windows'), true)
  assert.equal(pkg.keywords.includes('linux'), true)
})

test('package manifest carries publish metadata and excludes development files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.author, 'huanghui')
  assert.equal(pkg.repository.type, 'git')
  assert.match(pkg.repository.url, /github\.com\/iuhgnauh\/dsh-sound/)
  assert.match(pkg.homepage, /github\.com\/iuhgnauh\/dsh-sound/)
  assert.match(pkg.bugs.url, /github\.com\/iuhgnauh\/dsh-sound\/issues/)
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [])
  for (const excluded of ['tsconfig.json', 'package-lock.json', 'test/', 'scripts/']) {
    assert.equal(pkg.files.includes(excluded), false, excluded)
  }
})

test('cordis patch preserves id and name', () => {
  const patchPath = path.join(ROOT, 'cordis.patch.yml')
  const content = fs.readFileSync(patchPath, 'utf8')
  assert.match(content, /id:\s*sound/)
  assert.match(content, /name:\s*dsh-sound/)
})

test('locale metadata contains required title, description, and valid detail path', () => {
  const enPath = path.join(ROOT, 'locale', 'en.json')
  const zhPath = path.join(ROOT, 'locale', 'zh.json')

  assert.equal(fs.existsSync(enPath), true)
  assert.equal(fs.existsSync(zhPath), true)

  const en = JSON.parse(fs.readFileSync(enPath, 'utf8'))
  const zh = JSON.parse(fs.readFileSync(zhPath, 'utf8'))

  assert.equal(en.meta?.title, 'Sound cues')
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.ok(en.meta?.description?.trim())
  assert.equal(manifest.description, en.meta.description)
  assert.equal(en.meta?.detail, 'docs/DETAIL.md')
  assert.equal(fs.existsSync(path.join(ROOT, en.meta.detail)), true)

  assert.equal(zh.meta?.title, '声音提示')
  assert.equal(
    zh.meta?.description,
    '当根智能体接受请求、完成、出错或需要你留意时，在 DSH 主机上播放提示音。',
  )
  assert.equal(zh.meta?.detail, 'docs/DETAIL.zh.md')
  assert.equal(fs.existsSync(path.join(ROOT, zh.meta.detail)), true)
})

test('icon.svg is self-contained, valid, and within size limit', () => {
  const iconPath = path.join(ROOT, 'icon.svg')
  assert.equal(fs.existsSync(iconPath), true)

  const stat = fs.statSync(iconPath)
  assert.equal(stat.size <= 256 * 1024, true)

  const content = fs.readFileSync(iconPath, 'utf8')
  assert.match(content, /^<svg[\s\S]*<\/svg>\s*$/)
  assert.equal(content.includes('<script'), false)
  assert.equal(content.includes('http://www.w3.org/1999/xlink'), false)
})

test('README.md and README.zh-CN.md keep 1:1 headings, lists, tables, and code blocks', () => {
  const enReadme = read('README.md')
  const zhReadme = read('README.zh-CN.md')
  assert.deepEqual(markdownStructure(enReadme), markdownStructure(zhReadme))
  assert.equal(tableRows(enReadme), tableRows(zhReadme))
  assert.equal(codeBlocks(enReadme), codeBlocks(zhReadme))
  assert.equal(tableRows(enReadme), 12)
  assert.equal(codeBlocks(enReadme), 1)
})

test('DETAIL.md and DETAIL.zh.md keep 1:1 section and list structure', () => {
  const enDetail = read('docs/DETAIL.md')
  const zhDetail = read('docs/DETAIL.zh.md')
  assert.deepEqual(markdownStructure(enDetail), markdownStructure(zhDetail))
  assert.equal(tableRows(enDetail), tableRows(zhDetail))
  assert.equal(codeBlocks(enDetail), codeBlocks(zhDetail))
  assert.equal(markdownStructure(enDetail).headingLevels.length, 3)
  assert.equal(markdownStructure(enDetail).bullets, 4)
})
