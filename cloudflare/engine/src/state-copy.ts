import { deepClone } from './canonical.js'

const arrayIndexLike = /^(?:0|[1-9][0-9]*)$/

/** Snapshots repeat evidence in artifacts, checkpoints and journal entries.
 * Share equal immutable strings while preserving independent JSON containers.
 * The pool belongs to this parse, or to one caller reading several related
 * objects (a command's dispatches repeat the same visible research); it never
 * outlives that caller. */
export function parseStateJson<T>(content: string, strings = new Map<string, string>()): T {
  const root: unknown = JSON.parse(content)
  if (root === null || typeof root !== 'object') return (typeof root === 'string' ? shareString(root, strings) : root) as T
  // Sharing in place gives the same result as a JSON.parse reviver, which runs a callback for
  // every number and container too and takes about four times as long.
  const pending: (Record<string, unknown> | unknown[])[] = [root as Record<string, unknown>]
  while (pending.length > 0) {
    const container = pending.pop() as Record<string, unknown>
    for (const key of Object.keys(container)) {
      const entry = container[key]
      if (typeof entry === 'string') container[key] = shareString(entry, strings)
      else if (entry !== null && typeof entry === 'object') pending.push(entry as Record<string, unknown>)
    }
  }
  return root as T
}

function shareString(value: string, strings: Map<string, string>): string {
  const shared = strings.get(value)
  if (shared !== undefined) return shared
  strings.set(value, value)
  return value
}

// RunState is JSON data. Copy its containers without re-allocating every
// immutable string (structuredClone duplicates large protocol strings). A caller
// importing several parsed snapshots can share equal strings within its own
// short-lived pool; object/array containers remain independently mutable.
export function copyState<T>(value: T, copies = new Map<object, unknown>(), strings?: Map<string, string>): T {
  if (typeof value === 'string' && strings !== undefined) {
    const shared = strings.get(value)
    if (shared !== undefined) return shared as T
    strings.set(value, value)
    return value
  }
  if (value === null || typeof value !== 'object') return value
  if (copies.has(value)) return copies.get(value) as T
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype
    && Object.getPrototypeOf(value) !== null) return deepClone(value)
  const array = Array.isArray(value)
  const copy: Record<string, unknown> | unknown[] = array ? new Array(value.length) : {}
  copies.set(value, copy)
  for (const key of Object.keys(value)) {
    const entry = copyState((value as Record<string, unknown>)[key], copies, strings)
    // Plain assignment creates the same own data property, much faster. Only a
    // "__proto__" key, or a non-index key on an array, needs defineProperty.
    if (array ? arrayIndexLike.test(key) : key !== '__proto__') (copy as Record<string, unknown>)[key] = entry
    else Object.defineProperty(copy, key, { value: entry, enumerable: true, writable: true, configurable: true })
  }
  return copy as T
}

/** Freeze shared, verified data in place so a reader that tries to change it fails at once
 * instead of corrupting the copy other readers share. Returns the same value. */
export function deepFreeze<T>(value: T): T {
  const pending: unknown[] = [value]
  while (pending.length > 0) {
    const entry = pending.pop()
    if (entry === null || typeof entry !== 'object' || Object.isFrozen(entry)) continue
    Object.freeze(entry)
    for (const key of Object.keys(entry)) pending.push((entry as Record<string, unknown>)[key])
  }
  return value
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Stored UTF-8 JSON as text a large state can afford. One non-ASCII character makes a whole
 * decoded string two bytes per character, doubling a multi-megabyte state's transient text. Every
 * non-ASCII character can only stand inside a JSON string, where its \u escape parses to the same
 * value, so such text is decoded as one-byte ASCII with those escapes. Invalid UTF-8 throws. */
export function jsonTextFromBytes(bytes: Uint8Array): string {
  const sequences: { at: number, length: number, escaped: string }[] = []
  let size = bytes.length
  for (let index = 0; index < bytes.length; index++) {
    const lead = bytes[index]!
    if (lead < 0x80) continue
    const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0
    // A backslash before it, an invalid lead, or mostly non-ASCII text: decode as stored.
    if (length === 0 || bytes[index - 1] === 0x5c || (sequences.length + 1) * 12 > bytes.length) return strictUtf8.decode(bytes)
    const character = strictUtf8.decode(bytes.subarray(index, index + length))
    let escaped = ''
    for (let unit = 0; unit < character.length; unit++) escaped += `\\u${character.charCodeAt(unit).toString(16).padStart(4, '0')}`
    sequences.push({ at: index, length, escaped })
    size += escaped.length - length
    index += length - 1
  }
  if (sequences.length === 0) return strictUtf8.decode(bytes)
  const ascii = new Uint8Array(size)
  let from = 0, to = 0
  for (const sequence of sequences) {
    ascii.set(bytes.subarray(from, sequence.at), to)
    to += sequence.at - from
    for (let unit = 0; unit < sequence.escaped.length; unit++) ascii[to++] = sequence.escaped.charCodeAt(unit)
    from = sequence.at + sequence.length
  }
  ascii.set(bytes.subarray(from), to)
  return strictUtf8.decode(ascii)
}

/** A stored JSON object's digest over its exact bytes, and its text on demand (see jsonTextFromBytes).
 * Objects without byte access (older doubles) keep the decoded-text path. */
export async function readStoredJson(object: { text(): Promise<string>, arrayBuffer?: () => Promise<ArrayBuffer> }):
  Promise<{ sha256: string, text: () => string }> {
  if (typeof object.arrayBuffer !== 'function') {
    const content = await object.text()
    return { sha256: await digestHex(new TextEncoder().encode(content)), text: () => content }
  }
  const bytes = new Uint8Array(await object.arrayBuffer())
  return { sha256: await digestHex(bytes), text: () => jsonTextFromBytes(bytes) }
}

async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  let hex = ''
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0')
  return hex
}
