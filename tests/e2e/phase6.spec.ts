import { expect,test,type Page } from '@playwright/test';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { hashPassword } from '@scaleinsyght/api/server';
import { activateConnection } from '@scaleinsyght/registry';
import { withTenant } from '@scaleinsyght/db';
import { signInToTestWorkspace } from '../support/e2e-auth.js';

config({path:'.env'});
function testUrl(key:'DATABASE_URL'|'DATABASE_URL_MIGRATE'){const value=process.env[key];if(!value)throw new Error(`${key} is required for Phase 6 E2E setup`);const url=new URL(value);url.pathname=`/${process.env.SI_TEST_DATABASE??'si_test'}`;return url.toString();}
const setup=new Pool({connectionString:testUrl('DATABASE_URL_MIGRATE')});const app=new Pool({connectionString:testUrl('DATABASE_URL')});
test.afterAll(async()=>{await setup.end();await app.end();});

async function createTenant(){
  const tenantId='phase6-e2e-gateway-sso';const userId='6f93817c-058a-4fe9-b46b-ed198f783e91';const email='admin@phase6-e2e-gateway-sso.synthetic.invalid';
  await withTenant(setup,tenantId,async(db)=>{await db.query('INSERT INTO core.tenants(tenant_id,name) VALUES($1,$1) ON CONFLICT(tenant_id) DO NOTHING',[tenantId]);await db.query('INSERT INTO core.users(tenant_id,user_id,email,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,user_id) DO UPDATE SET email=EXCLUDED.email,password_hash=EXCLUDED.password_hash',[tenantId,userId,email,hashPassword('phase6-ui-password',userId)]);await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.gateway.manage',true),($1,$2,'tenant.sso.configure',true),($1,$2,'analytic.read',true)",[tenantId,userId]);});
  await withTenant(setup,tenantId,db=>db.query("INSERT INTO registry.capabilities(tenant_id,capability_id,active_version,effect_class,effect_safety,enabled) VALUES($1,'analytic.read',1,'READ','not_applicable',true) ON CONFLICT(tenant_id,capability_id) DO UPDATE SET enabled=true,effect_class='READ',effect_safety='not_applicable'",[tenantId]));
  const source=await activateConnection(app,{tenantId,principalId:userId,connectorType:'postgres'});
  return{tenantId,userId,email,sourceId:source.connectionId};
}
async function signIn(page:Page,email:string){await signInToTestWorkspace(page,email,'phase6-ui-password');}

test('phase6_gateway_is_hidden_and_sso_settings_keep_the_secret_private',async({page})=>{
  const tenant=await createTenant();await signIn(page,tenant.email);await page.getByRole('link',{name:/Connectors/}).click();
  await expect(page.getByRole('heading',{name:'Private network gateways'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Create enrollment code'})).toHaveCount(0);
  await page.goto(`/controls?connection=${tenant.sourceId}`);await page.getByLabel('OIDC issuer').fill('https://issuer.synthetic.invalid/');await page.getByLabel('Client ID').fill('phase6-synthetic-client');await page.getByLabel('Client secret reference').fill('OIDC_TEST_CLIENT_SECRET');await page.getByLabel('Allowed email domains').fill('synthetic.invalid');await page.getByLabel('Enable organization sign-in').check();await page.getByRole('button',{name:'Save sign-in settings'}).click();await expect(page.getByRole('status')).toContainText('SSO settings saved');
  await expect(page.getByLabel('OIDC client secret reference')).toHaveValue('OIDC_TEST_CLIENT_SECRET');expect(await page.locator('body').innerText()).not.toContain('synthetic-oidc-client-secret');
  await page.reload();await expect(page.getByLabel('OIDC client secret reference')).toHaveValue('OIDC_TEST_CLIENT_SECRET');expect(await page.locator('body').innerText()).not.toContain('synthetic-oidc-client-secret');
});

test('not_available_yet_features_are_labelled_and_cannot_be_chosen',async({page})=>{
  // Decision 97 (v1 readiness A5): the e2e API enables everything so the built forms stay tested; here the page is given
  // the v1 default list, which the api's own refusal is proven against in c1_not_available_yet_features_are_refused.
  await page.route('**/api/availability',route=>route.fulfill({json:{notYetAvailable:['snowflake','databricks','sso_setup']}}));
  const tenant=await createTenant();await signIn(page,tenant.email);await page.getByRole('link',{name:/Connectors/}).click();
  await page.locator('.page-heading').getByRole('button',{name:/Add connector/}).click();
  const type=page.getByLabel('Source type');
  for(const name of ['Snowflake','Databricks']){const option=type.locator('option',{hasText:name});await expect(option).toHaveText(`${name} (Not available yet)`);await expect(option).toBeDisabled();}
  await expect(type.locator('option',{hasText:'PostgreSQL'})).toBeEnabled();
  await page.goto(`/controls?connection=${tenant.sourceId}`);
  const card=page.locator('article',{has:page.getByRole('heading',{name:/Organization single sign-on/})});
  await expect(card.getByText('Not available yet')).toBeVisible();
  await expect(page.getByLabel('OIDC issuer')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Save sign-in settings'})).toHaveCount(0);
});
