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

Release 1 compute caps are 50,000 projected rows and 8 MiB per side, 50,000 groups per side, 100,000 intermediate pairs, 1,000 released cells, 256 MiB of DuckDB memory, and 30 seconds per attempt. The input and group limits bound application and IPC memory. DuckDB cannot spill, and the supervisor kills and reaps the process on cancellation or expiry. The SQL engine disables external access and extension loading, and the child starts without application credentials and with core dumps disabled. Node permissions restrict the wrapper to read-only access to its code and dependencies. A source adapter must apply its own source-side read deadline and obey cancellation.

The cap on joined pairs is separate from source volume. An out-of-cap input, result or intermediate join is discarded. Large or irregular workloads should reduce filters or grouping before retry. The mixed PostgreSQL and SQL Server fixture remains the integration target for measuring connector transfer and source compute.
