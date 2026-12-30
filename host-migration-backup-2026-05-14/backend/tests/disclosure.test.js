import test from "node:test";
import assert from "node:assert/strict";
import {
  disclosure,
  selection,
  validateAcceptance,
  sha,
} from "../services/disclosure.js";
import { client } from "../services/activity.js";
test("quote binds state selection, all acknowledgments, price and policy hashes", () => {
  const body = {
    plan: "pro",
    leadStates: ["FL", "TX"],
    acceptedTerms: true,
    acceptedPrivacy: true,
    acceptedSubscriptionAgreement: true,
    acceptedRecurring: true,
    acceptedCancellation: true,
    acceptedCompliance: true,
  };
  const quote = disclosure(
    selection(body),
    { trialDays: 3, firstBillingAt: "2026-06-04", planName: "Test" },
    [
      { unit: 100, quantity: 1 },
      { unit: 200, quantity: 1 },
    ],
  );
  assert.equal(quote.terms.planPrice, 3);
  assert.equal(sha(quote.html), quote.hash);
  validateAcceptance(body, JSON.parse(JSON.stringify(quote)));
  for (const k of Object.keys(body).filter((k) => k.startsWith("accepted")))
    assert.throws(() => validateAcceptance({ ...body, [k]: false }, quote));
  for (const change of [
    { leadStates: ["NY", "TX"] },
    { billingCycle: "annual" },
    { additionalUsers: 1 },
  ])
    assert.throws(() => validateAcceptance({ ...body, ...change }, quote));
  assert.equal(
    client({
      ip: "127.0.0.1",
      get: () => "",
      headers: { "x-forwarded-for": "1.2.3.4" },
    }).ip,
    "127.0.0.1",
  );
});
