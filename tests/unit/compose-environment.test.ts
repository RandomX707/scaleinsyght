// The v1 deployment (docs/deploy/ec2.md) runs compose.yaml as it is. CI could only prove its containers start healthy; this
// proves each of the api and the worker is given every setting its code reads, except the few left to the code's own
// defaults below (each with its reason), and that no setting the code reads with `??` is passed blank (a blank string
// is not missing to `??`: DISCOVERY_LEASE_MS="" would become a 0 ms lease).
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const { load } = createRequire(import.meta.url)('js-yaml') as { load: (text: string) => unknown };
type Service = { environment?: Record<string, string>; volumes?: string[]; depends_on?: Record<string, unknown>; ports?: string[] };
const compose = load(readFileSync('compose.yaml', 'utf8')) as { services: Record<string, Service>; volumes: Record<string, unknown> };

/** Read by the code but deliberately not set by the deployment. */
const LEFT_TO_DEFAULTS: Record<string, string> = {
  API_PORT: 'the api listens on 3000, its default and the port the healthcheck and web use',
  WORKER_HEALTH_PORT: 'the worker health endpoint stays on 3001, its default and the port its healthcheck uses',
  LANG: 'the image locale', PATH: 'the image path', NODE_ENV: 'not used to switch behaviour; SI_DEPLOYMENT marks a deployment',
  SI_ENABLE_NOT_YET_AVAILABLE: 'decision 97: unset in v1, so Snowflake, Databricks and SSO setup stay "Not available yet" until verified',
  CI: 'set only by CI', GITHUB_ACTIONS: 'set only by CI', LIVE_MODEL_TEST: 'local opt-in for one live model test, never in a deployment',
  SPEND_LABEL: 'local spend tally only (never written when SI_DEPLOYMENT=true)', SPEND_TALLY_FILE: 'local spend tally only (never written when SI_DEPLOYMENT=true)',
  MODEL_REPLAY_DIR: 'replay recordings are read from the image default path', MODEL_REPLAY_MISSES_DIR: 'local replay debugging only', MODEL_REPLAY_MISSES_FILE: 'local replay debugging only',
  MODEL_REQUEST_TIMEOUT_MS: 'the 60 s default', SQLPARSE_TIMEOUT_MS: 'the 15 s default', DISCOVERY_LEASE_MS: 'the 120 s default',
  SOURCE_QUERY_TIMEOUT_MS: 'the connector defaults', SOURCE_CONNECT_TIMEOUT_MS: 'the connector defaults', SOURCE_PROFILE_QUERY_TIMEOUT_MS: 'the connector defaults', SOURCE_ANALYTIC_QUERY_TIMEOUT_MS: 'the connector defaults',
};
/** The operational roles' settings (decision 74: dev and test only, never in a deployment), as their module reads them. */
const OPERATIONAL = 'packages/db/src/operational-roles.ts';
/** Read through a helper by name, so not found by the scan below. */
const READ_BY_NAME: Record<'api' | 'worker', string[]> = { api: ['DATABASE_URL'], worker: ['DATABASE_URL_WORKER'] };

const packageDirs = Object.fromEntries(readdirSync('packages').flatMap((dir) => {
  try { return [[(JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8')) as { name: string }).name, `packages/${dir}`]]; } catch { return []; }
}));
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = `${dir}/${entry.name}`;
  return entry.isDirectory() ? sources(path) : /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [path] : [];
});
/** Every source file of an app and of the workspace packages it depends on, directly or not. */
function appSources(app: string): string[] {
  const seen = new Set([app]); const queue = [app];
  while (queue.length) {
    const dir = queue.shift()!;
    const deps = Object.keys((JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {});
    for (const name of deps) { const next = packageDirs[name]; if (next && !seen.has(next)) { seen.add(next); queue.push(next); } }
  }
  return [...seen].flatMap((dir) => sources(`${dir}/src`));
}
function settingsRead(app: string | string[]): { all: Set<string>; nullish: Set<string> } {
  const all = new Set<string>(); const nullish = new Set<string>();
  for (const file of Array.isArray(app) ? app : appSources(app)) {
    const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    for (const match of text.matchAll(/(?:process\.)?env\.([A-Z][A-Z0-9_]+)|process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]|'(SOURCE_[A-Z_]+_MS)'/g)) all.add((match[1] ?? match[2] ?? match[3])!);
    for (const match of text.matchAll(/env\.([A-Z][A-Z0-9_]+)\s*\?\?/g)) nullish.add(match[1]!);
  }
  return { all, nullish };
}

describe('compose.yaml gives the api and the worker every setting they read', () => {
  for (const service of ['api', 'worker'] as const) {
    it(`compose_${service}_is_given_every_setting_its_code_reads`, () => {
      const { all, nullish } = settingsRead(`apps/${service}`);
      const environment = compose.services[service]!.environment ?? {};
      const operational = settingsRead([OPERATIONAL]).all;
      const needed = [...new Set([...all, ...READ_BY_NAME[service]])].filter((name) => !(name in LEFT_TO_DEFAULTS) && !operational.has(name)).sort();
      expect(needed.filter((name) => !(name in environment))).toEqual([]);
      // The operational roles are never given to a deployment's api or worker.
      expect(Object.keys(environment).filter((name) => operational.has(name))).toEqual([]);
      // A setting read with `??` is never passed as a blank default.
      expect(Object.entries(environment).filter(([name, value]) => nullish.has(name) && /:-\}$/.test(String(value))).map(([name]) => name)).toEqual([]);
      // Every exemption is still read by some app, so the list cannot hide a removed setting.
      expect(Object.keys(LEFT_TO_DEFAULTS).filter((name) => !settingsRead('apps/api').all.has(name) && !settingsRead('apps/worker').all.has(name))).toEqual([]);
    });
  }

  it('compose_v1_values_are_the_deployment_ones', () => {
    const { api, worker, caddy, web } = compose.services as Record<string, Service>;
    for (const service of [api!, worker!]) {
      expect(service.environment!.SQLPARSE_URL).toBe('http://sqlparse:8011');
      expect(service.environment!.ARTIFACT_VOLUME_PATH).toBe('/app/.local/artifacts');
      expect(service.volumes).toContain('artifact_data:/app/.local/artifacts');
      expect(service.environment!.SI_DEPLOYMENT).toBe('true');
      expect(Object.keys(service.depends_on ?? {})).toContain('sqlparse');
    }
    expect(api!.environment!.PUBLIC_APP_URL).toBe('https://${SI_DOMAIN:?Set SI_DOMAIN in the deployment environment}');
    expect(api!.environment!.CROSS_SOURCE_JOIN_ENABLED).toBe('${CROSS_SOURCE_JOIN_ENABLED:-false}');
    expect(api!.environment!.SESSION_COOKIE_SECURE).toBe('true');
    // Only Caddy listens publicly; everything else is on loopback or the compose network.
    expect(caddy!.ports).toEqual(['80:80', '443:443']);
    for (const [name, service] of Object.entries(compose.services)) if (name !== 'caddy') for (const port of service.ports ?? []) expect(port, name).toMatch(/^127\.0\.0\.1:/);
    expect(Object.keys(caddy!.depends_on ?? {})).toEqual(['web']);
    expect(web).toBeDefined();
    expect(readFileSync('deploy/Caddyfile', 'utf8')).toMatch(/\{\$SI_DOMAIN\} \{[\s\S]*reverse_proxy web:4173/);
  });
});
