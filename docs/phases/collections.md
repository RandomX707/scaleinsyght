# Collections phase spec

**Status:** Approved by Yashaswi on 1 Dec 2026 under [decision 81](../decisions.md). This PR delivers the spec and decision. Implementation and local verification await confirmation that Claude Code's suites have finished.

## Product behaviour

- **Collections** organise connections on Lineage and Connectors. **Collating source groups** on Agents define join scope. Agents explains the relationship with “Each connection belongs to one collating source group for joins. Collections organise the Lineage and Connectors pages.” Contract 2 still assigns exactly one versioned source group to each connection and pins the selected group version for planned runs.
- **Lineage** replaces the Systems box with collection tabs and keeps the connection map below them. **All** is selected by default and shows every visible connection once. A collection tab scopes the map to member connections and draws a line only when both endpoints are in scope. The lineage tables and tiles below use the same scope, including the tile counts. Rows about inter-connection links require both endpoints in scope. Gaps remain visible for their in-scope input or output as represented by the existing view, with existing evidence and verification labels preserved (contract 6). Members without lineage still appear as connection nodes. Use “connections” in place of “systems” in tile labels and map text, including accessibility labels.
- **Links outside the selected collection** are counted in a note near the map. Count each visible lineage link with exactly one endpoint in the collection once. **Show outside links** expands a scoped list with both endpoint names and the existing evidence and direction labels. Keep the main map, tables and tiles scoped to the selected collection. Mark each displayed path cut by the filter as partial, with an explicit continuation marker where it leaves the collection. Preserve any existing gaps and verification labels (contract 6).
- **Connectors** retains the existing cards and actions, arranged under collection headings. A connection in multiple collections appears once under each applicable heading and its card lists those collections. Connections with no saved membership appear under **Ungrouped**.
- **Manage collections** on Lineage and Connectors opens the same editor. Signed-in tenant users can create and rename collections. Any signed-in user who can see a connection may add it to or remove it from a collection. Deleting a collection requires the tenant admin role, enforced by the API and reflected in the editor. Deleting a collection removes only that collection and its membership rows. A connection that loses its last membership appears under Ungrouped. If the selected collection is deleted, Lineage returns to All. All and Ungrouped are built-in views.

## One-time initialisation

Use the tenant's visible connections as vertices, including connections with no profiled assets. For the current lineage snapshot, resolve assertion endpoints to their connections. Add an undirected edge between distinct connections for each active, non-rejected declared or parsed flow or probable copy. An unknown-direction probable copy still connects the pair. Duplicate and reverse links collapse. Structural relationships, gaps, within-connection links and other evidence do not contribute edges. Keep existing lineage evidence and direction intact (contract 6).

Each connected component of two or more connections yields one proposed collection, including transitive chains. Sort the display names consistently with a connection-ID tie-break and join them with “ + ”, for example `test_emr + terst_emr_snowflake`. When a tenant opens Lineage or Connectors for the first time and has no collections, save these groups immediately as normal editable collections. Isolated connections appear under Ungrouped. Record initialisation even when no groups are found. Deleting collections, including the last one, never triggers initialisation again. New connections appear under Ungrouped until someone adds them. Later lineage changes never alter saved membership.

## API, persistence and events

| Surface | Proposed behaviour | Contract |
| --- | --- | --- |
| `GET /api/collections` | Return saved collections and member connection IDs. Derive Ungrouped from the visible connection inventory. | 1, 6 |
| `POST /api/collections/initialize` | On opening either page, initialise Collections once for the tenant and return the saved collection data. | 1, 6 |
| `POST /api/collections` | Create an editable collection with a name and initial membership. | 1 |
| `PATCH /api/collections/:id` | Update the name, add or remove visible connections, or do both in one transaction. | 1 |
| `DELETE /api/collections/:id` | Require tenant admin and delete the collection and its membership rows. | 1 |

Proposed tables are `core.collections` (tenant, collection ID, name) and `core.collection_memberships` (tenant, collection ID, connection ID). Use a unique tenant/collection/connection membership key and tenant-qualified foreign keys to both the collection and the connection. Use the verified session and the existing transaction wrapper, with `tenant_id`, enabled and forced RLS, and the standard grants and policies on each table. Reject membership updates with unavailable connection IDs as a whole. Apply existing connector visibility rules when listing or editing membership. Store a durable initialisation marker on the tenant record. Serialize initialisation and manual creation for that tenant so concurrent first visits or edits cannot produce duplicate groups. Save the marker and any generated collections in one transaction, including when the tenant already has collections or the snapshot yields none. Collection deletion cannot cascade into connections, lineage assertions or analytic run history.

Collection edits are ordinary app metadata writes. They add no worker jobs, run events or model calls. Both pages refresh Collections data after a successful write. The planner and collating agents never read Collections, and Collections never write source-group assignments, lineage evidence, planner inputs, prompts or recorded requests. If implementation would require changing planner input or recorded requests, stop and report it before making the change.

## Acceptance cases for the implementation PR

| Case | Required evidence |
| --- | --- |
| `c1_collections_are_tenant_isolated` | Contract test on PostgreSQL 16 under the normal app role. A second tenant cannot read or mutate the first tenant's collection, memberships or initialisation state. A cross-tenant membership insert fails, and a mixed valid/invalid update leaves the membership set intact. The RLS catalogue check covers every new table. |
| `propose_collections_from_current_lineage` | Unit tests for transitive components across declared, parsed and probable-copy links, unknown copy direction, duplicate and reversed links, deterministic names, ignored stale/rejected and structural assertions, and isolated or unprofiled connections in Ungrouped. |
| `lineage_collection_tabs_scope_map_tables_and_tiles` | Playwright switches from All to a collection and back. Assert connection nodes, edge visibility, table rows and tile counts, including a link with an endpoint outside the selected collection. |
| `lineage_discloses_links_cut_by_the_collection_filter` | Playwright selects a collection that cuts a known path. Assert the count of outside links, open the list and check both endpoints and evidence, and verify that the map marks the cut path as partial. Switching to All restores the link and clears the collection-specific continuation marker. |
| `connectors_show_cards_under_collection_headings` | Playwright verifies collection headings, Ungrouped, and existing card actions. |
| `one_connection_appears_in_two_collections` | Playwright adds one connection to two collections, asserts both cards and their membership labels, then removes one membership and deletes the other collection. Verify the connection and its existing lineage survive. |
| `starting_collections_are_created_once_and_editable` | Open both pages concurrently for an empty tenant. Verify the starting groups are saved once and can be renamed and have members changed. Delete them as admin, revisit both pages and verify they stay deleted. A connection added after initialisation stays Ungrouped until assigned. Cover initialisation when no groups are found. |
| `collection_edits_respect_connection_visibility_and_admin_role` | Verify a signed-in non-admin can add and remove visible connections, cannot change memberships for connections they cannot see, and cannot delete a collection. Verify an admin can delete it. |
| Contract, replay and layout gates | Existing contract, RLS catalogue and layout checks pass. Verify the implementation diff leaves planner inputs and recorded requests untouched. Use synthetic fixtures and replay only, with zero live model spend. |

Capture Lineage, Connectors and Agents at 1440 × 900 alongside their corresponding prototype views, including a selected collection and a connector with overlapping membership, and the Agents explanation and “Collating source groups” label. Update [the UI report](../ui/ui-report.md) with the visual and behaviour differences and state that the prototype has no Collections screen.

After confirmation that the other suites have finished, run locally only with `si_test` and ports `3340`, `3341`, and `4290`. Keep the implementation on a branch in a small PR and require green CI for its head commit before merge.
