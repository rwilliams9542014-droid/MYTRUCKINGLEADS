// Aggregate inventory only. Do not persist Stripe objects, addresses or identifiers.
import { setTimeout as pause } from "node:timers/promises";
import { query } from "../config/db.js";

export const requiredEvents = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.trial_will_end",
  "invoice.created",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "charge.succeeded",
  "charge.failed",
  "charge.updated",
  "charge.refunded",
  "charge.refund.updated",
  "refund.created",
  "refund.updated",
  "refund.failed",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
];

function isSiteWebhook(endpoint) {
  const url = new URL(endpoint.url);
  return (
    endpoint.livemode &&
    !endpoint.application &&
    url.protocol === "https:" &&
    [
      "www.mytruckingleads.com",
      "mytruckingleads.com",
      "mytruckingleads.up.railway.app",
      "backend-production-fde3.up.railway.app",
    ].includes(url.hostname) &&
    url.pathname.replace(/\/$/, "") === "/api/billing/webhook"
  );
}

async function coverage(stripe) {
  const endpoints = [];
  for await (const endpoint of stripe.webhookEndpoints.list({ limit: 100 })) {
    if (isSiteWebhook(endpoint)) {
      const enabled = endpoint.enabled_events || [];
      endpoints.push({
        active: endpoint.status === "enabled",
        version: endpoint.api_version || "account default",
        missing: requiredEvents.filter(
          (name) => !enabled.includes(name) && !enabled.includes("*"),
        ),
      });
    }
  }
  return endpoints;
}

export async function inventory(stripe, db = query) {
  const result = {};
  const mappings = await db(`WITH source AS (
    SELECT id account,stripe_customer_id customer,stripe_subscription_id sub FROM users
    UNION SELECT user_id,stripe_customer_id,stripe_subscription_id FROM subscription_consents WHERE user_id IS NOT NULL
  ) SELECT account, customer, sub FROM source WHERE customer IS NOT NULL OR sub IS NOT NULL`);
  const customers = new Map(),
    subs = new Map(),
    charges = new Set();
  function index(map, id, account) {
    if (!id) return;
    if (!map.has(id)) map.set(id, String(account));
    else if (map.get(id) !== String(account)) map.set(id, null);
  }
  for (const row of mappings.rows) {
    index(customers, row.customer, row.account);
    index(subs, row.sub, row.account);
  }
  result.local = (
    await db(`SELECT
    (SELECT COUNT(*)::int FROM subscription_consents) consents,
    (SELECT COUNT(*)::int FROM evidence_payments) recorded_charges,
    (SELECT COUNT(*)::int FROM evidence_jobs WHERE state IN ('failed','review')) mail_attention,
    (SELECT COUNT(*)::int FROM stripe_webhook_events WHERE status='failed') failed_events`)
  ).rows[0];
  try {
    result.webhooks = await coverage(stripe);
  } catch {
    result.webhooks = "unavailable";
  }
  const cutoff = Math.floor(Date.now() / 1000);
  for (const resource of [
    "customers",
    "subscriptions",
    "invoices",
    "charges",
    "paymentIntents",
    "refunds",
    "disputes",
    "events",
  ]) {
    const counts = { seen: 0, linked: 0 };
    if (resource === "disputes")
      Object.assign(counts, { needsResponse: 0, linkedNeedsResponse: 0 });
    if (resource === "charges") counts.linkedPaid = 0;
    if (resource === "subscriptions") counts.linkedRenewing = 0;
    try {
      const params = { limit: 100, created: { lte: cutoff } };
      if (resource === "subscriptions") params.status = "all";
      if (resource === "events") params.created.gte = cutoff - 29 * 86400;
      for await (const record of stripe[resource].list(params)) {
        if (record.livemode !== true) throw Error("Mode mismatch");
        const obj = resource === "events" ? record.data.object : record;
        const customerId = obj.object === "customer" ? obj.id : obj.customer;
        const subId =
          obj.object === "subscription"
            ? obj.id
            : obj.subscription ||
              obj.parent?.subscription_details?.subscription;
        const a = customers.get(customerId),
          b = subs.get(subId);
        const linked =
          a !== null &&
          b !== null &&
          (!a || !b || a === b) &&
          !!(a || b || charges.has(obj.charge));
        counts.seen++;
        if (linked) {
          counts.linked++;
          if (resource === "charges") {
            charges.add(obj.id);
            if (obj.status === "succeeded" && obj.amount > 0)
              counts.linkedPaid++;
          }
          if (
            resource === "subscriptions" &&
            ["active", "trialing"].includes(obj.status) &&
            !obj.cancel_at &&
            !obj.cancel_at_period_end
          )
            counts.linkedRenewing++;
        }
        if (
          resource === "disputes" &&
          ["needs_response", "warning_needs_response"].includes(obj.status)
        ) {
          counts.needsResponse++;
          if (linked) counts.linkedNeedsResponse++;
        }
        if (counts.seen % 100 === 0) await pause(250);
      }
      counts.complete = true;
    } catch {
      counts.complete = false;
    }
    result[resource] = counts;
  }
  return result;
}

export function startInventory(stripe) {
  const {
    RAILWAY_GIT_COMMIT_SHA: revision,
    BILLING_INVENTORY_REVISION: requested,
    RAILWAY_ENVIRONMENT_NAME: environment,
  } = process.env;
  if (environment !== "production" || !revision || revision !== requested)
    return;
  inventory(stripe)
    .then((summary) => {
      for (const [key, value] of Object.entries(summary))
        console.log("Billing inventory", key, JSON.stringify(value));
    })
    .catch(() => console.warn("Billing inventory unavailable"));
}
