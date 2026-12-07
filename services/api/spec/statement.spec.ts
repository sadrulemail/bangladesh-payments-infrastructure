import assert from "node:assert/strict";

import { type StatementMovement, addDays, buildStatement, describeMovement } from "../src/ledger/statement";

const movement = (overrides: Partial<StatementMovement>): StatementMovement => ({
  bookedAt: "2026-11-30T05:12:00.000Z",
  txHash: "0x51ab",
  amount: 1_250_000n,
  incoming: true,
  counterparty: "0x2b8f00000000000000000000000000000000a1c4",
  counterpartyLabel: null,
  counterpartyModule: null,
  counterpartyInstitution: null,
  orderRef: null,
  paymentId: null,
  paymentKind: null,
  merchantName: null,
  payerLabel: null,
  payeeLabel: null,
  refundOf: null,
  remittanceId: null,
  originatorName: null,
  incentiveOf: null,
  batchRef: null,
  ...overrides,
});

describe("Account statements", () => {
  it("keeps the balance after every movement and adds up what came in and went out", () => {
    const statement = buildStatement(2_000_000n, [
      movement({ amount: 1_250_000n, incoming: true, counterpartyInstitution: "Sangu Pay" }),
      movement({ amount: 450_000n, incoming: false, counterpartyModule: "paymentSwitch", paymentKind: "merchant" }),
      movement({ amount: 300_000n, incoming: false, counterpartyInstitution: "Sangu Pay" }),
    ]);

    assert.deepEqual(
      statement.lines.map((line) => [line.moneyIn, line.moneyOut, line.balance]),
      [
        [1_250_000n, 0n, 3_250_000n],
        [0n, 450_000n, 2_800_000n],
        [0n, 300_000n, 2_500_000n],
      ],
    );
    assert.equal(statement.openingBalance, 2_000_000n);
    assert.equal(statement.closingBalance, 2_500_000n);
    assert.equal(statement.totalIn, 1_250_000n);
    assert.equal(statement.totalOut, 750_000n);
  });

  it("closes at the opening balance for a period without movements", () => {
    assert.deepEqual(buildStatement(780_000n, []), {
      openingBalance: 780_000n,
      closingBalance: 780_000n,
      totalIn: 0n,
      totalOut: 0n,
      lines: [],
    });
  });

  it("names the institution of a cash movement", () => {
    assert.equal(describeMovement(movement({ counterpartyInstitution: "Sangu Pay" })), "Cash-in at Sangu Pay");
    assert.equal(
      describeMovement(movement({ incoming: false, counterpartyInstitution: "Surma Commercial Bank" })),
      "Cash-out at Surma Commercial Bank",
    );
  });

  it("names the merchant for the payer, and the payer for the merchant", () => {
    const payment = { counterpartyModule: "paymentSwitch", paymentKind: "merchant", paymentId: "41" };

    assert.equal(
      describeMovement(movement({ ...payment, incoming: false, merchantName: "Padma Tea Stall" })),
      "Payment to Padma Tea Stall",
    );
    assert.equal(
      describeMovement(movement({ ...payment, incoming: true, payerLabel: "Rahima Akter" })),
      "Payment from Rahima Akter",
    );
  });

  it("describes transfers and refunds through the payment switch from either side", () => {
    const transfer = { counterpartyModule: "paymentSwitch", paymentKind: "person", paymentId: "42" };

    assert.equal(
      describeMovement(movement({ ...transfer, incoming: false, payeeLabel: "Nusrat Jahan" })),
      "Transfer to Nusrat Jahan",
    );
    assert.equal(
      describeMovement(movement({ ...transfer, incoming: true, payerLabel: "Karim Uddin" })),
      "Transfer from Karim Uddin",
    );
    assert.equal(
      describeMovement(movement({ counterpartyModule: "paymentSwitch", refundOf: "41" })),
      "Refund of payment 41",
    );
    assert.equal(
      describeMovement(movement({ counterpartyModule: "paymentSwitch", refundOf: "41", incoming: false })),
      "Refund of payment 41 to the customer",
    );
  });

  it("tells a remittance from its incentive paid later", () => {
    assert.equal(
      describeMovement(
        movement({ counterpartyModule: "gateway", remittanceId: "14", originatorName: "Dhow Exchange House" }),
      ),
      "Remittance 14 from Dhow Exchange House",
    );
    assert.equal(
      describeMovement(movement({ counterpartyModule: "gateway", incentiveOf: "14" })),
      "Incentive on remittance 14",
    );
    assert.equal(
      describeMovement(movement({ counterpartyModule: "gateway", incoming: false })),
      "Sent to the remittance gateway",
    );
  });

  it("names the batch a payroll was funded from or paid out of", () => {
    assert.equal(
      describeMovement(movement({ counterpartyModule: "hub", batchRef: "PAYROLL-2026-11" })),
      "Payout of batch PAYROLL-2026-11",
    );
    assert.equal(
      describeMovement(movement({ counterpartyModule: "hub", batchRef: "PAYROLL-2026-11", incoming: false })),
      "Funding of batch PAYROLL-2026-11",
    );
    assert.equal(describeMovement(movement({ counterpartyModule: "hub" })), "Returned by the disbursement hub");
  });

  it("tells an issuance from a redemption the reserve controller returned", () => {
    const controller = { counterparty: "0x7c3e00000000000000000000000000000000b2d5", counterpartyModule: "controller" };

    assert.equal(
      describeMovement(movement({ counterparty: "0x0000000000000000000000000000000000000000" })),
      "Issued by the reserve controller",
    );
    assert.equal(
      describeMovement(movement({ ...controller, incoming: false })),
      "Redemption at the reserve controller",
    );
    assert.equal(describeMovement(movement(controller)), "Redemption returned by the reserve controller");
  });

  it("puts a legal order before anything else the movement could be", () => {
    assert.equal(
      describeMovement(
        movement({
          incoming: false,
          orderRef: "ORDER-2026-120",
          counterpartyLabel: "Teesta Settlement Bank",
          counterpartyInstitution: "Teesta Settlement Bank",
        }),
      ),
      "Legal order ORDER-2026-120 to Teesta Settlement Bank",
    );
  });

  it("falls back to the label or the short address of the other wallet", () => {
    assert.equal(describeMovement(movement({ counterpartyLabel: "Karim Uddin" })), "Transfer from Karim Uddin");
    assert.equal(describeMovement(movement({ incoming: false })), "Transfer to 0x2b8f…a1c4");
  });
});

describe("Statement periods", () => {
  it("counts days across the end of a month, of a year and of February in a leap year", () => {
    assert.equal(addDays("2026-11-30", 1), "2026-12-01");
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2028-02-28", 1), "2028-02-29");
    assert.equal(addDays("2026-12-06", -29), "2026-11-07");
  });
});
