import { describe, expect, it } from 'vitest'
import { jsonTextFromBytes, parseStateJson, readStoredJson } from '../src/state-copy.js'
import { canonicalJson, sameCanonicalJson, sha256 } from '../src/canonical.js'

const bytes = (text: string) => new TextEncoder().encode(text)
// V8 keeps one-byte strings for Latin-1 text; any wider character widens the whole string.
const oneByte = (text: string) => [...text].every(character => character.charCodeAt(0) <= 0xff)

describe('stored JSON text', () => {
  it('parses to the same value as the stored text, as one-byte text', () => {
    for (const value of [
      { plain: 'ascii only', n: 1 },
      { research: '§ 3 — Δ ≤ 2', nested: [{ note: 'émoji 🦀 and 中文' }], quote: '"\\\n', body: 'x'.repeat(2000) },
      { key: 'é', list: ['—', '§', ''], body: 'y'.repeat(2000) },
    ]) {
      const stored = canonicalJson(value)
      const text = jsonTextFromBytes(bytes(stored))
      expect(JSON.parse(text)).toEqual(value)
      expect(canonicalJson(parseStateJson(text))).toBe(stored)
      expect(oneByte(text)).toBe(true)
    }
  })

  it('decodes mostly non-ASCII or backslash-adjacent text as stored', () => {
    const wide = canonicalJson({ text: '中文'.repeat(50) })
    expect(jsonTextFromBytes(bytes(wide))).toBe(wide)
    const adjacent = '{"a":"\\\\§"}'
    expect(jsonTextFromBytes(bytes(adjacent))).toBe(adjacent)
    expect(JSON.parse(jsonTextFromBytes(bytes(adjacent)))).toEqual({ a: '\\§' })
  })

  it('rejects invalid UTF-8 instead of replacing it', () => {
    expect(() => jsonTextFromBytes(new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x22, 0x7d]))).toThrow()
    expect(() => jsonTextFromBytes(new Uint8Array([0x22, 0xff, 0x22]))).toThrow()
  })

  it('digests the exact stored bytes', async () => {
    const stored = canonicalJson({ research: '§ — Δ' })
    const read = await readStoredJson({ text: async () => stored, arrayBuffer: async () => bytes(stored).buffer })
    expect(read.sha256).toBe(await sha256(stored))
    expect(JSON.parse(read.text())).toEqual(JSON.parse(stored))
    const legacy = await readStoredJson({ text: async () => stored })
    expect(legacy.sha256).toBe(read.sha256)
    expect(legacy.text()).toBe(stored)
  })
})

describe('canonical comparison', () => {
  it('agrees with canonical text equality', () => {
    const records = [{ b: 1, a: '§ —' }, { list: [1, 2, { z: null }] }]
    expect(sameCanonicalJson(records, [{ a: '§ —', b: 1 }, { list: [1, 2, { z: null }] }])).toBe(true)
    expect(sameCanonicalJson(records, records.slice(0, 1))).toBe(false)
    expect(sameCanonicalJson(Object.freeze([...records]), records)).toBe(true)
    expect(sameCanonicalJson(undefined, undefined)).toBe(true)
    expect(sameCanonicalJson({ a: 1 }, null)).toBe(false)
  })
})
