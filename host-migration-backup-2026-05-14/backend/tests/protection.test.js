import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import express from "express";

test("isolated signup, signed webhook replay, access boundaries and owner report", async (t) => {
  Object.assign(process.env, {
    STRIPE_SECRET_KEY: "sk_test_fictional",
    STRIPE_WEBHOOK_SECRET: "whsec_fictional",
    JWT_SECRET: "fictional",
    EVIDENCE_OWNER_IDS: "99",
    BILLING_MAIL_ENABLED: "false",
    FRONTEND_URL: "https://example.invalid",
  });
  const db = new PGlite();
  t.after(() => db.close());
  const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
  const source = read("server.js");
  const table = (name) =>
    source.match(
      new RegExp("CREATE TABLE IF NOT EXISTS " + name + " [^\u0060]+"),
    )[0];
  await db.exec(`CREATE TABLE users(id serial PRIMARY KEY,name text,email text,username text,role text,phone text,first_name text,last_name text,business_name text,
 billing_address_line1 text,billing_address_line2 text,billing_city text,billing_state text,billing_postal_code text,billing_country text,password_hash text,
 plan text,lead_state text,lead_states text[],subscription_status text,subscription_expires_at timestamptz,trial_ends_at timestamptz,daily_profile_views int,
 daily_contact_views int,daily_saved_prospects int,last_usage_reset_at timestamptz,monthly_export_rows int,monthly_export_reset_at timestamptz,daily_export_rows int,daily_export_reset_at timestamptz,
 created_at timestamptz default now(),account_status text,stripe_customer_id text,stripe_subscription_id text,updated_at timestamptz);
 ${table("subscription_consents")};${table("stripe_webhook_events")};`);
  await db.exec(read("migrations/protection.sql"));
  pg.Pool.prototype.query = async (sql, args) => {
    const r = await db.query(sql, args);
    return { ...r, rowCount: r.affectedRows || r.rows.length };
  };
  const { stripe, quoteCheckout, handleWebhook, cancelSubscriptionForUser } =
    await import("../services/stripeService.js");
  const { signup } = await import("../controllers/authController.js");
  const { center, billing } = await import("../routes/evidence.js");
  const { track } = await import("../services/activity.js");
  const { activity } = await import("../services/activity.js");
  const simulated = { ip: "192.0.2.2", get: () => "" };
  for (const user of [
    { id: 1, role: "owner" },
    { id: 2, team_owner_user_id: 1 },
    { id: 99, owner_preview_active: true },
  ]) {
    await activity(simulated, "classification", {}, user);
  }
  const actors = (
    await db.query(
      "SELECT source FROM evidence_log WHERE kind='classification' ORDER BY id",
    )
  ).rows;
  assert.deepEqual(
    actors.map((r) => r.source),
    ["customer", "team", "admin"],
  );
  const body = {
    email: "fixture@example.invalid",
    verificationCode: "123456",
    username: "fictional",
    firstName: "Example",
    lastName: "Customer",
    phone: "2025550102",
    businessName: "Fixture",
    billingAddressLine1: "123 Example Street",
    billingCity: "Miami",
    billingState: "FL",
    billingPostalCode: "33101",
    leadStates: ["FL", "TX"],
    plan: "pro",
    password: "FictionalTest1!",
    acceptedTerms: true,
    acceptedPrivacy: true,
    acceptedSubscriptionAgreement: true,
    acceptedCancellation: true,
    acceptedCompliance: true,
    acceptedRecurring: true,
  };
  stripe.prices.retrieve = async () => ({
    active: true,
    currency: "usd",
    unit_amount: 500,
    recurring: { interval: "month", interval_count: 1 },
  });
  const quote = await quoteCheckout(body);
  body.quoteId = quote.id;
  const digest = createHmac("sha256", process.env.JWT_SECRET)
    .update("signup:" + body.email + ":123456")
    .digest("hex");
  await db.query(
    "INSERT INTO billing_codes VALUES($1,$2,now()+interval '1 hour',0)",
    [body.email, digest],
  );
  stripe.checkout.sessions.create = async (data) => {
    assert.equal(data.subscription_data.trial_period_days, 3);
    assert.equal(data.line_items.length, 2);
    return { url: "https://example.invalid", id: "cs_test" };
  };
  let status;
  const req = { ip: "192.0.2.2", headers: {}, get: () => "", body };
  await signup(
    req,
    {
      cookie() {},
      status(n) {
        status = n;
        return this;
      },
      json() {},
    },
    (e) => {
      throw e;
    },
  );
  assert.equal(status, 201);
  const proof = (await db.query("SELECT * FROM subscription_consents")).rows[0];
  await assert.rejects(
    () => db.query("UPDATE subscription_consents SET plan_price=1"),
    /cannot be edited/,
  );
  assert.equal(proof.plan_price, "10.00");
  assert.equal(proof.checkout_session_id, "cs_test");
  assert.equal(JSON.stringify(proof).includes(body.password), false);
  await db.exec(
    "UPDATE users SET stripe_customer_id='cus_x'; UPDATE subscription_consents SET stripe_subscription_id='sub_x';INSERT INTO users(email) VALUES('other@example.invalid')",
  );
  const charge = {
    object: "charge",
    id: "ch_Fake",
    status: "succeeded",
    created: Math.floor(Date.now() / 1000) + 1,
    customer: "cus_x",
    amount: 1000,
    currency: "usd",
    invoice: "in_Fake",
  };
  const dispute = {
    object: "dispute",
    id: "du_Fake",
    status: "needs_response",
    charge: charge.id,
    amount: 1000,
    currency: "usd",
    reason: "unrecognized",
    evidence_details: { due_by: charge.created + 864000 },
  };
  stripe.disputes.retrieve = async () => dispute;
  stripe.charges.retrieve = async () => charge;
  stripe.invoices.retrieve = async () => ({
    parent: { subscription_details: { subscription: "sub_x" } },
  });
  await assert.rejects(() =>
    handleWebhook({ headers: {}, body: Buffer.from("{}") }),
  );
  for (const [type, object] of [
    ["charge.succeeded", charge],
    ["charge.dispute.created", dispute],
  ]) {
    const payload = JSON.stringify({
      id: "evt_" + object.id,
      type,
      created: charge.created,
      livemode: false,
      data: { object },
    });
    const header = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: process.env.STRIPE_WEBHOOK_SECRET,
    });
    const deliver = () =>
      handleWebhook({
        headers: { "stripe-signature": header },
        body: Buffer.from(payload),
      });
    await deliver();
    assert.equal((await deliver()).duplicate, true);
  }
  const { receiveDelivery } = await import("../services/delivery.js");
  const { Webhook } = await import("standardwebhooks");
  process.env.RESEND_WEBHOOK_SECRET =
    "whsec_" + Buffer.from("fictional-secret").toString("base64");
  const app = express();
  app.post(
    "/resend",
    express.raw({ type: "application/json" }),
    receiveDelivery,
  );
  app.use(express.json(), (req, res, next) => {
    req.user = { id: req.get("actor") || "99" };
    req.owner = req.user;
    next();
  });
  app.use("/owner", center);
  app.use("/self", billing);
  app.use(track);
  app.post("/api/auth/login", (req, res) => res.json({}));
  app.post("/api/leads/save", (req, res) => res.status(201).json({}));
  app.post("/api/carriers/exports/claim", (req, res) => res.json({}));
  app.get("/api/carriers/search", (req, res) =>
    res.json({ results: [{}, {}] }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const get = async (path, actor = "99", data) =>
    fetch("http://127.0.0.1:" + server.address().port + path, {
      headers: { actor, "Content-Type": "application/json" },
      ...(data ? { method: "POST", body: JSON.stringify(data) } : {}),
    });
  assert.equal((await get("/owner", "2")).status, 403);
  assert.equal((await get("/self/document/receipt/ch_Fake", "2")).status, 404);
  assert.equal((await (await get("/self", "2")).json()).payments.length, 0);
  assert.equal((await (await get("/self", "1")).json()).payments.length, 1);
  await get("/api/carriers/search", "1");
  await get("/api/auth/login", "1", { password: "never-record" });
  await get("/api/leads/save", "1", { note: "never-record" });
  await get("/api/carriers/exports/claim", "1", { recordCount: 22 });
  const result = await get("/owner?q=du_Fake");
  assert.equal(result.status, 200);
  assert.equal((await result.json()).accounts.length, 1);
  await db.exec(
    "INSERT INTO evidence_jobs(key,account,kind,target,provider_id,state,sent_at,payload) VALUES('test',1,'receipt','ch_Fake','mailtest','sent',now(),'{\"text\":\"Test sent\"}')",
  );
  const stamp = new Date();
  const mail = JSON.stringify({
    created_at: stamp.toISOString(),
    type: "email.delivered",
    data: { email_id: "mailtest" },
  });
  const signature = new Webhook(process.env.RESEND_WEBHOOK_SECRET).sign(
    "msg_1",
    stamp,
    mail,
  );
  for (let i = 0; i < 2; i++) {
    const response = await fetch(
      "http://127.0.0.1:" + server.address().port + "/resend",
      {
        method: "POST",
        body: mail,
        headers: {
          "Content-Type": "application/json",
          "svix-id": "msg_1",
          "svix-timestamp": String(Math.floor(stamp.getTime() / 1000)),
          "svix-signature": signature,
        },
      },
    );
    assert.equal(response.status, 204);
  }
  assert.equal(
    (await db.query("SELECT * FROM evidence_log WHERE source='resend'")).rows
      .length,
    1,
  );
  const page = await get("/owner/1");
  assert.equal(page.status, 200);
  const timeline = (await page.json()).events;
  assert.ok(!JSON.stringify(timeline).includes("never-record"));
  assert.ok(timeline.some((e) => e.kind === "login"));
  assert.ok(timeline.some((e) => e.kind === "crm.create"));
  assert.ok(
    timeline.some((e) => e.kind === "export.quota" && e.facts.count === 22),
  );
  assert.ok(
    timeline.some((e) => e.kind === "search.carrier" && e.facts.count === 2),
  );
  const path = "/owner/1/case/du_Fake";
  const review = await (await get(path, "99", { action: "review" })).json();
  assert.ok(review.lines[1]);
  assert.match(review.lines[4].join(" "), /email.delivered/);
  const file = await get(path, "99", {
    action: "pdf",
    digest: review.digest,
    part: "all",
  });
  assert.equal(file.status, 200);
  assert.equal(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    "%PDF-",
  );
  assert.equal(
    (await get(path, "99", { action: "draft", digest: review.digest })).status,
    400,
  );
  let updates = 0;
  stripe.files.create = async ({ purpose, file }) => {
    assert.equal(purpose, "dispute_evidence");
    assert.equal(file.data.subarray(0, 5).toString(), "%PDF-");
    return { id: "file_fixture" };
  };
  stripe.disputes.update = async (id, payload) => {
    assert.equal(payload.submit, false);
    assert.equal(payload.evidence.uncategorized_file, "file_fixture");
    updates++;
  };
  assert.equal(
    (
      await get(path, "99", {
        action: "draft",
        digest: review.digest,
        confirm: true,
        attach: true,
      })
    ).status,
    200,
  );
  assert.equal(updates, 1);
  const ticketPath = "/self/document/receipt/ch_Fake";
  assert.equal((await get(ticketPath, "1")).status, 403);
  const ticket = (await (await get(ticketPath, "1", {})).json()).ticket;
  assert.ok(ticket);
  charge.receipt_url = "https://pay.stripe.com/receipts/fictional";
  const redirect = await fetch(
    "http://127.0.0.1:" +
      server.address().port +
      ticketPath +
      "?ticket=" +
      ticket,
    { headers: { actor: "1" }, redirect: "manual" },
  );
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), charge.receipt_url);
  await db.exec("UPDATE users SET stripe_subscription_id='sub_x' WHERE id=1");
  const sub = {
    id: "sub_x",
    customer: "cus_x",
    status: "trialing",
    trial_end: charge.created + 259200,
    current_period_end: charge.created + 259200,
    items: { data: [{ price: { id: "price_fake" } }] },
  };
  stripe.subscriptions.retrieve = async () => sub;
  const preview = async () => (await get("/self/cancel-preview", "1")).json();
  const trial = await preview();
  sub.status = "active";
  await assert.rejects(
    () => cancelSubscriptionForUser(1, trial),
    /details changed/,
  );
  stripe.subscriptions.update = async (id, data) => {
    assert.equal(data.cancel_at_period_end, true);
    return { ...sub, ...data };
  };
  assert.equal(
    (await cancelSubscriptionForUser(1, await preview())).effectiveImmediately,
    false,
  );
  sub.status = "trialing";
  stripe.subscriptions.cancel = async (id, data) => {
    assert.equal(data.invoice_now, false);
  };
  assert.equal(
    (await cancelSubscriptionForUser(1, await preview())).effectiveImmediately,
    true,
  );
  assert.equal((await get("/owner/1/disclosure/1")).status, 200);
  assert.equal((await get("/owner/2/disclosure/1")).status, 404);
  for (const enabled of [true, false]) {
    assert.equal((await get("/owner/1/hold", "99", { enabled })).status, 204);
    assert.equal((await (await get("/owner/1")).json()).held, enabled);
  }
});
