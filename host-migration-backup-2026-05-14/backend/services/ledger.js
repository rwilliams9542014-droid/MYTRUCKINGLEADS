import { query } from "../config/db.js";
import { createHmac } from "node:crypto";
import { schedule } from "./notices.js";

export const ref = (x) => (typeof x === "string" ? x : x?.id);
export const iso = (n) => (n ? new Date(n * 1000).toISOString() : undefined);
const sum = (rows) => rows?.reduce((n, r) => n + r.amount, 0);
export function normalize(o) {
  const items = o.items?.data || [];
  const first = items[0];
  const method = o.payment_method_details;
  const card = method?.card;
  const fingerprint = card?.fingerprint;
  const fee = o.balance_transactions?.filter((x) => x.currency === o.currency);
  return {
    objectId: o.id,
    object: o.object,
    status: o.status || o.payment_status,
    created: iso(o.created),
    number: o.number,
    amount: o.amount ?? o.amount_paid ?? o.amount_total,
    currency: o.currency,
    dueAmount: o.amount_due,
    discount: sum(o.total_discount_amounts),
    tax: sum(o.total_taxes || o.total_tax_amounts),
    paid: iso(o.status_transitions?.paid_at),
    method: method?.type,
    brand: card?.brand,
    last4: card?.last4,
    methodGroup:
      fingerprint && process.env.BILLING_MATCH_KEY
        ? createHmac("sha256", process.env.BILLING_MATCH_KEY)
            .update(fingerprint)
            .digest("hex")
        : undefined,
    failure:
      o.failure_code ||
      o.last_payment_error?.code ||
      o.last_finalization_error?.code,
    receipt: o.receipt_url ? o.id : undefined,
    pdf: o.invoice_pdf ? o.id : undefined,
    refunded: o.amount_refunded,
    refundDate: o.object === "refund" ? iso(o.created) : undefined,
    start: iso(
      o.current_period_start ||
        first?.current_period_start ||
        o.lines?.data?.[0]?.period?.start ||
        o.period_start,
    ),
    end: iso(
      o.current_period_end ||
        first?.current_period_end ||
        o.lines?.data?.[0]?.period?.end ||
        o.period_end,
    ),
    trialStart: iso(o.trial_start),
    trialEnd: iso(o.trial_end),
    cancelRequested: iso(o.canceled_at),
    cancelAt: iso(o.ended_at || o.cancel_at),
    cancelPending: o.cancel_at_period_end,
    interval: first?.price?.recurring?.interval,
    plan: o.metadata?.planId,
    items: items.map((i) => ({
      price: i.price.id,
      quantity: i.quantity,
      unit: i.price.unit_amount,
    })),
    recurring: first
      ? items.reduce((n, i) => n + i.price.unit_amount * i.quantity, 0)
      : undefined,
    reason: o.reason,
    deadline: iso(o.evidence_details?.due_by),
    submissions: o.evidence_details?.submission_count,
    fee: fee?.length ? fee.reduce((n, i) => n + i.fee, 0) : undefined,
  };
}
export async function enrich(stripe, o) {
  const chargeId =
    ref(o.charge || o.latest_charge) || (o.object === "charge" ? o.id : null);
  const charge =
    o.object === "charge"
      ? o
      : chargeId
        ? await stripe.charges.retrieve(chargeId)
        : null;
  const intent =
    ref(o.payment_intent || charge?.payment_intent) ||
    (o.object === "payment_intent" ? o.id : null);
  let invoice =
    ref(o.invoice || charge?.invoice) || (o.object === "invoice" ? o.id : null);
  if (!invoice && intent && chargeId) {
    const payments = await stripe.invoicePayments.list({
      payment: { type: "payment_intent", payment_intent: intent },
      limit: 1,
    });
    invoice = ref(payments.data[0]?.invoice);
  }
  const bill =
    o.object === "invoice"
      ? o
      : invoice
        ? await stripe.invoices.retrieve(invoice)
        : null;
  const sub =
    ref(
      o.subscription ||
        bill?.subscription ||
        bill?.parent?.subscription_details?.subscription,
    ) || (o.object === "subscription" ? o.id : null);
  const customer =
    ref(o.customer || charge?.customer || bill?.customer) ||
    (o.object === "customer" ? o.id : null);
  const dispute = o.object === "dispute" ? o.id : null;
  return { customer, sub, invoice, charge: chargeId, intent, dispute };
}
export async function persist(
  stripe,
  event,
  source = "stripe",
  db = query,
  { linkedOnly = false } = {},
) {
  const o = event.data.object;
  if (
    ![
      "subscription",
      "checkout.session",
      "invoice",
      "charge",
      "payment_intent",
      "refund",
      "dispute",
      "customer",
    ].includes(o.object)
  )
    return;
  const refs = await enrich(stripe, o);
  const { customer, sub, invoice, charge, intent, dispute } = refs;
  const matched = (
    await db(
      `SELECT id FROM users WHERE stripe_customer_id=$1 OR stripe_subscription_id=$2
 UNION SELECT user_id FROM subscription_consents WHERE stripe_customer_id=$1 OR stripe_subscription_id=$2 OR checkout_session_id=$3`,
      [customer, sub, o.id],
    )
  ).rows;
  const account = matched.length === 1 ? matched[0].id : null;
  if (linkedOnly && !account) return false;
  const facts = normalize(o);
  if (source === "import" && event.id.startsWith("snapshot:"))
    facts.observedSnapshot = true;
  const saved = await db(
    `INSERT INTO evidence_log(key,account,source,kind,occurred,customer,sub,invoice,charge,intent,dispute,facts)
 VALUES($1,$2,$3,$4,to_timestamp($5),$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(key) DO NOTHING`,
    [
      event.id,
      account,
      source,
      event.type,
      event.created,
      customer,
      sub,
      invoice,
      charge,
      intent,
      dispute,
      facts,
    ],
  );
  if (
    dispute &&
    account &&
    event.type === "charge.dispute.created" &&
    (source === "stripe" || source === "reconciliation")
  ) {
    const { prepare, dossier } = await import("./report.js");
    const review = prepare(await dossier(account, dispute, db));
    await db(
      "INSERT INTO evidence_log(key,account,source,kind,facts) VALUES($1,$2,'system','dispute.checklist',$3) ON CONFLICT DO NOTHING",
      [
        "checklist:" + dispute,
        account,
        {
          dispute,
          missing: review.warnings,
          summary: review.intro,
          available: review.lines.filter(Boolean).map((section) => section[0]),
        },
      ],
    );
  }
  if (source === "import") return Boolean(saved.rowCount);
  if (source === "reconciliation") {
    if (dispute)
      await schedule(db, {
        account,
        event,
        refs,
        current: await stripe.disputes.retrieve(dispute),
      });
    return Boolean(saved.rowCount);
  }

  if (dispute || account) {
    const current = dispute
      ? await stripe.disputes.retrieve(dispute)
      : o.object === "subscription"
        ? await stripe.subscriptions.retrieve(sub)
        : o;
    await schedule(db, { account, event, refs, current });
  }
  if (
    account &&
    [
      "charge.failed",
      "charge.succeeded",
      "customer.subscription.created",
      "invoice.payment_failed",
    ].includes(event.type)
  ) {
    const reasons = [];
    if (
      facts.methodGroup &&
      (
        await db(
          "SELECT 1 FROM evidence_log WHERE facts->>'methodGroup'=$1 AND account<>$2 LIMIT 1",
          [facts.methodGroup, account],
        )
      ).rowCount
    )
      reasons.push("Payment method associated with multiple accounts");
    if (
      event.type.endsWith("failed") &&
      (
        await db(
          "SELECT count(*)::int AS n FROM evidence_log WHERE account=$1 AND kind=$2 AND occurred>now()-interval '24 hours'",
          [account, event.type],
        )
      ).rows[0].n >= 3
    )
      reasons.push("Repeated payment failures");
    if (
      facts.trialStart &&
      (
        await db(
          "SELECT 1 FROM evidence_log WHERE customer=$1 AND sub<>$2 AND facts->>'trialStart' IS NOT NULL LIMIT 1",
          [customer, sub],
        )
      ).rowCount
    )
      reasons.push("Multiple trials on Stripe customer");
    for (const reason of reasons)
      await db(
        "INSERT INTO evidence_log(key,account,source,kind,facts) VALUES($1,$2,'system','review.flag',$3) ON CONFLICT DO NOTHING",
        [event.id + reason, account, { reason }],
      );
  }
}

// Attach late records only when one internal account owns the Stripe reference.
export async function reconcileLinks(db = query) {
  return db(`WITH owners AS (
 SELECT id AS account,stripe_customer_id AS customer,stripe_subscription_id AS sub FROM users
 UNION SELECT user_id,stripe_customer_id,stripe_subscription_id FROM subscription_consents WHERE user_id IS NOT NULL
 ), candidates AS (
 SELECT l.id,o.account FROM evidence_log l JOIN owners o ON o.customer=l.customer WHERE l.account IS NULL
 UNION SELECT l.id,o.account FROM evidence_log l JOIN owners o ON o.sub=l.sub WHERE l.account IS NULL
 )
 INSERT INTO evidence_links(event_id,account) SELECT id,min(account) FROM candidates GROUP BY id HAVING count(*)=1 ON CONFLICT DO NOTHING`);
}
