import assert from "node:assert/strict";

import { type DailyActivity, evaluateActivity } from "../src/monitoring/rules";

const taka = (amount: number) => BigInt(Math.round(amount * 100));

const quietDay: DailyActivity = {
  tier: "Full",
  cashIn: 0n,
  cashOut: 0n,
  cashMovements: 0,
  received: 0n,
  sent: 0n,
  incoming: 0,
  outgoing: 0,
};

const rulesOf = (activity: DailyActivity) => evaluateActivity(activity).map((alert) => alert.rule);

describe("Monitoring rules", () => {
  it("raises nothing on an ordinary day", () => {
    assert.deepEqual(rulesOf({ ...quietDay, received: taka(25_000), sent: taka(8_500), incoming: 1, outgoing: 3 }), []);
  });

  describe("cash threshold", () => {
    it("reports ৳10 lakh of cash paid in during one day, and not a poisha less", () => {
      const day = { ...quietDay, tier: "Corporate", received: taka(10_00_000), incoming: 2, cashMovements: 2 };

      assert.deepEqual(evaluateActivity({ ...day, cashIn: taka(10_00_000) }), [
        {
          rule: "CashThreshold",
          amount: taka(10_00_000),
          movements: 2,
          details: { cashIn: "100000000", cashOut: "0" },
        },
      ]);
      assert.deepEqual(rulesOf({ ...day, cashIn: taka(10_00_000) - 1n }), []);
    });

    it("reports cash taken out the same way, whatever the tier", () => {
      const day = { ...quietDay, tier: "Merchant", cashOut: taka(12_50_000), sent: taka(12_50_000), outgoing: 1 };

      const [alert] = evaluateActivity({ ...day, cashMovements: 1 });
      assert.equal(alert?.rule, "CashThreshold");
      assert.equal(alert?.amount, taka(12_50_000));
    });
  });

  describe("pass-through", () => {
    const conduit = {
      ...quietDay,
      received: taka(1_20_000),
      sent: taka(1_10_000),
      incoming: 1,
      outgoing: 4,
    };

    it("flags a person who passes on 90% or more of what others sent the same day", () => {
      assert.deepEqual(evaluateActivity(conduit), [
        {
          rule: "PassThrough",
          amount: taka(1_20_000),
          movements: 5,
          details: { received: "12000000", sentOn: "11000000", sharePercent: 91.66 },
        },
      ]);
      assert.deepEqual(rulesOf({ ...conduit, sent: taka(1_07_000) }), []);
      assert.deepEqual(rulesOf({ ...conduit, received: taka(99_999), sent: taka(99_999) }), []);
    });

    it("leaves cash out of the picture, so a remittance taken out in cash is ordinary", () => {
      const cashedOut = { ...conduit, sent: taka(1_10_000), cashOut: taka(1_10_000), cashMovements: 1 };
      assert.deepEqual(rulesOf(cashedOut), []);

      const paidInThenSent = { ...conduit, cashIn: taka(1_20_000), cashMovements: 1 };
      assert.deepEqual(rulesOf(paidInThenSent), []);
    });

    it("looks at people only: a company pays out what it receives as a matter of course", () => {
      assert.deepEqual(rulesOf({ ...conduit, tier: "Corporate" }), []);
      assert.deepEqual(rulesOf({ ...conduit, tier: "Merchant" }), []);
      assert.deepEqual(rulesOf({ ...conduit, tier: "Basic" }), ["PassThrough"]);
    });
  });

  describe("high velocity", () => {
    it("flags ten outgoing movements from a Basic wallet in one day", () => {
      const busy = { ...quietDay, tier: "Basic", sent: taka(9_000), outgoing: 10 };

      assert.deepEqual(evaluateActivity(busy), [
        { rule: "HighVelocity", amount: taka(9_000), movements: 10, details: { outgoing: 10, sent: "900000" } },
      ]);
      assert.deepEqual(rulesOf({ ...busy, outgoing: 9 }), []);
      assert.deepEqual(rulesOf({ ...busy, tier: "Full", outgoing: 25 }), []);
    });
  });
});
