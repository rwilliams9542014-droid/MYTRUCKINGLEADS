import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import pg from "pg";
import test from "node:test";
import assert from "node:assert/strict";

test("retention dry run, active disputes and manual holds, indexed timeline", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`CREATE TABLE users(id int,subscription_status text);
 CREATE TABLE subscription_consents(user_id int,accepted_at timestamptz,stripe_subscription_id text);
 INSERT INTO users VALUES(1,'canceled'),(2,'canceled'),(3,'active'),(4,'canceled');`);
  await db.exec(
    readFileSync(
      new URL("../migrations/protection.sql", import.meta.url),
      "utf8",
    ),
  );
  await db.exec(`INSERT INTO evidence_log(account,source,kind,occurred)
 SELECT n%4+1,'customer','search.carrier',now()-interval '2 years' FROM generate_series(1,20000) n;
 INSERT INTO evidence_log(account,source,kind,dispute,facts) VALUES(1,'stripe','charge.dispute.created','du_hold','{"objectId":"du_hold","status":"needs_response"}');
 INSERT INTO evidence_holds VALUES(2,'owner');
 ANALYZE evidence_log;`);
  const plan = await db.query(
    "EXPLAIN SELECT id FROM evidence_log WHERE account=2 ORDER BY occurred DESC,id DESC LIMIT 50",
  );
  assert.match(JSON.stringify(plan.rows), /evidence_account/);
  const client = { release() {}, query: (...args) => db.query(...args) };
  pg.Pool.prototype.connect = async () => client;
  pg.Pool.prototype.end = async () => {};
  process.env.RETAIN_ACTIVITY_DAYS = "365";
  const count = async () =>
    Number(
      (
        await db.query(
          "SELECT count(*) n FROM evidence_log WHERE kind='search.carrier'",
        )
      ).rows[0].n,
    );
  await import("../scripts/billing-retention.js?dry");
  assert.equal(await count(), 20000);
  process.argv.push("--apply");
  await import("../scripts/billing-retention.js?apply");
  assert.equal(await count(), 15000);
  assert.equal(
    (await db.query("SELECT * FROM evidence_log WHERE account=4")).rows.length,
    0,
  );
});
