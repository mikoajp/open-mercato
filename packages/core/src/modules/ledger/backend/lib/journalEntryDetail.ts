// Pure helpers for the read-only journal entry detail (Figma "02 Zapis
// księgowy"): the entry's fiscal period, the debit/credit control sums and
// the display of dates. Amounts stay exact (bigint units of 1/10 000).

import { sumAmountUnits } from '../../lib/decimalAmount'

export type FiscalPeriodSummary = { id: string; startDate: string; endDate: string; isLocked: boolean }

/**
 * The period of `organizationId` whose closed date range contains `date`
 * (YYYY-MM-DD), if any: the rule of postJournalEntry's
 * requireCoveringUnlockedFiscalPeriod (operation date, entry organization).
 * The period list may span several organizations of the request scope.
 */
export function findPeriodForDate<T extends FiscalPeriodSummary & { organizationId: string }>(
  periods: T[],
  date: string,
  organizationId: string,
): T | null {
  const day = date.slice(0, 10)
  return periods.find((period) => period.organizationId === organizationId && period.startDate <= day && day <= period.endDate) ?? null
}

export type EntryBalance = { debit: bigint; credit: bigint; difference: bigint; balanced: boolean }

/** Debit and credit totals of the lines and their difference (debit − credit). */
export function entryBalance(lines: Array<{ debit: string; credit: string }>): EntryBalance {
  const debit = sumAmountUnits(lines.map((line) => line.debit))
  const credit = sumAmountUnits(lines.map((line) => line.credit))
  const difference = debit - credit
  return { debit, credit, difference, balanced: difference === BigInt(0) }
}

function toUtcDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value)
  if (!match) return null
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
}

/** A calendar date (YYYY-MM-DD) as "25 września 2026" in `locale`, independent of the viewer's time zone. */
export function formatLongDate(value: string, locale?: string): string {
  const date = toUtcDate(value)
  if (!date) return value
  try {
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date)
  } catch {
    return value.slice(0, 10)
  }
}

/** A period's label: "wrzesień 2026" for a single calendar month, otherwise the date range. */
export function formatPeriodLabel(period: FiscalPeriodSummary, locale?: string): string {
  const start = toUtcDate(period.startDate)
  const end = toUtcDate(period.endDate)
  if (!start || !end) return `${period.startDate} – ${period.endDate}`
  const lastDayOfStartMonth = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0))
  const isCalendarMonth = start.getUTCDate() === 1 && end.getTime() === lastDayOfStartMonth.getTime()
  if (isCalendarMonth) {
    try {
      const label = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(start)
      return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1)
    } catch {
      return `${period.startDate} – ${period.endDate}`
    }
  }
  return `${formatLongDate(period.startDate, locale)} – ${formatLongDate(period.endDate, locale)}`
}
