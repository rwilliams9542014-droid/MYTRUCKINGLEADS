import { accept, verifyCode } from "../services/disclosure.js";
import { activity } from "../services/activity.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { query } from "../config/db.js";
import {
  createCheckoutSession,
  syncUserSubscriptionFromStripe,
} from "../services/stripeService.js";
import {
  validateEmail,
  validateLeadState,
  validatePassword,
  validatePhone,
  validatePlan,
  validateString,
  validateUsername,
} from "../utils/validators.js";
import {
  ValidationError,
  ConflictError,
  AuthenticationError,
} from "../middleware/errorHandler.js";
import { getTrialUsage } from "../utils/trialAccess.js";
import { getPlanAccessSummary } from "../utils/planAccess.js";
import { loadEffectiveTeamUser } from "../utils/teamAccounts.js";
import { isOwnerUser } from "../utils/ownerAccess.js";
import { clearOwnerPreviewCookie } from "../utils/ownerPreview.js";
import { isDatabaseUnavailableError } from "../utils/databaseStatus.js";
import { verifyEmergencyOwnerLogin } from "../utils/emergencyOwner.js";
import {
  attachCheckoutSessionToConsent,
  recordSubscriptionConsent,
  requireSubscriptionConsent,
} from "../services/subscriptionConsentService.js";

function effectiveSubscriptionStatus(user) {
  if (
    process.env.LOCAL_DEV_FREE_ACCESS === "true" &&
    process.env.NODE_ENV !== "production"
  ) {
    return user.subscription_status || "active";
  }

  return user.subscription_status;
}

function publicPlan(plan, subscriptionStatus) {
  const normalizedPlan = String(plan || "").toLowerCase();
  if (normalizedPlan === "trial") return "trial";
  if (
    !normalizedPlan &&
    String(subscriptionStatus || "").toLowerCase() === "trialing"
  )
    return "trial";
  return "producer-pro";
}

function publicUser(user) {
  const trialAccess = getTrialUsage(user);
  const subscriptionStatus = effectiveSubscriptionStatus(user);
  const access = getPlanAccessSummary({
    ...user,
    subscription_status: subscriptionStatus,
  });
  const ownerPreview = user.owner_preview_active
    ? {
        active: true,
        plan: publicPlan(
          user.owner_preview_plan || user.plan,
          user.owner_preview_subscription_status || subscriptionStatus,
        ),
        internalPlan: user.owner_preview_plan || user.plan,
        leadState: user.owner_preview_lead_state || null,
        subscriptionStatus:
          user.owner_preview_subscription_status || subscriptionStatus,
        savedAt: user.owner_preview_saved_at || null,
        actualPlan: publicPlan(
          user.owner_actual_plan,
          user.owner_actual_subscription_status,
        ),
        actualInternalPlan: user.owner_actual_plan || null,
        actualLeadState: user.owner_actual_lead_state || null,
        actualSubscriptionStatus: user.owner_actual_subscription_status || null,
        actualSubscriptionExpiresAt:
          user.owner_actual_subscription_expires_at || null,
      }
    : {
        active: false,
        actualPlan: publicPlan(user.plan, subscriptionStatus),
        actualInternalPlan: user.plan || null,
        actualLeadState: user.lead_state || null,
        actualSubscriptionStatus: subscriptionStatus,
        actualSubscriptionExpiresAt: user.subscription_expires_at || null,
      };

  return {
    id: user.id,
    name: user.name,
    firstName: user.first_name,
    lastName: user.last_name,
    username: user.username,
    email: user.email,
    phone: user.phone,
    businessName: user.business_name,
    leadState: user.lead_state,
    leadStates: Array.isArray(user.lead_states) ? user.lead_states : [],
    role: user.role,
    isOwner: isOwnerUser(user),
    plan: publicPlan(user.plan, subscriptionStatus),
    accountStatus: user.account_status || "active",
    frozenAt: user.frozen_at || null,
    stripe_subscription_id: user.stripe_subscription_id,
    subscription_status: subscriptionStatus,
    subscriptionStatus,
    isTeamMember: Boolean(user.is_team_member || user.team_owner_user_id),
    teamOwnerUserId: user.team_owner_user_id || null,
    teamOwnerName: user.team_owner_name || null,
    teamOwnerEmail: user.team_owner_email || null,
    teamMemberRole: user.team_member_role || null,
    subscription_expires_at: user.subscription_expires_at,
    trialEndsAt: user.trial_ends_at || user.subscription_expires_at || null,
    dailyProfileViews: user.daily_profile_views || 0,
    dailyContactViews: user.daily_contact_views || 0,
    dailySavedProspects: user.daily_saved_prospects || 0,
    monthlyExportRows: access.monthlyExportsUsed,
    monthlyExportResetAt: user.monthly_export_reset_at || null,
    monthlyExportLimit: access.monthlyExportLimit,
    monthlyExportsRemaining: access.monthlyExportRemaining,
    dailyExportRows: access.dailyExportsUsed,
    dailyExportResetAt: user.daily_export_reset_at || null,
    dailyExportLimit: access.dailyExportLimit,
    dailyExportsRemaining: access.dailyExportRemaining,
    canUseTextMessaging: access.canUseTextMessaging,
    lastUsageResetAt: user.last_usage_reset_at || null,
    trialAccess,
    access,
    ownerPreview,
  };
}

function setAuthCookie(res, token) {
  const isProduction = process.env.NODE_ENV === "production";
  res.cookie("auth_token", token, {
    httpOnly: true,
    secure: isProduction, // Only send over HTTPS in production
    sameSite: isProduction ? "none" : "lax", // Required for cross-site cookies in production
    maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    path: "/",
  });
}

function clearAuthCookie(res) {
  res.clearCookie("auth_token", { path: "/" });
}

export async function signup(req, res, next) {
  try {
    const {
      firstName,
      lastName,
      username,
      email,
      phone,
      businessName,
      billingAddressLine1,
      billingAddressLine2,
      billingCity,
      billingState,
      billingPostalCode,
      billingCountry,
      leadState,
      leadStates,
      password,
      plan,
      acceptedTerms,
      acceptedPrivacy,
      acceptedSubscriptionAgreement,
    } = req.body;

    requireSubscriptionConsent({
      acceptedTerms,
      acceptedPrivacy,
      acceptedSubscriptionAgreement,
    });

    // Validate inputs
    const validatedFirstName = validateString(firstName, "First name", 2, 80);
    const validatedLastName = validateString(lastName, "Last name", 2, 80);
    const validatedName = `${validatedFirstName} ${validatedLastName}`;
    const validatedUsername = validateUsername(username);
    if (
      isOwnerUser({
        username: validatedUsername,
        email: String(email).trim().toLowerCase(),
      })
    )
      return next(new ConflictError("Account identifier reserved"));
    const validatedEmail = validateEmail(email);
    const validatedPhone = validatePhone(phone);
    const validatedBusinessName = businessName
      ? validateString(businessName, "Business name", 2, 140)
      : null;
    const validatedBillingAddressLine1 = validateString(
      billingAddressLine1,
      "Billing address",
      3,
      180,
    );
    const validatedBillingAddressLine2 = billingAddressLine2
      ? validateString(billingAddressLine2, "Billing address line 2", 1, 120)
      : null;
    const validatedBillingCity = validateString(
      billingCity,
      "Billing city",
      2,
      100,
    );
    const validatedBillingState = validateString(
      billingState,
      "Billing state",
      2,
      80,
    );
    const validatedBillingPostalCode = validateString(
      billingPostalCode,
      "Billing ZIP/postal code",
      3,
      20,
    );
    const validatedBillingCountry = validateString(
      billingCountry || "US",
      "Billing country",
      2,
      80,
    );
    const validatedPassword = validatePassword(password);
    const validatedPlan = validatePlan(plan || "pro");
    const submittedLeadStates = Array.isArray(leadStates)
      ? leadStates
      : leadState
        ? [leadState]
        : [];
    const validatedLeadStates = Array.from(
      new Set(submittedLeadStates.map((state) => validateLeadState(state))),
    );
    const maxStates = 50;
    if (!validatedLeadStates.length) {
      return next(new ValidationError("Select at least one lead state."));
    }
    if (validatedLeadStates.length > maxStates) {
      return next(
        new ValidationError(`Select ${maxStates} or fewer lead states.`),
      );
    }
    const validatedLeadState = validatedLeadStates[0];

    // Check if email or username exists
    const existing = await query(
      "SELECT id, email, username, password_hash, account_status, subscription_status, lead_states, stripe_subscription_id FROM users WHERE email = $1 OR lower(username) = $2",
      [validatedEmail, validatedUsername],
    );
    const pending = existing.rows.find(
      (u) =>
        u.email === validatedEmail &&
        u.username === validatedUsername &&
        u.account_status === "pending_checkout" &&
        u.subscription_status === "incomplete" &&
        !u.stripe_subscription_id,
    );
    const resume =
      pending &&
      (await bcrypt.compare(validatedPassword, pending.password_hash));
    if (
      resume &&
      JSON.stringify([...pending.lead_states].sort()) !==
        JSON.stringify([...validatedLeadStates].sort())
    )
      return next(
        new ValidationError(
          "Resume with the same lead states or contact billing support.",
        ),
      );
    if (!resume && existing.rows.length > 0) {
      const matchedEmail = existing.rows.some(
        (user) => user.email === validatedEmail,
      );
      const matchedUsername = existing.rows.some(
        (user) =>
          String(user.username || "").toLowerCase() === validatedUsername,
      );
      if (matchedUsername)
        return next(new ConflictError("Username already in use"));
      if (matchedEmail) return next(new ConflictError("Email already in use"));
      return next(new ConflictError("Account already exists"));
    }

    // Bind consent before creating or resuming an incomplete registration.
    await accept(req, {
      ...req.body,
      plan: validatedPlan,
      billingCycle: "monthly",
      leadStates: validatedLeadStates,
      additionalStates: validatedLeadStates.length - 1,
      additionalUsers: 0,
    });
    await verifyCode(validatedEmail, req.body.verificationCode);
    const hash = await bcrypt.hash(validatedPassword, 12);

    // Create user
    const result = resume
      ? { rows: [pending] }
      : await query(
          `INSERT INTO users (
         name, first_name, last_name, username, email, phone, business_name,
         billing_address_line1, billing_address_line2, billing_city, billing_state,
         billing_postal_code, billing_country, password_hash, plan,
         lead_state, lead_states, subscription_status, subscription_expires_at,
         trial_ends_at, daily_profile_views, daily_contact_views,
         daily_saved_prospects, last_usage_reset_at,
         monthly_export_rows, monthly_export_reset_at, daily_export_rows, daily_export_reset_at,
         account_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'incomplete', NULL, NULL, 0, 0, 0, NOW(), 0, NOW(), 0, NOW(), 'pending_checkout')
       RETURNING id, name, first_name, last_name, username, email, phone, business_name, lead_state, lead_states, role, plan, subscription_status, subscription_expires_at,
                 trial_ends_at, daily_profile_views, daily_contact_views, daily_saved_prospects, last_usage_reset_at,
                 monthly_export_rows, monthly_export_reset_at, daily_export_rows, daily_export_reset_at, created_at`,
          [
            validatedName,
            validatedFirstName,
            validatedLastName,
            validatedUsername,
            validatedEmail,
            validatedPhone,
            validatedBusinessName,
            validatedBillingAddressLine1,
            validatedBillingAddressLine2,
            validatedBillingCity,
            validatedBillingState,
            validatedBillingPostalCode,
            validatedBillingCountry,
            hash,
            validatedPlan,
            validatedLeadState,
            validatedLeadStates,
          ],
        );

    const user = result.rows[0];
    await query("UPDATE users SET billing_verified_at=now() WHERE id=$1", [
      user.id,
    ]);
    if (!resume)
      await activity(
        req,
        "registration",
        {
          name: validatedName,
          email: validatedEmail,
          business: validatedBusinessName,
          phone: validatedPhone,
          verified: true,
          selection: req.proof.selection,
          campaign: String(req.body.campaign || "").match(
            /^[a-z0-9_-]{1,80}$/i,
          )?.[0],
        },
        user,
      );
    await activity(req, "email.verified", {}, user);
    const consentRecord = await recordSubscriptionConsent({
      userId: user.id,
      email: validatedEmail,
      plan: validatedPlan,
      billingCycle: "monthly",
      consent: {
        acceptedTerms,
        acceptedPrivacy,
        acceptedSubscriptionAgreement,
      },
      req,
    });
    const checkoutSession = await createCheckoutSession({
      plan: validatedPlan,
      customerEmail: validatedEmail,
      userId: user.id,
      billingCycle: "monthly",
      additionalStates: Math.max(validatedLeadStates.length - 1, 0),
      additionalUsers: 0,
      consentRecord,
    });
    if (!checkoutSession.resumed)
      await attachCheckoutSessionToConsent(
        consentRecord.id,
        checkoutSession.id,
      );
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, {
      expiresIn: "7d",
    });

    // Keep a temporary auth cookie for the Stripe return, but do not expose a
    // signed-in user until Stripe confirms the checkout/subscription.
    setAuthCookie(res, token);

    res.status(201).json({
      checkoutUrl: checkoutSession.url,
      checkoutSessionId: checkoutSession.id,
    });
  } catch (err) {
    next(err);
  }
}

export async function login(req, res, next) {
  try {
    const { email, username, login, identifier, password } = req.body;
    const loginValue = String(
      username || login || identifier || email || "",
    ).trim();

    // Validate inputs
    if (!loginValue) {
      return next(new ValidationError("Username or email is required"));
    }
    if (!password || typeof password !== "string") {
      return next(new ValidationError("Password is required"));
    }

    // Find user
    const isEmailLogin = loginValue.includes("@");
    const loginLookup = isEmailLogin
      ? validateEmail(loginValue)
      : validateUsername(loginValue);
    let result;
    try {
      result = await query(
        `SELECT id, name, first_name, last_name, username, email, phone, business_name, lead_state, lead_states, role, password_hash,
                plan, stripe_subscription_id, subscription_status, subscription_expires_at,
                account_status, frozen_at, frozen_by, frozen_reason,
                trial_ends_at, daily_profile_views, daily_contact_views, daily_saved_prospects, last_usage_reset_at,
                monthly_export_rows, monthly_export_reset_at, daily_export_rows, daily_export_reset_at,
                team_owner_user_id, team_member_role
         FROM users
         WHERE ${isEmailLogin ? "email = $1" : "lower(username) = $1"}`,
        [loginLookup],
      );
    } catch (err) {
      if (!isDatabaseUnavailableError(err)) throw err;
      const emergencyUser = await verifyEmergencyOwnerLogin(
        loginValue,
        password,
      );
      if (!emergencyUser) {
        return res.status(503).json({
          error:
            "Database is temporarily unavailable. Owner emergency login is not configured.",
        });
      }
      const token = jwt.sign(
        { sub: "owner-emergency", emergencyOwner: true },
        process.env.JWT_SECRET,
        {
          expiresIn: "12h",
        },
      );
      setAuthCookie(res, token);
      return res.json({
        user: publicUser(emergencyUser),
        emergencyMode: true,
      });
    }

    if (result.rows.length === 0) {
      return next(new AuthenticationError("Invalid username or password"));
    }

    const user = result.rows[0];
    if (String(user.account_status || "").toLowerCase() === "frozen") {
      return next(
        new AuthenticationError(
          "Your account is currently frozen. Please contact support.",
        ),
      );
    }
    if (
      !["active", "trialing"].includes(
        String(user.subscription_status || "").toLowerCase(),
      )
    ) {
      await syncUserSubscriptionFromStripe(user.id).catch(() => null);
      const refreshed = await query(
        `SELECT id, subscription_status FROM users WHERE id = $1`,
        [user.id],
      );
      const refreshedStatus = String(
        refreshed.rows[0]?.subscription_status ||
          user.subscription_status ||
          "",
      ).toLowerCase();
      if (!["active", "trialing"].includes(refreshedStatus)) {
        return next(
          new AuthenticationError(
            "Complete Stripe checkout before signing in.",
          ),
        );
      }
    }

    // Verify password
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return next(new AuthenticationError("Invalid username or password"));
    }

    // Generate token
    const token = jwt.sign({ sub: user.id }, process.env.JWT_SECRET, {
      expiresIn: "7d",
    });

    // Set httpOnly cookie
    setAuthCookie(res, token);

    const effectiveUser = await loadEffectiveTeamUser(user);

    req.user = effectiveUser;
    res.json({
      user: publicUser(effectiveUser),
    });
  } catch (err) {
    next(err);
  }
}

export async function logout(req, res) {
  clearAuthCookie(res);
  clearOwnerPreviewCookie(res);
  res.json({ message: "Logged out successfully" });
}

export async function getCurrentUser(req, res, next) {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    if (req.user.id === "owner-emergency") {
      return res.json({
        user: publicUser(req.user),
        emergencyMode: true,
      });
    }

    const currentStatus = String(
      req.user.subscription_status || "",
    ).toLowerCase();
    if (!["active", "trialing"].includes(currentStatus)) {
      await syncUserSubscriptionFromStripe(
        req.user.team_owner_user_id || req.user.id,
      );
    }

    const userResult = await query(
      `SELECT id, name, first_name, last_name, username, email, phone, business_name, lead_state, lead_states, role, plan, stripe_subscription_id, subscription_status, subscription_expires_at,
              account_status, frozen_at, frozen_by, frozen_reason,
              trial_ends_at, daily_profile_views, daily_contact_views, daily_saved_prospects, last_usage_reset_at,
              monthly_export_rows, monthly_export_reset_at, daily_export_rows, daily_export_reset_at,
              team_owner_user_id, team_member_role
       FROM users
       WHERE id = $1`,
      [req.user.id],
    );

    if (userResult.rows.length === 0) {
      return res.status(404).json({ error: "User not found" });
    }

    const syncedStatus = String(
      userResult.rows[0].subscription_status || "",
    ).toLowerCase();
    if (!["active", "trialing"].includes(syncedStatus)) {
      clearAuthCookie(res);
      return res
        .status(401)
        .json({
          error: "Complete Stripe checkout before accessing your account.",
        });
    }

    const effectiveUser = await loadEffectiveTeamUser(userResult.rows[0]);
    const responseUser = req.user?.owner_preview_active
      ? {
          ...effectiveUser,
          plan: req.user.plan,
          lead_state: req.user.lead_state,
          lead_states: req.user.lead_states,
          subscription_status: req.user.subscription_status,
          subscription_expires_at: req.user.subscription_expires_at,
          trial_ends_at: req.user.trial_ends_at,
          owner_preview_active: req.user.owner_preview_active,
          owner_preview_plan: req.user.owner_preview_plan,
          owner_preview_lead_state: req.user.owner_preview_lead_state,
          owner_preview_subscription_status:
            req.user.owner_preview_subscription_status,
          owner_preview_saved_at: req.user.owner_preview_saved_at,
          owner_actual_plan: req.user.owner_actual_plan,
          owner_actual_lead_state: req.user.owner_actual_lead_state,
          owner_actual_subscription_status:
            req.user.owner_actual_subscription_status,
          owner_actual_subscription_expires_at:
            req.user.owner_actual_subscription_expires_at,
        }
      : effectiveUser;
    res.json({ user: publicUser(responseUser) });
  } catch (err) {
    next(err);
  }
}

export async function updateProfile(req, res, next) {
  try {
    if (!req.user) {
      return next(new AuthenticationError("Not authenticated"));
    }

    const name = req.body?.name
      ? validateString(req.body.name, "Full name", 2, 160)
      : null;
    const businessName =
      req.body?.businessName || req.body?.business_name
        ? validateString(
            req.body.businessName || req.body.business_name,
            "Agency name",
            2,
            140,
          )
        : null;
    const phone = req.body?.phone ? validatePhone(req.body.phone) : null;
    const leadState =
      req.body?.leadState || req.body?.lead_state
        ? validateLeadState(req.body.leadState || req.body.lead_state)
        : null;

    const updates = [];
    const values = [];

    if (name !== null) {
      values.push(name);
      updates.push(`name = $${values.length}`);
      const [firstName = "", ...lastParts] = name.split(/\s+/);
      values.push(firstName || null);
      updates.push(`first_name = $${values.length}`);
      values.push(lastParts.join(" ") || null);
      updates.push(`last_name = $${values.length}`);
    }

    if (businessName !== null) {
      values.push(businessName);
      updates.push(`business_name = $${values.length}`);
    }

    if (phone !== null) {
      values.push(phone);
      updates.push(`phone = $${values.length}`);
    }

    if (leadState !== null) {
      values.push(leadState);
      updates.push(`lead_state = $${values.length}`);
      values.push([leadState]);
      updates.push(`lead_states = $${values.length}`);
    }

    if (!updates.length) {
      return res.status(400).json({ error: "No profile updates provided." });
    }

    values.push(req.user.id);
    const result = await query(
      `UPDATE users
       SET ${updates.join(", ")},
           updated_at = NOW()
       WHERE id = $${values.length}
       RETURNING id, name, first_name, last_name, username, email, phone, business_name, lead_state, lead_states, role, plan, stripe_subscription_id, subscription_status, subscription_expires_at,
                 account_status, frozen_at, frozen_by, frozen_reason,
                 trial_ends_at, daily_profile_views, daily_contact_views, daily_saved_prospects, last_usage_reset_at,
                 monthly_export_rows, monthly_export_reset_at, daily_export_rows, daily_export_reset_at,
                 team_owner_user_id, team_member_role`,
      values,
    );

    const effectiveUser = await loadEffectiveTeamUser(result.rows[0]);
    res.json({ user: publicUser(effectiveUser) });
  } catch (err) {
    next(err);
  }
}

export async function updatePassword(req, res, next) {
  try {
    if (!req.user) {
      return next(new AuthenticationError("Not authenticated"));
    }

    const currentPassword = String(
      req.body?.currentPassword || req.body?.current_password || "",
    );
    const newPassword = validatePassword(
      req.body?.newPassword || req.body?.new_password,
    );

    if (!currentPassword) {
      return next(new ValidationError("Current password is required"));
    }

    const result = await query(
      "SELECT id, password_hash FROM users WHERE id = $1",
      [req.user.id],
    );

    const user = result.rows[0];
    if (!user) {
      return next(new AuthenticationError("Not authenticated"));
    }

    const matches = await bcrypt.compare(currentPassword, user.password_hash);
    if (!matches) {
      return next(new AuthenticationError("Current password is incorrect"));
    }

    const hash = await bcrypt.hash(newPassword, 12);
    await query("UPDATE users SET password_hash = $1 WHERE id = $2", [
      hash,
      req.user.id,
    ]);

    res.json({ success: true, message: "Password updated successfully." });
  } catch (err) {
    next(err);
  }
}
