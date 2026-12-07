/**
 * Readiness of the API to take traffic: the database and the chain node answer, and the read models are
 * at most a few blocks behind the chain. A load balancer sends requests only to a ready instance. An
 * instance that falls behind keeps settling the commands it receives, but its reads would be stale.
 */

export interface ReadinessProbe {
  /** Whether the database answered. */
  database: boolean;
  /** Head block of the chain, or null when the node did not answer. */
  headBlock: bigint | null;
  /** Last block reflected in the read models. */
  indexedBlock: bigint;
  /** Blocks the indexer stays behind the head on purpose. */
  confirmations: number;
  /** Largest lag, in blocks, at which the API still counts as ready. */
  maxLagBlocks: number;
}

export interface Readiness {
  status: "ready" | "unavailable";
  database: "up" | "down";
  chain: "up" | "down";
  headBlock: bigint | null;
  indexedBlock: bigint;
  /** Blocks the read models have yet to apply, or null when the chain node did not answer. */
  blocksBehind: bigint | null;
}

export function readinessOf(probe: ReadinessProbe): Readiness {
  const target = probe.headBlock === null ? null : probe.headBlock - BigInt(probe.confirmations);
  const blocksBehind = target === null ? null : target > probe.indexedBlock ? target - probe.indexedBlock : 0n;
  const ready = probe.database && blocksBehind !== null && blocksBehind <= BigInt(probe.maxLagBlocks);
  return {
    status: ready ? "ready" : "unavailable",
    database: probe.database ? "up" : "down",
    chain: probe.headBlock === null ? "down" : "up",
    headBlock: probe.headBlock,
    indexedBlock: probe.indexedBlock,
    blocksBehind,
  };
}

/**
 * Resolves to what `work` resolves to, or to `fallback` when it fails or takes longer than `ms`, so a
 * dependency that hangs makes the instance unavailable instead of stalling the probe.
 */
export async function within<T, F>(work: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work.catch(() => fallback), expired]);
  } finally {
    clearTimeout(timer);
  }
}
