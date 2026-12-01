import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { Pool } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import { hashPassword } from '@scaleinsyght/api/server';
import { activateConnection } from '@scaleinsyght/registry';

config({ path: '.env' });

export function collectionsTestPool(role: 'DATABASE_URL' | 'DATABASE_URL_MIGRATE') {
  const url = new URL(process.env[role] ?? '');
  url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
  return new Pool({ connectionString: url.toString() });
}

export const collectionsPassword = 'collections-test-only';

export async function collectionsFixture(pool: Pool, { admin = true, links = true } = {}) {
  const tenantId = `collections-${randomUUID()}`;
  const email = 'analyst@synthetic.example';
  const userId = await withTenant(pool, tenantId, async db => {
    await db.query('INSERT INTO core.tenants (tenant_id,name) VALUES ($1,$2)', [tenantId, 'Collections workspace']);
    const { rows } = await db.query<{ user_id: string }>(
      'INSERT INTO core.users (tenant_id,email,password_hash) VALUES ($1,$2,$3) RETURNING user_id',
      [tenantId, email, hashPassword(collectionsPassword)]);
    const id = rows[0]!.user_id;
    if (admin) await db.query("INSERT INTO core.entitlements (tenant_id,principal_id,capability_id) VALUES ($1,$2,'tenant.admin')", [tenantId, id]);
    return id;
  });

  async function connection(name: string) {
    const { connectionId } = await activateConnection(pool, { tenantId, principalId: userId, connectorType: 'postgres' });
    await withTenant(pool, tenantId, db => db.query(
      'UPDATE registry.connections SET display_name=$3 WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId, name]));
    return connectionId;
  }

  const intake = await connection('Clinic intake');
  const warehouse = await connection('Reporting warehouse');
  const notes = await connection('Care notes');
  if (links) await withTenant(pool, tenantId, async db => {
    const assets = await db.query<{ asset_id: string }>(`
      INSERT INTO graph.assets (tenant_id,source_id,asset_type,qualified_name,fingerprint) VALUES
        ($1,$2,'dataset','care.encounters','\\x01'), ($1,$3,'dataset','reporting.encounters','\\x02'),
        ($1,$4,'dataset','care.notes','\\x03')
      RETURNING asset_id`, [tenantId, intake, warehouse, notes]);
    const [from, to, ignored] = assets.rows.map(row => row.asset_id);
    const relationships = await db.query<{ relationship_id: string }>(`
      INSERT INTO graph.relationships (tenant_id,family,relationship_type,from_asset_id,to_asset_id,granularity) VALUES
        ($1,'data_flow','MAPS_TO',$2,$3,'dataset'),
        ($1,'data_flow','MAPS_TO',$4,$3,'dataset'),
        ($1,'structural','REFERENCES',$2,$4,'dataset'),
        ($1,'data_flow','MAPS_TO',$4,$2,'dataset')
      RETURNING relationship_id`, [tenantId, from, to, ignored]);
    await db.query(`INSERT INTO graph.assertions (tenant_id,relationship_id,evidence_method,review_status,evidence_ids,collector_version) VALUES
      ($1,$2,'parsed','unreviewed',ARRAY[gen_random_uuid()],'collections-fixture'),
      ($1,$3,'declared','rejected',ARRAY[gen_random_uuid()],'collections-fixture'),
      ($1,$4,'declared','unreviewed',ARRAY[gen_random_uuid()],'collections-fixture'),
      ($1,$5,'declared','stale',ARRAY[gen_random_uuid()],'collections-fixture')`,
    [tenantId, ...relationships.rows.map(row => row.relationship_id)]);
  });
  return { tenantId, email, userId, intake, warehouse, notes, connection };
}
