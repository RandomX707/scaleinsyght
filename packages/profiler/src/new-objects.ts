import type { Pool, PoolClient } from 'pg';
import { withTenant } from '@scaleinsyght/db';
import type { ConnectorScope } from '@scaleinsyght/connectors';
import { queueProfileJob } from './discovery-jobs.js';

/**
 * Decision 88 (5 Dec 2026, amended 7 Dec 2026): the scope chosen when connecting, and later in Controls, decides what
 * is profiled. A new schema or new objects found by any profile after a connection's first:
 *   - inside scope (including "all schemas"): profiled as usual, and the person is told ("profiled");
 *   - outside scope: recorded by name and type only, and the person is asked whether to add them ("outside");
 *   - inside scope on a connection whose Controls say "Hold new objects until approved": recorded by name and type
 *     only, and asked ("held");
 *   - new functions and procedures (no scope of their own; they matter for lineage): recorded, and the person is told
 *     ("recorded");
 *   - objects that exist but this login cannot read: listed by name and type, and the person is told to grant access
 *     ("inaccessible"); once granted, the next profile profiles them like any known object inside scope.
 * One Approval matrix item per schema and status, one notification per profile, and the same alert on the connector
 * card and the Profile page until someone answers it.
 */

/** Objects listed in one alert; a schema with more is still counted in full. */
export const NEW_OBJECTS_LISTED = 5_000;
export type NewObjectsStatus = 'profiled' | 'outside' | 'held' | 'recorded' | 'inaccessible';
/** Inside scope: keep, list only from now on, exclude from now on. Outside or held: add to scope and profile, list only, ignore. */
export type NewObjectsChoice = 'keep' | 'list_only' | 'exclude' | 'profile' | 'ignore';
export const CHOICES: Record<NewObjectsStatus, readonly NewObjectsChoice[]> = { profiled: ['keep', 'list_only', 'exclude'], outside: ['profile', 'list_only', 'ignore'], held: ['profile', 'list_only', 'ignore'], recorded: ['keep'], inaccessible: ['keep'] };
const ROUTINES = new Set(['function', 'procedure']);
type Inventory = Array<{ name: string; type: string; mode: string }>;

/** Everything before the object's own name ('' when it has none); a routine's argument list is ignored. */
export const schemaOf = (qualified: string) => { const name = qualified.includes('(') ? qualified.slice(0, qualified.indexOf('(')) : qualified; return name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : ''; };

/** After a connection's first completed profile: that profile's whole inventory becomes its baseline. Never replaced
 * afterwards; each alert's answer adds its objects to it. */
export async function recordFirstBaseline(client: PoolClient, tenantId: string, connectionId: string, jobId: string): Promise<void> {
  await client.query(
    `INSERT INTO registry.connection_baselines(tenant_id,connection_id,known_objects,from_job_id)
     SELECT $1,$2,ARRAY(SELECT object_name FROM profiler.job_objects WHERE tenant_id=$1 AND job_id=$3
                        UNION SELECT qualified_name FROM graph.definitions WHERE tenant_id=$1 AND source_id=$2 AND active AND kind IN ('function','procedure') ORDER BY 1),$3
     ON CONFLICT (tenant_id,connection_id) DO NOTHING`, [tenantId, connectionId, jobId]);
}

/**
 * Alerts about this profile's new objects: those outside the known objects with no scope of their own. Grouped by
 * schema and status into one open new_objects finding each (an open one is updated, never repeated), plus one
 * notification for the profile. Nothing before the first completed profile (no baseline yet), and nothing when
 * Controls say to ignore new objects.
 */
export async function alertNewObjects(pool: Pool, input: { tenantId: string; connectionId: string; jobId: string; scope: ConnectorScope | undefined; inventory: Inventory }): Promise<number> {
  const { scope } = input;
  if (!scope?.knownObjects || scope.policy?.newObjects === 'ignore') return 0;
  // Read again now, not from the scope the profile started with: an alert answered while this profile ran (on 4284,
  // OK clicked 5 s after the run started) must not be raised again for the same objects (7 Dec 2026).
  const now = await withTenant(pool, input.tenantId, async (client) => ({
    known: [...(await client.query<{ name: string }>(
      `SELECT unnest(known_objects) AS name FROM registry.connection_baselines WHERE tenant_id=$1 AND connection_id=$2
       UNION SELECT unnest(known_objects) FROM registry.connection_controls WHERE tenant_id=$1 AND connection_id=$2`, [input.tenantId, input.connectionId])).rows.map((row) => row.name)],
    decided: (await client.query<{ name: string }>('SELECT qualified_name AS name FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2', [input.tenantId, input.connectionId])).rows.map((row) => row.name),
  }));
  const known = new Set([...scope.knownObjects, ...now.known]);
  const decided = new Set([...(scope.profile ?? []), ...(scope.listOnly ?? []), ...(scope.exclude ?? []), ...now.decided]);
  const fresh = [...new Map(input.inventory.filter((item) => !known.has(item.name) && !decided.has(item.name)).map((item) => [item.name, item])).values()];
  if (!fresh.length) return 0;
  const holding = scope.policy?.newObjects === 'approve';
  const statusOf = (item: Inventory[number]): NewObjectsStatus => ROUTINES.has(item.type) ? 'recorded' : item.mode === 'inaccessible' ? 'inaccessible' : item.mode === 'profile' ? 'profiled' : holding && item.mode === 'list_only' ? 'held' : 'outside';
  const knownSchemas = new Set([...known].map(schemaOf));
  const groups = new Map<string, { schema: string; status: NewObjectsStatus; objects: Inventory }>();
  for (const item of fresh.sort((a, b) => a.name.localeCompare(b.name))) {
    const key = `${schemaOf(item.name)}\0${statusOf(item)}`;
    const group = groups.get(key) ?? { schema: schemaOf(item.name), status: statusOf(item), objects: [] };
    group.objects.push(item); groups.set(key, group);
  }
  return withTenant(pool, input.tenantId, async (client) => {
    let alerted = 0; const summary: Array<{ schema: string; newSchema: boolean; status: NewObjectsStatus; objects: number; tables: number; views: number; functions: number; procedures: number }> = [];
    for (const { schema, status, objects } of [...groups.values()].sort((a, b) => a.schema.localeCompare(b.schema) || a.status.localeCompare(b.status))) {
      const detail = { schema, status, newSchema: !knownSchemas.has(schema), objects: objects.length,
        tables: objects.filter((item) => item.type === 'table').length, views: objects.filter((item) => item.type === 'view').length,
        functions: objects.filter((item) => item.type === 'function').length, procedures: objects.filter((item) => item.type === 'procedure').length,
        names: objects.slice(0, NEW_OBJECTS_LISTED).map(({ name, type }) => ({ name, type })) };
      const subject = schema || '(no schema)';
      const open = await client.query<{ finding_id: string }>(
        "SELECT finding_id FROM profiler.findings WHERE tenant_id=$1 AND connection_id=$2 AND kind='new_objects' AND subject=$3 AND detail->>'status'=$4 AND status='open' FOR UPDATE",
        [input.tenantId, input.connectionId, subject, status]);
      if (open.rows[0]) { await client.query('UPDATE profiler.findings SET detail=$3::jsonb WHERE tenant_id=$1 AND finding_id=$2', [input.tenantId, open.rows[0].finding_id, JSON.stringify(detail)]); continue; }
      await client.query(`INSERT INTO profiler.findings(tenant_id,connection_id,job_id,kind,subject,detail) VALUES($1,$2,$3,'new_objects',$4,$5::jsonb)`,
        [input.tenantId, input.connectionId, input.jobId, subject, JSON.stringify(detail)]);
      alerted++; summary.push({ schema, newSchema: detail.newSchema, status, objects: detail.objects, tables: detail.tables, views: detail.views, functions: detail.functions, procedures: detail.procedures });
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
    return alerted;
  });
}

export type NewObjectsAlert = { findingId: string; connectionId: string; schema: string; status: NewObjectsStatus; newSchema: boolean; objects: number; tables: number; views: number; functions: number; procedures: number; foundAt: string };

/** Open new-object alerts per connection, for the connector card and the Profile page. */
export async function openNewObjects(pool: Pool, tenantId: string, connectionId?: string): Promise<NewObjectsAlert[]> {
  return withTenant(pool, tenantId, async (client) => (await client.query<{ finding_id: string; connection_id: string; found_at: Date; detail: { schema: string; status: NewObjectsStatus; newSchema: boolean; objects: number; tables: number; views: number; functions?: number; procedures?: number } }>(
    `SELECT finding_id,connection_id,found_at,detail FROM profiler.findings WHERE tenant_id=$1 AND kind='new_objects' AND status='open' AND ($2::uuid IS NULL OR connection_id=$2) ORDER BY subject,detail->>'status',found_at`,
    [tenantId, connectionId ?? null])).rows.map((row) => ({ findingId: row.finding_id, connectionId: row.connection_id, schema: row.detail.schema, status: row.detail.status, newSchema: row.detail.newSchema,
      objects: row.detail.objects, tables: row.detail.tables, views: row.detail.views, functions: row.detail.functions ?? 0, procedures: row.detail.procedures ?? 0, foundAt: row.found_at.toISOString() })));
}

/**
 * Answers one alert. Every answer adds its objects to the connection's known objects, so they are not alerted about
 * again. Keep changes nothing else; List only, Exclude and Ignore (excluded) set each object's own scope in Controls;
 * Add to scope and profile sets it to profiled and queues a profile of only those objects. Needs the tenant admin
 * right, as saving Controls does.
 */
export async function decideNewObjects(pool: Pool, input: { tenantId: string; principalId: string; findingId: string; choice: NewObjectsChoice }): Promise<{ status: 'decided'; choice: NewObjectsChoice; jobId?: string }> {
  return withTenant(pool, input.tenantId, async (client) => {
    const admin = await client.query("SELECT 1 FROM core.entitlements WHERE tenant_id=$1 AND principal_id=$2 AND capability_id='tenant.admin' AND allowed AND resource_id IS NULL", [input.tenantId, input.principalId]);
    if (!admin.rowCount) throw new Error('tenant_admin_required');
    const finding = (await client.query<{ connection_id: string; detail: { names: Array<{ name: string; type: string }>; objects: number; status: NewObjectsStatus } }>(
      "SELECT connection_id,detail FROM profiler.findings WHERE tenant_id=$1 AND finding_id=$2 AND kind='new_objects' AND status='open' FOR UPDATE", [input.tenantId, input.findingId])).rows[0];
    if (!finding) throw new Error('finding_not_open');
    if (!CHOICES[finding.detail.status]?.includes(input.choice)) throw new Error('new_objects_choice_not_offered');
    if (finding.detail.names.length < finding.detail.objects) throw new Error('new_objects_too_many_to_decide');
    const connectionId = finding.connection_id; const names = finding.detail.names; const list = names.map((item) => item.name);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`controls:${connectionId}`]);
    const mode = input.choice === 'ignore' ? 'exclude' : input.choice === 'keep' ? null : input.choice;
    // Without saved Controls, an explicit "profile" list means "profile only these" (an activation that chose objects),
    // so a first one would exclude everything else. There, joining the known objects is what puts them in scope.
    const firstProfileList = mode === 'profile' && !(await client.query(
      `SELECT 1 WHERE EXISTS(SELECT 1 FROM registry.connection_controls WHERE tenant_id=$1 AND connection_id=$2)
          OR EXISTS(SELECT 1 FROM registry.connection_scopes WHERE tenant_id=$1 AND connection_id=$2 AND scope_mode='profile')`, [input.tenantId, connectionId])).rowCount;
    if (mode && !firstProfileList) await client.query(
      `INSERT INTO registry.connection_scopes(tenant_id,connection_id,qualified_name,object_type,scope_mode)
       SELECT $1,$2,o.name,o.type,$4 FROM jsonb_to_recordset($3::jsonb) AS o(name text,type text)
       ON CONFLICT (tenant_id,connection_id,qualified_name) DO UPDATE SET scope_mode=EXCLUDED.scope_mode,object_type=EXCLUDED.object_type,updated_at=clock_timestamp()`,
      [input.tenantId, connectionId, JSON.stringify(names), mode]);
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
