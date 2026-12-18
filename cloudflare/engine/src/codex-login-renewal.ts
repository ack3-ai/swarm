import { CODEX_LOGIN_REFRESH_DAYS, codexLoginAgeDays, codexLoginFacts, codexLoginMismatch, sameCodexIdentity,
  type CodexLoginFacts } from './codex-login.js'
import { sha256 } from './canonical.js'
import { PermanentRunFailure, TransientRunFailure } from './run-errors.js'

// Optional (runtime var ACK3_CODEX_LOGIN_RENEWAL=on): the engine renews the Codex login itself, so no container
// ever does. Containers get the login without its refresh token; the full login is kept here, encrypted in R2
// with ACK3_CODEX_LOGIN_KEY, and starts from the uploaded login (the "seed") whenever a new one is uploaded.

/** From the Codex CLI 0.165.0 binary (the version in the image): its renewal endpoint and public client ID.
 * Codex sends a form with grant_type, refresh_token, client_id (and a refresh_reason this engine leaves out). */
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
/** Renew well before Codex would on its own (8 days), so a container never needs to. */
export const CODEX_RENEW_AFTER_DAYS = 6
const RENEW_BEFORE_ACCESS_EXPIRY_MS = 24 * 3_600_000
const USABLE_ACCESS_MARGIN_MS = 2 * 3_600_000
const LEASE_MS = 120_000
const STORE_TRIES = 3

interface StoredLogin {
  schemaVersion: 1
  binding: string
  seedDigest: string
  lastRefresh: string | null
  renewedAt: string
  iv: string
  ciphertext: string
}

interface Lease { owner: string, expiresAt: number }

type Log = (event: string, fields: Readonly<Record<string, unknown>>) => void

const bytesToBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const base64ToBytes = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), character => character.charCodeAt(0))

export function codexLoginKey(binding: string, name: 'current' | 'renewal-lease'): string {
  return `codex-login/${encodeURIComponent(binding)}/${name}.json`
}

/** The login a container gets: the same tokens without the refresh token, so only the engine can renew it. */
export function withoutRefreshToken(auth: string): string {
  const parsed = JSON.parse(auth) as { tokens?: Record<string, unknown> }
  return JSON.stringify({ ...parsed, tokens: { ...parsed.tokens, refresh_token: '' } })
}

export class CodexLoginKeeper {
  private readonly fetcher: typeof fetch
  private readonly now: () => number
  private readonly log: Log
  private key: Promise<CryptoKey> | undefined

  constructor(private readonly bucket: R2Bucket, private readonly keyText: string,
    options: { fetch?: typeof fetch, now?: () => number, log?: Log } = {}) {
    this.fetcher = options.fetch ?? ((input, init) => fetch(input, init))
    this.now = options.now ?? Date.now
    this.log = options.log ?? (() => {})
  }

  /** The full login to keep, and the copy to give a new container. Renews first when the login is getting old. */
  async loginFor(binding: string, seed: string, expectedAccountId?: string): Promise<{ full: string, container: string }> {
    await this.cryptoKey() // A bad key is a configuration error before anything is read or renewed.
    const seedDigest = await sha256(seed)
    const { login, etag } = await this.current(binding, seedDigest)
    let full = login ?? seed
    const facts = await this.facts(full, binding)
    if (this.needsRenewal(facts)) full = await this.renew(binding, seedDigest, full, facts, etag, expectedAccountId)
    return { full, container: withoutRefreshToken(full) }
  }

  needsRenewal(facts: CodexLoginFacts): boolean {
    const age = codexLoginAgeDays(facts, this.now())
    const expires = facts.accessExpiresAt === null ? null : Date.parse(facts.accessExpiresAt)
    return age === null || age >= CODEX_RENEW_AFTER_DAYS || (expires !== null && expires - this.now() < RENEW_BEFORE_ACCESS_EXPIRY_MS)
  }

  /** A login a container can use as it is: Codex will not renew it on start, and its access token stays valid for a while. */
  usable(facts: CodexLoginFacts): boolean {
    const age = codexLoginAgeDays(facts, this.now())
    const expires = facts.accessExpiresAt === null ? null : Date.parse(facts.accessExpiresAt)
    return age !== null && age < CODEX_LOGIN_REFRESH_DAYS - 0.5 && (expires === null || expires - this.now() > USABLE_ACCESS_MARGIN_MS)
  }

  private async facts(auth: string, binding: string): Promise<CodexLoginFacts> {
    const facts = await codexLoginFacts(auth)
    if (facts === null || facts.refreshDigest === null) {
      throw new PermanentRunFailure(`Codex login ${binding} has no renewable ChatGPT tokens; log in again`, 'missing-credentials')
    }
    return facts
  }

  private async renew(binding: string, seedDigest: string, full: string, facts: CodexLoginFacts, etag: string | null,
    expectedAccountId: string | undefined): Promise<string> {
    const lease = await this.acquireLease(binding)
    if (lease === null) {
      if (this.usable(facts)) return full
      throw new TransientRunFailure('Codex login renewal is in progress on another runtime')
    }
    try {
      // Another runtime may have renewed it while this one took the lease.
      const latest = await this.current(binding, seedDigest)
      if (latest.login !== null && latest.etag !== etag) {
        const latestFacts = await this.facts(latest.login, binding)
        if (!this.needsRenewal(latestFacts)) return latest.login
        full = latest.login
        facts = latestFacts
        etag = latest.etag
      }
      const parsed = JSON.parse(full) as { tokens: Record<string, unknown> }
      let response: Response
      try {
        response = await this.fetcher(CODEX_TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: String(parsed.tokens.refresh_token),
            client_id: CODEX_CLIENT_ID }).toString(),
        })
      } catch (error) {
        this.log('codex-login-renewal-failed', { binding, status: null, error: error instanceof Error ? error.name : 'unknown' })
        if (this.usable(facts)) return full
        throw new TransientRunFailure('Codex login renewal could not reach the login service', { cause: error })
      }
      const body = response.ok ? await response.json().catch(() => null) as Record<string, unknown> | null : null
      const tokens = body === null ? {} : Object.fromEntries(['id_token', 'access_token', 'refresh_token']
        .filter(name => typeof body[name] === 'string' && body[name] !== '').map(name => [name, body[name] as string]))
      if (!response.ok || tokens.access_token === undefined) {
        this.log('codex-login-renewal-failed', { binding, status: response.status })
        if (this.usable(facts)) return full
        throw new PermanentRunFailure(`Codex login renewal failed (HTTP ${response.status}); log in again and upload the login`,
          'missing-credentials')
      }
      const next = JSON.stringify({ ...parsed, tokens: { ...parsed.tokens, ...tokens }, last_refresh: new Date(this.now()).toISOString() })
      const nextFacts = await codexLoginFacts(next)
      if (nextFacts === null || !sameCodexIdentity(facts, nextFacts) || codexLoginMismatch(nextFacts, expectedAccountId) !== null) {
        this.log('codex-login-renewal-refused', { binding })
        throw new PermanentRunFailure(`renewed Codex login ${binding} names another account; log in again`, 'invalid-configuration')
      }
      // The old refresh token is spent now: the new login must be stored, or it is lost.
      await this.store(binding, seedDigest, next, nextFacts.lastRefresh, etag)
      this.log('codex-login-renewed', { binding, lastRefresh: nextFacts.lastRefresh, refreshTokenReplaced: tokens.refresh_token !== undefined })
      return next
    } finally {
      await this.releaseLease(binding, lease)
    }
  }

  private async current(binding: string, seedDigest: string): Promise<{ login: string | null, etag: string | null }> {
    const object = await this.bucket.get(codexLoginKey(binding, 'current'))
    if (object === null) return { login: null, etag: null }
    let stored: StoredLogin
    try { stored = JSON.parse(await object.text()) as StoredLogin } catch {
      this.log('codex-login-unreadable', { binding })
      return { login: null, etag: object.etag }
    }
    // A newly uploaded login replaces the renewed one: it is the operator's latest.
    if (stored.schemaVersion !== 1 || stored.binding !== binding || stored.seedDigest !== seedDigest) return { login: null, etag: object.etag }
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(stored.iv), additionalData: this.aad(binding, seedDigest) },
        await this.cryptoKey(), base64ToBytes(stored.ciphertext))
      return { login: new TextDecoder().decode(plain), etag: object.etag }
    } catch {
      this.log('codex-login-undecryptable', { binding })
      return { login: null, etag: object.etag }
    }
  }

  private async store(binding: string, seedDigest: string, login: string, lastRefresh: string | null, etag: string | null): Promise<void> {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad(binding, seedDigest) },
      await this.cryptoKey(), new TextEncoder().encode(login)))
    const record: StoredLogin = { schemaVersion: 1, binding, seedDigest, lastRefresh, renewedAt: new Date(this.now()).toISOString(),
      iv: bytesToBase64(iv), ciphertext: bytesToBase64(ciphertext) }
    let lastError: unknown
    for (let attempt = 0; attempt < STORE_TRIES; attempt += 1) {
      try {
        // Only this lease holder writes; the condition still refuses a write over a version it did not read.
        const written = await this.bucket.put(codexLoginKey(binding, 'current'), JSON.stringify(record), {
          httpMetadata: { contentType: 'application/json' },
          onlyIf: etag === null ? { etagDoesNotMatch: '*' } : { etagMatches: etag },
        })
        if (written !== null) return
        lastError = new Error('stored login changed during renewal')
        break
      } catch (error) { lastError = error }
    }
    this.log('codex-login-store-failed', { binding })
    throw new PermanentRunFailure(`renewed Codex login ${binding} could not be stored; log in again`, 'missing-credentials', { cause: lastError })
  }

  private async acquireLease(binding: string): Promise<Lease | null> {
    const key = codexLoginKey(binding, 'renewal-lease')
    const lease: Lease = { owner: crypto.randomUUID(), expiresAt: this.now() + LEASE_MS }
    if (await this.bucket.put(key, JSON.stringify(lease), { onlyIf: { etagDoesNotMatch: '*' } }) !== null) return lease
    const existing = await this.bucket.get(key)
    if (existing === null) return null
    let held: Lease | null = null
    try { held = JSON.parse(await existing.text()) as Lease } catch { /* An unreadable lease is taken over like an expired one. */ }
    if (held !== null && Number.isFinite(held.expiresAt) && held.expiresAt > this.now()) return null
    return await this.bucket.put(key, JSON.stringify(lease), { onlyIf: { etagMatches: existing.etag } }) !== null ? lease : null
  }

  private async releaseLease(binding: string, lease: Lease): Promise<void> {
    const key = codexLoginKey(binding, 'renewal-lease')
    try {
      const existing = await this.bucket.get(key)
      if (existing !== null && (JSON.parse(await existing.text()) as Lease).owner === lease.owner) await this.bucket.delete(key)
    } catch { /* The lease expires on its own. */ }
  }

  private aad(binding: string, seedDigest: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(`codex-login:${binding}:${seedDigest}`)
  }

  private cryptoKey(): Promise<CryptoKey> {
    this.key ??= (async () => {
      let bytes: Uint8Array<ArrayBuffer>
      try { bytes = base64ToBytes(this.keyText.trim()) } catch { bytes = new Uint8Array() }
      if (bytes.byteLength !== 32) {
        throw new PermanentRunFailure('ACK3_CODEX_LOGIN_KEY must be 32 random bytes in base64', 'invalid-configuration')
      }
      return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
    })()
    return this.key
  }
}
