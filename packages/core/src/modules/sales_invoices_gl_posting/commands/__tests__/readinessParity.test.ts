import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { QueryEngine, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { Currency } from '@open-mercato/core/modules/currencies/data/entities'
import { LedgerAccount } from '@open-mercato/core/modules/ledger/data/entities'
import { SalesInvoiceGlPosting } from '../../data/entities'
import { assessInvoiceReadiness, type InvoiceAttentionReason } from '../../lib/invoiceReadiness'
import { findInvoice, listInvoiceLines } from '../../lib/invoiceReadModel'

/**
 * Parity between the screens' "needs attention" check and the posting command:
 * for the same invoice the command posts exactly when the check says "ready",
 * and the code the command refuses with is one of the reasons the check lists.
 * The command is run unchanged against an in-memory store. Both sides read the
 * invoice through the same query-engine read model (`findInvoice`,
 * `listInvoiceLines`), as the screens and the command do in production.
 */

type Row = Record<string, unknown>

const store = new Map<unknown, Row[]>()
const SalesInvoice = 'sales:sales_invoice'
const SalesInvoiceLine = 'sales:sales_invoice_line'
const ENTITY_IDS = { invoice: SalesInvoice, line: SalesInvoiceLine } as const

type IdFilter = { $eq?: string; $in?: string[] }

const queryEngine = {
  query: async (entityId: string, options: QueryOptions) => {
    const filters = (options.filters ?? {}) as Record<string, IdFilter>
    const rows = (store.get(entityId) ?? []).filter(
      (row) => row.tenantId === options.tenantId && (options.organizationIds ?? []).includes(row.organizationId as string) && !row.deletedAt,
    )
    if (entityId === SalesInvoice) {
      const items = rows
        .filter((row) => filters.id?.$eq === undefined || row.id === filters.id.$eq)
        .map((row) => ({
          id: row.id,
          invoice_number: row.invoiceNumber,
          status: null,
          issue_date: row.issueDate,
          due_date: null,
          currency_code: row.currencyCode,
          grand_total_net_amount: null,
          tax_total_amount: null,
          grand_total_gross_amount: row.grandTotalGrossAmount,
        }))
      return { items, total: items.length, page: 1, pageSize: items.length }
    }
    const items = rows
      .filter((row) => (filters.invoice_id?.$in ?? []).includes(row.invoice as string))
      .map((row, index) => ({
        id: row.id,
        invoice_id: row.invoice,
        line_number: index + 1,
        kind: row.kind,
        name: null,
        description: null,
        quantity: '1',
        quantity_unit: null,
        total_net_amount: row.totalNetAmount,
        tax_amount: row.taxAmount,
        total_gross_amount: null,
      }))
    return { items, total: items.length, page: 1, pageSize: items.length }
  },
}

jest.mock('@open-mercato/shared/lib/encryption/entityIds', () => ({
  getEntityIds: () => ({ sales: { sales_invoice: 'sales:sales_invoice', sales_invoice_line: 'sales:sales_invoice_line' } }),
}))

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key]
    if (expected && typeof expected === 'object' && '$in' in (expected as Row)) {
      return (expected as { $in: unknown[] }).$in.includes(actual)
    }
    if (expected === null) return actual === null || actual === undefined
    return actual === expected
  })
}

jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => ({
  withAdvisoryXactLock: (em: unknown, _key: string, fn: (txEm: unknown) => Promise<unknown>) => fn(em),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async (_em: unknown, entity: unknown, where: Row) =>
    (store.get(entity) ?? []).filter((row) => matches(row, where)),
  findOneWithDecryption: async (_em: unknown, entity: unknown, where: Row) =>
    (store.get(entity) ?? []).find((row) => matches(row, where)) ?? null,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/ledger/events', () => ({
  emitLedgerEvent: jest.fn(async () => undefined),
}))

jest.mock('../../lib/moduleConfig', () => ({
  readSettingsSnapshot: async () => ({
    receivableAccountId: RECEIVABLE,
    vatOutputAccountId: VAT,
    roundingAccountId: null,
    postingEnabled: true,
    updatedAt: new Date(),
  }),
}))

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const INVOICE = '11111111-1111-4111-8111-111111111111'
const RECEIVABLE = '33333333-3333-4333-8333-333333333331'
const VAT = '33333333-3333-4333-8333-333333333332'
const REVENUE = '33333333-3333-4333-8333-333333333333'

const em = {
  create: (_entity: unknown, data: Row) => ({ ...data }),
  flush: async () => undefined,
}

const ledgerExecute = jest.fn(async (_id: string, options: { input: { lines: Row[] } }) => ({
  result: {
    journalEntryId: '55555555-5555-4555-8555-555555555555',
    sequenceNumber: 1,
    lines: options.input.lines.map((line, index) => ({ id: `jl-${index}`, ...line })),
  },
  logEntry: null,
}))

function ctx(): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'queryEngine') return queryEngine
        if (name === 'commandBus') return { execute: ledgerExecute }
        throw new Error(`[internal] unexpected ${name}`)
      },
    } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: null,
  }
}

type LineFixture = { id: string; kind: string; totalNetAmount: string; taxAmount: string }

type Scenario = {
  name: string
  issueDate: Date | null
  currencyCode: string
  grandTotalGrossAmount: string
  lines: LineFixture[]
}

const twoLines: LineFixture[] = [
  { id: '22222222-2222-4222-8222-222222222221', kind: 'product', totalNetAmount: '100.0000', taxAmount: '23.0000' },
  { id: '22222222-2222-4222-8222-222222222222', kind: 'service', totalNetAmount: '100.0000', taxAmount: '23.0000' },
]

const base: Omit<Scenario, 'name'> = {
  issueDate: new Date('2026-12-01T00:00:00.000Z'),
  currencyCode: 'PLN',
  grandTotalGrossAmount: '246.0000',
  lines: twoLines,
}

const scenarios: Scenario[] = [
  { name: 'a balanced PLN invoice', ...base },
  { name: 'an issue date with a time of day (operation date supplied)', ...base, issueDate: new Date('2026-12-01T09:30:00.000Z') },
  { name: 'a gross total that differs from the lines', ...base, grandTotalGrossAmount: '250.0000' },
  { name: 'a discount line', ...base, lines: [twoLines[0], { ...twoLines[1], kind: 'discount' }] },
  { name: 'a EUR invoice', ...base, currencyCode: 'EUR' },
  { name: 'no issue date', ...base, issueDate: null },
  { name: 'no lines', ...base, grandTotalGrossAmount: '0.0000', lines: [] },
  {
    name: 'amounts beyond four decimal places',
    ...base,
    grandTotalGrossAmount: '123.0000',
    lines: [{ id: twoLines[0].id, kind: 'product', totalNetAmount: '100.00001', taxAmount: '22.99999' }],
  },
  {
    name: 'a negative revenue line',
    ...base,
    grandTotalGrossAmount: '23.0000',
    lines: [
      { id: twoLines[0].id, kind: 'product', totalNetAmount: '100.0000', taxAmount: '23.0000' },
      { id: twoLines[1].id, kind: 'service', totalNetAmount: '-100.0000', taxAmount: '0.0000' },
    ],
  },
]

const COMMAND_CODE_TO_REASON: Record<string, InvoiceAttentionReason> = {
  INVALID_LINE_ACCOUNTS: 'NO_LINES',
  ISSUE_DATE_MISSING: 'ISSUE_DATE_MISSING',
  INVOICE_TOTALS_MISMATCH: 'INVOICE_TOTALS_MISMATCH',
  UNSUPPORTED_LINE_KIND: 'UNSUPPORTED_LINE_KIND',
  EXCHANGE_RATE_MISSING: 'EXCHANGE_RATE_MISSING',
  UNPOSTABLE_INVOICE_AMOUNTS: 'UNPOSTABLE_INVOICE_AMOUNTS',
}

function seed(scenario: Scenario) {
  store.clear()
  store.set(SalesInvoice, [
    {
      id: INVOICE,
      tenantId: TENANT,
      organizationId: ORG,
      deletedAt: null,
      invoiceNumber: 'FS/2026/12/0001',
      issueDate: scenario.issueDate,
      currencyCode: scenario.currencyCode,
      grandTotalGrossAmount: scenario.grandTotalGrossAmount,
    },
  ])
  store.set(
    SalesInvoiceLine,
    scenario.lines.map((line) => ({ ...line, invoice: INVOICE, tenantId: TENANT, organizationId: ORG })),
  )
  store.set(
    LedgerAccount,
    [RECEIVABLE, VAT, REVENUE].map((id) => ({ id, tenantId: TENANT, organizationId: ORG, deletedAt: null })),
  )
  store.set(Currency, [
    { id: 'pln', code: 'PLN', isBase: true, tenantId: TENANT, organizationId: ORG, deletedAt: null },
    { id: 'eur', code: 'EUR', isBase: false, tenantId: TENANT, organizationId: ORG, deletedAt: null },
  ])
  store.set(SalesInvoiceGlPosting, [])
}

async function commandDecision(scenario: Scenario, operationDate: string | null): Promise<string> {
  const { default: command } = await import('../postSalesInvoiceToLedger')
  const payload = {
    salesInvoiceId: INVOICE,
    lineAccounts: scenario.lines.map((line) => ({ salesInvoiceLineId: line.id, accountId: REVENUE })),
    ...(operationDate ? { operationDate } : {}),
  }
  try {
    await command.execute(payload as never, ctx())
    return 'POSTED'
  } catch (err) {
    const code = (err as { body?: { code?: string } }).body?.code
    if (!code) throw err
    return code
  }
}

async function readinessFromReadModel() {
  const scope = { tenantId: TENANT, organizationId: ORG }
  const engine = queryEngine as unknown as QueryEngine
  const invoice = await findInvoice(engine, ENTITY_IDS, scope, INVOICE)
  if (!invoice) throw new Error('[internal] fixture invoice missing')
  const lines = await listInvoiceLines(engine, ENTITY_IDS, scope, [INVOICE])
  return assessInvoiceReadiness(invoice, lines, 'PLN')
}

describe('readiness parity with postSalesInvoiceToLedger', () => {
  it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))('%s', async (_name, scenario) => {
    seed(scenario)
    const readiness = await readinessFromReadModel()
    const operationDate = readiness.operationDateRequired ? '2026-12-01' : null
    const decision = await commandDecision(scenario, operationDate)

    if (decision === 'POSTED') {
      expect(readiness).toMatchObject({ status: 'ready', reasons: [] })
    } else {
      expect(readiness.status).toBe('attention')
      expect(readiness.reasons).toContain(COMMAND_CODE_TO_REASON[decision])
    }
  })

  it('agrees with the command that a time-of-day issue date needs an operation date', async () => {
    const scenario = scenarios[1]
    seed(scenario)
    const readiness = await readinessFromReadModel()
    expect(readiness.operationDateRequired).toBe(true)
    await expect(commandDecision(scenario, null)).resolves.toBe('OPERATION_DATE_REQUIRED')
  })
})
