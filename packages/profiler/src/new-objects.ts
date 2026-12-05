import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import type { ConnectorScope } from '@scaleinsyght/connectors';
import { queueProfileJob } from './discovery-jobs.js';

/**
 * Decision 88 (5 Dec 2026): new objects and schemas are held by default, for every connection and every job type.
 * A profile records an object outside the connection's known objects by name and type only (objectScope), and the
 * rest of the profile carries on. This module keeps the baseline of known objects, asks about held objects once per
 * schema (an Approval matrix item and a notification), and applies the person's choice.
 */

/** Held objects listed in one finding; a schema with more is still counted in full. */
export const NEW_OBJECTS_LISTED = 5_000;
export type NewObjectsChoice = 'profile' | 'list_only' | 'exclude';
type Inventory = Array<{ name: string; type: string }>;

/** Everything before the object's own name; '' when the name has no schema part. */
export const schemaOf = (name: string) => name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';

/** After a connection's first completed profile: that profile's whole inventory becomes its baseline. Never replaced
 * afterwards; only a person's decision adds to it (decideNewObjects). */
export async function recordFirstBaseline(client: PoolClient, tenantId: string, connectionId: string, jobId: string): Promise<void> {
  await client.query(
    `INSERT INTO registry.connection_baselines(tenant_id,connection_id,known_objects,from_job_id)
     SELECT $1,$2,ARRAY(SELECT DISTINCT object_name FROM profiler.job_objects WHERE tenant_id=$1 AND job_id=$3 ORDER BY 1),$3
     ON CONFLICT (tenant_id,connection_id) DO NOTHING`, [tenantId, connectionId, jobId]);
}

/**
 * Asks about this profile's held objects: those outside the known objects with no scope of their own, grouped by
 * schema into one open new_objects finding each (an open one is updated rather than repeated), and one notification
 * for the job. Nothing is asked before the first completed profile (no baseline yet), or when Controls say to apply
 * name rules automatically or to ignore new objects.
 */
export async function askAboutNewObjects(pool: Pool, input: { tenantId: string; connectionId: string; jobId: string; scope: ConnectorScope | undefined; inventory: Inventory }): Promise<number> {
  const { scope } = input;
  if (!scope?.knownObjects || (scope.policy?.newObjects ?? 'approve') !== 'approve') return 0;
  const known = scope.knownObjects;
  const decided = new Set([...(scope.profile ?? []), ...(scope.listOnly ?? []), ...(scope.exclude ?? [])]);
  const held = [...new Map(input.inventory.filter((item) => !known.has(item.name) && !decided.has(item.name)).map((item) => [item.name, item])).values()];
  if (!held.length) return 0;
  const knownSchemas = new Set([...known].map(schemaOf));
  const bySchema = new Map<string, Inventory>();
  for (const item of held.sort((a, b) => a.name.localeCompare(b.name))) bySchema.set(schemaOf(item.name), [...(bySchema.get(schemaOf(item.name)) ?? []), item]);
  return withTenant(pool, input.tenantId, async (client) => {
    let asked = 0; const summary: Array<{ schema: string; newSchema: boolean; objects: number; tables: number; views: number }> = [];
    for (const [schema, objects] of bySchema) {
      const detail = { schema, newSchema: !knownSchemas.has(schema), objects: objects.length,
        tables: objects.filter((item) => item.type === 'table').length, views: objects.filter((item) => item.type === 'view').length,
        names: objects.slice(0, NEW_OBJECTS_LISTED) };
      const subject = schema || '(no schema)';
      const open = await client.query<{ finding_id: string }>(
        "SELECT finding_id FROM profiler.findings WHERE tenant_id=$1 AND connection_id=$2 AND kind='new_objects' AND subject=$3 AND status='open' FOR UPDATE",
        [input.tenantId, input.connectionId, subject]);
      if (open.rows[0]) await client.query('UPDATE profiler.findings SET detail=$3::jsonb WHERE tenant_id=$1 AND finding_id=$2', [input.tenantId, open.rows[0].finding_id, JSON.stringify(detail)]);
      else {
        await client.query(`INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail) VALUES($1,$2,$3,'new_objects',$4,$5::jsonb)`,
          [input.tenantId, input.connectionId, input.jobId, subject, JSON.stringify(detail)]);
        asked++; summary.push({ schema, newSchema: detail.newSchema, objects: objects.length, tables: detail.tables, views: detail.views });
      }
    }
    if (summary.length) {
      const users = await client.query<{ user_id: string }>('SELECT user_id FROM core.users WHERE tenant_id=$1 AND is_active=true', [input.tenantId]);
      for (const user of users.rows) {
        await client.query("SELECT set_config('app.principal_id',$1,true)", [user.user_id]);
        await client.query(
          `INSERT INTO core.notifications(tenant_id,user_id,connection_id,job_id,notification_type,safe_summary) VALUES($1,$2,$3,$4,'new_objects',$5::jsonb)
           ON CONFLICT(tenant_id,user_id,job_id,notification_type) DO NOTHING`,
          [input.tenantId, user.user_id, input.connectionId, input.jobId, JSON.stringify({ schemas: summary })]);
      }
    }
    return asked;
  });
}

/** Open new-object questions per connection, for the connector card and the Profile page banner. */
export async function openNewObjects(pool: Pool, tenantId: string, connectionId?: string): Promise<Array<{ findingId: string; connectionId: string; schema: string; newSchema: boolean; objects: number; tables: number; views: number }>> {
  return withTenant(pool, tenantId, async (client) => (await client.query<{ finding_id: string; connection_id: string; detail: { schema: string; newSchema: boolean; objects: number; tables: number; views: number } }>(
    `SELECT finding_id,connection_id,detail FROM profiler.findings WHERE tenant_id=$1 AND kind='new_objects' AND status='open' AND ($2::uuid IS NULL OR connection_id=$2) ORDER BY found_at,subject`,
    [tenantId, connectionId ?? null])).rows.map((row) => ({ findingId: row.finding_id, connectionId: row.connection_id, schema: row.detail.schema, newSchema: row.detail.newSchema,
      objects: row.detail.objects, tables: row.detail.tables, views: row.detail.views })));
}

/**
 * Applies a person's choice for one schema's held objects. Each object gets that scope in Controls (per-object scope),
 * and its name joins the known objects so it is not asked about again. Profile also queues a profile of only those
 * objects. Needs the tenant admin right, as saving Controls does.
 */
export async function decideNewObjects(pool: Pool, input: { tenantId: string; principalId: string; findingId: string; choice: NewObjectsChoice }): Promise<{ status: 'decided'; choice: NewObjectsChoice; jobId?: string }> {
  return withTenant(pool, input.tenantId, async (client) => {
    const admin = await client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL", [input.tenantId, input.principalId]);
    if (!admin.rowCount) throw new Error('tenant_admin_required');
    const finding = (await client.query<{ connection_id: string; detail: { names: Inventory; objects: number } }>(
      "SELECT connection_id,detail FROM profiler.findings WHERE tenant_id=$1 AND finding_id=$2 AND kind='new_objects' AND status='open' FOR UPDATE", [input.tenantId, input.findingId])).rows[0];
    if (!finding) throw new Error('finding_not_open');
    if (finding.detail.names.length < finding.detail.objects) throw new Error('new_objects_too_many_to_decide');
    const connectionId = finding.connection_id; const names = finding.detail.names;
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`controls:${connectionId}`]);
    // Without saved Controls, an explicit "profile" list means "profile only these" (an activation that chose objects),
    // so writing one for the first time would exclude everything else. There, a known object is profiled by default, so
    // joining the known objects is what puts them in scope. Elsewhere the choice is written as each object's scope.
    const decidesScope = (await client.query(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM registry.connection_controls WHERE tenant_id=$1 AND connection_id=$2)
          OR EXISTS(SELECT 1 FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 AND scope_mode='profile')`, [input.tenantId, connectionId])).rowCount;
    if (input.choice !== 'profile' || decidesScope) await client.query(
      `INSERT INTO registry.connection_scopes(tenant_id,connection_id,qualified_name,object_type,scope_mode)
       SELECT $1,$2,o.name,o.type,$4 FROM jsonb_to_recordset($3::jsonb) AS o(name text,type text)
       ON CONFLICT (tenant_id,connection_id,qualified_name) DO UPDATE SET scope_mode=EXCLUDED.scope_mode,object_type=EXCLUDED.object_type,updated_at=clock_timestamp()`,
      [input.tenantId, connectionId, JSON.stringify(names), input.choice]);
    const list = names.map((item) => item.name);
    await client.query(
      `UPDATE registry.connection_baselines SET known_objects=ARRAY(SELECT DISTINCT unnest(known_objects||$3::text[]) ORDER BY 1) WHERE tenant_id=$1 AND connection_id=$2`,
      [input.tenantId, connectionId, list]);
    await client.query(
      `UPDATE registry.connection_controls SET known_objects=ARRAY(SELECT DISTINCT unnest(known_objects||$3::text[]) ORDER BY 1) WHERE tenant_id=$1 AND connection_id=$2`,
      [input.tenantId, connectionId, list]);
    await client.query(
      `UPDATE profiler.findings SET status='approved',decided_by=$3,decided_at=clock_timestamp(),detail=detail||jsonb_build_object('choice',$4::text) WHERE tenant_id=$1 AND finding_id=$2`,
      [input.tenantId, input.findingId, input.principalId, input.choice]);
    if (input.choice !== 'profile') return { status: 'decided', choice: input.choice };
    const job = await queueProfileJob(client, input.tenantId, connectionId, 'profile');
    // A profile already queued or running for the connection covers them too (their scope is now "profile").
    if (job.queued) await client.query('UPDATE profiler.jobs SET only_objects=$3 WHERE tenant_id=$1 AND job_id=$2', [input.tenantId, job.jobId, list]);
    return { status: 'decided', choice: input.choice, jobId: job.jobId };
  });
}
