import test from "node:test";
import assert from "node:assert/strict";
import { issue, valid, cancellationTerms } from "../services/billingGuards.js";
process.env.JWT_SECRET = "isolated-test";
test("private links expire, reject substitution and cannot confirm a cancellation", () => {
  const now = Date.now();
  const token = issue("document", 1, ["1", "receipt", "ch_1"], now);
  assert.ok(valid(token, "document", 1, ["1", "receipt", "ch_1"], now));
  for (const args of [
    ["document", 1, ["1", "receipt", "ch_1"], now + 120000],
    ["document", 2, ["1", "receipt", "ch_1"]],
    ["document", 1, ["1", "receipt", "ch_2"]],
    ["cancel", 1, ["1", "receipt", "ch_1"]],
  ])
    assert.equal(valid(token, ...args), false);
});
test("trial conversion or a changed billing period invalidates a cancellation preview", () => {
  const s = {
    id: "sub_x",
    customer: "cus_x",
    trial_end: 1900000000,
    current_period_end: 1900000000,
    status: "trialing",
  };
  const trial = cancellationTerms(s);
  assert.equal(trial.immediate, true);
  const token = issue("cancel", 2, trial.resource);
  s.status = "active";
  const paid = cancellationTerms(s);
  assert.equal(paid.immediate, false);
  assert.match(paid.message, /E[DS]T/);
  assert.equal(valid(token, "cancel", 2, paid.resource), false);
  assert.equal(
    cancellationTerms({ ...s, cancel_at_period_end: true }).resource,
    undefined,
  );
});
