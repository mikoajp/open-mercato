// Client side of the account-create `Idempotency-Key` (lib/idempotency.ts,
// spec "Approved account-create migration"): read the scope's epoch and issue
// date from `GET /api/ledger/idempotency`, mint `<epoch>.<issue date>.<random>`
// with 128 random bits, and save it with the create intent before sending.
// A repeated request for the same intent and payload reuses the saved key, so
// a retry after a lost response is replayed instead of creating twice. The key
// is released only on a terminal answer (2xx, or a 4xx that is not about the
// key itself being unknown/pending).
//
// Saved in localStorage (per viewer) so it survives a page reload; every
// access is guarded, and without storage the key still lives for the page.

import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

export type LedgerIdempotentIntent = 'ledger.accounts.create' | 'ledger.accounts.import_default_chart' | 'ledger.journal_entries.post'

type SavedKey = { digest: string; key: string }

const STORAGE_PREFIX = 'om.ledger.idempotency.'
const memory = new Map<string, SavedKey>()

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

export function intentDigest(payload: unknown): string {
  return JSON.stringify(canonical(payload ?? null))
}

function readSaved(intent: LedgerIdempotentIntent): SavedKey | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_PREFIX + intent)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SavedKey>
      if (typeof parsed.digest === 'string' && typeof parsed.key === 'string') return { digest: parsed.digest, key: parsed.key }
    }
  } catch {
    // Storage unavailable or corrupt: fall back to the in-memory copy.
  }
  return memory.get(intent) ?? null
}

function writeSaved(intent: LedgerIdempotentIntent, saved: SavedKey | null): void {
  if (saved) memory.set(intent, saved)
  else memory.delete(intent)
  try {
    if (saved) globalThis.localStorage?.setItem(STORAGE_PREFIX + intent, JSON.stringify(saved))
    else globalThis.localStorage?.removeItem(STORAGE_PREFIX + intent)
  } catch {
    // Storage unavailable: the in-memory copy still covers this page.
  }
}

function randomPart(): string {
  const bytes = new Uint8Array(16)
  globalThis.crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function mintKey(): Promise<string> {
  const call = await apiCall<{ epoch?: string; issueDate?: string }>('/api/ledger/idempotency')
  const epoch = call.result?.epoch
  const issueDate = call.result?.issueDate
  if (!call.ok || !epoch || !issueDate) {
    throw new Error('[internal] ledger idempotency parameters unavailable')
  }
  return `${epoch}.${issueDate}.${randomPart()}`
}

/**
 * The key for `intent` and `payload`: the saved one when the same payload is
 * being sent again, otherwise a freshly minted key saved before it is used.
 */
export async function acquireIdempotencyKey(intent: LedgerIdempotentIntent, payload: unknown): Promise<string> {
  const digest = intentDigest(payload)
  const saved = readSaved(intent)
  if (saved && saved.digest === digest) return saved.key
  const key = await mintKey()
  writeSaved(intent, { digest, key })
  return key
}

export function releaseIdempotencyKey(intent: LedgerIdempotentIntent): void {
  writeSaved(intent, null)
}

/** Codes after which the saved key must be kept for a retry with the same key. */
const KEEP_KEY_CODES = new Set(['idempotency_outcome_unknown'])

/**
 * Whether the response settles the intent (release the key): any 2xx, and any
 * 4xx except "outcome unknown". A 5xx or a network failure keeps the key.
 */
export function settlesIntent(status: number, code: string | null): boolean {
  if (status >= 200 && status < 300) return true
  if (status >= 400 && status < 500) return !(code && KEEP_KEY_CODES.has(code))
  return false
}

export const IDEMPOTENCY_ERROR_CODES = [
  'idempotency_key_required',
  'idempotency_key_invalid',
  'idempotency_key_mismatch',
  'idempotency_key_expired',
  'idempotency_key_unverifiable',
  'idempotency_outcome_unknown',
] as const

export type IdempotencyErrorCode = (typeof IDEMPOTENCY_ERROR_CODES)[number]

export function readIdempotencyErrorCode(body: unknown): IdempotencyErrorCode | null {
  const code = body && typeof body === 'object' ? (body as { error?: unknown }).error : null
  return typeof code === 'string' && (IDEMPOTENCY_ERROR_CODES as readonly string[]).includes(code)
    ? (code as IdempotencyErrorCode)
    : null
}

type Translate = (key: string, fallback?: string, params?: Record<string, string | number>) => string

/** Localized message for an idempotency refusal. */
export function idempotencyErrorMessage(code: IdempotencyErrorCode, t: Translate): string {
  switch (code) {
    case 'idempotency_outcome_unknown':
      return t('ledger.accounts.idempotency.outcomeUnknown', 'The previous attempt is still being processed. Try again in a moment; it will not create a duplicate.')
    case 'idempotency_key_expired':
    case 'idempotency_key_unverifiable':
      return t('ledger.accounts.idempotency.unverifiable', 'The previous attempt could not be confirmed. Check the chart of accounts before trying again.')
    case 'idempotency_key_mismatch':
      return t('ledger.accounts.idempotency.mismatch', 'This request differs from the previous attempt. Try again.')
    case 'idempotency_key_required':
    case 'idempotency_key_invalid':
    default:
      return t('ledger.accounts.idempotency.failed', 'The request could not be sent safely. Reload the page and try again.')
  }
}

/** The idempotency code carried by an error thrown from `createCrud` (`raiseCrudError` spreads the body). */
export function readIdempotencyErrorCodeFromError(error: unknown): IdempotencyErrorCode | null {
  return readIdempotencyErrorCode(error && typeof error === 'object' ? { error: (error as { error?: unknown }).error } : null)
}
