import { afterAll, expect, it } from 'vitest';
import { buildServer } from '@scaleinsyght/api/server';
import { withTenant } from '@scaleinsyght/db';
import { collectionsFixture, collectionsPassword, collectionsTestPool } from '../support/collections-fixture.js';

const pool = collectionsTestPool('DATABASE_URL');
const migrate = collectionsTestPool('DATABASE_URL_MIGRATE');
const server = await buildServer({ pool, sessionSecret: 'synthetic-collections-contract-secret' });

afterAll(async () => {
  await server.close();
  await Promise.all([pool.end(), migrate.end()]);
});

async function signIn({ tenantId, email }: { tenantId: string; email: string }) {
  const login = await server.inject({ method: 'POST', url: '/api/auth/login', payload: { tenantId, email, password: collectionsPassword } });
  expect(login.statusCode).toBe(200);
  return { cookie: String(login.headers['set-cookie']).split(';')[0]! };
}

// The acceptance cases of docs/phases/collections.md, each on its own fixture.
const initializeFor = (auth: { cookie: string }) => server.inject({ method: 'POST', url: '/api/collections/initialize', headers: auth });

it('starting_collections_are_created_once_and_editable', async () => {
  const a = await collectionsFixture(migrate);
  const headers = await signIn(a);
  // Both pages open at once for an empty tenant: the starting collections are saved once.
  const initial = await Promise.all([initializeFor(headers), initializeFor(headers)]);
  for (const response of initial) expect(response.statusCode, response.body).toBe(200);
  const [group] = initial[0]!.json().collections;
  expect(initial[1]!.json().collections).toEqual([group]);
  // Only the parsed, unreviewed link joins two connections; the rejected, stale and structural ones do not.
  expect(group).toMatchObject({ name: 'Clinic intake + Reporting warehouse' });
  expect(group.connectionIds.sort()).toEqual([a.intake, a.warehouse].sort());
  const url = `/api/collections/${group.id}`;
  const edited = await server.inject({ method: 'PATCH', url, headers, payload: { name: 'Reporting', remove: [a.warehouse] } });
  expect(edited.statusCode, edited.body).toBe(200);
  expect(edited.json().collections).toEqual([{ id: group.id, name: 'Reporting', connectionIds: [a.intake] }]);
  // A new connection does not start initialisation again, and a deleted collection stays deleted.
  await a.connection('New connection');
  expect((await initializeFor(headers)).json().collections).toEqual(edited.json().collections);
  expect((await server.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
  expect((await initializeFor(headers)).json().collections).toEqual([]);
  // The connections and their lineage survive.
  expect((await server.inject({ url: '/api/lineage/graph', headers })).json().tableEdges).toHaveLength(1);
});

it('c1_collections_are_tenant_isolated', async () => {
  const a = await collectionsFixture(migrate);
  const b = await collectionsFixture(migrate, { admin: false, links: false });
  const headers = await signIn(a);
  const otherHeaders = await signIn(b);
  const [group] = (await initializeFor(headers)).json().collections;
  const url = `/api/collections/${group.id}`;
  expect((await initializeFor(otherHeaders)).json().collections).toEqual([]);
  expect((await server.inject({ method: 'PATCH', url, headers: otherHeaders, payload: { name: 'Other tenant' } })).statusCode).toBe(404);
  // A mixed edit naming another tenant's connection is refused as a whole.
  const invalid = await server.inject({ method: 'PATCH', url, headers, payload: { add: [a.notes, b.notes], remove: [a.intake] } });
  expect(invalid.statusCode).toBe(400);
  expect((await initializeFor(headers)).json().collections).toEqual([group]);
  await expect(withTenant(pool, a.tenantId, db => db.query(
    'INSERT INTO core.collection_memberships VALUES ($1,$2,$3)', [a.tenantId, group.id, b.notes]))).rejects.toMatchObject({ code: '23503' });
  await withTenant(pool, b.tenantId, async db => {
    expect((await db.query('SELECT * FROM core.collections WHERE collection_id=$1', [group.id])).rowCount).toBe(0);
    expect((await db.query('SELECT * FROM core.collection_memberships WHERE collection_id=$1', [group.id])).rowCount).toBe(0);
    expect((await db.query('UPDATE core.tenants SET collections_initialized=false WHERE tenant_id=$1', [a.tenantId])).rowCount).toBe(0);
  });
});

it('collection_edits_respect_connection_visibility_and_admin_role', async () => {
  const a = await collectionsFixture(migrate, { links: false });
  const b = await collectionsFixture(migrate, { admin: false, links: false });
  const otherHeaders = await signIn(b);
  const created = await server.inject({ method: 'POST', url: '/api/collections', headers: otherHeaders, payload: { name: 'Local' } });
  expect(created.statusCode, created.body).toBe(200);
  const otherUrl = `/api/collections/${created.json().collections[0].id}`;
  // A signed-in non-admin adds and removes connections they can see, but not one they cannot.
  expect((await server.inject({ method: 'PATCH', url: otherUrl, headers: otherHeaders, payload: { add: [b.intake] } })).statusCode).toBe(200);
  expect((await server.inject({ method: 'PATCH', url: otherUrl, headers: otherHeaders, payload: { add: [a.intake] } })).statusCode).toBe(400);
  expect((await server.inject({ method: 'PATCH', url: otherUrl, headers: otherHeaders, payload: { remove: [b.intake] } })).statusCode).toBe(200);
  // Only a tenant admin deletes a collection.
  expect((await server.inject({ method: 'DELETE', url: otherUrl, headers: otherHeaders })).statusCode).toBe(403);
  const headers = await signIn(a);
  const mine = await server.inject({ method: 'POST', url: '/api/collections', headers, payload: { name: 'Admin owned' } });
  expect((await server.inject({ method: 'DELETE', url: `/api/collections/${mine.json().collections[0].id}`, headers })).statusCode).toBe(200);
});
