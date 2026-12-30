import { query } from "../config/db.js";
import { isOwnerUser } from "../utils/ownerAccess.js";
import { isIP } from "node:net";
export function client(req) {
  const ua = String(req.get("user-agent") || "").slice(0, 500);
  return {
    ip: isIP(req.ip) ? req.ip : null,
    ua,
    browser: ua.match(/Edg|Firefox|Chrome|Safari/i)?.[0],
    os: ua.match(/Android|iPhone|iPad|Windows|Mac OS|Linux/i)?.[0],
    device: /Tablet|iPad/i.test(ua)
      ? "tablet"
      : /Mobile|Android/i.test(ua)
        ? "mobile"
        : "desktop or unknown",
  };
}
export async function activity(req, kind, facts = {}, user = req.user) {
  if (!user?.id) return;
  const owner =
    req.owner ||
    user.billingOwner ||
    user.owner_preview_active ||
    isOwnerUser(user) ||
    user.role === "admin" ||
    (process.env.EVIDENCE_OWNER_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .includes(String(user.id)) ||
    user.id === "owner-emergency";
  const account = user.team_owner_user_id || user.id;
  await query(
    "INSERT INTO evidence_log(account,actor,source,kind,facts) VALUES($1,$2,$3,$4,$5)",
    [
      /^\d+$/.test(account) ? account : null,
      String(user.id),
      owner ? "admin" : user.team_owner_user_id ? "team" : "customer",
      kind,
      {
        ...client(req),
        subscriptionStatus: user.subscription_status,
        outcome: "success",
        ...facts,
      },
    ],
  );
  if (kind === "registration" || kind === "export.quota") {
    const registration = kind === "registration";
    const row = (
      await query(
        "SELECT count(*)::int n FROM evidence_log WHERE kind=$1 AND occurred>now()-interval '1 hour' AND (CASE WHEN $2 THEN facts->>'ip'=$3 ELSE account=$4 END)",
        [kind, registration, req.ip, account],
      )
    ).rows[0];
    if (row.n >= (registration ? 4 : 20))
      await query(
        "INSERT INTO evidence_log(key,account,source,kind,facts) VALUES($1,$2,'system','review.flag',$3) ON CONFLICT DO NOTHING",
        [
          kind + ":" + account + ":" + Math.floor(Date.now() / 3600000),
          account,
          {
            reason: registration
              ? "Multiple signups from shared network. Review only."
              : "Unusually frequent export quota requests",
          },
        ],
      );
  }
}
export function track(req, res, next) {
  const path = req.path.replace(/^\/api/, "");
  const route = [
    [
      /^\/auth\/(login|logout|password|change-password)$/,
      {
        login: "login",
        logout: "logout",
        password: "password.change",
        "change-password": "password.change",
      }[path.split("/").pop()],
    ],
    [/^\/billing\/cancel$/, "cancel.request"],
    [/^\/billing\/create-portal-session$/, "portal.created"],
    [/^\/dashboard\//, "dashboard.data"],
    [/^\/carriers?\/exports\/claim$/, "export.quota"],
    [/\/export$/, "export.csv"],
    [/\/renewals$/, "search.renewal"],
    [/\/(new|new-ventures\/search)$/, "search.new"],
    [
      /^\/(carriers?|fmcsa)(?:\/.*search|\/?$)/,
      req.query.mc || req.query.mcNumber || /^MC/i.test(req.query.q || "")
        ? "search.mc"
        : req.query.dot ||
            req.query.dotNumber ||
            /^\d+$/.test(req.query.q || "")
          ? "search.dot"
          : "search.carrier",
    ],
    [/^\/carriers?\/\d+$/, "profile.view"],
    [
      /^\/(leads|prospects)(\/.*)?$/,
      { POST: "crm.create", PUT: "crm.update", GET: "leads.view" }[req.method],
    ],
    [/^\/contact-request/, "support.request"],
  ].find(([re]) => re.test(path));
  if (route?.[1]) {
    const original = res.json;
    let count;
    res.json = function (data) {
      const rows = Array.isArray(data)
        ? data
        : data?.results || data?.leads || data?.data || data?.carriers;
      if (Array.isArray(rows)) count = rows.length;
      return original.call(this, data);
    };
    res.once("finish", () => {
      const ref = path.match(/\/(\d+)$/)?.[1];
      if (route[1] === "export.quota" && Number.isInteger(req.body.recordCount))
        count = req.body.recordCount;
      activity(req, route[1], {
        ref,
        count,
        outcome: res.statusCode < 300 ? "success" : "failed",
      }).catch(() => console.warn("Activity write failed"));
    });
  }
  next();
}
