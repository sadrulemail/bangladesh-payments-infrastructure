/** Transaction monitoring: the alerts the rules raise, and their review by compliance. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { pool, query, queryOne, transaction } from "../db/pool";
import { route } from "../http/route";
import { idParams, pagination } from "../http/schemas";
import { conflict, notFound } from "../lib/errors";
import { toJson } from "../lib/json";
import { ALERT_STATUSES, MONITORING_RULES } from "../monitoring/rules";

export function monitoringRoutes(app: FastifyInstance): void {
  route(app, {
    method: "GET",
    url: "/v1/monitoring/alerts",
    tag: "Monitoring",
    summary: "Alerts raised by transaction monitoring, open ones first",
    access: ["compliance_officer", "supervisor"],
    query: pagination.extend({
      status: z.enum(ALERT_STATUSES).optional(),
      rule: z.enum(MONITORING_RULES).optional(),
    }),
    handler: async ({ query: filter }) =>
      query(
        pool,
        `SELECT m.id, m.rule, m.wallet, p.label AS wallet_label, a.tier, a.status AS account_status,
                a.institution_id, i.name AS institution_name, m.business_date::text AS business_date,
                m.amount, m.movements, m.details, m.last_movement_at, m.raised_at, m.status,
                m.reviewed_by, m.reviewed_at, m.review_note
           FROM monitoring_alerts m
           JOIN accounts a ON a.address = m.wallet
           JOIN institutions i ON i.id = a.institution_id
           LEFT JOIN account_profiles p ON p.address = m.wallet
          WHERE ($1::text IS NULL OR m.status = $1)
            AND ($2::text IS NULL OR m.rule = $2)
          ORDER BY (m.status = 'Open') DESC, m.business_date DESC, m.id DESC
          LIMIT $3 OFFSET $4`,
        [filter.status ?? null, filter.rule ?? null, filter.limit, filter.offset],
      ),
  });

  for (const decision of ["clear", "report"] as const) {
    const status = decision === "clear" ? "Cleared" : "Reported";
    route(app, {
      method: "POST",
      url: `/v1/monitoring/alerts/:id/${decision}`,
      tag: "Monitoring",
      summary:
        decision === "clear"
          ? "Close an alert whose activity is explained"
          : "Close an alert by reporting the activity to the financial intelligence unit",
      access: ["compliance_officer"],
      params: idParams,
      body: z.object({ note: z.string().trim().min(5).max(500) }),
      handler: async ({ params, body, operator }) =>
        transaction(async (db) => {
          const alert = await queryOne<{ status: string; rule: string; wallet: string; businessDate: string }>(
            db,
            `SELECT status, rule, wallet, business_date::text AS business_date
               FROM monitoring_alerts
              WHERE id = $1
                FOR UPDATE`,
            [params.id],
          );
          if (!alert) throw notFound(`Alert ${params.id}`);
          if (alert.status !== "Open") throw conflict(`This alert was already ${alert.status.toLowerCase()}`);

          const reviewed = await queryOne(
            db,
            `UPDATE monitoring_alerts
                SET status = $2, reviewed_by = $3, reviewed_at = now(), review_note = $4
              WHERE id = $1
          RETURNING id, status, reviewed_by, reviewed_at, review_note`,
            [params.id, status, operator.username, body.note],
          );
          // A decision taken off chain goes into the audit trail with the change it made.
          await db.query("INSERT INTO audit_log (operator, action, details, outcome) VALUES ($1, $2, $3, 'Accepted')", [
            operator.username,
            `monitoring.${decision}`,
            toJson({
              alert: params.id,
              rule: alert.rule,
              wallet: alert.wallet,
              businessDate: alert.businessDate,
              note: body.note,
            }),
          ]);
          return reviewed;
        }),
    });
  }
}
