// `POST /api/ledger/journal-entries`: a manual journal entry, posted at once
// (MVP form; no drafts). A thin custom write route over the existing
// `ledger.postJournalEntry` command, same shape as
// `api/accounts/import-default-chart-of-accounts/route.ts`:
//
// - `ledger.entries.post` is enforced by the route metadata (the command bus
//   does not check features per command);
// - the organization is the one selected in the organization switcher
//   (`resolveOrganizationScopeForRequest().selectedId`), never the caller's
//   home `auth.orgId`; "All organizations" is refused with 422;
// - the body carries only what the form edits (`manualJournalEntryRequestSchema`);
//   the route adds the scope, the scope's base currency and `type: 'NORMAL'`;
// - mutation guards run before the command;
// - optional `Idempotency-Key` (lib/idempotencyHttp.ts), operation
//   `ledger.journal_entries.post`; the command completes the receipt inside
//   the posting transaction (lib/manualJournalEntry.ts).
//
// Every posting rule (balance, covering unlocked period, accounts and currency
// in scope, gap-free numbering, base-currency fence, after-commit event) is
// the command's own and is not repeated here.

import { NextResponse } from 'next/server'
import type { z } from 'zod'
import { ZodError } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { manualJournalEntryRequestSchema, type ManualJournalEntryRequest, type PostJournalEntryInput } from '../data/validators'
import type { PostJournalEntryResult } from '../commands/postJournalEntry'
import { withIdempotencyKey } from './idempotencyHttp'
import {
  MANUAL_JOURNAL_ENTRY_CREATED_STATUS,
  MANUAL_JOURNAL_ENTRY_OPERATION,
  manualJournalEntryResponseBody,
} from './manualJournalEntry'

const logger = createLogger('ledger').child({ component: 'lib/manualJournalEntryHttp' })

const RESOURCE_KIND = 'ledger.journal_entry'

type Translate = Awaited<ReturnType<typeof resolveTranslations>>['translate']
type Auth = NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
type OrganizationScope = Awaited<ReturnType<typeof resolveOrganizationScopeForRequest>>
type Container = Awaited<ReturnType<typeof createRequestContainer>>

export type ManualEntryIssue = { path: PropertyKey[]; message: string }

/**
 * Every issue gets a translated message: a business rule through its own
 * `params.i18nKey`, an unknown field through `manualEntryFieldNotAllowed`,
 * anything else (wrong JSON type and similar) through a generic message.
 * The `path` stays, so the form can show the message at its field.
 */
export function translateManualEntryIssues(issues: z.core.$ZodIssue[], translate: Translate): ManualEntryIssue[] {
  return issues.map((issue) => {
    const params = (issue as { params?: Record<string, unknown> }).params
    if (typeof params?.i18nKey === 'string') {
      const fallback = typeof params.i18nFallback === 'string' ? params.i18nFallback : issue.message
      return { path: issue.path, message: translate(params.i18nKey, fallback) }
    }
    if (issue.code === 'unrecognized_keys') {
      return {
        path: issue.path,
        message: translate('ledger.errors.manualEntryFieldNotAllowed', 'These fields cannot be set on a manual journal entry: {fields}.', {
          fields: issue.keys.join(', '),
        }),
      }
    }
    return { path: issue.path, message: translate('ledger.errors.manualEntryValueInvalid', 'This value is not valid.') }
  })
}

function invalidEntryResponse(issues: z.core.$ZodIssue[], translate: Translate) {
  return NextResponse.json(
    {
      error: translate('ledger.errors.manualEntryInvalid', 'The journal entry is not valid. Correct the marked fields.'),
      details: translateManualEntryIssues(issues, translate),
    },
    { status: 400 },
  )
}

function refuseOrganizationScope(scope: OrganizationScope, translate: Translate): Response | null {
  if (scope.selectionRejected) {
    return NextResponse.json(
      {
        error: translate(
          'ledger.errors.manualEntryOrganizationSelectionUnavailable',
          'Your selected organization is no longer available. Select an organization and try again.',
        ),
      },
      { status: 422 },
    )
  }
  const selectedId = scope.selectedId ?? null
  if (!selectedId || (Array.isArray(scope.filterIds) && !scope.filterIds.includes(selectedId))) {
    return NextResponse.json(
      {
        error: translate(
          'ledger.errors.manualEntryRequiresSingleOrganization',
          'Select a single organization before posting a journal entry.',
        ),
      },
      { status: 422 },
    )
  }
  return null
}

async function readJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const text = await request.text()
  if (!text) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

async function resolveBaseCurrencyId(container: Container, scope: { organizationId: string; tenantId: string }): Promise<string | null> {
  const em = (container.resolve('em') as EntityManager).fork()
  const baseCurrency = await em.findOne(Currency, {
    isBase: true,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    deletedAt: null,
  })
  return baseCurrency?.id ?? null
}

type ScopedRequest = {
  container: Container
  auth: Auth
  organizationScope: OrganizationScope
  organizationId: string
  tenantId: string
  translate: Translate
}

async function postInScope(request: Request, scoped: ScopedRequest): Promise<Response> {
  const { container, auth, organizationScope, organizationId, tenantId, translate } = scoped
  const body = await readJsonBody(request)
  if (!body.ok) {
    return NextResponse.json(
      { error: translate('ledger.errors.manualEntryBodyNotJson', 'The request body must be a JSON object.') },
      { status: 400 },
    )
  }
  const parsed = manualJournalEntryRequestSchema.safeParse(body.value)
  if (!parsed.success) return invalidEntryResponse(parsed.error.issues, translate)

  const guardResult = await runRouteMutationGuards({
    container,
    req: request,
    auth: { userId: auth.sub, tenantId, organizationId },
    input: {
      resourceKind: RESOURCE_KIND,
      resourceId: null,
      operation: 'create',
      mutationPayload: parsed.data,
    },
  })
  if (!guardResult.ok) return guardResult.response

  // A guard may rewrite the payload. The rewrite goes through the same strict
  // schema, so a guard cannot add a currency, type or scope either.
  let entry: ManualJournalEntryRequest = parsed.data
  if (guardResult.modifiedPayload) {
    const revalidated = manualJournalEntryRequestSchema.safeParse({ ...parsed.data, ...guardResult.modifiedPayload })
    if (!revalidated.success) return invalidEntryResponse(revalidated.error.issues, translate)
    entry = revalidated.data
  }

  const currencyId = await resolveBaseCurrencyId(container, { organizationId, tenantId })
  if (!currencyId) {
    return NextResponse.json(
      {
        error: translate(
          'ledger.errors.baseCurrencyNotConfigured',
          'No base currency is configured for this organization, so a journal entry cannot be posted.',
        ),
      },
      { status: 422 },
    )
  }

  const input: PostJournalEntryInput = {
    organizationId,
    tenantId,
    operationDate: new Date(`${entry.operationDate}T00:00:00.000Z`),
    documentDate: entry.documentDate ? new Date(`${entry.documentDate}T00:00:00.000Z`) : null,
    documentType: entry.documentType ?? null,
    documentNumber: entry.documentNumber ?? null,
    description: entry.description,
    type: 'NORMAL',
    currencyId,
    lines: entry.lines.map((line) => ({
      accountId: line.accountId,
      ...(line.debit !== undefined ? { debit: line.debit } : {}),
      ...(line.credit !== undefined ? { credit: line.credit } : {}),
    })),
  }

  const ctx: CommandRuntimeContext = {
    container,
    auth,
    organizationScope,
    selectedOrganizationId: organizationId,
    organizationIds: organizationScope.filterIds ?? [organizationId],
    request,
  }
  const commandBus = container.resolve('commandBus') as CommandBus
  const { result } = await commandBus.execute<PostJournalEntryInput, PostJournalEntryResult>('ledger.postJournalEntry', {
    input,
    ctx,
  })

  await guardResult.runAfterSuccess(result.journalEntryId)

  return NextResponse.json(manualJournalEntryResponseBody(result), { status: MANUAL_JOURNAL_ENTRY_CREATED_STATUS })
}

function errorResponse(err: unknown, translate: Translate): Response {
  if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
  if (err instanceof ZodError) return invalidEntryResponse(err.issues, translate)
  const interceptorRejection = getCommandInterceptorHttpRejection(err)
  if (interceptorRejection) return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
  logger.error('ledger.journal_entries.post failed', { err })
  getTelemetryRuntime()?.reportError(err, {
    module: 'ledger',
    code: 'ledger.manual_journal_entry_failed',
    attributes: { route: 'journal-entries', errorName: err instanceof Error ? err.name : undefined },
  })
  return NextResponse.json({ error: translate('ledger.errors.internal', 'Internal server error') }, { status: 500 })
}

export async function postManualJournalEntry(req: Request): Promise<Response> {
  const { translate } = await resolveTranslations()
  try {
    const auth = await getAuthFromRequest(req)
    if (!auth || !auth.sub || !auth.tenantId) {
      return NextResponse.json({ error: translate('ledger.errors.unauthorized', 'Unauthorized') }, { status: 401 })
    }
    const container = await createRequestContainer()
    const organizationScope = await resolveOrganizationScopeForRequest({ container, auth, request: req })
    // Checked before the Idempotency-Key wrapper, so "All organizations" is
    // the same 422 with or without a key.
    const refusal = refuseOrganizationScope(organizationScope, translate)
    if (refusal) return refusal
    const scoped: ScopedRequest = {
      container,
      auth,
      organizationScope,
      organizationId: organizationScope.selectedId as string,
      tenantId: organizationScope.tenantId ?? auth.tenantId,
      translate,
    }
    return await withIdempotencyKey(req, {
      operation: MANUAL_JOURNAL_ENTRY_OPERATION,
      handle: async (request) => {
        try {
          return await postInScope(request, scoped)
        } catch (err) {
          return errorResponse(err, translate)
        }
      },
    })
  } catch (err) {
    return errorResponse(err, translate)
  }
}
