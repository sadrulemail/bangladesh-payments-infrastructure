/**
 * Idempotency keys of commands. A client may send an `Idempotency-Key` header with any command; repeating
 * the command with the same key returns the first answer instead of settling it a second time. This module
 * reads the key and fingerprints the command; `idempotency-store.ts` keeps the answers.
 */
import { createHash } from "node:crypto";

import { badRequest } from "../lib/errors";

export const IDEMPOTENCY_HEADER = "idempotency-key";
/** Set on an answer that was stored for an earlier request with the same key. */
export const REPLAY_HEADER = "idempotent-replayed";

/** Printable characters without spaces, such as a UUID or a reference of the client's own system. */
const KEY = /^[\x21-\x7e]{8,128}$/;

/**
 * Reads the key of a request, or undefined when the client sent none. A header sent twice arrives joined
 * by a comma and a space, so it is refused like any other malformed key.
 */
export function idempotencyKeyOf(header: string | string[] | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (typeof header !== "string" || KEY.exec(header) === null) {
    throw badRequest("The Idempotency-Key header takes 8 to 128 printable characters without spaces");
  }
  return header;
}

/** JSON with the keys of every object in a fixed order, so one command always reads the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Fingerprint of a command: its method, its path and its body. A key used again with a different
 * fingerprint names another command and is refused. A command without a body reads as an empty one.
 */
export function commandFingerprint(method: string, url: string, body: unknown): string {
  return createHash("sha256")
    .update(`${method.toUpperCase()} ${url}\n${canonicalJson(body ?? {})}`)
    .digest("hex");
}
