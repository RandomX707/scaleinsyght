import { afterAll, describe, expect, it } from 'vitest';
import { config } from 'dotenv';
import { Pool } from 'pg';

// Decision 84 (1): the graph and profile tables carry their own autovacuum settings (migration 063), so statistics
// follow bulk profile writes sooner and the nightly fingerprint rewrite's dead rows are cleaned.
config({ path: '.env' });
const url = new URL(process.env.DATABASE_URL_MIGRATE ?? ''); if (!url.hostname) throw new Error('DATABASE_URL_MIGRATE is required; contract tests are never skipped');
url.pathname = `/${process.env.SI_TEST_DATABASE ?? 'si_test'}`;
const pool = new Pool({ connectionString: url.toString() });
afterAll(async () => { await pool.end(); });

const options = async (table: string) => {
  const [schema, name] = table.split('.');
  const row = (await pool.query<{ reloptions: string[] | null }>('SELECT c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=$2', [schema, name])).rows[0];
  return Object.fromEntries((row?.reloptions ?? []).map((option) => option.split('=') as [string, string]));
};

describe('decision 84 autovacuum settings', () => {
  it('c6_fingerprints_are_vacuumed_and_analysed_at_two_percent_change', async () => {
    expect(await options('graph.id_fingerprints')).toMatchObject({ autovacuum_vacuum_scale_factor: '0.02', autovacuum_vacuum_threshold: '1000', autovacuum_analyze_scale_factor: '0.02' });
  });
  it('c6_graph_and_profile_tables_are_analysed_at_one_percent_change', async () => {
    for (const table of ['graph.assets', 'graph.relationships', 'graph.asset_versions', 'graph.assertions', 'graph.id_fields', 'profiler.field_profiles'])
      expect(await options(table), table).toMatchObject({ autovacuum_analyze_scale_factor: '0.01', autovacuum_analyze_threshold: '500' });
  });
});
