import assert from "node:assert/strict";

import { canonicalJson, commandFingerprint, idempotencyKeyOf } from "../src/http/idempotency";
import { AppError } from "../src/lib/errors";

const refusedWith400 = (error: unknown) => error instanceof AppError && error.status === 400;

describe("Idempotency keys", () => {
  it("takes a UUID or a reference of the client's own system", () => {
    assert.equal(idempotencyKeyOf("0b6f2c1e-6a4d-4b1e-9d3c-2f1a7e5b8c90"), "0b6f2c1e-6a4d-4b1e-9d3c-2f1a7e5b8c90");
    assert.equal(idempotencyKeyOf("CASHIN/2026/000184"), "CASHIN/2026/000184");
    assert.equal(idempotencyKeyOf("k".repeat(8)), "k".repeat(8));
    assert.equal(idempotencyKeyOf("k".repeat(128)), "k".repeat(128));
  });

  it("is optional", () => {
    assert.equal(idempotencyKeyOf(undefined), undefined);
  });

  it("refuses a key that is too short, too long, holds a space or was sent twice", () => {
    const malformed = [
      "",
      "k".repeat(7),
      "k".repeat(129),
      "cash in 0001",
      "cashin-0001, cashin-0002",
      ["cashin-0001", "cashin-0002"],
      "ক্যাশইন-০০০১",
    ];
    for (const header of malformed) assert.throws(() => idempotencyKeyOf(header), refusedWith400);
  });
});

describe("Command fingerprints", () => {
  it("reads one command the same way whatever the order of its fields", () => {
    const first = commandFingerprint("POST", "/v1/payments/transfer", {
      to: "0x6c3e",
      amount: "2500.00",
      note: { purpose: "FAMI", ref: "EID-2026" },
    });
    const second = commandFingerprint("post", "/v1/payments/transfer", {
      note: { ref: "EID-2026", purpose: "FAMI" },
      amount: "2500.00",
      to: "0x6c3e",
    });

    assert.equal(first, second);
    assert.match(first, /^[0-9a-f]{64}$/);
  });

  it("tells commands apart by method, path and body", () => {
    const cashIn = commandFingerprint("POST", "/v1/accounts/0x6c3e/cash-in", { amount: "2500.00" });

    assert.notEqual(cashIn, commandFingerprint("POST", "/v1/accounts/0x9a41/cash-in", { amount: "2500.00" }));
    assert.notEqual(cashIn, commandFingerprint("POST", "/v1/accounts/0x6c3e/cash-out", { amount: "2500.00" }));
    assert.notEqual(cashIn, commandFingerprint("POST", "/v1/accounts/0x6c3e/cash-in", { amount: "2500.01" }));
    assert.notEqual(cashIn, commandFingerprint("PUT", "/v1/accounts/0x6c3e/cash-in", { amount: "2500.00" }));
  });

  it("reads a command without a body as one with an empty body", () => {
    assert.equal(
      commandFingerprint("POST", "/v1/disbursements/7/approve", undefined),
      commandFingerprint("POST", "/v1/disbursements/7/approve", {}),
    );
  });

  it("keeps the order of a list and leaves out fields without a value", () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
    assert.equal(
      canonicalJson({ payouts: [{ amount: "10.00", account: "0x6c3e" }], note: null, memo: undefined }),
      '{"note":null,"payouts":[{"account":"0x6c3e","amount":"10.00"}]}',
    );
  });
});
