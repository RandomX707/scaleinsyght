/**
 * Errors are shown to people in plain language, never as raw codes such as "connection draft not found" (decision 57).
 * Known codes have their own sentence; anything else gets a general sentence by kind. The code stays on the error for
 * logs and tests.
 */
const COPY: Record<string, string> = {
  // Decision 99: who can ask about a source.
  ask_access_change_not_allowed: 'Only a workspace admin or the person who added this source can change who can ask about it.',
  ask_access_member_unknown: 'One of the people chosen is no longer in this workspace. Close Manage, open it again and choose again.',
  ask_access_not_applicable: 'This connection is read for lineage only, so nobody asks questions about it directly.',
  ask_access_invalid: 'Choose everyone in the workspace, or the people who can ask.',
  // Decision 89 amended: changing a dbt or Tableau connection's warehouse.
  warehouse_required: 'Choose the warehouse to build on.',
  warehouse_unchanged: 'That is the warehouse this connection is already built on.',
  warehouse_changed_meanwhile: "Someone changed this connection's warehouse at the same time. Close Manage and open it again to see which warehouse it is built on.",
  warehouse_not_usable: 'That connection cannot be used as a warehouse here. Choose an active PostgreSQL, SQL Server, Snowflake or Databricks connection.',
  dbt_import_has_no_dependencies: 'This project was imported before its source dependencies were kept. Upload its manifest once with Upload new manifest, then change the warehouse.',
  dbt_manifest_invalid: 'This manifest.json could not be read. Use the file dbt writes to its target folder.',
  dbt_catalog_invalid: 'This catalog.json could not be read. Use the file dbt docs generate writes to its target folder.',
  tableau_workbook_required: 'Choose the Tableau workbook (.twb).',
  tableau_workbook_invalid: 'This file is not a Tableau workbook (.twb) that could be read.',
  connection_not_found: 'This connection no longer exists. Refresh the page and add it again.',
  connection_draft_not_found: 'This connection no longer exists. Refresh the page and add it again.',
  connection_retired: 'This connection was removed. Add it again to profile it.',
  connection_test_failed: 'The connection test failed. Check the host, port, database, user name and password.',
  connector_allowance_exceeded: 'Your plan’s connector allowance is used up. Remove a connector or ask your administrator for more.',
  postgres_connector_role_not_read_only: 'This PostgreSQL login can change data. Use a read-only login.',
  sqlserver_connector_role_not_read_only: 'This SQL Server login can change data. Use a read-only login.',
  postgres_credentials_invalid: 'Some connection details are missing or invalid. Check them and try again.',
  sqlserver_credentials_invalid: 'Some connection details are missing or invalid. Check them and try again.',
  databricks_credentials_invalid: 'Some Databricks details are missing or invalid. Check the server hostname, the HTTP path of a SQL warehouse (/sql/1.0/warehouses/…), the catalog and the token or client credentials.',
  databricks_read_only_unverifiable: 'The grants on this Hive metastore schema could not be read, so read-only access cannot be confirmed. Turn on table access control, or connect through Unity Catalog.',
  databricks_catalog_not_found: 'The Databricks catalog was not found or this principal cannot use it. Check the catalog name.',
  // Connection tests (decision 75): one plain reason per expected failure, and the step for anything unexpected.
  source_login_failed: 'The source refused the sign-in. Check the user name and password or key.',
  source_unreachable: 'Scale Insyght could not reach the source. Check the address, and that this server can reach it on the network (firewall, VPN or allow list).',
  source_timeout: 'The source did not answer in time. Check the address and the network path, then try again.',
  connection_test_failed_connecting: 'The connection test failed while connecting. The cause was logged on the server; tell your administrator if it keeps happening.',
  connection_test_failed_checking_role: 'The connection test failed while checking the role’s privileges. The cause was logged on the server; tell your administrator if it keeps happening.',
  connection_test_failed_reading_catalog: 'The connection test failed while reading the catalog. The cause was logged on the server; tell your administrator if it keeps happening.',
  connection_write_capable_unconfirmed: 'This login can create or change objects. Choose “Connect anyway” to connect it, or use a read-only role.',
  snowflake_password_sign_in_refused: 'Snowflake refused the password sign-in. Check the user name and password; if your account blocks password sign-in for this user, use key pair authentication instead.',
  snowflake_mfa_required: 'This Snowflake user must use multi-factor authentication, which a background connection can’t complete. Use key pair authentication for this user.',
  snowflake_key_pair_refused: 'Snowflake refused the key pair. Check that the public key is set on this user (RSA_PUBLIC_KEY) and that the user name matches.',
  snowflake_key_invalid: 'The private key could not be read. Paste the whole PEM, including its BEGIN and END lines, and check the passphrase.',
  snowflake_credentials_invalid: 'Some Snowflake details are missing or invalid. Check the account identifier, warehouse, database, role and user name.',
  snowflake_account_not_found: 'Snowflake could not find this account. Check the account identifier: orgname-accountname, or the account locator with its region.',
  snowflake_network_policy_refused: 'Snowflake’s network policy does not allow connections from this server. Ask your Snowflake administrator to allow its address.',
  snowflake_role_not_granted: 'The role is not granted to this user, or does not exist. Check the role name, or leave it empty to use the user’s default role.',
  snowflake_warehouse_unavailable: 'The warehouse does not exist, or this role is not allowed to use it. Check the warehouse name and grant USAGE on it to the role.',
  snowflake_database_not_visible: 'This role cannot see the database. Check the database name and grant USAGE on it to the role.',
  snowflake_query_denied: 'The connection test was stopped by the SQL guard. Tell your administrator: this is a fault in Scale Insyght, not in your details.',
  databricks_token_refused: 'Databricks refused the access token. Check that it is complete, not expired, and belongs to this workspace.',
  databricks_client_refused: 'Databricks refused the OAuth client. Check the client ID and secret, and that the service principal belongs to this workspace.',
  databricks_host_not_found: 'The Databricks workspace could not be found. Check the server hostname.',
  databricks_warehouse_not_found: 'No SQL warehouse was found at this HTTP path, or this principal cannot use it. Copy the HTTP path from the warehouse’s Connection details.',
  databricks_query_denied: 'The connection test was stopped by the SQL guard. Tell your administrator: this is a fault in Scale Insyght, not in your details.',
  source_warehouse_starting: 'The Databricks SQL warehouse is still starting. Wait a minute and test the connection again.',
  source_connection_requires_credentials: 'Enter the connection details before testing.',
  postgres_connection_string_required: 'Enter the connection details before testing.',
  excel_workbook_not_uploaded: 'Upload the workbook before continuing.',
  excel_workbook_not_xlsx: 'The file is not an Excel workbook (.xlsx).',
  excel_workbook_size_invalid: 'The workbook is empty or too large.',
  excel_workbook_has_no_header_rows: 'The workbook has no header rows to read.',
  connection_name_invalid: 'Enter a name for this connection.',
  connector_type_unsupported: 'This connector type is not supported.',
  artifact_store_unavailable: 'File storage is not available right now. Try again later.',
  tenant_admin_required: 'Only an administrator can do this.',
  connection_identity_fixed: 'The host, port, account and database can’t be changed here. Add a new connection instead.',
  connection_has_no_credentials: 'This connection has no stored credentials to change.',
  invalid_credential_change: 'Enter the new credentials to save.',
  invalid_connection_name: 'Enter a name of up to 120 characters.',
  second_member_required: 'A different member must approve this.',
  analytic_request_in_progress: 'This question is still being answered.',
};

export function errorCopy(code: string | undefined): string {
  if (!code) return 'The request could not be completed. Try again.';
  if (COPY[code]) return COPY[code]!;
  if (!/^[a-z0-9_]+$/.test(code)) return code; // already a sentence written for people
  if (code.endsWith('_not_found')) return 'That item could not be found. Refresh the page and try again.';
  if (code.startsWith('invalid_') || code.endsWith('_invalid') || code.endsWith('_required')) return 'Some details are missing or invalid. Check them and try again.';
  return 'Something went wrong. Try again, and if it keeps happening, tell your administrator.';
}
