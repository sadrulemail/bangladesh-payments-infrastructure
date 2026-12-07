import { CUSTOMER_TIERS, MERCHANT_CATEGORIES } from "@takarail/sdk/domain";
import { useState } from "react";

import {
  Button,
  Card,
  type Column,
  DataTable,
  Dialog,
  Facts,
  Field,
  Input,
  Loading,
  Money,
  PageHeader,
  Party,
  RoleGate,
  Segmented,
  Select,
  StatusBadge,
  Tag,
  TxHash,
} from "../components/ui";
import { api, describeError, download } from "../lib/api";
import { formatBps, formatDate, formatDateTime, formatTaka, humanise, shortAddress } from "../lib/format";
import { useApi, useCommand } from "../lib/hooks";
import { hasRole, useOperator } from "../lib/session";
import { useToast } from "../lib/toast";
import type { Account, AccountDetail, Institution, Merchant, Policy, Statement } from "../lib/types";

const TABS = [
  { value: "institutions", label: "Institutions" },
  { value: "accounts", label: "Accounts" },
  { value: "merchants", label: "Merchants" },
  { value: "policy", label: "Policy" },
] as const;
type Tab = (typeof TABS)[number]["value"];

/** Merchant ids are short codes; names and cities print on the Bangla QR code, which takes ASCII only. */
const MERCHANT_ID = /^[A-Z0-9-]{2,31}$/;
const QR_TEXT = /^[\x20-\x7e]{2,}$/;

const unlimited = (value: string) =>
  value === "0" ? <span className="text-ink-3">No limit</span> : <Money value={value} />;

/** Name of an account in a list: its holder, or the institution whose settlement account it is. */
const accountName = (account: Account) =>
  account.label ?? (account.tier === "Institution" ? `${account.institutionName} settlement` : account.address);

// ------------------------------------------------------------------ accounts

function OpenAccountDialog({ onClose }: { onClose: () => void }) {
  const command = useCommand(onClose);
  const [label, setLabel] = useState("");
  const [district, setDistrict] = useState("");
  const [tier, setTier] = useState<(typeof CUSTOMER_TIERS)[number]>("Basic");
  const [kycReference, setKycReference] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title="Open an account"
      description="A new wallet is created in custody and registered on chain under your institution. Only a hash of the KYC reference leaves your records."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={label.length < 2 || district.length < 2 || !kycReference || command.isPending}
            onClick={() =>
              command.mutate({
                path: "/v1/accounts",
                done: "Account opened",
                body: { label, district, tier, kycReference },
              })
            }
          >
            Open account
          </Button>
        </>
      }
    >
      <Field label="Account holder">
        <Input value={label} onChange={(event) => setLabel(event.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="District">
          <Input value={district} onChange={(event) => setDistrict(event.target.value)} />
        </Field>
        <Field label="Tier">
          <Select value={tier} onChange={(event) => setTier(event.target.value as typeof tier)}>
            {CUSTOMER_TIERS.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </Select>
        </Field>
      </div>
      <Field label="KYC file reference">
        <Input
          value={kycReference}
          onChange={(event) => setKycReference(event.target.value)}
          maxLength={31}
          placeholder="KYC-2026-..."
        />
      </Field>
    </Dialog>
  );
}

function StatementFigure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-sunken px-3 py-2">
      <div className="text-xs text-ink-2">{label}</div>
      <div className="mt-0.5 font-semibold">
        <Money value={value} />
      </div>
    </div>
  );
}

/** Movements of an account over a period, with the balance after each one, as the holder would read them. */
function StatementDialog({
  account,
  onBack,
  onClose,
}: {
  account: AccountDetail;
  onBack: () => void;
  onClose: () => void;
}) {
  const { notify } = useToast();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const period = new URLSearchParams();
  if (from) period.set("from", from);
  if (to) period.set("to", to);
  const base = `/v1/accounts/${account.address}/statement`;
  const search = period.toString();
  const statement = useApi<Statement>(search ? `${base}?${search}` : base);
  const data = statement.data;
  // Until the operator picks a date, each field shows the one the API applied.
  const shownFrom = from || data?.from || "";
  const shownTo = to || data?.to || "";

  const saveCsv = async () => {
    if (!data) return;
    const csv = new URLSearchParams({ from: data.from, to: data.to, format: "csv" });
    try {
      await download(`${base}?${csv.toString()}`, `statement-${account.address}-${data.from}-${data.to}.csv`);
    } catch (error) {
      notify("critical", "The statement could not be downloaded", describeError(error));
    }
  };

  return (
    <Dialog
      wide
      open
      onClose={onClose}
      title={`Statement of ${account.label ?? shortAddress(account.address)}`}
      description={
        data
          ? `${formatDate(data.from)} to ${formatDate(data.to)}, by business day in Dhaka. ${account.tier} account at ${account.institutionName}.`
          : "By business day in Dhaka. Without dates, the last 30 days."
      }
      footer={
        <>
          <Button onClick={onBack}>Back to the account</Button>
          <Button variant="primary" disabled={!data} onClick={() => void saveCsv()}>
            Download CSV
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From">
          <Input
            type="date"
            className="w-40"
            value={shownFrom}
            max={shownTo || undefined}
            onChange={(event) => setFrom(event.target.value)}
          />
        </Field>
        <Field label="To">
          <Input
            type="date"
            className="w-40"
            value={shownTo}
            min={shownFrom || undefined}
            onChange={(event) => setTo(event.target.value)}
          />
        </Field>
        {(from || to) && (
          <Button
            small
            variant="ghost"
            onClick={() => {
              setFrom("");
              setTo("");
            }}
          >
            Last 30 days
          </Button>
        )}
      </div>

      {statement.error ? (
        <p className="text-sm text-critical">{describeError(statement.error)}</p>
      ) : !data ? (
        <Loading />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatementFigure label="Opening balance" value={data.openingBalance} />
            <StatementFigure label="Money in" value={data.totalIn} />
            <StatementFigure label="Money out" value={data.totalOut} />
            <StatementFigure label="Closing balance" value={data.closingBalance} />
          </div>
          <div className="-mx-5 max-h-80 overflow-y-auto border-t border-line">
            <DataTable
              rowKey={(line) => line.index}
              rows={data.lines.map((line, index) => ({ ...line, index }))}
              empty="No movement in this period."
              columns={[
                {
                  header: "Booked",
                  cell: (line) => <span className="whitespace-nowrap text-ink-2">{formatDateTime(line.bookedAt)}</span>,
                },
                {
                  header: "Description",
                  cell: (line) => (
                    <span className="block min-w-0">
                      <span className="block">{line.description}</span>
                      <span className="block font-mono text-xs text-ink-3" title={line.counterparty}>
                        {shortAddress(line.counterparty)}
                      </span>
                    </span>
                  ),
                },
                {
                  header: "Money in",
                  align: "right",
                  cell: (line) => (line.moneyIn === "0" ? null : <Money value={line.moneyIn} />),
                },
                {
                  header: "Money out",
                  align: "right",
                  cell: (line) => (line.moneyOut === "0" ? null : <Money value={line.moneyOut} />),
                },
                { header: "Balance", align: "right", cell: (line) => <Money value={line.balance} /> },
                { header: "Transaction", cell: (line) => <TxHash hash={line.txHash} /> },
              ]}
            />
          </div>
        </>
      )}
    </Dialog>
  );
}

/** Moves funds out of an account under a court or supervisory order. */
function LegalOrderDialog({
  account,
  onBack,
  onClose,
}: {
  account: AccountDetail;
  onBack: () => void;
  onClose: () => void;
}) {
  const accounts = useApi<Account[]>("/v1/accounts?limit=200");
  const command = useCommand(onBack);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [orderRef, setOrderRef] = useState("");
  // Settlement modules hold funds they owe under instructions; an order never moves funds into one.
  const receivers = (accounts.data ?? []).filter(
    (item) => item.address !== account.address && item.status === "Active" && item.tier !== "System",
  );

  return (
    <Dialog
      open
      onClose={onClose}
      title={`Legal order on ${account.label ?? shortAddress(account.address)}`}
      description="Moves funds out of the account under a court or supervisory order, a frozen account included. The receiving account must be active and stay within the balance cap of its tier."
      footer={
        <>
          <Button onClick={onBack}>Back to the account</Button>
          <Button
            variant="danger"
            disabled={!to || !amount || !orderRef.trim() || command.isPending}
            onClick={() =>
              command.mutate({
                path: `/v1/accounts/${account.address}/legal-order`,
                done: "Legal order carried out",
                body: { to, amount, orderRef: orderRef.trim() },
              })
            }
          >
            Carry out the order
          </Button>
        </>
      }
    >
      <Facts
        items={[
          ["Status", <StatusBadge key="status" status={account.status} />],
          ["Balance on chain", <Money key="balance" value={account.chainBalance} />],
        ]}
      />
      <Field label="Receiving account">
        <Select value={to} onChange={(event) => setTo(event.target.value)}>
          <option value="">Select an account</option>
          {receivers.map((item) => (
            <option key={item.address} value={item.address}>
              {accountName(item)} &middot; {item.tier} &middot; {item.institutionName}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Amount in taka">
          <Input
            inputMode="decimal"
            placeholder="0.00"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
        </Field>
        <Field label="Order reference" hint="Recorded on chain with the movement.">
          <Input value={orderRef} maxLength={31} onChange={(event) => setOrderRef(event.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

type AccountView = "account" | "statement" | "legal-order";

function AccountDialog({ address, onClose }: { address: string; onClose: () => void }) {
  const operator = useOperator();
  const { data: account } = useApi<AccountDetail>(`/v1/accounts/${address}`);
  const [view, setView] = useState<AccountView>("account");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [tier, setTier] = useState("");
  const [closing, setClosing] = useState(false);
  const command = useCommand(() => {
    setTier("");
    setClosing(false);
  });

  if (!account) {
    return (
      <Dialog wide open onClose={onClose} title="Account">
        <Loading />
      </Dialog>
    );
  }
  const back = () => setView("account");
  if (view === "statement") return <StatementDialog account={account} onBack={back} onClose={onClose} />;
  if (view === "legal-order") return <LegalOrderDialog account={account} onBack={back} onClose={onClose} />;

  const ownAccount = hasRole(operator, ["institution_admin"]) && operator.institutionId === account.institutionId;
  const mayFreeze = ownAccount || hasRole(operator, ["supervisor"]);
  const mayReadStatement = ownAccount || hasRole(operator, ["supervisor", "compliance_officer"]);
  const balance = BigInt(account.chainBalance);
  const mayOrder = hasRole(operator, ["supervisor"]) && balance > 0n && account.tier !== "System";
  const isCustomer = account.tier !== "Institution" && account.tier !== "System";
  const base = `/v1/accounts/${account.address}`;

  return (
    <Dialog
      wide
      open
      onClose={onClose}
      title={account.label ?? account.address}
      description={`${account.tier} account at ${account.institutionName}${account.district ? `, ${account.district}` : ""}`}
    >
      <div className="grid gap-6 md:grid-cols-2">
        <Facts
          items={[
            ["Status", <StatusBadge key="status" status={account.status} />],
            ["Balance on chain", <Money key="balance" value={account.chainBalance} />],
            ["Sent today", <Money key="spent" value={account.spentToday} />],
            ["Opened", formatDateTime(account.openedAt)],
          ]}
        />
        <Facts
          items={[
            ["Per transaction", account.limits ? unlimited(account.limits.perTransaction) : "-"],
            ["Per day", account.limits ? unlimited(account.limits.dailyOutflow) : "-"],
            ["Maximum balance", account.limits ? unlimited(account.limits.maxBalance) : "-"],
            ["Freeze reference", account.statusReason ?? "-"],
          ]}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-mono text-xs break-all text-ink-3">{account.address}</p>
        <div className="flex gap-2">
          {mayReadStatement && (
            <Button small onClick={() => setView("statement")}>
              Statement
            </Button>
          )}
          {mayOrder && (
            <Button small variant="danger" onClick={() => setView("legal-order")}>
              Legal order
            </Button>
          )}
        </div>
      </div>

      {isCustomer && (ownAccount || mayFreeze) && account.status !== "Closed" && (
        <div className="flex flex-wrap items-end gap-2 rounded-lg bg-sunken px-4 py-3">
          {ownAccount && account.status === "Active" && (
            <>
              <Field label="Amount in taka">
                <Input
                  className="w-36"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </Field>
              <Button
                disabled={!amount || command.isPending}
                onClick={() => command.mutate({ path: `${base}/cash-in`, done: "Wallet credited", body: { amount } })}
              >
                Cash in
              </Button>
              <Button
                disabled={!amount || command.isPending}
                onClick={() =>
                  command.mutate({ path: `${base}/cash-out`, done: "Funds returned to settlement", body: { amount } })
                }
              >
                Cash out
              </Button>
            </>
          )}
          {mayFreeze && account.status === "Active" && (
            <>
              <Field label="Case reference">
                <Input
                  className="w-44"
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  maxLength={31}
                />
              </Field>
              <Button
                variant="danger"
                disabled={!reason || command.isPending}
                onClick={() => command.mutate({ path: `${base}/freeze`, done: "Account frozen", body: { reason } })}
              >
                Freeze
              </Button>
            </>
          )}
          {mayFreeze && account.status === "Frozen" && (
            <Button
              disabled={command.isPending}
              onClick={() => command.mutate({ path: `${base}/unfreeze`, done: "Freeze lifted" })}
            >
              Lift freeze
            </Button>
          )}
        </div>
      )}

      {isCustomer && ownAccount && account.status !== "Closed" && (
        <div className="space-y-3 rounded-lg bg-sunken px-4 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <Field label="KYC tier">
              <Select className="w-40" value={tier} onChange={(event) => setTier(event.target.value)}>
                <option value="">Move to&hellip;</option>
                {CUSTOMER_TIERS.filter((item) => item !== account.tier).map((item) => (
                  <option key={item}>{item}</option>
                ))}
              </Select>
            </Field>
            <Button
              disabled={!tier || command.isPending}
              onClick={() =>
                command.mutate({ path: `${base}/tier`, done: `Moved to the ${tier} tier`, body: { tier } })
              }
            >
              Change tier
            </Button>
            {account.status === "Active" && !closing && (
              <Button variant="danger" className="ml-auto" onClick={() => setClosing(true)}>
                Close account
              </Button>
            )}
          </div>
          {closing && (
            <div className="rounded-lg border border-critical/40 bg-surface px-4 py-3 text-sm">
              <p>
                Closing is final: the account can no longer send or receive.
                {balance > 0n ? ` Cash out its balance of ${formatTaka(balance)} first.` : " Its balance is zero."}
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <Button onClick={() => setClosing(false)}>Keep it open</Button>
                <Button
                  variant="danger"
                  disabled={balance > 0n || command.isPending}
                  onClick={() => command.mutate({ path: `${base}/close`, done: "Account closed" })}
                >
                  Close for good
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="-mx-5 max-h-72 overflow-y-auto border-t border-line">
        <DataTable
          rowKey={(movement) => `${movement.txHash}-${movement.counterparty}-${movement.amount}`}
          rows={account.movements}
          empty="No movement on this account yet."
          columns={[
            {
              header: "When",
              cell: (movement) => (
                <span className="whitespace-nowrap text-ink-2">{formatDateTime(movement.blockTime)}</span>
              ),
            },
            {
              header: "Direction",
              cell: (movement) =>
                movement.orderRef ? (
                  <span className="block">
                    <Tag>{movement.incoming ? "Order in" : "Order out"}</Tag>
                    <span className="mt-0.5 block text-xs whitespace-nowrap text-ink-3">{movement.orderRef}</span>
                  </span>
                ) : (
                  <Tag>{movement.incoming ? "Received" : "Sent"}</Tag>
                ),
            },
            {
              header: "Counterparty",
              cell: (movement) => <Party label={movement.counterpartyLabel} address={movement.counterparty} />,
            },
            {
              header: "Amount",
              align: "right",
              cell: (movement) => (
                <span className="figures whitespace-nowrap">
                  {movement.incoming ? "+" : "−"}
                  {formatTaka(movement.amount)}
                </span>
              ),
            },
            { header: "Transaction", cell: (movement) => <TxHash hash={movement.txHash} /> },
          ]}
        />
      </div>
    </Dialog>
  );
}

function AccountsTab({ institutions }: { institutions: Institution[] }) {
  const [institution, setInstitution] = useState("");
  const [tier, setTier] = useState("");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const query = new URLSearchParams({ limit: "200" });
  if (institution) query.set("institution", institution);
  if (tier) query.set("tier", tier);
  if (search.trim()) query.set("search", search.trim());
  const accounts = useApi<Account[]>(`/v1/accounts?${query}`);

  const columns: Column<Account>[] = [
    {
      header: "Account",
      cell: (account) => <Party label={account.label} address={account.address} note={account.district} />,
    },
    { header: "Institution", cell: (account) => account.institutionName },
    { header: "Tier", cell: (account) => <Tag>{account.tier}</Tag> },
    { header: "Status", cell: (account) => <StatusBadge status={account.status} /> },
    { header: "Balance", align: "right", cell: (account) => <Money value={account.balance} /> },
  ];

  return (
    <Card
      title="Accounts"
      subtitle="Select an account to see its limits, movements and statement."
      flush
      actions={
        <>
          <Input
            className="w-44"
            placeholder="Search name or wallet"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Select
            className="w-48"
            value={institution}
            onChange={(event) => setInstitution(event.target.value)}
            aria-label="Institution"
          >
            <option value="">All institutions</option>
            {institutions.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </Select>
          <Select className="w-36" value={tier} onChange={(event) => setTier(event.target.value)} aria-label="Tier">
            <option value="">All tiers</option>
            {["Basic", "Full", "Merchant", "Corporate", "Institution"].map((item) => (
              <option key={item}>{item}</option>
            ))}
          </Select>
        </>
      }
    >
      <DataTable
        rowKey={(account) => account.address}
        rows={accounts.data}
        columns={columns}
        onRowClick={(account) => setOpen(account.address)}
      />
      {open && <AccountDialog address={open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

// ------------------------------------------------------------------ merchants

function QrDialog({ merchant, onClose }: { merchant: Merchant; onClose: () => void }) {
  const [amount, setAmount] = useState("");
  const [invoiceRef, setInvoiceRef] = useState("");
  const [code, setCode] = useState<{ payload: string; svg: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const build = async () => {
    setError(null);
    try {
      setCode(
        await api.post<{ payload: string; svg: string }>(`/v1/merchants/${merchant.id}/qr`, {
          amount: amount || undefined,
          invoiceRef: invoiceRef || undefined,
        }),
      );
    } catch (failure) {
      setCode(null);
      setError(describeError(failure));
    }
  };

  return (
    <Dialog
      wide
      open
      onClose={onClose}
      title={`Bangla QR for ${merchant.name}`}
      description="Leave the amount empty for a static code the customer fills in, or set it for a single invoice."
    >
      <div className="grid gap-6 md:grid-cols-[1fr_15rem]">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Field label="Amount in taka">
              <Input
                inputMode="decimal"
                placeholder="Static code"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
              />
            </Field>
            <Field label="Invoice number">
              <Input value={invoiceRef} onChange={(event) => setInvoiceRef(event.target.value)} maxLength={25} />
            </Field>
          </div>
          <Button variant="primary" onClick={() => void build()}>
            Generate code
          </Button>
          {error && <p className="text-sm text-critical">{error}</p>}
          {code && (
            <Field
              label="Payload"
              hint="EMVCo merchant-presented format: taka (050), Bangladesh (BD), CRC-16 checksum."
            >
              <textarea
                readOnly
                rows={5}
                value={code.payload}
                onFocus={(event) => event.target.select()}
                className="w-full rounded-lg border border-line bg-white px-3 py-2 font-mono text-xs break-all"
              />
            </Field>
          )}
        </div>
        <div className="qr flex aspect-square items-center justify-center rounded-lg border border-line bg-white p-3">
          {code ? (
            // Drawn as an image, so nothing inside the SVG the API returns can run in the console.
            <img
              alt={`Bangla QR code for ${merchant.name}`}
              src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code.svg)}`}
            />
          ) : (
            <span className="text-xs text-ink-3">The code appears here</span>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function OnboardMerchantDialog({ onClose }: { onClose: () => void }) {
  const operator = useOperator();
  const filter = new URLSearchParams({ limit: "200", tier: "Merchant", institution: operator.institutionId ?? "" });
  const accounts = useApi<Account[]>(`/v1/accounts?${filter.toString()}`);
  const command = useCommand(onClose);
  const [merchantId, setMerchantId] = useState("");
  const [account, setAccount] = useState("");
  const [name, setName] = useState("");
  const [city, setCity] = useState("");
  const [categoryCode, setCategoryCode] = useState(Object.keys(MERCHANT_CATEGORIES)[0] ?? "");
  const candidates = (accounts.data ?? []).filter((item) => item.status === "Active");
  const valid =
    MERCHANT_ID.exec(merchantId) !== null &&
    account !== "" &&
    QR_TEXT.exec(name.trim()) !== null &&
    QR_TEXT.exec(city.trim()) !== null;

  return (
    <Dialog
      open
      onClose={onClose}
      title="Onboard a merchant"
      description="The merchant is registered on chain and receives its payments in a Merchant-tier account your institution sponsors. Its name and city print on its Bangla QR code, in Latin letters."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!valid || command.isPending}
            onClick={() =>
              command.mutate({
                path: "/v1/merchants",
                done: `${name.trim()} onboarded`,
                body: {
                  merchantId,
                  account,
                  name: name.trim(),
                  city: city.trim(),
                  categoryCode: Number(categoryCode),
                },
              })
            }
          >
            Onboard
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Merchant id" hint="Capital letters, digits and hyphens.">
          <Input
            value={merchantId}
            maxLength={31}
            onChange={(event) => setMerchantId(event.target.value.toUpperCase())}
          />
        </Field>
        <Field label="Category">
          <Select value={categoryCode} onChange={(event) => setCategoryCode(event.target.value)}>
            {Object.entries(MERCHANT_CATEGORIES).map(([code, label]) => (
              <option key={code} value={code}>
                {label} ({code})
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <Field
        label="Account that receives the payments"
        hint={accounts.data && candidates.length === 0 ? "Open an active Merchant-tier account first." : undefined}
      >
        <Select value={account} onChange={(event) => setAccount(event.target.value)}>
          <option value="">Select an account</option>
          {candidates.map((item) => (
            <option key={item.address} value={item.address}>
              {accountName(item)} &middot; {item.district ?? "-"}
            </option>
          ))}
        </Select>
      </Field>
      <div className="grid grid-cols-[1fr_11rem] gap-4">
        <Field label="Name on the QR code">
          <Input value={name} maxLength={25} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="City">
          <Input value={city} maxLength={15} onChange={(event) => setCity(event.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

function SuspendMerchantDialog({ merchant, onClose }: { merchant: Merchant; onClose: () => void }) {
  const command = useCommand(onClose);
  const [reason, setReason] = useState("");
  return (
    <Dialog
      open
      onClose={onClose}
      title={`Suspend ${merchant.name}`}
      description="The merchant stops accepting payments until it is reinstated. It can still refund earlier payments."
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant="danger"
            disabled={!reason.trim() || command.isPending}
            onClick={() =>
              command.mutate({
                path: `/v1/merchants/${merchant.id}/suspend`,
                done: `${merchant.name} suspended`,
                body: { reason: reason.trim() },
              })
            }
          >
            Suspend
          </Button>
        </>
      }
    >
      <Field label="Reason" hint="Kept in the audit trail, for instance a case reference.">
        <Input value={reason} maxLength={31} onChange={(event) => setReason(event.target.value)} />
      </Field>
    </Dialog>
  );
}

function MerchantsTab() {
  const operator = useOperator();
  const merchants = useApi<Merchant[]>("/v1/merchants");
  const command = useCommand();
  const [qrFor, setQrFor] = useState<Merchant | null>(null);
  const [suspending, setSuspending] = useState<Merchant | null>(null);
  const [onboarding, setOnboarding] = useState(false);
  const acquires = (merchant: Merchant) =>
    hasRole(operator, ["institution_admin"]) && merchant.acquirerId === operator.institutionId;

  const columns: Column<Merchant>[] = [
    {
      header: "Merchant",
      cell: (merchant) => (
        <span>
          <span className="font-medium">{merchant.name}</span>
          <span className="block text-xs text-ink-3">
            {merchant.id} &middot; {merchant.city}
          </span>
        </span>
      ),
    },
    { header: "Category", cell: (merchant) => `${merchant.category} (${merchant.categoryCode})` },
    { header: "Acquirer", cell: (merchant) => merchant.acquirerName },
    { header: "Fee", align: "right", cell: (merchant) => formatBps(merchant.feeBps) },
    { header: "Payments", align: "right", cell: (merchant) => merchant.payments },
    { header: "Volume", align: "right", cell: (merchant) => <Money value={merchant.volume} /> },
    { header: "Status", cell: (merchant) => <StatusBadge status={merchant.active ? "Active" : "Suspended"} /> },
    {
      header: "",
      align: "right",
      cell: (merchant) => (
        <span className="flex justify-end gap-1.5">
          {acquires(merchant) &&
            (merchant.active ? (
              <Button small variant="danger" onClick={() => setSuspending(merchant)}>
                Suspend
              </Button>
            ) : (
              <Button
                small
                disabled={command.isPending}
                onClick={() =>
                  command.mutate({
                    path: `/v1/merchants/${merchant.id}/reinstate`,
                    done: `${merchant.name} accepts payments again`,
                  })
                }
              >
                Reinstate
              </Button>
            ))}
          <Button small onClick={() => setQrFor(merchant)}>
            QR code
          </Button>
        </span>
      ),
    },
  ];

  return (
    <Card
      title="Merchants"
      subtitle="Onboarded by their acquiring institution. The fee follows the merchant category."
      flush
      actions={
        <RoleGate roles={["institution_admin"]}>
          <Button small variant="primary" onClick={() => setOnboarding(true)}>
            Onboard a merchant
          </Button>
        </RoleGate>
      }
    >
      <DataTable rowKey={(merchant) => merchant.id} rows={merchants.data} columns={columns} />
      {qrFor && <QrDialog merchant={qrFor} onClose={() => setQrFor(null)} />}
      {suspending && <SuspendMerchantDialog merchant={suspending} onClose={() => setSuspending(null)} />}
      {onboarding && <OnboardMerchantDialog onClose={() => setOnboarding(false)} />}
    </Card>
  );
}

// ------------------------------------------------------------------ institutions and policy

function InstitutionsTab({ institutions }: { institutions: Institution[] | undefined }) {
  const columns: Column<Institution>[] = [
    {
      header: "Institution",
      cell: (item) => (
        <span>
          <span className="font-medium">{item.name}</span>
          <span className="block text-xs text-ink-3">
            {item.id} &middot; {item.country}
          </span>
        </span>
      ),
    },
    { header: "Licence category", cell: (item) => humanise(item.kind) },
    { header: "Status", cell: (item) => <StatusBadge status={item.active ? "Active" : "Suspended"} /> },
    { header: "Settlement balance", align: "right", cell: (item) => <Money value={item.settlementBalance} /> },
    { header: "Customer accounts", align: "right", cell: (item) => item.customerAccounts },
    { header: "Customer balances", align: "right", cell: (item) => <Money value={item.customerBalances} muted /> },
  ];
  return (
    <Card
      title="Member institutions"
      subtitle="Admitted by the network operator. Suspending an institution suspends every account it sponsors."
      flush
    >
      <DataTable rowKey={(item) => item.id} rows={institutions} columns={columns} />
    </Card>
  );
}

function PolicyTab() {
  const { data: policy } = useApi<Policy>("/v1/policy");
  if (!policy) return <Loading />;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card
        title="Limits by KYC tier"
        subtitle="Enforced by the token on every movement. The business day rolls over at midnight in Dhaka."
        flush
      >
        <DataTable
          rowKey={(row) => row.tier}
          rows={policy.tierLimits}
          columns={[
            { header: "Tier", cell: (row) => <Tag>{row.tier}</Tag> },
            { header: "Per transaction", align: "right", cell: (row) => unlimited(row.perTransaction) },
            { header: "Per day", align: "right", cell: (row) => unlimited(row.dailyOutflow) },
            { header: "Maximum balance", align: "right", cell: (row) => unlimited(row.maxBalance) },
          ]}
        />
      </Card>
      <Card
        title="Merchant fees"
        subtitle={
          policy.feeSchedule
            ? `Default ${formatBps(policy.feeSchedule.defaultFeeBps)}; the acquirer keeps ${formatBps(policy.feeSchedule.acquirerShareBps)} of each fee.`
            : undefined
        }
        flush
      >
        <DataTable
          rowKey={(row) => row.categoryCode}
          rows={policy.categoryFees}
          columns={[
            { header: "Category", cell: (row) => row.category },
            { header: "Code", cell: (row) => <span className="font-mono text-xs">{row.categoryCode}</span> },
            { header: "Fee", align: "right", cell: (row) => formatBps(row.feeBps) },
          ]}
        />
      </Card>
    </div>
  );
}

export function DirectoryPage() {
  const [tab, setTab] = useState<Tab>("institutions");
  const [opening, setOpening] = useState(false);
  const institutions = useApi<Institution[]>("/v1/institutions");

  return (
    <>
      <PageHeader
        title="Directory"
        description="Who is on the network: licensed institutions, the accounts they sponsor, merchants and the policy that applies to them."
        actions={
          <RoleGate roles={["institution_admin"]}>
            <Button variant="primary" onClick={() => setOpening(true)}>
              Open an account
            </Button>
          </RoleGate>
        }
      />
      <div className="mb-4">
        <Segmented label="Directory section" value={tab} options={TABS} onChange={setTab} />
      </div>
      {tab === "institutions" && <InstitutionsTab institutions={institutions.data} />}
      {tab === "accounts" && <AccountsTab institutions={institutions.data ?? []} />}
      {tab === "merchants" && <MerchantsTab />}
      {tab === "policy" && <PolicyTab />}
      {opening && <OpenAccountDialog onClose={() => setOpening(false)} />}
    </>
  );
}
