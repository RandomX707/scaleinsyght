import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 84 (2), 2 Dec 2026: the worker refreshes planner statistics after a profile's bulk writes without ever holding
// the migration role's credentials. The function is owned by the migration role (which runs this migration and owns the
// tables), runs ANALYZE on a fixed, hard-coded list of tables (no table name is an argument), pins search_path, and only
// the worker role may execute it. It reads no rows and changes no data, policy or grant.
export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    CREATE FUNCTION graph.analyze_graph_tables() RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      ANALYZE graph.assets, graph.relationships, graph.asset_versions, graph.assertions, graph.id_fields, graph.id_fingerprints, graph.evidence, profiler.field_profiles;
    END $$;
    REVOKE ALL ON FUNCTION graph.analyze_graph_tables() FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION graph.analyze_graph_tables() TO si_worker;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql('DROP FUNCTION graph.analyze_graph_tables()');
}
