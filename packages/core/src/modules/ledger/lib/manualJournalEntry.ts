// Shared by the manual journal-entry route (lib/manualJournalEntryHttp.ts)
// and `ledger.postJournalEntry`, which completes the route's
// `Idempotency-Key` receipt inside the posting transaction. Free of
// `next/server`, because the command also runs in the CLI and workers.

import type { EntityManager } from '@mikro-orm/postgresql'
import { completeIdempotencyReceiptInTransaction, getIdempotencyBinding, type IdempotentOperation } from './idempotency'

export const MANUAL_JOURNAL_ENTRY_OPERATION: IdempotentOperation = 'ledger.journal_entries.post'
export const MANUAL_JOURNAL_ENTRY_FEATURE = 'ledger.entries.post'
export const MANUAL_JOURNAL_ENTRY_CREATED_STATUS = 201

export type ManualJournalEntryResponse = { journalEntryId: string; sequenceNumber: number }

export function manualJournalEntryResponseBody(result: ManualJournalEntryResponse): ManualJournalEntryResponse {
  return { journalEntryId: result.journalEntryId, sequenceNumber: result.sequenceNumber }
}

/**
 * Completes the manual-entry receipt bound to `request`, in the posting
 * transaction `em` belongs to, so the entry and its replayable outcome commit
 * or roll back together. No-op without a key, and for a key bound to any
 * other operation: a composing caller that carries its own receipt (for
 * example an account create) never has it completed by a posting.
 */
export async function completeManualJournalEntryReceipt(
  em: EntityManager,
  request: Request | undefined | null,
  result: ManualJournalEntryResponse,
): Promise<void> {
  if (getIdempotencyBinding(request)?.operation !== MANUAL_JOURNAL_ENTRY_OPERATION) return
  await completeIdempotencyReceiptInTransaction(em, request, {
    status: MANUAL_JOURNAL_ENTRY_CREATED_STATUS,
    body: manualJournalEntryResponseBody(result),
    outcomeRef: result.journalEntryId,
  })
}
