import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth';
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { deleteGeneralEntityIfExists, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteCurrenciesEntityIfExists, generateUniqueCurrencyCode } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  createAccountFixture,
  createAccountTypeFixture,
  createFiscalPeriodFixture,
  mintLedgerIdempotencyKey,
} from '@open-mercato/core/helpers/integration/ledgerFixtures';
import { createLedgerBrowserFixture } from './ledgerBrowserFixture';

/**
 * TC-GL-021: manual journal entry, `POST /api/ledger/journal-entries`
 * (MVP "post immediately" form; plan: manual-entry-plan.md).
 *
 * API smoke against a real database and server:
 * - a valid entry is posted by ledger.postJournalEntry (201, entry readable back,
 *   type NORMAL, base currency of the selected organization);
 * - a real user without ledger.entries.post gets 403 (and still reads with view);
 * - "All organizations" selected is 422 and posts nothing;
 * - an unbalanced entry is 400 with translated per-field details and posts nothing;
 * - the same Idempotency-Key twice (concurrently, then once more) posts one
 *   entry and returns the same body, the repeats with `Idempotency-Replayed: true`;
 * - a keyless post still works (keys are optional until the organization's cutover);
 * - a locked period is 422; refusals do not burn sequence numbers.
 *
 * Browser path (/backend/ledger/journal-entries/create):
 * - list -> New journal entry -> fill -> Post disabled while unbalanced ->
 *   balanced -> Post asks for confirmation; Cancel posts nothing ->
 *   confirming posts one entry -> the posted entry opens;
 * - a real server 400 body is shown next to the description and the line;
 * - All organizations shows "Choose one organization" and no form;
 * - a user without ledger.entries.post sees no button and cannot open the form.
 * Screenshots (1280 px) are written only when TC_GL_021_SHOTS_DIR is set.
 */

type PostBody = {
  journalEntryId?: string;
  sequenceNumber?: number;
  error?: string;
  details?: Array<{ path: Array<string | number>; message: string }>;
};

type EntryRow = {
  id: string;
  sequenceNumber: number;
  type: string;
  currencyId: string;
  description: string;
  operationDate: string;
  organizationId: string;
  lines?: Array<{ accountId: string; debit: string; credit: string }>;
};

function monthBounds(now: Date): { startDate: string; endDate: string; today: string } {
  const pad = (value: number) => String(value).padStart(2, '0');
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const lastDay = new Date(year, month, 0).getDate();
  return {
    startDate: `${year}-${pad(month)}-01`,
    endDate: `${year}-${pad(month)}-${pad(lastDay)}`,
    today: `${year}-${pad(month)}-${pad(now.getDate())}`,
  };
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.TC_GL_021_SHOTS_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name), fullPage: true });
}

async function pickAccount(page: Page, line: number, query: string, label: RegExp): Promise<void> {
  const input = page.locator(`#manual-entry-line-${line}-account`);
  await input.click();
  await input.fill(query);
  await page.getByRole('option', { name: label }).first().click();
}

async function openPostDialog(page: Page) {
  await page.getByTestId('ledger-manual-entry-post').click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Post the journal entry?');
  return dialog;
}

async function expectNotCoveredByFloatingCta(page: Page, target: ReturnType<Page['getByTestId']>): Promise<void> {
  const cta = page.locator('.om-demo-feedback-floating');
  if (!(await cta.isVisible().catch(() => false))) return;
  const [ctaBox, targetBox] = await Promise.all([cta.boundingBox(), target.boundingBox()]);
  if (!ctaBox || !targetBox) return;
  const overlaps = targetBox.x < ctaBox.x + ctaBox.width && ctaBox.x < targetBox.x + targetBox.width
    && targetBox.y < ctaBox.y + ctaBox.height && ctaBox.y < targetBox.y + targetBox.height;
  expect(overlaps, `Post ${JSON.stringify(targetBox)} is covered by the floating CTA ${JSON.stringify(ctaBox)}`).toBe(false);
}

const randomSlug = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

async function createTenant(request: APIRequestContext, token: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/directory/tenants', { token, data: { name } });
  const body = await readJsonSafe<{ id?: string }>(response);
  expect(response.status(), 'POST /api/directory/tenants should return 201').toBe(201);
  return body?.id as string;
}

function scopedHeaders(scope: { tenantId: string; organizationId: string }): Record<string, string> {
  return {
    Cookie: `om_selected_tenant=${encodeURIComponent(scope.tenantId)}; om_selected_org=${encodeURIComponent(scope.organizationId)}`,
  };
}

test.describe('TC-GL-021: manual journal entry (POST /api/ledger/journal-entries)', () => {
  test('a real user without ledger.entries.post gets 403 and still reads entries', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin');
    const { organizationId, tenantId } = getTokenContext(adminToken);
    let roleId: string | null = null;
    let userId: string | null = null;
    try {
      roleId = await createRoleFixture(request, adminToken, { name: randomSlug('QA-GL-021-view-only'), tenantId });
      await setRoleAclFeatures(request, adminToken, { roleId, features: ['ledger.entries.view'] });
      const email = `qa-gl-021-${randomUUID().slice(0, 8)}@acme.com`;
      userId = await createUserFixture(request, adminToken, { email, password: 'QaValid1!Pass', organizationId, roles: [roleId] });
      const viewOnlyToken = await getAuthToken(request, email, 'QaValid1!Pass');

      const post = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
        token: viewOnlyToken,
        data: { operationDate: '2026-11-30', description: 'QA forbidden', lines: [] },
      });
      expect(post.status(), 'POST without ledger.entries.post').toBe(403);
      const list = await apiRequest(request, 'GET', '/api/ledger/journal-entries', { token: viewOnlyToken });
      expect(list.status(), 'GET with ledger.entries.view').toBe(200);
    } finally {
      await deleteUserIfExists(request, adminToken, userId);
      await deleteRoleIfExists(request, adminToken, roleId);
    }
  });

  test('posts, refuses and replays manual entries against the real database', async ({ request }) => {
    test.setTimeout(120_000);
    const token = await getAuthToken(request, 'superadmin');
    const stamp = randomUUID();
    let tenantId: string | null = null;
    let organizationId: string | null = null;
    let currencyId: string | null = null;
    let accountTypeId: string | null = null;
    const accountIds: string[] = [];
    let headers: Record<string, string> = {};

    try {
      tenantId = await createTenant(request, token, `QA TC-GL-021 Tenant ${stamp}`);
      organizationId = await createOrganizationFixture(request, token, { name: `QA TC-GL-021 Organization ${stamp}`, tenantId });
      const scope = { tenantId, organizationId };
      headers = scopedHeaders(scope);

      const currencyResponse = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token,
        headers,
        data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA TC-GL-021 base', isBase: true },
      });
      expect(currencyResponse.status(), 'base currency created').toBe(201);
      currencyId = ((await readJsonSafe<{ id?: string }>(currencyResponse))?.id) as string;

      await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2026-11-01', endDate: '2026-11-30' }, { headers });
      const lockedPeriodId = await createFiscalPeriodFixture(request, token, { ...scope, startDate: '2026-10-01', endDate: '2026-10-31' }, { headers });
      const lock = await apiRequest(request, 'POST', `/api/ledger/fiscal-periods/${lockedPeriodId}/lock`, { token, headers });
      expect(lock.status(), 'October locked').toBe(200);

      accountTypeId = await createAccountTypeFixture(request, token, { ...scope, number: '100', name: 'QA TC-GL-021', normalBalance: 'DEBIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '100-1', accountTypeId, description: 'QA cash' }, { headers });
      const revenue = await createAccountFixture(request, token, { ...scope, number: '100-2', accountTypeId, description: 'QA revenue' }, { headers });
      accountIds.push(cash, revenue);

      const entryBody = (description: string, credit = '123.45') => ({
        operationDate: '2026-11-30',
        documentType: 'PK',
        documentNumber: `PK/${description}`,
        description,
        lines: [
          { accountId: cash, debit: '123.45' },
          { accountId: revenue, credit },
        ],
      });
      const post = async (data: unknown, extraHeaders: Record<string, string> = {}, cookieHeaders = headers) => {
        const response = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
          token,
          headers: { ...cookieHeaders, ...extraHeaders },
          data,
        });
        return {
          status: response.status(),
          replayed: response.headers()['idempotency-replayed'] ?? null,
          body: ((await readJsonSafe<PostBody>(response)) ?? {}) as PostBody,
        };
      };
      const countEntries = () => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          'select count(*)::text as count from journal_entries where tenant_id = $1 and organization_id = $2',
          [tenantId, organizationId],
        );
        return Number(result.rows[0].count);
      });
      const readEntry = async (id: string): Promise<EntryRow> => {
        const response = await apiRequest(request, 'GET', `/api/ledger/journal-entries?id=${encodeURIComponent(id)}`, { token, headers });
        expect(response.status()).toBe(200);
        const body = (await readJsonSafe<{ items?: EntryRow[] }>(response)) ?? {};
        return (body.items ?? [])[0] as EntryRow;
      };

      // 1. A valid keyless entry.
      const keyless = await post(entryBody('keyless'));
      expect(keyless.status, JSON.stringify(keyless.body)).toBe(201);
      expect(keyless.body.sequenceNumber).toBe(1);
      const posted = await readEntry(keyless.body.journalEntryId as string);
      expect(posted).toMatchObject({
        type: 'NORMAL',
        currencyId,
        description: 'keyless',
        operationDate: '2026-11-30',
        organizationId,
      });
      expect(posted.lines?.map((line) => [line.accountId, Number(line.debit), Number(line.credit)])).toEqual(
        expect.arrayContaining([[cash, 123.45, 0], [revenue, 0, 123.45]]),
      );
      expect(await countEntries()).toBe(1);

      // 2. "All organizations" selected: 422, nothing posted (with and without a key).
      const allOrganizations = { Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__` };
      const refusedAll = await post(entryBody('all organizations'), {}, allOrganizations);
      expect(refusedAll.status).toBe(422);
      expect(refusedAll.body.error).toBeTruthy();
      const refusedAllKeyed = await post(entryBody('all organizations'), { 'Idempotency-Key': await mintLedgerIdempotencyKey(request, token, headers) }, allOrganizations);
      expect(refusedAllKeyed.status).toBe(422);
      expect(await countEntries()).toBe(1);

      // 3. Unbalanced: 400 with translated details at `lines`, nothing posted.
      const unbalanced = await post(entryBody('unbalanced', '123.44'));
      expect(unbalanced.status).toBe(400);
      expect(unbalanced.body.details).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: ['lines'], message: expect.any(String) })]),
      );
      expect(await countEntries()).toBe(1);

      // 4. A client-chosen currency is refused, not silently used or ignored.
      const withCurrency = await post({ ...entryBody('client currency'), currencyId });
      expect(withCurrency.status).toBe(400);

      // 5. A locked period: 422, no number burned.
      const locked = await post({ ...entryBody('locked'), operationDate: '2026-10-31' });
      expect(locked.status).toBe(422);
      expect(await countEntries()).toBe(1);

      // 6. The same Idempotency-Key, concurrently and then once more: one entry, the same body.
      const key = await mintLedgerIdempotencyKey(request, token, headers);
      const [first, second] = await Promise.all([
        post(entryBody('idempotent'), { 'Idempotency-Key': key }),
        post(entryBody('idempotent'), { 'Idempotency-Key': key }),
      ]);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body).toEqual(first.body);
      expect([first.replayed, second.replayed].filter((value) => value === 'true')).toHaveLength(1);
      const third = await post(entryBody('idempotent'), { 'Idempotency-Key': key });
      expect(third).toMatchObject({ status: 201, replayed: 'true', body: first.body });
      expect(await countEntries()).toBe(2);
      expect(first.body.sequenceNumber, 'refusals above burned no sequence number').toBe(2);

      // The same key with another body is a mismatch, not a second entry.
      const mismatch = await post(entryBody('idempotent other'), { 'Idempotency-Key': key });
      expect(mismatch.status).toBe(422);
      expect(mismatch.body.error).toBe('idempotency_key_mismatch');
      expect(await countEntries()).toBe(2);

      // 7. Another keyless post still works and takes the next number.
      const keylessAgain = await post(entryBody('keyless again'));
      expect(keylessAgain.status).toBe(201);
      expect(keylessAgain.body.sequenceNumber).toBe(3);
      expect(await countEntries()).toBe(3);
    } finally {
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers }).catch(() => undefined);
      }
      await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', accountTypeId, { headers }).catch(() => undefined);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await deleteOrganizationIfExists(request, token, organizationId);
      await deleteGeneralEntityIfExists(request, token, '/api/directory/tenants', tenantId);
    }
  });

  test('browser: list, New journal entry, balance, post, 400 under fields, All organizations, no permission', async ({ page, browser, request, baseURL }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const fixture = await createLedgerBrowserFixture(request, baseURL);
    const { scope, token, headers } = fixture;
    const description = `QA TC-GL-021 UI ${randomUUID().slice(0, 8)}`;
    const cookieUrl = new URL('/', baseURL).href;
    let currencyId: string | null = null;
    let accountTypeId: string | null = null;
    const accountIds: string[] = [];
    const extraContexts: Array<{ close: () => Promise<void> }> = [];
    try {
      const currencyResponse = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token, headers, data: { ...scope, code: generateUniqueCurrencyCode(), name: 'QA TC-GL-021 UI base', isBase: true },
      });
      expect(currencyResponse.status(), 'base currency created').toBe(201);
      currencyId = ((await readJsonSafe<{ id?: string }>(currencyResponse))?.id) as string;
      const { startDate, endDate } = monthBounds(new Date());
      await createFiscalPeriodFixture(request, token, { ...scope, startDate, endDate }, { headers });
      accountTypeId = await createAccountTypeFixture(request, token, { ...scope, number: '210', name: 'QA TC-GL-021 UI', normalBalance: 'DEBIT' }, { headers });
      const cash = await createAccountFixture(request, token, { ...scope, number: '210-1', accountTypeId, description: 'QA UI cash' }, { headers });
      const revenue = await createAccountFixture(request, token, { ...scope, number: '210-2', accountTypeId, description: 'QA UI revenue' }, { headers });
      accountIds.push(cash, revenue);
      const countEntries = () => withClient(async (client) => {
        const result = await client.query<{ count: string }>(
          'select count(*)::text as count from journal_entries where tenant_id = $1 and organization_id = $2',
          [scope.tenantId, scope.organizationId],
        );
        return Number(result.rows[0].count);
      });

      await fixture.login(page, ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view']);
      await page.goto('/backend/ledger/journal-entries');
      const main = page.getByRole('main');
      const newEntry = main.getByRole('link', { name: 'New journal entry' });
      await expect(newEntry).toBeVisible();
      await shot(page, '01-lista-przycisk-nowy-zapis.png');
      await newEntry.click();
      await expect(page).toHaveURL(/\/backend\/ledger\/journal-entries\/create$/);
      const post = page.getByTestId('ledger-manual-entry-post');
      await expect(post).toBeDisabled();
      await shot(page, '02-nowy-zapis-pusty.png');

      await page.locator('#manual-entry-description').fill(description);
      await pickAccount(page, 0, '210-1', /210-1/);
      await page.locator('#manual-entry-line-0-debit').fill('100');
      await pickAccount(page, 1, '210-2', /210-2/);
      await page.locator('#manual-entry-line-1-credit').fill('99,99');
      await expect(page.getByTestId('ledger-manual-entry-balance')).toContainText('0.01');
      await expect(post).toBeDisabled();
      await shot(page, '03-brak-bilansu.png');
      await page.locator('#manual-entry-line-1-credit').fill('100');
      await expect(page.getByTestId('ledger-manual-entry-balance')).toContainText('Balanced');
      await expect(post).toBeEnabled();
      await expect(page.getByTestId('ledger-manual-entry-total-debit')).toHaveText('100.00');
      await expectNotCoveredByFloatingCta(page, post);
      await page.getByTestId('ledger-manual-entry-actions').scrollIntoViewIfNeeded();
      await expectNotCoveredByFloatingCta(page, post);
      await shot(page, '04-zbilansowany.png');

      const invalid = await apiRequest(request, 'POST', '/api/ledger/journal-entries', {
        token, headers,
        data: { operationDate: monthBounds(new Date()).today, description: '   ', lines: [{ accountId: cash, debit: '1' }, { accountId: revenue, credit: '1.00001' }] },
      });
      expect(invalid.status(), 'the server refuses the invalid body').toBe(400);
      const invalidBody = await invalid.text();
      await page.route('**/api/ledger/journal-entries', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        await route.fulfill({ status: 400, contentType: 'application/json', body: invalidBody });
      }, { times: 1 });
      const invalidDialog = await openPostDialog(page);
      await invalidDialog.getByRole('button', { name: 'Post' }).click();
      await expect(page.locator('#manual-entry-description-error')).toBeVisible();
      await expect(page.getByTestId('ledger-manual-entry-line-1-errors')).toBeVisible();
      await expect(page).toHaveURL(/\/create$/);
      await shot(page, '05-bledy-400-pod-polami.png');
      expect(await countEntries(), 'the faked 400 posted nothing').toBe(0);

      await page.locator('#manual-entry-line-1-credit').fill('100');
      await expect(post).toBeEnabled();
      const cancelDialog = await openPostDialog(page);
      await expect(cancelDialog).toContainText('This cannot be undone; it can only be corrected by a reversal.');
      await shot(page, '05b-potwierdzenie-ksiegowania.png');
      await cancelDialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(cancelDialog).toBeHidden();
      await expect(page).toHaveURL(/\/create$/);
      expect(await countEntries(), 'a cancelled confirmation posts nothing').toBe(0);

      const confirmDialog = await openPostDialog(page);
      await confirmDialog.getByRole('button', { name: 'Post' }).click();
      await expect(page).toHaveURL(/\/backend\/ledger\/journal-entries\/[0-9a-f-]{36}$/);
      await expect(page.getByRole('main').getByText(description).first()).toBeVisible();
      await shot(page, '06-podglad-zaksiegowanego-zapisu.png');
      expect(await countEntries(), 'a confirmed post posts one entry').toBe(1);

      const allContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL });
      extraContexts.push(allContext);
      const allPage = await allContext.newPage();
      const unrestrictedStamp = randomUUID();
      const unrestrictedEmail = `qa-gl-021-all-${unrestrictedStamp.slice(0, 8)}@example.com`;
      const unrestrictedPassword = `Test-${unrestrictedStamp}!`;
      const unrestrictedId = await createUserFixture(request, token, { email: unrestrictedEmail, password: unrestrictedPassword, organizationId: scope.organizationId, roles: [] });
      try {
        const unrestrictedAcl = await apiRequest(request, 'PUT', '/api/auth/users/acl', {
          token, data: { userId: unrestrictedId, tenantId: scope.tenantId, organizations: null, features: ['ledger.entries.view', 'ledger.entries.post', 'ledger.accounts.view'] },
        });
        expect(unrestrictedAcl.status()).toBe(200);
        await getAuthToken(allPage.request, unrestrictedEmail, unrestrictedPassword);
        await acknowledgeGlobalNotices(allPage);
        await allContext.addCookies([
          { name: 'om_selected_tenant', value: scope.tenantId, url: cookieUrl },
          { name: 'om_selected_org', value: '__all__', url: cookieUrl },
        ]);
        await allPage.goto('/backend/ledger/journal-entries/create');
        await expect(allPage.getByTestId('ledger-manual-entry-organization-required')).toBeVisible();
        await expect(allPage.getByTestId('ledger-manual-entry-form')).toHaveCount(0);
        await shot(allPage, '07-wszystkie-organizacje.png');
      } finally {
        await deleteUserIfExists(request, token, unrestrictedId);
      }

      const viewContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL });
      extraContexts.push(viewContext);
      const viewPage = await viewContext.newPage();
      await fixture.login(viewPage, ['ledger.entries.view', 'ledger.accounts.view']);
      await viewPage.goto('/backend/ledger/journal-entries');
      await expect(viewPage.getByRole('main').getByRole('row').nth(1)).toBeVisible();
      await expect(viewPage.getByRole('main').getByRole('link', { name: 'New journal entry' })).toHaveCount(0);
      await shot(viewPage, '08-bez-uprawnienia-lista.png');
      await viewPage.goto('/backend/ledger/journal-entries/create');
      await expect(viewPage.getByTestId('ledger-manual-entry-form')).toHaveCount(0);
      await shot(viewPage, '09-bez-uprawnienia-wejscie.png');
      expect(await countEntries()).toBe(1);
    } finally {
      for (const context of extraContexts) await context.close().catch(() => undefined);
      for (const accountId of accountIds) {
        await deleteGeneralEntityIfExists(request, token, '/api/ledger/accounts', accountId, { headers }).catch(() => undefined);
      }
      await deleteGeneralEntityIfExists(request, token, '/api/ledger/account-types', accountTypeId, { headers }).catch(() => undefined);
      await deleteCurrenciesEntityIfExists(request, token, '/api/currencies/currencies', currencyId, { headers }).catch(() => undefined);
      await fixture.cleanup();
    }
  });
});
