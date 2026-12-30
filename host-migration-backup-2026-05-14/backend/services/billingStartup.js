import { readFileSync } from "node:fs";
import { query } from "../config/db.js";
import { isOwnerUser } from "../utils/ownerAccess.js";

// Resolve the existing server owner once, before accepting traffic. A later
// username reassignment must never transfer the evidence center or its alerts.
export async function initializeBilling() {
  await query(readFileSync(new URL("../migrations/protection.sql", import.meta.url), "utf8"));
  const username = process.env.EVIDENCE_EXISTING_OWNER_USERNAME?.trim().toLowerCase();
  if (!username || process.env.EVIDENCE_OWNER_IDS) return;
  if (!isOwnerUser({ username })) throw Error("Billing owner must be an authorized site owner");
  const result = await query(
    `INSERT INTO billing_owner_binding (singleton, user_id)
     SELECT true, min(id) FROM users
     WHERE lower(username)=$1 AND team_owner_user_id IS NULL
       AND created_at < (SELECT installed_at FROM billing_install WHERE singleton)
     HAVING count(*)=1 ON CONFLICT DO NOTHING`,
    [username],
  );
  const owners = await query(
    `SELECT u.id,u.username,u.email FROM users u JOIN billing_owner_binding b ON b.user_id=u.id
     WHERE lower(u.username)=$1 AND u.team_owner_user_id IS NULL`,
    [username],
  );
  const owner = owners.rows[0];
  if (!owner || !isOwnerUser(owner)) throw Error("No unique pre-existing owner for billing access");
  process.env.EVIDENCE_OWNER_IDS = String(owner.id);
  if (!process.env.DISPUTE_OWNER_EMAIL && owner.email) process.env.DISPUTE_OWNER_EMAIL = owner.email;
  console.log(result.rowCount ? "Billing owner binding created" : "Billing owner binding loaded");
}
