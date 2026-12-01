import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'

/**
 * The organization a ledger screen shows: its id when one organization is
 * selected, `null` under "All organizations" and `undefined` until the
 * backend chrome has loaded. Same source as the chart of accounts and the
 * trial balance (`currentOrganization` is set only for a concrete selection).
 */
export function useSelectedOrganizationId(): string | null | undefined {
  const { payload } = useBackendChrome()
  return payload ? payload.currentOrganization?.id ?? null : undefined
}
