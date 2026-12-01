import type { MigrationBuilder } from 'node-pg-migrate';

// K37: ID matching and drafted descriptions run inside the profile job, before it reports complete; the job shows them
// as their own phase so the Profile page can say so. The job states are unchanged.
export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`ALTER TABLE profiler.jobs DROP CONSTRAINT jobs_phase_check,
    ADD CONSTRAINT jobs_phase_check CHECK (phase IN ('queued','listing','profiling','relationships','describing','done'))`);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`UPDATE profiler.jobs SET phase='relationships' WHERE phase='describing'`);
  pgm.sql(`ALTER TABLE profiler.jobs DROP CONSTRAINT jobs_phase_check,
    ADD CONSTRAINT jobs_phase_check CHECK (phase IN ('queued','listing','profiling','relationships','done'))`);
}
