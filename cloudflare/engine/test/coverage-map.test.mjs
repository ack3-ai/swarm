import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { coverageReport, coverageRows, namedPaths } from '../container/coverage-map.mjs'

// ack3-coverage: the steering judge's list of code files with how many accepted research documents name each.
test('a document names a file by its path, an ending of it, or a unique file name', () => {
  assert.deepEqual([...namedPaths('See `./src/a/Vault.sol:42` and lib.rs.')].toSorted(),
    ['Vault.sol', 'a/Vault.sol', 'lib.rs', 'src/a/Vault.sol'])
  const rows = coverageRows(['src/a/Vault.sol', 'src/b/lib.rs', 'src/c/lib.rs', 'src/Token.sol', 'test/Vault.t.sol'],
    ['Vault.sol: reentrancy in withdraw', 'a/Vault.sol again; c/lib.rs overflow', 'lib.rs is ambiguous'])
  assert.deepEqual(rows.map(row => [row.file, row.mentions, row.test]), [
    ['src/b/lib.rs', 0, false], ['src/Token.sol', 0, false], ['src/c/lib.rs', 1, false], ['src/a/Vault.sol', 2, false],
    ['test/Vault.t.sol', 0, true]])
})

test('the report skips dependency folders and the judge\'s own files, and the command runs extensionless', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ack3-coverage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'source'), accepted = join(dir, 'accepted')
  for (const [path, text] of [['src/Vault.sol', 'a\nb\n'], ['src/Pool.sol', 'a\n'], ['node_modules/x/index.js', ''], ['README.md', '']]) {
    mkdirSync(join(source, path, '..'), { recursive: true })
    writeFileSync(join(source, path), text)
  }
  const doc = (task, text) => {
    mkdirSync(join(accepted, 'by-task', task, 'waves', 'wave-0'), { recursive: true })
    writeFileSync(join(accepted, 'by-task', task, 'waves', 'wave-0', 'research-1.md'), text)
  }
  doc('pool-a-wave-0-research-1', '# Research\nsrc/Vault.sol:1 checked.\n')
  doc('pool-judge-wave-0-research-1', '# Steering\n\n## Root-cause ledger\n\nAssign src/Pool.sol.\n')
  return coverageReport({ sourceRoot: source, acceptedRoot: accepted }).then(report => {
    assert.match(report, /2 code files under .*, 1 accepted research documents/)
    assert.match(report, /\n {7}0 {7}1 {2}src\/Pool\.sol\n {7}1 {7}2 {2}src\/Vault\.sol/)
    assert.doesNotMatch(report, /node_modules|README/)
    const command = join(dir, 'ack3-coverage')
    copyFileSync(new URL('../container/coverage-map.mjs', import.meta.url), command)
    assert.match(execFileSync(process.execPath, [command, '--help'], { encoding: 'utf8' }), /^Usage: ack3-coverage/)
  })
})
