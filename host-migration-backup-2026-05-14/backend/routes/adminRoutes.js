import {center} from './evidence.js'
import { Router } from "express";
import {
  clearOwnerPreviewSession,
  getFmcsaDiagnostics,
  getOwnerOverview,
  getWebhookHealth,
  grantUserTemporaryAccess,
  listUsers,
  setOwnerPreviewSession,
  syncUserStripe,
  updateContactRequestStatus
} from "../controllers/adminController.js";
import {
  addOwnerSubscriberNote,
  cancelOwnerSubscriber,
  freezeOwnerSubscriber,
  grantTemporaryAccess,
  getOwnerActivity,
  getOwnerAlerts,
  getOwnerDataFreshness,
  getOwnerHealth,
  getOwnerRevenue,
  getOwnerSubscriber,
  getOwnerSubscribers,
  getOwnerSummary,
  unfreezeOwnerSubscriber
} from "../controllers/ownerAdminController.js";
import { authRequired } from "../middleware/authMiddleware.js";
import { ownerRequired } from "../middleware/ownerMiddleware.js";

const router = Router();

router.use(authRequired, ownerRequired);
router.use('/evidence',center)

router.get("/overview", getOwnerOverview);
router.get("/users", listUsers);
router.get("/webhook-health", getWebhookHealth);
router.get("/owner/summary", getOwnerSummary);
router.get("/owner/health", getOwnerHealth);
router.get("/owner/subscribers", getOwnerSubscribers);
router.get("/owner/subscribers/:id", getOwnerSubscriber);
router.patch("/owner/subscribers/:id/freeze", freezeOwnerSubscriber);
router.patch("/owner/subscribers/:id/unfreeze", unfreezeOwnerSubscriber);
router.post("/owner/temporary-access", grantTemporaryAccess);
router.post("/owner/subscribers/:id/temporary-access", grantTemporaryAccess);
router.post("/owner/subscribers/:id/cancel", cancelOwnerSubscriber);
router.post("/owner/subscribers/:id/note", addOwnerSubscriberNote);
router.get("/owner/revenue", getOwnerRevenue);
router.get("/owner/activity", getOwnerActivity);
router.get("/owner/data-freshness", getOwnerDataFreshness);
router.get("/owner/alerts", getOwnerAlerts);
router.get("/fmcsa-diagnostics/:dotNumber", getFmcsaDiagnostics);
router.post("/users/temporary-access", grantUserTemporaryAccess);
router.post("/users/:id/temporary-access", grantUserTemporaryAccess);
router.post("/users/:id/sync-stripe", syncUserStripe);
router.post("/preview-session", setOwnerPreviewSession);
router.delete("/preview-session", clearOwnerPreviewSession);
router.patch("/contact-requests/:id", updateContactRequestStatus);

export default router;
