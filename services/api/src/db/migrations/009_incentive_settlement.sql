-- An incentive deferred because the pool was short is paid later, in a transaction of its own. Keep when and
-- in which transaction, so a statement can name the payment and the console can show it.
ALTER TABLE remittances
    ADD COLUMN incentive_settled_at timestamptz,
    ADD COLUMN incentive_tx_hash    text;

-- Incentives settled before these columns existed are in the event log.
UPDATE remittances r
   SET incentive_settled_at = e.block_time, incentive_tx_hash = e.tx_hash
  FROM chain_events e
 WHERE e.contract = 'gateway'
   AND e.event_name = 'IncentiveSettled'
   AND (e.args ->> 'id')::bigint = r.id;
