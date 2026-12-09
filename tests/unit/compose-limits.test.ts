// v1 readiness A4 (9 Dec 2026): on the one v1 instance (docs/deploy/ec2.md: 4 vCPU, 16 GB), no container may fill the
// disk with logs or take memory PostgreSQL needs. Every service rotates its logs (json-file, 50 MB x 5) and has a memory
// limit; the services that always run leave at least 4 GB for the system and the page cache; the worker (profiling,
// DuckDB) is capped below PostgreSQL; and the runbook's table states the same sizes as compose.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { load } = createRequire(import.meta.url)('js-yaml') as { load: (text: string) => unknown };
type Service = { profiles?: string[]; mem_limit?: string; logging?: { driver?: string; options?: Record<string, string> } };
const compose = load(readFileSync('compose.yaml', 'utf8')) as { services: Record<string, Service> };
const runbook = readFileSync('docs/deploy/ec2.md', 'utf8');
const INSTANCE_GB = 16; const SYSTEM_RESERVE_GB = 4;
const ONE_SHOT = new Set(['db-setup', 'db-migrate', 'db-backup']);

function gigabytes(limit: string | undefined): number {
  const match = /^(\d+(?:\.\d+)?)([mg])$/i.exec(limit ?? '');
  if (!match) throw new Error(`memory limit "${limit}" is not in the form 512m or 4g`);
  return Number(match[1]) / (match[2]!.toLowerCase() === 'g' ? 1 : 1024);
}

describe('compose log and memory limits', () => {
  it('compose_every_service_rotates_its_logs_at_50_mb_times_5', () => {
    for (const [name, service] of Object.entries(compose.services)) {
      expect(service.logging, name).toEqual({ driver: 'json-file', options: { 'max-size': '50m', 'max-file': '5' } });
    }
  });

  it('compose_every_service_has_a_memory_limit_and_the_always_running_ones_leave_4_gb', () => {
    for (const [name, service] of Object.entries(compose.services)) expect(gigabytes(service.mem_limit), name).toBeGreaterThan(0);
    const always = Object.entries(compose.services).filter(([name, service]) => !service.profiles?.length && !ONE_SHOT.has(name));
    expect(always.map(([name]) => name).sort()).toEqual(['api', 'caddy', 'postgres', 'sqlparse', 'web', 'worker']);
    const total = always.reduce((sum, [, service]) => sum + gigabytes(service.mem_limit), 0);
    // A one-shot job (setup, migration, nightly backup) runs beside them, so the largest one counts too.
    const oneShot = Math.max(...[...ONE_SHOT].map((name) => gigabytes(compose.services[name]!.mem_limit)));
    expect(total + oneShot).toBeLessThanOrEqual(INSTANCE_GB - SYSTEM_RESERVE_GB);
    expect(gigabytes(compose.services.worker!.mem_limit)).toBeLessThan(gigabytes(compose.services.postgres!.mem_limit));
  });

  it('compose_runbook_states_the_same_memory_limits', () => {
    for (const [name, service] of Object.entries(compose.services)) {
      const row = runbook.split('\n').find((line) => line.startsWith(`| \`${name}\` |`));
      expect(row, `runbook row for ${name}`).toBeDefined();
      expect(row!.split('|')[2]!.trim(), name).toBe(service.mem_limit);
    }
  });
});
