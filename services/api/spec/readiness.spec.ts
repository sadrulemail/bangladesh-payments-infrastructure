import assert from "node:assert/strict";

import { readinessOf, within } from "../src/http/readiness";

const healthy = { database: true, headBlock: 1_240n, indexedBlock: 1_236n, confirmations: 0, maxLagBlocks: 20 };

describe("Readiness", () => {
  it("is ready while both dependencies answer and the read models follow the chain closely", () => {
    assert.deepEqual(readinessOf(healthy), {
      status: "ready",
      database: "up",
      chain: "up",
      headBlock: 1_240n,
      indexedBlock: 1_236n,
      blocksBehind: 4n,
    });
  });

  it("allows the configured lag and not one block more", () => {
    assert.equal(readinessOf({ ...healthy, headBlock: 1_256n }).status, "ready");
    assert.equal(readinessOf({ ...healthy, headBlock: 1_257n }).status, "unavailable");
  });

  it("measures the lag from the block the indexer aims at, not from the head", () => {
    // With 12 confirmations the indexer aims at block 1228, which it has already passed.
    assert.equal(readinessOf({ ...healthy, confirmations: 12 }).blocksBehind, 0n);
    assert.equal(readinessOf({ ...healthy, headBlock: 1_268n, confirmations: 12 }).blocksBehind, 20n);
  });

  it("is unavailable while the database or the chain node does not answer", () => {
    assert.equal(readinessOf({ ...healthy, database: false }).database, "down");
    assert.equal(readinessOf({ ...healthy, database: false }).status, "unavailable");
    assert.deepEqual(readinessOf({ ...healthy, headBlock: null }), {
      status: "unavailable",
      database: "up",
      chain: "down",
      headBlock: null,
      indexedBlock: 1_236n,
      blocksBehind: null,
    });
  });
});

describe("Probe deadline", () => {
  it("passes on the answer of a dependency that answers in time", async () => {
    assert.equal(await within(Promise.resolve(1_240n), 50, null), 1_240n);
  });

  it("falls back when a dependency fails", async () => {
    assert.equal(await within(Promise.reject(new Error("connection refused")), 50, false), false);
  });

  it("falls back when a dependency does not answer in time", async () => {
    const silent = new Promise<boolean>(() => undefined);
    assert.equal(await within(silent, 20, false), false);
  });
});
