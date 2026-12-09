# v1 security checks (readiness item B10, 9 Dec 2026)

Status: checked on `main` plus the B10 pull request. Re-run before each release: `pnpm audit`, `pnpm licenses list`.

## Dependency advisories (`pnpm audit`)

Before: 3 critical, 6 high, 10 moderate, 1 low. After: **0 critical, 0 high**, 8 moderate, 1 low.

Fixed with `overrides` in `pnpm-workspace.yaml`, each moving to the advisory's first patched version:

| Package | Was | Now | Reached through | Advisory |
|---|---|---|---|---|
| tinypool | 1.1.1 | 2.x | vitest (tests only) | Prototype pollution to code execution (critical, 2) |
| cross-spawn | 7.0.6 | 7.1.2 | eslint (tooling only) | Command injection on Windows (critical, high ×2) |
| unzipper | 0.10.14 | 0.12.5 | exceljs (Excel uploads, **runtime**) | Zip Slip arbitrary file write (high) |
| image-size | 1.2.1 | 2.x | pptxgenjs (PowerPoint export, **runtime**) | Denial of service in JXL, HEIF and ICNS parsers (high ×2) |
| basic-ftp | 5.3.1 | 6.2.6 | Databricks driver proxy support (**runtime**) | Quadratic CPU denial of service (high) |

The unit, contract and integration suites, and the export and upload walkthroughs, pass on the patched versions.

Left, with reasons (none are reachable from user input in v1):

| Package | Severity | Why not fixed now |
|---|---|---|
| vitest, @vitest/mocker 3.2.7 | moderate ×3 | Test runner only, never deployed; the fix is vitest 4, a major upgrade of the whole test setup. After v1 |
| uuid 8.3.2 (via exceljs) | moderate | Only v3, v5 and v6 with a caller-supplied buffer; exceljs uses v4 |
| glob, minimatch (via node-pg-migrate) | moderate ×4 | Patterns are our own migration folder, never user input; fixes are major versions node-pg-migrate does not accept |
| minimatch (via typescript-eslint) | low | Lint tooling only |

## Licences (`pnpm licenses list`, Python services)

All permissive: MIT 312, ISC 23, Apache-2.0 21, BSD-3-Clause 9, BlueOak-1.0.0 7, BSD-2-Clause 7, Python-2.0 1, 0BSD 1,
MIT AND Zlib 1. `jszip` is offered as MIT **or** GPL-3.0; we use it under MIT. Python: fastapi, sqlglot, pydantic, anyio, h11
(MIT); uvicorn, starlette, click (BSD-3-Clause); dbt-core, dbt-postgres (Apache-2.0). No copyleft, no unknown licences.

## Containers run as non-root

Held by `tests/unit/containers-run-as-non-root.test.ts`.

- api, worker, web, customer-gateway, db-setup, db-migrate: our image, `USER node`.
- sqlparse: `USER 10001:10001`.
- db-backup: now `user: postgres` (it ran as root; pg_dump writes to stdout and needs nothing local).
- postgres: the official entrypoint starts as root only to fix data-directory ownership, then runs the server as `postgres`.
- **caddy: still root. Not fixed in v1.** It binds ports 80 and 443, and the certificates already on the server's
  `caddy_data` volume are root-owned. The fix is a Caddy stage that runs as an unprivileged user, plus a one-time
  `chown` of the existing volumes during the update. That is a server-side step, so it is left for an update the
  administrator runs deliberately. Caddy is the only public entry point and runs the official image unchanged.

## Errors shown to users

An unexpected failure used to answer 500 with Fastify's default body, which carried the error's own message. For a
database failure that was the driver's text: the isolation sweep (B6) saw `invalid input syntax for type uuid`. It now
answers `{"error":"internal_error","message":"Something went wrong on our side. …"}`, and the detail goes to the server
log as one JSON line. Client errors (4xx) are unchanged. Held by
`tests/contracts/c1_internal_errors_are_never_shown_to_users.test.ts`, which failed before the fix.

## Health endpoints

- api `/api/health`: `{"status":"ok"}` only, with no `server` or `x-powered-by` header (tested).
- worker `/health`: `{"status":"ok"}`; sqlparse `/health`: `{"status":"ok"}`; web `/healthz`: `ok`.
- None reports versions, hosts, database state or configuration. The sqlparse service's generated schema page
  (`/openapi.json`) is now off as well; it was never published through Caddy.
