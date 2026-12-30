import { issue, valid, cancellationTerms } from "../services/billingGuards.js";
import { Router } from "express";
import { query } from "../config/db.js";
import { stripe } from "../services/stripeService.js";
import { dossier, prepare, pdf, reasons } from "../services/report.js";
import { openCase } from "../services/notices.js";
import { sha } from "../services/disclosure.js";
import { normalize } from "../services/ledger.js";

export const center = Router(),
  billing = Router();
const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res, next);
  } catch (e) {
    next(e);
  }
};
const rows = async (sql, ...args) => (await query(sql, args)).rows;
const one = async (...args) => (await rows(...args))[0];
const offset = (q) => Math.max(0, Math.min(parseInt(q.page) || 0, 10000)) * 50;
export function authorizedOwner(req) {
  return (
    !req.user.owner_preview_active &&
    /^\d+$/.test(req.owner?.id) &&
    (process.env.EVIDENCE_OWNER_IDS || "")
      .split(",")
      .map((x) => x.trim())
      .includes(String(req.owner.id))
  );
}
export function privateBilling(req, res, next) {
  res.set("Cache-Control", "private, no-store");
  if (
    req.user.team_owner_user_id ||
    req.user.owner_preview_active ||
    !/^\d+$/.test(req.user.id)
  )
    return res.sendStatus(403);
  next();
}
center.use(
  wrap(async (req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (
      req.method !== "GET" &&
      (!req.is("application/json") ||
        req.get("sec-fetch-site") === "cross-site")
    )
      return res.sendStatus(403);
    if (!authorizedOwner(req)) return res.sendStatus(403);
    await query(
      "INSERT INTO evidence_log(actor,source,kind,facts) VALUES($1,'admin','evidence.access',$2)",
      [
        String(req.owner.id),
        { path: req.path.slice(0, 150), method: req.method },
      ],
    );
    next();
  }),
);
center.get(
  "/",
  wrap(async (req, res) => {
    const q = String(req.query.q || "").slice(0, 100);
    const accounts = await rows(
      `SELECT id,name,email,business_name,subscription_status,stripe_customer_id,stripe_subscription_id FROM users WHERE
 concat_ws(' ',name,email,business_name) ILIKE '%'||$1||'%' OR id::text=$1 OR stripe_customer_id=$1 OR stripe_subscription_id=$1 OR id IN
 (SELECT account FROM evidence_records WHERE $1 IN(customer,sub,invoice,charge,intent,dispute,facts->>'number')) ORDER BY id DESC LIMIT 50 OFFSET $2`,
      q,
      offset(req.query),
    );
    const summary = await one(`SELECT
 count(*) FILTER(WHERE subscription_status='active') AS active,
 count(*) FILTER(WHERE subscription_status='trialing') AS trials,
 count(*) FILTER(WHERE subscription_status='trialing' AND trial_ends_at BETWEEN now() AND now()+interval '1 day') AS expiring,
 (SELECT count(*) FROM evidence_payments) AS payments,
 (SELECT count(DISTINCT invoice) FROM evidence_records WHERE kind='invoice.payment_failed') AS failed,
 (SELECT round(sum((facts->>'recurring')::numeric / CASE WHEN facts->>'interval'='year' THEN 1200 ELSE 100 END),2) FROM evidence_latest WHERE facts->>'object'='subscription' AND facts->>'status'='active' AND facts->>'currency'='usd') AS gross_mrr_usd,
 (SELECT count(*) FROM evidence_latest WHERE facts->>'object'='subscription' AND (facts->>'cancelPending'='true' OR facts->>'status'='canceled')) AS cancellations,
 (SELECT count(*) FROM evidence_latest WHERE facts->>'object'='refund' AND facts->>'status'='succeeded') AS refunds FROM users`);
    const totals =
      await one(`SELECT count(*) FILTER(WHERE facts->>'status' IN ('needs_response','warning_needs_response','under_review','warning_under_review')) AS open_disputes,
 count(*) FILTER(WHERE facts->>'status' IN ('needs_response','warning_needs_response') AND (facts->>'deadline')::timestamptz BETWEEN now() AND now()+interval '7 days') AS due_soon,
 count(*) FILTER(WHERE facts->>'status'='won') AS won,count(*) FILTER(WHERE facts->>'status'='lost') AS lost,
 sum((facts->>'amount')::numeric)/100 AS disputed_usd,sum((facts->>'fee')::numeric)/100 AS fees_usd
 FROM evidence_latest WHERE facts->>'object'='dispute' AND facts->>'currency'='usd'`);
    const alerts = await rows(
      `SELECT account,dispute,charge,facts->>'deadline' AS deadline FROM evidence_latest WHERE dispute IS NOT NULL AND facts->>'status' IN ('needs_response','warning_needs_response') ORDER BY deadline LIMIT 50`,
    );
    const flags = await rows(
      `SELECT id,account,facts->>'reason' AS reason FROM evidence_records l WHERE kind='review.flag' AND NOT EXISTS(SELECT 1 FROM evidence_records WHERE key='review:'||l.id) ORDER BY id DESC LIMIT 25`,
    );
    res.json({ accounts, summary: { ...summary, ...totals }, alerts, flags });
  }),
);
center.post(
  "/review/:id",
  wrap(async (req, res) => {
    await query(
      `INSERT INTO evidence_log(key,actor,source,kind,account,facts) SELECT 'review:'||id,$2,'admin','review.complete',account,$3 FROM evidence_records WHERE id=$1 AND kind='review.flag' ON CONFLICT DO NOTHING`,
      [
        req.params.id,
        String(req.owner.id),
        { decision: String(req.body.decision || "Reviewed").slice(0, 200) },
      ],
    );
    res.sendStatus(204);
  }),
);
center.get(
  "/:id/disclosure/:consent",
  wrap(async (req, res) => {
    const row = await one(
      "SELECT proof FROM subscription_consents WHERE user_id=$1 AND id=$2",
      req.params.id,
      req.params.consent,
    );
    if (!row?.proof?.html) return res.sendStatus(404);
    if (sha(row.proof.html) !== row.proof.hash) return res.sendStatus(409);
    res.set("Content-Security-Policy", "default-src 'none'; sandbox");
    res
      .attachment("archived-disclosure.html")
      .type("text/html")
      .send(row.proof.html);
  }),
);
center.post(
  "/:id/hold",
  wrap(async (req, res) => {
    const { id } = req.params;
    if (typeof req.body.enabled !== "boolean") return res.sendStatus(400);
    await query(
      req.body.enabled
        ? "INSERT INTO evidence_holds(account,reason) SELECT id,'owner' FROM users WHERE id=$1 ON CONFLICT DO NOTHING"
        : "DELETE FROM evidence_holds WHERE account=$1 AND reason='owner'",
      [id],
    );
    await query(
      "INSERT INTO evidence_log(account,actor,source,kind,facts) VALUES($1,$2,'admin','hold.changed',$3)",
      [id, String(req.owner.id), { enabled: req.body.enabled }],
    );
    res.sendStatus(204);
  }),
);
const groups = [
  ".*",
  "^(registration|email.verified|consent)",
  "^login",
  "^(dashboard|lead|profile|contact|crm|settings|support|logout|password|portal)",
  "^(search|export)",
  "subscription|checkout",
  "^(payment|invoice|charge[.](succeeded|failed)|import.charge)",
  "^notice",
  "cancel|refund",
  "dispute",
];
center.get(
  "/:id",
  wrap(async (req, res) => {
    const id = req.params.id,
      q = req.query;
    const user = await one(
      "SELECT id,name,email,business_name,subscription_status,plan,trial_ends_at,stripe_customer_id,stripe_subscription_id FROM users WHERE id=$1",
      id,
    );
    if (!user) return res.sendStatus(404);
    const events = await rows(
      `WITH events AS (
 SELECT id::text,occurred,CASE WHEN kind LIKE 'customer.subscription.%' AND (facts->>'cancelPending'='true' OR facts->>'status'='canceled') THEN kind||'.cancellation' ELSE kind END AS kind,source,actor,sub,invoice,charge,intent,dispute,facts-'methodGroup' AS facts FROM evidence_records WHERE account=$1
 UNION ALL SELECT 'consent-'||id,accepted_at,'consent','website',user_id::text,stripe_subscription_id,NULL,NULL,NULL,NULL,to_jsonb(c) FROM subscription_consents c WHERE user_id=$1
 UNION ALL SELECT key,coalesce(sent_at,due),'notice.'||kind,'system',NULL,NULL,NULL,NULL,NULL,NULL,jsonb_build_object('state',state,'subject',payload->>'subject','recipient',payload->>'to','body',payload->>'text','provider',provider_id,'target',target) FROM evidence_jobs WHERE account=$1)
 SELECT * FROM events WHERE kind ~ $2 AND kind ILIKE '%'||$3||'%'
 AND ($4='' OR $4 IN (sub,invoice,charge,intent,dispute,facts->>'number',facts->>'target'))
 AND occurred>=coalesce($5::date::timestamp AT TIME ZONE 'America/New_York','-infinity'::timestamptz)
 AND occurred<coalesce(($6::date+1)::timestamp AT TIME ZONE 'America/New_York','infinity'::timestamptz)
 ORDER BY occurred DESC,id DESC LIMIT 50 OFFSET $7`,
      id,
      groups[Number(q.tab)] || ".*",
      String(q.type || ""),
      String(q.ref || ""),
      q.from || null,
      q.to || null,
      offset(q),
    );
    const disputes = await rows(
      "SELECT dispute,charge,facts FROM evidence_latest WHERE account=$1 AND facts->>'object'='dispute' ORDER BY occurred DESC",
      id,
    );
    const phases = await rows(
      "SELECT sub,facts->>'trialStart' AS start,facts->>'trialEnd' AS finish,facts->>'cancelAt' AS canceled FROM evidence_latest WHERE account=$1 AND facts->>'object'='subscription'",
      id,
    );
    const payments = await rows(
      "SELECT charge,sub,facts->>'created' AS paid FROM evidence_payments WHERE account=$1 ORDER BY occurred DESC LIMIT 100",
      id,
    );
    const held = !!(await one(
      "SELECT 1 FROM evidence_holds WHERE account=$1 AND reason='owner'",
      id,
    ));
    res.json({ user, events, disputes, phases, payments, held });
  }),
);
center.post(
  "/:id/case/:dispute",
  wrap(async (req, res) => {
    const { id, dispute } = req.params;
    const { action, reason, note, part } = req.body;
    const data = await dossier(id, dispute);
    if (
      reason &&
      reason !== data.d.facts.reason &&
      !Object.hasOwn(reasons, reason)
    )
      return res.sendStatus(400);
    const review = prepare(data, reason || data.d.facts.reason);
    const digest = sha(JSON.stringify(review));
    if (action === "review")
      return res.json({
        ...review,
        digest,
        reasons: Object.keys(reasons),
        facts: data.d.facts,
      });
    if (req.body.digest !== digest)
      return res
        .status(409)
        .json({ error: "Records changed. Refresh the review." });
    if (action === "pdf") {
      const file = await pdf(review, { note, part });
      await query(
        "INSERT INTO evidence_log(account,actor,source,kind,facts) VALUES($1,$2,'admin','evidence.generated',$3)",
        [id, String(req.owner.id), { dispute, digest, part, hash: sha(file) }],
      );
      return res.attachment("evidence-" + dispute + ".pdf").send(file);
    }
    if (action !== "draft" || req.body.confirm !== true)
      return res.sendStatus(400);
    const d = await stripe.disputes.retrieve(dispute);
    if (
      !openCase(d) ||
      !d.evidence_details?.due_by ||
      d.amount !== data.d.facts.amount ||
      d.currency !== data.d.facts.currency ||
      d.reason !== data.d.facts.reason ||
      d.evidence_details?.due_by * 1000 <= Date.now() ||
      d.charge !== data.d.charge ||
      d.evidence_details.has_evidence
    )
      return res.status(409).json({
        error:
          "Case closed, changed or already has Stripe evidence. Review in Stripe.",
      });
    const evidence = {
      product_description:
        "MyTruckingLeads trucking lead research and CRM subscription",
      uncategorized_text:
        review.intro + "\n" + String(note || "").slice(0, 1800),
    };

    let fileHash;
    if (req.body.attach === true) {
      const file = await pdf(review, { note, part: "all" });
      fileHash = sha(file);
      const uploaded = await stripe.files.create(
        {
          purpose: "dispute_evidence",
          file: {
            data: file,
            name: "evidence-" + dispute + ".pdf",
            type: "application/pdf",
          },
        },
        { idempotencyKey: sha("attachment:" + dispute + fileHash) },
      );
      evidence.uncategorized_file = uploaded.id;
    }
    if (!fileHash && review.lines[3])
      evidence.access_activity_log = review.lines[3]
        .slice(1)
        .join("\n")
        .slice(0, 10000);
    try {
      await stripe.disputes.update(
        dispute,
        { submit: false, evidence },
        { idempotencyKey: sha(dispute + JSON.stringify(evidence)) },
      );
    } catch (error) {
      if (error.code === "dispute_evidence_page_limit_exceeded")
        return res
          .status(422)
          .json({
            error:
              "Stripe rejected the compiled page count. Shorten the owner note or save a text-only draft and review smaller sections in Stripe.",
          });
      throw error;
    }
    await query(
      "INSERT INTO evidence_log(account,actor,source,kind,facts) VALUES($1,$2,'admin','evidence.drafted',$3)",
      [
        id,
        String(req.owner.id),
        {
          dispute,
          digest,
          fileHash,
          attachment: evidence.uncategorized_file,
          textHash: sha(evidence.uncategorized_text),
        },
      ],
    );
    res.json({
      message: "Draft saved. Review all evidence in Stripe. Nothing submitted.",
    });
  }),
);
billing.use(privateBilling);
billing.get(
  "/",
  wrap(async (req, res) => {
    const id = req.user.id;
    const u = await one(
      "SELECT stripe_customer_id,stripe_subscription_id,plan,subscription_status,lead_states FROM users WHERE id=$1",
      id,
    );
    if (!u) return res.sendStatus(404);
    const payments = await rows(
      `SELECT charge,invoice,facts->>'created' AS paid,facts->>'amount' AS amount,facts->>'currency' AS currency,facts->>'refunded' AS refunded FROM evidence_payments WHERE account=$1 AND customer=$2 ORDER BY occurred DESC LIMIT 50 OFFSET $3`,
      id,
      u.stripe_customer_id,
      offset(req.query),
    );
    const result = {
      payments,
      plan: u.plan,
      status: u.subscription_status,
      states: u.lead_states,
      support: process.env.BILLING_SUPPORT_EMAIL || "mytruckingleads@gmail.com",
    };
    if (u.stripe_subscription_id) {
      const s = await stripe.subscriptions.retrieve(u.stripe_subscription_id);
      if (!u.stripe_customer_id || s.customer !== u.stripe_customer_id)
        return res.sendStatus(403);
      const f = normalize(s);
      Object.assign(result, {
        status: s.status,
        end: f.end,
        trialEnd: f.trialEnd,
        interval: f.interval,
        cancelAt: f.cancelAt,
        extraUsers: s.metadata?.additionalUsers,
        extraStates: s.metadata?.additionalStates,
      });
      if (
        !s.cancel_at_period_end &&
        !s.cancel_at &&
        ["active", "trialing"].includes(s.status)
      ) {
        const preview = await stripe.invoices
          .createPreview({ subscription: s.id })
          .catch(() => null);
        if (preview)
          Object.assign(result, {
            amount: preview.amount_due,
            currency: preview.currency,
            next: s.status === "trialing" ? f.trialEnd : f.end,
          });
      }
    }
    res.json(result);
  }),
);
billing.get(
  "/cancel-preview",
  wrap(async (req, res) => {
    const actor = req.user.id;
    const user = await one(
      "SELECT stripe_subscription_id,stripe_customer_id FROM users WHERE id=$1",
      actor,
    );
    if (!user?.stripe_subscription_id)
      return res
        .status(409)
        .json({
          error:
            "No Stripe subscription is linked to this account. Please contact billing support.",
        });
    const sub = await stripe.subscriptions.retrieve(
      user.stripe_subscription_id,
    );
    if (!user.stripe_customer_id || user.stripe_customer_id !== sub.customer)
      return res.sendStatus(403);
    const { message, resource } = cancellationTerms(sub);
    res.json({
      message,
      confirmation: resource ? issue("cancel", actor, resource) : null,
    });
  }),
);
const documentLink = wrap(async (req, res) => {
  const id = req.params.id || req.user.id;
  const { type, ref } = req.params;
  const invoice = type === "invoice";
  if (
    !/^(ch|in)_[A-Za-z0-9]+$/.test(ref) ||
    !["invoice", "receipt"].includes(type)
  )
    return res.sendStatus(400);
  const u = await one(
    `SELECT stripe_customer_id FROM users WHERE id=$1 AND EXISTS(SELECT 1 FROM evidence_records WHERE account=$1 AND ${invoice ? "invoice" : "charge"}=$2)`,
    id,
    ref,
  );
  if (!u?.stripe_customer_id) return res.sendStatus(404);
  const resource = [String(id), type, ref];
  if (req.method === "POST") {
    if (
      !req.is("application/json") ||
      req.get("sec-fetch-site") === "cross-site"
    )
      return res.sendStatus(403);
    return res.json({ ticket: issue("document", req.user.id, resource) });
  }
  if (!valid(req.query.ticket, "document", req.user.id, resource))
    return res.sendStatus(403);
  const o = await (invoice ? stripe.invoices : stripe.charges).retrieve(ref);
  if (o.customer !== u.stripe_customer_id) return res.sendStatus(403);
  const url = invoice ? o.invoice_pdf : o.receipt_url;
  if (!url || !/^https:\/\/([\w-]+\.)*stripe\.com\//.test(url))
    return res.sendStatus(404);
  res.set("Referrer-Policy", "no-referrer").redirect(url);
});
billing.get("/document/:type/:ref", documentLink);
center.get("/:id/document/:type/:ref", documentLink);
billing.post("/document/:type/:ref", documentLink);
center.post("/:id/document/:type/:ref", documentLink);
