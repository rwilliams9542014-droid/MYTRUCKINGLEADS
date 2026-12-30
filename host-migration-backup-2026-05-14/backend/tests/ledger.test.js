import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { persist, reconcileLinks } from "../services/ledger.js";
import { drain } from "../services/notices.js";
test("Postgres migrations, retries, renewal, trial, disputes, cancellation and historical imports", async () => {
  let pg = new PGlite();
  await pg.exec(
    "CREATE TABLE users(business_name text,id bigint,name text,email text,stripe_customer_id text,stripe_subscription_id text);INSERT INTO users VALUES(null,1,'Fictional','test@example.invalid','cus_x','sub_x'); CREATE TABLE subscription_consents(accepted_at timestamptz,user_id bigint,stripe_customer_id text,stripe_subscription_id text,checkout_session_id text)",
  );
  const sql = readFileSync(
    new URL("../migrations/protection.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(sql);
  await pg.exec(sql);
  const db = async (...args) => {
    const r = await pg.query(...args);
    return { ...r, rowCount: r.rows.length || r.affectedRows };
  };
  const now = Math.floor(Date.now() / 1000);
  const sub = {
    object: "subscription",
    customer: "cus_x",
    id: "sub_x",
    trial_start: now,
    trial_end: now + 259200,
    status: "trialing",
    currency: "usd",
    items: {
      data: [
        {
          quantity: 1,
          price: {
            id: "price_x",
            unit_amount: 100,
            recurring: { interval: "month" },
          },
        },
      ],
    },
  };
  const charge = {
    object: "charge",
    customer: "cus_x",
    id: "ch_x",
    amount: 100,
    status: "succeeded",
    currency: "usd",
    payment_method_details: { type: "cashapp" },
  };
  const dispute = {
    object: "dispute",
    id: "du_x",
    charge: "ch_x",
    amount: 100,
    currency: "usd",
    status: "needs_response",
    evidence_details: { due_by: now + 864000 },
  };
  const stripe = {
    subscriptions: { retrieve: async () => sub },
    charges: { retrieve: async () => charge },
    disputes: { retrieve: async () => dispute },
    invoices: {
      createPreview: async () => ({ amount_due: 100, currency: "usd" }),
    },
  };
  const push = (type, object, created = now, source = "stripe") =>
    persist(
      stripe,
      { type, created, id: type + created, data: { object } },
      source,
      db,
    );
  for (let i = 0; i < 2; i++) {
    await push("customer.subscription.created", sub);
    await push("charge.succeeded", charge);
    await push("charge.dispute.created", dispute);
  }
  const count = async (sql) => (await db("SELECT * FROM " + sql)).rows.length;
  assert.equal(await count("evidence_log"), 4);
  assert.equal(await count("evidence_jobs"), 7);
  await push("charge.refunded", { ...charge, amount_refunded: 100 }, now + 1);
  await push("import.charge", charge, now - 10, "import");
  assert.equal(await count("evidence_payments"), 1);
  assert.equal(
    (await db("select facts from evidence_payments")).rows[0].facts.refunded,
    100,
  );
  process.env.DISPUTE_OWNER_EMAIL = "owner@example.invalid";
  const messages = [];
  const send = async (m) => {
    messages.push(m);
    return { success: true, messageId: "fake" };
  };
  const snapshot = await pg.dumpDataDir();
  await pg.close();
  pg = new PGlite({ loadDataDir: snapshot });
  await drain(stripe, db, send);
  await drain(stripe, db, send);
  assert.equal(messages.length, 2);
  dispute.status = "won";
  await push("charge.dispute.closed", dispute, now + 2);
  sub.status = "active";
  sub.current_period_end = now + 2592000;
  await push("customer.subscription.updated", sub, now + 2);
  assert.equal(await count("evidence_jobs WHERE kind='Renewal reminder'"), 1);
  sub.cancel_at_period_end = true;
  sub.canceled_at = now;
  await push("customer.subscription.updated", sub, now + 3);
  await pg.exec("UPDATE evidence_jobs SET due=now()");
  await drain(stripe, db, send);
  assert.equal(messages.length, 3);
  assert.match(messages[2].subject, /Cancellation/);
  const invoice = {
    object: "invoice",
    customer: "cus_x",
    status: "open",
    id: "in_test",
    currency: "usd",
    amount_remaining: 500,
    attempt_count: 1,
  };
  stripe.invoices.retrieve = async () => invoice;
  await push("invoice.payment_failed", invoice);
  await push("invoice.payment_failed", invoice, now + 3);
  await drain(stripe, db, send);
  assert.equal(
    messages.filter((m) => m.subject.includes("Payment failed")).length,
    1,
  );
  await push("refund.created", {
    object: "refund",
    charge: "ch_x",
    id: "re_test",
    status: "succeeded",
    amount: 100,
  });
  assert.equal(
    await count("evidence_latest WHERE facts->>'object'='refund'"),
    1,
  );
  const trial = {
    ...sub,
    id: "sub_y",
    status: "trialing",
    cancel_at_period_end: false,
    canceled_at: null,
    trial_end: now + 3600,
  };
  stripe.subscriptions.retrieve = async () => trial;
  await push("customer.subscription.created", trial, now + 4);
  trial.status = "canceled";
  trial.ended_at = now + 5;
  await push("customer.subscription.deleted", trial, now + 5);
  await drain(stripe, db, send);
  assert.equal(
    messages.filter((m) => m.subject.includes("Cancellation")).length,
    2,
  );
  assert.equal(
    messages.filter((m) => m.subject.includes("Ends Tomorrow")).length,
    0,
  );
  await pg.exec(
    "INSERT INTO evidence_log(source,kind,customer) VALUES('stripe','late','cus_x')",
  );
  await reconcileLinks(db);
  await reconcileLinks(db);
  assert.equal(
    await count("evidence_records WHERE account=1 AND kind='late'"),
    1,
  );
  await pg.close();
});
