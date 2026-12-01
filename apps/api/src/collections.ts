import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { proposeCollections } from './collection-proposals.js';

type Session = { tenantId: string; userId: string };
type Changes = { name?: unknown; add?: unknown; remove?: unknown };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function ids(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string' && uuid.test(id))) return null;
  return [...new Set(value.map(id => id.toLowerCase()))];
}

async function canDelete(client: PoolClient, session: Session) {
  const result = await client.query(`
    SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2
    AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL`, [session.tenantId, session.userId]);
  return Boolean(result.rowCount);
}

async function readCollections(client: PoolClient, session: Session) {
  const connections = await client.query<{ id: string; name: string; connectorType: string }>(`
    SELECT connection_id AS id, coalesce(nullif(display_name,''),connector_type) AS name,
      connector_type AS "connectorType"
    FROM registry.connections WHERE tenant_id=$1 AND status='active' ORDER BY name, id`, [session.tenantId]);
  const { rows } = await client.query<{ id: string; name: string; connectionIds: string[] }>(`
    SELECT g.collection_id AS id, g.name,
      coalesce(array_agg(c.connection_id ORDER BY c.connection_id) FILTER (WHERE c.connection_id IS NOT NULL), '{}') AS "connectionIds"
    FROM core.collections g
    LEFT JOIN core.collection_memberships m USING (tenant_id, collection_id)
    LEFT JOIN registry.connections c ON c.tenant_id=m.tenant_id AND c.connection_id=m.connection_id AND c.status='active'
    WHERE g.tenant_id=$1 GROUP BY g.tenant_id,g.collection_id ORDER BY g.name,g.collection_id`, [session.tenantId]);
  return { collections: rows, connections: connections.rows, canDelete: await canDelete(client, session) };
}

async function addMembers(client: PoolClient, tenant: string, collection: string, members: string[]) {
  await client.query(`
    INSERT INTO core.collection_memberships (tenant_id,collection_id,connection_id)
    SELECT $1,$2,id FROM unnest($3::uuid[]) AS member(id) ON CONFLICT DO NOTHING`, [tenant, collection, members]);
}

async function createCollection(client: PoolClient, tenant: string, name: string, members: string[]) {
  const { rows } = await client.query<{ id: string }>(
    'INSERT INTO core.collections (tenant_id,name) VALUES ($1,$2) RETURNING collection_id AS id', [tenant, name]);
  await addMembers(client, tenant, rows[0]!.id, members);
}

async function lockTenant(client: PoolClient, tenant: string) {
  const { rows } = await client.query<{ collections_initialized: boolean }>(
    'SELECT collections_initialized FROM core.tenants WHERE tenant_id=$1 FOR UPDATE', [tenant]);
  return rows[0]!.collections_initialized;
}

async function initialize(client: PoolClient, session: Session) {
  const tenant = session.tenantId;
  if (await lockTenant(client, tenant)) return readCollections(client, session);
  const initial = await readCollections(client, session);
  if (!initial.collections.length) {
    const links = await client.query<{ from: string; to: string; methods: string[]; probableCopy: object | null }>(`
      SELECT DISTINCT f.source_id AS "from", t.source_id AS "to", ARRAY[a.evidence_method::text] AS methods,
        CASE WHEN a.transformation->>'kind'='probable_copy' THEN a.transformation END AS "probableCopy"
      FROM graph.relationships r
      JOIN graph.assertions a USING (tenant_id,relationship_id)
      JOIN graph.assets f ON f.tenant_id=r.tenant_id AND f.asset_id=r.from_asset_id AND f.active
      JOIN graph.assets t ON t.tenant_id=r.tenant_id AND t.asset_id=r.to_asset_id AND t.active
      WHERE r.tenant_id=$1 AND r.family='data_flow' AND r.granularity IN ('dataset','field')
        AND f.source_id<>t.source_id AND coalesce(a.valid_from,a.captured_at)<=now() AND a.valid_to IS NULL
        AND a.review_status NOT IN ('stale','rejected')
        AND (a.evidence_method IN ('declared','parsed') OR a.transformation->>'kind'='probable_copy')`, [tenant]);
    for (const { name, connectionIds } of proposeCollections(initial.connections, links.rows)) {
      await createCollection(client, tenant, name, connectionIds);
    }
  }
  await client.query('UPDATE core.tenants SET collections_initialized=true WHERE tenant_id=$1', [tenant]);
  return readCollections(client, session);
}

export function registerCollectionRoutes(app: FastifyInstance, pool: Pool, auth: (request: FastifyRequest) => Promise<Session | null>) {
  app.get('/api/collections', async (request, reply) => {
    const session = await auth(request);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    return withTenant(pool, session.tenantId, client => readCollections(client, session));
  });
  app.post('/api/collections/initialize', async (request, reply) => {
    const session = await auth(request);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    return withTenant(pool, session.tenantId, client => initialize(client, session));
  });
  app.route<{ Params: { id?: string }; Body: Changes }>({
    method: ['POST', 'PATCH'],
    url: '/api/collections/:id?',
    async handler(request, reply) {
      const session = await auth(request);
      if (!session) return reply.code(401).send({ error: 'unauthorized' });
      const { id } = request.params;
      const creating = request.method === 'POST';
      const body = request.body;
      const name = typeof body?.name === 'string' ? body.name.trim() : undefined;
      const add = ids(body?.add);
      const remove = ids(body?.remove);
      if ((creating ? id || !name : !id || !uuid.test(id)) || !body ||
          (body.name !== undefined && (!name || /^(all|ungrouped)$/i.test(name))) ||
          !add || !remove || (creating && remove.length) || add.some(connection => remove.includes(connection))) {
        return reply.code(400).send({ error: 'invalid_collection_edit' });
      }
      return withTenant(pool, session.tenantId, async client => {
        const tenant = session.tenantId;
        if (creating) await lockTenant(client, tenant);
        else {
          const found = await client.query('SELECT 1 FROM core.collections WHERE tenant_id=$1 AND collection_id=$2 FOR UPDATE', [tenant, id]);
          if (!found.rowCount) return reply.code(404).send({ error: 'collection_not_found' });
        }
        const connections = [...add, ...remove];
        const visible = await client.query(`
          SELECT connection_id FROM registry.connections
          WHERE tenant_id=$1 AND status='active' AND connection_id=ANY($2::uuid[]) FOR SHARE`, [tenant, connections]);
        if (visible.rowCount !== connections.length) return reply.code(400).send({ error: 'collection_connection_unavailable' });

        if (creating) await createCollection(client, tenant, name!, add);
        else {
          if (name) await client.query('UPDATE core.collections SET name=$3 WHERE tenant_id=$1 AND collection_id=$2', [tenant, id, name]);
          await addMembers(client, tenant, id!, add);
          await client.query(`
            DELETE FROM core.collection_memberships WHERE tenant_id=$1 AND collection_id=$2 AND connection_id=ANY($3::uuid[])`,
          [tenant, id, remove]);
        }
        return readCollections(client, session);
      });
    },
  });
  app.delete<{ Params: { id: string } }>('/api/collections/:id', async (request, reply) => {
    const session = await auth(request);
    if (!session) return reply.code(401).send({ error: 'unauthorized' });
    if (!uuid.test(request.params.id)) return reply.code(400).send({ error: 'invalid_collection_edit' });
    return withTenant(pool, session.tenantId, async client => {
      if (!await canDelete(client, session)) return reply.code(403).send({ error: 'tenant_admin_required' });
      await lockTenant(client, session.tenantId);
      const result = await client.query('DELETE FROM core.collections WHERE tenant_id=$1 AND collection_id=$2',
        [session.tenantId, request.params.id]);
      if (!result.rowCount) return reply.code(404).send({ error: 'collection_not_found' });
      return readCollections(client, session);
    });
  });
}
