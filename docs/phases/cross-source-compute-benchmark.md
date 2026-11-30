# Cross-source compute benchmark

Run `pnpm exec tsx scripts/benchmark-cross-source.ts`. This measures the compute path from synthetic source iterators through key tokenization, per-key aggregation, IPC, DuckDB, disclosure and process teardown. Each workload runs five times on the development host. The right side supplies two additive records per matched key and the left side supplies one group per key. This benchmark measures application and worker costs. Connector network time and database work are outside these numbers.

| Source rows | Input | Runs | p95 wall time | Peak worker RSS | Outcome |
| ---: | --- | ---: | ---: | ---: | --- |
| 1,000 | Raw | 5 | 288 ms | 120,192 KiB | Complete |
| 10,000 | Raw | 5 | 212 ms | 120,768 KiB | Complete |
| 50,000 | Raw | 5 | 366 ms | 152,912 KiB | Complete |
| 50,001 | Raw | 5 | 127 ms | Worker unopened | Input limit |
| 100,000 | Raw | 5 | 117 ms | Worker unopened | Input limit |
| 1,000,000 | Raw | 5 | 122 ms | Worker unopened | Input limit |
| 100,000 | 25,000 pre-aggregated groups | 5 | 284 ms | 151,840 KiB | Complete |
| 1,000,000 | 25,000 pre-aggregated groups | 5 | 281 ms | 153,024 KiB | Complete |

The pre-aggregated lane groups all synthetic source rows within the timed interval. The raw overflow lane stops at row 50,001. The live adapters enforce the source row cap before passing groups to compute. These million-row runs establish the bounded compute behavior and do not measure a million-row remote warehouse scan.

## Connector benchmark

Run `pnpm exec tsx scripts/benchmark-cross-source-distinct.ts` with the synthetic testbed connection settings. Five runs per size use the PostgreSQL cursor and SQL Server stream in parallel. Both sources group by exact key before transfer. Each input has the stated number of distinct keys. Timings include source grouping, transfer, tokenization, IPC, DuckDB and teardown.

| Distinct keys per input | PostgreSQL p95 | SQL Server p95 | End-to-end p95 | Peak observed worker RSS | Completed |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 50,000 | 375 ms | 548 ms | 779 ms | 178,992 KiB | 5/5 |
| 100,000 | 772 ms | 783 ms | 1,118 ms | 269,440 KiB | 5/5 |
| 250,000 | 2,209 ms | 2,312 ms | 2,977 ms | 488,784 KiB | 5/5 |
| 500,000 | 4,439 ms | 5,994 ms | 7,672 ms | 791,552 KiB | 5/5 |
| 1,000,000 | 10,093 ms | 9,977 ms | 13,873 ms | 1,116,416 KiB | 0/5 |

DuckDB is configured for a maximum of 1,024 MiB in this benchmark. The supervisor samples RSS every 50 ms and terminates any worker observed above 1 GiB. The 1M workers all hit the guard. They briefly exceeded the threshold before the supervisor observed it, so the RSS guard is a sampled tripwire. The table reports the observed overshoot.

Per-tenant defaults are 250,000 projected input rows and groups per side, 48 MiB input per side, 500,000 intermediate pairs, 1,000 output cells, 768 MiB per worker, and 25 seconds per attempt. Hard ceilings are 1,250,000 rows and groups, 192 MiB, 2,000,000 intermediate pairs, 2,000 cells, 1,024 MiB, and 30 seconds. Tenant overrides use `core.tenants.cross_source_join_limits` and are validated on read. Cross-source results require a tenant disclosure threshold.

The default size consumed about 48% of the 1 GiB benchmark ceiling and less than a tenth of the 30-second analytic deadline. The 500k alternative ran faster than 30 seconds on the testbed but used about 76% of the full worker ceiling and would leave insufficient memory headroom under the default allocation. The 1M alternative exceeded the worker ceiling in all five attempts.

The worker locks its DuckDB configuration after disabling external access, extension loading and spill. Node filesystem permissions restrict the wrapper to its code and dependencies. The child starts without application credentials or core dumps. IPC is inherited and private.
