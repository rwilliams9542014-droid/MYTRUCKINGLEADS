import PDFDocument from "pdfkit";
import { eastern, money, sha } from "./disclosure.js";
import { query } from "../config/db.js";

export const reasons = {
  fraudulent:
    "Compare authorization disclosures, authentication and account activity. IP addresses alone do not establish identity.",
  unrecognized:
    "Compare the merchant name, invoice, receipt and service dates.",
  subscription_canceled:
    "Compare cancellation requests and effective dates with the charge time.",
  product_not_received:
    "Review successful service access and fulfillment during the billed period.",
  product_unacceptable:
    "Review the product description, usage and support requests.",
  duplicate: "Compare separate charge references, billing periods and amounts.",
  credit_not_processed: "Compare refund records, policy and settlement dates.",
  general: "Review the transaction and supporting records.",
};
export const sections = [
  "uncategorized_file",
  "signup_disclosure",
  "receipt",
  "service_documentation",
  "customer_communication",
  "cancellation_policy",
];
export async function dossier(account, id, db = query) {
  const rows = async (sql, ...params) =>
    (await db(sql, [account, ...params])).rows;
  const d = (
    await rows(
      "SELECT * FROM evidence_latest WHERE account=$1 AND dispute=$2 AND facts->>'object'='dispute'",
      id,
    )
  )[0];
  if (!d) throw Object.assign(Error("Unknown dispute"), { statusCode: 404 });
  const user = (
    await rows("SELECT id,name,email,business_name FROM users WHERE id=$1")
  )[0];
  const payment = (
    await rows(
      "SELECT * FROM evidence_payments WHERE account=$1 AND charge=$2",
      d.charge,
    )
  )[0];
  const sub = d.sub || payment?.sub;
  const consent = (
    await rows(
      "SELECT * FROM subscription_consents WHERE user_id=$1 AND stripe_subscription_id=$2 AND accepted_at<=$3 ORDER BY accepted_at DESC LIMIT 1",
      sub,
      payment?.facts.created || d.occurred,
    )
  )[0];
  const documents = {};
  for (const [key, hash] of Object.entries(consent?.proof?.versions || {})) {
    const doc = (
      await db("SELECT document FROM policy_archive WHERE hash=$1", [hash])
    ).rows[0]?.document;
    if (doc && sha(doc) === hash) documents[key] = doc;
  }
  const from = payment?.facts.created || d.facts.created || d.occurred;
  const history = await rows(
    `SELECT * FROM evidence_records WHERE account=$1 AND (charge=$2 OR (sub=$3 AND occurred BETWEEN $4::timestamptz-interval '100 days' AND now())) AND (dispute IS NULL OR dispute=$5) ORDER BY occurred DESC LIMIT 40`,
    d.charge,
    sub,
    from,
    id,
  );
  const activity = await rows(
    `SELECT * FROM evidence_records WHERE account=$1 AND source IN ('team','customer') AND facts->>'outcome'='success' AND (occurred BETWEEN $2::timestamptz-interval '7 days' AND $2::timestamptz+interval '31 days' OR kind='registration') ORDER BY occurred DESC LIMIT 60`,
    from,
  );
  const messages = await rows(
    `SELECT kind,state,sent_at,(SELECT string_agg(kind||' '||occurred::text,', ' ORDER BY occurred) FROM evidence_records WHERE account=$1 AND source='resend' AND facts->>'provider'=j.provider_id) AS delivery,payload->>'text' AS body,provider_id FROM evidence_jobs j WHERE account=$1 AND target IN ($2,$3,$4) AND state='sent' ORDER BY sent_at DESC LIMIT 8`,
    sub,
    d.charge,
    d.invoice,
  );
  return { d, user, payment, consent, documents, history, activity, messages };
}
export function prepare(data, reason = data.d.facts.reason) {
  const {
    d,
    user,
    payment,
    consent: c,
    documents,
    history,
    activity,
    messages,
  } = data;
  const p = c?.proof;
  const valid =
    p &&
    sha(p.html) === p.hash &&
    p.accepted?.length === 4 &&
    p.accepted.every(Boolean);
  const paid = payment?.facts.created;
  const warnings = [];
  if (!activity.some((a) => a.kind === "registration"))
    warnings.push("No historical registration event");
  if (!payment?.sub && !d.sub) warnings.push("Subscription link unavailable");
  if (!payment) warnings.push("Missing matched successful charge");
  if (!valid) warnings.push("No verified disclosure snapshot");
  if (!documents.SubscriptionAgreement)
    warnings.push("Archived agreement unavailable");
  if (!activity.some((a) => a.kind !== "registration"))
    warnings.push("No matching usage history");
  if (!messages.length) warnings.push("No associated sent notices");
  if (d.facts.fee == null) warnings.push("Fee unavailable");
  if (!d.facts.deadline) warnings.push("Deadline unavailable");
  if (reason !== d.facts.reason)
    warnings.push("Review reason differs from Stripe reason");
  const intro =
    "MyTruckingLeads provides access to trucking lead research and CRM tools. " +
    (reasons[reason] || reasons.general) +
    " Please review the attached records" +
    (payment && valid
      ? " and reverse the dispute if the evidence supports reversal."
      : ".");
  const lines = [
    [
      "Merchant response",
      "MyTruckingLeads.com  |  " +
        (process.env.BILLING_SUPPORT_EMAIL || "mytruckingleads@gmail.com"),
      user.name + " • " + user.email + " • account " + user.id,
      d.dispute +
        " • " +
        d.facts.reason +
        " • " +
        money(d.facts.amount, d.facts.currency),
      "Charge " + d.charge + " • " + eastern(paid),
      intro,
    ],
    c && [
      "Registration and consent",
      "Consent " +
        c.id +
        " recorded " +
        eastern(c.accepted_at) +
        " • " +
        c.ip_address,
      ...activity
        .filter((a) => a.kind === "registration")
        .map((a) => "Registered " + eastern(a.occurred) + " • " + a.facts.ip),
      c.user_agent,
      c.plan_name +
        " • " +
        money(Number(c.plan_price) * 100) +
        " " +
        c.billing_interval,
      "At acceptance: " +
        c.trial_days +
        " days, estimated first billing " +
        eastern(c.first_billing_at),
      ...(valid
        ? [
            p.text,
            ...p.labels.map((t) => "Accepted: " + t),
            "Disclosure SHA-256 " + p.hash,
          ]
        : ["Historical record only. Exact disclosure unavailable."]),
    ],
    [
      "Payment and subscription history",
      ...history.map((r) =>
        [
          eastern(r.occurred),
          r.facts.observedSnapshot ? "observed Stripe snapshot" : r.source,
          r.kind,
          r.charge,
          r.invoice,
          r.sub,
          r.facts.status,
          r.facts.method,
          r.facts.last4,
          r.facts.amount != null ? money(r.facts.amount, r.facts.currency) : "",
          r.facts.trialEnd && "Trial end " + eastern(r.facts.trialEnd),
          r.facts.cancelAt &&
            "Cancellation effective " + eastern(r.facts.cancelAt),
        ]
          .filter(Boolean)
          .join(" • "),
      ),
    ],
    activity.length && [
      "Account activity",
      "IP addresses alone cannot establish identity. Browser reports indicate client activity only.",
      ...activity.map((r) =>
        [
          eastern(r.occurred),
          r.source,
          r.actor,
          r.kind,
          r.facts.reportedBy || "server",
          r.facts.ip,
          r.facts.count != null ? "count " + r.facts.count : "",
          paid && new Date(r.occurred) > new Date(paid) ? "after charge" : "",
        ]
          .filter(Boolean)
          .join(" • "),
      ),
    ],
    messages.length && [
      "Customer communications",
      "Provider acceptance does not establish delivery or reading.",
      ...messages.map(
        (m) =>
          eastern(m.sent_at) +
          " • " +
          m.state +
          " • " +
          (m.provider_id || "") +
          " • " +
          (m.delivery || "Delivery unverified") +
          "\n" +
          m.body,
      ),
    ],
    documents.SubscriptionAgreement && [
      "Archived policies",
      "Policy text archived at checkout. Generated representation, not a customer screenshot.",
      ...Object.entries(documents).map(
        ([name, text]) =>
          name +
          " • SHA-256 " +
          sha(text) +
          "\n" +
          (name === "SubscriptionAgreement" ? text : text.slice(0, 450) + "…"),
      ),
    ],
  ];
  return { warnings, lines, intro, reason };
}
export async function pdf(
  review,
  { note = "", part = "all", demo = false } = {},
) {
  if (part !== "all" && !sections.includes(part))
    throw Error("Invalid section");
  const doc = new PDFDocument({
    size: "LETTER",
    margin: 52,
    autoFirstPage: false,
    bufferPages: true,
  });
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  let pages = 0;
  doc.on("pageAdded", () => {
    pages++;
    doc.rect(0, 0, 612, 38).fill("#102a43");
    doc
      .font("Helvetica-Bold")
      .fillColor("white")
      .fontSize(10)
      .text(
        "MYTRUCKINGLEADS    /    " +
          (demo ? "FICTIONAL TEST DATA" : "PRIVATE EVIDENCE") +
          "                                      " +
          pages,
        52,
        15,
        { lineBreak: false },
      );
    doc.font("Helvetica").fontSize(10).fillColor("#213a50");
    doc.x = 52;
    doc.y = 60;
  });
  for (const [i, block] of review.lines.entries()) {
    if (!block || (part !== "all" && part !== sections[i])) continue;
    doc.addPage();
    doc
      .font("Helvetica-Bold")
      .fontSize(19)
      .fillColor("#075985")
      .text(block[0])
      .moveDown();
    doc.font("Helvetica").fontSize(10).fillColor("#213a50");
    for (const line of block.slice(1))
      if (line) doc.text(line, { lineGap: 3 }).moveDown(0.65);
    if (i === 0 && note)
      doc.text("Owner statement: " + String(note).slice(0, 1800));
  }
  doc.end();
  const buf = await done;
  if (
    !pages ||
    pages > Math.min(49,Number(process.env.DISPUTE_MAX_PAGES)||17) ||
    buf.length > 4500000 ||
    buf.subarray(0, 5).toString() !== "%PDF-"
  )
    throw Object.assign(
      Error(
        "Missing section or Stripe document limits exceeded. Select a smaller section.",
      ),
      { statusCode: 422 },
    );
  return buf;
}
