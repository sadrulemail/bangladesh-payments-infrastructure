/**
 * Runs the monitoring rules over the movements the indexer has added since the last scan. A customer wallet
 * touched by a new movement is evaluated over its whole business day in Dhaka, so an alert describes the
 * day as it stands. Alerts are keyed by rule, wallet and day: a later movement updates an open alert instead
 * of raising a second one, and an alert that was already reviewed stays as the officer left it.
 */
import { CUSTOMER_TIERS } from "@takarail/sdk";

import { query, queryOne, transaction } from "../db/pool";
import { toJson } from "../lib/json";
import { type DailyActivity, evaluateActivity } from "./rules";

interface ActivityRow {
  wallet: string;
  businessDate: string;
  tier: string;
  cashIn: string;
  cashOut: string;
  cashMovements: number;
  received: string;
  sent: string;
  incoming: number;
  outgoing: number;
  lastMovementAt: string;
}

/**
 * The day of each customer wallet touched by a movement after `$1`, up to `$2`. Cash is a movement from or
 * to the settlement account of an institution. Day bounds are midnight in Dhaka.
 */
const ACTIVITY = `
  WITH touched AS (
    SELECT DISTINCT a.address AS wallet, a.tier, dhaka_date(t.block_time) AS business_date
      FROM token_transfers t
      JOIN accounts a ON a.address IN (t.from_address, t.to_address)
     WHERE t.id > $1 AND t.id <= $2
       AND t.from_address <> t.to_address
       AND a.tier = ANY ($3::text[])
  )
  SELECT w.wallet, w.business_date::text AS business_date, w.tier,
         COALESCE(SUM(t.amount) FILTER (WHERE t.to_address = w.wallet AND src.tier = 'Institution'), 0)::bigint
           AS cash_in,
         COALESCE(SUM(t.amount) FILTER (WHERE t.from_address = w.wallet AND dst.tier = 'Institution'), 0)::bigint
           AS cash_out,
         (COUNT(*) FILTER (WHERE (t.to_address = w.wallet AND src.tier = 'Institution')
                              OR (t.from_address = w.wallet AND dst.tier = 'Institution')))::int AS cash_movements,
         COALESCE(SUM(t.amount) FILTER (WHERE t.to_address = w.wallet), 0)::bigint   AS received,
         COALESCE(SUM(t.amount) FILTER (WHERE t.from_address = w.wallet), 0)::bigint AS sent,
         (COUNT(*) FILTER (WHERE t.to_address = w.wallet))::int                      AS incoming,
         (COUNT(*) FILTER (WHERE t.from_address = w.wallet))::int                    AS outgoing,
         MAX(t.block_time) AS last_movement_at
    FROM touched w
    JOIN token_transfers t
      ON (t.from_address = w.wallet OR t.to_address = w.wallet)
     AND t.from_address <> t.to_address
     AND t.block_time >= w.business_date::timestamp AT TIME ZONE 'Asia/Dhaka'
     AND t.block_time < (w.business_date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka'
     AND t.id <= $2
    LEFT JOIN accounts src ON src.address = t.from_address
    LEFT JOIN accounts dst ON dst.address = t.to_address
   GROUP BY w.wallet, w.business_date, w.tier`;

const RAISE = `
  INSERT INTO monitoring_alerts (rule, wallet, business_date, amount, movements, details, last_movement_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (rule, wallet, business_date) DO UPDATE
     SET amount = EXCLUDED.amount, movements = EXCLUDED.movements, details = EXCLUDED.details,
         last_movement_at = EXCLUDED.last_movement_at
   WHERE monitoring_alerts.status = 'Open'
     AND (monitoring_alerts.amount, monitoring_alerts.movements)
         IS DISTINCT FROM (EXCLUDED.amount, EXCLUDED.movements)`;

const activityOf = (row: ActivityRow): DailyActivity => ({
  tier: row.tier,
  cashIn: BigInt(row.cashIn),
  cashOut: BigInt(row.cashOut),
  cashMovements: row.cashMovements,
  received: BigInt(row.received),
  sent: BigInt(row.sent),
  incoming: row.incoming,
  outgoing: row.outgoing,
});

/** Evaluates the movements added since the last scan. Returns the number of alerts raised or updated. */
export async function scanActivity(): Promise<number> {
  return transaction(async (db) => {
    // The lock keeps a second instance of the API from evaluating the same movements at the same time.
    const cursor = await queryOne<{ lastTransferId: string }>(
      db,
      "SELECT last_transfer_id FROM monitoring_cursor WHERE id = 1 FOR UPDATE",
    );
    const latest = await queryOne<{ id: string | null }>(db, "SELECT MAX(id) AS id FROM token_transfers");
    const from = BigInt(cursor?.lastTransferId ?? 0);
    const to = BigInt(latest?.id ?? 0);
    if (to <= from) return 0;

    const days = await query<ActivityRow>(db, ACTIVITY, [from, to, CUSTOMER_TIERS]);
    let raised = 0;
    for (const day of days) {
      for (const alert of evaluateActivity(activityOf(day))) {
        const result = await db.query(RAISE, [
          alert.rule,
          day.wallet,
          day.businessDate,
          alert.amount,
          alert.movements,
          toJson(alert.details),
          day.lastMovementAt,
        ]);
        raised += result.rowCount ?? 0;
      }
    }
    await db.query("UPDATE monitoring_cursor SET last_transfer_id = $1 WHERE id = 1", [to]);
    return raised;
  });
}
