import { query } from "../config/db.js";
import { sendEmailMessage } from "./emailService.js";
import { eastern, money, escapeHtml } from "./disclosure.js";
const day = 86400000;
export const openCase = (o) =>
  ["needs_response", "warning_needs_response"].includes(o.status) &&
  !o.evidence_details?.submission_count;
export async function schedule(db, { account, event, refs, current: o }) {
  const { sub, dispute, invoice, charge } = refs;
  const queue = async (kind, target, unique, due = Date.now()) =>
    db(
      `INSERT INTO evidence_jobs(key,account,kind,target,due) VALUES($1,$2,$3,$4,$5)
 ON CONFLICT DO NOTHING`,
      [kind + ":" + unique, account, kind, target, new Date(due)],
    );
  if (dispute) {
    if (event.type === "charge.dispute.created")
      await queue("Dispute opened", dispute, dispute);
    if (openCase(o)) {
      const deadline = o.evidence_details.due_by * 1000;
      for (const hours of [168, 72, 24, 6]) {
        const due = deadline - hours * 3600000;
        if (due > Date.now())
          await queue(
            "Dispute deadline",
            dispute,
            dispute + ":" + deadline + ":" + hours,
            due,
          );
      }
    }
    return;
  }
  if (o.object === "subscription") {
    const end =
      (o.current_period_end || o.items.data[0]?.current_period_end) * 1000;
    const trial = o.status === "trialing";
    if (o.cancel_at_period_end || o.cancel_at || o.status === "canceled") {
      await queue(
        "Cancellation confirmation",
        sub,
        sub + ":" + (o.canceled_at || o.cancel_at || o.ended_at),
      );
      return;
    }
    if (!["active", "trialing"].includes(o.status)) return;
    if (trial && event.type === "customer.subscription.created")
      await queue("Trial confirmation", sub, sub + ":" + o.trial_end);
    const annual = o.items.data[0]?.price.recurring.interval === "year";
    const at = trial ? o.trial_end * 1000 : end;
    if (at > Date.now())
      await queue(
        trial ? "Trial reminder" : "Renewal reminder",
        sub,
        sub + ":" + at,
        Math.max(
          Date.now(),
          at -
            day *
              (trial
                ? 1
                : annual
                  ? Number(process.env.ANNUAL_NOTICE_DAYS || 30)
                  : 3),
        ),
      );
    const prev = event.data.previous_attributes;
    if (
      prev &&
      ["items", "cancel_at_period_end", "cancel_at", "discounts"].some(
        (k) => k in prev,
      )
    )
      await queue("Subscription change", sub, event.id);
  }
  if (event.type === "invoice.payment_failed" && invoice)
    await queue("Payment failed", invoice, invoice + ":" + o.attempt_count);
  if (
    event.type === "charge.succeeded" &&
    o.amount > 0 &&
    process.env.BILLING_RECEIPTS === "app"
  )
    await queue("Payment receipt", charge, charge);
}
export async function render(stripe, job, db = query) {
  const { target, kind, account } = job;
  const user = (
    await db("SELECT name,email,stripe_customer_id FROM users WHERE id=$1", [
      account,
    ])
  ).rows[0];
  let to = user?.email,
    subject = "MyTruckingLeads | " + kind;
  const owner = kind.startsWith("Dispute");
  const lines = [];
  const url =
    (process.env.FRONTEND_URL || "https://www.mytruckingleads.com").replace(
      /\/$/,
      "",
    ) + (owner ? "/admin" : "/settings");
  if (owner) {
    to = process.env.DISPUTE_OWNER_EMAIL;
    const d = await stripe.disputes.retrieve(target);
    if (
      kind === "Dispute opened" &&
      ["won", "lost", "warning_closed", "prevented"].includes(d.status)
    )
      return;
    if (
      kind === "Dispute deadline" &&
      (!openCase(d) ||
        !job.key.includes(":" + d.evidence_details.due_by * 1000 + ":") ||
        d.evidence_details.due_by * 1000 <= Date.now())
    )
      return;
    lines.push(
      d.id +
        " • " +
        money(d.amount, d.currency) +
        " • " +
        d.reason +
        " • " +
        d.status,
      "Evidence deadline: " + eastern(d.evidence_details.due_by * 1000),
    );
  } else {
    if (!user) return;
    lines.push("Hello " + user.name + ",");
    const check = (o) => {
      if (!user.stripe_customer_id || o.customer !== user.stripe_customer_id)
        throw Error("Ownership mismatch");
    };
    if (kind === "Payment receipt") {
      const c = await stripe.charges.retrieve(target);
      check(c);
      lines.push(
        "Payment received: " +
          money(c.amount, c.currency) +
          " on " +
          eastern(c.created * 1000),
        c.receipt_url || c.id,
      );
    } else if (kind === "Payment failed") {
      const i = await stripe.invoices.retrieve(target);
      check(i);
      if (i.status !== "open") return;
      lines.push(
        "Your payment of " +
          money(i.amount_remaining, i.currency) +
          " was unsuccessful. Please update your payment method in Settings.",
      );
    } else {
      const s = await stripe.subscriptions.retrieve(target);
      check(s);
      const item = s.items.data[0],
        trial = s.status === "trialing";
      const at =
        (trial
          ? s.trial_end
          : s.current_period_end || item?.current_period_end) * 1000;
      const canceled =
        s.cancel_at_period_end || s.cancel_at || s.status === "canceled";
      if (kind === "Cancellation confirmation") {
        if (!canceled) return;
        const last = (
          await db(
            "SELECT facts FROM evidence_payments WHERE account=$1 AND sub=$2 ORDER BY occurred DESC LIMIT 1",
            [account, target],
          )
        ).rows[0]?.facts;
        lines.push(
          "Requested: " + eastern(s.canceled_at * 1000),
          "Access ends: " + eastern((s.ended_at || s.cancel_at) * 1000 || at),
          "No further renewals scheduled. Cancellation does not refund prior payments. Refund requests are reviewed case by case.",
          last
            ? "Last payment: " +
                money(last.amount, last.currency) +
                " on " +
                eastern(last.created)
            : "No last payment on file.",
        );
      } else {
        if (
          canceled ||
          !["active", "trialing"].includes(s.status) ||
          (kind.startsWith("Trial") && !trial) ||
          (kind.endsWith("reminder") && !job.key.endsWith(":" + at))
        )
          return;
        if (kind === "Trial reminder")
          subject = "Reminder: Your MyTruckingLeads Free Trial Ends Tomorrow";
        if (kind.endsWith("reminder") && at <= Date.now()) return;
        const upcoming = await stripe.invoices.createPreview({
          subscription: s.id,
        });
        const base = s.items.data.reduce(
          (n, i) => n + i.price.unit_amount * i.quantity,
          0,
        );
        lines.push(
          "Plan: " +
            (s.metadata?.planId === "pro"
              ? "Producer Pro"
              : s.metadata?.planId || item.price.id),
        );
        if (trial)
          lines.push(
            "Trial: " + eastern(s.trial_start * 1000) + " to " + eastern(at),
          );
        lines.push(
          "Next scheduled payment: " +
            money(upcoming.amount_due, upcoming.currency) +
            " on " +
            eastern(at),
          "Renews automatically at " +
            money(base, s.currency) +
            " per " +
            item.price.recurring.interval +
            " before applicable discounts and taxes. Cancel before the date above to prevent renewal.",
        );
      }
    }
    lines.push(
      "Billing support: " +
        (process.env.BILLING_SUPPORT_EMAIL || "mytruckingleads@gmail.com"),
    );
  }
  if (!to) throw Error("Missing recipient");
  const label = owner ? "Review dispute" : "Manage or cancel subscription";
  const text = [subject, ...lines, label + " " + url].join("\n");
  const html =
    '<div style="max-width:580px;font:16px/1.6 Arial;color:#132943"><h2>MyTruckingLeads</h2><h3>' +
    escapeHtml(subject) +
    "</h3>" +
    lines.map((x) => "<p>" + escapeHtml(x) + "</p>").join("") +
    '<a style="background:#075985;color:white;padding:12px" href="' +
    escapeHtml(url) +
    '">' +
    label +
    "</a></div>";
  return { to, subject, text, html };
}
export async function drain(stripe, db = query, send = sendEmailMessage) {
  for (let n = 0; n < 25; n++) {
    const job = (
      await db(`UPDATE evidence_jobs SET state='running',attempts=attempts+1,due=now()+interval '10 minutes'
 WHERE key=(SELECT key FROM evidence_jobs WHERE state IN ('queued','running') AND due<=now() ORDER BY due LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    ).rows[0];
    if (!job) return;
    try {
      const mail = await render(stripe, job, db);
      if (!mail) {
        await db("UPDATE evidence_jobs SET state='suppressed' WHERE key=$1", [
          job.key,
        ]);
        continue;
      }
      await db(
        "UPDATE evidence_jobs SET payload=$2,state='dispatching' WHERE key=$1",
        [job.key, mail],
      );
      const result = await send(mail);
      if (!result.success) {
        await db("UPDATE evidence_jobs SET state='review' WHERE key=$1", [
          job.key,
        ]);
        continue;
      }
      await db(
        "UPDATE evidence_jobs SET state='sent',sent_at=now(),provider_id=$2 WHERE key=$1",
        [job.key, result.messageId],
      );
    } catch {
      await db(
        `UPDATE evidence_jobs SET state=CASE WHEN state='dispatching' THEN 'review' WHEN attempts>=6 THEN 'failed' ELSE 'queued' END,
 due=now()+interval '5 minutes' WHERE key=$1`,
        [job.key],
      );
    }
  }
}
