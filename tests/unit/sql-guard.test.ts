/**
 * Provenance (CLAUDE.md non-negotiable 2, decision 72): ported from RandomX707/INSYGHT backend/tests/agents/sqlGuard.test.js,
 * main at 56669ee, on 30 Nov 2026. The test bodies are unchanged; only the runner is Vitest's (`test`), with the
 * source's own assert helper kept so each check reads as it did (its unused assertEqual is dropped).
 */
import { test } from 'vitest';
import { guardSql } from '@scaleinsyght/sql-guard';

function assert(condition: unknown, msg?: string): asserts condition {
  if (!condition) throw new Error(msg || 'Assertion failed');
}


// ── BLOCK bad statements ──────────────────────────────────────────────────────


test('blocks INSERT', () => {
    const r = guardSql("INSERT INTO users VALUES (1, 'x')");
    assert(!r.safe, 'Should not be safe');
    assert(r.error.includes('INSERT'), `Error should mention INSERT, got: ${r.error}`);
});

test('blocks DROP TABLE', () => {
    const r = guardSql('DROP TABLE users');
    assert(!r.safe, 'Should not be safe');
});

test('blocks UPDATE', () => {
    const r = guardSql('UPDATE users SET name = "x" WHERE id = 1');
    assert(!r.safe, 'Should not be safe');
});

test('blocks DELETE', () => {
    const r = guardSql('DELETE FROM users WHERE id = 1');
    assert(!r.safe, 'Should not be safe');
});

test('blocks CREATE TABLE', () => {
    const r = guardSql('CREATE TABLE foo (id INT)');
    assert(!r.safe, 'Should not be safe');
});

test('blocks multiple statements via semicolon', () => {
    const r = guardSql('SELECT 1; DROP TABLE users');
    assert(!r.safe, 'Should not be safe');
});

test('blocks empty input', () => {
    const r = guardSql('');
    assert(!r.safe, 'Should not be safe');
});

test('blocks null input', () => {
    const r = guardSql(null);
    assert(!r.safe, 'Should not be safe');
});

// ── ALLOW valid SELECTs ───────────────────────────────────────────────────────


test('allows simple SELECT', () => {
    const r = guardSql('SELECT id, name FROM orders');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
    assert(r.sql.includes('SELECT'), 'SQL should contain SELECT');
});

test('allows SELECT with WHERE', () => {
    const r = guardSql('SELECT * FROM orders WHERE status = "active"');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
});

test('allows SELECT with JOIN', () => {
    const r = guardSql('SELECT o.id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
});

test('strips trailing semicolons', () => {
    const r = guardSql('SELECT 1;;;');
    assert(r.safe, `Should strip trailing semicolons. Error: ${r.error}`);
});

// ── LIMIT injection ───────────────────────────────────────────────────────────


test('injects LIMIT 50 when no LIMIT present', () => {
    const r = guardSql('SELECT id FROM orders');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
    assert(/LIMIT\s+50/i.test(r.sql), `Expected LIMIT 50, got: ${r.sql}`);
});

test('keeps LIMIT when already below cap', () => {
    const r = guardSql('SELECT id FROM orders LIMIT 50');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
    assert(/LIMIT/i.test(r.sql), 'SQL should have LIMIT');
});

test('clamps LIMIT when above 5000', () => {
    const r = guardSql('SELECT id FROM orders LIMIT 99999');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
    assert(!/99999/.test(r.sql), `Limit 99999 should be clamped. Got: ${r.sql}`);
    assert(/LIMIT\s+5000/i.test(r.sql), `Expected LIMIT 5000, got: ${r.sql}`);
});

// ── Table authorization ───────────────────────────────────────────────────────


test('allows authorized table (fully qualified)', () => {
    const r = guardSql('SELECT * FROM mydb.orders', ['mydb.orders']);
    assert(r.safe, `Should be safe. Error: ${r.error}`);
});

test('blocks unauthorized table when allowedTables provided', () => {
    const r = guardSql('SELECT * FROM mydb.orders', ['mydb.customers']);
    assert(!r.safe, 'Should not be safe - orders not in allowed list');
    assert(r.error.includes('orders'), `Error should name the table: ${r.error}`);
});

// ── Postgres dialect ──────────────────────────────────────────────────────────


test('allows valid postgres SELECT', () => {
    const r = guardSql('SELECT id FROM public.users', [], 'postgres');
    assert(r.safe, `Should be safe. Error: ${r.error}`);
});

test('governed postgres requires an explicit allowlist', () => {
    const r = guardSql('SELECT count(*) FROM mart.summary', [], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'Missing allowlist must fail closed');
});

test('governed postgres allows an approved aggregate view', () => {
    const r = guardSql('SELECT count(*) FROM mart.summary', ['mart.summary'], 'postgres', { requireAllowlist: true, defaultLimit: 100, maxLimit: 100 });
    assert(r.safe, r.error);
});

test('governed postgres allows a read-only CTE over an approved view', () => {
    const r = guardSql('WITH totals AS (SELECT count(*) AS n FROM mart.summary) SELECT n FROM totals', ['mart.summary'], 'postgres', { requireAllowlist: true });
    assert(r.safe, r.error);
});

test('governed postgres blocks an unauthorized nested table', () => {
    const r = guardSql('SELECT * FROM mart.summary WHERE id IN (SELECT person_id FROM cdm.person)', ['mart.summary'], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'Nested patient table must be detected');
    assert(r.error.includes('cdm.person'), r.error);
});

test('governed postgres blocks system catalogs', () => {
    const r = guardSql('SELECT * FROM pg_catalog.pg_user', ['pg_catalog.pg_user'], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'System catalogs must be blocked even if misconfigured');
});

test('governed postgres blocks dangerous functions', () => {
    const r = guardSql("SELECT pg_read_file('/etc/passwd') FROM mart.summary", ['mart.summary'], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'Dangerous functions must be blocked');
});

test('governed postgres blocks unapproved functions', () => {
    const r = guardSql('SELECT current_setting(\'server_version\') FROM mart.summary', ['mart.summary'], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'Unapproved functions must fail closed');
});

test('governed postgres requires an approved object reference', () => {
    const r = guardSql('SELECT current_user', ['mart.summary'], 'postgres', { requireAllowlist: true });
    assert(!r.safe, 'Tableless queries must fail closed');
});

test('governed postgres rejects LIMIT ALL', () => {
    const r = guardSql('SELECT * FROM mart.summary LIMIT ALL', ['mart.summary'], 'postgres', { requireAllowlist: true, maxLimit: 100 });
    assert(!r.safe, 'LIMIT ALL must be rejected');
});

test('governed postgres clamps limit without clamping offset', () => {
    const r = guardSql('SELECT * FROM mart.summary LIMIT 999999 OFFSET 10', ['mart.summary'], 'postgres', { requireAllowlist: true, maxLimit: 100 });
    assert(r.safe, r.error);
    assert(/LIMIT\s+100\s+OFFSET\s+10/i.test(r.sql), r.sql);
});

test('governed postgres rejects excessive offsets', () => {
    const r = guardSql('SELECT * FROM mart.summary LIMIT 10 OFFSET 999999', ['mart.summary'], 'postgres', { requireAllowlist: true, maxLimit: 100 });
    assert(!r.safe, 'Excessive offsets must be bounded');
});

test('governed postgres bounds OFFSET-only queries', () => {
    const r = guardSql('SELECT * FROM mart.summary OFFSET 1', ['mart.summary'], 'postgres', { requireAllowlist: true, defaultLimit: 50, maxLimit: 100 });
    assert(r.safe, r.error);
    assert(/LIMIT\s+50\s+OFFSET\s+1/i.test(r.sql), r.sql);
});

// ── Extended blocklist (COPY, PUT, GET, LIST, REMOVE, UNDROP) ─────────────────


test('blocks COPY', () => {
    const r = guardSql("COPY users TO '/tmp/out.csv'");
    assert(!r.safe, 'COPY should be blocked');
});

test('blocks GET (Snowflake-style)', () => {
    const r = guardSql("GET @stage/file.csv FILE:///tmp/");
    assert(!r.safe, 'GET should be blocked');
});

test('blocks LIST (Snowflake-style)', () => {
    const r = guardSql("LIST @mystage");
    assert(!r.safe, 'LIST should be blocked');
});

test('blocks REMOVE (Snowflake-style)', () => {
    const r = guardSql("REMOVE @mystage/file.csv");
    assert(!r.safe, 'REMOVE should be blocked');
});

// ── Injection pattern detection ───────────────────────────────────────────────


test('blocks stacked drop via semicolon injection pattern', () => {
    const r = guardSql("SELECT 1; DROP TABLE users");
    assert(!r.safe, 'Stacked drop should be blocked');
});

test('blocks INTO OUTFILE', () => {
    const r = guardSql("SELECT * FROM users INTO OUTFILE '/etc/passwd'");
    assert(!r.safe, 'INTO OUTFILE should be blocked');
});

test('blocks LOAD DATA', () => {
    const r = guardSql("LOAD DATA INFILE '/etc/passwd' INTO TABLE users");
    assert(!r.safe, 'LOAD DATA should be blocked');
});

test('blocks SQL comment injection', () => {
    const r = guardSql("SELECT * FROM users -- admin only");
    assert(!r.safe, 'SQL comment injection should be blocked');
});

// ── Schema-level allowlist & multi-part names ─────────────────────────────────

const schemaOpts = { requireAllowlist: true, allowedSchemas: ['sales', 'ref'] };
const guardSchema = (sql, tables = []) => guardSql(sql, tables, 'snowflake', schemaOpts);

test('schema-level: allows any object in an allowed schema (case-insensitive)', () => {
    assert(guardSchema('SELECT * FROM sales.orders').safe);
    assert(guardSchema('SELECT * FROM SALES.NEW_VIEW_ADDED_LATER').safe);
    assert(guardSchema('SELECT * FROM sales.orders o JOIN ref.codes c ON o.c = c.id').safe);
});

test('schema-level: denies other schemas, bare names and system schemas', () => {
    for (const sql of ['SELECT * FROM other.t', 'SELECT * FROM orders', 'SELECT * FROM information_schema.tables']) {
        assert(!guardSchema(sql).safe, sql);
    }
});

test('schema-level: denies a disallowed schema hidden in joins, unions and subqueries', () => {
    for (const sql of [
        'SELECT * FROM sales.a JOIN other.b ON 1=1',
        'SELECT * FROM sales.a UNION SELECT * FROM other.t',
        'SELECT * FROM sales.a WHERE id IN (SELECT id FROM other.t)',
        'SELECT (SELECT max(x) FROM other.t) AS m FROM sales.a',
        'WITH c AS (SELECT * FROM other.t) SELECT * FROM c',
    ]) assert(!guardSchema(sql).safe, sql);
    assert(guardSchema('WITH c AS (SELECT * FROM sales.a) SELECT * FROM c').safe, 'CTE over an allowed schema');
});

test('schema-level: 3-part names never match a schema', () => {
    assert(!guardSchema('SELECT * FROM db.sales.orders').safe, 'db.schema.table');
    assert(!guardSchema('SELECT * FROM sales.hidden.orders').safe, 'allowed first part must not smuggle another schema');
});

test('schema-level: a query that references no object is rejected', () => {
    assert(!guardSchema('SELECT 1').safe);
});

test('schema-level: still SELECT-only', () => {
    assert(!guardSchema('DELETE FROM sales.orders').safe);
    assert(!guardSchema('SELECT 1 FROM sales.a; DROP TABLE sales.a').safe);
});

test('object-level allowlist rejects a 3-part name that shares first and last parts', () => {
    const opts = { requireAllowlist: true };
    assert(guardSql('SELECT * FROM sales.orders', ['sales.orders'], 'snowflake', opts).safe);
    assert(!guardSql('SELECT * FROM sales.other_schema.orders', ['sales.orders'], 'snowflake', opts).safe);
});

test('requireAllowlist with neither tables nor schemas is still refused', () => {
    assert(!guardSql('SELECT * FROM sales.orders', [], 'snowflake', { requireAllowlist: true }).safe);
});

test('schema-level option does not loosen the object list when both are given', () => {
    const r = guardSql('SELECT * FROM sales.orders', ['ref.codes'], 'snowflake', { requireAllowlist: true, allowedSchemas: ['ref'] });
    assert(!r.safe, 'sales is in neither list');
    assert(guardSql('SELECT * FROM ref.anything', ['ref.codes'], 'snowflake', { requireAllowlist: true, allowedSchemas: ['ref'] }).safe);
});

// Scale Insyght adaptation (30 Nov 2026, decision 73): `databricks` maps to the Hive dialect, as at INSYGHT main e9279e0.
test('databricks: a backtick-quoted SELECT on an allowed object passes and a write is refused', () => {
    const opts = { requireAllowlist: true, defaultLimit: 100, maxLimit: 100 };
    assert(guardSql('SELECT COUNT(*) AS `value` FROM `sales`.`orders` WHERE `status` = \'open\'', ['sales.orders'], 'databricks', opts).safe);
    assert(!guardSql('SELECT * FROM `sales`.`secret`', ['sales.orders'], 'databricks', opts).safe);
    const write = guardSql('DELETE FROM `sales`.`orders`', ['sales.orders'], 'databricks', opts);
    assert(!write.safe && write.error.includes('DELETE'), 'DELETE is refused by name');
    assert(!guardSql('SELECT 1 FROM `sales`.`orders`; DROP TABLE `sales`.`orders`', ['sales.orders'], 'databricks', opts).safe);
});
