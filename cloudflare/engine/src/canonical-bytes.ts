import { createHash } from 'node:crypto'
import { compareText } from './text-order.js'

const encoder = new TextEncoder()
const arrayIndexLike = /^(?:0|[1-9][0-9]*)$/
const letterOrDigitKey = /^[A-Za-z0-9]+$/
/** What the writer needs to know about a key name: its JSON form with the colon, whether it is
 * integer-like, and its lower-case form when plain character order decides its place. */
interface KeyName { key: string, json: string, folded: string | null, indexLike: boolean }
// Records repeat a small set of key names; what is known about each is cached (bounded).
const keyNames = new Map<string, KeyName>()
function keyName(key: string): KeyName {
  let name = keyNames.get(key)
  if (name === undefined) {
    name = { key, json: `${JSON.stringify(key)}:`, folded: letterOrDigitKey.test(key) ? key.toLowerCase() : null,
      indexLike: arrayIndexLike.test(key) }
    if (key.length <= 128) {
      if (keyNames.size >= 8192) keyNames.clear()
      keyNames.set(key, name)
    }
  }
  return name
}

/** The same order as compareText. ASCII letters and digits order by character with case ignored;
 * only keys that differ in case alone, or hold other characters, need the collator. */
function compareNames(left: KeyName, right: KeyName): number {
  return left.folded === null || right.folded === null || left.folded === right.folded
    ? compareText(left.key, right.key) : left.folded < right.folded ? -1 : 1
}
export const compareKeys = (left: string, right: string): number => compareNames(keyName(left), keyName(right))

/** Thrown inside a strict walk when the value is not plain JSON data. */
export const notPlainData = Symbol('not plain data')

// Match canonicalJson's normalization and JavaScript property order without
// building a second normalized object graph or one full UTF-16 JSON string.
// Strict mode serves sha256 and canonicalJson: it stops (throws notPlainData)
// where the historical path differs or must decide (toJSON, class instances,
// functions, symbols, bigints, cycles), so the caller can use that path instead.
function writeChunks(value: unknown, emit: (chunk: string) => void, strict = false): void {
  const parents = new Set<object>()
  let text = ''
  // A direct visitor avoids forwarding every small token through a generator
  // at each enclosing object/array depth.
  const visit = (entry: unknown): void => {
    if (typeof entry === 'string') text += JSON.stringify(entry)
    else if (entry !== null && typeof entry === 'object') {
      if (strict) {
        if (parents.has(entry) || 'toJSON' in entry) throw notPlainData
        if (!Array.isArray(entry)) {
          const prototype = Object.getPrototypeOf(entry)
          if (prototype !== Object.prototype && prototype !== null) throw notPlainData
        }
      } else if (parents.has(entry)) throw new TypeError('canonical values cannot contain cycles')
      parents.add(entry)
      if (Array.isArray(entry)) {
        text += '['
        for (let i = 0; i < entry.length; i++) {
          if (i > 0) text += ','
          const child: unknown = entry[i], kind = typeof child
          if (kind === 'function' || kind === 'symbol') {
            if (strict) throw notPlainData
            text += 'null'
          } else if (child === undefined) text += 'null'
          else visit(child)
        }
        text += ']'
      } else {
        // Stored records are read back with their keys in order already, so check before sorting.
        const keys = Object.keys(entry)
        let names = new Array<KeyName>(keys.length), sorted = true, indexLike = false
        for (let i = 0; i < keys.length; i++) {
          const name = names[i] = keyName(keys[i]!)
          if (name.indexLike) indexLike = true
          if (sorted && i > 0 && compareNames(names[i - 1]!, name) > 0) sorted = false
        }
        if (!sorted) names.sort(compareNames)
        // Integer-like keys follow JavaScript property order (ascending, first), as
        // Object.fromEntries places them.
        if (indexLike) names = Object.keys(Object.fromEntries(names.map(name => [name.key, null]))).map(keyName)
        text += '{'
        let first = true
        for (const name of names) {
          const child: unknown = (entry as Record<string, unknown>)[name.key], kind = typeof child
          if (kind === 'function' || kind === 'symbol') {
            if (strict) throw notPlainData
            continue
          }
          if (child === undefined) continue
          if (first) first = false
          else text += ','
          text += name.json
          visit(child)
        }
        text += '}'
      }
      parents.delete(entry)
    } else if (typeof entry === 'number') {
      if (!Number.isFinite(entry)) throw new TypeError('canonical values cannot contain non-finite numbers')
      text += JSON.stringify(entry)
    } else if (entry === null || typeof entry === 'boolean') text += String(entry)
    else {
      if (strict) throw notPlainData
      const other = JSON.stringify(entry)
      if (other === undefined) throw new TypeError('canonical root must be JSON serializable')
      text += other
    }
    if (text.length >= 64 * 1024) {
      emit(text)
      text = ''
    }
  }
  visit(value)
  if (text.length > 0) emit(text)
}

/** Canonical JSON text of plain data, or null where the historical canonicalJson must decide. */
export function plainCanonicalJson(value: unknown): string | null {
  let text = ''
  try { writeChunks(value, chunk => { text += chunk }, true) } catch (error) {
    if (error === notPlainData) return null
    throw error
  }
  return text
}

/** Digest of plain data's canonical JSON, or null where the historical path must decide. */
export function plainCanonicalJsonDigest(value: unknown): string | null {
  const hash = createHash('sha256')
  try { writeChunks(value, chunk => { hash.update(encoder.encode(chunk)) }, true) } catch (error) {
    if (error === notPlainData) return null
    throw error
  }
  return hash.digest('hex')
}

/** Hash canonical JSON data without buffering its full encoded form. */
export function canonicalJsonDigest(value: unknown): string {
  const hash = createHash('sha256')
  writeChunks(value, chunk => { hash.update(encoder.encode(chunk)) })
  return hash.digest('hex')
}

/** One UTF-8 upload buffer, with scratch space bounded by the largest field. */
export function canonicalJsonBytes(value: unknown): { bytes: Uint8Array, digest: string } {
  const hash = createHash('sha256')
  let length = 0
  writeChunks(value, chunk => {
    const encoded = encoder.encode(chunk)
    hash.update(encoded)
    length += encoded.byteLength
  })
  const bytes = new Uint8Array(length)
  let offset = 0
  writeChunks(value, chunk => {
    const encoded = encoder.encode(chunk)
    bytes.set(encoded, offset)
    offset += encoded.byteLength
  })
  return { bytes, digest: hash.digest('hex') }
}
