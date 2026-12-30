import { rateLimit } from "express-rate-limit";
import { issueCode } from "../services/disclosure.js";
import { authOptional } from "../middleware/authMiddleware.js";
import { Router } from "express";
import {
  signup,
  login,
  logout,
  getCurrentUser,
  updatePassword,
  updateProfile,
} from "../controllers/authController.js";
import { authRequired } from "../middleware/authMiddleware.js";

const router = Router();

const limit = rateLimit({ windowMs: 600000, limit: 25 });
router.post(
  "/verify-email",
  rateLimit({ windowMs: 600000, limit: 6 }),
  async (req, res, next) => {
    try {
      await issueCode(req.body.email);
      res.sendStatus(204);
    } catch (e) {
      next(e);
    }
  },
);
router.post("/signup", limit, signup);
router.post("/login", limit, login);
router.post("/logout", authOptional, logout);
router.get("/me", authRequired, getCurrentUser);
router.put("/profile", authRequired, updateProfile);
router.put("/password", authRequired, updatePassword);
router.put("/change-password", authRequired, updatePassword);

export default router;
