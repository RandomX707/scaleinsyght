# terst_emr_snowflake profiling report

Prepared 1 Dec 2026 from Scale Insyght's own job records on the review deployment (4284). Times are India Standard Time (IST).

terst_emr_snowflake is a Snowflake copy of the same EMR schema as test_emr (PostgreSQL). Scale Insyght only reads it. This report holds no credentials, no account identifiers and no data values, only counts and timings.

## Summary

- **One profile so far:** a manual run on 30 Nov that completed in **8 min 40 s**, with all 272 tables profiled and nothing skipped. No nightly run has happened yet; the first is scheduled for 1 Dec at 16:14.
- **Against test_emr:** the latest test_emr profile took 27 min 46 s. Snowflake is faster mainly because its identifier step checked 22 columns, not 447 (see the side-by-side).
- **Same data:** all 272 tables were found as probable copies of test_emr's tables, with row counts that agree. 251 tables show no measured difference; 21 sampled tables show small differences in null rate or average length, which come from sampling.
- **First-day problems:** the connection test, the scope step, the connector card and the empty Distinct column were each fixed on 30 Nov (#100 to #103). The fixes are below.

## Timeline

| When | What happened |
|---|---|
| 30 Nov, before 15:53 | Testing the connection showed only "Something went wrong". Fixed by #100 (decision 75), merged at 15:53. |
| 30 Nov, 16:04 | terst_emr_snowflake added. |
| 30 Nov, 16:05 | Connection activated with a write-capable login accepted (reason recorded: administrative role). The connector agent was created and the profile job queued in the same step. The scope step was still a placeholder, so all 272 tables were profiled. |
| 30 Nov, 16:05 to 16:14 | **Profile: complete in 8 min 40 s.** "Discovery finished" notification at 16:13. |
| 30 Nov, 17:14 to 17:32 | Fixes merged for the connector card (#102), distinct counts (#103) and the scope step (#101). |
| 30 Nov, 19:12 | 272 probable copies and 6,895 column links to test_emr recorded (decision 76). |
| 1 Dec, 16:14 | First nightly run scheduled. Not run when this report was prepared. |

## Profile runs

| Run | Type | Start | End | Duration | State | Objects listed | Profiled | Not accessible | Fields profiled | Skipped for time |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | Manual (on connect) | 30 Nov, 16:05:44 | 30 Nov, 16:14:24 | 8 min 40 s | Completed | 272 | 272 | 0 | 6,895 | 0 (no tables, statistics, identifier columns or relationship checks skipped) |

There are no nightly runs yet.

## Time per stage

The job record keeps the start of the saving step and the end of each later step. It does not record where catalog discovery ends and sampling begins, so those two are shown together. The same boundaries are shown for the latest test_emr run for comparison.

| Stage | terst_emr_snowflake (30 Nov, 16:05) | test_emr (30 Nov, 11:24) |
|---|---|---|
| Catalog discovery, sampling and statistics | 8 min 3 s | 3 min 34 s |
| Saving the profile and inferring relationships | 3 s | 3 s |
| Function code and identifiers (IDs) | 34 s (44 of 44 steps; 22 identifier columns) | 24 min 8 s (894 of 894 steps; 447 identifier columns) |
| **Total** | **8 min 40 s** | **27 min 46 s** |

Notes:
- The connector card showed "Profile queued" after this run had finished (#102). The record shows no queue wait: the job ran from 16:05 to 16:14, so the 8 minutes before saving are catalog discovery and sampling. Queue wait is not recorded separately.
- Catalog and sampling took longer on Snowflake than on test_emr (8 min 3 s against 3 min 34 s). 70 Snowflake tables are measured from a capped sample. The record has no time per table, so it doesn't show where the extra time went.

## What terst_emr_snowflake contains

| Item | Count |
|---|---|
| Schemas | 1 |
| Tables | 272 |
| Views | 0 recorded |
| Procedures and functions | 0 recorded (the connector reads views, procedures and functions; none were recorded) |
| Columns | 6,895 |
| Total rows | 117,075,890 |
| Of which catalog counts | 100,647,778, in the 24 largest tables (labelled as estimates; exact counts for the other 248) |
| Sensitive columns found | 205: personal 177, identifier 22, regulated 6 |
| Identifier columns | 22, of which 2 were compared through a sample |
| Distinct counts | 3,608 columns exact; 3,287 with none (see below); 0 "in a sample" so far |
| Declared keys | 0 primary keys read (the connector does not read keys and indexes yet); 0 declared foreign keys |
| Relationships between tables | 0 (0 declared, 0 inferred; see below) |

Notes on the counts:
- **Sensitive columns:** 197 were found from column names and 8 from value formats. None came from declared tags. The 205 hold no statistics, as for every tagged column.
- **Distinct counts:**
  - The 3,287 columns with no count are the 205 sensitive columns and 3,082 columns of the 70 tables measured from a sample.
  - Decision 77 (#103) fills the 3,082 with "N in a sample" counts, but only at the next profile of those tables. No profile has run since the fix.
  - A nightly run re-profiles only tables whose columns or row counts changed, so these counts appear only after **Run profile now**, or when a table changes.
- **No relationships:**
  - Snowflake records foreign keys but doesn't enforce them, and this database declares none.
  - The Snowflake connector reads declared keys only. The name-and-value inference that found 394 relationships in test_emr is built for PostgreSQL and SQL Server, not yet for Snowflake.
  - Because there are no relationships, the identifier step checked only the 22 tagged identifier columns, not key-like columns as well. This is most of the time difference with test_emr.

## Cross-source findings

**Probable copies of test_emr (decision 76).** Recorded on 30 Nov at 19:12. Every one is inferred, unreviewed and unverified, at confidence 0.8.

| Finding | Count |
|---|---|
| Tables: probable copies of test_emr's tables (same name, same columns with compatible types, row counts that agree) | 272 |
| Of which with no measured difference in the columns both profiles measure | 251 |
| Of which with at least one column that differs | 21 (all 21 are tables measured from a sample) |
| Column links (same column in both) | 6,895 |
| Of which matching | 6,578 |
| Of which not compared (tagged sensitive, so no statistics) | 205 |
| Of which differing in null rate or average length | 112 |

**Identifier matches (SAME_AS).** There are 7, all with test_emr: inferred, unreviewed and confidence 1.0. Matching runs tenant-wide since #114. There is no other connection to match against.

## Side by side with test_emr (PostgreSQL)

| | terst_emr_snowflake | test_emr (latest profile, 30 Nov 11:24) | Why they differ |
|---|---|---|---|
| Duration | 8 min 40 s | 27 min 46 s | The identifier step: 22 columns against 447. test_emr also checks key-like columns from its 394 inferred relationships. |
| Tables | 272 | 272 | |
| Total rows | 117,075,890 | 117,078,908 | The whole difference (3,018) is in the 24 largest tables. Those counts come from each database's catalog statistics, taken at different times. The 248 exact counts are equal (16,428,112 rows). |
| Columns | 6,895 | 6,895 | |
| Columns with exact distinct counts | 3,608 | 5,022 | PostgreSQL reads distinct counts for sampled tables from `pg_stats`. Snowflake has no equivalent, so it now uses the sample (decision 77), from its next profile. |
| Sensitive columns | 205 (177 personal, 22 identifier, 6 regulated) | 205 (same split) | Same columns, found the same way (names and value formats). |
| Identifier columns | 22 | 447 | test_emr adds key-like columns from inferred relationships; Snowflake has none. |
| Relationships between tables | 0 | 394 inferred | Inference isn't built for Snowflake yet. |
| Primary keys read | 0 | recorded | The Snowflake connector does not read keys and indexes yet. |
| Functions | 0 recorded | 119 | None recorded on Snowflake. |
| Null rates and average lengths | 112 columns differ, in 21 tables | | All 21 tables are measured from a sample on Snowflake, so their figures are sample estimates. |

## What failed at first, and what was fixed

| # | Problem | Cause | Fix | Status |
|---|---|---|---|---|
| 1 | Testing the connection showed only "Something went wrong" (#100). | The test refused the administrative role with a Snowflake-specific code, and the web app had no sentence for any Snowflake code, so it fell back to the generic one. The API's logger was off, so nothing was logged. | Every expected test failure now has its own plain message, and unexpected ones name the step that failed. The API logs a sanitized cause with no account, host or credential text. | Fixed, merged 30 Nov 15:53 |
| 2 | A login that can create or change objects was refused (decision 75). | The connector refused any write-capable role outright. | It is now a warning the person can accept ("Connect anyway"). The reason, who accepted it and when are recorded on the connection and in `agent_created`. The card and Controls show "Write-capable login". The SQL guard and read-only paths are unchanged. | Fixed, merged with #100. Accepted for this connection at 16:05 (administrative role). |
| 3 | The "Choose scope" step had a single checkbox that did nothing (#101). | The step was a placeholder for every connector type: activation always sent an empty scope, so everything was profiled. | The step lists the catalog without profiling it. Each schema or object can be set to Profile and query, List only or Exclude, and only what is chosen is profiled. | Fixed, merged 30 Nov 17:32. terst_emr_snowflake was connected before the fix, so all 272 tables were profiled; scope can now be changed in Controls. |
| 4 | The connector card stayed on "Profile queued" after the profile had finished (#102). | No job was actually queued. The card read a connection list fetched once, right after activation, and never refreshed it. | Connectors refreshes when opened, and every 5 seconds while a profile is queued or running. The card always names the last completed profile, shows a skipped nightly run, and always offers Run profile now. | Fixed, merged 30 Nov 17:14 |
| 5 | Distinct showed "—" on every column of large tables (#103, decision 77). | Distinct counts measured on a sample were never reported (decision 59). PostgreSQL fills the gap from `pg_stats`; Snowflake has no equivalent. | On a sampled table, the statistics query adds an approximate distinct count over the sample it already reads, with no extra scan. It is shown as "N in a sample" and never used as a uniqueness fact. | Fixed in code, merged 30 Nov 17:18. Not visible here yet: the 3,082 columns fill at the next profile of their tables (see open item 2). |

## Open items

1. **No inferred relationships for Snowflake.** The connector reads declared keys only, and this database declares none. Name-and-value inference, as on PostgreSQL and SQL Server, is not built for Snowflake yet. Until it is, the ER diagram shows no links and the identifier step skips key-like columns.
2. **Distinct counts from samples aren't filled in yet.** The 3,082 columns need a profile of their tables after #103. A nightly run skips unchanged tables, so use **Run profile now** on the connector card.
3. **No Snowflake object tags.** Sensitive columns are found from column names and value formats only. The connector doesn't read Snowflake's own object tags, so a column tagged in Snowflake but not obvious from its name or values would be missed.
4. **The write-capable login is in use.** The connection runs with an administrative role, accepted as a warning (decision 75). Scale Insyght only reads and every statement goes through the SQL guard, but a read-only role is safer. Switching to one needs a new credential on the connection.
5. **Keys and indexes are not read.** The Dictionary's "Keys and indexes" card is empty for Snowflake tables, and no primary keys are recorded.
6. **No views or functions recorded.** None were recorded for this database. If the Snowflake database has any, check that the login can see them.
7. **Stage times are partly recorded.** The job record doesn't separate catalog discovery from sampling, or keep the time per table.
8. **The first nightly run hasn't happened yet.** It is scheduled for 1 Dec at 16:14. Whether it resumes a suspended warehouse is set in Controls (decision 73). A skipped run shows "Skipped: warehouse suspended" on the card.
