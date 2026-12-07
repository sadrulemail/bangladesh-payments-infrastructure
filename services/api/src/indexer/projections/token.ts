import { fromCode } from "@takarail/sdk";
import { type Address, type Hex, zeroAddress } from "viem";

import { postTransfer } from "../../ledger/posting";
import { type Projection, type ProjectionMap, lower } from "../types";

/** Records the movement and posts it to the ledger in the same transaction. */
const transfer: Projection<{ from: Address; to: Address; value: bigint }> = async (db, event) => {
  const { args, blockNumber, blockTime, txHash, logIndex } = event;
  await db.query(
    `INSERT INTO token_transfers (block_number, block_time, tx_hash, log_index, from_address, to_address, amount)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [blockNumber, blockTime, txHash, logIndex, lower(args.from), lower(args.to), args.value],
  );

  if (args.value === 0n) return;
  await postTransfer(db, {
    from: args.from === zeroAddress ? null : lower(args.from),
    to: args.to === zeroAddress ? null : lower(args.to),
    amount: args.value,
    blockNumber,
    postedAt: blockTime,
    txHash,
    logIndex,
  });
};

/** A legal order moves the funds with a Transfer event of its own; this records the order behind it. */
const forcedTransfer: Projection<{
  from: Address;
  to: Address;
  amount: bigint;
  orderRef: Hex;
  officer: Address;
}> = async (db, { args, blockNumber, blockTime, txHash, logIndex }) => {
  await db.query(
    `INSERT INTO legal_orders
       (tx_hash, log_index, block_number, block_time, from_address, to_address, amount, order_ref, officer)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      txHash,
      logIndex,
      blockNumber,
      blockTime,
      lower(args.from),
      lower(args.to),
      args.amount,
      fromCode(args.orderRef),
      lower(args.officer),
    ],
  );
};

export const tokenProjections = { Transfer: transfer, ForcedTransfer: forcedTransfer } as ProjectionMap;
