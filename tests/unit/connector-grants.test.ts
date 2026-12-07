import { expect, it } from 'vitest';
import { connectorGrants, hiddenObjectsNote } from '../../apps/web/src/connector-grants.js';

it('gives each connector type its read grants and, where its catalog hides unreadable objects, a metadata-only grant (K42)', () => {
  expect(connectorGrants('postgres', { database: 'shop', login: 'reader', schema: 'public' })).toMatchObject({ metadata: null, hidesUnreadable: false });
  expect(connectorGrants('postgres', { database: 'shop', login: 'reader', schema: 'public' }).read).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA "public" TO "reader";');
  expect(connectorGrants('sql_server', { database: 'Lumen', login: 'svc reader' })).toMatchObject({ metadata: 'GRANT VIEW DEFINITION TO [svc reader];', hidesUnreadable: true });
  const snowflake = connectorGrants('snowflake', { database: 'HARBOR', role: 'READER_ROLE', warehouse: 'ANALYTICS_WH' });
  expect(snowflake.read).toContain('GRANT USAGE ON WAREHOUSE ANALYTICS_WH TO ROLE READER_ROLE;');
  expect(snowflake.metadata).toContain('GRANT REFERENCES ON ALL TABLES IN DATABASE HARBOR TO ROLE READER_ROLE;');
  expect(connectorGrants('databricks', { catalog: 'main' }).metadata).toBe('GRANT BROWSE ON CATALOG `main` TO <principal>;');
  // Untyped names stay as placeholders; quoting escapes what the person typed.
  expect(connectorGrants('sql_server').read).toContain('CREATE USER <login> FOR LOGIN <login>;');
  expect(connectorGrants('postgres', { login: 'odd"name' }).read).toContain('TO "odd""name";');
});

it('says on the Profile page which grant would list hidden objects, only for types whose catalog hides them', () => {
  expect(hiddenObjectsNote('snowflake')).toBe("Objects this login can't see aren't listed; grant REFERENCES to include them.");
  expect(hiddenObjectsNote('sql_server')).toContain('VIEW DEFINITION');
  expect(hiddenObjectsNote('databricks')).toContain('BROWSE');
  expect(hiddenObjectsNote('postgres')).toBeNull();
  expect(hiddenObjectsNote('excel')).toBeNull();
});
