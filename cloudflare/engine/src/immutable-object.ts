import { sha256 } from './canonical.js'
import { readStoredJson } from './state-copy.js'
import { PermanentRunFailure, TransientRunFailure } from './run-errors.js'

/** Exact immutable writes reconcile lost acknowledgements without repeating their caller’s effect.
 * Large content may be given as its UTF-8 bytes; their readback is then compared by digest. */
export async function publishImmutableObject(bucket: R2Bucket, key: string, content: string | Uint8Array, digest: string, metadata: Record<string, string>): Promise<void> {
  const expected = { ...metadata }
  let object: R2ObjectBody | null, saved: string | null = null, savedDigest: string
  try {
    object = await bucket.get(key)
    if (object === null) {
      try {
        await bucket.put(key, content, { httpMetadata: { contentType: 'application/json' },
          customMetadata: expected, sha256: digest, onlyIf: { etagDoesNotMatch: '*' } })
      } catch { /* A lost acknowledgement or bucket lock is reconciled by exact readback. */ }
      object = await bucket.get(key)
    }
    if (object === null) throw new Error('immutable write has no durable object')
    if (typeof content === 'string') {
      saved = await object.text()
      savedDigest = await sha256(saved)
    } else savedDigest = (await readStoredJson(object)).sha256
  } catch (cause) { throw new TransientRunFailure('immutable artifact storage unavailable', { cause }) }
  if ((typeof content === 'string' && saved !== content) || savedDigest !== digest || object.checksums.toJSON().sha256 !== digest
    || Object.entries(expected).some(([key, value]) => object.customMetadata?.[key] !== value)) {
    throw new PermanentRunFailure('artifact content digest mismatch or metadata differs', 'integrity-failed')
  }
}

