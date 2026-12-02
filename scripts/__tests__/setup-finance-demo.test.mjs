import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ACCOUNT_NUMBERS,
  UsageError,
  buildInvoiceBody,
  demoDate,
  deterministicIdempotencyKey,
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

function createFakeServer(overrides = {}) {
  let sequence = 0
  const nextId = () => {
    sequence += 1
    return `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`
  }
  const accounts = Object.fromEntries(Object.values(ACCOUNT_NUMBERS).map((number) => [number, nextId()]))
  const state = {
    registry: ['ledger.accounts.view', 'ledger.entries.view', 'ledger.entries.post', 'ledger.reports.view', 'ledger.periods.view', 'sales_invoices_gl_posting.invoices.view'],
    roles: [{ id: 'role-admin', name: 'admin' }, { id: 'role-employee', name: 'employee' }],
    acl: { 'role-admin': { isSuperAdmin: false, features: ['auth.*'], organizations: null }, 'role-employee': { isSuperAdmin: false, features: [], organizations: [ORG] } },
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
      state.invoices.push({ id, invoice_number: body.invoiceNumber, issue_date: body.issueDate, currency_code: body.currencyCode })
      state.invoiceLines[id] = body.lines.map(() => ({ id: nextId(), postable: true }))
      return json(201, { invoiceId: id })
    }
    const postingRead = pathname.match(/^\/api\/sales_invoices_gl_posting\/postings\/([^/]+)$/)
    if (postingRead) return state.postings[postingRead[1]] ? json(200, state.postings[postingRead[1]]) : json(404, { code: 'POSTING_NOT_FOUND' })
    const postingWrite = pathname.match(/^\/api\/sales_invoices_gl_posting\/postings\/([^/]+)\/post$/)
    if (postingWrite) {
      if (!state.settings.postingEnabled) return json(422, { code: 'POSTING_DISABLED' })
      state.postings[postingWrite[1]] = { journalEntryId: nextId(), operationDate: body.operationDate, lineAccounts: body.lineAccounts }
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
      const entry = { id: nextId(), sequenceNumber: state.entries.length + 1, operationDate: body.operationDate, documentNumber: body.documentNumber, body }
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
  return { baseUrl: 'http://demo.test', tenantId: TENANT, organizationId: ORG, mode: 'apply', unlockDecember: false, roles: ['admin'], eurInvoice: true, importChart: true, appDir: null, ...extra }
}

async function run(server, extra = {}, today = '2026-12-02') {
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
  assert.deepEqual(server.state.invoices.map((invoice) => invoice.invoice_number), ['DEMO-FV-001', 'DEMO-FV-002', 'DEMO-FV-003'])
  assert.equal(Object.keys(server.state.postings).length, 3)
  for (const posting of Object.values(server.state.postings)) {
    assert.ok(posting.lineAccounts.every((line) => line.accountId === server.state.accounts['700-1']))
  }
  assert.deepEqual(server.state.entries.map((entry) => [entry.documentNumber, entry.operationDate]), [
    ['DEMO-PK-001', '2026-12-01'],
    ['DEMO-PK-002', '2026-12-02'],
    ['DEMO-PK-003', '2026-12-02'],
  ])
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
  assert.equal(server.state.entries.length, 3)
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
  assert.equal(server.state.entries.length, 3)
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

test('before December 2026 no demo date exists, so invoices and entries are conflicts', async () => {
  const server = createFakeServer()
  const outcome = await run(server, {}, '2026-11-30')
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-001'), 'conflict')
  assert.equal(statusOf(outcome, 'invoice DEMO-FV-001 (PLN)'), 'conflict')
  assert.equal(server.state.entries.length, 0)
})

test('a replayed manual entry counts as exists, not as a second entry', async () => {
  const server = createFakeServer()
  await run(server)
  server.state.entries = server.state.entries.filter((entry) => entry.documentNumber !== 'DEMO-PK-002')
  const outcome = await run(server)
  assert.equal(statusOf(outcome, 'manual entry DEMO-PK-002'), 'exists')
  assert.match(outcome.output, /DEMO-PK-002: no\. 2, 2026-12-02 \(replayed\)/)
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

test('demo dates stay in December 2026 and never after today', () => {
  assert.equal(demoDate(1, '2026-12-02'), '2026-12-01')
  assert.equal(demoDate(3, '2026-12-02'), '2026-12-02')
  assert.equal(demoDate(3, '2027-01-15'), '2026-12-03')
  assert.equal(demoDate(1, '2026-11-30'), null)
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
})

test('argument parsing and credentials', () => {
  const parsed = parseArgs(['--base-url', 'http://localhost:3921/', '--tenant', TENANT, '--org', ORG, '--check', '--roles', 'admin, employee'])
  assert.equal(parsed.importChart, true)
  assert.equal(parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--no-import-chart']).importChart, false)
  assert.equal(parsed.baseUrl, 'http://localhost:3921')
  assert.equal(parsed.mode, 'check')
  assert.deepEqual(parsed.roles, ['admin', 'employee'])
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--check', '--dry-run']), UsageError)
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', 'nope', '--org', ORG]), UsageError)
  assert.throws(() => parseArgs(['--base-url', 'http://x', '--tenant', TENANT, '--org', ORG, '--force']), UsageError)
  assert.throws(() => readCredentials({}), UsageError)
  assert.deepEqual(readCredentials({ OM_INIT_SUPERADMIN_EMAIL: 'a@b.c', OM_INIT_SUPERADMIN_PASSWORD: 'p' }), { email: 'a@b.c', password: 'p' })
})
