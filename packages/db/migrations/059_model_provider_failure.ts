import type { MigrationBuilder } from 'node-pg-migrate';

// A failed provider call keeps what the provider said about it (decision 78): HTTP status, error type and code,
// request id and Retry-After, or that it timed out or could not connect. Never the message, prompt or response text.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE core.model_usage ADD COLUMN provider_failure jsonb CHECK (provider_failure IS NULL OR jsonb_typeof(provider_failure) = 'object')`);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql('ALTER TABLE core.model_usage DROP COLUMN provider_failure');
}
