#!/usr/bin/env node
// Fork-only demo preparation for the finance MVP (plan: demo-setup-plan-v2.md).
// Brings one organization to the state the demo runbook expects, through the
// public API and the existing `yarn mercato` operator commands only. Every step
// first reads the current state and writes only what is missing, so a rerun is
// a no-op. Modes: apply (default), --dry-run (reads, plans, writes nothing),
// --check (reads only, exit code 1 when the state differs from the runbook).
// Credentials come from OM_DEMO_EMAIL / OM_DEMO_PASSWORD (falling back to
// OM_INIT_SUPERADMIN_EMAIL / OM_INIT_SUPERADMIN_PASSWORD) and are never printed.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REQUIRED_ROLE_FEATURES = [
  'ledger.accounts.view',
  'ledger.entries.view',
  'ledger.entries.post',
  'ledger.reports.view',
  'ledger.periods.view',
]
export const OPTIONAL_ROLE_FEATURES = ['sales_invoices_gl_posting.invoices.view']

export const DECEMBER = { start: '2026-12-01', end: '2026-12-31' }
export const ACCOUNT_NUMBERS = {
  receivable: '200-1',
  vatOutput: '221-1',
  revenue: '700-1',
  cash: '100-1',
  bank: '130-1',
  services: '402-1',
  financialIncome: '750-1',
}

export const DEMO_INVOICES = [
  { number: 'DEMO-FV-001', day: 1, currency: 'PLN', post: true, net: '1000.00' },
  { number: 'DEMO-FV-002', day: 2, currency: 'PLN', post: true, net: '2500.00' },
  { number: 'DEMO-FV-003', day: 3, currency: 'PLN', post: true, net: '400.00' },
]
export const DEMO_EUR_INVOICE = { number: 'DEMO-FV-004', day: 3, currency: 'EUR', post: false, net: '300.00' }

export const DEMO_ENTRIES = [
  { number: 'DEMO-PK-001', day: 1, description: 'Wpłata gotówki z kasy na rachunek bankowy', debit: 'bank', credit: 'cash', amount: '5000.00' },
  { number: 'DEMO-PK-002', day: 2, description: 'Opłata za usługi obce (obsługa księgowa)', debit: 'services', credit: 'bank', amount: '1230.00' },
  { number: 'DEMO-PK-003', day: 3, description: 'Odsetki od środków na rachunku bankowym', debit: 'bank', credit: 'financialIncome', amount: '45.67' },
]

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 100
const MAX_PAGES = 50

export class UsageError extends Error {}

export function parseArgs(argv) {
  const options = {
    baseUrl: null,
    tenantId: null,
    organizationId: null,
    mode: 'apply',
    unlockDecember: false,
    roles: ['admin'],
    eurInvoice: true,
    importChart: true,
    appDir: null,
  }
  const takeValue = (index, name) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value`)
    return value
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    switch (token) {
      case '--base-url':
        options.baseUrl = takeValue(index, token).replace(/\/+$/, '')
        index += 1
        break
      case '--tenant':
        options.tenantId = takeValue(index, token)
        index += 1
        break
      case '--org':
        options.organizationId = takeValue(index, token)
        index += 1
        break
      case '--roles':
        options.roles = takeValue(index, token).split(',').map((role) => role.trim()).filter(Boolean)
        index += 1
        break
      case '--app-dir':
        options.appDir = takeValue(index, token)
        index += 1
        break
      case '--dry-run':
        options.mode = options.mode === 'check' ? 'conflicting' : 'dry-run'
        break
      case '--check':
        options.mode = options.mode === 'dry-run' ? 'conflicting' : 'check'
        break
      case '--unlock-december':
        options.unlockDecember = true
        break
      case '--no-eur-invoice':
        options.eurInvoice = false
        break
      case '--no-import-chart':
        options.importChart = false
        break
      case '--help':
      case '-h':
        options.mode = 'help'
        return options
      default:
        throw new UsageError(`unknown option ${token}`)
    }
  }
  if (options.mode === 'conflicting') throw new UsageError('--dry-run and --check exclude each other')
  if (!options.baseUrl || !/^https?:\/\//.test(options.baseUrl)) throw new UsageError('--base-url must be an http(s) URL')
  if (!options.tenantId || !UUID_PATTERN.test(options.tenantId)) throw new UsageError('--tenant must be a UUID')
  if (!options.organizationId || !UUID_PATTERN.test(options.organizationId)) throw new UsageError('--org must be a UUID')
  if (!options.roles.length) throw new UsageError('--roles must name at least one role')
  return options
}

export const USAGE = [
  'Usage: node scripts/demo/setup-finance-demo.mjs --base-url <url> --tenant <tenantId> --org <organizationId>',
  '         [--dry-run | --check] [--roles admin,employee] [--unlock-december] [--no-eur-invoice] [--no-import-chart] [--app-dir apps/mercato]',
  'Credentials: OM_DEMO_EMAIL / OM_DEMO_PASSWORD (or OM_INIT_SUPERADMIN_EMAIL / OM_INIT_SUPERADMIN_PASSWORD).',
].join('\n')

export function readCredentials(env) {
  const email = env.OM_DEMO_EMAIL || env.OM_INIT_SUPERADMIN_EMAIL
  const password = env.OM_DEMO_PASSWORD || env.OM_INIT_SUPERADMIN_PASSWORD
  if (!email || !password) throw new UsageError('set OM_DEMO_EMAIL and OM_DEMO_PASSWORD (or the OM_INIT_SUPERADMIN_* pair)')
  return { email, password }
}

export function demoDate(day, today) {
  if (today < DECEMBER.start) return null
  const wanted = `2026-12-${String(day).padStart(2, '0')}`
  return wanted <= today ? wanted : today
}

export function deterministicIdempotencyKey({ epoch, issueDate, tenantId, organizationId, marker }) {
  const digest = createHash('sha256').update(`${tenantId}|${organizationId}|${marker}`).digest('base64url')
  return `${epoch}.${issueDate}.${digest}`
}

export function featureGranted(granted, feature) {
  return granted.some((item) => {
    if (item === '*' || item === feature) return true
    if (item.endsWith('.*')) return feature.startsWith(item.slice(0, -1))
    return false
  })
}

export function decodeTokenOrgId(token) {
  const part = typeof token === 'string' ? token.split('.')[1] : null
  if (!part) return null
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return typeof claims.orgId === 'string' ? claims.orgId : null
  } catch {
    return null
  }
}

function lineAmounts(net) {
  const netCents = Math.round(Number(net) * 100)
  const taxCents = Math.round(netCents * 0.23)
  const toAmount = (cents) => (cents / 100).toFixed(2)
  return { net: toAmount(netCents), tax: toAmount(taxCents), gross: toAmount(netCents + taxCents) }
}

export function buildInvoiceBody(invoice, issueDate, scope) {
  const half = lineAmounts((Number(invoice.net) / 2).toFixed(2))
  const line = (name) => ({
    name,
    kind: 'product',
    quantity: 1,
    currencyCode: invoice.currency,
    unitPriceNet: Number(half.net),
    unitPriceNetExact: half.net,
    taxRate: 23,
    taxAmount: Number(half.tax),
    taxAmountExact: half.tax,
    totalNetAmount: Number(half.net),
    totalNetAmountExact: half.net,
    totalGrossAmount: Number(half.gross),
    totalGrossAmountExact: half.gross,
  })
  const twice = (amount) => (Number(amount) * 2).toFixed(2)
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    invoiceNumber: invoice.number,
    issueDate: `${issueDate}T00:00:00.000Z`,
    currencyCode: invoice.currency,
    lines: [line('Usługa wdrożeniowa (demo)'), line('Abonament miesięczny (demo)')],
    subtotalNetAmount: Number(twice(half.net)),
    subtotalNetAmountExact: twice(half.net),
    taxTotalAmount: Number(twice(half.tax)),
    taxTotalAmountExact: twice(half.tax),
    grandTotalNetAmount: Number(twice(half.net)),
    grandTotalNetAmountExact: twice(half.net),
    grandTotalGrossAmount: Number(twice(half.gross)),
    grandTotalGrossAmountExact: twice(half.gross),
  }
}

export function createApi({ baseUrl, fetchImpl, scope }) {
  let token = null
  const cookie = `om_selected_tenant=${scope.tenantId}; om_selected_org=${scope.organizationId}`
  const request = async (method, pathname, { body, headers = {}, form } = {}) => {
    const init = { method, headers: { accept: 'application/json', cookie, ...headers } }
    if (token) init.headers.authorization = `Bearer ${token}`
    if (form) {
      init.headers['content-type'] = 'application/x-www-form-urlencoded'
      init.body = new URLSearchParams(form).toString()
    } else if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const response = await fetchImpl(`${baseUrl}${pathname}`, init)
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, body: json, headers: response.headers }
  }
  return {
    request,
    get token() {
      return token
    },
    async login({ email, password }) {
      const response = await request('POST', '/api/auth/login', { form: { email, password } })
      if (response.status !== 200 || typeof response.body?.token !== 'string') {
        throw new Error(`login failed with HTTP ${response.status}`)
      }
      token = response.body.token
    },
  }
}

export function defaultRunCli(appDir) {
  return (args) =>
    new Promise((resolve) => {
      const child = spawn('yarn', ['mercato', ...args], { cwd: appDir, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
      child.on('error', (error) => resolve({ code: 1, stdout, stderr: String(error?.message ?? error) }))
    })
}

function lastJsonLine(stdout) {
  const lines = String(stdout).split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'))
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index])
    } catch {
      continue
    }
  }
  return null
}

async function listAll(api, pathname, query = {}) {
  const items = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ ...query, page: String(page), pageSize: String(PAGE_SIZE) })
    const response = await api.request('GET', `${pathname}?${params}`)
    if (response.status !== 200) return { ok: false, status: response.status, items }
    const pageItems = Array.isArray(response.body?.items) ? response.body.items : []
    items.push(...pageItems)
    const totalPages = Number(response.body?.totalPages ?? 1)
    if (pageItems.length < PAGE_SIZE || page >= totalPages) break
  }
  return { ok: true, items }
}

function createRun({ api, runCli, mode, log }) {
  const results = []
  const record = (step, status, detail) => {
    results.push({ step, status, detail })
    log(`[${status}] ${step}${detail ? `: ${detail}` : ''}`)
    return status
  }
  const writes = mode === 'apply'
  const missing = (step, detail) => {
    if (mode === 'check') return record(step, 'missing', detail)
    if (mode === 'dry-run') return record(step, 'planned', detail)
    return null
  }
  return { api, runCli, mode, writes, results, record, missing, warn: (message) => log(`[warning] ${message}`) }
}

async function stepRoleFeatures(run, scope) {
  const registry = await run.api.request('GET', '/api/auth/features')
  const registered = new Set((registry.body?.items ?? []).map((item) => item.id))
  const wanted = [...REQUIRED_ROLE_FEATURES]
  for (const feature of OPTIONAL_ROLE_FEATURES) {
    if (registered.has(feature)) wanted.push(feature)
    else run.warn(`${feature} is not in the feature registry of this build; not granted`)
  }
  for (const roleName of run.roles) {
    const step = `role features (${roleName})`
    const roles = await run.api.request('GET', `/api/auth/roles?${new URLSearchParams({ search: roleName, tenantId: scope.tenantId, pageSize: '100' })}`)
    const role = (roles.body?.items ?? []).find((item) => item.name === roleName)
    if (!role) {
      run.record(step, 'conflict', 'role not found in the tenant; the script does not create roles')
      continue
    }
    const aclResponse = await run.api.request('GET', `/api/auth/roles/acl?${new URLSearchParams({ roleId: role.id, tenantId: scope.tenantId })}`)
    if (aclResponse.status !== 200) {
      run.record(step, 'conflict', `cannot read the role ACL (HTTP ${aclResponse.status})`)
      continue
    }
    const acl = aclResponse.body ?? {}
    const granted = Array.isArray(acl.features) ? acl.features : []
    const lacking = acl.isSuperAdmin ? [] : wanted.filter((feature) => !featureGranted(granted, feature))
    if (!lacking.length) {
      run.record(step, 'exists', wanted.join(', '))
      continue
    }
    if (run.missing(step, `lacks ${lacking.join(', ')}`)) continue
    const update = await run.api.request('PUT', '/api/auth/roles/acl', {
      body: {
        roleId: role.id,
        tenantId: scope.tenantId,
        features: [...granted, ...lacking],
        organizations: acl.organizations ?? null,
      },
    })
    if (update.status !== 200) run.record(step, 'conflict', `grant refused (HTTP ${update.status})`)
    else run.record(step, 'created', `granted ${lacking.join(', ')}`)
  }
}

async function stepDecemberPeriod(run) {
  const step = 'fiscal period December 2026'
  const listed = await listAll(run.api, '/api/ledger/fiscal-periods')
  if (!listed.ok) return run.record(step, 'conflict', `cannot list fiscal periods (HTTP ${listed.status})`)
  const covering = listed.items.find((period) => period.startDate <= DECEMBER.start && period.endDate >= DECEMBER.end)
  if (covering && !covering.isLocked) return run.record(step, 'exists', `${covering.startDate}..${covering.endDate} open`)
  if (covering) {
    if (!run.unlockDecember) return run.record(step, 'conflict', 'the period is locked; rerun with --unlock-december to unlock it')
    if (run.missing(step, 'locked; would unlock (--unlock-december)')) return
    const unlocked = await run.api.request('POST', `/api/ledger/fiscal-periods/${covering.id}/unlock`, { body: {} })
    return unlocked.status === 200
      ? run.record(step, 'created', 'unlocked (--unlock-december)')
      : run.record(step, 'conflict', `unlock refused (HTTP ${unlocked.status})`)
  }
  const overlapping2026 = listed.items.some((period) => period.startDate <= '2026-12-31' && period.endDate >= '2026-01-01')
  if (overlapping2026) {
    return run.record(step, 'conflict', 'other 2026 periods exist but none covers December; generating the year would overlap them')
  }
  if (run.missing(step, 'no 2026 periods; would generate 2026-01..2026-12')) return
  const generated = await run.api.request('POST', '/api/ledger/fiscal-periods/generate', { body: { startDate: '2026-01-01' } })
  return generated.status === 201
    ? run.record(step, 'created', 'generated twelve 2026 periods')
    : run.record(step, 'conflict', `generate refused (HTTP ${generated.status})`)
}

async function stepBaseCurrency(run, scope) {
  const step = 'base currency PLN'
  const listed = await listAll(run.api, '/api/currencies/currencies')
  if (!listed.ok) return run.record(step, 'conflict', `cannot list currencies (HTTP ${listed.status})`)
  const own = listed.items.filter((currency) => currency.organizationId === scope.organizationId)
  run.currencies = own
  const base = own.find((currency) => currency.isBase)
  if (base) {
    return base.code === 'PLN'
      ? run.record(step, 'exists', 'PLN is the base currency')
      : run.record(step, 'conflict', `the base currency is ${base.code}; currencies are never overwritten`)
  }
  const tokenOrgId = decodeTokenOrgId(run.api.token)
  if (tokenOrgId && tokenOrgId !== scope.organizationId) {
    return run.record(step, 'conflict', 'the currency list follows the home organization of the login, not --org (currencies-org-scope-issue.md); log in with a user whose home organization is --org')
  }
  if (own.some((currency) => currency.code === 'PLN')) {
    return run.record(step, 'conflict', 'PLN exists but is not the base currency; currencies are never overwritten')
  }
  if (run.missing(step, 'would create PLN as the base currency')) return
  const created = await run.api.request('POST', '/api/currencies/currencies', {
    body: {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      code: 'PLN',
      name: 'Polski złoty',
      symbol: 'zł',
      decimalPlaces: 2,
      isBase: true,
      isActive: true,
    },
  })
  return created.status === 201 || created.status === 200
    ? run.record(step, 'created', 'PLN created as the base currency')
    : run.record(step, 'conflict', `create refused (HTTP ${created.status})`)
}

async function stepCutover(run, scope) {
  const step = 'idempotency cutover (reports activated)'
  const state = await run.api.request('GET', '/api/ledger/idempotency')
  if (state.status !== 200) return run.record(step, 'conflict', `cannot read the idempotency state (HTTP ${state.status})`)
  if (state.body?.keyRequired === true) return run.record(step, 'exists', 'keys required')
  if (run.missing(step, 'would run: yarn mercato ledger idempotency-cutover')) return
  const result = await run.runCli(['ledger', 'idempotency-cutover', '--tenant', scope.tenantId, '--org', scope.organizationId])
  return result.code === 0
    ? run.record(step, 'created', 'idempotency-cutover done')
    : run.record(step, 'conflict', `idempotency-cutover exited with ${result.code}`)
}

async function readKeyParameters(run) {
  if (run.keyParameters) return run.keyParameters
  const state = await run.api.request('GET', '/api/ledger/idempotency')
  if (state.status !== 200) return null
  run.keyParameters = { epoch: state.body.epoch, issueDate: state.body.issueDate }
  return run.keyParameters
}

async function stepImportChart(run, scope) {
  const step = 'default chart of accounts import'
  if (!run.importChart) return run.record(step, 'skipped', '--no-import-chart')
  const listed = await run.api.request('GET', `/api/ledger/accounts?${new URLSearchParams({ page: '1', pageSize: '1' })}`)
  if (listed.status !== 200) return run.record(step, 'conflict', `cannot list accounts (HTTP ${listed.status})`)
  const hasAccounts = Number(listed.body?.total ?? 0) > 0 || (listed.body?.items ?? []).length > 0
  if (hasAccounts) return run.record(step, 'skipped', 'the organization already has accounts')
  if (run.missing(step, 'no accounts; would import the default chart of accounts')) {
    run.chartImportPending = true
    return
  }
  const keyParameters = await readKeyParameters(run)
  if (!keyParameters) return run.record(step, 'conflict', 'cannot read the idempotency key parameters')
  const key = deterministicIdempotencyKey({ ...keyParameters, tenantId: scope.tenantId, organizationId: scope.organizationId, marker: 'import-default-chart-of-accounts' })
  const imported = await run.api.request('POST', '/api/ledger/accounts/import-default-chart-of-accounts', {
    headers: { 'Idempotency-Key': key },
    body: {},
  })
  if (imported.status !== 200) {
    return run.record(step, 'conflict', `import refused (HTTP ${imported.status}${imported.body?.error ? ` ${imported.body.error}` : ''})`)
  }
  return run.record(step, 'created', `${imported.body?.createdAccountCount ?? '?'} accounts, ${imported.body?.createdAccountTypeCount ?? '?'} account types`)
}

async function stepAccounts(run) {
  const step = 'chart of accounts (demo numbers)'
  const found = {}
  for (const [role, number] of Object.entries(ACCOUNT_NUMBERS)) {
    const response = await run.api.request('GET', `/api/ledger/accounts?${new URLSearchParams({ search: number, pageSize: '100' })}`)
    const account = (response.body?.items ?? []).find((item) => item.number === number)
    if (account) found[role] = account.id
  }
  const absent = Object.entries(ACCOUNT_NUMBERS).filter(([role]) => !found[role]).map(([, number]) => number)
  run.accounts = found
  if (absent.length && run.chartImportPending) {
    run.missing(step, 'the accounts come with the default chart import')
    return
  }
  if (absent.length) {
    return run.record(step, 'conflict', `missing ${absent.join(', ')}; the default chart is imported only into an empty chart of accounts (or was turned off with --no-import-chart)`)
  }
  return run.record(step, 'exists', Object.values(ACCOUNT_NUMBERS).join(', '))
}

async function stepAttest(run, scope, today) {
  const step = 'base currency attested'
  if (!run.accounts?.bank) return run.record(step, 'skipped', `needs account ${ACCOUNT_NUMBERS.bank}`)
  const probe = await run.api.request('GET', `/api/ledger/accounts/${run.accounts.bank}/balance?${new URLSearchParams({ asOf: today })}`)
  if (probe.status === 200) return run.record(step, 'exists', 'reports resolve the base currency')
  const notActivated = probe.status === 503 && probe.body?.error === 'reporting_not_activated'
  const notAttested = probe.status === 422 && probe.body?.error === 'accounting_policy_unavailable'
  if (!notActivated && !notAttested) {
    return run.record(step, 'conflict', `unexpected balance probe answer (HTTP ${probe.status} ${probe.body?.error ?? ''})`.trim())
  }
  const plan = notActivated
    ? 'cannot be probed before the cutover; would run: yarn mercato ledger attest-base-currency'
    : 'would run: yarn mercato ledger attest-base-currency'
  if (run.missing(step, plan)) return
  const result = await run.runCli(['ledger', 'attest-base-currency', '--tenant', scope.tenantId, '--org', scope.organizationId])
  const outcome = lastJsonLine(result.stdout)
  if (result.code !== 0 || outcome?.ok !== true) {
    return run.record(step, 'conflict', `attest-base-currency refused (${outcome?.reason ?? `exit ${result.code}`})`)
  }
  return run.record(step, outcome.alreadyAttested ? 'exists' : 'created', outcome.alreadyAttested ? 'already attested' : 'attested')
}

async function stepArSettings(run) {
  const step = 'AR posting settings'
  if (!run.accounts?.receivable || !run.accounts?.vatOutput) return run.record(step, 'skipped', 'needs the receivable and VAT output accounts')
  const current = await run.api.request('GET', '/api/sales_invoices_gl_posting/settings')
  if (current.status !== 200) return run.record(step, 'conflict', `cannot read the settings (HTTP ${current.status})`)
  const settings = current.body ?? {}
  const clash = []
  if (settings.receivableAccountId && settings.receivableAccountId !== run.accounts.receivable) clash.push('receivable')
  if (settings.vatOutputAccountId && settings.vatOutputAccountId !== run.accounts.vatOutput) clash.push('VAT output')
  if (clash.length) return run.record(step, 'conflict', `${clash.join(' and ')} account already set to another account; left as is`)
  const complete = settings.receivableAccountId && settings.vatOutputAccountId && settings.postingEnabled === true
  if (complete) return run.record(step, 'exists', `${ACCOUNT_NUMBERS.receivable} / ${ACCOUNT_NUMBERS.vatOutput}, posting enabled`)
  if (run.missing(step, 'would fill the empty accounts and enable posting')) return
  const saved = await run.api.request('PUT', '/api/sales_invoices_gl_posting/settings', {
    body: {
      receivableAccountId: run.accounts.receivable,
      vatOutputAccountId: run.accounts.vatOutput,
      roundingAccountId: settings.roundingAccountId ?? null,
      postingEnabled: true,
      updatedAt: settings.updatedAt ?? null,
    },
  })
  return saved.status === 200
    ? run.record(step, 'created', 'empty fields filled, posting enabled')
    : run.record(step, 'conflict', `save refused (HTTP ${saved.status})`)
}

async function findInvoice(run, number) {
  const response = await run.api.request('GET', `/api/sales/invoices?${new URLSearchParams({ search: number, pageSize: '100' })}`)
  if (response.status !== 200) return { ok: false, status: response.status }
  const invoice = (response.body?.items ?? []).find((item) => (item.invoiceNumber ?? item.invoice_number) === number)
  return { ok: true, invoice: invoice ?? null }
}

async function ensureInvoice(run, scope, invoice, issueDate) {
  const step = `invoice ${invoice.number} (${invoice.currency})`
  const found = await findInvoice(run, invoice.number)
  if (!found.ok) {
    run.record(step, 'conflict', `cannot list invoices (HTTP ${found.status})`)
    return null
  }
  if (found.invoice) {
    run.record(step, 'exists', `issued ${String(found.invoice.issueDate ?? found.invoice.issue_date ?? '').slice(0, 10)}`)
    return found.invoice.id
  }
  if (run.missing(step, `would create, issue date ${issueDate}`)) return null
  const created = await run.api.request('POST', '/api/sales/invoices', { body: buildInvoiceBody(invoice, issueDate, scope) })
  const id = created.body?.invoiceId ?? created.body?.id
  if (created.status !== 201 || !id) {
    run.record(step, 'conflict', `create refused (HTTP ${created.status})`)
    return null
  }
  run.record(step, 'created', `issue date ${issueDate}`)
  return id
}

async function ensurePosted(run, invoice, invoiceId, operationDate) {
  const step = `posting ${invoice.number}`
  const posting = await run.api.request('GET', `/api/sales_invoices_gl_posting/postings/${invoiceId}`)
  if (posting.status === 200) return run.record(step, 'exists', 'posted to the ledger')
  if (posting.status !== 404) return run.record(step, 'conflict', `cannot read the posting (HTTP ${posting.status})`)
  if (!run.accounts?.revenue) return run.record(step, 'skipped', `needs account ${ACCOUNT_NUMBERS.revenue}`)
  if (run.mode === 'check') return run.record(step, 'missing', 'not posted')
  const detail = await run.api.request('GET', `/api/sales_invoices_gl_posting/invoices/${invoiceId}`)
  const lines = Array.isArray(detail.body?.lines) ? detail.body.lines : null
  if (detail.status !== 200 || !lines) {
    run.warn(`GET /api/sales_invoices_gl_posting/invoices/{id} is not available (HTTP ${detail.status}); posting needs the invoice line ids of track A`)
    return run.record(step, 'skipped', 'invoice line ids unavailable in this build')
  }
  if (run.missing(step, `would post on ${operationDate}`)) return
  const posted = await run.api.request('POST', `/api/sales_invoices_gl_posting/postings/${invoiceId}/post`, {
    body: {
      lineAccounts: lines.filter((line) => line.postable !== false).map((line) => ({ salesInvoiceLineId: line.id, accountId: run.accounts.revenue })),
      operationDate,
    },
  })
  return posted.status === 200
    ? run.record(step, 'created', `posted on ${operationDate}`)
    : run.record(step, 'conflict', `posting refused (HTTP ${posted.status} ${posted.body?.code ?? ''})`.trim())
}

async function stepInvoices(run, scope, today) {
  for (const invoice of DEMO_INVOICES) {
    const issueDate = demoDate(invoice.day, today)
    if (!issueDate) {
      run.record(`invoice ${invoice.number} (${invoice.currency})`, 'conflict', `today (${today}) is before December 2026`)
      continue
    }
    const id = await ensureInvoice(run, scope, invoice, issueDate)
    if (id) await ensurePosted(run, invoice, id, issueDate)
    else if (run.mode !== 'apply') run.record(`posting ${invoice.number}`, run.mode === 'check' ? 'missing' : 'planned', 'invoice not there yet')
  }
  if (!run.eurInvoice) return
  const step = `invoice ${DEMO_EUR_INVOICE.number} (EUR, left unposted)`
  if (!(run.currencies ?? []).some((currency) => currency.code === 'EUR' && currency.isActive !== false)) {
    run.warn('EUR is not a currency of the organization; the optional EUR invoice is skipped')
    run.record(step, 'skipped', 'EUR unavailable')
    return
  }
  const issueDate = demoDate(DEMO_EUR_INVOICE.day, today)
  if (!issueDate) {
    run.record(step, 'conflict', `today (${today}) is before December 2026`)
    return
  }
  await ensureInvoice(run, scope, DEMO_EUR_INVOICE, issueDate)
}

async function findEntries(run) {
  const listed = await listAll(run.api, '/api/ledger/journal-entries', { sortField: 'sequenceNumber', sortDir: 'desc' })
  if (!listed.ok) return null
  const byNumber = new Map()
  for (const entry of listed.items) {
    if (entry.documentNumber && !byNumber.has(entry.documentNumber)) byNumber.set(entry.documentNumber, entry)
  }
  return byNumber
}

async function stepManualEntries(run, scope, today) {
  const existing = await findEntries(run)
  if (!existing) {
    run.record('manual journal entries', 'conflict', 'cannot list journal entries')
    return
  }
  let keyParameters = null
  for (const entry of DEMO_ENTRIES) {
    const step = `manual entry ${entry.number}`
    const found = existing.get(entry.number)
    if (found) {
      run.record(step, 'exists', `no. ${found.sequenceNumber}, ${found.operationDate}`)
      continue
    }
    const operationDate = demoDate(entry.day, today)
    if (!operationDate) {
      run.record(step, 'conflict', `today (${today}) is before December 2026`)
      continue
    }
    const debitAccount = run.accounts?.[entry.debit]
    const creditAccount = run.accounts?.[entry.credit]
    if (!debitAccount || !creditAccount) {
      run.record(step, 'skipped', `needs accounts ${ACCOUNT_NUMBERS[entry.debit]} and ${ACCOUNT_NUMBERS[entry.credit]}`)
      continue
    }
    if (run.missing(step, `would post on ${operationDate}`)) continue
    keyParameters = keyParameters ?? (await readKeyParameters(run))
    if (!keyParameters) {
      run.record(step, 'conflict', 'cannot read the idempotency key parameters')
      continue
    }
    const key = deterministicIdempotencyKey({ ...keyParameters, tenantId: scope.tenantId, organizationId: scope.organizationId, marker: entry.number })
    const posted = await run.api.request('POST', '/api/ledger/journal-entries', {
      headers: { 'Idempotency-Key': key },
      body: {
        operationDate,
        documentNumber: entry.number,
        description: entry.description,
        lines: [
          { accountId: debitAccount, debit: entry.amount },
          { accountId: creditAccount, credit: entry.amount },
        ],
      },
    })
    const replayed = posted.headers?.get?.('idempotency-replayed') === 'true'
    if (posted.status === 201 || posted.status === 200) {
      run.record(step, replayed ? 'exists' : 'created', `no. ${posted.body?.sequenceNumber ?? '?'}, ${operationDate}${replayed ? ' (replayed)' : ''}`)
    } else {
      run.record(step, 'conflict', `post refused (HTTP ${posted.status} ${posted.body?.error ?? ''})`.trim())
    }
  }
}

export function summarize(results, mode) {
  const counts = {}
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1
  const firstStatus = { apply: 'created', 'dry-run': 'planned', check: 'missing' }[mode] ?? 'created'
  const line = [firstStatus, 'exists', 'skipped', 'conflict'].map((status) => `${status}=${counts[status] ?? 0}`).join(' ')
  const failed = (counts.conflict ?? 0) > 0 || (mode === 'check' && (counts.missing ?? 0) > 0)
  return { counts, line, exitCode: failed ? 1 : 0 }
}

export async function runSetup({ options, credentials, fetchImpl, runCli, log, today }) {
  const scope = { tenantId: options.tenantId, organizationId: options.organizationId }
  const api = createApi({ baseUrl: options.baseUrl, fetchImpl, scope })
  const run = createRun({ api, runCli, mode: options.mode, log })
  run.roles = options.roles
  run.unlockDecember = options.unlockDecember
  run.eurInvoice = options.eurInvoice
  run.importChart = options.importChart
  log(`mode: ${options.mode}; organization ${scope.organizationId}; today (UTC) ${today}`)
  await api.login(credentials)
  await stepRoleFeatures(run, scope)
  await stepDecemberPeriod(run)
  await stepBaseCurrency(run, scope)
  await stepCutover(run, scope)
  await stepImportChart(run, scope)
  await stepAccounts(run)
  await stepAttest(run, scope, today)
  await stepArSettings(run)
  await stepInvoices(run, scope, today)
  await stepManualEntries(run, scope, today)
  const summary = summarize(run.results, options.mode)
  log(`summary: ${summary.line}`)
  return { results: run.results, ...summary }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options
  try {
    options = parseArgs(argv)
    if (options.mode === 'help') {
      console.log(USAGE)
      return 0
    }
    const credentials = readCredentials(env)
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
    const appDir = path.resolve(repoRoot, options.appDir ?? 'apps/mercato')
    const outcome = await runSetup({
      options,
      credentials,
      fetchImpl: globalThis.fetch,
      runCli: defaultRunCli(appDir),
      log: (line) => console.log(line),
      today: new Date().toISOString().slice(0, 10),
    })
    return outcome.exitCode
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`)
      console.error(USAGE)
      return 2
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  process.exitCode = await main()
}
