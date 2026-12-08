import type { MigrationBuilder } from 'node-pg-migrate';

// Decision 86 (2), decided by Yashaswi on 3 Dec 2026: each identifier field keeps a digest of its fingerprint set (a
// SHA-256 over its sorted fingerprints and sample flags, so it reveals nothing a fingerprint does not). A profile whose
// new set has the same digest stages and replaces nothing. Written only in the transaction that writes the set.
export function up(pgm: MigrationBuilder): void {
  pgm.sql('ALTER TABLE graph.id_fields ADD COLUMN fingerprint_digest bytea CHECK (fingerprint_digest IS NULL OR length(fingerprint_digest)=32);');
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql('ALTER TABLE graph.id_fields DROP COLUMN fingerprint_digest;');
}
