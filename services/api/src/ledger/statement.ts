/**
 * Account statement: the movements of one wallet over a period, each described from the wallet's side, with
 * the balance after it. The route reads the movements and what the read models know about the transaction
 * behind each one; this module words them and keeps the running balance, so both are covered by specs.
 */

/** One movement of the wallet, with what is known about the transaction behind it. Amounts in poisha. */
export interface StatementMovement {
  /** Block time, ISO 8601. */
  bookedAt: string;
  txHash: string;
  amount: bigint;
  incoming: boolean;
  counterparty: string;
  counterpartyLabel: string | null;
  /** Contract of the network on the other side, such as `paymentSwitch`. */
  counterpartyModule: string | null;
  /** Institution whose settlement account is on the other side: the movement is cash. */
  counterpartyInstitution: string | null;
  /** Reference of the legal order that moved the funds. */
  orderRef: string | null;
  paymentId: string | null;
  paymentKind: string | null;
  merchantName: string | null;
  payerLabel: string | null;
  payeeLabel: string | null;
  /** Payment whose refund this movement is. */
  refundOf: string | null;
  /** Remittance paid out to the wallet. */
  remittanceId: string | null;
  originatorName: string | null;
  /** Remittance whose deferred incentive this movement pays. */
  incentiveOf: string | null;
  /** Disbursement batch the wallet funded or was paid from. */
  batchRef: string | null;
}

export interface StatementLine {
  bookedAt: string;
  description: string;
  counterparty: string;
  counterpartyLabel: string | null;
  moneyIn: bigint;
  moneyOut: bigint;
  /** Balance after the movement. */
  balance: bigint;
  txHash: string;
}

export interface StatementTotals {
  openingBalance: bigint;
  closingBalance: bigint;
  totalIn: bigint;
  totalOut: bigint;
  lines: StatementLine[];
}

/** Issuance mints from the zero address; redemption burns from the reserve controller's own wallet. */
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/** What a movement was, in the words of the wallet holder. */
export function describeMovement(movement: StatementMovement): string {
  const { incoming } = movement;
  const party = movement.counterpartyLabel ?? shortAddress(movement.counterparty);

  if (movement.counterparty === ZERO_ADDRESS) {
    return incoming ? "Issued by the reserve controller" : "Withdrawn from circulation";
  }
  if (movement.orderRef !== null) {
    return incoming ? `Legal order ${movement.orderRef} from ${party}` : `Legal order ${movement.orderRef} to ${party}`;
  }
  if (movement.counterpartyInstitution !== null) {
    return incoming
      ? `Cash-in at ${movement.counterpartyInstitution}`
      : `Cash-out at ${movement.counterpartyInstitution}`;
  }

  switch (movement.counterpartyModule) {
    case "paymentSwitch":
      if (movement.refundOf !== null) {
        return incoming
          ? `Refund of payment ${movement.refundOf}`
          : `Refund of payment ${movement.refundOf} to the customer`;
      }
      if (movement.paymentKind === "merchant") {
        return incoming
          ? `Payment from ${movement.payerLabel ?? "a customer"}`
          : `Payment to ${movement.merchantName ?? "a merchant"}`;
      }
      if (movement.paymentKind === "person") {
        return incoming
          ? `Transfer from ${movement.payerLabel ?? "a customer"}`
          : `Transfer to ${movement.payeeLabel ?? "a customer"}`;
      }
      return incoming ? "Received through the payment switch" : "Paid through the payment switch";
    case "gateway":
      if (movement.incentiveOf !== null) return `Incentive on remittance ${movement.incentiveOf}`;
      if (movement.remittanceId !== null && incoming) {
        return `Remittance ${movement.remittanceId} from ${movement.originatorName ?? "abroad"}`;
      }
      return incoming ? "Received from the remittance gateway" : "Sent to the remittance gateway";
    case "hub":
      if (movement.batchRef !== null) {
        return incoming ? `Payout of batch ${movement.batchRef}` : `Funding of batch ${movement.batchRef}`;
      }
      return incoming ? "Returned by the disbursement hub" : "Sent to the disbursement hub";
    case "controller":
      // The controller pays a wallet only to return a redemption it rejected.
      return incoming ? "Redemption returned by the reserve controller" : "Redemption at the reserve controller";
    default:
      return incoming ? `Transfer from ${party}` : `Transfer to ${party}`;
  }
}

/** Lines of a statement, in the order of the movements, with the balance after each one. */
export function buildStatement(openingBalance: bigint, movements: readonly StatementMovement[]): StatementTotals {
  let balance = openingBalance;
  let totalIn = 0n;
  let totalOut = 0n;
  const lines = movements.map((movement): StatementLine => {
    if (movement.incoming) {
      balance += movement.amount;
      totalIn += movement.amount;
    } else {
      balance -= movement.amount;
      totalOut += movement.amount;
    }
    return {
      bookedAt: movement.bookedAt,
      description: describeMovement(movement),
      counterparty: movement.counterparty,
      counterpartyLabel: movement.counterpartyLabel ?? movement.counterpartyInstitution,
      moneyIn: movement.incoming ? movement.amount : 0n,
      moneyOut: movement.incoming ? 0n : movement.amount,
      balance,
      txHash: movement.txHash,
    };
  });
  return { openingBalance, closingBalance: balance, totalIn, totalOut, lines };
}

/** The calendar date `days` after `date`, both as YYYY-MM-DD. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}
