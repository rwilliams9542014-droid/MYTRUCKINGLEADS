import { createHmac, timingSafeEqual } from "node:crypto";
import { eastern } from "./disclosure.js";

function sign(scope, actor, resource, expires) {
  return createHmac("sha256", process.env.JWT_SECRET)
    .update(
      JSON.stringify([
        "mtl-billing-v1",
        scope,
        String(actor),
        resource,
        expires,
      ]),
    )
    .digest("hex");
}
export function issue(scope, actor, resource, now = Date.now()) {
  const expires = now + 120000;
  return expires + "." + sign(scope, actor, resource, expires);
}
export function valid(value, scope, actor, resource, now = Date.now()) {
  if (typeof value !== "string" || !/^\d{13}\.[a-f0-9]{64}$/.test(value))
    return false;
  const [expiry, mac] = value.split(".");
  return (
    Number(expiry) > now &&
    timingSafeEqual(
      Buffer.from(mac),
      Buffer.from(sign(scope, actor, resource, Number(expiry))),
    )
  );
}

export function cancellationTerms(s) {
  const end = s.current_period_end || s.items?.data?.[0]?.current_period_end;
  const immediate = ["trialing", "incomplete", "past_due", "unpaid"].includes(
    s.status,
  );
  const resource = [
    s.id,
    s.customer,
    s.status,
    s.trial_end,
    end,
    s.cancel_at,
    !!s.cancel_at_period_end,
  ];
  if (
    s.cancel_at ||
    s.cancel_at_period_end ||
    ["canceled", "incomplete_expired"].includes(s.status)
  )
    return {
      message:
        "Renewal is already stopped. Access ends " +
        eastern((s.ended_at || s.cancel_at || end) * 1000) +
        ".",
    };
  if (!immediate && !end)
    return {
      message:
        "Unable to confirm the paid access deadline. Manage renewal through the billing portal.",
    };
  const effect =
    s.status === "trialing"
      ? "Your trial and access end immediately. There will be no trial conversion charge."
      : immediate
        ? "Access ends immediately. Existing unpaid balances may still be due."
        : "Your access continues through " +
          eastern(end * 1000) +
          ". Your subscription will not renew.";
  return {
    resource,
    immediate,
    message:
      effect +
      " Cancellation does not request a refund of previous payments. Confirm cancellation?",
  };
}
