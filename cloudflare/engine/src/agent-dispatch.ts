import { publishImmutableObject } from './immutable-object.js'
import type { AgentRequest } from './contracts.js'
import { canonicalJson, sha256 } from './canonical.js'
import { assertExecutionAuthority } from './execution-authority.js'
import { parseStateJson, readStoredJson } from './state-copy.js'
import { PermanentRunFailure, TransientRunFailure } from './run-errors.js'

/** Private execution evidence, not configuration or permission to launch. The
 * full admitted request and its native projection have different identities. */
export interface AgentDispatch {
  schemaVersion: 1
  dispatchDigest: string
  nativeRequestDigest: string
  request: AgentRequest
}

const digestPattern = /^[a-f0-9]{64}$/
function key(runId: string, digest: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(runId) || !digestPattern.test(digest)) {
    throw new TypeError('agent dispatch identity is invalid')
  }
  return `control/dispatches/${runId}/${digest}.json`
}

function invalid(): PermanentRunFailure {
  return new PermanentRunFailure('agent dispatch evidence is inconsistent', 'integrity-failed')
}

async function validate(value: AgentDispatch, runId: string, dispatchDigest: string): Promise<void> {
  try {
    const request = value.request
    if (value.schemaVersion !== 1 || value.dispatchDigest !== dispatchDigest
      || !digestPattern.test(value.nativeRequestDigest) || request.runId !== runId
      || request.executionAuthority === undefined || request.executionAuthority.executionId !== runId
      || request.execution === undefined || request.execution.taskExecutionId !== request.taskExecutionId
      || request.execution.releaseDigest !== request.releaseDigest
      || request.promptDigest !== await sha256(request.prompt)
      || await sha256(request) !== dispatchDigest) throw invalid()
    assertExecutionAuthority(request.executionAuthority)
  } catch { throw invalid() }
}

export class R2AgentDispatchStore {
  constructor(private readonly bucket: R2Bucket) {}

  /** Persist only the AgentRequest, never resolved credentials/process env.
   * Admission validation belongs to the caller; an orphan object is harmless. */
  async put(request: AgentRequest, nativeRequestDigest: string): Promise<void> {
    // Freeze before the first await so metadata, digest and bytes describe the
    // same request even if a caller subsequently reuses its object.
    const saved: AgentRequest = JSON.parse(canonicalJson(request))
    const dispatchDigest = await sha256(saved)
    const objectKey = key(saved.runId, dispatchDigest)
    const value: AgentDispatch = { schemaVersion: 1, dispatchDigest, nativeRequestDigest, request: saved }
    await validate(value, saved.runId, dispatchDigest)
    const content = canonicalJson(value), objectSha256 = await sha256(content)
    await publishImmutableObject(this.bucket, objectKey, content, objectSha256,
      { runId: saved.runId, dispatchDigest, nativeRequestDigest, objectSha256 })
  }

  /** Historical evidence remains readable after fencing or task completion. */
  /** A request carries its visible research (megabytes per dispatch). Readers of several
   * dispatches pass one string pool so that repeated research is held once. */
  async get(runId: string, dispatchDigest: string, strings?: Map<string, string>): Promise<AgentDispatch | null> {
    const objectKey = key(runId, dispatchDigest)
    let object: R2ObjectBody | null, stored: Awaited<ReturnType<typeof readStoredJson>>
    try {
      object = await this.bucket.get(objectKey)
      if (object === null) return null
      stored = await readStoredJson(object)
    } catch (cause) { throw new TransientRunFailure('agent dispatch evidence read failed', { cause }) }
    const objectSha256 = stored.sha256
    if (object.customMetadata?.runId !== runId || object.customMetadata?.dispatchDigest !== dispatchDigest
      || object.customMetadata?.objectSha256 !== objectSha256
      || object.checksums.toJSON().sha256 !== objectSha256) throw invalid()
    let value: AgentDispatch
    try { value = parseStateJson<AgentDispatch>(stored.text(), strings) } catch { throw invalid() }
    await validate(value, runId, dispatchDigest)
    // The stored bytes are exactly this value's canonical JSON (digest, not a second full text).
    if (object.customMetadata?.nativeRequestDigest !== value.nativeRequestDigest
      || await sha256(value) !== objectSha256) throw invalid()
    return value
  }
}
