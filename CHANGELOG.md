# Changelog

All notable changes to TakaRail. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2026-12-07

### Added

- **Transaction monitoring.** Every ten seconds the API evaluates the business day of each customer
  wallet that moved against three rules: cash of ৳10 lakh or more in a day, a Basic or Full wallet that
  passes on 90% or more of ৳1 lakh received the same day, and ten or more payments out of a Basic
  wallet. Compliance clears or reports each alert with a note on the new **Monitoring** screen; the
  overview and the navigation count the open alerts.
- **Account statements** over up to a year, in JSON and CSV: each movement in the words of the holder,
  money in, money out and the balance after it, read from one snapshot.
- **Account lifecycle.** An institution moves a customer to another tier, for instance once full KYC is
  complete, and closes a customer account once its balance has been paid out.
- **Legal orders** from the console and the API for the supervisor. Every order is kept in a
  `legal_orders` read model and named, with its reference, in the statements and the recent movements
  of both accounts. An order for more than the balance is refused with the balance named.
- **Merchant onboarding.** An acquirer registers a merchant on a Merchant-tier account it sponsors,
  with the name and city printed on its Bangla QR code, and suspends or reinstates it.
- **Deferred incentives.** The API lists the incentives a short pool deferred, oldest first, and the
  Treasury pays them once the pool is funded again. Remittances record when and in which transaction
  their incentive was paid.
- **Idempotency keys.** Every command accepts an `Idempotency-Key` header: a repeat receives the first
  answer instead of settling twice. The console sends one with every command and reuses it while the
  outcome of a command is not known.
- **Readiness probe.** `/health/ready` answers 503 while the database or the node does not answer or the
  read models lag more than `READINESS_MAX_LAG_BLOCKS` blocks.
- **ESLint** with type-aware rules and the React hooks rules (`pnpm lint`), and typed contract bindings
  (TypeChain) for the contract specifications and the deployment script.
- The reference scenario opens an account, onboards a tea stall as a merchant, moves a customer to full
  KYC, files a cash transaction report, and leaves two monitoring alerts open and incentives owed.
- Specifications: 94 for the contracts (91 before) and 57 for the API (24 before).

### Changed

- `closeAccount` refuses the settlement and system accounts of institutions (`InvalidTier`): closing one
  would stop every cash-in and cash-out of the institution's customers.
- `forceTransfer` keeps the receiver within the balance cap of its tier (`BalanceCapExceeded`). An order
  still empties a frozen account at once.
- Reconciliation and monitoring run on timers that never overlap, and shutdown waits for a run in
  progress before it closes the database pool.
- A disbursement batch keeps its payout list unless the network rejected the batch: after a timeout the
  batch may still settle and needs its list.
- Dates in queries are checked against the calendar, so a day such as 2026-02-30 is refused.
- The console writes a count of one in the singular ("1 movement"), and the date fields of a statement
  show the period the API applied until the operator picks one.
- The screenshots in the README come from 1.1.0 and add the monitoring screen and an account statement.

### Security

- A legal order can no longer move funds into or out of a settlement module
  (`SettlementModuleAccount`). Funds sent to a module that way would be owed to nobody, and funds taken
  from one would leave it unable to pay a remittance, a payment or a batch it holds.

## [1.0.0] - 2026-11-22

The first complete release, built on 2026-11-10 and hardened on 2026-11-22.

### Added

- Six contracts: `ParticipantRegistry`, `TokenisedTaka` (tBDT), `ReserveController`, `PaymentSwitch`,
  `RemittanceGateway` and `DisbursementHub`.
- The settlement API: event indexer, PostgreSQL read models, double-entry ledger, three-way
  reconciliation, custody signer and role-gated endpoints with an OpenAPI reference.
- The SDK: ABIs, poisha-exact money maths, instruction encoders and the Bangla QR codec.
- The operations console, the reference network and a business-week scenario.
- Documentation, diagrams and screenshots.

### Security

- A forced transfer can no longer name the zero address on either side, which would have created tBDT
  outside the reserve controller.
- The payment switch refuses a person-to-person transfer to a settlement module.
- Reconciliation reports a shortfall when the supply exceeds the most recent reserve statement.
- The API refuses to start against a database built from another chain, records an accepted command
  as accepted even when the read models lag, and neutralises CSV cells a spreadsheet would run as
  formulas.
- Sign-in refuses an unknown username as slowly as a wrong passphrase and pauses after five failures.

[Unreleased]: https://github.com/sadrulemail/bangladesh-payments-infrastructure/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/sadrulemail/bangladesh-payments-infrastructure/compare/f608302...v1.1.0
[1.0.0]: https://github.com/sadrulemail/bangladesh-payments-infrastructure/commit/f608302
