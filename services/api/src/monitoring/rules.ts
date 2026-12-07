/**
 * Transaction monitoring rules. Each rule looks at the activity of one customer wallet during one business
 * day in Dhaka and raises an alert for a compliance officer to review. The cash threshold follows the
 * reporting practice of Bangladesh: cash transactions of ৳10 lakh or more in a day are reported to the BFIU.
 */

export const MONITORING_RULES = ["CashThreshold", "PassThrough", "HighVelocity"] as const;
export type MonitoringRule = (typeof MONITORING_RULES)[number];

export const ALERT_STATUSES = ["Open", "Cleared", "Reported"] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

/** Activity of one customer wallet during one business day. Amounts are in poisha. */
export interface DailyActivity {
  tier: string;
  /** Received from the settlement account of an institution: cash paid in at a branch or an agent. */
  cashIn: bigint;
  /** Sent to the settlement account of an institution: cash taken out. */
  cashOut: bigint;
  cashMovements: number;
  /** Everything received, cash included. */
  received: bigint;
  /** Everything sent, cash included. */
  sent: bigint;
  incoming: number;
  outgoing: number;
}

export interface Thresholds {
  /** Cash paid in, or taken out, during one day that is reported as a cash transaction. */
  cash: bigint;
  /** Funds an individual receives from other parties during one day before a pass-through is looked for. */
  passThroughInflow: bigint;
  /** Share of those funds, in basis points, sent on to other parties during the same day. */
  passThroughShareBps: bigint;
  /** Outgoing movements of a Basic wallet during one day. */
  basicOutgoingMovements: number;
}

export const THRESHOLDS: Thresholds = {
  cash: 10_00_000_00n, // ৳10,00,000.00
  passThroughInflow: 1_00_000_00n, // ৳1,00,000.00
  passThroughShareBps: 9_000n, // 90%
  basicOutgoingMovements: 10,
};

export interface RaisedAlert {
  rule: MonitoringRule;
  /** The total that crossed the threshold. */
  amount: bigint;
  /** Movements behind that total. */
  movements: number;
  details: Record<string, string | number>;
}

/** A pass-through is looked for in the wallets of people, not in those of businesses. */
const INDIVIDUAL_TIERS: ReadonlySet<string> = new Set(["Basic", "Full"]);

export function evaluateActivity(activity: DailyActivity, thresholds: Thresholds = THRESHOLDS): RaisedAlert[] {
  const alerts: RaisedAlert[] = [];

  const cash = activity.cashIn > activity.cashOut ? activity.cashIn : activity.cashOut;
  if (cash >= thresholds.cash) {
    alerts.push({
      rule: "CashThreshold",
      amount: cash,
      movements: activity.cashMovements,
      details: { cashIn: activity.cashIn.toString(), cashOut: activity.cashOut.toString() },
    });
  }

  // A wallet that passes on most of what other parties send it on the same day works as a conduit, the
  // pattern of a money mule. Cash is left out: taking a remittance out in cash is ordinary.
  const inflow = activity.received - activity.cashIn;
  const onward = activity.sent - activity.cashOut;
  if (
    INDIVIDUAL_TIERS.has(activity.tier) &&
    inflow > 0n &&
    inflow >= thresholds.passThroughInflow &&
    onward * 10_000n >= inflow * thresholds.passThroughShareBps
  ) {
    alerts.push({
      rule: "PassThrough",
      amount: inflow,
      movements: activity.incoming + activity.outgoing - activity.cashMovements,
      details: {
        received: inflow.toString(),
        sentOn: onward.toString(),
        sharePercent: Number((onward * 10_000n) / inflow) / 100,
      },
    });
  }

  if (activity.tier === "Basic" && activity.outgoing >= thresholds.basicOutgoingMovements) {
    alerts.push({
      rule: "HighVelocity",
      amount: activity.sent,
      movements: activity.outgoing,
      details: { outgoing: activity.outgoing, sent: activity.sent.toString() },
    });
  }

  return alerts;
}
