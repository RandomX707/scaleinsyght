import { withTenant, type Pool } from '@scaleinsyght/db';
import { CROSS_SOURCE_HARD_LIMITS, RELEASE_ONE_CROSS_SOURCE_LIMITS, type CrossSourceLimits } from './cross-source.js';

export function resolveCrossSourceLimits(value: unknown): CrossSourceLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_cross_source_limits');
  const keys = Object.keys(CROSS_SOURCE_HARD_LIMITS) as Array<keyof CrossSourceLimits>;
  const limits = { ...RELEASE_ONE_CROSS_SOURCE_LIMITS };
  for (const [key, raw] of Object.entries(value)) {
    const field = keys.find(item => item === key);
    if (!field || typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > CROSS_SOURCE_HARD_LIMITS[field]) {
      throw new Error('invalid_cross_source_limits');
    }
    limits[field] = raw;
  }
  return limits;
}

export async function readCrossSourceLimits(pool: Pool, tenantId: string): Promise<CrossSourceLimits> {
  return withTenant(pool, tenantId, async client => {
    const { rows } = await client.query<{ cross_source_join_limits: unknown }>(
      'SELECT cross_source_join_limits FROM core.tenants WHERE tenant_id=$1', [tenantId],
    );
    if (!rows[0]) throw new Error('tenant_not_found');
    return resolveCrossSourceLimits(rows[0].cross_source_join_limits);
  });
}
