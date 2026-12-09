import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EncryptedArtifactStore } from '@scaleinsyght/artifacts';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { buildTestServer } from '../support/test-api.js';
import { provisionTestTenant } from '../support/tenant.js';
import { runQueuedDiscoveries } from '../support/discovery.js';
import { importGoldenMetadata } from '../support/golden-graph.js';
import phase4 from '../golden/phase4.json' with { type: 'json' };

// v1 readiness B6 (9 Dec 2026). Every API route is called as tenant A with tenant B's real ids, without a session, and,
// where an admin is required, as a member of A who is not an admin. A route with an id in its path must answer 403 or
// 404; no answer to A may contain any of B's ids; B's rows are unchanged afterwards. ROUTES lists every route the server
// registers, so a new route fails this test until it is classified here.
config({ path: '.env' });
function testUrl(key: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const value = process.env[key]; if (!value) throw new Error(`${key} is required; PostgreSQL contract tests are never skipped`);
  const url = new URL(value); url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`; return url.toString();
}
const app = new Pool({ connectionString: testUrl('DATABASE_URL'), max: 4 });
const migrate = new Pool({ connectionString: testUrl('DATABASE_URL_MIGRATE'), max: 2 });
const password = 'sweep-test-only-password';

type Access = 'public' | 'member' | 'admin';
/** Every route and who may call it: public (no session), member (any signed-in person) or admin (configuration rights). */
const ROUTES: Record<string, Access> = {
  // Admin routes (contract 1: an admin role grants configuration rights): tenant settings, invites, single sign-on and
  // gateways, the Manage panel's rename,
  // credentials, warehouse, time limits and remove (decision 89), and deciding control changes (decision 55).
  // Member routes that change configuration (adding, activating and profiling connectors, scope, proposing controls,
  // source groups, collections other than delete) are open to any member today; decision 98 records that as assumed.
  'GET /api/agents': 'member',
  'GET /api/analytic/sources': 'member',
  'POST /api/auth/invites/accept': 'public',
  'POST /api/auth/login': 'public',
  'POST /api/auth/logout': 'public',
  'GET /api/auth/me': 'member',
  'GET /api/auth/oidc/:tenantId/start': 'public',
  'GET /api/auth/oidc/callback': 'public',
  'GET /api/catalogue/search': 'member',
  'GET /api/collections': 'member',
  'DELETE /api/collections/:id': 'admin',
  'PATCH /api/collections/:id?': 'member',
  'POST /api/collections/:id?': 'member',
  'POST /api/collections/initialize': 'member',
  'GET /api/connections': 'member',
  'POST /api/connections': 'member',
  'DELETE /api/connections/:connectionId': 'admin',
  'PATCH /api/connections/:connectionId': 'admin',
  // Decision 99: an admin or the source's owner; in the sweep the admin added the source, so the member is refused.
  'PUT /api/connections/:connectionId/ask-access': 'admin',
  'POST /api/connections/:connectionId/activate': 'member',
  'GET /api/connections/:connectionId/catalog': 'member',
  'GET /api/connections/:connectionId/controls': 'member',
  'PUT /api/connections/:connectionId/controls': 'member',
  'POST /api/connections/:connectionId/credentials': 'admin',
  'POST /api/connections/:connectionId/dbt-artifacts': 'member',
  'GET /api/connections/:connectionId/dictionary': 'member',
  'POST /api/connections/:connectionId/dictionary/description': 'member',
  'POST /api/connections/:connectionId/dictionary/descriptions/approve-all': 'member',
  'GET /api/connections/:connectionId/dictionary/export': 'member',
  'POST /api/connections/:connectionId/dictionary/import': 'member',
  'GET /api/connections/:connectionId/dictionary/object': 'member',
  'GET /api/connections/:connectionId/dictionary/objects': 'member',
  'GET /api/connections/:connectionId/dictionary/original': 'member',
  'GET /api/connections/:connectionId/dictionary/summary': 'member',
  'POST /api/connections/:connectionId/discover': 'member',
  'GET /api/connections/:connectionId/er': 'member',
  'GET /api/connections/:connectionId/er/neighbourhood': 'member',
  'GET /api/connections/:connectionId/er/overview': 'member',
  'GET /api/connections/:connectionId/er/tables': 'member',
  'GET /api/connections/:connectionId/manage': 'member',
  'GET /api/connections/:connectionId/profile': 'member',
  'POST /api/connections/:connectionId/profile-jobs': 'member',
  'GET /api/connections/:connectionId/query-limits': 'member',
  'PUT /api/connections/:connectionId/query-limits': 'admin',
  'GET /api/connections/:connectionId/scope': 'member',
  'PUT /api/connections/:connectionId/scope': 'member',
  'POST /api/connections/:connectionId/tableau-workbook': 'member',
  'POST /api/connections/:connectionId/test': 'member',
  'POST /api/connections/:connectionId/warehouse': 'admin',
  'POST /api/connections/:connectionId/workbooks': 'member',
  'GET /api/connections/:connectionId/workbooks/:artifactId': 'member',
  'GET /api/control-changes': 'member',
  'POST /api/control-changes/:changeId/decision': 'admin',
  'GET /api/conversations': 'member',
  'POST /api/conversations': 'member',
  'GET /api/conversations/:conversationId': 'member',
  'POST /api/conversations/:conversationId/display-turns': 'member',
  'POST /api/dictionary/export-html': 'member',
  'GET /api/dictionary/sources': 'member',
  'GET /api/evaluation': 'member',
  'GET /api/findings': 'member',
  'POST /api/findings/:findingId/decision': 'member',
  'POST /api/findings/:findingId/new-objects': 'member',
  'GET /api/flowspecs': 'member',
  'POST /api/flowspecs': 'member',
  'GET /api/flowspecs/:id': 'member',
  'POST /api/flowspecs/:id/approve': 'member',
  'POST /api/flowspecs/:id/handoff': 'member',
  'GET /api/flowspecs/:id/handoff/:handoffId': 'member',
  'POST /api/flowspecs/:id/versions': 'member',
  'GET /api/gateways': 'admin',
  'POST /api/gateways/:gatewayId/revoke': 'admin',
  'POST /api/gateways/claim': 'public',
  'POST /api/gateways/enrollments': 'admin',
  'POST /api/gateways/poll': 'public',
  'POST /api/gateways/requests': 'member',
  'POST /api/gateways/results/:requestId': 'public',
  'POST /api/governed-agents': 'member',
  'POST /api/governed-agents/:governedId/approve': 'member',
  'POST /api/governed-agents/:governedId/runs': 'member',
  'POST /api/groups/:groupId/members/:connectionId': 'member',
  'GET /api/health': 'public',
  'GET /api/auth/sso': 'public',
  'GET /api/availability': 'member',
  'GET /api/hub/adapters': 'member',
  'POST /api/hub/adapters/:product/connect': 'member',
  'POST /api/hub/adapters/:product/disconnect': 'member',
  'GET /api/ids': 'member',
  'GET /api/ids/:assetId/path': 'member',
  'POST /api/ids/:assetId/trace': 'member',
  'GET /api/ids/entities': 'member',
  'POST /api/ids/lookup': 'member',
  'GET /api/lineage': 'member',
  'GET /api/lineage/:assetId/impact': 'member',
  'GET /api/lineage/assertions': 'member',
  'POST /api/lineage/assertions/:assertionId/reconcile': 'member',
  'POST /api/lineage/assertions/:assertionId/review': 'member',
  'POST /api/lineage/assertions/:assertionId/verify': 'member',
  'GET /api/lineage/assets': 'member',
  'GET /api/lineage/graph': 'member',
  'POST /api/lineage/probable-copies/:relationshipId/:action': 'member',
  'GET /api/lineage/snapshots': 'member',
  'GET /api/lineage/snapshots/:from/compare/:to': 'member',
  'DELETE /api/me/agent': 'member',
  'GET /api/me/agent': 'member',
  'PUT /api/me/agent': 'member',
  'GET /api/me/reports': 'member',
  'POST /api/me/reports': 'member',
  'GET /api/me/reports/:reportId/exports/:format': 'member',
  'POST /api/me/reports/:reportId/run': 'member',
  'GET /api/me/saved-questions': 'member',
  'DELETE /api/me/saved-questions/:planId': 'member',
  'POST /api/me/saved-questions/:planId/start': 'member',
  'GET /api/me/schedules': 'member',
  'POST /api/me/schedules': 'member',
  'DELETE /api/me/schedules/:scheduleId': 'member',
  'POST /api/metadata/connections': 'member',
  'POST /api/metadata/connections/:connectionId/activate': 'member',
  'POST /api/metadata/import/:connectionId': 'member',
  'GET /api/metadata/sources': 'member',
  'GET /api/notifications': 'member',
  'POST /api/notifications/:notificationId/read': 'member',
  'GET /api/reports': 'member',
  'POST /api/runs': 'member',
  'GET /api/runs/:runId': 'member',
  'GET /api/runs/:runId/events': 'member',
  'POST /api/runs/:runId/evidence-pack': 'member',
  'POST /api/runs/:runId/feedback': 'member',
  'POST /api/runs/:runId/retry': 'member',
  'POST /api/runs/:runId/save': 'member',
  'GET /api/semantics/metrics': 'member',
  'POST /api/semantics/metrics/:metricId/query': 'member',
  'GET /api/sources': 'member',
  'POST /api/tenant/invites': 'admin',
  'GET /api/tenant/night-window': 'member',
  'PUT /api/tenant/night-window': 'admin',
  'GET /api/tenant/settings': 'member',
  'PUT /api/tenant/settings': 'admin',
  'GET /api/tenant/sso': 'member',
  'POST /api/tenant/sso': 'admin',
  'GET /api/usage': 'member',
};

type Tenant = { tenantId: string; adminEmail: string; memberEmail: string; adminId: string; memberId: string; ids: Record<string, string> };
const registered: Array<{ method: string; url: string }> = [];
let server: Awaited<ReturnType<typeof buildTestServer>>;
let a: Tenant; let b: Tenant;
const seedFailures: string[] = [];

async function session(tenant: Tenant, email: string) {
  const login = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId: tenant.tenantId, email, password } });
  if (login.statusCode !== 200) throw new Error(`login for ${email} answered ${login.statusCode}`);
  return String(login.headers['set-cookie']).split(';')[0]!;
}

async function seed(label: string): Promise<Tenant> {
  const tenantId = `sweep-${label}-${randomUUID().slice(0, 8)}`;
  const adminEmail = `admin@${tenantId}.example`; const memberEmail = `member@${tenantId}.example`;
  const { userId: adminId } = await provisionTestTenant(migrate, { tenantId, email: adminEmail, displayName: 'Admin', password });
  const memberId = await withTenant(migrate, tenantId, async (db) => {
    const user = (await db.query<{ user_id: string }>('INSERT INTO core.users(tenant_id,email,display_name,password_hash) VALUES($1,$2,$3,$4) RETURNING user_id', [tenantId, memberEmail, 'Member', hashPassword(password)])).rows[0]!.user_id;
    await db.query("INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,allowed) VALUES($1,$2,'tenant.member',true)", [tenantId, user]);
    return user;
  });
  return { tenantId, adminEmail, memberEmail, adminId, memberId, ids: {} };
}

async function populate(tenant: Tenant) {
  const cookie = await session(tenant, tenant.adminEmail);
  const post = async (url: string, payload: unknown = {}) => { const response = await server.inject({ method: 'POST', url, headers: { cookie }, payload: payload as Record<string, unknown> }); if (response.statusCode >= 300) seedFailures.push(`${tenant.tenantId.slice(0, 7)} POST ${url} ${response.statusCode} ${response.body.slice(0, 160)}`); return { status: response.statusCode, body: response.json() as Record<string, string> }; };
  const draft = await post('/api/connections', { sourceId: 'local-hospital' });
  const connectionId = String(draft.body.connectionId);
  await post(`/api/connections/${connectionId}/test`);
  await post(`/api/connections/${connectionId}/activate`, { scope: [] });
  await runQueuedDiscoveries(tenant.tenantId);
  const bi = await post('/api/metadata/connections', { sourceId: 'golden-powerbi' });
  await post(`/api/metadata/connections/${bi.body.connectionId}/activate`);
  await importGoldenMetadata(app, { tenantId: tenant.tenantId, principalId: tenant.adminId, connectionId: String(bi.body.connectionId), fixtureKey: 'power-bi-reports' });
  await post('/api/conversations');
  await post('/api/collections/initialize');
  const conversation = await post('/api/conversations');
  await post('/api/runs', { question: 'How many tables are there?', sourceIds: [connectionId], conversationId: conversation.body.conversationId });
  const governed = await post('/api/governed-agents', { name: 'Listed objects', question: 'How many catalog objects are listed?', sourceIds: [connectionId] });
  if (governed.body.governedId) {
    // A governed agent is approved by someone other than its author.
    const member = await session(tenant, tenant.memberEmail);
    await server.inject({ method: 'POST', url: `/api/governed-agents/${governed.body.governedId}/approve`, headers: { cookie: member }, payload: { version: 1 } });
    const report = await post('/api/me/reports', { name: 'Daily catalog report', governedId: governed.body.governedId, version: 1 });
    if (report.body.reportId) await post('/api/me/schedules', { reportId: report.body.reportId, localTime: '07:15', cadence: 'weekly', weekday: 1 });
  }
  const enrollment = await post('/api/gateways/enrollments', { sourceConnectionId: connectionId });
  await server.inject({ method: 'POST', url: '/api/gateways/claim', payload: { tenantId: tenant.tenantId, token: enrollment.body.token } });
  await post('/api/collections', { name: 'Local', add: [connectionId] });
  // The hub adapters and certified metrics, as the golden seed gives its hub tenant.
  await withTenant(migrate, tenant.tenantId, async (db) => {
    for (const adapter of phase4.adapters) {
      await db.query('INSERT INTO hub.adapters(tenant_id,product,connected,current_version) VALUES($1,$2,$3,$4)', [tenant.tenantId, adapter.product, adapter.connected, adapter.version]);
      await db.query('INSERT INTO hub.adapter_versions(tenant_id,product,version,fixture_key,capabilities) VALUES($1,$2,$3,$4,$5::jsonb)', [tenant.tenantId, adapter.product, adapter.version, adapter.fixtureKey, JSON.stringify(adapter.capabilities)]);
    }
    const semantics = phase4.adapters.find((adapter) => adapter.product === 'semantics')!;
    for (const metric of phase4.metrics) await db.query(`INSERT INTO hub.certified_metrics(tenant_id,metric_id,adapter_product,adapter_version,name,description,dimensions,unit,certified,fixture_key,source_asset)
      VALUES($1,$2,'semantics',$3,$4,$5,$6::jsonb,$7,$8,$9,$10)`, [tenant.tenantId, metric.id, semantics.version, metric.name, metric.description, JSON.stringify(metric.dimensions), metric.unit, metric.certified, metric.fixtureKey, metric.sourceAsset]);
  });
  const flowspec = await post('/api/flowspecs', { name: 'Synthetic handoff', sourceSnapshotIds: ['00000000-0000-4000-8000-000000000001'], nodes: [{ id: 'read_source', kind: 'read', capability: 'metadata.read', inputs: {} }, { id: 'deliver_report', kind: 'deliver', capability: 'flowspec.handoff', inputs: {} }] });
  if (flowspec.body.flowspecId) {
    // FlowSpecs are approved by someone other than their author (contract 8).
    const member = await session(tenant, tenant.memberEmail);
    const approved = await server.inject({ method: 'POST', url: `/api/flowspecs/${flowspec.body.flowspecId}/approve`, headers: { cookie: member }, payload: { version: 1 } });
    if (approved.statusCode >= 300) seedFailures.push(`${tenant.tenantId.slice(0, 7)} approve flowspec ${approved.statusCode} ${approved.body.slice(0, 160)}`);
    await post(`/api/flowspecs/${flowspec.body.flowspecId}/handoff`, { version: 1 });
  }
  // Rows with no simple path through the api in a test (a gateway request needs a running gateway, a workbook an
  // upload, a notification a nightly run, a control change an edit under approval) are inserted for this tenant only,
  // as the other contract fixtures are (the migration role under row-level security with app.tenant_id set).
  await withTenant(migrate, tenant.tenantId, async (db) => {
    await db.query("INSERT INTO gateway.requests(tenant_id,gateway_id,source_connection_id,plan) SELECT tenant_id,gateway_id,source_connection_id,'{}'::jsonb FROM gateway.clients LIMIT 1");
    await db.query("INSERT INTO artifacts.workbooks(tenant_id,connection_id,content_sha256,key_salt,encrypted_size,key_version) VALUES($1,$2,'\\x00','\\x00',1,1)", [tenant.tenantId, connectionId]);
    await db.query("SELECT set_config('app.principal_id',$1,true)", [tenant.adminId]);
    await db.query("INSERT INTO core.notifications(tenant_id,user_id,notification_type,safe_summary) VALUES($1,$2,'discovery','{}'::jsonb)", [tenant.tenantId, tenant.adminId]);
    // A saved question: the person's memory names a plan (saving needs a completed answer, which needs a model).
    await db.query("INSERT INTO registry.personal_memories(tenant_id,person_id,saved_plan_ids) VALUES($1,$2,jsonb_build_array(gen_random_uuid()::text)) ON CONFLICT(tenant_id,person_id) DO UPDATE SET saved_plan_ids=EXCLUDED.saved_plan_ids", [tenant.tenantId, tenant.adminId]);
    await db.query("INSERT INTO registry.control_changes(tenant_id,connection_id,base_revision,policy,overrides,known_objects) VALUES($1,$2,0,'{}'::jsonb,'[]'::jsonb,'{}')", [tenant.tenantId, connectionId]);
  });
  tenant.ids = await harvest(tenant.tenantId, tenant.adminId);
}

/** One real id per route parameter, read back through si_app for this tenant only. */
const SOURCES: Record<string, string> = {
  connectionId: 'SELECT connection_id::text AS id FROM registry.connections', collectionId: 'SELECT collection_id::text AS id FROM core.collections',
  changeId: 'SELECT change_id::text AS id FROM registry.control_changes', conversationId: 'SELECT conversation_id::text AS id FROM runs.conversations',
  findingId: 'SELECT finding_id::text AS id FROM profiler.findings', flowspecId: 'SELECT flowspec_id::text AS id FROM hub.flowspecs',
  handoffId: 'SELECT handoff_id::text AS id FROM hub.handoffs', gatewayId: 'SELECT gateway_id::text AS id FROM gateway.clients',
  governedId: 'SELECT governed_id::text AS id FROM registry.governed_definitions', groupId: 'SELECT source_group_id::text AS id FROM registry.source_groups',
  assetId: 'SELECT asset_id::text AS id FROM graph.assets', assertionId: 'SELECT assertion_id::text AS id FROM graph.assertions',
  relationshipId: 'SELECT relationship_id::text AS id FROM graph.relationships', snapshotId: 'SELECT snapshot_id::text AS id FROM graph.snapshots',
  reportId: 'SELECT report_id::text AS id FROM reports.definitions', scheduleId: 'SELECT schedule_id::text AS id FROM reports.schedules',
  notificationId: 'SELECT notification_id::text AS id FROM core.notifications', runId: 'SELECT run_id::text AS id FROM runs.runs',
  artifactId: 'SELECT artifact_id::text AS id FROM artifacts.workbooks',
  requestId: 'SELECT request_id::text AS id FROM gateway.requests',
  planId: "SELECT saved_plan_ids->>0 AS id FROM registry.personal_memories WHERE person_id::text=current_setting('app.principal_id')",
  tenantId: "SELECT tenant_id AS id FROM core.tenants",
};
async function harvest(tenantId: string, principalId: string) {
  return withTenant(app, tenantId, async (db) => {
    // Notifications, reports and schedules belong to one person: read the admin's.
    await db.query("SELECT set_config('app.principal_id',$1,true)", [principalId]);
    const ids: Record<string, string> = {};
    for (const [name, sql] of Object.entries(SOURCES)) { const row = (await db.query<{ id: string }>(`${sql} ORDER BY 1 LIMIT 1`)).rows[0]; if (row) ids[name] = row.id; }
    return ids;
  });
}

/** Route parameters that are names, the same in every tenant, not ids: each tenant has its own row by that name. */
const NAMES: Record<string, string> = { product: 'semantics', metricId: phase4.metrics[0]!.id, format: 'xlsx', action: 'approve' };
function pathFor(url: string, ids: Record<string, string>, method = 'GET') {
  // POST /api/collections/:id? creates a collection: it never takes an id.
  if (method === 'POST' && url === '/api/collections/:id?') return '/api/collections';
  return url.replace(/:([A-Za-z]+)\??/g, (_, name: string) => {
    if (NAMES[name]) return NAMES[name]!;
    const key = name === 'id' ? (url.startsWith('/api/flowspecs') ? 'flowspecId' : 'collectionId') : name === 'from' || name === 'to' ? 'snapshotId' : name;
    const id = ids[key]; if (!id) throw new Error(`no fixture for :${name} in ${url}`); return id;
  });
}
/** Does the route take a tenant-owned id in its path (not only names)? */
const ownsPathId = (method: string, url: string) => !(method === 'POST' && url === '/api/collections/:id?') && (url.match(/:([A-Za-z]+)/g) ?? []).some((param) => !NAMES[param.slice(1)]);

/** A valid request for each route that needs one, built from one tenant's ids, so the route reaches its lookup. */
function request(route: string, ids: Record<string, string>, controls: Record<string, unknown>): { query?: string; payload?: Record<string, unknown> } {
  const spec = { name: 'Synthetic handoff', sourceSnapshotIds: ['00000000-0000-4000-8000-000000000001'], nodes: [{ id: 'read_source', kind: 'read', capability: 'metadata.read', inputs: {} }, { id: 'deliver_report', kind: 'deliver', capability: 'flowspec.handoff', inputs: {} }] };
  const bodies: Record<string, { query?: string; payload?: Record<string, unknown> }> = {
    'POST /api/gateways/enrollments': { payload: { sourceConnectionId: ids.connectionId } },
    'POST /api/gateways/requests': { payload: { gatewayId: ids.gatewayId } },
    'POST /api/flowspecs/:id/versions': { payload: spec }, 'POST /api/flowspecs/:id/approve': { payload: { version: 1 } }, 'POST /api/flowspecs/:id/handoff': { payload: { version: 1 } },
    'POST /api/metadata/import/:connectionId': { payload: { manifest: { metadata: {}, nodes: {}, sources: {} }, sourceConnectionId: ids.connectionId } },
    'GET /api/lineage': { query: `assetId=${ids.assetId}` },
    'POST /api/ids/lookup': { payload: { assetId: ids.assetId, value: 'PTN-000001' } }, 'POST /api/ids/:assetId/trace': { payload: { value: 'PTN-000001' } },
    'POST /api/lineage/assertions/:assertionId/review': { payload: { status: 'accepted' } }, 'POST /api/lineage/assertions/:assertionId/verify': { payload: { runId: ids.runId } },
    'POST /api/lineage/assertions/:assertionId/reconcile': { payload: { evidenceId: ids.assertionId } },
    'POST /api/conversations/:conversationId/display-turns': { payload: { sourceRunId: ids.runId, form: 'table', size: 'compact', question: 'How many tables are there?' } },
    'POST /api/runs': { payload: { question: 'How many tables are there?', sourceIds: [ids.connectionId], conversationId: ids.conversationId } },
    'POST /api/runs/:runId/evidence-pack': { payload: { format: 'xlsx' } }, 'POST /api/runs/:runId/feedback': { payload: { verdict: 'useful' } },
    'POST /api/me/reports': { payload: { name: 'Report', governedId: ids.governedId, version: 1 } },
    'POST /api/me/schedules': { payload: { reportId: ids.reportId, localTime: '07:15', cadence: 'weekly', weekday: 1 } },
    'POST /api/collections/:id?': { payload: { name: 'Renamed', add: [ids.connectionId] } }, 'PATCH /api/collections/:id?': { payload: { name: 'Renamed' } },
    'POST /api/governed-agents': { payload: { name: 'Listed', question: 'How many catalog objects are listed?', sourceIds: [ids.connectionId] } },
    'POST /api/governed-agents/:governedId/approve': { payload: { version: 1 } }, 'POST /api/governed-agents/:governedId/runs': { payload: { version: 1 } },
    'PATCH /api/connections/:connectionId': { payload: { displayName: 'Renamed' } },
    'PUT /api/connections/:connectionId/ask-access': { payload: { mode: 'selected', members: [] } },
    'POST /api/connections/:connectionId/credentials': { payload: { change: { password: 'other' } } },
    'GET /api/connections/:connectionId/dictionary/object': { query: 'name=public.patients' },
    'POST /api/connections/:connectionId/dictionary/description': { payload: { name: 'public.patients', action: 'approve' } },
    'POST /api/dictionary/export-html': { payload: { connectionIds: [ids.connectionId], acknowledged: true } },
    'GET /api/connections/:connectionId/dictionary/export': { query: 'format=markdown' },
    'POST /api/connections/:connectionId/dictionary/import': { payload: { format: 'csv', filename: 'dictionary.csv', contentBase64: Buffer.from('table,column,description\npatients,patient_id,Person\n').toString('base64') } },
    'GET /api/catalogue/search': { query: 'q=patients' },
    'PUT /api/connections/:connectionId/scope': { payload: { scope: [] } },
    'POST /api/connections/:connectionId/warehouse': { payload: { warehouseConnectionId: ids.connectionId } },
    'POST /api/findings/:findingId/decision': { payload: { decision: 'approved' } }, 'POST /api/findings/:findingId/new-objects': { payload: { choice: 'profile' } },
    'PUT /api/connections/:connectionId/controls': { payload: controls },
    'PUT /api/connections/:connectionId/query-limits': { payload: { connectMs: 10000, profileMs: 60000, analyticMs: 30000 } },
    'POST /api/control-changes/:changeId/decision': { payload: { decision: 'approved' } },
    'POST /api/tenant/invites': { payload: { email: 'new@sweep.example' } },
    'PUT /api/tenant/settings': { payload: { allowSelfApproval: false, timeZone: 'UTC' } },
    'PUT /api/tenant/night-window': { payload: { start: '01:00', end: '05:00' } },
    'POST /api/tenant/sso': { payload: { issuer: 'https://issuer.synthetic.invalid/', clientId: 'c', clientSecretRef: 'OIDC_TEST_CLIENT_SECRET', allowedEmailDomains: ['sweep.example'], enabled: false } },
  };
  return bodies[route] ?? {};
}

/** B's rows, counted table by table as B's admin, to prove nothing A sent changed them. */
async function rowsOf(tenant: Tenant) {
  return withTenant(app, tenant.tenantId, async (db) => {
    await db.query("SELECT set_config('app.principal_id',$1,true)", [tenant.adminId]);
    const tables = (await db.query<{ name: string }>("SELECT format('%I.%I',table_schema,table_name) AS name FROM information_schema.columns WHERE column_name='tenant_id' AND table_schema NOT IN ('pg_catalog','information_schema') ORDER BY 1")).rows;
    const counts: Record<string, string> = {};
    for (const { name } of tables) {
      await db.query('SAVEPOINT t');
      try { counts[name] = (await db.query<{ n: string; h: string }>(`SELECT count(*)::text AS n, md5(coalesce(string_agg(t::text,'' ORDER BY t::text),'')) AS h FROM ${name} t`)).rows.map((row) => `${row.n}:${row.h}`)[0]!; await db.query('RELEASE SAVEPOINT t'); }
      catch { await db.query('ROLLBACK TO SAVEPOINT t'); }
    }
    return counts;
  });
}

const key = (route: { method: string; url: string }) => `${route.method} ${route.url}`;
type Result = { route: string; status: number; body: string };
const results: { none: Result[]; cross: Result[]; member: Result[] } = { none: [], cross: [], member: [] };
let bBefore: Record<string, string> = {}; let bAfter: Record<string, string> = {};
const controlsOf: Record<string, Record<string, unknown>> = {};

describe('contract 1 every route is tenant isolated and admin gated', () => {
  beforeAll(async () => {
    a = await seed('a'); b = await seed('b');
    server = await buildTestServer({ pool: app, sessionSecret: 's'.repeat(64), artifactStore: new EncryptedArtifactStore(mkdtempSync(join(tmpdir(), 'si-sweep-')), Buffer.alloc(32, 7)), testAccounts: [{ tenantId: a.tenantId, email: a.adminEmail }, { tenantId: b.tenantId, email: b.adminEmail }], onRoute: (route) => registered.push(route) });
    await populate(a); await populate(b);
    for (const tenant of [a, b]) {
      const cookie = await session(tenant, tenant.adminEmail);
      const current = (await server.inject({ method: 'GET', url: `/api/connections/${tenant.ids.connectionId}/controls`, headers: { cookie } })).json() as { revision: number; policy: unknown; overrides: unknown };
      controlsOf[tenant.tenantId] = { revision: current.revision, policy: current.policy, overrides: current.overrides };
    }
    bBefore = await rowsOf(b);
    const adminA = await session(a, a.adminEmail); const memberA = await session(a, a.memberEmail);
    const call = async (route: { method: string; url: string }, cookie: string | undefined, tenant: Tenant) => {
      const { query, payload } = request(key(route), tenant.ids, controlsOf[tenant.tenantId]!);
      const url = pathFor(route.url, tenant.ids, route.method) + (query ? `?${query}` : '');
      const response = await server.inject({ method: route.method as 'GET', url, headers: cookie ? { cookie } : {}, ...(payload ? { payload } : route.method === 'GET' || route.method === 'DELETE' ? {} : { payload: {} }) });
      return { route: key(route), status: response.statusCode, body: response.body };
    };
    // Logging out ends the session the other calls use; it is called last, below.
    const routes = registered.filter((route) => route.url !== '/api/auth/logout');
    for (const route of routes) results.none.push(await call(route, undefined, a));
    for (const route of routes) results.cross.push(await call(route, adminA, b));
    for (const route of routes) if (ROUTES[key(route)] === 'admin') results.member.push(await call(route, memberA, a));
    results.cross.push({ route: 'POST /api/auth/logout', ...(await server.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: adminA } }).then((r) => ({ status: r.statusCode, body: r.body }))) });
    bAfter = await rowsOf(b);
  }, 600_000);
  afterAll(async () => {
    if (process.env.SWEEP_DUMP) writeFileSync(process.env.SWEEP_DUMP, JSON.stringify({ seedFailures, a: a?.ids, b: b?.ids, results }, null, 1));
    await server?.close(); await app.end(); await migrate.end();
  });

  it('c1_every_registered_route_is_classified', () => {
    expect(seedFailures).toEqual([]);
    expect(registered.map(key).sort()).toEqual(Object.keys(ROUTES).sort());
  });

  it('c1_every_route_but_the_public_ones_needs_a_session', () => {
    const open = results.none.filter((result) => ROUTES[result.route] !== 'public' && ![400, 401].includes(result.status));
    expect(open.map((result) => `${result.route} ${result.status}`)).toEqual([]);
  });

  it('c1_tenant_b_ids_get_403_or_404_and_no_answer_contains_tenant_b_data', () => {
    const bIds = [...Object.values(b.ids), b.tenantId];
    const wrong = results.cross.filter((result) => {
      const [method, url] = result.route.split(' ') as [string, string];
      const asked = JSON.stringify(request(result.route, b.ids, controlsOf[b.tenantId]!)) + pathFor(url, b.ids, method);
      const leaked = bIds.filter((id) => !asked.includes(id) && result.body.includes(id));
      return leaked.length > 0 || (ownsPathId(method, url) && ROUTES[result.route] !== 'public' && ![403, 404].includes(result.status)) || result.status === 500;
    });
    expect(wrong.map((result) => `${result.route} ${result.status} ${result.body.slice(0, 100)}`)).toEqual([]);
  });

  it('c1_a_member_who_is_not_an_admin_gets_403_from_every_admin_route', () => {
    expect(results.member.filter((result) => result.status !== 403).map((result) => `${result.route} ${result.status}`)).toEqual([]);
  });

  it('c1_nothing_tenant_a_sent_changed_tenant_b_rows', () => {
    expect(Object.keys(bBefore).length).toBeGreaterThan(20);
    expect(Object.entries(bAfter).filter(([table, value]) => bBefore[table] !== value).map(([table]) => table)).toEqual([]);
  });
});
