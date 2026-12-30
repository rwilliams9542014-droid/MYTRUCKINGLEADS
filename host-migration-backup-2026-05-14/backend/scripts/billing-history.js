// Read-only Stripe inventory. No API writes or email dispatch.
import { stripe } from "../services/stripeService.js";
import { persist, normalize, reconcileLinks } from "../services/ledger.js";
import { query, closePool } from "../config/db.js";
import { sha } from "../services/disclosure.js";
const write = process.argv.includes("--apply");
const recent = process.argv.includes("--events-only");
const resources = [
  "customers",
  "subscriptions",
  "invoices",
  "charges",
  "paymentIntents",
  "refunds",
  "disputes",
  "events",
];
try {
  for (const resource of recent ? ["events"] : resources) {
    let count = 0;
    const opts = { limit: 100 };
    if (resource === "subscriptions") opts.status = "all";
    for await (const row of stripe[resource].list(opts)) {
      count++;
      if (!write) continue;
      if (resource === "events") {
        if (
          !(await query("SELECT 1 FROM evidence_log WHERE key=$1", [row.id]))
            .rowCount
        )
          await persist(stripe, row, "import", query, { linkedOnly: true });
      } else {
        const snapshot = [
          "subscription",
          "dispute",
          "invoice",
          "charge",
          "refund",
          "payment_intent",
        ].includes(row.object);
        await persist(
          stripe,
          {
            id:
              "snapshot:" + row.id + ":" + sha(JSON.stringify(normalize(row))),
            type: "import." + row.object,
            created: snapshot ? Math.floor(Date.now() / 1000) : row.created,
            data: { object: row },
          },
          "import",
          query,
          { linkedOnly: true },
        );
      }
    }
    console.log(resource, count);
  }
  if (write) await reconcileLinks();
  console.log(
    "Existing consents retained in place:",
    (await query("SELECT count(*) FROM subscription_consents")).rows[0].count,
  );
  console.log(write ? "Import complete" : "Dry run only");
} finally {
  await closePool();
}
