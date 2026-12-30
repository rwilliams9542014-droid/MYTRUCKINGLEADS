// Local, disposable cluster only. Never uses DATABASE_URL or an existing cluster.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { createServer } from "node:net";
import assert from "node:assert/strict";
import pg from "pg";

const socket = createServer();
await new Promise((ok, fail) =>
  socket.once("error", fail).listen(0, "127.0.0.1", ok),
);
const port = socket.address().port;
await new Promise((ok) => socket.close(ok));
const parent = resolve(tmpdir());
const root = mkdtempSync(join(parent, "mtl-recovery-"));
const data = join(root, "data"),
  archive = join(root, "fixture.dump");
const bin =
  process.env.PG_TEST_BIN ||
  (process.platform === "win32" ? "C:/Program Files/PostgreSQL/18/bin" : "");
const password = randomBytes(32).toString("hex");
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !k.toUpperCase().startsWith("PG") && k !== "DATABASE_URL",
  ),
);
const run = (name, ...args) =>
  execFileSync(
    join(bin, name + (process.platform === "win32" ? ".exe" : "")),
    args,
    {
      windowsHide: true,
      env: { ...env, PGPASSWORD: password },
      timeout: 90000,
      stdio: name === "pg_ctl" ? "ignore" : ["ignore", "pipe", "pipe"],
    },
  );
const credentials = { user: "fixture", host: "127.0.0.1", port, password };
const flags = [
  "-h",
  credentials.host,
  "-p",
  String(port),
  "-U",
  credentials.user,
];
const read = (path) =>
  readFileSync(new URL("../" + path, import.meta.url), "utf8");
const server = read("server.js");
const table = (name) =>
  server.match(
    new RegExp("CREATE TABLE IF NOT EXISTS " + name + " [^\u0060]+"),
  )[0];
const connect = async (database) => {
  const db = new pg.Client({ ...credentials, database });
  await db.connect();
  const result = await db.query("show data_directory");
  assert.equal(
    resolve(result.rows[0].data_directory).toLowerCase(),
    resolve(data).toLowerCase(),
  );
  return db;
};
let running = false,
  db;
try {
  writeFileSync(join(root, "password"), password + "\n", { mode: 0o600 });
  run(
    "initdb",
    "-D",
    data,
    "-U",
    "fixture",
    "--auth=scram-sha-256",
    "--pwfile=" + join(root, "password"),
    "-E",
    "UTF8",
    "--locale=C",
  );
  run(
    "pg_ctl",
    "-D",
    data,
    "-l",
    join(root, "test.log"),
    "-o",
    "-h 127.0.0.1 -p " + port,
    "-w",
    "start",
  );
  running = true;
  db = await connect("postgres");
  await db.query(read("schema.sql"));
  await db.query(server.match(/ALTER TABLE users[^\u0060]+/)[0]);
  await db.query(table("subscription_consents"));
  await db.query(table("stripe_webhook_events"));
  await db.query(
    "INSERT INTO users(name,email,password_hash,plan) VALUES('Fictional Test','fictional@example.invalid','disabled','premium')",
  );
  for (let i = 0; i < 2; i++) await db.query(read("migrations/protection.sql"));
  await db.query(
    "INSERT INTO evidence_jobs(key,kind,due,state) VALUES('test','Test',now(),'queued'); INSERT INTO evidence_holds VALUES(1,'test'); INSERT INTO evidence_log(account,source,kind) VALUES(1,'system','test')",
  );
  await db.query("CREATE DATABASE recovery_fixture");
  run("pg_dump", ...flags, "--format=custom", "--file", archive, "postgres");
  await db.end();
  db = null;
  run(
    "pg_ctl",
    "-D",
    data,
    "-m",
    "fast",
    "-w",
    "restart",
    "-l",
    join(root, "test.log"),
  );
  run(
    "pg_restore",
    ...flags,
    "--exit-on-error",
    "-d",
    "recovery_fixture",
    archive,
  );
  db = await connect("recovery_fixture");
  const result = await db.query(
    "SELECT plan,state,reason,kind FROM users CROSS JOIN evidence_holds CROSS JOIN (SELECT state FROM evidence_jobs) j CROSS JOIN (SELECT kind FROM evidence_log) l",
  );
  assert.deepEqual(result.rows, [
    { plan: "premium", state: "queued", reason: "test", kind: "test" },
  ]);
  await assert.rejects(
    db.query("UPDATE evidence_log SET actor='edited'"),
    /cannot be edited/,
  );
  console.log(
    "PASS PostgreSQL",
    (await db.query("show server_version")).rows[0].server_version,
    "migration x2, restart, dump, restore, original plan, holds, queue, immutable log",
  );
} finally {
  if (db) await db.end();
  if (running) run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop");
  if (
    dirname(root) === parent &&
    root.startsWith(join(parent, "mtl-recovery-"))
  )
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
