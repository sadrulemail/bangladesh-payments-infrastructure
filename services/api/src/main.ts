import { MODULE_LABELS, deployment } from "./chain/network";
import { config } from "./config";
import { migrate } from "./db/migrate";
import { pool } from "./db/pool";
import { buildServer } from "./http/server";
import { indexer } from "./indexer/indexer";
import { reconcile } from "./ledger/reconciliation";
import { scanActivity } from "./monitoring/scanner";

/** Module wallets hold funds in transit; give them a name wherever an account label is shown. */
async function labelModules(): Promise<void> {
  for (const [name, address] of Object.entries(deployment.contracts)) {
    await pool.query(
      `INSERT INTO account_profiles (address, label)
       VALUES ($1, $2)
       ON CONFLICT (address) DO UPDATE SET label = EXCLUDED.label`,
      [address.toLowerCase(), MODULE_LABELS[name as keyof typeof MODULE_LABELS]],
    );
  }
}

/** Transaction monitoring looks at the new movements this often. */
const MONITORING_INTERVAL_MS = 10_000;

/**
 * Runs `task` every `ms` milliseconds, never two runs at once. `stop` waits for a run in progress, so the
 * database pool is not closed under it.
 */
function every(ms: number, name: string, task: () => Promise<unknown>): { stop: () => Promise<void> } {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    running ??= task()
      .catch((error: unknown) => console.error(`${name} failed`, error))
      .finally(() => {
        running = undefined;
      });
  }, ms);
  timer.unref();
  return {
    stop: async () => {
      clearInterval(timer);
      await running;
    },
  };
}

async function main(): Promise<void> {
  await migrate();
  await labelModules();
  await indexer.start();

  const app = await buildServer();
  await app.listen({ host: config.http.host, port: config.http.port });
  const reconciliation = every(config.reconciliationMinutes * 60_000, "Scheduled reconciliation", () =>
    reconcile("schedule"),
  );
  const monitoring = every(MONITORING_INTERVAL_MS, "Transaction monitoring", scanActivity);
  console.log(
    `TakaRail API on http://${config.http.host}:${config.http.port} (docs at /docs), block ${indexer.position}`,
  );

  const shutdown = async () => {
    await Promise.all([reconciliation.stop(), monitoring.stop()]);
    await indexer.stop();
    await app.close();
    await pool.end();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
