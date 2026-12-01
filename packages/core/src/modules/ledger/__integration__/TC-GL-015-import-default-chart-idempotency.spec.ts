import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { mintLedgerIdempotencyKey, setLedgerScopeStateInDb } from '@open-mercato/core/helpers/integration/ledgerFixtures';

/**
 * TC-GL-015: `Idempotency-Key` on the default chart-of-accounts import
 * (`POST /api/ledger/accounts/import-default-chart-of-accounts`, PR 6439), an
 * account-create caller that writes through the ORM instead of
 * `ledger.createLedgerAccount`. Two concurrent imports with the same key write
 * the chart once and both get the same 200 body; a retry replays it instead of
 * the `409 chartOfAccountsNotEmpty` a keyless retry gets; after the cutover a
 * keyless import is refused with 428.
 */

type Body = { ok?: boolean; createdAccountTypeCount?: number; createdAccountCount?: number; error?: string };

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  expect(response.status()).toBe(201);
  return ((await readJsonSafe<{ id?: string }>(response))?.id) as string;
}

test.describe('TC-GL-015: default chart import with Idempotency-Key', () => {
  test('imports once for concurrent and repeated requests with the same key', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-015 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-015 Organization ${stamp}`, tenantId });
      const headers = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}` };
      const runImport = async (key?: string) => {
        const response = await apiRequest(request, 'POST', '/api/ledger/accounts/import-default-chart-of-accounts', {
          token,
          headers: key ? { ...headers, 'Idempotency-Key': key } : headers,
          data: {},
        });
        return { status: response.status(), replayed: response.headers()['idempotency-replayed'] ?? null, body: ((await readJsonSafe<Body>(response)) ?? {}) as Body };
      };
      const chartSize = () => withClient(async (client) => {
        const result = await client.query<{ types: string; accounts: string }>(
          `select (select count(*) from ledger_account_types where tenant_id = $1 and organization_id = $2 and deleted_at is null)::text as types,
                  (select count(*) from ledger_accounts where tenant_id = $1 and organization_id = $2 and deleted_at is null)::text as accounts`,
          [tenantId, organizationId],
        );
        return { types: Number(result.rows[0].types), accounts: Number(result.rows[0].accounts) };
      });

      const key = await mintLedgerIdempotencyKey(request, token, headers);
      const [first, second] = await Promise.all([runImport(key), runImport(key)]);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(second.body).toEqual(first.body);
      expect(first.body.ok).toBe(true);
      expect(first.body.createdAccountCount).toBeGreaterThan(0);
      expect([first.replayed, second.replayed].filter((value) => value === 'true')).toHaveLength(1);
      const size = await chartSize();
      expect(size).toEqual({ types: first.body.createdAccountTypeCount, accounts: first.body.createdAccountCount });

      // A lost response: the client retries with its saved key and gets the original 200.
      const retry = await runImport(key);
      expect(retry).toMatchObject({ status: 200, replayed: 'true', body: first.body });
      expect(await chartSize()).toEqual(size);

      // Without a key the same retry is indistinguishable from someone else's chart.
      const keylessRetry = await runImport();
      expect(keylessRetry.status).toBe(409);

      // After the cutover a keyless import is refused before any work.
      await setLedgerScopeStateInDb({ tenantId, organizationId, idempotencyKeyRequired: true });
      const keyless = await runImport();
      expect(keyless.status).toBe(428);
      expect(keyless.body.error).toBe('idempotency_key_required');
      expect(await chartSize()).toEqual(size);
    } finally {
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });
});
