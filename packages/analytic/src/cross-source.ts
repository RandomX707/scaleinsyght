import { execFile, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { CrossSourceCell, CrossSourceKind, CrossSourceLimits, CrossSourceMetric, PartitionGroup, WorkerFailure, WorkerReply, WorkerRequest } from './cross-source-protocol.js';

/** Upper bounds selected from the synthetic compute benchmark. A request can use tighter bounds. */
export const RELEASE_ONE_CROSS_SOURCE_LIMITS: Readonly<CrossSourceLimits> = Object.freeze({
  inputRows: 250_000, inputBytes: 48 * 1024 * 1024, groups: 250_000,
  intermediateRows: 500_000, cells: 1_000, memoryMiB: 768, attemptMs: 25_000,
});

export const CROSS_SOURCE_HARD_LIMITS: Readonly<CrossSourceLimits> = Object.freeze({
  inputRows: 1_250_000, inputBytes: 192 * 1024 * 1024, groups: 1_250_000,
  intermediateRows: 2_000_000, cells: 2_000, memoryMiB: 1024, attemptMs: 30_000,
});

type Side = 'left' | 'right';
type JoinReason = WorkerFailure | 'source_query_timeout' | 'source_read_failed' | 'cross_source_input_limit'
  | 'cross_source_invalid_input' | 'cross_source_gateway_required' | 'cross_source_historical_snapshot_unsupported'
  | 'cross_source_disclosure_required' | 'cross_source_cancelled' | 'cross_source_filter_unsupported';

export type CrossSourceSource = {
  requiresGateway?: boolean;
  /** An authorized reader projects a raw key, an allowed grouping dimension and additive measures.
   * A source may emit already aggregated groups. The reader must stop on abort and must not log or retain rows. */
  read(signal: AbortSignal): AsyncIterable<{ key: string | bigint | number | null; group: string | null; count?: number; amountMinor?: bigint }>;
};

export type CrossSourceAttempt = { attempt: number; reads: Partial<Record<Side, string>> };
export type CrossSourceEvidence = { source: Side; count: string };

type Request = {
  tenantId: string;
  runId: string;
  key: Uint8Array;
  keyType: 'text' | 'integer';
  kind: CrossSourceKind;
  metric: CrossSourceMetric;
  minimumCellSize: number;
  limits: CrossSourceLimits;
  left: CrossSourceSource;
  right: CrossSourceSource;
  signal?: AbortSignal;
  asOf?: string;
  previousAttempts?: readonly CrossSourceAttempt[];
  /** Optional resource instrumentation for the synthetic benchmark. Never part of the released result. */
  observeWorker?: (resource: { pid: number; peakRssKiB: number }) => void;
  /** Already disclosure-cleared evidence from independent steps. */
  independentEvidence?: readonly CrossSourceEvidence[];
  retainLeftCount?: boolean;
};

type Outcome = { attempts: readonly CrossSourceAttempt[]; independentEvidence: readonly CrossSourceEvidence[] } & (
  { state: 'COMPLETED'; cells: CrossSourceCell[] }
  | { state: 'PARTIAL' | 'FAILED' | 'CANCELLED'; reason: JoinReason; missing?: Side | 'both' }
);

class JoinFailure extends Error {
  constructor(readonly reason: JoinReason, readonly side?: Side) { super(reason); }
}

function canonicalKey(value: string | bigint | number, type: Request['keyType']): string {
  if (type === 'text' && typeof value === 'string') return value;
  if (type === 'integer' && (typeof value === 'bigint' || (typeof value === 'number' && Number.isSafeInteger(value))
    || (typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)))) return BigInt(value).toString();
  throw new JoinFailure('cross_source_invalid_input');
}

function whileActive<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function partition(source: CrossSourceSource, input: Request, key: Buffer, signal: AbortSignal): Promise<PartitionGroup[]> {
  const groups = new Map<string, PartitionGroup>();
  let rows = 0;
  let bytes = 0;
  const iterator = source.read(signal)[Symbol.asyncIterator]();
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await whileActive(iterator.next(), signal);
      if (next.done) return [...groups.values()];
      const { key: rawKey, group, count = 1, amountMinor = 0n } = next.value;
      if ((group !== null && typeof group !== 'string') || !Number.isSafeInteger(count) || count < 1
        || typeof amountMinor !== 'bigint' || amountMinor < -(2n ** 63n) || amountMinor >= 2n ** 63n) {
        throw new JoinFailure('cross_source_invalid_input');
      }
      bytes += 64 + (rawKey === null ? 0 : Buffer.byteLength(String(rawKey))) + (group === null ? 0 : Buffer.byteLength(group));
      if (++rows > input.limits.inputRows || bytes > input.limits.inputBytes) throw new JoinFailure('cross_source_input_limit');
      const token = rawKey === null ? null : createHmac('sha256', key).update(canonicalKey(rawKey, input.keyType)).digest('hex');
      // Persist only tokenized group state. Null keys are retained on the left for unmatched counts.
      const address = JSON.stringify([token, group]);
      const groupRow = groups.get(address);
      if (groupRow) {
        groupRow.count += BigInt(count);
        groupRow.amountMinor += amountMinor;
      } else {
        if (groups.size >= input.limits.groups) throw new JoinFailure('cross_source_input_limit');
        groups.set(address, { token, group, count: BigInt(count), amountMinor });
      }
    }
  } finally {
    if (iterator.return) void Promise.resolve(iterator.return()).catch(() => undefined);
  }
}

async function isolatedWorker(input: WorkerRequest, signal: AbortSignal, observe?: Request['observeWorker']): Promise<CrossSourceCell[]> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: process.env.LANG };
  const entry = fileURLToPath(new URL('./cross-source-worker.ts', import.meta.url));
  const readable = ['../', '../../../node_modules', '../../../package.json']
    .map(path => `--allow-fs-read=${fileURLToPath(new URL(path, import.meta.url))}`);
  // The inherited IPC channel is the only transport. No application credentials or request logs cross it.
  // Node permissions restrict the JS wrapper. The native DuckDB engine also disables external access.
  const child = spawn('/bin/sh', ['-c', 'ulimit -c 0 && exec "$@"', 'cross-source', process.execPath,
    '--permission', '--allow-addons', ...readable, '--experimental-strip-types', '--max-old-space-size=768', entry],
  { env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const stopped = new Promise<void>(resolve => child.once('close', () => resolve()));
  let rssMonitor: ReturnType<typeof setInterval> | undefined;
  let sampling = false;
  const reply = new Promise<WorkerReply>((resolve, reject) => {
    if (child.pid !== undefined) {
      const pid = child.pid;
      const ceiling = input.limits.memoryMiB * 1024;
      rssMonitor = setInterval(() => {
        if (sampling) return;
        sampling = true;
        execFile('/bin/ps', ['-o','rss=','-p',String(pid)], { timeout: 1000 }, (error,stdout) => {
          sampling = false;
          const rss = Number(stdout.trim());
          if (!error && Number.isFinite(rss) && rss > ceiling) {
            observe?.({pid,peakRssKiB:rss});
            reject(new JoinFailure('cross_source_worker_memory_limit'));
          }
        });
      }, 50);
    }
    const failed = () => reject(new JoinFailure('cross_source_worker_failed'));
    child.once('error', failed);
    child.once('exit', failed);
    child.once('message', (message: WorkerReply) => {
      if (message?.id !== input.id) return failed();
      resolve(message);
    });
    child.send(input, error => { if (error) failed(); });
  });
  try {
    const result = await whileActive(reply, signal);
    if (child.pid !== undefined) observe?.({ pid: child.pid, peakRssKiB: result.peakRssKiB });
    if ('reason' in result) throw new JoinFailure(result.reason);
    return result.cells;
  } finally {
    if (rssMonitor) clearInterval(rssMonitor);
    child.kill('SIGKILL');
    await stopped;
  }
}

export async function runCrossSourceJoin(input: Request): Promise<Outcome> {
  const previous = input.previousAttempts ?? [];
  const independent = (input.independentEvidence ?? []).filter(row =>
    (row.source === 'left' || row.source === 'right') && typeof row.count === 'string' && /^\d{1,40}$/.test(row.count))
    .map(({ source, count }) => ({ source, count }));
  if (input.asOf) return { state: 'FAILED', reason: 'cross_source_historical_snapshot_unsupported', attempts: previous, independentEvidence: independent };
  if (input.left.requiresGateway || input.right.requiresGateway) {
    return { state: 'FAILED', reason: 'cross_source_gateway_required', attempts: previous, independentEvidence: independent };
  }
  if (!Number.isSafeInteger(input.minimumCellSize) || input.minimumCellSize < 1) {
    return { state: 'FAILED', reason: 'cross_source_disclosure_required', attempts: previous, independentEvidence: independent };
  }
  if (input.key.byteLength < 32 || (Object.keys(CROSS_SOURCE_HARD_LIMITS) as Array<keyof CrossSourceLimits>).some(field => {
      const value = input.limits[field];
      return !Number.isSafeInteger(value) || value < 1 || value > CROSS_SOURCE_HARD_LIMITS[field];
    })
    || (input.metric === 'unmatched_left' && input.kind !== 'left')) {
    return { state: 'FAILED', reason: 'cross_source_invalid_input', attempts: previous, independentEvidence: independent };
  }
  const attempt: CrossSourceAttempt = { attempt: previous.length + 1, reads: {} };
  const attempts = [...previous, attempt];
  const controller = new AbortController();
  const outstanding = new Set<Side>();
  const cancel = () => controller.abort(new JoinFailure('cross_source_cancelled'));
  if (input.signal?.aborted) cancel(); else input.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new JoinFailure('source_query_timeout')), input.limits.attemptMs);
  const key = createHmac('sha256', input.key).update(JSON.stringify(['cross-source-join-v1', input.tenantId, input.runId, input.keyType])).digest();
  const read = async (side: Side) => {
    controller.signal.throwIfAborted();
    attempt.reads[side] = new Date().toISOString();
    outstanding.add(side);
    try {
      const groups = await partition(input[side], input, key, controller.signal);
      outstanding.delete(side);
      if (side === 'left' && input.retainLeftCount && !independent.some(item => item.source === 'left')) {
        const protectedUnits = new Set(groups.flatMap(row => row.token === null ? [] : [row.token]));
        if (protectedUnits.size >= input.minimumCellSize) {
          independent.push({source:'left',count:groups.reduce((count,row)=>count+row.count,0n).toString()});
        }
      }
      return groups;
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof JoinFailure) throw new JoinFailure(error.reason, side);
      const failure = error as { code?: string; message?: string } | null;
      const reason = failure?.message === 'cross_source_input_limit' ? 'cross_source_input_limit'
        : failure?.message === 'cross_source_filter_unsupported' ? 'cross_source_filter_unsupported'
        : failure?.message === 'source_query_timeout' || ['57014', 'ETIMEOUT', 'SOURCE_QUERY_TIMEOUT'].includes(failure?.code ?? '')
          ? 'source_query_timeout' : 'source_read_failed';
      throw new JoinFailure(reason, side);
    }
  };
  try {
    const leftRead = read('left');
    const rightRead = read('right').catch(async error => {
      // An explicitly requested independent result can still be disclosed when the right read fails first.
      if (input.retainLeftCount) await leftRead.catch(() => undefined);
      throw error;
    });
    const [left, right] = await Promise.all([leftRead, rightRead]);
    const cells = await isolatedWorker({ id: randomUUID(), kind: input.kind, metric: input.metric, limits: input.limits,
      minimumCellSize: input.minimumCellSize, left, right }, controller.signal, input.observeWorker);
    return { state: 'COMPLETED', cells, attempts, independentEvidence: independent };
  } catch (error) {
    const reason = error instanceof JoinFailure ? error.reason : 'cross_source_worker_failed';
    const missing = (error instanceof JoinFailure ? error.side : undefined) ??
      (outstanding.size === 2 ? 'both' : outstanding.values().next().value);
    return { state: reason === 'cross_source_cancelled' ? 'CANCELLED' : independent.length ? 'PARTIAL' : 'FAILED',
      reason, ...(missing ? { missing } : {}), attempts, independentEvidence: independent };
  } finally {
    clearTimeout(timer);
    controller.abort();
    input.signal?.removeEventListener('abort', cancel);
    key.fill(0);
  }
}

export type { CrossSourceCell, CrossSourceLimits, CrossSourceMetric } from './cross-source-protocol.js';
