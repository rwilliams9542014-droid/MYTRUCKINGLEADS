import { writeFileSync } from "node:fs";
import { prepare, pdf } from "../services/report.js";
import { disclosure, selection } from "../services/disclosure.js";
const date = "2026-11-07T14:00:00Z";
const proof = disclosure(
  selection({ plan: "pro", leadStates: ["FL"] }),
  { planName: "Fictional plan", trialDays: 3, firstBillingAt: date },
  [{ unit: 1234, quantity: 1 }],
);
proof.accepted = proof.labels.map(() => true);
const payment = {
  kind: "charge.succeeded",
  source: "test",
  occurred: date,
  charge: "ch_FICTIONAL",
  invoice: "in_FICTIONAL",
  facts: { amount: 1234, currency: "usd", method: "cashapp", created: date },
};
const data = {
  user: { id: 999, name: "Fictional Example", email: "test@example.invalid" },
  d: {
    charge: payment.charge,
    dispute: "du_FICTIONAL",
    facts: { reason: "unrecognized", amount: 1234, currency: "usd" },
  },
  payment,
  history: [payment],
  consent: {
    id: 1,
    accepted_at: "2026-11-04T14:00:00Z",
    ip_address: "192.0.2.1",
    plan_name: "Fictional plan",
    plan_price: "12.34",
    billing_interval: "monthly",
    trial_days: 3,
    first_billing_at: date,
    proof,
  },
  activity: [
    {
      actor: 999,
      source: "customer",
      kind: "search.carrier",
      occurred: "2026-11-08T13:00:00Z",
      facts: { count: 4, ip: "192.0.2.1" },
    },
  ],
  messages: [
    {
      sent_at: date,
      state: "sent",
      body: "Fictional example receipt for $12.34",
    },
  ],
  documents: {
    SubscriptionAgreement:
      "Fictional demonstration agreement. Cancel before the trial ends to avoid renewal.",
  },
};
const file = await pdf(prepare(data), { demo: true });
writeFileSync(new URL("../tests/fictional-example.pdf", import.meta.url), file);
console.log("Fictional PDF bytes", file.length);
