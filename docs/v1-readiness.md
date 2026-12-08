# v1 readiness (9 Dec 2026)

This list is built from main. It covers:
- every gap-audit row that is not Real;
- every known issue that is not closed;
- every decision that is not decided.

It also lists the pull requests in flight for the EC2 deployment. Each item says whether it **blocks the v1 deploy**,
meaning the first start of the EC2 instance in `docs/deploy/ec2.md` for internal use on synthetic or approved data. If
it doesn't, it says why.

## Blocks the deploy

| Item | Why it blocks | What closes it |
|---|---|---|
| EC2 PRs #178 (compose fixes, Caddy), #179 (smoke test), #180 (runbook, backups) | Today's compose.yaml on main gives the api and worker no connection or artifact keys, no sqlparse address and no public URL. A deployment from main would fail to connect sources | Merged with green CI; the smoke test passing on main |
| AWS: instance, security group, Elastic IP, DNS record, Data Lifecycle Manager policy | Nothing to deploy onto (Yashaswi provisions; no script calls AWS) | `docs/deploy/ec2.md` sections 1–3 and 10 |
| Decision 92 (Caddy for HTTPS), assumed | The deployment's only entry point | Yashaswi accepts or picks an alternative |
| Decision 93 (nightly pg_dump as si_backup, restore as an operator step; amends 74), assumed | v1 has no backup without it | Yashaswi accepts; the restore drill is run once on the instance and recorded in the runbook |
| Decision 94 (port 80 open to anywhere, for certificate issuance only), assumed | With 80 and 443 both restricted, as the EC2 plan says, Caddy cannot get a certificate | Yashaswi accepts, or chooses DNS validation (needs a custom Caddy image) |

## Doesn't block the deploy

### Gap audit (not Real)

| Row | Status | Why it doesn't block |
|---|---|---|
| SQL guard on the PostgreSQL, SQL Server and Excel connectors | Missing on main; #177 in the ship queue | The read-only login is the real boundary; the guard is a second check. Decision 91 (assumed) applies once #177 merges |
| Snowflake connector | Built, to be verified on a live account | Only if the first deployment's sources include Snowflake. Then verify it first |
| Databricks connector | Built, to be verified on a live account | Same as Snowflake |
| Power BI templates | Missing | No real export exists yet; Power BI lineage is not part of the v1 demo path |
| Lake and CRM read connectors | Missing (phase 6) | Later phase |
| Customer-side gateway and SSO | Missing (phase 6) | Later phase; v1 uses email and password |
| Cross-source joins (decision 79) | Missing, partly working | v1 sets `CROSS_SOURCE_JOIN_ENABLED=false`. Turn it on only after testing on the deployment's sources |

### Known issues (open)

| Issue | Status | Why it doesn't block |
|---|---|---|
| K3: held-out run failed where the baseline refused | Open, watch | Evaluation finding; refusals still refuse |
| K4: two flaky contract tests | Partly fixed | Test-only; no product behaviour |
| K5: heldout2 reused | Rule in place | Evaluation hygiene |
| K15: dbt imported while its warehouse is still profiling | Open | Work around it: import dbt after the warehouse profile completes |
| K18: Q48 verifier wording | Fix with decision 79's recording | Cross-source is off in v1 |
| K19, K24, K27, K28, K35, K36: cross-source questions | Open | Cross-source is off in v1 |
| K32: large selections that name no table | Open | Planner quality on large selections, fixed with the next full re-record (needs model spend); naming the table works around it |
| K34: graph queries just after bulk writes | Open, no slow plan measured | No fix without a measured slow plan |
| K38: CI browser dependencies | Fix in review | CI only |
| K40: full-screen ER view not fitted after resize | Fix in review | Cosmetic |
| K41: e2e "Response has been disposed" | Open, cause unproven | Test harness only; passed on rerun |
| K42: objects hidden from SQL Server, Snowflake and Databricks logins | Open by design of those sources | Runbook section 9 and the add-connector form give the metadata grants |
| K43: GitHub sometimes creates no push run for a merge | Workaround in place | CI only |

### Decisions not decided

| Decision | Status | Why it doesn't block |
|---|---|---|
| 14 Portfolio wording | Open, before external use | Blocks external use, not an internal deploy |
| 19 Pricing by connector type | Open, before launch | Usage counts by type either way |
| 46–52, 54, 55, 63, 72 (S4–S8 walkthrough behaviour, large catalogs, agents at run time, conditions, Controls, sampled inference, cross-source limits) | Assumed, pending Yashaswi | Each records behaviour already built and tested; sign-off can follow the deploy |
| 91 SQL guard (option 1; the conditions never arrived) | Assumed, pending Yashaswi | Applies once #177 merges; a stricter guard can follow |

### Held or after v1

| Item | Status |
|---|---|
| #170 index rebuild (decision 86 part 3) | Held until Yashaswi's test_emr measurement on 4284 |
| Stored parsed dbt lineage (table and column names only, no SQL text), so a warehouse switch can rebuild column lineage without a new manifest | **After v1** (Yashaswi, 9 Dec 2026) |
