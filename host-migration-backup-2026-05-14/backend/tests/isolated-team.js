import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

// This runner never contacts a configured database or a mail provider.
const db = new PGlite();
await db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
const server = readFileSync(new URL("../server.js", import.meta.url), "utf8");
await db.exec(server.match(/ALTER TABLE users[^`]+/)[0]);
const query = async (sql, args) => {
  if (!args && sql.split(";").length > 2) return (await db.exec(sql))[0];
  const result = await db.query(sql, args);
  return { ...result, rowCount: result.affectedRows || result.rows.length };
};
pg.Pool.prototype.query = query;
pg.Pool.prototype.connect = async () => ({ query, release() {} });
const require = createRequire(import.meta.url);
require("dotenv").config = () => ({ parsed: {} });
for (const name of Object.keys(process.env))
  if (/SMTP|RESEND|EMAIL|DATABASE_URL/.test(name)) delete process.env[name];
globalThis.fetch = async () => {
  throw Error("Outbound calls disabled");
};
await import("./integration/test-team-invites.js");
