// No mutations, purchases, emails or database queries.
import Stripe from "stripe";

const key = process.env.STRIPE_SECRET_KEY || "";
if (!/^(sk|rk)_test_/.test(key))
  throw Error("Refusing to run without a Stripe test-mode key.");
const stripe = new Stripe(key);
const prices = [
  [
    "month",
    process.env.STRIPE_PRICE_PRODUCER_PRO_MONTHLY ||
      process.env.STRIPE_PRICE_PRO_MONTHLY ||
      process.env.STRIPE_PRICE_PRO,
  ],
  [
    "month",
    process.env.STRIPE_PRICE_ADDITIONAL_STATE_MONTHLY ||
      process.env.STRIPE_PRICE_ADDITIONAL_STATE,
  ],
  [
    "month",
    process.env.STRIPE_PRICE_ADDITIONAL_USER_MONTHLY ||
      process.env.STRIPE_PRICE_ADDITIONAL_USER,
  ],
  [
    "year",
    process.env.STRIPE_PRICE_PRODUCER_PRO_ANNUAL ||
      process.env.STRIPE_PRICE_PRO_ANNUAL,
  ],
];
const endpoint = new URL("/api/billing/webhook", process.env.FRONTEND_URL);
if (
  endpoint.protocol !== "https:" ||
  ["mytruckingleads.com", "www.mytruckingleads.com"].includes(endpoint.hostname)
)
  throw Error("Set an isolated HTTPS sandbox origin");
for (const [period, id] of prices) {
  if (!id) throw Error("Missing sandbox price for " + period);
  const p = await stripe.prices.retrieve(id);
  if (
    p.livemode !== false ||
    !p.active ||
    p.currency !== "usd" ||
    p.recurring?.interval !== period ||
    p.recurring.interval_count !== 1 ||
    !Number.isSafeInteger(p.unit_amount)
  )
    throw Error("Incompatible sandbox price");
}
let count = 0;
for await (const item of stripe.webhookEndpoints.list({ limit: 100 })) {
  if (item.url !== endpoint.href || item.status !== "enabled") continue;
  count++;
  if (item.livemode !== false) throw Error("Expected a test endpoint");
  console.log("Webhook API version", item.api_version || "account default");
  const missing = [
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed",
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
    "charge.refunded",
    "charge.dispute.created",
    "charge.dispute.updated",
    "charge.dispute.closed",
    "refund.created",
    "refund.updated",
    "refund.failed",
  ].filter(
    (e) =>
      !item.enabled_events.includes("*") && !item.enabled_events.includes(e),
  );
  if (missing.length) throw Error("Missing events " + missing.join(", "));
}
if (count !== 1) throw Error("Expected exactly one active sandbox endpoint");
console.log("PASS Stripe test-mode prices and webhook selection");
