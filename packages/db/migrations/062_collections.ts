import type { MigrationBuilder } from 'node-pg-migrate';

export function up(pgm: MigrationBuilder): void {
  pgm.sql(`
    ALTER TABLE core.tenants ADD COLUMN collections_initialized boolean NOT NULL DEFAULT false;
    CREATE TABLE core.collections (
      tenant_id text NOT NULL REFERENCES core.tenants(tenant_id),
      collection_id uuid NOT NULL DEFAULT gen_random_uuid(),
      name text NOT NULL CHECK (length(btrim(name)) > 0),
      PRIMARY KEY (tenant_id, collection_id)
    );
    CREATE TABLE core.collection_memberships (
      tenant_id text NOT NULL,
      collection_id uuid NOT NULL,
      connection_id uuid NOT NULL,
      PRIMARY KEY (tenant_id, collection_id, connection_id),
      FOREIGN KEY (tenant_id, collection_id) REFERENCES core.collections ON DELETE CASCADE,
      FOREIGN KEY (tenant_id, connection_id) REFERENCES registry.connections ON DELETE CASCADE
    );
    CREATE INDEX collection_memberships_connection ON core.collection_memberships (tenant_id, connection_id);
    ALTER TABLE core.collections ENABLE ROW LEVEL SECURITY;
    ALTER TABLE core.collections FORCE ROW LEVEL SECURITY;
    ALTER TABLE core.collection_memberships ENABLE ROW LEVEL SECURITY;
    ALTER TABLE core.collection_memberships FORCE ROW LEVEL SECURITY;
    CREATE POLICY tenant_isolation ON core.collections
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));
    CREATE POLICY tenant_isolation ON core.collection_memberships
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), ''))
      WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), ''));
    REVOKE ALL ON core.collections, core.collection_memberships FROM si_worker;
  `);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(`
    DROP TABLE core.collection_memberships, core.collections;
    ALTER TABLE core.tenants DROP COLUMN collections_initialized;
  `);
}
