// Separate opt-in step for future reminders on existing subscriptions.
import { stripe } from "../services/stripeService.js";
import { query, closePool } from "../config/db.js";
import { schedule } from "../services/notices.js";
const apply = process.argv.includes("--apply");
let eligible = 0,
  skipped = 0;
try {
  for (const status of ["trialing", "active"]) {
    for await (const current of stripe.subscriptions.list({
      status,
      limit: 100,
    })) {
      const item = current.items.data[0];
      const when =
        status === "trialing"
          ? current.trial_end
          : current.current_period_end || item?.current_period_end;
      const users = (
        await query(
          "SELECT id FROM users WHERE stripe_customer_id=$1 AND stripe_subscription_id=$2 AND subscription_status=$3",
          [current.customer, current.id, status],
        )
      ).rows;
      if (
        users.length !== 1 ||
        !item ||
        !when ||
        when * 1000 <= Date.now() ||
        current.cancel_at_period_end ||
        current.cancel_at
      ) {
        skipped++;
        continue;
      }
      eligible++;
      if (apply)
        await schedule(query, {
          account: users[0].id,
          refs: { sub: current.id },
          event: { type: "schedule.future" },
          current,
        });
    }
  }
  console.log({ apply, eligible, skipped });
} finally {
  await closePool();
}
