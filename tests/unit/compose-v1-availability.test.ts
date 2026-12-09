// v1 readiness A5 (decision 97): the deployment as shipped offers only what is Real in docs/gap-audit.md. Joining across
// source groups stays off, and no not-yet-available feature is enabled.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

const { load } = createRequire(import.meta.url)('js-yaml') as { load: (text: string) => unknown };
const compose = load(readFileSync('compose.yaml', 'utf8')) as { services: Record<string, { environment?: Record<string, string> }> };

it('compose_v1_keeps_cross_source_joins_off_and_enables_nothing_not_yet_available', () => {
  for (const [name, service] of Object.entries(compose.services)) {
    const env = service.environment ?? {};
    if ('CROSS_SOURCE_JOIN_ENABLED' in env) expect(env.CROSS_SOURCE_JOIN_ENABLED, name).toBe('${CROSS_SOURCE_JOIN_ENABLED:-false}');
    expect(env, name).not.toHaveProperty('SI_ENABLE_NOT_YET_AVAILABLE');
  }
  expect(compose.services.api!.environment).toHaveProperty('CROSS_SOURCE_JOIN_ENABLED');
});
