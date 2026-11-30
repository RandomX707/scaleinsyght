import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 75: a Snowflake or Databricks login that can create, change or own objects may be connected after the person
// accepts a warning. The choice is recorded on the connection: who accepted it, when, and why the login is not read-only.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE registry.connections
      ADD COLUMN write_capable_reason text CHECK (write_capable_reason IN ('administrative_role','write_privileges','owns_objects')),
      ADD COLUMN write_capable_accepted_by uuid,
      ADD COLUMN write_capable_accepted_at timestamptz,
      ADD CONSTRAINT connections_write_capable_accepted CHECK (
        (write_capable_reason IS NULL AND write_capable_accepted_by IS NULL AND write_capable_accepted_at IS NULL)
        OR (write_capable_reason IS NOT NULL AND write_capable_accepted_by IS NOT NULL AND write_capable_accepted_at IS NOT NULL));
  `);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE registry.connections DROP CONSTRAINT connections_write_capable_accepted,
      DROP COLUMN write_capable_accepted_at, DROP COLUMN write_capable_accepted_by, DROP COLUMN write_capable_reason;
  `);
}
