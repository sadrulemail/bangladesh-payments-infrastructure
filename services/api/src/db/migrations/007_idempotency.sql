-- Answers of commands sent with an Idempotency-Key header. A client that repeats a command with the same
-- key, for instance after a connection dropped before the answer arrived, receives the first answer
-- instead of submitting a second transaction. Keys belong to the operator who used them and are kept
-- for a day.
CREATE TABLE idempotency_keys (
    operator         text        NOT NULL,
    idempotency_key  text        NOT NULL,
    -- SHA-256 of the method, the path and the body, so a key cannot be reused for another command.
    fingerprint      text        NOT NULL,
    -- Null while the first request is still being processed.
    status_code      integer,
    -- The answer as it was sent: json keeps its text, so a repeat receives exactly the same body.
    response         json,
    created_at       timestamptz NOT NULL DEFAULT now(),
    completed_at     timestamptz,
    PRIMARY KEY (operator, idempotency_key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
