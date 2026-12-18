import { sha256 } from './canonical.js'

// Facts about a Codex login (auth.json) that the engine can read without using it: who it belongs to,
// when Codex last refreshed it, and a digest of its refresh token. Tokens never leave this module.
// Optional renewal by the engine itself is in codex-login-renewal.ts (ACK3_CODEX_LOGIN_RENEWAL=on).

/** Codex refreshes a login on start once its last refresh is this many days old, which spends the stored
 * refresh token for every other copy of the same login. */
export const CODEX_LOGIN_REFRESH_DAYS = 8

export interface CodexLoginFacts {
  accountId: string | null
  /** False when the login's account field and its tokens name different accounts (a tampered or mixed login). */
  accountConsistent: boolean
  email: string | null
  userId: string | null
  lastRefresh: string | null
  accessExpiresAt: string | null
  refreshDigest: string | null
}

const AUTH_CLAIM = 'https://api.openai.com/auth'

function payload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const text = new TextDecoder().decode(Uint8Array.from(atob(parts[1]!.replaceAll('-', '+').replaceAll('_', '/')
      .padEnd(Math.ceil(parts[1]!.length / 4) * 4, '=')), character => character.charCodeAt(0)))
    const value = JSON.parse(text) as unknown
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

const text = (value: unknown): string | null => typeof value === 'string' && value.trim() !== '' ? value : null

/** The facts of a login, or null when it is not a Codex ChatGPT login at all. */
export async function codexLoginFacts(auth: string): Promise<CodexLoginFacts | null> {
  let parsed: unknown
  try { parsed = JSON.parse(auth) } catch { return null }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const tokens = (parsed as { tokens?: unknown }).tokens
  if (tokens === null || typeof tokens !== 'object' || Array.isArray(tokens)) return null
  const { id_token: idToken, access_token: accessToken, refresh_token: refreshToken, account_id: accountId } =
    tokens as Record<string, unknown>
  const identity = payload(idToken), access = payload(accessToken)
  const identityAuth = identity?.[AUTH_CLAIM] as Record<string, unknown> | undefined
  const accessAuth = access?.[AUTH_CLAIM] as Record<string, unknown> | undefined
  const expires = typeof access?.exp === 'number' && Number.isFinite(access.exp) ? new Date(access.exp * 1_000) : null
  const lastRefresh = text((parsed as { last_refresh?: unknown }).last_refresh)
  const accounts = [text(accountId), text(identityAuth?.chatgpt_account_id), text(accessAuth?.chatgpt_account_id)]
    .filter((value): value is string => value !== null).map(value => value.toLowerCase())
  return {
    accountId: accounts[0] ?? null,
    accountConsistent: new Set(accounts).size <= 1,
    email: text(identity?.email),
    userId: text(accessAuth?.chatgpt_user_id) ?? text(identityAuth?.chatgpt_user_id) ?? text(access?.sub),
    lastRefresh: lastRefresh !== null && Number.isFinite(Date.parse(lastRefresh)) ? new Date(lastRefresh).toISOString() : null,
    accessExpiresAt: expires === null || !Number.isFinite(expires.getTime()) ? null : expires.toISOString(),
    refreshDigest: text(refreshToken) === null ? null : await sha256(refreshToken as string),
  }
}

/** Why a login cannot be the expected account, or null. Only a claim that is present and different counts. */
export function codexLoginMismatch(facts: CodexLoginFacts, expectedAccountId: string | undefined): string | null {
  if (!facts.accountConsistent) return 'the login\'s account field and its tokens name different accounts'
  // Deployment checks the runtime's workspace ID is a UUID; anything else is not a usable expectation.
  if (expectedAccountId === undefined || !/^[a-f0-9-]{36}$/i.test(expectedAccountId)) return null
  if (facts.accountId !== null && facts.accountId.toLowerCase() !== expectedAccountId.toLowerCase()) {
    return 'the login belongs to another ChatGPT workspace'
  }
  return null
}

/** Days since Codex last refreshed the login, or null when the login does not say. */
export function codexLoginAgeDays(facts: CodexLoginFacts, now = Date.now()): number | null {
  if (facts.lastRefresh === null) return null
  return Math.max(0, (now - Date.parse(facts.lastRefresh)) / 86_400_000)
}

/** Whether two logins name the same account and user (absent claims do not count against it). */
export function sameCodexIdentity(left: CodexLoginFacts, right: CodexLoginFacts): boolean {
  const same = (a: string | null, b: string | null) => a === null || b === null || a.toLowerCase() === b.toLowerCase()
  return left.accountConsistent && right.accountConsistent && same(left.accountId, right.accountId)
    && same(left.email, right.email) && same(left.userId, right.userId)
}
