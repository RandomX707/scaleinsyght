import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// v1 readiness B10 (9 Dec 2026). Every container's main process runs as a non-root user, except where
// docs/security/v1-audit.md records why not. Our images end on a non-root USER and no stage switches back to root;
// a service built from a public image either sets `user:` or is a recorded exception.
const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const RECORDED_EXCEPTIONS: Record<string, string> = {
  postgres: 'the image entrypoint starts as root only to fix data-directory ownership, then runs the server as postgres',
  caddy: 'binds 80 and 443 and owns existing certificate volumes; moving it needs a volume chown on the server (v1-audit.md)',
};

it('our_images_end_on_a_non_root_user_and_no_stage_returns_to_root', () => {
  for (const file of ['Dockerfile', 'services/sqlparse/Dockerfile']) {
    const users = [...read(file).matchAll(/^USER\s+(\S+)/gm)].map((match) => match[1]);
    expect(users.length, file).toBeGreaterThan(0);
    for (const user of users) expect(user, file).not.toMatch(/^(root|0)(:|$)/);
  }
});

it('services_on_public_images_set_a_user_or_are_recorded_exceptions', () => {
  const compose = read('compose.yaml');
  const services = compose.split(/^services:\n/m)[1]!.split(/^\S/m)[0]!.split(/^ {2}(?=[a-z][\w-]*:\n)/m).filter(Boolean);
  const unexplained: string[] = [];
  for (const block of services) {
    const name = block.split(':')[0]!;
    if (!/^\s+image:/m.test(block)) continue; // built from our Dockerfiles, checked above
    if (/^\s+user:\s*(?!["']?(root|0)\b)\S+/m.test(block)) continue;
    if (!RECORDED_EXCEPTIONS[name]) unexplained.push(name);
  }
  expect(unexplained).toEqual([]);
  expect(read('docs/security/v1-audit.md')).toMatch(/caddy/i);
});
