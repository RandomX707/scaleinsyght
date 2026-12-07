/**
 * Live progress of a connector's discovery profile (decision 57; bug 6), in the prototype's form: a ring that is orange
 * while profiling and green when complete, and a step list. Every figure comes from the job row the worker writes;
 * nothing is simulated. A failed job says why in plain words and what to do.
 */
export type ProfileJob = {
  state: string; phase?: string | null; listed_count?: number | null; planned_count?: number | null; profiled_count?: number | null;
  time_skipped_count?: number; time_skipped_tables?: number; created_at?: string | null; updated_at?: string | null; last_completed_at?: string | null;
  failure_code?: string | null; limited_count?: number | null; failed_count?: number | null; id_steps_planned?: number | null; id_steps_done?: number | null; id_fields_skipped?: number | null;
};
export type StepState = 'done' | 'now' | 'todo' | 'failed';

const STEPS = [
  { phase: 'queued', label: 'Waiting for a profiler to start' },
  { phase: 'listing', label: 'Reading the information schema' },
  { phase: 'profiling', label: 'Profiling tables, views and columns' },
  { phase: 'relationships', label: 'Mapping relationships, lineage and IDs' },
] as const;

const running = (job: ProfileJob) => job.state === 'QUEUED' || job.state === 'RUNNING';
const n = (value: number) => value.toLocaleString('en-US');

/** The phase a job is in. Jobs written before background profiling have no phase; they are finished. */
function phaseOf(job: ProfileJob): string { return job.phase ?? (running(job) ? 'queued' : 'done'); }

export function profileProgress(job: ProfileJob) {
  const phase = phaseOf(job);
  const planned = Math.max(0, Number(job.planned_count ?? 0)); const profiled = Math.min(planned, Math.max(0, Number(job.profiled_count ?? 0)));
  const failed = job.state === 'FAILED' || job.state === 'PARTIAL' || job.state === 'CANCELLED';
  const percent = job.state === 'COMPLETED' ? 100
    : phase === 'queued' ? 0 : phase === 'listing' ? 5
    : phase === 'profiling' ? 10 + Math.floor((planned ? profiled / planned : 1) * 80)
    : phase === 'relationships' ? 90 + (Number(job.id_steps_planned ?? 0) ? Math.floor(9 * Math.min(1, Number(job.id_steps_done ?? 0) / Number(job.id_steps_planned))) : 2)
    // K37: ID matching and drafted descriptions run inside the job, shown on the last step until the job completes.
    : phase === 'describing' ? 99 : 100;
  const current = STEPS.findIndex((step) => step.phase === (phase === 'describing' ? 'relationships' : phase));
  const steps = STEPS.map((step, index) => {
    const state: StepState = job.state === 'COMPLETED' || current === -1 || index < current ? 'done' : index === current ? (failed ? 'failed' : running(job) ? 'now' : 'done') : 'todo';
    const label = step.phase === 'profiling' && planned && (state === 'now' || state === 'done' || state === 'failed')
      ? `${step.label}: ${n(profiled)} of ${n(planned)} ${planned === 1 ? 'object' : 'objects'}`
      : step.phase === 'relationships' && state === 'now' && phase === 'describing' ? `${step.label}: matching IDs and writing descriptions`
      : step.phase === 'relationships' && state === 'now' && Number(job.id_steps_planned ?? 0) > 0
        ? `${step.label}: IDs ${Math.floor((100 * Math.min(1, Number(job.id_steps_done ?? 0) / Number(job.id_steps_planned))))}% done` : step.label;
    return { label, state };
  });
  return { percent, running: running(job), complete: job.state === 'COMPLETED', failed, steps, message: failed ? failureCopy(job) : null, notes: job.state === 'COMPLETED' ? completionNotes(job) : failed ? timeSkipNotes(job) : [] };
}

/** What a completed profile could not do fully, in plain words. */
export function completionNotes(job: ProfileJob): string[] {
  const notes: string[] = [];
  notes.push(...timeSkipNotes(job));
  const limited = Number(job.limited_count ?? 0); const unread = Math.max(0, Number(job.failed_count ?? 0) - Number(job.time_skipped_tables ?? 0));
  if (limited) notes.push(`${n(limited)} large ${limited === 1 ? 'table was' : 'tables were'} profiled without statistics or sensitivity samples, because the source took too long to scan ${limited === 1 ? 'it' : 'them'}. ${limited === 1 ? 'Its' : 'Their'} columns and row counts are recorded.`);
  const idsSkipped = Number(job.id_fields_skipped ?? 0);
  if (idsSkipped) notes.push(`${n(idsSkipped)} ID ${idsSkipped === 1 ? 'field was' : 'fields were'} too large to read in time and ${idsSkipped === 1 ? 'was' : 'were'} skipped; earlier ID matches for ${idsSkipped === 1 ? 'it are' : 'them are'} kept.`);
  if (unread) notes.push(`${n(unread)} ${unread === 1 ? 'object' : 'objects'} could not be read and ${unread === 1 ? 'was' : 'were'} skipped. Check the login’s permissions, then run the profile again.`);
  return notes;
}

function timeSkipNotes(job: ProfileJob): string[] {
  const skipped = Number(job.time_skipped_count ?? 0);
  return skipped ? [`${n(skipped)} ${skipped === 1 ? 'item' : 'items'} skipped for time, retried on the next run`] : [];
}

/** Plain-language reasons with what to do; a code never reaches the screen. */
export function failureCopy(job: ProfileJob): string {
  if (job.state === 'PARTIAL') return 'The tables and columns were profiled, but relationships and lineage could not be mapped. Retry the profile.';
  // Decision 73: a nightly run skipped for a suspended or stopped warehouse also ends as CANCELLED, with its own reason.
  if (job.state === 'CANCELLED' && job.failure_code !== 'source_warehouse_suspended') return 'This profile was stopped because the connection was removed.';
  switch (job.failure_code) {
    case 'source_ssl_not_supported': return 'The server doesn’t accept encrypted connections. Remove this connection and add it again with SSL mode set to Disable, if your network allows it.';
    case 'source_ssl_required': return 'The server only accepts encrypted connections. Remove this connection and add it again with SSL mode set to Require.';
    case 'source_certificate_rejected': return 'The server’s certificate couldn’t be verified. Ask your database administrator for a trusted certificate, or add the connection again with SSL mode set to Require instead of Verify full.';
    case 'source_login_failed': return 'The database rejected the user name or password. Check the login, then remove and add the connection again.';
    case 'source_database_not_found': return 'The database name wasn’t found on the server. Check the name, then add the connection again.';
    case 'source_warehouse_suspended': return 'The nightly run was skipped because the warehouse was suspended or stopped. Allow the nightly run to resume it in Controls, or profile now.';
    case 'source_warehouse_starting': return 'The Databricks SQL warehouse was still starting when the connection time limit ran out. Retry in a minute, or raise the connect time limit for this connection.';
    case 'databricks_connector_role_not_read_only': return 'This Databricks principal can change data, create objects or owns objects in the catalog. Connect with a principal that can only read.';
    case 'databricks_read_only_unverifiable': return 'The grants on this Hive metastore schema could not be read, so read-only access cannot be confirmed. Turn on table access control, or connect through Unity Catalog.';
    case 'databricks_catalog_not_found': return 'The Databricks catalog wasn’t found or this principal cannot use it. Check the catalog name, then add the connection again.';
    case 'snowflake_connector_role_not_read_only': return 'This Snowflake role can change data or is an administrator role. Connect with a role that can only read.';
    case 'snowflake_key_invalid': return 'The Snowflake private key could not be read. Check the PEM and its passphrase, then add the connection again.';
    case 'source_unreachable': return 'The server couldn’t be reached. Check the host, the port and that the server allows connections from this network, then retry.';
    case 'source_permission_denied': return 'The login isn’t allowed to read these tables. Grant it read access to the schemas you want profiled, then retry.';
    case 'source_query_timeout': return 'The source took too long to answer. Retry when it is less busy, or narrow the scope in Controls.';
    case 'discovery_abandoned': return 'Profiling stopped several times before it could finish. Check that the source is reachable, then retry.';
    case 'postgres_connector_role_not_read_only': case 'sqlserver_connector_role_not_read_only': return 'The database login can change data. Use a read-only login, then add the connection again.';
    case 'artifact_file_missing': return 'The workbook file was not found. Upload it again.';
    default: return 'Profiling could not finish. Check that the source is reachable, then retry.';
  }
}

/** The connector card's profile status and whether a profile can be started now. */
/**
 * The connector card's status. The badge is the latest job; the line always names the last completed profile, so a
 * queued, running or skipped run never hides it. A nightly run skipped because the warehouse was suspended or stopped
 * (decision 73) says so with its reason. "Run profile now" is always offered: with a job already open, the API returns
 * that job instead of queuing another.
 */
export function profileStatus(last: { state: string | null; at?: string | null; failure?: string | null; failed?: number | null; limited?: number | null; completedAt?: string | null; nightlySkippedAt?: string | null }) {
  const format = (at: string | null | undefined) => (at ? new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const when = format(last.at);
  const completed = last.completedAt ? `Last completed profile: ${format(last.completedAt)}` : 'No completed profile yet';
  // Decision 87: a night skipped because the window closed is shown until a profile runs again.
  if (last.nightlySkippedAt && last.state !== 'QUEUED' && last.state !== 'RUNNING') return { badge: 'Nightly skipped', tone: 'warn' as const, line: `Nightly skipped: worker was not running during the night window. ${completed}`, canRun: true };
  switch (last.state) {
    case 'QUEUED': return { badge: 'Profile queued', tone: 'warn' as const, line: `Profile waiting to start. ${completed}`, canRun: true };
    case 'RUNNING': return { badge: 'Profiling', tone: 'warn' as const, line: `Profile running now. ${completed}`, canRun: true };
    case 'COMPLETED': return { badge: 'Profiled', tone: 'primary' as const, line: `Last profile: completed ${when}`.trim() + (Number(last.failed ?? 0) || Number(last.limited ?? 0) ? ', with notes' : ''), canRun: true };
    case 'FAILED': return { badge: 'Profile failed', tone: 'bad' as const, line: `Last profile: failed ${when}. ${completed}`.replace(/ \./, '.'), canRun: true };
    case 'PARTIAL': return { badge: 'Profiled with gaps', tone: 'warn' as const, line: `Last profile: relationships not mapped ${when}`.trim(), canRun: true };
    case 'CANCELLED':
      if (last.failure === 'source_warehouse_suspended') return { badge: 'Skipped: warehouse suspended', tone: 'warn' as const, line: `Nightly run skipped ${when}: the warehouse was suspended or stopped, and Controls does not allow the nightly run to resume it. ${completed}`.replace(/ \./, '.').replace('skipped :', 'skipped:'), canRun: true };
      return { badge: 'Profile stopped', tone: 'warn' as const, line: `Last profile: stopped ${when}. ${completed}`.replace(/ \./, '.'), canRun: true };
    default: return { badge: 'Profile needed', tone: 'warn' as const, line: last.completedAt ? completed : 'Last profile: not run yet', canRun: true };
  }
}

/**
 * The Profile page's one-line status (2 Dec 2026): live wording only while a job is queued or running; otherwise when
 * the last profile ended and how, in the same words as the connector card, with the last completed profile.
 */
export function profileHeadline(job: ProfileJob): string {
  const format = (at: string | null | undefined) => (at ? new Date(at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  if (job.state === 'QUEUED') return `Profile waiting to start, queued ${format(job.created_at)}`.trim().replace(/,? queued$/, '');
  if (job.state === 'RUNNING') return `Profiling now, started ${format(job.created_at)}`.trim().replace(/,? started$/, '');
  return profileStatus({ state: job.state, at: job.updated_at ?? null, failure: job.failure_code ?? null, failed: job.failed_count ?? null, limited: job.limited_count ?? null, completedAt: job.last_completed_at ?? null }).line;
}
