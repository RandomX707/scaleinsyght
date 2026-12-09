import { expect, test, type Page } from '@playwright/test';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';

// v1 readiness A3 (9 Dec 2026): "Continue with single sign-on" shows only for a workspace whose identity provider is set up
// and enabled, on a deployment with an OIDC redirect address. Otherwise it would lead to an error page.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL_MIGRATE') { const value = process.env[key]; if (!value) throw new Error(`${key} is required for E2E setup`); const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString(); }
const setup = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE') });
test.afterAll(async () => { await setup.end(); });

const withoutSso = 'login-sso-none'; const withSso = 'login-sso-on'; const disabledSso = 'login-sso-off';
test.beforeAll(async () => {
  for (const tenantId of [withoutSso, withSso, disabledSso]) await withTenant(setup, tenantId, (db) => db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1) ON CONFLICT(tenant_id) DO NOTHING', [tenantId]));
  for (const [tenantId, enabled] of [[withSso, true], [disabledSso, false]] as const) await withTenant(setup, tenantId, (db) => db.query(
    `INSERT INTO core.oidc_providers(tenant_id,issuer,client_id,client_secret_ref,enabled) VALUES($1,'https://issuer.synthetic.invalid/',$2,'OIDC_TEST_CLIENT_SECRET',$3)
     ON CONFLICT(tenant_id) DO UPDATE SET enabled=EXCLUDED.enabled`, [tenantId, `${tenantId}-client`, enabled]));
});

// The page asks the server once the workspace is known; the assertion waits for that answer, so "hidden" is never
// just "not yet shown".
async function openLogin(page: Page, tenantId: string) {
  const answered = page.waitForResponse((response) => response.url().includes(`/api/auth/sso?tenant=${tenantId}`));
  await page.goto(`/login?tenant=${tenantId}`);
  await answered;
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
}

test('login_hides_single_sign_on_for_a_workspace_without_an_enabled_identity_provider', async ({ page }) => {
  for (const tenantId of [withoutSso, disabledSso, 'no-such-workspace']) {
    await openLogin(page, tenantId);
    await expect(page.getByRole('button', { name: 'Continue with single sign-on' })).toHaveCount(0);
    await expect(page.getByText('or', { exact: true })).toHaveCount(0);
  }
});

test('login_shows_single_sign_on_for_a_workspace_with_an_enabled_identity_provider', async ({ page }) => {
  await openLogin(page, withSso);
  await page.getByRole('button', { name: 'Continue with single sign-on' }).click();
  await expect(page.getByLabel('Organization workspace')).toHaveValue(withSso);
});
