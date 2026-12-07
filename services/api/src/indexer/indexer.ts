/**
 * Event indexer. Follows the chain from the deployment block, decodes the events of the TakaRail
 * contracts and applies them to the read models and to the ledger.
 *
 * A batch of blocks is applied in one database transaction together with the cursor, so the read
 * models always describe the chain exactly up to the cursor block: a crash replays nothing twice and
 * skips nothing. The indexer stays `CONFIRMATIONS` blocks behind the head; on a network with
 * immediate finality that is zero and no rollback handling is needed.
 */
import { type ContractName, abis } from "@takarail/sdk";
import { type Abi, BlockNotFoundError, type Hex, type Log, decodeEventLog } from "viem";

import { allAddresses, contractNameOf, deployment, publicClient } from "../chain/network";
import { config } from "../config";
import { type Queryable, pool, queryOne, transaction } from "../db/pool";
import { toJson } from "../lib/json";
import { disbursementProjections } from "./projections/disbursements";
import { paymentProjections } from "./projections/payments";
import { registryProjections } from "./projections/registry";
import { remittanceProjections } from "./projections/remittances";
import { reserveProjections } from "./projections/reserve";
import { tokenProjections } from "./projections/token";
import type { ChainEvent, ProjectionMap } from "./types";

const BLOCKS_PER_BATCH = 500n;

const projections: Record<ContractName, ProjectionMap> = {
  registry: registryProjections,
  token: tokenProjections,
  controller: reserveProjections,
  paymentSwitch: paymentProjections,
  gateway: remittanceProjections,
  hub: disbursementProjections,
};

interface Waiter {
  block: bigint;
  resolve: () => void;
}

interface IndexedBlock {
  /** Block timestamp as an ISO string. */
  time: string;
  hash: Hex;
}

interface SavedCursor {
  blockNumber: string;
  blockTime: string | null;
  /** Null for a cursor written before block hashes were kept. */
  blockHash: Hex | null;
}

export class Indexer {
  private cursor = BigInt(deployment.startBlock) - 1n;
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private waiters: Waiter[] = [];
  private stopped = true;

  /** Last block whose events are reflected in the read models. */
  get position(): bigint {
    return this.cursor;
  }

  async start(): Promise<void> {
    const saved = await queryOne<SavedCursor>(
      pool,
      "SELECT block_number, block_time, block_hash FROM indexer_cursor WHERE id = 1",
    );
    if (saved) {
      await this.verifyChain(saved);
      this.cursor = BigInt(saved.blockNumber);
    }
    this.stopped = false;
    await this.poll();
    this.schedule();
  }

  /** Stops polling and waits for a pass in progress, so its transaction is not cut short. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.polling?.catch(() => undefined);
  }

  /** Resolves once the read models include `block`. Used to give commands read-your-writes. */
  async caughtUpTo(block: bigint, timeoutMs = 20_000): Promise<void> {
    if (this.cursor >= block) return;
    let waiter: Waiter | undefined;
    let timer: NodeJS.Timeout | undefined;
    const reached = new Promise<void>((resolve) => {
      waiter = { block, resolve };
      this.waiters.push(waiter);
    });
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`The indexer did not reach block ${block} in time`)), timeoutMs);
      timer.unref();
    });
    // A pass that fails is reported and retried by the scheduled loop; this caller keeps waiting.
    this.poll().catch(() => undefined);
    try {
      await Promise.race([reached, expired]);
    } finally {
      clearTimeout(timer);
      this.waiters = this.waiters.filter((item) => item !== waiter);
    }
  }

  /** Runs one pass. Concurrent callers share the pass that is already running. */
  poll(): Promise<void> {
    this.polling ??= this.advance().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.poll()
        .catch((error) => console.error("Indexer pass failed", error))
        .finally(() => this.schedule());
    }, config.chain.pollMs);
    this.timer.unref();
  }

  private async advance(): Promise<void> {
    const head = (await publicClient.getBlockNumber()) - BigInt(config.chain.confirmations);
    while (this.cursor < head) {
      const from = this.cursor + 1n;
      const to = from + BLOCKS_PER_BATCH - 1n < head ? from + BLOCKS_PER_BATCH - 1n : head;
      await this.applyRange(from, to);
      this.cursor = to;
      this.release();
    }
  }

  private async applyRange(from: bigint, to: bigint): Promise<void> {
    const logs = await publicClient.getLogs({ address: allAddresses, fromBlock: from, toBlock: to });
    const blocks = await this.blocks([...logs.map((log) => log.blockNumber), to]);
    const events = logs
      .map((log) => this.decode(log, blocks))
      .filter((event): event is ChainEvent => event !== undefined);
    const last = blocks.get(to);

    await transaction(async (db) => {
      for (const event of events) await this.apply(db, event);
      await db.query(
        `INSERT INTO indexer_cursor (id, block_number, block_time, block_hash, updated_at)
         VALUES (1, $1, $2, $3, now())
         ON CONFLICT (id) DO UPDATE
           SET block_number = EXCLUDED.block_number, block_time = EXCLUDED.block_time,
               block_hash = EXCLUDED.block_hash, updated_at = now()`,
        [to, last?.time, last?.hash],
      );
    });
  }

  private async apply(db: Queryable, event: ChainEvent): Promise<void> {
    await db.query(
      `INSERT INTO chain_events (block_number, block_time, tx_hash, log_index, contract, event_name, args)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        event.blockNumber,
        event.blockTime,
        event.txHash,
        event.logIndex,
        event.contract,
        event.name,
        toJson(event.args),
      ],
    );
    const projection = projections[event.contract][event.name];
    if (projection) await projection(db, event as ChainEvent<never>);
  }

  private decode(log: Log, blocks: Map<bigint, IndexedBlock>): ChainEvent | undefined {
    const contract = contractNameOf(log.address);
    if (!contract || log.blockNumber === null || log.transactionHash === null || log.logIndex === null) {
      return undefined;
    }
    try {
      // Decoded against the plain Abi type: one generic decoder for every contract, not a union per event.
      const abi: Abi = abis[contract];
      const decoded = decodeEventLog({ abi, data: log.data, topics: log.topics });
      if (!decoded.eventName) return undefined;
      return {
        contract,
        name: decoded.eventName,
        args: (decoded.args ?? {}) as unknown as Record<string, unknown>,
        blockNumber: log.blockNumber,
        blockTime: blocks.get(log.blockNumber)?.time as string,
        txHash: log.transactionHash,
        logIndex: log.logIndex,
      };
    } catch {
      // An event that is not part of the published ABI carries nothing the read models need.
      return undefined;
    }
  }

  private async blocks(blockNumbers: (bigint | null)[]): Promise<Map<bigint, IndexedBlock>> {
    const distinct = [...new Set(blockNumbers.filter((value): value is bigint => value !== null))];
    const blocks = await Promise.all(distinct.map((blockNumber) => publicClient.getBlock({ blockNumber })));
    return new Map(
      blocks.map((block) => [
        block.number,
        { time: new Date(Number(block.timestamp) * 1000).toISOString(), hash: block.hash },
      ]),
    );
  }

  /**
   * Refuses to go on when the node no longer has the block the read models end at: a local node that
   * restarted, or a reorganisation deeper than `CONFIRMATIONS`. Extending the read models would mix the
   * events of two chains.
   */
  private async verifyChain(saved: SavedCursor): Promise<void> {
    const blockNumber = BigInt(saved.blockNumber);
    const block = await publicClient.getBlock({ blockNumber }).catch((error: unknown) => {
      if (error instanceof BlockNotFoundError) return null;
      throw error;
    });
    // A cursor written before block hashes were kept is compared by the time of its block instead.
    const same =
      block !== null &&
      (saved.blockHash !== null
        ? block.hash === saved.blockHash
        : saved.blockTime === null || new Date(Number(block.timestamp) * 1000).toISOString() === saved.blockTime);
    if (same) return;

    const found = block
      ? `block ${blockNumber} of the node is a different block`
      : `the node has no block ${blockNumber}`;
    throw new Error(
      `The database holds read models of another chain: ${found}. Reset the database ("docker compose down -v", ` +
        `then "pnpm db:up" and "pnpm seed"), or connect the API to the chain it indexed.`,
    );
  }

  private release(): void {
    const ready = this.waiters.filter((waiter) => waiter.block <= this.cursor);
    this.waiters = this.waiters.filter((waiter) => waiter.block > this.cursor);
    for (const waiter of ready) waiter.resolve();
  }
}

export const indexer = new Indexer();
