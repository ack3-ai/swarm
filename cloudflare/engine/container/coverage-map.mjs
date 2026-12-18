#!/usr/bin/env node
// ack3-coverage: the target's code files and how many accepted research documents name each, fewest first. The
// steering judge runs it to find code that nobody has looked at. It is a text count, not test coverage: a document
// "names" a file when it gives its path (or the end of it), or its file name when no other code file has that name.
import { readdir, readFile, stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const SKIP = new Set(['.git', 'node_modules', 'vendor', 'target', 'build', 'dist', 'out', 'cache', 'artifacts', 'coverage',
  '.venv', 'venv', '__pycache__', '.next', '.turbo'])
const CODE = /\.(?:sol|vy|rs|go|ts|tsx|js|jsx|mjs|cjs|py|move|cairo|c|h|cc|cpp|hpp|java|kt|swift|rb|cs|php|scala|zig|nr|circom)$/i
const TEST = /(?:^|\/)(?:test|tests|__tests__|spec|testdata|mocks?|fixtures?)(?:\/|$)|(?:_test\.go|\.t\.sol|\.(?:test|spec)\.[cm]?[jt]sx?|_test\.py|(?:^|\/)test_[^/]*\.py)$/i
const PATH_TOKEN = /[A-Za-z0-9_@.+-]+(?:\/[A-Za-z0-9_@.+-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}/g
const MAX_FILES = 20_000
const MAX_DOCUMENTS = 2_000
const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024
const MAX_LINES_BYTES = 4 * 1024 * 1024
export const MAX_ROWS = 400

async function walk(root, accept, limit) {
  const found = []
  const folders = ['']
  while (folders.length > 0 && found.length < limit) {
    const folder = folders.pop()
    let entries
    try { entries = await readdir(folder === '' ? root : `${root}/${folder}`, { withFileTypes: true }) } catch { continue }
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name, 'en'))) {
      const path = folder === '' ? entry.name : `${folder}/${entry.name}`
      if (entry.isDirectory()) { if (!SKIP.has(entry.name)) folders.push(path) } else if (entry.isFile() && accept(path)) found.push(path)
      if (found.length >= limit) break
    }
  }
  return found
}

async function lineCount(path) {
  try {
    if ((await stat(path)).size > MAX_LINES_BYTES) return null
    const text = await readFile(path, 'utf8')
    return text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  } catch { return null }
}

/** Every path a document names, with each shorter ending of it ("a/b/C.sol" also gives "b/C.sol" and "C.sol"). */
export function namedPaths(text) {
  const names = new Set()
  for (const match of text.matchAll(PATH_TOKEN)) {
    const parts = match[0].replace(/^\.\/+/, '').split('/')
    for (let index = 0; index < parts.length; index += 1) names.add(parts.slice(index).join('/'))
  }
  return names
}

/** Rows for `files` (paths relative to the source root) against the documents' text, fewest mentions first. */
export function coverageRows(files, documents) {
  const named = documents.map(namedPaths)
  const byName = new Map()
  for (const file of files) {
    const name = file.split('/').at(-1)
    byName.set(name, (byName.get(name) ?? 0) + 1)
  }
  return files.map(file => {
    const parts = file.split('/')
    const name = parts.at(-1)
    // The full path or an ending of two parts or more; the bare file name only when it is unique.
    const keys = parts.map((_, index) => parts.slice(index).join('/')).filter(key => key.includes('/') || byName.get(name) === 1)
    const mentions = named.filter(names => keys.some(key => names.has(key))).length
    return { file, mentions, test: TEST.test(file) }
  }).toSorted((left, right) => Number(left.test) - Number(right.test) || left.mentions - right.mentions
    || left.file.localeCompare(right.file, 'en'))
}

/** The accepted research documents, without the judge's own files (they name files it assigned, not covered ones). */
export async function researchDocuments(acceptedRoot) {
  const paths = await walk(`${acceptedRoot}/by-task`, path => /(?:^|\/)waves\/wave-\d+\/research-\d+\.md$/.test(path), MAX_DOCUMENTS)
  const documents = []
  for (const path of paths) {
    try {
      const absolute = `${acceptedRoot}/by-task/${path}`
      if ((await stat(absolute)).size > MAX_DOCUMENT_BYTES) continue
      const text = await readFile(absolute, 'utf8')
      if (!/^## Root-cause ledger\s*$/m.test(text)) documents.push(text)
    } catch {}
  }
  return documents
}

export async function coverageReport({ sourceRoot = '/workspace/source', acceptedRoot = '/workspace/accepted' } = {}) {
  const files = await walk(sourceRoot, path => CODE.test(path), MAX_FILES)
  const documents = await researchDocuments(acceptedRoot)
  const rows = coverageRows(files, documents)
  const shown = rows.slice(0, MAX_ROWS)
  const lines = []
  for (const row of shown) lines.push(`${String(row.mentions).padStart(8)}  ${String(await lineCount(`${sourceRoot}/${row.file}`) ?? '?').padStart(6)}  ${row.file}${row.test ? '  (test)' : ''}`)
  return [
    `ack3-coverage: ${files.length}${files.length >= MAX_FILES ? '+' : ''} code files under ${sourceRoot}, ${documents.length} accepted research documents.`,
    'mentions = research documents that name the file; 0 = nobody has looked at it. A text count, not test coverage.',
    'Tests come last. Keep to the audit scope.',
    'mentions   lines  file',
    ...lines,
    ...(rows.length > shown.length ? [`... ${rows.length - shown.length} more files, all with more mentions or tests`] : []),
  ].join('\n')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.includes('--help')) {
    console.log('Usage: ack3-coverage\nLists the target\'s code files with how many accepted research documents name each, fewest first.')
  } else {
    console.log(await coverageReport())
  }
}
