/**
 * Deploys the TakaRail contracts and configures the reference network described in
 * `network/reference-network.json`: roles, institutions, policy, corridors, accounts and merchants.
 *
 *   pnpm deploy:local
 *
 * Writes the addresses to `deployments/<chainId>.json`, which the API reads at start-up.
 */
import fs from "node:fs";
import path from "node:path";

import type { BaseContract, ContractTransactionResponse } from "ethers";
import { ethers, network } from "hardhat";

import reference from "../../network/reference-network.json";
import {
  DisbursementHub__factory,
  ParticipantRegistry__factory,
  PaymentSwitch__factory,
  RemittanceGateway__factory,
  ReserveController__factory,
  TokenisedTaka__factory,
} from "../typechain-types";

const HOUR = 60 * 60;

const KINDS = [
  "None",
  "NetworkOperator",
  "SettlementBank",
  "CommercialBank",
  "MobileFinancialService",
  "PaymentServiceProvider",
  "ExchangeHouse",
  "Treasury",
];
const TIERS = ["None", "Basic", "Full", "Merchant", "Corporate", "Institution", "System"];

const code = (text: string) => ethers.encodeBytes32String(text);
const ascii = (text: string) => ethers.hexlify(ethers.toUtf8Bytes(text));
const taka = (amount: string) => ethers.parseUnits(amount, 2);
const rate = (value: string) => ethers.parseUnits(value, 6);
const enumIndex = (values: string[], name: string) => {
  const index = values.indexOf(name);
  if (index < 1) throw new Error(`Unknown value "${name}"`);
  return index;
};

async function confirmed(transaction: Promise<ContractTransactionResponse>) {
  await (await transaction).wait();
}

/** Waits until a contract is deployed and prints its address. */
async function deployed<T extends BaseContract>(name: string, deployment: Promise<T>): Promise<T> {
  const contract = await deployment;
  await contract.waitForDeployment();
  console.log(`  ${name.padEnd(20)} ${await contract.getAddress()}`);
  return contract;
}

async function main() {
  const signers = await ethers.getSigners();
  const governance = signers[0];
  const signerAt = (index: number) => {
    const signer = signers[index];
    if (!signer) throw new Error(`No wallet at key index ${index}`);
    return signer;
  };
  const { policy } = reference;
  const startBlock = await ethers.provider.getBlockNumber();

  console.log(`Deploying to ${network.name} as ${governance.address}`);

  const settlementAccount = (id: string) => {
    const institution = reference.institutions.find((item) => item.id === id);
    if (!institution) throw new Error(`Unknown institution ${id}`);
    return signerAt(institution.settlementIndex).address;
  };

  const registry = await deployed(
    "ParticipantRegistry",
    new ParticipantRegistry__factory(governance).deploy(governance.address),
  );
  const token = await deployed(
    "TokenisedTaka",
    new TokenisedTaka__factory(governance).deploy(governance.address, registry.target),
  );
  const controller = await deployed(
    "ReserveController",
    new ReserveController__factory(governance).deploy(
      governance.address,
      token.target,
      registry.target,
      policy.reserveController.maxStatementAgeHours * HOUR,
    ),
  );
  const paymentSwitch = await deployed(
    "PaymentSwitch",
    new PaymentSwitch__factory(governance).deploy(
      governance.address,
      token.target,
      registry.target,
      settlementAccount("NETWORK"),
      policy.paymentSwitch.defaultFeeBps,
      policy.paymentSwitch.acquirerShareBps,
    ),
  );
  const gateway = await deployed(
    "RemittanceGateway",
    new RemittanceGateway__factory(governance).deploy(governance.address, token.target, registry.target, {
      incentiveBps: policy.remittanceGateway.incentiveBps,
      rateBandBps: policy.remittanceGateway.rateBandBps,
      rateValidity: policy.remittanceGateway.rateValidityHours * HOUR,
      reviewWindow: policy.remittanceGateway.reviewWindowHours * HOUR,
      screeningThreshold: taka(policy.remittanceGateway.screeningThreshold),
    }),
  );
  const hub = await deployed(
    "DisbursementHub",
    new DisbursementHub__factory(governance).deploy(token.target, registry.target),
  );

  /** The contracts that hold roles, by the name the reference network uses for them. */
  const withRoles = { registry, token, controller, paymentSwitch, gateway };

  console.log("Granting roles");
  await confirmed(token.grantRole(ethers.id("MINTER_ROLE"), controller.target));
  for (const officer of reference.officers) {
    for (const grant of officer.chainRoles) {
      const [target, roleName] = grant.split(":");
      const contract = Object.entries(withRoles).find(([name]) => name === target)?.[1];
      if (!contract || !roleName) throw new Error(`Unknown role grant "${grant}"`);
      await confirmed(contract.grantRole(ethers.id(roleName), signerAt(officer.keyIndex).address));
    }
  }

  console.log("Registering institutions");
  for (const institution of reference.institutions) {
    await confirmed(
      registry.registerInstitution(
        code(institution.id),
        enumIndex(KINDS, institution.kind),
        institution.name,
        ascii(institution.country),
        signerAt(institution.adminIndex).address,
        signerAt(institution.settlementIndex).address,
      ),
    );
  }
  for (const module of [controller, paymentSwitch, gateway, hub]) {
    await confirmed(registry.registerSystemAccount(code("NETWORK"), module.target));
  }

  console.log("Setting policy");
  for (const [tier, limits] of Object.entries(policy.tierLimits)) {
    await confirmed(
      registry.setTierLimits(enumIndex(TIERS, tier), {
        perTransaction: taka(limits.perTransaction),
        dailyOutflow: taka(limits.dailyOutflow),
        maxBalance: taka(limits.maxBalance),
      }),
    );
  }
  for (const fee of policy.paymentSwitch.categoryFees) {
    await confirmed(paymentSwitch.setCategoryFee(fee.categoryCode, true, fee.feeBps));
  }

  console.log("Opening corridors");
  const ratePublisher = reference.officers.find((officer) =>
    officer.chainRoles.includes("gateway:RATE_PUBLISHER_ROLE"),
  );
  if (!ratePublisher) throw new Error("No officer holds the rate publisher role");
  for (const corridor of reference.corridors) {
    await confirmed(
      gateway.configureCorridor(code(corridor.id), ascii(corridor.currency), taka(corridor.maxAmount), true),
    );
    for (const originator of corridor.originators) {
      await confirmed(gateway.setOriginator(code(corridor.id), code(originator), true));
    }
    await confirmed(
      gateway.connect(signerAt(ratePublisher.keyIndex)).publishRate(code(corridor.id), rate(corridor.referenceRate)),
    );
  }

  console.log("Opening accounts");
  const adminOf = (id: string) => {
    const institution = reference.institutions.find((item) => item.id === id);
    if (!institution) throw new Error(`Unknown institution ${id}`);
    return signerAt(institution.adminIndex);
  };
  for (const account of reference.accounts) {
    const holder = signerAt(account.keyIndex).address;
    const identityRef = ethers.solidityPackedKeccak256(["string", "address"], [account.institution, holder]);
    await confirmed(
      registry.connect(adminOf(account.institution)).openAccount(holder, enumIndex(TIERS, account.tier), identityRef),
    );
  }

  console.log("Registering merchants");
  for (const merchant of reference.merchants) {
    const account = reference.accounts.find((item) => item.keyIndex === merchant.accountIndex);
    if (!account) throw new Error(`Merchant ${merchant.id} has no account`);
    await confirmed(
      paymentSwitch
        .connect(adminOf(account.institution))
        .registerMerchant(code(merchant.id), signerAt(merchant.accountIndex).address, merchant.categoryCode),
    );
  }

  const { chainId } = await ethers.provider.getNetwork();
  const addresses: Record<string, string> = {};
  for (const [name, contract] of Object.entries({ ...withRoles, hub })) {
    addresses[name] = await contract.getAddress();
  }
  const deployment = { chainId: Number(chainId), startBlock: startBlock + 1, contracts: addresses };
  const directory = path.resolve(__dirname, "../deployments");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `${deployment.chainId}.json`);
  fs.writeFileSync(file, `${JSON.stringify(deployment, null, 2)}\n`);
  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
