// Reads Stripe through the app's existing connection. Never calls subscription
// sync, checkout, refund, payment or dispute mutation methods.
import { setTimeout as pause } from "node:timers/promises";
import { query } from "../config/db.js";
import { sha } from "./disclosure.js";
import { normalize, persist } from "./ledger.js";
import { requiredEvents } from "./billingInventory.js";

const snapshots = [
  "customers",
  "subscriptions",
  "invoices",
  "charges",
  "paymentIntents",
  "refunds",
  "disputes",
];
const supported = new Set(requiredEvents);
const day = 86400;

export async function importLinked(stripe, db = query) {
  const cutoff = Math.floor(Date.now() / 1000);
  const summary = {};
  for (const resource of [...snapshots, "events"]) {
    const counters = { inserted: 0, skipped: 0, errors: 0 };
    summary[resource] = counters;
    const params = { limit: 100, created: { lte: cutoff } };
    if (resource === "subscriptions") params.status = "all";
    if (resource === "events") params.created.gte = cutoff - 29 * day;
    for await (const row of stripe[resource].list(params)) {
      if (row.livemode !== true) throw Error("Unexpected mode");
      if (resource === "events" && !supported.has(row.type)) {
        counters.skipped++;
        continue;
      }
      const event =
        resource === "events"
          ? row
          : {
              id:
                "snapshot:" +
                row.id +
                ":" +
                sha(JSON.stringify(normalize(row))),
              type: "import." + row.object,
              created: cutoff,
              data: { object: row },
            };
      try {
        const inserted = await persist(stripe, event, "import", db, {
          linkedOnly: true,
        });
        counters[inserted ? "inserted" : "skipped"]++;
      } catch {
        counters.errors++;
      }
      await pause(180);
    }
    console.log("Linked history", resource, JSON.stringify(counters));
  }
  const totals = (
    await db(`SELECT
  (SELECT count(*)::int FROM evidence_payments WHERE account IS NOT NULL) payments,
  (SELECT count(*)::int FROM evidence_latest WHERE account IS NOT NULL AND facts->>'object'='dispute') disputes,
  (SELECT count(*)::int FROM evidence_latest WHERE account IS NOT NULL AND dispute IS NOT NULL AND charge IS NOT NULL AND invoice IS NOT NULL) disputes_with_invoice,
  (SELECT count(*)::int FROM evidence_latest WHERE account IS NOT NULL AND dispute IS NOT NULL AND sub IS NOT NULL) disputes_with_subscription,
  (SELECT count(*)::int FROM subscription_consents) consents`)
  ).rows[0];
  console.log("Linked history totals", JSON.stringify(totals));
  return summary;
}

// Recover missing financial events independently of the webhooks that grant
// access. A durable cursor retries interrupted scans with a five-minute overlap.
export async function recoverEvents(stripe, db = query) {
  const end = Math.floor(Date.now() / 1000);
  const state = (
    await db(
      "SELECT extract(epoch FROM coalesce(recovered_through,installed_at))::bigint AS last FROM billing_install WHERE singleton",
    )
  ).rows[0];
  const from = Math.max(Number(state.last) - 300, end - 29 * day);
  const params = { created: { gte: from, lte: end }, limit: 100 };
  let count = 0;
  for await (const event of stripe.events.list(params)) {
    if (
      !event.livemode ||
      !supported.has(event.type) ||
      !/^(charge\.|refund\.|invoice\.|payment_intent\.)/.test(event.type)
    )
      continue;
    if (
      !event.type.startsWith("charge.dispute.") &&
      (await db("SELECT 1 FROM evidence_log WHERE key=$1", [event.id])).rowCount
    )
      continue;
    // Only disputes can schedule alerts on this path. Retried webhooks still
    // handle subscription state and customer notices in the normal way.
    if (
      await persist(stripe, event, "reconciliation", db, { linkedOnly: true })
    )
      count++;
  }
  await db(
    "UPDATE billing_install SET recovered_through=greatest(recovered_through,to_timestamp($1)) WHERE singleton",
    [end],
  );
  return count;
}

export function startRecovery(stripe) {
  const env = process.env;
  if (
    env.RAILWAY_ENVIRONMENT_NAME !== "production" ||
    !/^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY || "")
  )
    return;
  let pending = false;
  async function tick() {
    if (pending) return;
    pending = true;
    try {
      const n = await recoverEvents(stripe);
      if (n) console.log("Billing events recovered", n);
    } catch {
      console.warn("Billing recovery pending");
    } finally {
      pending = false;
    }
  }
  if (env.BILLING_EVENT_RECOVERY === "true") {
    tick();
    setInterval(tick, 180000).unref();
  }
  if (
    env.RAILWAY_GIT_COMMIT_SHA &&
    env.BILLING_HISTORY_REVISION === env.RAILWAY_GIT_COMMIT_SHA
  ) {
    importLinked(stripe).catch(() =>
      console.warn("Linked history interrupted"),
    );
  }
}
