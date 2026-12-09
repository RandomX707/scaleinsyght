import type { PoolClient } from 'pg';

/**
 * Decision 99 (10 Dec 2026, K44): who can ask about a source. A connection is asked about by everyone in the workspace
 * ('workspace', the default) or only by the people chosen ('selected'). The setting is carried out as the read-only
 * analytic entitlement on that one connection (contract 1), so every existing check applies it and a run acts with
 * its starter's own entitlements. It grants asking only, never configuration. Only sources a question can read are
 * shared: database and Excel connections (dbt and BI tools are read for lineage, not asked).
 */
export const ASKABLE_TYPES = ['postgres', 'sql_server', 'snowflake', 'databricks', 'excel'] as const;
export type AskAccessMode = 'workspace' | 'selected';
export type Member = { userId: string; displayName: string; email: string };

export async function workspaceMembers(client: PoolClient, tenantId: string): Promise<Member[]> {
  return (await client.query<Member>(`SELECT u.user_id AS "userId",u.display_name AS "displayName",u.email FROM core.users u
    WHERE u.tenant_id=$1 AND EXISTS (SELECT 1 FROM core.entitlements m WHERE m.tenant_id=u.tenant_id AND m.principal_id=u.user_id
      AND m.capability_id='tenant.member' AND m.allowed AND m.resource_id IS NULL)
    ORDER BY lower(u.display_name),u.email`, [tenantId])).rows;
}

/** The person who activated the source: they can always ask about it and change who else can. */
export async function sourceOwner(client: PoolClient, tenantId: string, connectionId: string): Promise<string | null> {
  return (await client.query<{ principal_id: string }>(`SELECT principal_id FROM core.activity_events WHERE tenant_id=$1 AND event_type='connector_activated'
    AND connector_id=$2 AND principal_id IS NOT NULL ORDER BY occurred_at DESC LIMIT 1`, [tenantId, connectionId])).rows[0]?.principal_id ?? null;
}

/** The people who may ask about a source now. */
export async function askers(client: PoolClient, tenantId: string, connectionId: string): Promise<string[]> {
  return (await client.query<{ principal_id: string }>(`SELECT DISTINCT principal_id FROM core.entitlements WHERE tenant_id=$1 AND capability_id='analytic.read'
    AND allowed AND resource_id=$2`, [tenantId, connectionId])).rows.map((row) => row.principal_id).sort();
}

async function grant(client: PoolClient, tenantId: string, principalId: string, connectionId: string): Promise<boolean> {
  const inserted = await client.query(`INSERT INTO core.entitlements(tenant_id,principal_id,capability_id,resource_id,allowed)
    SELECT $1,$2,'analytic.read',$3,true WHERE NOT EXISTS (SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2
      AND capability_id='analytic.read' AND resource_id=$3 AND allowed)`, [tenantId, principalId, connectionId]);
  return (inserted.rowCount ?? 0) > 0;
}

/** A source just activated: whoever may ask about it under its setting (the owner always). */
export async function grantOnActivation(client: PoolClient, tenantId: string, connectionId: string, ownerId: string): Promise<void> {
  await grant(client, tenantId, ownerId, connectionId);
  const mode = (await client.query<{ ask_access: AskAccessMode }>('SELECT ask_access FROM registry.connections WHERE tenant_id=$1 AND connection_id=$2', [tenantId, connectionId])).rows[0]?.ask_access;
  if (mode === 'workspace') for (const member of await workspaceMembers(client, tenantId)) await grant(client, tenantId, member.userId, connectionId);
}

/** A person just joined: they may ask about every active source shared with the whole workspace. */
export async function grantOnJoin(client: PoolClient, tenantId: string, userId: string): Promise<void> {
  const sources = await client.query<{ connection_id: string }>(`SELECT connection_id::text FROM registry.connections WHERE tenant_id=$1 AND status='active'
    AND ask_access='workspace' AND connector_type=ANY($2::text[])`, [tenantId, [...ASKABLE_TYPES]]);
  for (const source of sources.rows) await grant(client, tenantId, userId, source.connection_id);
}

/**
 * Sets who can ask about a source and makes the entitlements match: everyone in the workspace, or the people chosen
 * plus the owner. Returns who gained and who lost access, for the audit event. The caller checks the right to change it.
 */
export async function setAskAccess(client: PoolClient, input: { tenantId: string; connectionId: string; mode: AskAccessMode; chosen: string[]; ownerId: string | null }): Promise<{ added: string[]; removed: string[] }> {
  const members = await workspaceMembers(client, input.tenantId);
  const target = new Set(input.mode === 'workspace' ? members.map((member) => member.userId) : [...input.chosen, ...(input.ownerId ? [input.ownerId] : [])]);
  const before = await askers(client, input.tenantId, input.connectionId);
  const removed = before.filter((principal) => !target.has(principal));
  if (removed.length) await client.query(`DELETE FROM core.entitlements WHERE tenant_id=$1 AND capability_id='analytic.read' AND resource_id=$2 AND principal_id=ANY($3::uuid[])`,
    [input.tenantId, input.connectionId, removed]);
  const added: string[] = [];
  for (const principal of [...target].sort()) if (await grant(client, input.tenantId, principal, input.connectionId)) added.push(principal);
  await client.query('UPDATE registry.connections SET ask_access=$3 WHERE tenant_id=$1 AND connection_id=$2', [input.tenantId, input.connectionId, input.mode]);
  return { added, removed };
}
