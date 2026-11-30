export type CrossSourceLimits = {
  inputRows: number;
  inputBytes: number;
  groups: number;
  intermediateRows: number;
  cells: number;
  memoryMiB: number;
  attemptMs: number;
};

export type CrossSourceMetric = 'right_totals' | 'unmatched_left' | 'matched_left_keys';
export type CrossSourceKind = 'inner' | 'left';

export type PartitionGroup = {
  token: string | null;
  group: string | null;
  count: bigint;
  amountMinor: bigint;
};

export type CrossSourceCell = {
  leftGroup: string | null;
  rightGroup: string | null;
  count: string | null;
  amountMinor: string | null;
  suppression: 'primary' | 'complementary' | null;
};

export type WorkerRequest = {
  id: string;
  kind: CrossSourceKind;
  metric: CrossSourceMetric;
  limits: CrossSourceLimits;
  minimumCellSize: number;
  left: PartitionGroup[];
  right: PartitionGroup[];
};

export type WorkerFailure = 'cross_source_many_to_many' | 'cross_source_measure_grain'
  | 'cross_source_intermediate_limit' | 'cross_source_result_limit' | 'cross_source_worker_failed' | 'cross_source_worker_memory_limit';

export type WorkerReply = { id: string; peakRssKiB: number } & ({ cells: CrossSourceCell[] } | { reason: WorkerFailure });
