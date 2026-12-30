import { createHash, randomUUID, randomInt, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { query } from "../config/db.js";
import { ValidationError } from "../middleware/errorHandler.js";
import { sendEmailMessage } from "./emailService.js";

export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const eastern = (value) =>
  value
    ? new Date(value).toLocaleString("en-US", {
        timeZone: "America/New_York",
        timeZoneName: "short",
      })
    : "Unavailable";
export const money = (n, c = "usd") =>
  n == null
    ? "Unavailable"
    : new Intl.NumberFormat("en-US", { style: "currency", currency: c }).format(
        n / 100,
      );
export const escapeHtml = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const policies = JSON.parse(
  readFileSync(new URL("../policies.json", import.meta.url)),
);
export const versions = Object.fromEntries(
  Object.entries(policies).map(([k, v]) => [k, sha(v)]),
);
export function selection(input) {
  const states = [...new Set(input.leadStates || [])].sort();
  const result = {
    plan: input.plan,
    cycle: input.billingCycle || "monthly",
    states,
    additionalStates: Number(
      input.additionalStates ?? Math.max(states.length - 1, 0),
    ),
    additionalUsers: Number(input.additionalUsers || 0),
  };
  if (
    !["monthly", "annual"].includes(result.cycle) ||
    states.some((s) => !/^[A-Z]{2}$/.test(s)) ||
    [result.additionalStates, result.additionalUsers].some(
      (n) => !Number.isSafeInteger(n) || n < 0 || n > 100,
    )
  )
    throw new ValidationError("Invalid selection");
  return result;
}
export function disclosure(selection, terms, items) {
  const { cycle, additionalStates, additionalUsers } = selection;
  const cents = items.reduce((n, i) => n + i.unit * i.quantity, 0);
  const amount = money(cents),
    period = cycle === "annual" ? "year" : "month";
  const date = eastern(terms.firstBillingAt);
  const summary = [
    terms.planName,
    additionalStates +
      " additional states, " +
      additionalUsers +
      " additional users",
    "Free trial: " + terms.trialDays + " days",
    "Due today: " + money(0),
    "First payment: " + amount,
    "Recurring payment: " + amount + " per " + period,
    "Estimated first billing and cancellation deadline: " + date,
  ];
  const text =
    "Your subscription begins with a " +
    terms.trialDays +
    "-day free trial when Stripe Checkout completes. Unless you cancel before the trial expires, your payment method will automatically be charged " +
    amount +
    " per " +
    period +
    " plus applicable taxes beginning " +
    date +
    " (estimated). Delayed completion shifts this time. Your exact deadline is " +
    terms.trialDays * 24 +
    " hours after activation. Your subscription renews automatically until canceled. Cancel in Settings > Subscription & Billing.";
  const labels = [
    "I have read and agree to the Terms of Service, Privacy Policy and Subscription Agreement.",
    "I understand my free trial automatically converts into a paid subscription and authorize recurring charges of " +
      amount +
      " per " +
      period +
      " beginning " +
      date +
      " (estimated, " +
      terms.trialDays +
      " days after checkout) unless I cancel before my trial expires.",
    "I understand how to cancel my subscription and have reviewed the cancellation and refund policies.",
    "I agree to follow TCPA, CAN-SPAM, Do Not Call, and opt-out requirements when contacting leads.",
  ];
  const button =
    "Start " +
    terms.trialDays +
    "-Day Free Trial — Then " +
    amount +
    "/" +
    period;
  const html = [...summary, text, ...labels, button]
    .map((s) => "<p>" + escapeHtml(s) + "</p>")
    .join("");
  return {
    selection,
    items,
    terms: { ...terms, planPrice: cents / 100 },
    summary,
    text,
    labels,
    button,
    html,
    hash: sha(html),
    versions,
  };
}
export async function saveQuote(details) {
  const id = randomUUID();
  for (const [k, v] of Object.entries(policies))
    await query(
      "INSERT INTO policy_archive(hash,document) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [versions[k], v],
    );
  await query(
    "INSERT INTO billing_quotes VALUES($1,$2,now()+interval '15 minutes',null)",
    [id, details],
  );
  return { id, ...details };
}
export function validateAcceptance(body, proof) {
  if (
    !proof ||
    ![
      "acceptedTerms",
      "acceptedPrivacy",
      "acceptedSubscriptionAgreement",
      "acceptedRecurring",
      "acceptedCancellation",
      "acceptedCompliance",
    ].every((k) => body[k] === true) ||
    JSON.stringify(selection(body)) !==
      JSON.stringify(
        selection({
          ...proof.selection,
          billingCycle: proof.selection.cycle,
          leadStates: proof.selection.states,
        }),
      ) ||
    Object.keys(versions).some((k) => versions[k] !== proof.versions[k])
  )
    throw new ValidationError(
      "Review the updated subscription summary and accept each statement.",
    );
}
export async function accept(req, body) {
  const params = [body.quoteId];
  const where = " WHERE id=$1 AND expires>now() AND used_at IS NULL";
  const proof = (
    await query("SELECT details FROM billing_quotes" + where, params)
  ).rows[0]?.details;
  validateAcceptance(body, proof);
  if (
    !(await query("UPDATE billing_quotes SET used_at=now()" + where, params))
      .rowCount
  )
    throw new ValidationError("Refresh billing summary");
  req.proof = {
    ...proof,
    quoteId: body.quoteId,
    accepted: proof.labels.map(() => true),
    release: process.env.RAILWAY_GIT_COMMIT_SHA || "local",
    schedule: "estimate at acceptance",
    cancellationVersion: versions.SubscriptionAgreement,
    refundVersion: versions.SubscriptionAgreement,
  };
}
const digest = (email, code) =>
  createHmac("sha256", process.env.JWT_SECRET)
    .update("signup:" + email + ":" + code)
    .digest("hex");
export async function issueCode(email) {
  if (
    typeof email !== "string" ||
    !/^\S+@\S+\.\S+$/.test(email) ||
    email.length > 254
  )
    throw new ValidationError("Invalid email");
  email = email.trim().toLowerCase();
  const code = String(randomInt(100000, 1000000));
  const result = await query(
    `INSERT INTO billing_codes VALUES($1,$2,now()+interval '10 minutes',0)
 ON CONFLICT(email) DO UPDATE SET digest=excluded.digest,expires=excluded.expires,attempts=0
 WHERE billing_codes.expires<now()+interval '9 minutes'`,
    [email, digest(email, code)],
  );
  if (
    result.rowCount &&
    !(
      await sendEmailMessage({
        to: email,
        subject: "Verify your MyTruckingLeads email",
        text: "Your verification code expires in 10 minutes: " + code,
        html:
          "<p>MyTruckingLeads verification code: <strong>" +
          code +
          "</strong> (10 minutes)</p>",
      })
    ).success
  )
    throw new ValidationError("Unable to send verification email");
}
export async function verifyCode(email, code) {
  const row = (
    await query(
      "UPDATE billing_codes SET attempts=attempts+1 WHERE email=$1 AND attempts<5 AND expires>now() RETURNING digest",
      [email],
    )
  ).rows[0];
  if (!row || row.digest !== digest(email, code))
    throw new ValidationError("Invalid or expired verification code");
  await query("DELETE FROM billing_codes WHERE email=$1 AND digest=$2", [
    email,
    row.digest,
  ]);
}
