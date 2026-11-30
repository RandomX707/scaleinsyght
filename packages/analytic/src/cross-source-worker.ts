import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import type { CrossSourceCell, PartitionGroup, WorkerFailure, WorkerReply, WorkerRequest } from './cross-source-protocol.js';

// Fixed table names and query shapes. The worker receives tokens and cleared grouping dimensions only.
async function load(connection: DuckDBConnection, table: 'lhs' | 'rhs', rows: PartitionGroup[]) {
  await connection.run(`CREATE TABLE ${table}(token VARCHAR, grp VARCHAR, n HUGEINT, amount HUGEINT)`);
  const writer = await connection.createAppender(table);
  try {
    for (const row of rows) {
      if (row.token === null) writer.appendNull(); else writer.appendVarchar(row.token);
      if (row.group === null) writer.appendNull(); else writer.appendVarchar(row.group);
      writer.appendHugeInt(row.count);
      writer.appendHugeInt(row.amountMinor);
      writer.endRow();
    }
  } finally {
    writer.closeSync();
  }
}

async function compute(input: WorkerRequest): Promise<{ cells: CrossSourceCell[] } | { reason: WorkerFailure }> {
  const instance = await DuckDBInstance.create(':memory:', {
    enable_external_access: 'false',
    autoload_known_extensions: 'false',
    autoinstall_known_extensions: 'false',
    max_temp_directory_size: '0B',
    memory_limit: `${input.limits.memoryMiB}MiB`,
    threads: '1',
  });
  const connection = await instance.connect();
  try {
    await load(connection, 'lhs', input.left);
    await load(connection, 'rhs', input.right);
    const shape = (await (await connection.runAndReadAll(`
      WITH l AS (SELECT token, COUNT(*) n FROM lhs WHERE token IS NOT NULL GROUP BY token),
           r AS (SELECT token, COUNT(*) n FROM rhs WHERE token IS NOT NULL GROUP BY token)
      SELECT EXISTS(SELECT 1 FROM l JOIN r USING(token) WHERE l.n > 1 AND r.n > 1) many,
             EXISTS(SELECT 1 FROM l JOIN r USING(token) WHERE l.n > 1) left_repeats
    `)).getRowObjectsJS())[0]!;
    if (shape.many) return { reason: 'cross_source_many_to_many' };
    if ((input.metric === 'right_totals' && shape.left_repeats) || (input.metric === 'matched_left_keys' && shape.left_repeats)) {
      return { reason: 'cross_source_measure_grain' };
    }
    const join = input.kind === 'left' ? 'LEFT JOIN' : 'INNER JOIN';
    const pair = `lhs l ${join} rhs r ON l.token = r.token`;
    const count = await connection.runAndReadAll(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${pair} LIMIT ?) pairs`, [input.limits.intermediateRows + 1],
    );
    if (Number(count.getRowObjectsJS()[0]?.n) > input.limits.intermediateRows) return { reason: 'cross_source_intermediate_limit' };

    const rhsGroup = input.metric === 'unmatched_left' ? 'NULL::VARCHAR' : 'r.grp';
    const measure = input.metric === 'unmatched_left' ? 'SUM(l.n)' :
      input.metric === 'matched_left_keys' ? 'COUNT(DISTINCT l.token)' : 'COALESCE(SUM(r.n), 0)';
    const amount = input.metric === 'right_totals' ? 'COALESCE(SUM(r.amount), 0)' : '0';
    const filter = input.metric === 'unmatched_left' ? 'WHERE r.token IS NULL' :
      input.metric === 'matched_left_keys' ? 'WHERE r.token IS NOT NULL' : '';
    const reader = await connection.runAndReadAll(`
      SELECT l.grp left_group, ${rhsGroup} right_group, CAST(${measure} AS VARCHAR) count_value,
             CAST(${amount} AS VARCHAR) amount_value, COUNT(DISTINCT l.token) cell_size
      FROM ${pair} ${filter}
      GROUP BY 1, 2 ORDER BY 1, 2 LIMIT ?
    `, [input.limits.cells + 1]);
    const rows = reader.getRowObjectsJS();
    if (rows.length > input.limits.cells) return { reason: 'cross_source_result_limit' };

    const primary = rows.map(row => Number(row.cell_size) < input.minimumCellSize);
    // Margins and totals are absent from the release. When exactly one cell is withheld, withhold one
    // additional cell as protection against reconstruction from independently known aggregate counts.
    const complementary = primary.filter(Boolean).length === 1 ? primary.indexOf(false) : -1;
    return { cells: rows.map((row, index) => {
      const suppression = primary[index] ? 'primary' : complementary === index ? 'complementary' : null;
      return {
        leftGroup: row.left_group == null ? null : String(row.left_group),
        rightGroup: row.right_group == null ? null : String(row.right_group),
        count: suppression ? null : String(row.count_value),
        amountMinor: suppression ? null : String(row.amount_value),
        suppression,
      };
    }) };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

process.once('message', (input: WorkerRequest) => {
  void (async () => {
    let reply: WorkerReply;
    try {
      const outcome = await compute(input);
      reply = { id: input.id, ...outcome, peakRssKiB: process.resourceUsage().maxRSS };
    } catch {
      reply = { id: input.id, reason: 'cross_source_worker_failed', peakRssKiB: process.resourceUsage().maxRSS };
    }
    process.send?.(reply, () => process.disconnect?.());
  })();
});
