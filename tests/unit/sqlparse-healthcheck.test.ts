import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// v1 readiness B10 (9 Dec 2026). The parser's generated schema page is off (openapi_url=None), and its Compose
// healthcheck fetched that page, so the container never became healthy (CI on #193). The healthcheck must fetch a
// path the service serves.
it('sqlparse_healthcheck_fetches_a_path_the_service_serves', () => {
  const compose = readFileSync(new URL('../../compose.yaml', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../../services/sqlparse/app.py', import.meta.url), 'utf8');
  const block = compose.split(/^ {2}sqlparse:\n/m)[1]!.split(/^ {2}\S/m)[0]!;
  const path = /urlopen\('http:\/\/127\.0\.0\.1:8011(\/[\w./-]*)'/.exec(block)?.[1];
  expect(path).toBeDefined();
  const served = [...app.matchAll(/@app\.get\("([^"]+)"\)/g)].map((match) => match[1]);
  if (/openapi_url=None/.test(app)) expect(path).not.toBe('/openapi.json');
  expect(served).toContain(path);
});
