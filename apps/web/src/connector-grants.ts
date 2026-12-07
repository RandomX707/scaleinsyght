/**
 * K42 (7 Dec 2026): the grants each connector type's read-only login needs, as copyable SQL. Read access lets
 * Scale Insyght profile objects. On SQL Server, Snowflake and Databricks the catalog also hides every object the login
 * holds no privilege on, so a metadata-only grant is needed for those objects to be listed (by name and type, never
 * read). PostgreSQL lists every object from its system catalog, so it needs no metadata grant. Names the person has
 * typed fill the placeholders; nothing here is sent anywhere.
 */
export type GrantsType = 'postgres' | 'sql_server' | 'snowflake' | 'databricks';
export type GrantsNames = { database?: string; schema?: string; login?: string; role?: string; warehouse?: string; catalog?: string };
export type ConnectorGrants = { read: string; metadata: string | null; metadataNote: string; hidesUnreadable: boolean };

const or = (value: string | undefined, placeholder: string) => value?.trim() || placeholder;
/** A SQL identifier the person typed, quoted; a placeholder stays as typed in angle brackets. */
const quoteDouble = (value: string | undefined, placeholder: string) => value?.trim() ? `"${value.trim().replaceAll('"', '""')}"` : placeholder;
const quoteBracket = (value: string | undefined, placeholder: string) => value?.trim() ? `[${value.trim().replaceAll(']', ']]')}]` : placeholder;
const quoteBacktick = (value: string | undefined, placeholder: string) => value?.trim() ? `\`${value.trim().replaceAll('`', '``')}\`` : placeholder;

export function connectorGrants(type: GrantsType, names: GrantsNames = {}): ConnectorGrants {
  switch (type) {
    case 'postgres': {
      const db = quoteDouble(names.database, '<database>'); const login = quoteDouble(names.login, '<login>'); const schema = quoteDouble(names.schema, '<schema>');
      return {
        read: [`GRANT CONNECT ON DATABASE ${db} TO ${login};`, `GRANT USAGE ON SCHEMA ${schema} TO ${login};`, `GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${login};`,
          `-- Tables created later by <owner> are readable too:`, `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> IN SCHEMA ${schema} GRANT SELECT ON TABLES TO ${login};`].join('\n'),
        metadata: null,
        metadataNote: 'PostgreSQL lists every table and view from its system catalog, including those this login cannot read; they are counted as not accessible until access is granted.',
        hidesUnreadable: false,
      };
    }
    case 'sql_server': {
      const login = quoteBracket(names.login, '<login>');
      return {
        read: [`USE ${quoteBracket(names.database, '<database>')};`, `CREATE USER ${login} FOR LOGIN ${login};`, `ALTER ROLE db_datareader ADD MEMBER ${login};`].join('\n'),
        metadata: `GRANT VIEW DEFINITION TO ${login};`,
        metadataNote: 'SQL Server shows a login only the objects it has a permission on. VIEW DEFINITION lets it list the rest by name and read their definitions, without reading any rows.',
        hidesUnreadable: true,
      };
    }
    case 'snowflake': {
      const role = or(names.role, '<role>'); const db = or(names.database, '<database>');
      return {
        read: [`GRANT USAGE ON WAREHOUSE ${or(names.warehouse, '<warehouse>')} TO ROLE ${role};`, `GRANT USAGE ON DATABASE ${db} TO ROLE ${role};`, `GRANT USAGE ON ALL SCHEMAS IN DATABASE ${db} TO ROLE ${role};`,
          `GRANT SELECT ON ALL TABLES IN DATABASE ${db} TO ROLE ${role};`, `GRANT SELECT ON ALL VIEWS IN DATABASE ${db} TO ROLE ${role};`,
          `GRANT SELECT ON FUTURE TABLES IN DATABASE ${db} TO ROLE ${role};`, `GRANT SELECT ON FUTURE VIEWS IN DATABASE ${db} TO ROLE ${role};`].join('\n'),
        metadata: [`GRANT REFERENCES ON ALL TABLES IN DATABASE ${db} TO ROLE ${role};`, `GRANT REFERENCES ON ALL VIEWS IN DATABASE ${db} TO ROLE ${role};`,
          `GRANT REFERENCES ON FUTURE TABLES IN DATABASE ${db} TO ROLE ${role};`, `GRANT REFERENCES ON FUTURE VIEWS IN DATABASE ${db} TO ROLE ${role};`].join('\n'),
        metadataNote: 'Snowflake shows a role only the objects it has a privilege on. REFERENCES lets it list the rest by name and see their columns, without reading any rows.',
        hidesUnreadable: true,
      };
    }
    case 'databricks': {
      const catalog = quoteBacktick(names.catalog, '<catalog>'); const principal = quoteBacktick(names.login, '<principal>');
      return {
        read: [`GRANT USE CATALOG ON CATALOG ${catalog} TO ${principal};`, `GRANT USE SCHEMA ON CATALOG ${catalog} TO ${principal};`, `GRANT SELECT ON CATALOG ${catalog} TO ${principal};`].join('\n'),
        metadata: `GRANT BROWSE ON CATALOG ${catalog} TO ${principal};`,
        metadataNote: 'Unity Catalog shows a principal only the objects it has a privilege on. BROWSE lets it list the rest by name, without reading any rows.',
        hidesUnreadable: true,
      };
    }
  }
}

/** The Profile page's line for a connector type whose catalog hides objects this login cannot read. */
export function hiddenObjectsNote(type: string): string | null {
  const grant: Record<string, string> = { sql_server: 'VIEW DEFINITION', snowflake: 'REFERENCES', databricks: 'BROWSE' };
  return grant[type] ? `Objects this login can't see aren't listed; grant ${grant[type]} to include them.` : null;
}
