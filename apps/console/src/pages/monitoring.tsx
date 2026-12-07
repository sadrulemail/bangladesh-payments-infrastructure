/** Transaction monitoring: the alerts the rules raise, and their review by compliance. */
import { useState } from "react";

import {
  Button,
  Card,
  type Column,
  DataTable,
  Dialog,
  Empty,
  Facts,
  Field,
  Money,
  PageHeader,
  Party,
  Segmented,
  Select,
  StatusBadge,
  Tag,
} from "../components/ui";
import { countOf, formatDate, formatDateTime, formatTaka } from "../lib/format";
import { useApi, useCommand } from "../lib/hooks";
import { hasRole, useOperator } from "../lib/session";
import type { MonitoringAlert, MonitoringRule } from "../lib/types";

/** The rules in the words of a reviewer. The thresholds are those the API applies. */
const RULES: Record<MonitoringRule, { label: string; description: string }> = {
  CashThreshold: {
    label: "Cash threshold",
    description:
      "Cash of ৳10 lakh or more paid in, or taken out, during one business day. Reported to the BFIU as a cash transaction.",
  },
  PassThrough: {
    label: "Pass-through",
    description:
      "A person receives ৳1 lakh or more from other parties and sends 90% or more of it on during the same day.",
  },
  HighVelocity: {
    label: "High velocity",
    description: "Ten or more payments out of a Basic wallet during one business day.",
  },
};

const RULE_NAMES = Object.keys(RULES) as MonitoringRule[];

const STATUS_FILTERS = [
  { value: "Open", label: "Open" },
  { value: "Cleared", label: "Cleared" },
  { value: "Reported", label: "Reported" },
  { value: "all", label: "All" },
] as const;
type StatusFilter = (typeof STATUS_FILTERS)[number]["value"];

type Decision = "clear" | "report";

const taka = (value: string | number | undefined) => formatTaka(String(value ?? 0));

/** The figures that raised an alert. */
function findings(alert: MonitoringAlert): string {
  const { details } = alert;
  switch (alert.rule) {
    case "CashThreshold":
      return `Cash in ${taka(details.cashIn)} · cash out ${taka(details.cashOut)}`;
    case "PassThrough":
      return `Received ${taka(details.received)} · sent on ${taka(details.sentOn)} (${details.sharePercent}%)`;
    case "HighVelocity":
      return `${details.outgoing} payments out · ${taka(details.sent)}`;
  }
}

function ReviewDialog({
  alert,
  decision,
  onClose,
}: {
  alert: MonitoringAlert;
  decision: Decision;
  onClose: () => void;
}) {
  const command = useCommand(onClose);
  const [note, setNote] = useState("");
  const clearing = decision === "clear";

  return (
    <Dialog
      open
      onClose={onClose}
      title={clearing ? `Clear alert ${alert.id}` : `Report alert ${alert.id}`}
      description={
        clearing
          ? "The activity is explained. Say how: the note stays with the decision in the audit trail."
          : alert.rule === "CashThreshold"
            ? "The cash goes to the BFIU as a cash transaction report. Note the report reference."
            : "The activity goes to the BFIU as a suspicious transaction report. Note the report reference and the grounds."
      }
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            variant={clearing ? "primary" : "danger"}
            disabled={note.trim().length < 5 || command.isPending}
            onClick={() =>
              command.mutate({
                path: `/v1/monitoring/alerts/${alert.id}/${decision}`,
                done: clearing ? `Alert ${alert.id} cleared` : `Alert ${alert.id} reported`,
                body: { note: note.trim() },
              })
            }
          >
            {clearing ? "Clear alert" : "Report"}
          </Button>
        </>
      }
    >
      <Facts
        items={[
          ["Account", alert.walletLabel ?? alert.wallet],
          ["Rule", RULES[alert.rule].label],
          ["Business day", formatDate(alert.businessDate)],
          ["Amount", <Money key="amount" value={alert.amount} />],
          ["Findings", findings(alert)],
        ]}
      />
      <Field label="Review note" hint="5 to 500 characters.">
        <textarea
          rows={4}
          maxLength={500}
          value={note}
          onChange={(event) => setNote(event.target.value)}
          className="w-full rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink placeholder:text-ink-3 focus:border-brand focus:outline-none"
        />
      </Field>
    </Dialog>
  );
}

export function MonitoringPage() {
  const operator = useOperator();
  const [status, setStatus] = useState<StatusFilter>("Open");
  const [rule, setRule] = useState<MonitoringRule | "">("");
  const [review, setReview] = useState<{ alert: MonitoringAlert; decision: Decision } | null>(null);
  const mayRead = hasRole(operator, ["compliance_officer", "supervisor"]);
  const mayReview = hasRole(operator, ["compliance_officer"]);

  const filter = new URLSearchParams({ limit: "200" });
  if (status !== "all") filter.set("status", status);
  if (rule) filter.set("rule", rule);
  const alerts = useApi<MonitoringAlert[]>(`/v1/monitoring/alerts?${filter.toString()}`, {
    enabled: mayRead,
    refetchMs: 15_000,
  });

  const columns: Column<MonitoringAlert>[] = [
    {
      header: "Business day",
      cell: (alert) => (
        <span className="whitespace-nowrap">
          {formatDate(alert.businessDate)}
          <span className="block text-xs text-ink-3">Raised {formatDateTime(alert.raisedAt)}</span>
        </span>
      ),
    },
    {
      header: "Rule",
      cell: (alert) => (
        <span>
          <Tag>{RULES[alert.rule].label}</Tag>
          <span className="mt-0.5 block text-xs text-ink-3">{findings(alert)}</span>
        </span>
      ),
    },
    {
      header: "Account",
      cell: (alert) => (
        <Party label={alert.walletLabel} address={alert.wallet} note={`${alert.tier} · ${alert.institutionName}`} />
      ),
    },
    {
      header: "Amount",
      align: "right",
      cell: (alert) => (
        <span className="whitespace-nowrap">
          <Money value={alert.amount} />
          <span className="block text-xs text-ink-3">{countOf(alert.movements, "movement")}</span>
        </span>
      ),
    },
    {
      header: "Status",
      cell: (alert) => (
        <span className="block max-w-64">
          <StatusBadge status={alert.status} />
          {alert.reviewNote && (
            <span className="mt-0.5 block truncate text-xs text-ink-3" title={alert.reviewNote}>
              {alert.reviewedBy} · {alert.reviewNote}
            </span>
          )}
        </span>
      ),
    },
    {
      header: "",
      align: "right",
      cell: (alert) =>
        mayReview && alert.status === "Open" ? (
          <span className="flex justify-end gap-1.5">
            <Button small onClick={() => setReview({ alert, decision: "clear" })}>
              Clear
            </Button>
            <Button small variant="danger" onClick={() => setReview({ alert, decision: "report" })}>
              Report
            </Button>
          </span>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader
        title="Transaction monitoring"
        description="The activity of every customer wallet is checked per business day in Dhaka. An alert stays open until compliance clears it as explained or reports it to the BFIU."
      />

      {mayRead ? (
        <Card
          title="Alerts"
          subtitle="Open alerts first, then the most recent business day. A day still running updates its open alert."
          flush
          actions={
            <>
              <Select
                className="w-40"
                value={rule}
                onChange={(event) => setRule(event.target.value as MonitoringRule | "")}
                aria-label="Rule"
              >
                <option value="">All rules</option>
                {RULE_NAMES.map((name) => (
                  <option key={name} value={name}>
                    {RULES[name].label}
                  </option>
                ))}
              </Select>
              <Segmented label="Alert status" value={status} options={STATUS_FILTERS} onChange={setStatus} />
            </>
          }
        >
          <DataTable
            rowKey={(alert) => alert.id}
            rows={alerts.data}
            columns={columns}
            empty="No alert matches this filter."
          />
        </Card>
      ) : (
        <Card>
          <Empty>Alerts are open to the compliance officer and the supervisor.</Empty>
        </Card>
      )}

      <div className="mt-4 grid gap-4 md:grid-cols-3">
        {RULE_NAMES.map((name) => (
          <Card key={name} title={RULES[name].label}>
            <p className="text-sm text-ink-2">{RULES[name].description}</p>
          </Card>
        ))}
      </div>

      {review && <ReviewDialog alert={review.alert} decision={review.decision} onClose={() => setReview(null)} />}
    </>
  );
}
