-- Compliance read models: legal orders executed on the network, and the alerts of transaction monitoring
-- with the review of each one.

-- Text of a bytes32 code packed by the SDK (toCode, toReference), or the hex itself when the value is a
-- hash or is not printable: the same rule as the SDK's fromCode.
CREATE FUNCTION code_text(code text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN code ~ '^0x(00)+$' THEN ''
        WHEN code ~ '^0x([2-6][0-9a-f]|7[0-9a-e])+(00)*$'
            THEN convert_from(decode(regexp_replace(substr(code, 3), '(00)+$', ''), 'hex'), 'UTF8')
        ELSE code
    END;
$$;

-- One row per ForcedTransfer event. The funds move with a Transfer event of their own; this names the
-- order behind the movement.
CREATE TABLE legal_orders (
    tx_hash       text        NOT NULL,
    log_index     integer     NOT NULL,
    block_number  bigint      NOT NULL,
    block_time    timestamptz NOT NULL,
    from_address  text        NOT NULL,
    to_address    text        NOT NULL,
    amount        bigint      NOT NULL CHECK (amount >= 0),
    order_ref     text        NOT NULL,
    officer       text        NOT NULL,
    PRIMARY KEY (tx_hash, log_index)
);
CREATE INDEX legal_orders_from_idx ON legal_orders (from_address, block_time DESC);

-- Orders executed before this table existed are in the event log.
INSERT INTO legal_orders (tx_hash, log_index, block_number, block_time, from_address, to_address, amount,
                          order_ref, officer)
SELECT tx_hash, log_index, block_number, block_time, lower(args ->> 'from'), lower(args ->> 'to'),
       (args ->> 'amount')::bigint, code_text(lower(args ->> 'orderRef')), lower(args ->> 'officer')
  FROM chain_events
 WHERE contract = 'token' AND event_name = 'ForcedTransfer';

-- Alerts of transaction monitoring. A rule looks at the activity of one customer wallet during one business
-- day in Dhaka. A compliance officer closes each alert as Cleared, when the activity is explained, or as
-- Reported, when a suspicious transaction report goes to the financial intelligence unit. Alerts and their
-- reviews are records of the service, like the audit log: no foreign key ties them to the read models, so
-- rebuilding those from the chain keeps every decision.
CREATE TABLE monitoring_alerts (
    id                bigserial   PRIMARY KEY,
    rule              text        NOT NULL CHECK (rule IN ('CashThreshold', 'PassThrough', 'HighVelocity')),
    wallet            text        NOT NULL,
    business_date     date        NOT NULL,
    -- The total that crossed the threshold, and the number of movements behind it.
    amount            bigint      NOT NULL CHECK (amount >= 0),
    movements         integer     NOT NULL CHECK (movements >= 0),
    details           jsonb       NOT NULL DEFAULT '{}',
    last_movement_at  timestamptz NOT NULL,
    raised_at         timestamptz NOT NULL DEFAULT now(),
    status            text        NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Cleared', 'Reported')),
    reviewed_by       text,
    reviewed_at       timestamptz,
    review_note       text,
    UNIQUE (rule, wallet, business_date),
    CHECK (status = 'Open' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL)),
    CHECK (status <> 'Open' OR (reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL))
);
CREATE INDEX monitoring_alerts_status_idx ON monitoring_alerts (status, business_date DESC);

-- Last movement the monitoring rules have looked at.
CREATE TABLE monitoring_cursor (
    id                smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    last_transfer_id  bigint   NOT NULL
);
INSERT INTO monitoring_cursor (id, last_transfer_id) VALUES (1, 0);
