# Grants for read-only connector logins

Scale Insyght only reads. Each connector's login needs **read access** to profile objects. On SQL Server, Snowflake and
Databricks it also needs a **metadata-only grant**: their catalogs hide every object the login has no privilege on, so
without it those objects are neither listed nor counted as not accessible (K42). The same SQL, with the names typed in
the form filled in, is shown in the add-connector form ("Grants this login needs") and in the Manage panel.

| Type | Read access | Metadata-only grant (lists objects without reading rows) |
|---|---|---|
| PostgreSQL | `GRANT CONNECT ON DATABASE <database>`, `GRANT USAGE ON SCHEMA <schema>`, `GRANT SELECT ON ALL TABLES IN SCHEMA <schema>`, and `ALTER DEFAULT PRIVILEGES FOR ROLE <owner> … GRANT SELECT ON TABLES` for tables created later | None: every table and view is listed from the system catalog; unreadable ones count as not accessible (#150) |
| SQL Server | `CREATE USER <login> FOR LOGIN <login>`, `ALTER ROLE db_datareader ADD MEMBER <login>` | `GRANT VIEW DEFINITION TO <login>` |
| Snowflake | `USAGE` on the warehouse, database and its schemas; `SELECT` on all and future tables and views | `REFERENCES` on all and future tables and views |
| Databricks (Unity Catalog) | `USE CATALOG`, `USE SCHEMA`, `SELECT` on the catalog | `BROWSE` on the catalog |

Source of truth for the UI text: `apps/web/src/connector-grants.ts` (tested in `tests/unit/connector-grants.test.ts`).
