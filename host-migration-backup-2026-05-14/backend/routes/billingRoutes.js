import { billing } from "./evidence.js";
import { privateBilling } from "./evidence.js";
import { quoteCheckout } from "../services/stripeService.js";
import { activity } from "../services/activity.js";
import { Router } from "express";
import {
  cancelBillingSubscription,
  createBillingPortalSession,
  createCheckout,
  getCheckoutStatus,
  testEmail,
} from "../controllers/billingController.js";
import { authRequired } from "../middleware/authMiddleware.js";

const router = Router();
router.use("/history", authRequired, billing);
router.post("/quote", async (req, res, next) => {
  try {
    res.json(await quoteCheckout(req.body));
  } catch (e) {
    next(e);
  }
});
router.post("/view", authRequired, async (req, res, next) => {
  const { kind, count } = req.body;
  if (
    ![
      "dashboard",
      "lead-desk",
      "settings",
      "export.csv",
      "export.excel",
      "contact.view",
      "crm.saved",
    ].includes(kind)
  )
    return res.sendStatus(400);
  try {
    await activity(req, kind, {
      reportedBy: "browser",
      count: Number.isInteger(count) ? count : undefined,
    });
    res.sendStatus(204);
  } catch (e) {
    next(e);
  }
});

// Create a checkout session (requires plan, email, userId)
router.post("/checkout", authRequired, createCheckout);

// Get checkout session status and sync subscription after Stripe redirects back.
router.get("/checkout-status", authRequired, getCheckoutStatus);

// Cancel current subscription through Stripe.
router.post("/cancel", authRequired, privateBilling, cancelBillingSubscription);

// Open Stripe Customer Portal when configured.
router.post(
  "/create-portal-session",
  authRequired,
  privateBilling,
  createBillingPortalSession,
);

// NOTE: The /webhook route is intentionally absent here. It is registered
// directly on the app in server.js, BEFORE the global body parsers, so that
// express.raw() can capture the raw Buffer that Stripe requires for signature
// verification. Mounting it on this router would be too late — express.json()
// would have already consumed and parsed the body stream.

// Test email endpoint (for verifying email configuration)
router.post("/test-email", testEmail);

export default router;
