// Rows of the hierarchical chart-of-accounts list (Figma "06 Plan kont"):
// one group row per account type with its accounts nested under it. In the
// Phase 1 data model the hierarchy is account type → analytical accounts
// (LedgerAccount has no parent), the same grouping the trial balance uses.
// Pure functions only; amounts stay exact (bigint units of 1/10 000).

import { formatAmountUnits, parseAmountUnits } from '../../lib/decimalAmount'

export type NormalBalance = 'DEBIT' | 'CREDIT'

export type ChartAccount = {
  id: string
  number: string
  description: string | null
  accountTypeId: string
  organizationId: string
  tenantId: string
  updatedAt: string | null
}

export type ChartAccountType = {
  id: string
  number: string
  name: string
  normalBalance: NormalBalance
  accountGroupId: string | null
  organizationId?: string
}

export type ChartAccountGroup = { id: string; code: string; name: string; organizationId?: string }

/** `undefined` = not loaded yet, `null` = unavailable for this account. */
export type BalanceMap = Record<string, string | null | undefined>

export type ChartAccountRow = {
  kind: 'account'
  id: string
  number: string
  description: string | null
  accountTypeId: string
  typeName: string
  groupName: string | null
  normalBalance: NormalBalance | null
  balance: string | null | undefined
  organizationId: string
  tenantId: string
  updatedAt: string | null
}

export type ChartTypeRow = {
  kind: 'type'
  id: string
  accountTypeId: string
  number: string
  name: string
  normalBalance: NormalBalance
  accountCount: number
  balance: string | null | undefined
  subRows: ChartAccountRow[]
}

export type ChartRow = ChartTypeRow | ChartAccountRow

export type ChartSegment = 'all' | 'debit' | 'credit'

export type ChartFilter = {
  segment: ChartSegment
  search: string
  accountTypeId?: string | null
  accountGroupId?: string | null
}

const byNumber = (left: { number: string; id: string }, right: { number: string; id: string }) =>
  left.number.localeCompare(right.number, 'en', { numeric: true }) || left.id.localeCompare(right.id)

/**
 * Sum of the group's account balances: `undefined` while any is still
 * loading, `null` when any is unavailable (never a partial sum).
 */
export function sumBalances(values: Array<string | null | undefined>): string | null | undefined {
  if (values.some((value) => value === undefined)) return undefined
  if (values.some((value) => value === null)) return null
  const units = values.reduce<bigint>((sum, value) => sum + parseAmountUnits(value as string), BigInt(0))
  const negative = units < BigInt(0)
  const absolute = negative ? -units : units
  const whole = absolute / BigInt(10000)
  const fraction = (absolute % BigInt(10000)).toString().padStart(4, '0')
  return `${negative ? '-' : ''}${whole}.${fraction}`
}

function matchesFilter(account: ChartAccount, type: ChartAccountType | undefined, filter: ChartFilter): boolean {
  if (filter.segment === 'debit' && type?.normalBalance !== 'DEBIT') return false
  if (filter.segment === 'credit' && type?.normalBalance !== 'CREDIT') return false
  if (filter.accountTypeId && account.accountTypeId !== filter.accountTypeId) return false
  if (filter.accountGroupId && (type?.accountGroupId ?? null) !== filter.accountGroupId) return false
  const query = filter.search.trim().toLowerCase()
  if (!query) return true
  return (
    account.number.toLowerCase().includes(query)
    || (account.description ?? '').toLowerCase().includes(query)
    || (type ? `${type.number} ${type.name}`.toLowerCase().includes(query) : false)
  )
}

/**
 * Group rows (by account type, ordered by number) with their matching
 * accounts. Types without matching accounts are left out, so a filtered view
 * shows only groups that contain results.
 */
export function buildChartRows(
  accounts: ChartAccount[],
  types: ChartAccountType[],
  groups: ChartAccountGroup[],
  balances: BalanceMap,
  filter: ChartFilter,
): ChartTypeRow[] {
  const typeById = new Map(types.map((type) => [type.id, type]))
  const groupById = new Map(groups.map((group) => [group.id, group]))
  const accountsByType = new Map<string, ChartAccount[]>()
  for (const account of accounts) {
    if (!matchesFilter(account, typeById.get(account.accountTypeId), filter)) continue
    const list = accountsByType.get(account.accountTypeId) ?? []
    list.push(account)
    accountsByType.set(account.accountTypeId, list)
  }
  const rows: ChartTypeRow[] = []
  const orderedTypeIds = [...accountsByType.keys()].sort((left, right) => {
    const a = typeById.get(left)
    const b = typeById.get(right)
    if (a && b) return byNumber(a, b)
    if (a) return -1
    if (b) return 1
    return left.localeCompare(right)
  })
  for (const typeId of orderedTypeIds) {
    const type = typeById.get(typeId)
    const members = (accountsByType.get(typeId) ?? []).sort(byNumber)
    const groupName = type?.accountGroupId ? groupById.get(type.accountGroupId)?.name ?? null : null
    const subRows: ChartAccountRow[] = members.map((account) => ({
      kind: 'account',
      id: account.id,
      number: account.number,
      description: account.description,
      accountTypeId: account.accountTypeId,
      typeName: type ? `${type.number} ${type.name}` : account.accountTypeId,
      groupName,
      normalBalance: type?.normalBalance ?? null,
      balance: balances[account.id],
      organizationId: account.organizationId,
      tenantId: account.tenantId,
      updatedAt: account.updatedAt,
    }))
    rows.push({
      kind: 'type',
      id: `type:${typeId}`,
      accountTypeId: typeId,
      number: type?.number ?? '',
      name: type?.name ?? typeId,
      normalBalance: type?.normalBalance ?? 'DEBIT',
      accountCount: subRows.length,
      balance: sumBalances(subRows.map((row) => row.balance)),
      subRows,
    })
  }
  return rows
}

/**
 * The rows of one organization. The list routes span the request scope (the
 * selected organization and its child organizations), while balances, the
 * import and the reports read the selected organization only; `null` (no
 * single organization selected) keeps every row.
 */
export function ofOrganization<T extends { organizationId?: string }>(items: T[], organizationId: string | null): T[] {
  if (organizationId === null) return items
  return items.filter((item) => item.organizationId === organizationId)
}

export function countAccounts(rows: ChartTypeRow[]): number {
  return rows.reduce((sum, row) => sum + row.accountCount, 0)
}

/** Display form of an exact decimal string, grouped and with 2–4 decimals for `locale`. */
export function formatBalance(value: string, locale?: string): string {
  return formatAmountUnits(parseAmountUnits(value), locale)
}
