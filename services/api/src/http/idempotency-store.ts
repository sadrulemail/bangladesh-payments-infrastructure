/**
 * Answers of commands sent with an Idempotency-Key header, kept in `idempotency_keys`.
 *
 * The first request with a key claims it and runs the command. A repeat of the same command receives the
 * stored answer, marked with the `idempotent-replayed` header, instead of settling it a second time. A
 * repeat that arrives while the first request is still running is told to wait (409), and a key sent
 * with a different command is refused (422), as the IETF Idempotency-Key draft describes.
 *
 * A refusal, such as invalid input or a transaction the network rejected, settled nothing: the key is
 * released so the client can correct the command and send it again under the same key. An unexpected
 * failure may come after the transaction settled, so its answer is kept like any other.
 */
import type { FastifyReply } from "fastify";
import { ZodError } from "zod";

import { pool, queryOne } from "../db/pool";
import { AppError } from "../lib/errors";
import { toJson } from "../lib/json";
import { REPLAY_HEADER } from "./idempotency";

/** How long an answer is kept. A key used again after that starts a new command. */
const RETENTION = "24 hours";

/** Kept for a command that failed unexpectedly: the body the error handler sends for it. */
const UNEXPECTED_ERROR = toJson({ error: { code: "INTERNAL", message: "Unexpected error" } });

interface StoredAnswer {
  fingerprint: string;
  statusCode: number | null;
  response: unknown;
}

type Claim = { kind: "claimed" } | { kind: "answered"; statusCode: number; response: unknown };

const inProgress = () =>
  new AppError(
    409,
    "COMMAND_IN_PROGRESS",
    "A command with this Idempotency-Key is still being processed. Send it again in a moment.",
    undefined,
    { "retry-after": "2" },
  );

/** Claims `key` for a new command, or returns the answer kept for an earlier request with it. */
async function claim(operator: string, key: string, fingerprint: string): Promise<Claim> {
  await pool.query("DELETE FROM idempotency_keys WHERE created_at < now() - $1::interval", [RETENTION]);

  // A first request that is refused releases its key, so a key that disappears between the two
  // statements is claimed again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const claimed = await pool.query(
      `INSERT INTO idempotency_keys (operator, idempotency_key, fingerprint)
       VALUES ($1, $2, $3)
       ON CONFLICT (operator, idempotency_key) DO NOTHING`,
      [operator, key, fingerprint],
    );
    if (claimed.rowCount === 1) return { kind: "claimed" };

    const stored = await queryOne<StoredAnswer>(
      pool,
      `SELECT fingerprint, status_code, response
         FROM idempotency_keys
        WHERE operator = $1 AND idempotency_key = $2`,
      [operator, key],
    );
    if (!stored) continue;
    if (stored.fingerprint !== fingerprint) {
      throw new AppError(422, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for another command");
    }
    if (stored.statusCode === null) throw inProgress();
    return { kind: "answered", statusCode: stored.statusCode, response: stored.response };
  }
  throw inProgress();
}

async function record(operator: string, key: string, statusCode: number, response: string): Promise<void> {
  await pool.query(
    `UPDATE idempotency_keys
        SET status_code = $3, response = $4::json, completed_at = now()
      WHERE operator = $1 AND idempotency_key = $2`,
    [operator, key, statusCode, response],
  );
}

async function release(operator: string, key: string): Promise<void> {
  await pool.query(
    "DELETE FROM idempotency_keys WHERE operator = $1 AND idempotency_key = $2 AND status_code IS NULL",
    [operator, key],
  );
}

/**
 * The client receives its answer whatever happens here. A key that cannot be updated stays claimed until
 * it expires, so a repeat is told that the command is in progress rather than running it twice.
 */
async function quietly(action: string, key: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (failure) {
    console.error(`Could not ${action} Idempotency-Key ${key}`, failure);
  }
}

/** A refusal settled nothing: the input was invalid, the action not allowed or the network rejected it. */
const isRefusal = (error: unknown) => error instanceof ZodError || (error instanceof AppError && error.status < 500);

/**
 * Runs `command` at most once for an operator and a key. Returns its answer, or the answer kept for an
 * earlier request with the same key and fingerprint.
 */
export async function runOnce(
  operator: string,
  key: string,
  fingerprint: string,
  reply: FastifyReply,
  command: () => Promise<unknown>,
): Promise<unknown> {
  const claimed = await claim(operator, key, fingerprint);
  if (claimed.kind === "answered") {
    void reply.status(claimed.statusCode).header(REPLAY_HEADER, "true");
    return claimed.response;
  }

  let answer: unknown;
  try {
    answer = await command();
  } catch (error) {
    if (isRefusal(error)) {
      await quietly("release", key, () => release(operator, key));
    } else {
      await quietly("record the failure under", key, () => record(operator, key, 500, UNEXPECTED_ERROR));
    }
    throw error;
  }
  const status = reply.statusCode;
  await quietly("record the answer under", key, () => record(operator, key, status, toJson(answer ?? null)));
  return answer;
}
