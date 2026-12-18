import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { buildSubmissionCheckBundle, submissionCheckBundlePath } from '../tools/build-submission-check.mjs'

test('the committed ack3-submit bundle matches src/submission-check.ts', async () => {
  assert.ok(await readFile(submissionCheckBundlePath, 'utf8') === await buildSubmissionCheckBundle(),
    'container/submission-check.bundle.mjs is stale: run node tools/build-submission-check.mjs')
})

test('the ack3-submit bundle holds no steering prompt text, so editing those texts needs no new image', async () => {
  const bundle = await readFile(submissionCheckBundlePath, 'utf8')
  assert.ok(bundle.includes('// src/steering-check.ts'), 'the bundle should hold the steering hand-off checks')
  assert.ok(!bundle.includes('// src/steering.ts'), 'src/steering.ts (prompt texts) must not be bundled: import from steering-check.ts')
})
