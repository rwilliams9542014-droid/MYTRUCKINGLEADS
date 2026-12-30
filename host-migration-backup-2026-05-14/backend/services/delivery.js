import { Webhook } from "standardwebhooks";
import { query } from "../config/db.js";

export async function receiveDelivery(req, res, next) {
  const secret = process.env.RESEND_WEBHOOK_SECRET;
  if (!secret) return res.sendStatus(404);
  let event;
  try {
    const raw = req.body.toString("utf8");
    new Webhook(secret).verify(raw, {
      "webhook-id": req.headers["svix-id"],
      "webhook-signature": req.headers["svix-signature"],
      "webhook-timestamp": req.headers["svix-timestamp"],
    });
    event = JSON.parse(raw);
    if (!event?.data?.email_id || !req.headers["svix-id"])
      return res.sendStatus(400);
  } catch {
    return res.sendStatus(400);
  }
  if (
    ![
      "email.delivered",
      "email.bounced",
      "email.failed",
      "email.delivery_delayed",
      "email.complained",
    ].includes(event.type)
  )
    return res.sendStatus(204);
  try {
    await query(
      `INSERT INTO evidence_log(key,account,source,kind,occurred,facts)
 SELECT $1,account,'resend',$2,$3,jsonb_build_object('provider',provider_id,'notice',kind)
 FROM evidence_jobs WHERE provider_id=$4 ON CONFLICT DO NOTHING`,
      [
        "resend:" + req.headers["svix-id"],
        "notice." + event.type,
        event.created_at,
        event.data.email_id,
      ],
    );
    res.sendStatus(204);
  } catch (e) {
    next(e);
  }
}
