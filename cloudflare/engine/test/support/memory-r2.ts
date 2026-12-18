/** Shared artifact-storage double. Raw bytes remain editable for corruption tests;
 * spies allow failures before or after an otherwise real in-memory write. */
/** The artifacts bucket's lock rules (cloudflare/terraform/storage.tf). R2 refuses any write to an
 * existing key under them, even a conditional one, with error 10069. */
export const LOCKED_PREFIXES = ['checkpoints/sha256/', 'artifacts/'] as const

export function memoryR2(lockedPrefixes: readonly string[] = LOCKED_PREFIXES) {
  const objects = new Map<string, { content: string; customMetadata: Record<string, string>; checksum: string }>()
  const r2 = {
    put: async (key: string, value: string | Uint8Array, options: R2PutOptions = {}) => {
      if (objects.has(key) && lockedPrefixes.some(prefix => key.startsWith(prefix))) {
        throw new Error('put: The object is locked by the bucket policy. (10069)')
      }
      if (objects.has(key) && options.onlyIf !== undefined) return null
      objects.set(key, { content: typeof value === 'string' ? value : new TextDecoder().decode(value),
        customMetadata: options.customMetadata!, checksum: options.sha256 as string })
      return {}
    },
    get: async (key: string) => {
      const object = objects.get(key)
      return object === undefined ? null : { text: async () => object.content, customMetadata: object.customMetadata,
        arrayBuffer: async () => new TextEncoder().encode(object.content).buffer,
        size: new TextEncoder().encode(object.content).byteLength,
        checksums: { toJSON: () => ({ sha256: object.checksum }) } }
    },
    head: async (key: string): Promise<unknown> => r2.get(key),
  }
  return { objects, r2, bucket: r2 as unknown as R2Bucket }
}
