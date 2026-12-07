/** Institutions, accounts, merchants and the policy that applies to them. */
import {
  CUSTOMER_TIERS,
  MERCHANT_CATEGORIES,
  QrFormatError,
  TIERS,
  decodeMerchantQr,
  encodeMerchantQr,
  enumValue,
  formatDecimal,
  formatTaka,
  toCode,
  toReference,
} from "@takarail/sdk";
import type { FastifyInstance } from "fastify";
import QRCode from "qrcode";
import { type Address, keccak256, stringToHex } from "viem";
import { z } from "zod";

import { type Operator, allocateWallet, settlementSignerOf, signerOfOperator, signerOfWallet } from "../chain/custody";
import { contractNameOf, contracts, publicClient } from "../chain/network";
import { pool, query, queryOne, transaction } from "../db/pool";
import { execute } from "../http/commands";
import { route } from "../http/route";
import { address, addressParams, isoDate, pagination, reference, shortCode, takaAmount } from "../http/schemas";
import { type StatementMovement, addDays, buildStatement } from "../ledger/statement";
import { sendCsv } from "../lib/csv";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors";

interface AccountRow {
  address: string;
  institutionId: string;
  tier: string;
  status: string;
}

const ACCOUNT_SELECT = `
  SELECT a.address, a.institution_id, i.name AS institution_name, a.tier, a.status, a.status_reason,
         a.opened_at, p.label, p.district, COALESCE(b.balance, 0)::bigint AS balance,
         (k.address IS NOT NULL) AS in_custody
    FROM accounts a
    JOIN institutions i ON i.id = a.institution_id
    LEFT JOIN account_profiles p ON p.address = a.address
    LEFT JOIN ledger_balances b ON b.wallet = a.address
    LEFT JOIN custody_keys k ON k.address = a.address`;

async function requireAccount(wallet: string): Promise<AccountRow> {
  const account = await queryOne<AccountRow>(
    pool,
    "SELECT address, institution_id, tier, status FROM accounts WHERE address = $1",
    [wallet],
  );
  if (!account) throw notFound(`Account ${wallet}`);
  return account;
}

/** An institution administrator acts on its own customers; the supervisor on any account. */
function requireControl(operator: Operator, account: AccountRow): void {
  if (operator.role !== "supervisor" && operator.institutionId !== account.institutionId) {
    throw forbidden("This account is sponsored by another institution");
  }
}

/** Only the sponsoring institution changes the tier of an account or closes it, as the registry requires. */
function requireOwn(operator: Operator, account: AccountRow): void {
  if (operator.institutionId !== account.institutionId) {
    throw forbidden("This account is sponsored by another institution");
  }
}

/** Settlement and system accounts keep their tier and stay open while their institution is a member. */
function requireCustomer(account: AccountRow): void {
  if (!(CUSTOMER_TIERS as readonly string[]).includes(account.tier)) {
    throw conflict(`The ${account.tier} account of an institution keeps its tier and stays open`);
  }
  if (account.status === "Closed") throw conflict("This account is closed");
}

/** A merchant whose payments `wallet` receives, the active ones first. */
async function merchantPaidInto(wallet: string): Promise<{ id: string; active: boolean } | undefined> {
  return queryOne(pool, "SELECT id, active FROM merchants WHERE account = $1 ORDER BY active DESC, id LIMIT 1", [
    wallet,
  ]);
}

/** A statement covers the last 30 days unless a period is given, and a year at most. */
const STATEMENT_DEFAULT_DAYS = 30;
const STATEMENT_MAX_DAYS = 366;

/** Balance of `$1` at midnight in Dhaka at the start of `$2`. */
const OPENING_BALANCE = `
  SELECT COALESCE(SUM(CASE WHEN to_address = $1 THEN amount ELSE -amount END), 0)::bigint AS balance
    FROM token_transfers
   WHERE (from_address = $1 OR to_address = $1)
     AND from_address <> to_address
     AND block_time < ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka'`;

/**
 * Movements of `$1` from `$2` to `$3`, both days included, with what the read models know about the
 * transaction behind each one. Every lookup is limited to one row, so a movement is never listed twice.
 */
const STATEMENT_MOVEMENTS = `
  WITH movements AS (
    SELECT t.block_number, t.log_index, t.block_time, t.tx_hash, t.amount, (t.to_address = $1) AS incoming,
           CASE WHEN t.to_address = $1 THEN t.from_address ELSE t.to_address END AS counterparty
      FROM token_transfers t
     WHERE (t.from_address = $1 OR t.to_address = $1)
       AND t.from_address <> t.to_address
       AND t.block_time >= ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka'
       AND t.block_time < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Dhaka'
  )
  SELECT m.block_time AS booked_at, m.tx_hash, m.amount, m.incoming, m.counterparty,
         cp.label AS counterparty_label, ci.name AS counterparty_institution, lo.order_ref,
         pay.id AS payment_id, pay.kind AS payment_kind, pay.merchant_name, pay.payer_label, pay.payee_label,
         rf.payment_id AS refund_of, rm.id AS remittance_id, rm.originator_name, inc.id AS incentive_of,
         bt.batch_ref
    FROM movements m
    LEFT JOIN account_profiles cp ON cp.address = m.counterparty
    LEFT JOIN institutions ci ON ci.settlement_account = m.counterparty
    LEFT JOIN LATERAL (
      SELECT l.order_ref FROM legal_orders l
       WHERE l.tx_hash = m.tx_hash AND l.from_address IN ($1, m.counterparty) AND l.to_address IN ($1, m.counterparty)
       LIMIT 1
    ) lo ON true
    LEFT JOIN LATERAL (
      SELECT p.id, p.kind, COALESCE(mp.name, p.merchant_id) AS merchant_name,
             pa.label AS payer_label, pe.label AS payee_label
        FROM payments p
        LEFT JOIN merchant_profiles mp ON mp.id = p.merchant_id
        LEFT JOIN account_profiles pa ON pa.address = p.payer
        LEFT JOIN account_profiles pe ON pe.address = p.payee
       WHERE p.tx_hash = m.tx_hash AND $1 IN (p.payer, p.payee)
       LIMIT 1
    ) pay ON true
    LEFT JOIN LATERAL (SELECT r.payment_id FROM refunds r WHERE r.tx_hash = m.tx_hash LIMIT 1) rf ON true
    LEFT JOIN LATERAL (
      SELECT r.id, o.name AS originator_name
        FROM remittances r
        JOIN institutions o ON o.id = r.originator_id
       WHERE r.settlement_tx_hash = m.tx_hash AND r.beneficiary = $1
       LIMIT 1
    ) rm ON true
    LEFT JOIN LATERAL (
      SELECT r.id FROM remittances r WHERE r.incentive_tx_hash = m.tx_hash AND r.beneficiary = $1 LIMIT 1
    ) inc ON true
    LEFT JOIN LATERAL (
      SELECT batch_ref
        FROM (SELECT b.batch_ref FROM disbursement_batches b WHERE b.tx_hash = m.tx_hash AND b.payer = $1
              UNION ALL
              SELECT b.batch_ref
                FROM disbursement_payouts d
                JOIN disbursement_batches b ON b.id = d.batch_id
               WHERE d.tx_hash = m.tx_hash AND d.account = $1) batches
       LIMIT 1
    ) bt ON true
   ORDER BY m.block_number, m.log_index`;

type MovementRow = Omit<StatementMovement, "amount" | "counterpartyModule"> & { amount: string };

const movementOf = (row: MovementRow): StatementMovement => ({
  ...row,
  amount: BigInt(row.amount),
  counterpartyModule: contractNameOf(row.counterparty) ?? null,
});

/** Amount in taka for a spreadsheet, or an empty cell. */
const cell = (poisha: bigint) => (poisha === 0n ? "" : formatDecimal(poisha, 2));

/** Merchant names and cities are printed in the Bangla QR payload, which takes ASCII only. */
const qrText = (max: number) =>
  z
    .string()
    .trim()
    .min(2)
    .max(max)
    .regex(/^[\x20-\x7e]+$/, "Use printable ASCII characters only");

export function directoryRoutes(app: FastifyInstance): void {
  route(app, {
    method: "GET",
    url: "/v1/institutions",
    tag: "Directory",
    summary: "Member institutions with their settlement balance",
    access: "operator",
    handler: async () =>
      query(
        pool,
        `SELECT i.id, i.kind, i.name, i.country, i.active, i.settlement_account, i.registered_at,
                COALESCE(b.balance, 0)::bigint AS settlement_balance,
                (SELECT COUNT(*) FROM accounts a
                  WHERE a.institution_id = i.id AND a.tier NOT IN ('Institution', 'System'))::int AS customer_accounts,
                (SELECT COALESCE(SUM(lb.balance), 0) FROM accounts a
                   JOIN ledger_balances lb ON lb.wallet = a.address
                  WHERE a.institution_id = i.id AND a.tier NOT IN ('Institution', 'System'))::bigint AS customer_balances
           FROM institutions i
           LEFT JOIN ledger_balances b ON b.wallet = i.settlement_account
          ORDER BY i.registered_at, i.id`,
      ),
  });

  route(app, {
    method: "GET",
    url: "/v1/accounts",
    tag: "Directory",
    summary: "Accounts with their ledger balance",
    access: "operator",
    query: pagination.extend({
      institution: shortCode.optional(),
      tier: z.enum(TIERS).optional(),
      status: z.enum(["Active", "Frozen", "Closed"]).optional(),
      search: z.string().trim().max(64).optional(),
    }),
    handler: async ({ query: filter }) =>
      query(
        pool,
        `${ACCOUNT_SELECT}
          WHERE a.tier <> 'System'
            AND ($1::text IS NULL OR a.institution_id = $1)
            AND ($2::text IS NULL OR a.tier = $2)
            AND ($3::text IS NULL OR a.status = $3)
            AND ($4::text IS NULL OR p.label ILIKE '%' || $4 || '%' OR a.address ILIKE '%' || $4 || '%')
          ORDER BY (a.tier = 'Institution') DESC, p.label NULLS LAST, a.address
          LIMIT $5 OFFSET $6`,
        [
          filter.institution ?? null,
          filter.tier ?? null,
          filter.status ?? null,
          filter.search ?? null,
          filter.limit,
          filter.offset,
        ],
      ),
  });

  route(app, {
    method: "GET",
    url: "/v1/accounts/:address",
    tag: "Directory",
    summary: "One account with its live balance, limits and recent movements",
    access: "operator",
    params: addressParams,
    handler: async ({ params }) => {
      const account = await queryOne(pool, `${ACCOUNT_SELECT} WHERE a.address = $1`, [params.address]);
      if (!account) throw notFound(`Account ${params.address}`);

      const [balance, spentToday, limits, movements] = await Promise.all([
        publicClient.readContract({ ...contracts.token, functionName: "balanceOf", args: [params.address] }),
        publicClient.readContract({ ...contracts.token, functionName: "spentToday", args: [params.address] }),
        queryOne(pool, "SELECT per_transaction, daily_outflow, max_balance FROM tier_limits WHERE tier = $1", [
          (account as { tier: string }).tier,
        ]),
        query(
          pool,
          `SELECT t.block_time, t.tx_hash, t.amount,
                  (t.to_address = $1) AS incoming,
                  CASE WHEN t.to_address = $1 THEN t.from_address ELSE t.to_address END AS counterparty,
                  cp.label AS counterparty_label, lo.order_ref
             FROM token_transfers t
             LEFT JOIN account_profiles cp
               ON cp.address = CASE WHEN t.to_address = $1 THEN t.from_address ELSE t.to_address END
             LEFT JOIN LATERAL (
               SELECT l.order_ref FROM legal_orders l
                WHERE l.tx_hash = t.tx_hash AND l.from_address = t.from_address AND l.to_address = t.to_address
                LIMIT 1
             ) lo ON true
            WHERE t.from_address = $1 OR t.to_address = $1
            ORDER BY t.id DESC
            LIMIT 25`,
          [params.address],
        ),
      ]);
      return { ...account, chainBalance: balance, spentToday, limits: limits ?? null, movements };
    },
  });

  route(app, {
    method: "GET",
    url: "/v1/accounts/:address/statement",
    tag: "Directory",
    summary: "Statement of an account over a period of up to a year, as JSON or CSV",
    access: ["institution_admin", "supervisor", "compliance_officer"],
    params: addressParams,
    query: z.object({
      from: isoDate.optional(),
      to: isoDate.optional(),
      format: z.enum(["json", "csv"]).default("json"),
    }),
    handler: async ({ params, query: input, operator, reply }) => {
      const account = await requireAccount(params.address);
      if (operator.role === "institution_admin") requireOwn(operator, account);

      // Without a period, the statement ends on the business day the read models have reached.
      const today = await queryOne<{ day: string }>(
        pool,
        "SELECT dhaka_date(COALESCE((SELECT block_time FROM indexer_cursor WHERE id = 1), now()))::text AS day",
      );
      const to = input.to ?? today?.day ?? new Date().toISOString().slice(0, 10);
      const from = input.from ?? addDays(to, 1 - STATEMENT_DEFAULT_DAYS);
      if (from > to) throw badRequest("The period starts after it ends");
      if (addDays(from, STATEMENT_MAX_DAYS) <= to) {
        throw badRequest(`A statement covers at most ${STATEMENT_MAX_DAYS} days`);
      }

      // One snapshot, so the opening balance and the movements describe the same moment.
      const { holder, opening, rows } = await transaction(
        async (db) => ({
          holder: await queryOne<{ label: string | null; institutionName: string }>(
            db,
            `SELECT p.label, i.name AS institution_name
               FROM accounts a
               JOIN institutions i ON i.id = a.institution_id
               LEFT JOIN account_profiles p ON p.address = a.address
              WHERE a.address = $1`,
            [params.address],
          ),
          opening: await queryOne<{ balance: string }>(db, OPENING_BALANCE, [params.address, from]),
          rows: await query<MovementRow>(db, STATEMENT_MOVEMENTS, [params.address, from, to]),
        }),
        { snapshot: true },
      );
      const statement = buildStatement(BigInt(opening?.balance ?? 0), rows.map(movementOf));

      if (input.format === "csv") {
        const balanceLine = (bookedAt: string, description: string, balance: bigint) => ({
          bookedAt,
          description,
          counterpartyLabel: "",
          counterparty: "",
          moneyIn: "",
          moneyOut: "",
          balance: formatDecimal(balance, 2),
          txHash: "",
        });
        const lines = [
          balanceLine(from, "Opening balance", statement.openingBalance),
          ...statement.lines.map((line) => ({
            ...line,
            counterpartyLabel: line.counterpartyLabel ?? "",
            moneyIn: cell(line.moneyIn),
            moneyOut: cell(line.moneyOut),
            balance: formatDecimal(line.balance, 2),
          })),
          balanceLine(to, "Closing balance", statement.closingBalance),
        ];
        return sendCsv(reply, `statement-${params.address}-${from}-${to}.csv`, lines, [
          "bookedAt",
          "description",
          "counterpartyLabel",
          "counterparty",
          "moneyIn",
          "moneyOut",
          "balance",
          "txHash",
        ]);
      }
      return {
        wallet: params.address,
        label: holder?.label ?? null,
        institutionName: holder?.institutionName ?? null,
        tier: account.tier,
        status: account.status,
        from,
        to,
        ...statement,
      };
    },
  });

  route(app, {
    method: "POST",
    url: "/v1/accounts",
    tag: "Directory",
    summary: "Open a customer account in a new custodial wallet",
    access: ["institution_admin"],
    body: z.object({
      label: z.string().trim().min(2).max(80),
      district: z.string().trim().min(2).max(40),
      tier: z.enum(CUSTOMER_TIERS),
      /** Reference of the KYC file in the institution's own records. Only its hash goes on chain. */
      kycReference: reference,
    }),
    handler: async ({ body, operator }) => {
      const institutionId = operator.institutionId;
      if (!institutionId) throw forbidden("Your profile is not attached to an institution");

      const wallet = await transaction(async (db) => {
        const account = await allocateWallet(db, institutionId);
        await db.query("INSERT INTO account_profiles (address, label, district) VALUES ($1, $2, $3)", [
          account.address.toLowerCase(),
          body.label,
          body.district,
        ]);
        return account.address;
      });

      const identityRef = keccak256(stringToHex(`${institutionId}:${body.kycReference}`));
      const result = await execute(
        operator,
        "account.open",
        { wallet, tier: body.tier, label: body.label },
        signerOfOperator(operator),
        {
          ...contracts.registry,
          functionName: "openAccount",
          args: [wallet, enumValue(TIERS, body.tier), identityRef],
        },
      );
      return { ...result, address: wallet.toLowerCase() };
    },
  });

  for (const action of ["freeze", "unfreeze"] as const) {
    route(app, {
      method: "POST",
      url: `/v1/accounts/:address/${action}`,
      tag: "Directory",
      summary: action === "freeze" ? "Freeze an account" : "Lift the freeze on an account",
      access: ["institution_admin", "supervisor"],
      params: addressParams,
      body: z.object({ reason: reference.optional() }),
      handler: async ({ params, body, operator }) => {
        requireControl(operator, await requireAccount(params.address));
        const signer = signerOfOperator(operator);
        if (action === "unfreeze") {
          return execute(operator, "account.unfreeze", { wallet: params.address }, signer, {
            ...contracts.registry,
            functionName: "unfreezeAccount",
            args: [params.address],
          });
        }
        if (!body.reason) throw badRequest("A case reference is required to freeze an account");
        return execute(operator, "account.freeze", { wallet: params.address, reason: body.reason }, signer, {
          ...contracts.registry,
          functionName: "freezeAccount",
          args: [params.address, toReference(body.reason)],
        });
      },
    });
  }

  for (const direction of ["cash-in", "cash-out"] as const) {
    route(app, {
      method: "POST",
      url: `/v1/accounts/:address/${direction}`,
      tag: "Directory",
      summary:
        direction === "cash-in"
          ? "Credit a customer wallet from the institution's settlement account"
          : "Return funds from a customer wallet to the institution's settlement account",
      access: ["institution_admin"],
      params: addressParams,
      body: z.object({ amount: takaAmount }),
      handler: async ({ params, body, operator }) => {
        const account = await requireAccount(params.address);
        requireControl(operator, account);
        const settlement = await settlementSignerOf(operator);
        const [signer, to]: [typeof settlement, Address] =
          direction === "cash-in"
            ? [settlement, params.address]
            : [await signerOfWallet(operator, params.address), settlement.address];
        return execute(operator, `account.${direction}`, { wallet: params.address, amount: body.amount }, signer, {
          ...contracts.token,
          functionName: "transfer",
          args: [to, body.amount],
        });
      },
    });
  }

  route(app, {
    method: "POST",
    url: "/v1/accounts/:address/tier",
    tag: "Directory",
    summary: "Move a customer to another tier, for instance once full KYC is complete",
    access: ["institution_admin"],
    params: addressParams,
    body: z.object({ tier: z.enum(CUSTOMER_TIERS) }),
    handler: async ({ params, body, operator }) => {
      const account = await requireAccount(params.address);
      requireOwn(operator, account);
      requireCustomer(account);
      if (account.tier === body.tier) throw conflict(`This account is already in the ${body.tier} tier`);
      // The payments of a merchant must keep landing in a Merchant-tier account.
      const merchant = await merchantPaidInto(params.address);
      if (merchant) throw conflict(`This account receives the payments of merchant ${merchant.id}`);

      return execute(
        operator,
        "account.tier",
        { wallet: params.address, from: account.tier, to: body.tier },
        signerOfOperator(operator),
        { ...contracts.registry, functionName: "changeTier", args: [params.address, enumValue(TIERS, body.tier)] },
      );
    },
  });

  route(app, {
    method: "POST",
    url: "/v1/accounts/:address/close",
    tag: "Directory",
    summary: "Close a customer account once its balance has been paid out",
    access: ["institution_admin"],
    params: addressParams,
    handler: async ({ params, operator }) => {
      const account = await requireAccount(params.address);
      requireOwn(operator, account);
      requireCustomer(account);
      if (account.status === "Frozen") throw conflict("This account is frozen: lift the freeze before closing it");
      const merchant = await merchantPaidInto(params.address);
      if (merchant?.active) {
        throw conflict(`Suspend merchant ${merchant.id} before closing the account that receives its payments`);
      }
      // The registry cannot see balances, so the live balance is checked here. A closed account can neither
      // send nor receive: funds left in it would need a legal order to come out.
      const balance = await publicClient.readContract({
        ...contracts.token,
        functionName: "balanceOf",
        args: [params.address],
      });
      if (balance > 0n) throw conflict(`Pay out the balance of ${formatTaka(balance)} before closing the account`);

      return execute(operator, "account.close", { wallet: params.address }, signerOfOperator(operator), {
        ...contracts.registry,
        functionName: "closeAccount",
        args: [params.address],
      });
    },
  });

  route(app, {
    method: "POST",
    url: "/v1/accounts/:address/legal-order",
    tag: "Directory",
    summary: "Move funds out of an account under a court or supervisory order, a frozen account included",
    access: ["supervisor"],
    params: addressParams,
    body: z.object({ to: address, amount: takaAmount, orderRef: reference }),
    handler: async ({ params, body, operator }) => {
      const source = await requireAccount(params.address);
      if (body.to === params.address) throw badRequest("A legal order moves funds to another account");
      // The network checks that the receiver is active and stays within the balance cap of its tier.
      const receiver = await requireAccount(body.to);
      // A settlement module holds funds it owes under instructions; the token refuses it on either side.
      if (source.tier === "System" || receiver.tier === "System") {
        throw conflict("A legal order cannot move the funds of a settlement module, in or out");
      }
      // The token would refuse it as well; checked here so the supervisor reads the balance, not a token error.
      const balance = await publicClient.readContract({
        ...contracts.token,
        functionName: "balanceOf",
        args: [params.address],
      });
      if (body.amount > balance) {
        throw conflict(`The account holds ${formatTaka(balance)}, less than the ${formatTaka(body.amount)} ordered`);
      }

      return execute(
        operator,
        "account.legal-order",
        { wallet: params.address, to: body.to, amount: body.amount, orderRef: body.orderRef },
        signerOfOperator(operator),
        {
          ...contracts.token,
          functionName: "forceTransfer",
          args: [params.address, body.to, body.amount, toReference(body.orderRef)],
        },
      );
    },
  });

  route(app, {
    method: "GET",
    url: "/v1/merchants",
    tag: "Directory",
    summary: "Merchants with their fee and settled volume",
    access: "operator",
    handler: async () => {
      const merchants = await query<{ categoryCode: number }>(
        pool,
        `SELECT m.id, m.acquirer_id, i.name AS acquirer_name, m.account, m.category_code, m.active,
                COALESCE(mp.name, m.id) AS name, mp.city,
                COALESCE(cf.fee_bps, fs.default_fee_bps) AS fee_bps,
                COALESCE(b.balance, 0)::bigint AS balance,
                COUNT(p.id)::int AS payments,
                COALESCE(SUM(p.amount), 0)::bigint AS volume
           FROM merchants m
           JOIN institutions i ON i.id = m.acquirer_id
           CROSS JOIN fee_schedule fs
           LEFT JOIN merchant_profiles mp ON mp.id = m.id
           LEFT JOIN category_fees cf ON cf.category_code = m.category_code
           LEFT JOIN ledger_balances b ON b.wallet = m.account
           LEFT JOIN payments p ON p.merchant_id = m.id
          GROUP BY m.id, i.name, mp.name, mp.city, cf.fee_bps, fs.default_fee_bps, b.balance
          ORDER BY name`,
      );
      return merchants.map((merchant) => ({
        ...merchant,
        category: MERCHANT_CATEGORIES[merchant.categoryCode] ?? `MCC ${merchant.categoryCode}`,
      }));
    },
  });

  route(app, {
    method: "POST",
    url: "/v1/merchants",
    tag: "Directory",
    summary: "Onboard a merchant that receives its payments in a Merchant-tier account of the acquirer",
    access: ["institution_admin"],
    body: z.object({
      merchantId: shortCode,
      account: address,
      name: qrText(25),
      city: qrText(15),
      /** ISO 18245 merchant category code. */
      categoryCode: z.coerce.number().int().min(1).max(9999),
    }),
    handler: async ({ body, operator }) => {
      const account = await requireAccount(body.account);
      if (account.institutionId !== operator.institutionId) {
        throw forbidden("An acquirer onboards merchants on accounts it sponsors");
      }
      if (account.tier !== "Merchant") throw conflict("A merchant receives its payments in a Merchant-tier account");
      if (account.status !== "Active") throw conflict(`This account is ${account.status.toLowerCase()}`);
      const existing = await queryOne(pool, "SELECT id FROM merchants WHERE id = $1", [body.merchantId]);
      if (existing) throw conflict(`Merchant ${body.merchantId} is already registered`);

      const result = await execute(
        operator,
        "merchant.register",
        { merchant: body.merchantId, account: body.account, categoryCode: body.categoryCode },
        signerOfOperator(operator),
        {
          ...contracts.paymentSwitch,
          functionName: "registerMerchant",
          args: [toCode(body.merchantId), body.account, body.categoryCode],
        },
      );
      // The name and the city are not on chain: they print on the QR code. The merchant is registered by now,
      // so a profile that cannot be saved is reported here instead of failing the answer.
      await pool
        .query(
          `INSERT INTO merchant_profiles (id, name, city)
           VALUES ($1, $2, $3)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, city = EXCLUDED.city`,
          [body.merchantId, body.name, body.city],
        )
        .catch((error: unknown) => console.error(`Could not save the profile of merchant ${body.merchantId}`, error));
      return { ...result, merchantId: body.merchantId };
    },
  });

  for (const action of ["suspend", "reinstate"] as const) {
    route(app, {
      method: "POST",
      url: `/v1/merchants/:id/${action}`,
      tag: "Directory",
      summary:
        action === "suspend"
          ? "Stop a merchant from accepting payments"
          : "Let a suspended merchant accept payments again",
      access: ["institution_admin"],
      params: z.object({ id: shortCode }),
      body: z.object({ reason: reference.optional() }),
      handler: async ({ params, body, operator }) => {
        const merchant = await queryOne<{ acquirerId: string; active: boolean; accountStatus: string }>(
          pool,
          `SELECT m.acquirer_id, m.active, a.status AS account_status
             FROM merchants m
             JOIN accounts a ON a.address = m.account
            WHERE m.id = $1`,
          [params.id],
        );
        if (!merchant) throw notFound(`Merchant ${params.id}`);
        if (merchant.acquirerId !== operator.institutionId) {
          throw forbidden("This merchant is acquired by another institution");
        }
        const active = action === "reinstate";
        if (merchant.active === active) {
          throw conflict(active ? "This merchant already accepts payments" : "This merchant is already suspended");
        }
        if (!active && !body.reason) throw badRequest("A reason is required to suspend a merchant");
        if (active && merchant.accountStatus === "Closed") throw conflict("The account of this merchant is closed");

        return execute(
          operator,
          `merchant.${action}`,
          { merchant: params.id, reason: body.reason },
          signerOfOperator(operator),
          { ...contracts.paymentSwitch, functionName: "setMerchantActive", args: [toCode(params.id), active] },
        );
      },
    });
  }

  route(app, {
    method: "POST",
    url: "/v1/merchants/:id/qr",
    tag: "Directory",
    summary: "Build the Bangla QR payload and image of a merchant, static or for one invoice",
    access: "operator",
    params: z.object({ id: shortCode }),
    body: z.object({ amount: takaAmount.optional(), invoiceRef: reference.max(25).optional() }),
    handler: async ({ params, body }) => {
      const merchant = await queryOne<{
        id: string;
        acquirerId: string;
        categoryCode: number;
        name: string;
        city: string;
      }>(
        pool,
        `SELECT m.id, m.acquirer_id, m.category_code, COALESCE(mp.name, m.id) AS name, COALESCE(mp.city, 'Dhaka') AS city
           FROM merchants m
           LEFT JOIN merchant_profiles mp ON mp.id = m.id
          WHERE m.id = $1`,
        [params.id],
      );
      if (!merchant) throw notFound(`Merchant ${params.id}`);

      const payload = encodeMerchantQr({
        merchantId: merchant.id,
        acquirer: merchant.acquirerId,
        merchantName: merchant.name.slice(0, 25),
        merchantCity: merchant.city.slice(0, 15),
        categoryCode: merchant.categoryCode,
        amount: body.amount === undefined ? undefined : formatDecimal(body.amount, 2),
        invoiceRef: body.invoiceRef,
      });
      const svg = await QRCode.toString(payload, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
      return { payload, svg };
    },
  });

  route(app, {
    method: "POST",
    url: "/v1/qr/decode",
    tag: "Directory",
    summary: "Read a Bangla QR payload and resolve its merchant",
    access: "operator",
    body: z.object({ payload: z.string().trim().min(20).max(512) }),
    handler: async ({ body }) => {
      try {
        const code = decodeMerchantQr(body.payload);
        const merchant = await queryOne(pool, "SELECT id, active, acquirer_id FROM merchants WHERE id = $1", [
          code.merchantId,
        ]);
        return { ...code, registered: merchant !== undefined, merchant: merchant ?? null };
      } catch (error) {
        if (error instanceof QrFormatError) throw badRequest(error.message);
        throw error;
      }
    },
  });

  route(app, {
    method: "GET",
    url: "/v1/policy",
    tag: "Directory",
    summary: "Limits, fees and remittance policy in force",
    access: "operator",
    handler: async () => {
      const [tierLimits, feeSchedule, categoryFees, gateway] = await Promise.all([
        query(pool, "SELECT tier, per_transaction, daily_outflow, max_balance FROM tier_limits ORDER BY tier"),
        queryOne(pool, "SELECT default_fee_bps, acquirer_share_bps FROM fee_schedule WHERE id = 1"),
        query<{ categoryCode: number }>(
          pool,
          "SELECT category_code, fee_bps FROM category_fees ORDER BY category_code",
        ),
        queryOne(
          pool,
          `SELECT incentive_bps, rate_band_bps, rate_validity, review_window, screening_threshold, incentive_pool
             FROM gateway_policy WHERE id = 1`,
        ),
      ]);
      return {
        tierLimits,
        feeSchedule: feeSchedule ?? null,
        categoryFees: categoryFees.map((fee) => ({
          ...fee,
          category: MERCHANT_CATEGORIES[fee.categoryCode] ?? `MCC ${fee.categoryCode}`,
        })),
        gateway: gateway ?? null,
      };
    },
  });
}
