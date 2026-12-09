import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSnowflakeConnector } from '@scaleinsyght/connectors';
import { fakeSnowflake } from '../support/fake-snowflake.js';

// K48 (10 Dec 2026, found on 4284): three notes tables in test_emr_snowflake could not be profiled (Snowflake error
// 100078, SQLSTATE 22000). The sensitivity sample cast each text column to VARCHAR(400); Snowflake refuses a cast to a
// shorter VARCHAR when a value is longer ("String ... is too long and would be truncated") instead of truncating, so any
// table with one value over 400 characters was skipped. The sample now takes the first 400 characters. The fake source
// answers as Snowflake does: a fixed-length cast of a column holding longer text fails with 100078.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const LONG = `Patient tolerated the procedure well. ${'Observation continued. '.repeat(40)}`;
const handler = (sql: string) => {
  if (/^SHOW WAREHOUSES/.test(sql)) return [{ name: 'WH', state: 'STARTED' }];
  if (/FROM INFORMATION_SCHEMA\.TABLES/.test(sql)) return [{ TABLE_SCHEMA: 'SILVER', TABLE_NAME: 'NOTES', TABLE_TYPE: 'BASE TABLE', ROW_COUNT: 2, TABLE_OWNER: 'LOADER', CREATED: new Date('2026-12-04T00:00:00Z') }];
  if (/FROM INFORMATION_SCHEMA\.COLUMNS/.test(sql)) return [
    { TABLE_SCHEMA: 'SILVER', TABLE_NAME: 'NOTES', COLUMN_NAME: 'NOTE_TEXT', DATA_TYPE: 'TEXT', IS_NULLABLE: 'YES', COMMENT: null },
    { TABLE_SCHEMA: 'SILVER', TABLE_NAME: 'NOTES', COLUMN_NAME: 'NOTE_ID', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'NO', COMMENT: null }];
  if (/CAST\("NOTE_TEXT" AS VARCHAR\(\d+\)\)/.test(sql)) return { error: Object.assign(new Error(`String '${LONG.slice(0, 20)}...' is too long and would be truncated`), { code: '100078', sqlState: '22000' }) };
  if (/^SELECT COUNT\(\*\) AS ROW_COUNT/.test(sql)) return [{ ROW_COUNT: 2 }];
  if (/AS "t0"/.test(sql)) return [{ t0: LONG.slice(0, 400) }, { t0: 'Short note' }];
  if (/^SELECT COUNT\(\*\) AS "total"/.test(sql)) return [{ total: 2, n0: 2, d0: 2, n1: 2, d1: 2 }];
  return [];
};

describe('K48 Snowflake samples long text without a fixed-length cast', () => {
  it('c7_snowflake_profiles_a_table_whose_text_is_longer_than_the_sample_length', async () => {
    const sdk = fakeSnowflake(handler);
    const connector = createSnowflakeConnector({ account: 'riverside-analytics', warehouse: 'WH', database: 'DB', role: 'READER', username: 'svc_reader', authMethod: 'key_pair', privateKey, connectTimeoutMs: 2_000, statementTimeoutMs: 2_000, sdk });
    try {
      const discovery = await connector.discover({ mode: 'profile' });
      const profile = await connector.profile(discovery.objects[0]!.assetKey);
      expect(profile.columns.map((column) => column.name).sort()).toEqual(['NOTE_ID', 'NOTE_TEXT']);
      expect(profile.limited ?? false).toBe(false);
      // The sample keeps at most 400 characters of each value, taken by the source.
      expect(sdk.record.statements.some(({ sqlText }) => sqlText.includes('LEFT(CAST("NOTE_TEXT" AS VARCHAR), 400)'))).toBe(true);
    } finally { await connector.close?.(); }
  });
});
