# Collections phase spec

**Status:** Proposed for approval under [decision 81](../decisions.md). Stage 1 delivers this spec and the decision. Implementation and local verification require approval and confirmation that Claude Code's suites have finished.

## Product behaviour

- **Collections** organise connections on Lineage and Connectors. **Collating source groups** on Agents define join scope. Agents explains the relationship with “Each connection belongs to one collating source group for joins. Collections organise the Lineage and Connectors pages.” Contract 2 still assigns exactly one versioned source group to each connection and pins the selected group version for planned runs.
- **Lineage** replaces the Systems box with collection tabs and keeps the connection map below them. **All** is selected by default and shows every visible connection once. A collection tab scopes the map to member connections and draws a line only when both endpoints are in scope. The lineage tables and tiles below use the same scope, including the tile counts. Rows about inter-connection links require both endpoints in scope. Gaps remain visible for their in-scope input or output as represented by the existing view, with existing evidence and verification labels preserved (contract 6). Members without lineage still appear as connection nodes.
- **Connectors** retains the existing cards and actions, arranged under collection headings. A connection in multiple collections appears once under each applicable heading and its card lists those collections. Connections with no saved membership appear under **Ungrouped**.
- **Manage collections** on Lineage and Connectors opens the same editor. Users can create, rename and delete collections and add or remove several connections. Deleting a collection removes only that collection and its membership rows. A connection that loses its last membership appears under Ungrouped. If the selected collection is deleted, Lineage returns to All. All and Ungrouped are built-in views.

## Starting proposals

Use the tenant's visible connections as vertices, including connections with no profiled assets. For the current lineage snapshot, resolve assertion endpoints to their connections. Add an undirected edge between distinct connections for each active, non-rejected declared or parsed flow or probable copy. An unknown-direction probable copy still connects the pair. Duplicate and reverse links collapse. Structural relationships, gaps, within-connection links and other evidence do not contribute edges. Keep existing lineage evidence and direction intact (contract 6).

Each connected component of two or more connections yields one proposed collection, including transitive chains. Sort the display names consistently with a connection-ID tie-break and join them with “ + ”, for example `test_emr + terst_emr_snowflake`. Isolated connections are shown in Ungrouped. Proposed collections are visibly labelled and can be browsed on both pages before saving. **Review starting collections** lets the user edit names or membership, save selected proposals or dismiss the set. Saving or dismissing ends the starting proposal for that tenant. Connections without saved memberships then appear in Ungrouped. Later lineage or connector changes never move a connection into a saved collection automatically.

## API, persistence and events

| Surface | Proposed behaviour | Contract |
| --- | --- | --- |
| `GET /api/collections` | Return saved collections and member connection IDs, plus starting proposals while review is pending. Derive Ungrouped from the visible connection inventory. | 1, 6 |
| `POST /api/collections` | Create an editable collection with a name and initial membership. | 1 |
| `PATCH /api/collections/:id` | Update the name, the complete membership set, or both in one transaction. | 1 |
| `DELETE /api/collections/:id` | Delete the collection and its membership rows. | 1 |
| `POST /api/collections/proposals/review` | Save the selected, optionally edited proposals or dismiss them. Persist the review outcome atomically with any accepted collections. A repeated submission cannot create duplicate collections. | 1, 6 |

Proposed tables are `core.collections` (tenant, collection ID, name), `core.collection_memberships` (tenant, collection ID, connection ID), and `core.collection_proposal_reviews` (tenant and review status). Use a unique tenant/collection/connection membership key and tenant-qualified foreign keys to both the collection and the connection. Use the verified session and the existing transaction wrapper, with `tenant_id`, enabled and forced RLS, and the standard grants and policies on each table. Reject membership updates with unavailable connection IDs as a whole. Apply existing connector visibility rules when listing or editing membership. Collection deletion cannot cascade into connections, lineage assertions or analytic run history.

Collection edits are ordinary app metadata writes. They add no worker jobs, run events or model calls. Both pages refresh Collections data after a successful write. The planner and collating agents never read Collections, and Collections never write source-group assignments, lineage evidence, planner inputs, prompts or recorded requests. If implementation would require changing planner input or recorded requests, stop and report it before making the change.

## Acceptance cases for the implementation PR

| Case | Required evidence |
| --- | --- |
| `c1_collections_are_tenant_isolated` | Contract test on PostgreSQL 16 under the normal app role. A second tenant cannot read or mutate the first tenant's collection, memberships or proposal-review state. A cross-tenant membership insert fails, and a mixed valid/invalid update leaves the membership set intact. The RLS catalogue check covers every new table. |
| `propose_collections_from_current_lineage` | Unit tests for transitive components across declared, parsed and probable-copy links, unknown copy direction, duplicate and reversed links, deterministic names, ignored stale/rejected and structural assertions, and isolated or unprofiled connections in Ungrouped. |
| `lineage_collection_tabs_scope_map_tables_and_tiles` | Playwright switches from All to a collection and back. Assert connection nodes, edge visibility, table rows and tile counts, including a link with an endpoint outside the selected collection. |
| `connectors_show_cards_under_collection_headings` | Playwright verifies collection headings, Ungrouped, and existing card actions. |
| `one_connection_appears_in_two_collections` | Playwright adds one connection to two collections, asserts both cards and their membership labels, then removes one membership and deletes the other collection. Verify the connection and its existing lineage survive. |
| `starting_proposals_are_optional` | Verify proposed groups can be previewed, edited and selectively saved or dismissed. Repeat review and reload to verify the outcome persists and duplicate groups are not created. |
| Contract, replay and layout gates | Existing contract, RLS catalogue and layout checks pass. Verify the implementation diff leaves planner inputs and recorded requests untouched. Use synthetic fixtures and replay only, with zero live model spend. |

Capture Lineage and Connectors at 1440 × 900 alongside their corresponding prototype views, including a selected collection and a connector with overlapping membership. Update [the UI report](../ui/ui-report.md) with the visual and behaviour differences and state that the prototype has no Collections screen.

After approval and confirmation that the other suites have finished, run locally only with `si_test` and ports `3340`, `3341`, and `4290`. Keep the implementation on a branch in a small PR and require green CI for its head commit before merge.
