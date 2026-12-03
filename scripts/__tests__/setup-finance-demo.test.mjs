import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ACCOUNT_NUMBERS,
  DEMO_HIDDEN_SIDEBAR_ITEMS,
  EXPECTED_REPORT,
  SEED_POSTINGS,
  UsageError,
  buildInvoiceBody,
  compareReport,
  deterministicIdempotencyKey,
  fixedDate,
  isTrimmedFeature,
  liveInvoiceDate,
  sameAmount,
  featureGranted,
  parseArgs,
  readCredentials,
  runSetup,
} from '../demo/setup-finance-demo.mjs'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '33333333-3333-4333-8333-333333333333'
const CREDENTIALS = { email: 'demo-operator@example.test', password: 'Sup3r-Secret-Pass!' }
const SERVER_KEY_PATTERN = /^([1-9]\d{0,17})\.(\d{4}-\d{2}-\d{2})\.([A-Za-z0-9_-]{22,128})$/

function tokenFor(orgId) {
  const claims = Buffer.from(JSON.stringify({ sub: 'user-1', tenantId: TENANT, orgId })).toString('base64url')
  return `eyJhbGciOiJIUzI1NiJ9.${claims}.c2lnbmF0dXJl`
}

const CREDIT_NORMAL = new Set(['221-1', '700-1', '750-1', '800-1'])
const cents = (amount) => Math.round(Number(amount ?? 0) * 100)
const fourDecimals = (value) => `${value < 0 ? '-' : ''}${Math.floor(Math.abs(value) / 100)}.${String(Math.abs(value) % 100).padStart(2, '0')}00`

// A small stand-in for the ledger trial balance: go-live refusal, then
// opening / period / year-to-date figures per account from the fake entries.
function fakeTrialBalance(state, period) {
  const dates = state.entries.map((entry) => entry.operationDate).sort()
  if (!dates.length || !(period.startDate > dates[0])) return null
  const numberOf = Object.fromEntries(Object.entries(state.accounts).map(([number, id]) => [id, number]))
  const figures = {}
  const totals = { periodDebit: 0, periodCredit: 0, ytdDebit: 0, ytdCredit: 0 }
  for (const entry of state.entries) {
    if (entry.operationDate > period.endDate) continue
    for (const line of entry.lines ?? []) {
      const number = numberOf[line.accountId]
      const row = (figures[number] ??= { openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 0, ytdDebit: 0, ytdCredit: 0 })
      const debit = cents(line.debit)
      const credit = cents(line.credit)
      if (entry.operationDate < period.startDate) {
        row.openingDebit += debit
        row.openingCredit += credit
      } else {
        row.periodDebit += debit
        row.periodCredit += credit
        totals.periodDebit += debit
        totals.periodCredit += credit
      }
      if (entry.operationDate >= '2026-01-01') {
        row.ytdDebit += debit
        row.ytdCredit += credit
        totals.ytdDebit += debit
        totals.ytdCredit += credit
      }
    }
  }
  const rows = Object.keys(state.accounts).map((number) => {
    const row = figures[number] ?? { openingDebit: 0, openingCredit: 0, periodDebit: 0, periodCredit: 0, ytdDebit: 0, ytdCredit: 0 }
    const sign = CREDIT_NORMAL.has(number) ? -1 : 1
    const opening = sign * (row.openingDebit - row.openingCredit)
    const closing = opening + sign * (row.periodDebit - row.periodCredit)
    return {
      rowKind: 'account',
      accountNumber: number,
      openingBalance: fourDecimals(opening),
      periodDebit: fourDecimals(row.periodDebit),
      periodCredit: fourDecimals(row.periodCredit),
      ytdDebit: fourDecimals(row.ytdDebit),
      ytdCredit: fourDecimals(row.ytdCredit),
      closingBalance: fourDecimals(closing),
    }
  })
  return {
    periodId: period.id,
    reportVersion: 'v1',
    zeroSumCheck: totals.periodDebit === totals.periodCredit && totals.ytdDebit === totals.ytdCredit,
    totals: Object.fromEntries(Object.entries(totals).map(([field, value]) => [field, fourDecimals(value)])),
    rows,
    page: 1,
    pageSize: 100,
    total: rows.length,
    totalPages: 1,
  }
}

function createFakeServer(overrides = {}) {
  let sequence = 0
  const nextId = () => {
    sequence += 1
    return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`
  }
  const accounts = Object.fromEntries(Object.values(ACCOUNT_NUMBERS).map((number) => [number, nextId()]))
  const state = {
    registry: ['ledger.accounts.view', 'ledger.entries.view', 'ledger.entries.post', 'ledger.reports.view', 'ledger.periods.view', 'sales_invoices_gl_posting.invoices.view'],
    roles: [{ id: 'role-admin', name: 'admin' }, { id: 'role-employee', name: 'employee' }, { id: 'role-superadmin', name: 'superadmin' }],
    acl: {
      'role-admin': { isSuperAdmin: false, features: ['auth.*'], organizations: null },
      'role-employee': { isSuperAdmin: false, features: [], organizations: [ORG] },
      'role-superadmin': { isSuperAdmin: true, features: [], organizations: null },
    },
    sidebar: {},
    periods: [],
    currencies: [],
    keyRequired: false,
    attested: false,
    accounts,
    settings: { receivableAccountId: null, vatOutputAccountId: null, roundingAccountId: null, postingEnabled: false, updatedAt: null },
    invoices: [],
    invoiceLines: {},
    postings: {},
    entries: [],
    receipts: {},
    trackARoute: true,
    importStatus: 200,
    importKeys: [],
    tokenOrgId: ORG,
    requests: [],
    cliCalls: [],
    ...overrides,
  }
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  const fetchImpl = async (url, init) => {
    const parsed = new URL(url)
    const method = init.method
    const pathname = parsed.pathname
    const query = parsed.searchParams
    const body = init.body && init.headers['content-type'] === 'application/json' ? JSON.parse(init.body) : null
    state.requests.push({ method, pathname, query: Object.fromEntries(query), headers: init.headers, body, rawBody: init.body })
    if (pathname === '/api/auth/login') {
      const form = new URLSearchParams(init.body)
      if (form.get('email') !== CREDENTIALS.email || form.get('password') !== CREDENTIALS.password) return json(401, { ok: false })
      return json(200, { ok: true, token: tokenFor(state.tokenOrgId) })
    }
    if (init.headers.authorization !== `Bearer ${tokenFor(state.tokenOrgId)}`) return json(401, { error: 'Unauthorized' })
    if (!String(init.headers.cookie).includes(`om_selected_org=${ORG}`)) return json(400, { error: 'organization_required' })
    if (pathname === '/api/auth/features') return json(200, { items: state.registry.map((id) => ({ id, title: id, module: id.split('.')[0] })) })
    if (pathname === '/api/auth/roles') return json(200, { items: state.roles.filter((role) => role.name.includes(query.get('search') ?? '')), total: 1, totalPages: 1 })
    if (pathname === '/api/auth/roles/acl' && method === 'GET') return json(200, state.acl[query.get('roleId')])
    if (pathname === '/api/auth/roles/acl' && method === 'PUT') {
      state.acl[body.roleId] = { ...state.acl[body.roleId], features: body.features, organizations: body.organizations }
      return json(200, { ok: true })
    }
    if (pathname === '/api/auth/sidebar/preferences' && method === 'GET') {
      const roleId = query.get('roleId')
      const settings = state.sidebar[roleId] ?? { version: 1, groupOrder: [], groupLabels: {}, itemLabels: {}, hiddenItems: [], itemOrder: {} }
      return json(200, { locale: 'pl', settings, canApplyToRoles: true, roles: [], scope: { type: 'role', roleId }, updatedAt: null })
    }
    if (pathname === '/api/auth/sidebar/preferences' && method === 'PUT') {
      const { scope: target, ...settings } = body
      state.sidebar[target.roleId] = settings
      return json(200, { locale: 'pl', settings, canApplyToRoles: true, roles: [], scope: target, updatedAt: '2026-12-04T10:00:00.000Z', appliedRoles: [], clearedRoles: [] })
    }
    if (pathname === '/api/ledger/fiscal-periods' && method === 'GET') return json(200, { items: state.periods, total: state.periods.length, totalPages: 1 })
    if (pathname === '/api/ledger/fiscal-periods/generate') {
      if (state.periods.some((period) => period.startDate.startsWith('2026'))) return json(409, { error: 'overlap' })
      for (let month = 1; month <= 12; month += 1) {
        const mm = String(month).padStart(2, '0')
        const end = new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10)
        state.periods.push({ id: nextId(), startDate: `2026-${mm}-01`, endDate: end, isLocked: false })
      }
      return json(201, { ids: state.periods.map((period) => period.id) })
    }
    const unlock = pathname.match(/^\/api\/ledger\/fiscal-periods\/([^/]+)\/unlock$/)
    if (unlock) {
      const period = state.periods.find((item) => item.id === unlock[1])
      period.isLocked = false
      return json(200, { ok: true })
    }
    const lock = pathname.match(/^\/api\/ledger\/fiscal-periods\/([^/]+)\/lock$/)
    if (lock) {
      const period = state.periods.find((item) => item.id === lock[1])
      period.isLocked = true
      return json(200, { id: period.id, isLocked: true })
    }
    if (pathname === '/api/ledger/reports/trial-balance') {
      const period = state.periods.find((item) => item.id === query.get('periodId'))
      if (!period) return json(404, { error: 'period_not_found' })
      const report = fakeTrialBalance(state, period)
      if (!report) return json(422, { error: 'go_live_reporting_unsupported', message: 'x' })
      return json(200, state.reportOverride ? state.reportOverride(report) : report)
    }
    if (pathname === '/api/currencies/currencies' && method === 'GET') {
      return json(200, { items: state.currencies.filter((currency) => !state.tokenOrgId || currency.organizationId === state.tokenOrgId), totalPages: 1 })
    }
    if (pathname === '/api/currencies/currencies' && method === 'POST') {
      state.currencies.push({ id: nextId(), ...body })
      return json(201, { id: state.currencies.at(-1).id })
    }
    if (pathname === '/api/ledger/idempotency') return json(200, { epoch: '3', issueDate: '2026-12-02', keyRequired: state.keyRequired })
    if (pathname === '/api/ledger/accounts') {
      const search = query.get('search')
      const items = Object.entries(state.accounts).filter(([number]) => !search || number.includes(search)).map(([number, id]) => ({ id, number }))
      return json(200, { items: items.slice(0, Number(query.get('pageSize') ?? 50)), total: items.length, totalPages: 1 })
    }
    if (pathname === '/api/ledger/accounts/import-default-chart-of-accounts') {
      if (state.importStatus !== 200) return json(state.importStatus, { error: 'import failed' })
      if (Object.keys(state.accounts).length) return json(409, { error: 'chart not empty' })
      state.importKeys.push(init.headers['Idempotency-Key'])
      for (const number of [...Object.values(ACCOUNT_NUMBERS), '010-1']) state.accounts[number] = nextId()
      return json(200, { ok: true, createdAccountTypeCount: 9, createdAccountCount: Object.keys(state.accounts).length })
    }
    if (/^\/api\/ledger\/accounts\/[^/]+\/balance$/.test(pathname)) {
      if (!state.keyRequired) return json(503, { error: 'reporting_not_activated', message: 'x' })
      if (!state.attested) return json(422, { error: 'accounting_policy_unavailable', message: 'x' })
      return json(200, { balance: '0.00' })
    }
    if (pathname === '/api/sales_invoices_gl_posting/settings' && method === 'GET') return json(200, state.settings)
    if (pathname === '/api/sales_invoices_gl_posting/settings' && method === 'PUT') {
      state.settings = { ...body, updatedAt: '2026-12-02T10:00:00.000Z' }
      return json(200, state.settings)
    }
    if (pathname === '/api/sales/invoices' && method === 'GET') {
      const search = query.get('search') ?? ''
      return json(200, { items: state.invoices.filter((invoice) => invoice.invoice_number.includes(search)), totalPages: 1 })
    }
    if (pathname === '/api/sales/invoices' && method === 'POST') {
      const id = nextId()
      state.invoices.push({ id, invoice_number: body.invoiceNumber, issue_date: body.issueDate, currency_code: body.currencyCode, grand_total_gross_amount: `${body.grandTotalGrossAmountExact}00`, body })
      state.invoiceLines[id] = body.lines.map(() => ({ id: nextId(), postable: true }))
      return json(201, { invoiceId: id })
    }
    const postingRead = pathname.match(/^\/api\/sales_invoices_gl_posting\/postings\/([^/]+)$/)
    if (postingRead) return state.postings[postingRead[1]] ? json(200, state.postings[postingRead[1]]) : json(404, { code: 'POSTING_NOT_FOUND' })
    const postingWrite = pathname.match(/^\/api\/sales_invoices_gl_posting\/postings\/([^/]+)\/post$/)
    if (postingWrite) {
      if (!state.settings.postingEnabled) return json(422, { code: 'POSTING_DISABLED' })
      const invoice = state.invoices.find((item) => item.id === postingWrite[1])
      const entryId = nextId()
      const lines = [
        { accountId: state.settings.receivableAccountId, debit: invoice.body.grandTotalGrossAmountExact },
        ...invoice.body.lines.map((line, index) => ({ accountId: body.lineAccounts[index].accountId, credit: line.totalNetAmountExact })),
        { accountId: state.settings.vatOutputAccountId, credit: invoice.body.taxTotalAmountExact },
      ]
      state.entries.push({ id: entryId, sequenceNumber: state.entries.length + 1, operationDate: body.operationDate, documentNumber: invoice.invoice_number, body: {}, lines })
      state.postings[postingWrite[1]] = { journalEntryId: entryId, operationDate: body.operationDate, lineAccounts: body.lineAccounts }
      return json(200, state.postings[postingWrite[1]])
    }
    const invoiceDetail = pathname.match(/^\/api\/sales_invoices_gl_posting\/invoices\/([^/]+)$/)
    if (invoiceDetail) {
      if (!state.trackARoute) return json(404, { error: 'Not Found' })
      return json(200, { lines: state.invoiceLines[invoiceDetail[1]] })
    }
    if (pathname === '/api/ledger/journal-entries' && method === 'GET') return json(200, { items: state.entries, totalPages: 1 })
    if (pathname === '/api/ledger/journal-entries' && method === 'POST') {
      const key = init.headers['Idempotency-Key']
      if (state.receipts[key]) return json(201, state.receipts[key], { 'Idempotency-Replayed': 'true' })
      const entry = { id: nextId(), sequenceNumber: state.entries.length + 1, operationDate: body.operationDate, documentNumber: body.documentNumber, body, lines: body.lines }
      state.entries.push(entry)
      state.receipts[key] = { journalEntryId: entry.id, sequenceNumber: entry.sequenceNumber }
      return json(201, state.receipts[key])
    }
    return json(404, { error: `no fake route ${method} ${pathname}` })
  }
  const runCli = async (args) => {
    state.cliCalls.push(args)
    if (args[1] === 'idempotency-cutover') {
      state.keyRequired = true
      return { code: 0, stdout: JSON.stringify({ action: 'idempotency-cutover-on' }) }
    }
    if (args[1] === 'attest-base-currency') {
      const alreadyAttested = state.attested
      state.attested = true
      return { code: 0, stdout: `yarn noise\n${JSON.stringify({ action: 'attest-base-currency', ok: true, alreadyAttested })}\n` }
    }
    return { code: 1, stdout: '' }
  }
  return { state, fetchImpl, runCli }
}

function options(extra = {}) {
  return {
    baseUrl: 'http://demo.test',
    tenantId: TENANT,
    organizationId: ORG,
    mode: 'apply',
    unlockDecember: false,
    unlockSeedPeriods: false,
    lockSeedPeriods: true,
    roles: ['admin'],
    eurInvoice: true,
    liveInvoice: true,
    importChart: true,
    appDir: null,
    ...extra,
  }
}

async function run(server, extra = {}, today = '2026-12-04') {
  const lines = []
  const outcome = await runSetup({
    options: options(extra),
    credentials: CREDENTIALS,
    fetchImpl: server.fetchImpl,
    runCli: server.runCli,
    log: (line) => lines.push(line),
    today,
  })
  return { ...outcome, output: lines.join('\n') }
}

const writes = (server) => server.state.requests.filter((request) => request.method !== 'GET' && request.pathname !== '/api/auth/login')
const statusOf = (outcome, step) => outcome.results.find((result) => result.step === step)?.status

test('apply on an empty organization creates the whole demo state, and a rerun writes nothing', async () => {
  const server = createFakeServer()
  const first = await run(server)
  assert.equal(first.exitCode, 0, first.output)
  assert.equal(first.counts.conflict ?? 0, 0)
  assert.deepEqual(server.state.cliCalls.map((args) => args[1]), ['idempotency-cutover', 'attest-base-currency'])
  assert.deepEqual(server.state.cliCalls[0], ['ledger', 'idempotency-cutover', '--tenant', TENANT, '--org', ORG])
  assert.equal(server.state.periods.length, 12)
  assert.deepEqual(server.state.currencies.map((currency) => [currency.code, currency.isBase, currency.organizationId]), [['PLN', true, ORG]])
  assert.equal(server.state.settings.receivableAccountId, server.state.accounts['200-1'])
  assert.equal(server.state.settings.vatOutputAccountId, server.state.accounts['221-1'])
  assert.equal(server.state.settings.postingEnabled, true)
  assert.deepEqual(server.state.invoices.map((invoice) => invoice.invoice_number), ['DEMO-FV-001', 'DEMO-FV-002', 'DEMO-FV-003', 'DEMO-FV-005'])
  const live = server.state.invoices.find((invoice) => invoice.invoice_number === 'DEMO-FV-005')
  assert.equal(server.state.postings[live.id], undefined, 'the live invoice stays unposted')
  assert.equal(live.issue_date, '2026-12-04T00:00:00.000Z')
  assert.equal(Object.keys(server.state.postings).length, 3)
  for (const posting of Object.values(server.state.postings)) {
    assert.ok(posting.lineAccounts.every((line) => line.accountId === server.state.accounts['700-1']))
  }
  assert.deepEqual(server.state.entries.map((entry) => [entry.sequenceNumber, entry.documentNumber, entry.operationDate]), [
    [1, 'DEMO-PK-001', '2026-10-01'],
    [2, 'DEMO-PK-002', '2026-10-02'],
    [3, 'DEMO-FV-001', '2026-10-06'],
    [4, 'DEMO-PK-003', '2026-10-15'],
    [5, 'DEMO-FV-002', '2026-11-03'],
    [6, 'DEMO-FV-003', '2026-11-17'],
    [7, 'DEMO-PK-004', '2026-11-30'],
  ])
  const periodState = (start) => server.state.periods.find((period) => period.startDate === start).isLocked
  assert.deepEqual([periodState('2026-10-01'), periodState('2026-11-01'), periodState('2026-12-01')], [true, true, false])
  assert.equal(statusOf(first, 'trial balance 2026-11 matches runbook v7'), 'exists')
  assert.equal(statusOf(first, 'trial balance 2026-10 refused (go-live month)'), 'exists')
  assert.equal(statusOf(first, 'invoice DEMO-FV-005 gross 14760.00'), 'exists')
  assert.equal(statusOf(first, 'entry numbers follow the dates (no. 1..7)'), 'exists')
  assert.ok(server.state.entries.every((entry) => !('sequenceNumber' in entry.body)), 'entry numbers come from the API')
  for (const feature of ['ledger.accounts.view', 'ledger.entries.view', 'ledger.entries.post', 'ledger.reports.view', 'ledger.periods.view', 'sales_invoices_gl_posting.invoices.view']) {
    assert.ok(server.state.acl['role-admin'].features.includes(feature), feature)
  }
  assert.ok(server.state.acl['role-admin'].features.includes('auth.*'), 'existing grants are kept')
  assert.match(first.output, /summary: created=\d+ exists=\d+ skipped=\d+ conflict=0/)

  const writesBefore = writes(server).length
  const cliBefore = server.state.cliCalls.length
  const second = await run(server)
  assert.equal(second.exitCode, 0, second.output)
  assert.equal(writes(server).length, writesBefore, 'a rerun sends no write')
  assert.equal(server.state.cliCalls.length, cliBefore, 'a rerun runs no operator command')
  assert.equal(second.counts.created ?? 0, 0)
  assert.equal(server.state.entries.length, 7)
})

test('--dry-run reads and plans but sends no write and runs no command', async () => {
  const server = createFakeServer()
  const outcome = await run(server, { mode: 'dry-run' })
  assert.equal(writes(server).length, 0)
  assert.equal(server.state.cliCalls.length, 0)
  assert.equal(outcome.exitCode, 0, outcome.output)
  assert.ok((outcome.counts.planned ?? 0) > 5)
  assert.equal(outcome.counts.created ?? 0, 0)
  assert.match(outcome.output, /summary: planned=\d+ exists=\d+ skipped=\d+ conflict=0/)
})

test('--check reports every gap with exit code 1 and passes after apply, without writing', async () => {
  const server = createFakeServer()
  const before = await run(server, { mode: 'check' })
  assert.equal(before.exitCode, 1)
  assert.equal(writes(server).length, 0)
  assert.equal(server.state.cliCalls.length, 0)
  for (const step of [
    'role features (admin)',
    'fiscal period December 2026',
    'base currency PLN',
    'idempotency cutover (reports activated)',
    'base currency attested',
    'AR posting settings',
    'invoice DEMO-FV-001 (PLN)',
    'posting DEMO-FV-001',
    'manual entry DEMO-PK-003',
  ]) {
    assert.equal(statusOf(before, step), 'missing', step)
  }

  await run(server)
  const requestsBefore = writes(server).length
  const after = await run(server, { mode: 'check' })
  assert.equal(after.exitCode, 0, after.output)
  assert.equal(writes(server).length, requestsBefore)
  assert.equal(after.counts.missing ?? 0, 0)
})

test('a locked December is a conflict unless --unlock-december is given', async () => {
  const lockedServer = () =>
    createFakeServer({ periods: [{ id: 'dec-2026', startDate: '2026-12-01', endDate: '2026-12-31', isLocked: true }] })
  const server = lockedServer()
  const refused = await run(server)
  assert.equal(statusOf(refused, 'fiscal period December 2026'), 'conflict')
  assert.equal(refused.exitCode, 1)
  assert.ok(!server.state.requests.some((request) => request.pathname.endsWith('/unlock')))

  const unlocking = lockedServer()
  const unlocked = await run(unlocking, { unlockDecember: true })
  assert.equal(statusOf(unlocked, 'fiscal period December 2026'), 'created')
  assert.equal(unlocking.state.periods[0].isLocked, false)
})

test('other 2026 periods without December are a conflict, not a generate that would overlap', async () => {
  const server = createFakeServer({ periods: [{ id: 'jan', startDate: '2026-01-01', endDate: '2026-01-31', isLocked: false }] })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'fiscal period December 2026'), 'conflict')
  assert.ok(!server.state.requests.some((request) => request.pathname.endsWith('/generate')))
})

test('AR settings already pointing at other accounts stay untouched', async () => {
  const server = createFakeServer({
    settings: { receivableAccountId: '99999999-9999-4999-8999-999999999999', vatOutputAccountId: null, roundingAccountId: null, postingEnabled: true, updatedAt: '2026-11-30T00:00:00.000Z' },
  })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'AR posting settings'), 'conflict')
  assert.ok(!server.state.requests.some((request) => request.method === 'PUT' && request.pathname.includes('settings')))
  assert.equal(outcome.exitCode, 1)
})

test('a feature missing from the registry is skipped with a warning; wildcard grants count as granted', async () => {
  const server = createFakeServer({
    registry: ['ledger.accounts.view'],
    acl: { 'role-admin': { isSuperAdmin: false, features: ['ledger.*'], organizations: null } },
  })
  const outcome = await run(server)
  assert.match(outcome.output, /\[warning\] sales_invoices_gl_posting\.invoices\.view is not in the feature registry/)
  assert.equal(statusOf(outcome, 'role features (admin)'), 'exists')
  assert.ok(!server.state.requests.some((request) => request.method === 'PUT' && request.pathname === '/api/auth/roles/acl'))
})

test('several roles: an unknown role is a conflict, organizations of a known role are kept', async () => {
  const server = createFakeServer()
  const outcome = await run(server, { roles: ['employee', 'demo-ksiegowa'] })
  assert.equal(statusOf(outcome, 'role features (employee)'), 'created')
  assert.deepEqual(server.state.acl['role-employee'].organizations, [ORG])
  assert.equal(statusOf(outcome, 'role features (demo-ksiegowa)'), 'conflict')
})

test('the optional EUR invoice is skipped with a warning without EUR and created unposted with EUR', async () => {
  const without = createFakeServer()
  const skipped = await run(without)
  assert.match(skipped.output, /\[warning\] EUR is not a currency of the organization/)
  assert.equal(statusOf(skipped, 'invoice DEMO-FV-004 (EUR, left unposted)'), 'skipped')
  assert.equal(skipped.exitCode, 0)

  const withEur = createFakeServer({ currencies: [{ id: 'eur', code: 'EUR', isBase: false, isActive: true, organizationId: ORG }] })
  const created = await run(withEur)
  const eur = withEur.state.invoices.find((invoice) => invoice.invoice_number === 'DEMO-FV-004')
  assert.ok(eur)
  assert.equal(eur.currency_code, 'EUR')
  assert.equal(withEur.state.postings[eur.id], undefined)
  assert.equal(created.exitCode, 0, created.output)

  const optedOut = createFakeServer()
  const noEur = await run(optedOut, { eurInvoice: false })
  assert.equal(statusOf(noEur, 'invoice DEMO-FV-004 (EUR, left unposted)'), undefined)
})

test('without the invoice detail route of track A the posting is skipped with a warning', async () => {
  const server = createFakeServer({ trackARoute: false })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'posting DEMO-FV-001'), 'skipped')
  assert.match(outcome.output, /\[warning\] GET \/api\/sales_invoices_gl_posting\/invoices\/\{id\} is not available/)
  assert.equal(Object.keys(server.state.postings).length, 0)
  assert.equal(outcome.exitCode, 0)
})

test('a currency list that follows another home organization is a conflict, never a create', async () => {
  const server = createFakeServer({ tokenOrgId: OTHER_ORG })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'base currency PLN'), 'conflict')
  assert.ok(!server.state.requests.some((request) => request.method === 'POST' && request.pathname === '/api/currencies/currencies'))
})

test('PLN present but not the base currency is a conflict', async () => {
  const server = createFakeServer({ currencies: [{ id: 'pln', code: 'PLN', isBase: false, isActive: true, organizationId: ORG }] })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'base currency PLN'), 'conflict')
})

test('a non-empty chart without the demo accounts is a conflict and the dependent steps are skipped', async () => {
  const server = createFakeServer({ accounts: { '010-1': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'chart of accounts (demo numbers)'), 'conflict')
  assert.equal(statusOf(outcome, 'AR posting settings'), 'skipped')
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-001'), 'skipped')
  assert.equal(outcome.exitCode, 1)
})

test('an organization without accounts gets the default chart through the import route, with a key', async () => {
  const server = createFakeServer({ accounts: {} })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'default chart of accounts import'), 'created')
  assert.equal(statusOf(outcome, 'chart of accounts (demo numbers)'), 'exists')
  assert.equal(outcome.exitCode, 0, outcome.output)
  assert.equal(server.state.importKeys.length, 1)
  assert.match(server.state.importKeys[0], SERVER_KEY_PATTERN)
  assert.equal(server.state.entries.length, 7)
  const rerun = await run(server)
  assert.equal(statusOf(rerun, 'default chart of accounts import'), 'skipped')
  assert.equal(server.state.importKeys.length, 1)
})

test('an organization with accounts skips the import without calling it', async () => {
  const server = createFakeServer()
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'default chart of accounts import'), 'skipped')
  assert.ok(!server.state.requests.some((request) => request.pathname.endsWith('/import-default-chart-of-accounts')))
})

test('a refused import is a conflict with exit code 1', async () => {
  const server = createFakeServer({ accounts: {}, importStatus: 500 })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'default chart of accounts import'), 'conflict')
  assert.equal(outcome.exitCode, 1)
})

test('--no-import-chart leaves an empty chart alone and reports the missing accounts', async () => {
  const server = createFakeServer({ accounts: {} })
  const outcome = await run(server, { importChart: false })
  assert.equal(statusOf(outcome, 'default chart of accounts import'), 'skipped')
  assert.equal(statusOf(outcome, 'chart of accounts (demo numbers)'), 'conflict')
  assert.ok(!server.state.requests.some((request) => request.pathname.endsWith('/import-default-chart-of-accounts')))
})

test('dry-run and check plan the import for an empty chart without a conflict and without writing', async () => {
  const dry = createFakeServer({ accounts: {} })
  const planned = await run(dry, { mode: 'dry-run' })
  assert.equal(statusOf(planned, 'default chart of accounts import'), 'planned')
  assert.equal(statusOf(planned, 'chart of accounts (demo numbers)'), 'planned')
  assert.equal(planned.counts.conflict ?? 0, 0, planned.output)
  assert.equal(writes(dry).length, 0)
  const checked = await run(createFakeServer({ accounts: {} }), { mode: 'check' })
  assert.equal(statusOf(checked, 'default chart of accounts import'), 'missing')
  assert.equal(checked.exitCode, 1)
})

test('a seed date after today is a conflict that stops the chain; nothing is locked or verified', async () => {
  const server = createFakeServer()
  const outcome = await run(server, {}, '2026-11-20')
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-004'), 'conflict')
  assert.equal(statusOf(outcome, 'invoice DEMO-FV-005 (PLN, left unposted for the live demo)'), 'conflict')
  assert.equal(server.state.entries.length, 6)
  assert.equal(statusOf(outcome, 'fiscal period 2026-10 locked after the seed'), 'skipped')
  assert.equal(statusOf(outcome, 'trial balance 2026-11 matches runbook v7'), 'skipped')
  assert.equal(outcome.exitCode, 1)
})

test('a foreign entry before December stops the seed before any posting (go-live guard)', async () => {
  const server = createFakeServer({
    entries: [{ id: 'x', sequenceNumber: 1, operationDate: '2026-09-30', documentNumber: 'IMPORT-1', body: {}, lines: [] }],
  })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'go-live guard (no foreign entries before December 2026)'), 'conflict')
  assert.equal(server.state.entries.length, 1)
  assert.equal(Object.keys(server.state.postings).length, 0)
  assert.equal(outcome.exitCode, 1)
})

test('a missing earlier seed posting after a later one is a conflict, never an out-of-order post', async () => {
  const server = createFakeServer({
    entries: [{ id: 'x', sequenceNumber: 1, operationDate: '2026-11-30', documentNumber: 'DEMO-PK-004', body: {}, lines: [] }],
  })
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-001'), 'conflict')
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-002'), 'skipped')
  assert.equal(server.state.entries.length, 1)
  assert.equal(outcome.exitCode, 1)
})

test('a locked seed period is a conflict unless --unlock-seed-periods is given', async () => {
  const lockedOctober = () => {
    const server = createFakeServer()
    for (let month = 1; month <= 12; month += 1) {
      const mm = String(month).padStart(2, '0')
      const end = new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10)
      server.state.periods.push({ id: `p-${mm}`, startDate: `2026-${mm}-01`, endDate: end, isLocked: mm === '10' })
    }
    return server
  }
  const refusedServer = lockedOctober()
  const refused = await run(refusedServer)
  assert.equal(statusOf(refused, 'manual entry DEMO-PK-001'), 'conflict')
  assert.equal(refusedServer.state.entries.length, 0)
  const unlockingServer = lockedOctober()
  const unlocked = await run(unlockingServer, { unlockSeedPeriods: true })
  assert.equal(unlocked.exitCode, 0, unlocked.output)
  assert.equal(unlockingServer.state.entries.length, 7)
  assert.equal(unlockingServer.state.periods.find((period) => period.id === 'p-10').isLocked, true, 'locked again after the seed')
})

test('--no-lock leaves October and November open', async () => {
  const server = createFakeServer()
  const outcome = await run(server, { lockSeedPeriods: false })
  assert.equal(outcome.exitCode, 0, outcome.output)
  assert.ok(server.state.periods.every((period) => !period.isLocked))
  assert.equal(statusOf(outcome, 'fiscal period 2026-11 locked after the seed'), 'skipped')
})

test('--check fails when the November trial balance differs from runbook v7', async () => {
  const server = createFakeServer()
  await run(server)
  server.state.reportOverride = (report) => ({ ...report, totals: { ...report.totals, ytdDebit: '21072.6800' } })
  const outcome = await run(server, { mode: 'check' })
  assert.equal(statusOf(outcome, 'trial balance 2026-11 matches runbook v7'), 'conflict')
  assert.match(outcome.output, /totals\.ytdDebit 21072\.6800 != 21072\.67/)
  assert.equal(outcome.exitCode, 1)
  server.state.reportOverride = null
  const fixed = await run(server, { mode: 'check' })
  assert.equal(fixed.exitCode, 0, fixed.output)
})

test('a replayed manual entry counts as exists, not as a second entry', async () => {
  const server = createFakeServer()
  await run(server)
  server.state.entries = server.state.entries.filter((entry) => entry.documentNumber !== 'DEMO-PK-004')
  const outcome = await run(server, { unlockSeedPeriods: true })
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-004'), 'exists')
  assert.match(outcome.output, /DEMO-PK-004: no\. 7, 2026-11-30 \(replayed\)/)
})

test('secrets never reach the output', async () => {
  const server = createFakeServer()
  const outcome = await run(server)
  assert.ok(!outcome.output.includes(CREDENTIALS.password))
  assert.ok(!outcome.output.includes(CREDENTIALS.email))
  assert.ok(!outcome.output.includes(tokenFor(ORG)))
  const failing = createFakeServer()
  await assert.rejects(
    runSetup({ options: options(), credentials: { ...CREDENTIALS, password: 'wrong-Secret-123' }, fetchImpl: failing.fetchImpl, runCli: failing.runCli, log: () => {}, today: '2026-12-02' }),
    (error) => error.message === 'login failed with HTTP 401',
  )
})

test('seed dates are fixed and never after today; the live invoice is dated inside December', () => {
  assert.equal(fixedDate('2026-10-01', '2026-12-04'), '2026-10-01')
  assert.equal(fixedDate('2026-11-30', '2026-11-30'), '2026-11-30')
  assert.equal(fixedDate('2026-11-30', '2026-11-29'), null)
  assert.equal(liveInvoiceDate('2026-12-04'), '2026-12-04')
  assert.equal(liveInvoiceDate('2026-11-30'), null)
  assert.equal(liveInvoiceDate('2027-01-15'), '2026-12-31')
})

test('the seed postings are in date order: no. 1..7 as in runbook v7', () => {
  assert.deepEqual(SEED_POSTINGS.map((posting) => posting.item.number), ['DEMO-PK-001', 'DEMO-PK-002', 'DEMO-FV-001', 'DEMO-PK-003', 'DEMO-FV-002', 'DEMO-FV-003', 'DEMO-PK-004'])
})

test('amount comparison is exact and the report comparison names every difference', () => {
  assert.equal(sameAmount('3612.6700', '3612.67'), true)
  assert.equal(sameAmount('0.0000', '0.00'), true)
  assert.equal(sameAmount('-0.0000', '0.00'), true)
  assert.equal(sameAmount('3612.6701', '3612.67'), false)
  assert.equal(sameAmount(undefined, '0.00'), false)
  const accounts = Object.entries(EXPECTED_REPORT.accounts).map(([accountNumber, figures]) => ({ rowKind: 'account', accountNumber, ...figures }))
  assert.deepEqual(compareReport({ zeroSumCheck: true, totals: EXPECTED_REPORT.totals, rows: accounts }), [])
  const broken = compareReport({ zeroSumCheck: false, totals: EXPECTED_REPORT.totals, rows: accounts.filter((row) => row.accountNumber !== '800-1') })
  assert.deepEqual(broken, ['zeroSumCheck is not true', 'account 800-1 missing'])
})

test('the idempotency key is deterministic per organization and entry, in the server format', () => {
  const input = { epoch: '3', issueDate: '2026-12-02', tenantId: TENANT, organizationId: ORG, marker: 'DEMO-PK-001' }
  const key = deterministicIdempotencyKey(input)
  assert.match(key, SERVER_KEY_PATTERN)
  assert.equal(deterministicIdempotencyKey(input), key)
  assert.notEqual(deterministicIdempotencyKey({ ...input, organizationId: OTHER_ORG }), key)
  assert.notEqual(deterministicIdempotencyKey({ ...input, marker: 'DEMO-PK-002' }), key)
})

test('wildcard feature matching', () => {
  assert.equal(featureGranted(['ledger.*'], 'ledger.entries.post'), true)
  assert.equal(featureGranted(['*'], 'ledger.entries.post'), true)
  assert.equal(featureGranted(['ledger.entries.*'], 'ledger.reports.view'), false)
  assert.equal(featureGranted(['ledger.entries.view'], 'ledger.entries.post'), false)
})

test('invoice body totals add up and carry the scope', () => {
  const body = buildInvoiceBody({ number: 'DEMO-FV-001', currency: 'PLN', net: '1000.00' }, '2026-12-01', { tenantId: TENANT, organizationId: ORG })
  assert.equal(body.issueDate, '2026-12-01T00:00:00.000Z')
  assert.equal(body.grandTotalNetAmountExact, '1000.00')
  assert.equal(body.taxTotalAmountExact, '230.00')
  assert.equal(body.grandTotalGrossAmountExact, '1230.00')
  assert.equal(body.organizationId, ORG)
  assert.equal(body.lines.length, 2)
  const live = buildInvoiceBody(
    { number: 'DEMO-FV-005', currency: 'PLN', lines: [{ name: 'Wdrożenie modułu', net: '10000.00' }, { name: 'Szkolenie', net: '2000.00' }] },
    '2026-12-04',
    { tenantId: TENANT, organizationId: ORG },
  )
  assert.deepEqual(live.lines.map((line) => [line.name, line.totalNetAmountExact, line.taxAmountExact]), [['Wdrożenie modułu', '10000.00', '2300.00'], ['Szkolenie', '2000.00', '460.00']])
  assert.equal(live.taxTotalAmountExact, '2760.00')
  assert.equal(live.grandTotalGrossAmountExact, '14760.00')
})

test('argument parsing and credentials', () => {
  const parsed = parseArgs(['--base-url', 'http://localhost:3921/', '--tenant', TENANT, '--org', ORG, '--check', '--roles', 'admin, employee'])
  assert.equal(parsed.importChart, true)
  assert.equal(parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--no-import-chart']).importChart, false)
  const flags = parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--unlock-seed-periods', '--no-lock', '--no-live-invoice', '--demo-sidebar', '--demo-admin-trim'])
  assert.deepEqual([flags.unlockSeedPeriods, flags.lockSeedPeriods, flags.liveInvoice, flags.demoSidebar, flags.demoAdminTrim], [true, false, false, true, true])
  assert.deepEqual([parsed.demoSidebar, parsed.demoAdminTrim], [false, false])
  assert.deepEqual([parsed.unlockSeedPeriods, parsed.lockSeedPeriods, parsed.liveInvoice], [false, true, true])
  assert.equal(parsed.baseUrl, 'http://localhost:3921')
  assert.equal(parsed.mode, 'check')
  assert.deepEqual(parsed.roles, ['admin', 'employee'])
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--check', '--dry-run']), UsageError)
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', 'nope', '--org', ORG]), UsageError)
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--force']), UsageError)
  assert.throws(() => readCredentials({}), UsageError)
  assert.deepEqual(readCredentials({ OM_INIT_SUPERADMIN_EMAIL: 'a@b.c', OM_INIT_SUPERADMIN_PASSWORD: 'p' }), { email: 'a@b.c', password: 'p' })
})

test('--demo-sidebar hides the demo items for admin and superadmin, keeps existing ones, and is idempotent', async () => {
  const server = createFakeServer({ sidebar: { 'role-admin': { version: 1, groupOrder: ['g'], groupLabels: {}, itemLabels: {}, hiddenItems: ['/backend/custom'], itemOrder: {} } } })
  const plain = await run(server)
  assert.equal(statusOf(plain, 'demo sidebar (admin)'), undefined, 'off by default')
  const dry = await run(server, { demoSidebar: true, mode: 'dry-run' })
  assert.equal(statusOf(dry, 'demo sidebar (admin)'), 'planned')
  const check = await run(server, { demoSidebar: true, mode: 'check' })
  assert.equal(check.exitCode, 1)
  const applied = await run(server, { demoSidebar: true })
  assert.equal(applied.exitCode, 0, applied.output)
  assert.equal(statusOf(applied, 'demo sidebar (admin)'), 'created')
  assert.equal(statusOf(applied, 'demo sidebar (superadmin)'), 'created')
  assert.deepEqual(server.state.sidebar['role-admin'].hiddenItems, ['/backend/custom', ...DEMO_HIDDEN_SIDEBAR_ITEMS])
  assert.deepEqual(server.state.sidebar['role-admin'].groupOrder, ['g'])
  assert.deepEqual(server.state.sidebar['role-superadmin'].hiddenItems, DEMO_HIDDEN_SIDEBAR_ITEMS)
  assert.ok(DEMO_HIDDEN_SIDEBAR_ITEMS.includes('/backend/default-account-posting-rules'))
  assert.ok(!DEMO_HIDDEN_SIDEBAR_ITEMS.some((href) => href.startsWith('/backend/sales_invoices_gl_posting') || href.startsWith('/backend/ledger')))
  const rerun = await run(server, { demoSidebar: true, mode: 'check' })
  assert.equal(rerun.exitCode, 0, rerun.output)
  assert.equal(statusOf(rerun, 'demo sidebar (admin)'), 'exists')
})

test('--demo-admin-trim removes only the AI and customer portal features of the admin role', async () => {
  const features = ['auth.*', 'ledger.*', 'ai_assistant.*', 'ai_assistant.view', 'customer_accounts.*', 'ai_assistant_extra.view', 'sales.*']
  const server = createFakeServer({
    acl: {
      'role-admin': { isSuperAdmin: false, features, organizations: null },
      'role-employee': { isSuperAdmin: false, features: [], organizations: [ORG] },
      'role-superadmin': { isSuperAdmin: true, features: [], organizations: null },
    },
  })
  const check = await run(server, { demoAdminTrim: true, mode: 'check' })
  assert.equal(statusOf(check, 'admin role without ai_assistant.*, customer_accounts.*'), 'missing')
  const applied = await run(server, { demoAdminTrim: true })
  assert.equal(applied.exitCode, 0, applied.output)
  const left = server.state.acl['role-admin'].features
  assert.ok(!left.some((feature) => feature.startsWith('ai_assistant.') || feature.startsWith('customer_accounts.')))
  for (const kept of ['auth.*', 'ledger.*', 'sales.*', 'ai_assistant_extra.view']) assert.ok(left.includes(kept), kept)
  const rerun = await run(server, { demoAdminTrim: true, mode: 'check' })
  assert.equal(statusOf(rerun, 'admin role without ai_assistant.*, customer_accounts.*'), 'exists')
  assert.equal(isTrimmedFeature('customer_accounts.users.view'), true)
  assert.equal(isTrimmedFeature('customers.*'), false)
})
