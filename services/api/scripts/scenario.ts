/**
 * Reference scenario: one business week on the network, played through the same API the console
 * uses. Institutions are funded against the reserve, customers pay merchants and each other,
 * exchange houses send remittances, a garment factory runs its payroll and an allowance batch waits
 * for approval. Compliance, maker-checker and reconciliation steps happen where they would in a day.
 *
 * Along the way a tea stall joins as a merchant, a customer completes full KYC, and transaction
 * monitoring raises alerts on a large cash deposit, on a wallet that passes its funds straight on and
 * on a burst of payments. The incentive pool runs short, so some incentives are paid later and some
 * are still owed when the week ends.
 *
 *   pnpm scenario
 *
 * On a local node the script places each transaction at its own time of day, so the week ends at the
 * present. The run is reproducible: the same chain state gives the same week.
 */
import { formatDecimal, parseTaka } from "@takarail/sdk";

import { config } from "../src/config";

const API = `http://${config.http.host}:${config.http.port}`;
const HOUR = 3_600;
const DAY = 24 * HOUR;
const DHAKA_UTC_OFFSET = 6 * HOUR;
const DAYS_IN_SCENARIO = 7;

// ------------------------------------------------------------------ helpers

/** Small seeded generator, so every run plays the same week. */
function createRandom(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    between: (min: number, max: number) => min + next() * (max - min),
    integer: (min: number, max: number) => Math.floor(min + next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
    chance: (probability: number) => next() < probability,
  };
}

const random = createRandom(2026_11_10);

const taka = (amount: number | string) => parseTaka(typeof amount === "number" ? amount.toFixed(2) : amount);
const decimal = (poisha: bigint) => formatDecimal(poisha, 2);
const crore = (amount: number) => taka(amount * 10_000_000);
const lakh = (amount: number) => taka(amount * 100_000);
/** Rounds poisha down to whole taka. */
const wholeTaka = (poisha: bigint) => (poisha / 100n) * 100n;

/** Random amount between two taka values, rounded to `step` taka. */
const amountBetween = (min: number, max: number, step = 5) =>
  taka(Math.max(step, Math.round(random.between(min, max) / step) * step));

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const response = await fetch(config.chain.rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const sessions = new Map<string, string>();

async function request<T>(token: string | undefined, method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await response.json()) as T & { error?: { code: string; message: string } };
  if (!response.ok) {
    throw new ApiError(response.status, payload.error?.code ?? "ERROR", payload.error?.message ?? response.statusText);
  }
  return payload;
}

/** Calls the API as `username`, signing in on first use. */
async function as<T = { txHash: string }>(username: string, method: "GET" | "POST", path: string, body?: unknown) {
  let token = sessions.get(username);
  if (!token) {
    const session = await request<{ token: string }>(undefined, "POST", "/v1/auth/sign-in", {
      username,
      passphrase: config.auth.operatorPassphrase,
    });
    token = session.token;
    sessions.set(username, token);
  }
  return request<T>(token, method, path, body);
}

/**
 * Waits until transaction monitoring has an open alert of `rule` on `wallet`. Monitoring follows the chain
 * every few seconds, so an alert appears shortly after the movement behind it.
 */
async function waitForAlert(rule: string, wallet: string): Promise<{ id: string } | undefined> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const alerts = await as<{ id: string; wallet: string }[]>(
      "compliance",
      "GET",
      `/v1/monitoring/alerts?status=Open&rule=${rule}`,
    );
    const alert = alerts.find((item) => item.wallet === wallet);
    if (alert) return alert;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return undefined;
}

// ------------------------------------------------------------------ directory

interface Account {
  /** Empty until an account opened during the week is open. */
  address: string;
  label: string;
  institutionId: string;
  tier: string;
}

interface Directory {
  accounts: Account[];
  byLabel: (label: string) => Account;
  people: Account[];
  workers: Account[];
}

const ADMIN: Record<string, string> = {
  TEESTA: "admin.teesta",
  SURMA: "admin.surma",
  HALDA: "admin.halda",
  SANGU: "admin.sangu",
  DHOW: "ops.dhow",
  NAJD: "ops.najd",
  SELAT: "ops.selat",
  HUDSON: "ops.hudson",
  TREASURY: "treasury",
};

const PEOPLE = [
  "Rahima Begum",
  "Abdul Karim",
  "Nusrat Jahan",
  "Tanvir Ahmed",
  "Shirin Akter",
  "Mizanur Rahman",
  "Fatema Khatun",
  "Jahangir Alam",
  "Sultana Parvin",
  "Rafiqul Islam",
  "Ayesha Siddiqua",
  "Kamal Hossain",
];

const FACTORY = "Shitalakshya Knitwear Ltd.";
const ALLOWANCE_OFFICE = "Social Allowance Programme Office";

/** Accounts Sangu Pay opens during the week: a new customer, and a tea stall it onboards as a merchant. */
const NEW_CUSTOMER = { label: "Rashed Khan", district: "Chattogram", kycReference: "KYC-SANGU-2026-4471" };
const TEA_STALL = {
  label: "Padma Tea Stall",
  district: "Sirajganj",
  kycReference: "KYC-SANGU-2026-4502",
  merchantId: "PADMA-01",
  categoryCode: 5814,
};

async function loadDirectory(): Promise<Directory> {
  const accounts = await as<Account[]>("ops.network", "GET", "/v1/accounts?limit=200");
  const byLabel = (label: string) => {
    const account = accounts.find((item) => item.label === label);
    if (!account) throw new Error(`No account is labelled "${label}"`);
    return account;
  };
  const people = PEOPLE.map(byLabel);
  const workers = accounts.filter(
    (account) => account.tier === "Basic" && !PEOPLE.includes(account.label) && account.label !== null,
  );
  return { accounts, byLabel, people, workers };
}

/** Balances the scenario expects, kept locally so it only submits payments that can settle. */
const balances = new Map<string, bigint>();
const balanceOf = (address: string) => balances.get(address) ?? 0n;
const credit = (address: string, amount: bigint) => balances.set(address, balanceOf(address) + amount);
const debit = (address: string, amount: bigint) => balances.set(address, balanceOf(address) - amount);

const BASIC_PER_TRANSACTION = taka(25_000);
const BASIC_MAX_BALANCE = taka(300_000);

/**
 * The incentive pool as the gateway keeps it. Small on purpose: it runs short early in the week, the
 * Treasury's top-up pays what was deferred, and the pool runs short again before the week ends.
 */
const INITIAL_POOL = taka(30_000);
const POOL_TOP_UP = taka(40_000);
let incentivePool = 0n;

/** Credits a paid remittance as the gateway pays it: the incentive comes with it only while the pool covers it. */
function payOut(beneficiary: string, amount: bigint, incentive: bigint): void {
  const funded = incentive <= incentivePool;
  if (funded) incentivePool -= incentive;
  credit(beneficiary, amount + (funded ? incentive : 0n));
}

// ------------------------------------------------------------------ calendar

interface Step {
  at: number;
  label: string;
  run: () => Promise<unknown>;
}

interface BusinessDay {
  index: number;
  date: string;
  opens: number;
  closes: number;
}

const dhakaMidnight = (timestamp: number) => Math.floor((timestamp + DHAKA_UTC_OFFSET) / DAY) * DAY - DHAKA_UTC_OFFSET;

/** Business days from the day after the chain's clock up to today, at most a week. */
async function planCalendar(): Promise<BusinessDay[]> {
  const head = await rpc<string>("eth_blockNumber");
  const block = await rpc<{ timestamp: string }>("eth_getBlockByNumber", [head, false]);
  const chainNow = Number(BigInt(block.timestamp));
  const wallNow = Math.floor(Date.now() / 1000) - 5 * 60;
  const today = dhakaMidnight(wallNow);

  const days: BusinessDay[] = [];
  for (let offset = DAYS_IN_SCENARIO - 1; offset >= 0; offset -= 1) {
    const midnight = today - offset * DAY;
    const opens = Math.max(midnight + 9 * HOUR, chainNow + 60);
    const closes = Math.min(midnight + 20 * HOUR, wallNow);
    if (closes - opens < 2 * HOUR) continue;
    days.push({
      index: days.length,
      date: new Date((midnight + DHAKA_UTC_OFFSET) * 1000).toISOString().slice(0, 10),
      opens,
      closes,
    });
  }
  if (days.length === 0) throw new Error("The chain clock leaves no room for a business day before now");
  return days;
}

/** Moves the node's clock so the next transaction is mined at its place in the day. */
class Clock {
  private last = 0;
  private adjustable = true;

  async moveTo(timestamp: number): Promise<void> {
    if (!this.adjustable) return;
    this.last = Math.max(timestamp, this.last + 1);
    try {
      await rpc("evm_setNextBlockTimestamp", [this.last]);
    } catch {
      // A network that keeps its own time: the scenario plays at the pace of the chain.
      this.adjustable = false;
    }
  }

  /** Brings the node back to the present, so what happens next carries the real time. */
  async returnToPresent(): Promise<void> {
    if (!this.adjustable) return;
    const now = Math.floor(Date.now() / 1000);
    if (now > this.last) await rpc("evm_mine", [now]);
  }
}

// ------------------------------------------------------------------ the week

const RATES: Record<string, { username: string; originator: string; rate: number; currency: string }> = {
  "AE-BD": { username: "ops.dhow", originator: "DHOW", rate: 33.33, currency: "AED" },
  "SA-BD": { username: "ops.najd", originator: "NAJD", rate: 32.63, currency: "SAR" },
  "MY-BD": { username: "ops.selat", originator: "SELAT", rate: 28.95, currency: "MYR" },
  "US-BD": { username: "ops.hudson", originator: "HUDSON", rate: 122.4, currency: "USD" },
};

/** Merchants with the range customers spend there, and the business day from which they take payments. */
const MERCHANTS = [
  { id: "BHORER-01", min: 350, max: 4_500, weight: 5, from: 0 },
  { id: "SHAPLA-01", min: 120, max: 2_200, weight: 3, from: 0 },
  { id: "RUPSHA-01", min: 40, max: 350, weight: 5, from: 0 },
  { id: "JATRA-01", min: 180, max: 1_400, weight: 3, from: 0 },
  { id: "NAKSHI-01", min: 800, max: 9_500, weight: 2, from: 0 },
  { id: "DHANSHIRI-01", min: 1_500, max: 14_000, weight: 1, from: 0 },
  { id: TEA_STALL.merchantId, min: 20, max: 150, weight: 4, from: 2 },
];

/** Merchants taking payments on `day`, each listed as often as customers tend to pay it. */
const merchantWheel = (day: BusinessDay) =>
  MERCHANTS.filter((merchant) => merchant.from <= day.index).flatMap((merchant) =>
    Array<(typeof MERCHANTS)[number]>(merchant.weight).fill(merchant),
  );

const ISSUANCE: [string, bigint][] = [
  ["SURMA", crore(8)],
  ["HALDA", crore(5)],
  ["SANGU", crore(6)],
  ["DHOW", crore(5)],
  ["NAJD", crore(5)],
  ["SELAT", crore(2)],
  ["HUDSON", crore(4)],
  ["TREASURY", crore(1)],
];

/** Returned by a step that chose not to submit anything. */
const SKIPPED = Symbol("skipped");

const stats = { played: 0, skipped: 0 };
let issued = 0n;
let sequence = 0;
const nextRef = (prefix: string, day: BusinessDay) =>
  `${prefix}-${day.date.replace(/-/g, "")}-${String((sequence += 1)).padStart(4, "0")}`;

function buildWeek(days: BusinessDay[], directory: Directory): Step[] {
  const steps: Step[] = [];
  const { people, workers, byLabel } = directory;
  const factory = byLabel(FACTORY);
  const allowanceOffice = byLabel(ALLOWANCE_OFFICE);
  const lastDay = days[days.length - 1] as BusinessDay;
  const dayAt = (index: number) => days[Math.min(index, days.length - 1)] as BusinessDay;

  // Opened during the week: their wallets are known once the accounts are open.
  const newCustomer: Account = { address: "", label: NEW_CUSTOMER.label, institutionId: "SANGU", tier: "Full" };
  const teaStall: Account = { address: "", label: TEA_STALL.label, institutionId: "SANGU", tier: "Merchant" };

  const add = (at: number, label: string, run: () => Promise<unknown>) => steps.push({ at, label, run });
  const during = (day: BusinessDay) => Math.floor(random.between(day.opens + 50 * 60, day.closes - 10 * 60));

  /** Issuance through maker and checker. */
  const issue = (at: number, day: BusinessDay, institution: string, amount: bigint) => {
    add(at, `issuance requested for ${institution}`, async () => {
      await as("maker.teesta", "POST", "/v1/reserves/issuance", {
        institution,
        amount: decimal(amount),
        fundingRef: nextRef(`RTGS-${institution}`, day),
      });
      issued += amount;
    });
    add(at + 12 * 60, `issuance approved for ${institution}`, async () => {
      const reserves = await as<{ issuance: { id: string; status: string; institutionId: string }[] }>(
        "checker.teesta",
        "GET",
        "/v1/reserves",
      );
      const pending = reserves.issuance.find((item) => item.status === "Pending" && item.institutionId === institution);
      if (!pending) throw new Error(`No pending issuance for ${institution}`);
      await as("checker.teesta", "POST", `/v1/reserves/issuance/${pending.id}/approve`);
    });
  };

  const cashIn = (at: number, account: Account, amount: bigint) =>
    add(at, `cash-in ${account.label}`, async () => {
      await as(ADMIN[account.institutionId] as string, "POST", `/v1/accounts/${account.address}/cash-in`, {
        amount: decimal(amount),
      });
      credit(account.address, amount);
    });

  const payMerchant = (at: number, payer: Account, merchantId: string, amount: bigint, invoiceRef?: string) =>
    add(at, `payment to ${merchantId}`, async () => {
      const overLimit = payer.tier === "Basic" && amount > BASIC_PER_TRANSACTION;
      if (overLimit || balanceOf(payer.address) < amount) return SKIPPED;
      await as(ADMIN[payer.institutionId] as string, "POST", "/v1/payments/merchant", {
        payer: payer.address,
        merchantId,
        amount: decimal(amount),
        invoiceRef,
      });
      debit(payer.address, amount);
    });

  const remit = (
    at: number,
    day: BusinessDay,
    corridor: string,
    beneficiary: Account,
    sourceAmount: number,
    held = false,
  ) => {
    const route = RATES[corridor] as (typeof RATES)[string];
    add(at, `remittance ${corridor} to ${beneficiary.label}`, async () => {
      if (!beneficiary.address) return SKIPPED;
      const quote = await as<{ amount: string; incentive: string }>(
        route.username,
        "GET",
        `/v1/remittances/quote?corridor=${corridor}&sourceAmount=${sourceAmount.toFixed(2)}`,
      );
      const amount = BigInt(quote.amount);
      const incentive = BigInt(quote.incentive);
      if (beneficiary.tier === "Basic" && balanceOf(beneficiary.address) + amount + incentive > BASIC_MAX_BALANCE) {
        return SKIPPED;
      }
      await as(route.username, "POST", "/v1/remittances", {
        corridor,
        beneficiary: beneficiary.address,
        sourceAmount: sourceAmount.toFixed(2),
        purpose: random.pick(["FAMI", "FAMI", "FAMI", "EDUC", "MDCS", "SAVG"]),
        senderRef: nextRef(route.originator, day),
      });
      if (!held) payOut(beneficiary.address, amount, incentive);
    });
  };

  /** Finds the remittance under review for `beneficiary` and applies a compliance decision. */
  const decide = (at: number, beneficiary: Account, decision: "release" | "reject", reason?: string) =>
    add(at, `remittance ${decision} for ${beneficiary.label}`, async () => {
      const held = await as<{ id: string; beneficiary: string; amount: string; incentive: string }[]>(
        "compliance",
        "GET",
        "/v1/remittances?status=UnderReview",
      );
      const remittance = held.find((item) => item.beneficiary === beneficiary.address);
      if (!remittance) throw new Error(`No remittance under review for ${beneficiary.label}`);
      await as("compliance", "POST", `/v1/remittances/${remittance.id}/${decision}`, reason ? { reason } : undefined);
      if (decision === "release") {
        payOut(beneficiary.address, BigInt(remittance.amount), BigInt(remittance.incentive));
      }
    });

  /** Opens an account in a new custodial wallet of the institution that sponsors `account`. */
  const openAccount = (at: number, account: Account, district: string, kycReference: string) =>
    add(at, `account opened for ${account.label}`, async () => {
      const opened = await as<{ address: string }>(ADMIN[account.institutionId] as string, "POST", "/v1/accounts", {
        label: account.label,
        district,
        tier: account.tier,
        kycReference,
      });
      account.address = opened.address;
    });

  for (const day of days) {
    const isFirst = day.index === 0;
    const morning = day.opens;

    // Opening of the day: reserve statement and reference rates.
    const plannedIssuance = isFirst
      ? ISSUANCE.reduce((sum, [, amount]) => sum + amount, 0n)
      : day.index === 3
        ? crore(2)
        : day.index === 5
          ? crore(3)
          : day === lastDay
            ? crore(1)
            : 0n;
    add(morning, "reserve statement", async () => {
      await as("auditor", "POST", "/v1/reserves/statements", {
        balance: decimal(issued + plannedIssuance + lakh(50)),
        document: `Teesta trust account statement ${day.date}`,
      });
    });
    Object.entries(RATES).forEach(([corridor, route], position) => {
      route.rate = Number((route.rate * (1 + random.between(-0.0025, 0.003))).toFixed(4));
      const rate = route.rate.toFixed(4);
      add(morning + (4 + position) * 60, `rate ${corridor}`, () =>
        as("maker.teesta", "POST", `/v1/corridors/${corridor}/rate`, { rate }),
      );
    });

    if (isFirst) {
      ISSUANCE.forEach(([institution, amount], position) =>
        issue(morning + (9 + position) * 60, day, institution, amount),
      );
      add(morning + 32 * 60, "incentive pool funded", async () => {
        await as("treasury", "POST", "/v1/remittances/incentive-pool", { amount: decimal(INITIAL_POOL) });
        incentivePool += INITIAL_POOL;
      });
      people.forEach((person, position) =>
        cashIn(
          morning + (34 + position) * 60,
          person,
          person.tier === "Full" ? amountBetween(45_000, 140_000, 500) : amountBetween(6_000, 22_000, 100),
        ),
      );
      cashIn(morning + 47 * 60, factory, lakh(8));
      cashIn(morning + 48 * 60, allowanceOffice, lakh(3));
      openAccount(morning + 52 * 60, newCustomer, NEW_CUSTOMER.district, NEW_CUSTOMER.kycReference);
    }
    if (day.index === 3) issue(morning + 10 * 60, day, "SANGU", crore(2));
    if (day.index === 5) issue(morning + 10 * 60, day, "SURMA", crore(3));

    // Retail payments. Volume grows a little through the week.
    const wheel = merchantWheel(day);
    const merchantPayments = 11 + day.index + random.integer(0, 4);
    for (let count = 0; count < merchantPayments; count += 1) {
      const merchant = random.pick(wheel);
      const payer = random.pick(people);
      const amount = amountBetween(merchant.min, merchant.max);
      const invoiceRef = random.chance(0.4) ? nextRef("INV", day).slice(0, 25) : undefined;
      payMerchant(during(day), payer, merchant.id, amount, invoiceRef);
    }

    const transfers = 3 + random.integer(0, 3);
    for (let count = 0; count < transfers; count += 1) {
      const payer = random.pick(people);
      const payee = random.pick(people.filter((person) => person !== payer));
      const amount = amountBetween(300, 9_000, 50);
      add(during(day), `transfer ${payer.label} to ${payee.label}`, async () => {
        const capped = payee.tier === "Basic" && balanceOf(payee.address) + amount > BASIC_MAX_BALANCE;
        if (capped || balanceOf(payer.address) < amount) return SKIPPED;
        await as(ADMIN[payer.institutionId] as string, "POST", "/v1/payments/transfer", {
          payer: payer.address,
          payee: payee.address,
          amount: decimal(amount),
          reference: nextRef("E2E", day),
          purpose: random.pick(["FAMI", "FAMI", "EDUC", "OTHR"]),
        });
        debit(payer.address, amount);
        credit(payee.address, amount);
      });
    }

    // Remittances from the four corridors. Basic wallets receive the smaller amounts.
    const remittances = 5 + random.integer(0, 3);
    for (let count = 0; count < remittances; count += 1) {
      const corridor = random.pick(["AE-BD", "AE-BD", "SA-BD", "SA-BD", "SA-BD", "MY-BD", "US-BD", "US-BD"]);
      const beneficiary = random.pick(people);
      const ceiling = beneficiary.tier === "Basic" ? 0.35 : 1;
      const range: Record<string, [number, number]> = {
        "AE-BD": [500, 3_200],
        "SA-BD": [400, 2_800],
        "MY-BD": [300, 1_900],
        "US-BD": [100, 1_400],
      };
      const [min, max] = range[corridor] as [number, number];
      const sourceAmount = Math.round(random.between(min, Math.max(min + 50, max * ceiling)) / 10) * 10;
      remit(during(day), day, corridor, beneficiary, sourceAmount);
    }

    // End of day: the auditor reconciles the ledger against the chain.
    add(day.closes - 2 * 60, "reconciliation", () => as("auditor", "POST", "/v1/reconciliation"));
  }

  // Remittances above the screening threshold and the compliance decisions on them.
  const tanvir = byLabel("Tanvir Ahmed");
  const karim = byLabel("Abdul Karim");
  const mizanur = byLabel("Mizanur Rahman");
  const sultana = byLabel("Sultana Parvin");
  if (days.length >= 5) {
    remit(dayAt(1).opens + 2 * HOUR, dayAt(1), "US-BD", tanvir, 6_500, true);
    decide(dayAt(1).opens + 5 * HOUR, tanvir, "release");
    remit(dayAt(3).opens + 6 * HOUR, dayAt(3), "AE-BD", karim, 21_000, true);
    decide(dayAt(4).opens + 40 * 60, karim, "release");
    remit(dayAt(4).opens + 2 * HOUR, dayAt(4), "SA-BD", mizanur, 18_000, true);
    decide(dayAt(4).opens + 6 * HOUR, mizanur, "reject", "DOCS-NOT-PROVIDED");
  }
  remit(lastDay.closes - 80 * 60, lastDay, "US-BD", sultana, 8_000, true);

  // Sangu Pay opens a wallet for a tea stall in Sirajganj and onboards it as a merchant.
  const onboardingDay = dayAt(1);
  openAccount(onboardingDay.opens + 150 * 60, teaStall, TEA_STALL.district, TEA_STALL.kycReference);
  add(onboardingDay.opens + 160 * 60, `merchant ${TEA_STALL.merchantId} onboarded`, async () => {
    if (!teaStall.address) return SKIPPED;
    return as("admin.sangu", "POST", "/v1/merchants", {
      merchantId: TEA_STALL.merchantId,
      account: teaStall.address,
      name: TEA_STALL.label,
      city: TEA_STALL.district,
      categoryCode: TEA_STALL.categoryCode,
    });
  });

  // A Basic customer of Halda Bank completes full KYC and moves to the Full tier.
  const rafiqul = byLabel("Rafiqul Islam");
  add(dayAt(2).opens + 3 * HOUR, `${rafiqul.label} moved to the Full tier`, async () => {
    await as("admin.halda", "POST", `/v1/accounts/${rafiqul.address}/tier`, { tier: "Full" });
    rafiqul.tier = "Full";
  });

  // The incentive pool ran short, so the Treasury tops it up and pays the incentives owed, oldest first.
  const topUpDay = dayAt(3);
  add(topUpDay.opens + 75 * 60, "incentive pool topped up", async () => {
    await as("treasury", "POST", "/v1/remittances/incentive-pool", { amount: decimal(POOL_TOP_UP) });
    incentivePool += POOL_TOP_UP;
  });
  add(topUpDay.opens + 95 * 60, "deferred incentives paid", async () => {
    const owed = await as<{ pool: string; remittances: { id: string; beneficiary: string; incentive: string }[] }>(
      "treasury",
      "GET",
      "/v1/remittances/incentives-owed",
    );
    incentivePool = BigInt(owed.pool);
    let paid = 0;
    for (const item of owed.remittances) {
      const incentive = BigInt(item.incentive);
      if (incentive > incentivePool) break;
      try {
        await as("treasury", "POST", `/v1/remittances/${item.id}/incentive`);
      } catch (error) {
        // A wallet at the balance cap of its tier cannot take the incentive yet; it stays owed.
        if (error instanceof ApiError && error.status === 422) continue;
        throw error;
      }
      incentivePool -= incentive;
      credit(item.beneficiary, incentive);
      paid += 1;
    }
    return paid === 0 ? SKIPPED : undefined;
  });

  // The new customer receives two remittances and sends nearly all of it on the same day. Monitoring flags
  // the wallet as a pass-through for compliance to look into.
  const passDay = dayAt(4);
  remit(passDay.opens + 60 * 60, passDay, "AE-BD", newCustomer, 1_750);
  remit(passDay.opens + 85 * 60, passDay, "SA-BD", newCustomer, 1_800);
  const sendOn = (at: number, payee: Account, sharePercent: bigint) =>
    add(at, `transfer ${newCustomer.label} to ${payee.label}`, async () => {
      if (!newCustomer.address) return SKIPPED;
      const amount = wholeTaka((balanceOf(newCustomer.address) * sharePercent) / 100n);
      if (amount === 0n) return SKIPPED;
      await as("admin.sangu", "POST", "/v1/payments/transfer", {
        payer: newCustomer.address,
        payee: payee.address,
        amount: decimal(amount),
        reference: nextRef("E2E", passDay),
        purpose: "FAMI",
      });
      debit(newCustomer.address, amount);
      credit(payee.address, amount);
    });
  sendOn(passDay.opens + 5 * HOUR, karim, 52n);
  sendOn(passDay.opens + 5 * HOUR + 25 * 60, byLabel("Nusrat Jahan"), 85n);

  // A refund, an issuance request that the checker turns down, and a settled redemption.
  const midWeek = dayAt(2);
  add(midWeek.closes - 3 * HOUR, "refund", async () => {
    const payments = await as<{ id: string; amount: string; payer: string; merchantId: string }[]>(
      "admin.surma",
      "GET",
      "/v1/payments?kind=merchant&merchant=BHORER-01&limit=5",
    );
    const payment = payments[0];
    if (!payment) return SKIPPED;
    const amount = BigInt(payment.amount) / 2n;
    await as("admin.surma", "POST", `/v1/payments/${payment.id}/refund`, { amount: decimal(amount) });
    credit(payment.payer, amount);
  });
  add(midWeek.opens + 3 * HOUR, "issuance requested with a wrong amount", () =>
    as("maker.teesta", "POST", "/v1/reserves/issuance", {
      institution: "HALDA",
      amount: decimal(lakh(75)),
      fundingRef: nextRef("RTGS-HALDA", midWeek),
    }),
  );
  add(midWeek.opens + 4 * HOUR, "issuance rejected", async () => {
    const reserves = await as<{ issuance: { id: string; status: string }[] }>("checker.teesta", "GET", "/v1/reserves");
    const pending = reserves.issuance.find((item) => item.status === "Pending");
    if (!pending) return SKIPPED;
    return as("checker.teesta", "POST", `/v1/reserves/issuance/${pending.id}/reject`, { reason: "AMOUNT-MISMATCH" });
  });
  const redemptionDay = dayAt(3);
  add(redemptionDay.opens + 4 * HOUR, "redemption requested by SURMA", () =>
    as("admin.surma", "POST", "/v1/reserves/redemptions", {
      amount: decimal(lakh(25)),
      payoutRef: nextRef("BEFTN-SURMA", redemptionDay),
    }),
  );
  add(redemptionDay.opens + 7 * HOUR, "redemption settled", async () => {
    const reserves = await as<{ redemptions: { id: string; status: string }[] }>(
      "checker.teesta",
      "GET",
      "/v1/reserves",
    );
    const pending = reserves.redemptions.find((item) => item.status === "Pending");
    if (!pending) return SKIPPED;
    return as("checker.teesta", "POST", `/v1/reserves/redemptions/${pending.id}/settle`);
  });

  // Payroll of the garment factory. One worker's wallet is frozen, so that payout fails and returns.
  const payrollDay = dayAt(5);
  const frozenWorker = workers.find((worker) => worker.label === "Kulsum Begum") ?? workers[0];
  if (!frozenWorker) throw new Error("The reference network has no factory workers");
  add(dayAt(4).opens + 5 * HOUR, `freeze ${frozenWorker.label}`, () =>
    as(ADMIN[frozenWorker.institutionId] as string, "POST", `/v1/accounts/${frozenWorker.address}/freeze`, {
      reason: "SIM-SWAP-2026-1107",
    }),
  );
  // The factory pays in the cash for the wages at its branch. Cash of ৳10 lakh or more in a day goes to the
  // BFIU as a cash transaction report, which compliance files once monitoring raises the alert.
  cashIn(payrollDay.opens + 30 * 60, factory, lakh(12));
  add(payrollDay.opens + 4 * HOUR, "cash transaction reported", async () => {
    const alert = await waitForAlert("CashThreshold", factory.address);
    if (!alert) return SKIPPED;
    return as("compliance", "POST", `/v1/monitoring/alerts/${alert.id}/report`, {
      note: `Cash transaction report CTR-${payrollDay.date.replace(/-/g, "")}-07 filed with the BFIU: wage cash paid in by the factory`,
    });
  });
  const wages = workers.map((worker) => ({ account: worker.address, amount: amountBetween(12_500, 16_800, 50) }));
  const payrollRef = `PAYROLL-${payrollDay.date.slice(0, 7)}`;
  add(payrollDay.opens + 60 * 60, "payroll batch funded", () =>
    as("admin.surma", "POST", "/v1/disbursements", {
      payer: factory.address,
      batchRef: payrollRef,
      purpose: "SALA",
      payouts: wages.map((wage) => ({ account: wage.account, amount: decimal(wage.amount) })),
    }),
  );
  const payrollBatch = async () => {
    const batches = await as<{ id: string; batchRef: string }[]>("admin.surma", "GET", "/v1/disbursements");
    const batch = batches.find((item) => item.batchRef === payrollRef);
    if (!batch) throw new Error("The payroll batch was not created");
    return batch.id;
  };
  add(payrollDay.opens + 150 * 60, "payroll batch approved", async () =>
    as("admin.surma", "POST", `/v1/disbursements/${await payrollBatch()}/approve`),
  );
  add(payrollDay.opens + 5 * HOUR, "payroll executed", async () => {
    await as("admin.surma", "POST", `/v1/disbursements/${await payrollBatch()}/execute`);
    for (const wage of wages) if (wage.account !== frozenWorker.address) credit(wage.account, wage.amount);
  });
  add(payrollDay.opens + 7 * HOUR, "payroll batch closed", async () =>
    as("admin.surma", "POST", `/v1/disbursements/${await payrollBatch()}/close`),
  );

  // A Basic wallet pays twelve times in one afternoon, the way a phone in someone else's hands would.
  // Monitoring raises a velocity alert, left open for compliance.
  const jahangir = byLabel("Jahangir Alam");
  cashIn(lastDay.opens + 90 * 60, jahangir, taka(3_000));
  for (let count = 0; count < 12; count += 1) {
    const merchantId = random.pick(["RUPSHA-01", "JATRA-01"]);
    payMerchant(lastDay.opens + 3 * HOUR + count * 6 * 60, jahangir, merchantId, amountBetween(60, 220, 10));
  }

  // Work left open for the people who decide: an allowance batch, an issuance and a redemption.
  const beneficiaries = [...people.filter((person) => person.tier === "Basic"), ...workers.slice(0, 6)];
  add(lastDay.closes - 70 * 60, "allowance batch funded", () =>
    as("admin.halda", "POST", "/v1/disbursements", {
      payer: allowanceOffice.address,
      batchRef: `ALLOWANCE-${lastDay.date.slice(0, 7)}`,
      purpose: "SSBE",
      payouts: beneficiaries.map((person) => ({ account: person.address, amount: "1950.00" })),
    }),
  );
  add(lastDay.closes - 55 * 60, "issuance requested for HALDA", () =>
    as("maker.teesta", "POST", "/v1/reserves/issuance", {
      institution: "HALDA",
      amount: decimal(crore(1)),
      fundingRef: nextRef("RTGS-HALDA", lastDay),
    }),
  );
  add(lastDay.closes - 45 * 60, "redemption requested by SANGU", () =>
    as("admin.sangu", "POST", "/v1/reserves/redemptions", {
      amount: decimal(lakh(15)),
      payoutRef: nextRef("BEFTN-SANGU", lastDay),
    }),
  );

  return steps.sort((first, second) => first.at - second.at);
}

// ------------------------------------------------------------------ run

async function main(): Promise<void> {
  const overview = await as<{ headline: { supply: string } }>("ops.network", "GET", "/v1/overview");
  if (overview.headline.supply !== "0") {
    console.log("This chain already carries activity; the scenario plays once on a fresh deployment.");
    return;
  }

  const directory = await loadDirectory();
  const days = await planCalendar();
  const steps = buildWeek(days, directory);
  const clock = new Clock();
  console.log(
    `Playing ${steps.length} steps over ${days.length} business days (${days[0]?.date} to ${days.at(-1)?.date})`,
  );

  let currentDay = "";
  for (const step of steps) {
    const date = new Date((step.at + DHAKA_UTC_OFFSET) * 1000).toISOString().slice(0, 10);
    if (date !== currentDay) {
      currentDay = date;
      console.log(`\n${date}`);
    }
    await clock.moveTo(step.at);
    try {
      const outcome = await step.run();
      if (outcome === SKIPPED) stats.skipped += 1;
      else stats.played += 1;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 422) throw error;
      // The network refused the step, for instance a limit was reached. The week goes on.
      stats.skipped += 1;
      console.log(`  refused: ${step.label} (${error.message})`);
    }
  }
  await clock.returnToPresent();

  // Monitoring follows the chain a few seconds behind: the last alert of the week shows it has caught up.
  await waitForAlert("HighVelocity", directory.byLabel("Jahangir Alam").address);
  const [summary, alerts, owed] = await Promise.all([
    as<{ headline: { supply: string }; reconciliation: { status: string } | null }>(
      "ops.network",
      "GET",
      "/v1/overview",
    ),
    as<{ status: string }[]>("compliance", "GET", "/v1/monitoring/alerts?limit=200"),
    as<{ count: number; total: string }>("treasury", "GET", "/v1/remittances/incentives-owed"),
  ]);
  const openAlerts = alerts.filter((alert) => alert.status === "Open").length;
  console.log(
    `\nDone: ${stats.played} steps played, ${stats.skipped} skipped. ` +
      `Supply ${decimal(BigInt(summary.headline.supply))} tBDT, reconciliation ${summary.reconciliation?.status ?? "not run"}. ` +
      `${alerts.length} monitoring alerts (${openAlerts} open), ` +
      `${owed.count} incentives owed (${decimal(BigInt(owed.total))} tBDT).`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
