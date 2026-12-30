import { closePool, getClient } from "../config/db.js";
const apply = process.argv.includes("--apply");
const db = await getClient();
try {
  await db.query("BEGIN");
  await db.query("SET LOCAL lock_timeout='3s'");
  await db.query("LOCK TABLE evidence_log IN SHARE ROW EXCLUSIVE MODE");
  const holds = `SELECT account FROM evidence_holds UNION SELECT account FROM evidence_latest WHERE dispute IS NOT NULL AND facts->>'status' NOT IN ('won','lost','warning_closed','prevented')`;
  const categories = {
    ACTIVITY: [
      "evidence_log",
      "source IN ('customer','team') AND kind NOT IN ('registration','email.verified')",
      "occurred",
      "account",
    ],
    REGISTRATION: [
      "evidence_log",
      "kind IN ('registration','email.verified')",
      "occurred",
      "account",
    ],
    EMAIL: ["evidence_jobs", "state='sent'", "sent_at", "account"],
    BILLING: [
      "evidence_log",
      "source IN ('import','stripe') AND dispute IS NULL",
      "recorded",
      "account",
    ],
    CONSENT: [
      "subscription_consents",
      "stripe_subscription_id IS NOT NULL",
      "accepted_at",
      "user_id",
    ],
  };
  for (const [key, [table, predicate, date, account]] of Object.entries(
    categories,
  )) {
    const days = Number(process.env["RETAIN_" + key + "_DAYS"]);
    if (!Number.isSafeInteger(days) || days < 1) continue;
    const where = `WHERE ${predicate} AND ${date}<now()-$1*interval '1 day' AND ${account} IS NOT NULL AND ${account} NOT IN (${holds}) AND ${account} NOT IN (SELECT id FROM users WHERE subscription_status IN ('active','trialing','past_due'))`;
    const count = (
      await db.query("SELECT count(*) FROM " + table + " " + where, [days])
    ).rows[0].count;
    console.log(key, count, apply ? "applying" : "dry run");
    if (apply && Number(count) > 0) {
      await db.query("DELETE FROM " + table + " " + where, [days]);
      await db.query(
        "INSERT INTO evidence_log(source,kind,facts) VALUES('system','retention.applied',$1)",
        [{ key, days, count }],
      );
    }
  }
  await db.query(apply ? "COMMIT" : "ROLLBACK");
} catch (e) {
  await db.query("ROLLBACK");
  throw e;
} finally {
  db.release();
  await closePool();
}
