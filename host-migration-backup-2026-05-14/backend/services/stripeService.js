import { valid, cancellationTerms } from "./billingGuards.js";
import { disclosure, selection, saveQuote } from "./disclosure.js";
import { getSubscriptionConsentTerms } from "./subscriptionConsentService.js";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import Stripe from "stripe";
import { query } from "../config/db.js";
import { persist, reconcileLinks } from "./ledger.js";
import { drain } from "./notices.js";
import { PLAN_DETAILS, normalizePlan } from "../utils/planAccess.js";
import {
  attachStripeIdsToConsent,
  consentMetadata,
} from "./subscriptionConsentService.js";

export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const PRICE_IDS = {
  monthly: {
    pro:
      process.env.STRIPE_PRICE_PRODUCER_PRO_MONTHLY ||
      process.env.STRIPE_PRICE_PRO_MONTHLY ||
      process.env.STRIPE_PRICE_PRO ||
      process.env.STRIPE_PRICE_STATE_PROSPECTING ||
      "price_1TjmGEBnjyIb4922bRdHbYyE",
  },
  annual: {
    pro:
      process.env.STRIPE_PRICE_PRODUCER_PRO_ANNUAL ||
      process.env.STRIPE_PRICE_PRO_ANNUAL ||
      "price_producer_pro_149990",
  },
};

const ADD_ON_PRICE_IDS = {
  additionalState:
    process.env.STRIPE_PRICE_ADDITIONAL_STATE_MONTHLY ||
    process.env.STRIPE_PRICE_ADDITIONAL_STATE ||
    "price_1TjmHyBnjyIb4922OR209gG3",
  additionalUser:
    process.env.STRIPE_PRICE_ADDITIONAL_USER_MONTHLY ||
    process.env.STRIPE_PRICE_ADDITIONAL_USER ||
    "price_1TjmIQBnjyIb4922R35OllOb",
};

async function recordWebhookEvent(event, status, message = null) {
  await query(
    `INSERT INTO stripe_webhook_events (id, type, livemode, status, message, processed_at, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), TO_TIMESTAMP($6))
     ON CONFLICT (id)
     DO UPDATE SET
       status = EXCLUDED.status,
       message = EXCLUDED.message,
       processed_at = NOW()`,
    [
      event.id,
      event.type,
      Boolean(event.livemode),
      status,
      message ? String(message).slice(0, 500) : null,
      event.created || Math.floor(Date.now() / 1000),
    ],
  );
}

function normalizeBillingCycle(value) {
  return String(value || "monthly").toLowerCase() === "annual"
    ? "annual"
    : "monthly";
}

function getSubscriptionPeriodEnd(subscription) {
  const periodEnd =
    subscription.current_period_end ||
    subscription.items?.data?.[0]?.current_period_end ||
    subscription.trial_end ||
    subscription.cancel_at;

  return periodEnd ? new Date(periodEnd * 1000).toISOString() : null;
}

function normalizeStripeEmail(value) {
  const email = String(value || "")
    .trim()
    .toLowerCase();
  return email && email.includes("@") ? email : null;
}

function fallbackNameFromEmail(email) {
  const localPart = String(email || "").split("@")[0] || "Customer";
  return (
    localPart
      .replace(/[._-]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\b\w/g, (char) => char.toUpperCase()) || "Customer"
  );
}

function shouldBackfillLocalUser(subscriptionStatus) {
  return ["trialing", "active", "past_due", "incomplete"].includes(
    String(subscriptionStatus || "").toLowerCase(),
  );
}

async function resolveStripeCustomer(customerReference) {
  if (!customerReference) return null;
  if (typeof customerReference !== "string") return customerReference;

  try {
    const customer = await stripe.customers.retrieve(customerReference);
    return customer?.deleted ? null : customer;
  } catch (err) {
    console.warn(
      `Stripe customer lookup skipped for ${customerReference}:`,
      err.message,
    );
    return null;
  }
}

async function syncUsersIdSequence() {
  await query(
    `SELECT setval(
      pg_get_serial_sequence('users', 'id'),
      COALESCE((SELECT MAX(id) FROM users), 1),
      true
    )`,
  );
}

async function ensureLocalUserForSubscription(
  subscription,
  fallbackUserId = null,
) {
  const metadataUserId = Number.parseInt(
    subscription.metadata?.userId || fallbackUserId,
    10,
  );
  const preferredUserId = Number.isFinite(metadataUserId)
    ? metadataUserId
    : null;
  const customer = await resolveStripeCustomer(subscription.customer);
  const stripeCustomerId =
    customer?.id ||
    (typeof subscription.customer === "string" ? subscription.customer : null);
  const email =
    normalizeStripeEmail(customer?.email) ||
    normalizeStripeEmail(subscription.metadata?.customerEmail);
  const name =
    String(customer?.name || "").trim() || fallbackNameFromEmail(email);
  const phone = String(customer?.phone || "").trim() || null;
  const plan = getPlanFromPriceId(subscription.items?.data?.[0]?.price?.id);
  const subscriptionStatus = subscription.status || null;
  const expiresAt = getSubscriptionPeriodEnd(subscription);

  if (preferredUserId) {
    const byId = await query(
      `SELECT id, name, email, phone, stripe_customer_id, stripe_subscription_id
       FROM users
       WHERE id = $1`,
      [preferredUserId],
    );
    if (byId.rows.length > 0) {
      const updated = await query(
        `UPDATE users
         SET name = COALESCE(NULLIF(name, ''), $1),
             phone = COALESCE(phone, $2),
             stripe_customer_id = COALESCE($3, stripe_customer_id),
             stripe_subscription_id = COALESCE($4, stripe_subscription_id),
             plan = $5,
             subscription_status = $6,
             subscription_expires_at = $7,
             account_status = CASE WHEN lower(COALESCE($6, '')) IN ('active', 'trialing') THEN 'active' ELSE account_status END,
             updated_at = NOW()
         WHERE id = $8
         RETURNING id, email, plan, subscription_status`,
        [
          name,
          phone,
          stripeCustomerId,
          subscription.id,
          plan,
          subscriptionStatus,
          expiresAt,
          preferredUserId,
        ],
      );
      return updated.rows[0] || byId.rows[0];
    }
  }

  if (stripeCustomerId) {
    const byStripeCustomer = await query(
      `SELECT id, name, email, phone, stripe_customer_id, stripe_subscription_id
       FROM users
       WHERE stripe_customer_id = $1
       LIMIT 1`,
      [stripeCustomerId],
    );
    if (byStripeCustomer.rows.length > 0) {
      const existingUser = byStripeCustomer.rows[0];
      const updated = await query(
        `UPDATE users
         SET name = COALESCE(NULLIF(name, ''), $1),
             phone = COALESCE(phone, $2),
             stripe_subscription_id = COALESCE($3, stripe_subscription_id),
             plan = $4,
             subscription_status = $5,
             subscription_expires_at = $6,
             account_status = CASE WHEN lower(COALESCE($5, '')) IN ('active', 'trialing') THEN 'active' ELSE account_status END,
             updated_at = NOW()
         WHERE id = $7
         RETURNING id, email, plan, subscription_status`,
        [
          name,
          phone,
          subscription.id,
          plan,
          subscriptionStatus,
          expiresAt,
          existingUser.id,
        ],
      );
      return updated.rows[0] || existingUser;
    }
  }

  if (!email) {
    console.warn(
      `Unable to backfill local user for subscription ${subscription.id}: missing email`,
    );
    return null;
  }

  const byEmail = await query(
    `SELECT id, name, email, phone, stripe_customer_id, stripe_subscription_id
     FROM users
     WHERE lower(email) = $1
     LIMIT 1`,
    [email],
  );
  if (byEmail.rows.length > 0) {
    const existingUser = byEmail.rows[0];
    const updated = await query(
      `UPDATE users
       SET name = COALESCE(NULLIF(name, ''), $1),
           phone = COALESCE(phone, $2),
           stripe_customer_id = COALESCE($3, stripe_customer_id),
           stripe_subscription_id = COALESCE($4, stripe_subscription_id),
           plan = $5,
           subscription_status = $6,
           subscription_expires_at = $7,
           account_status = CASE WHEN lower(COALESCE($6, '')) IN ('active', 'trialing') THEN 'active' ELSE account_status END,
           updated_at = NOW()
       WHERE id = $8
       RETURNING id, email, plan, subscription_status`,
      [
        name,
        phone,
        stripeCustomerId,
        subscription.id,
        plan,
        subscriptionStatus,
        expiresAt,
        existingUser.id,
      ],
    );
    return updated.rows[0] || existingUser;
  }

  const passwordHash = await bcrypt.hash(
    `stripe-recovered-${crypto.randomBytes(24).toString("hex")}`,
    12,
  );
  const createdAt = subscription.created
    ? new Date(subscription.created * 1000).toISOString()
    : null;

  let inserted;
  if (preferredUserId) {
    inserted = await query(
      `INSERT INTO users (
         id, name, email, phone, password_hash, plan,
         stripe_customer_id, stripe_subscription_id, subscription_status,
         subscription_expires_at, role, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'user', COALESCE($11::timestamptz, NOW()), NOW())
       RETURNING id, email, plan, subscription_status`,
      [
        preferredUserId,
        name,
        email,
        phone,
        passwordHash,
        plan,
        stripeCustomerId,
        subscription.id,
        subscriptionStatus,
        expiresAt,
        createdAt,
      ],
    );
    await syncUsersIdSequence();
  } else {
    inserted = await query(
      `INSERT INTO users (
         name, email, phone, password_hash, plan,
         stripe_customer_id, stripe_subscription_id, subscription_status,
         subscription_expires_at, role, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'user', COALESCE($10::timestamptz, NOW()), NOW())
       RETURNING id, email, plan, subscription_status`,
      [
        name,
        email,
        phone,
        passwordHash,
        plan,
        stripeCustomerId,
        subscription.id,
        subscriptionStatus,
        expiresAt,
        createdAt,
      ],
    );
  }

  return inserted.rows[0] || null;
}

export async function quoteCheckout(input) {
  const chosen = selection(input);
  const terms = getSubscriptionConsentTerms(chosen.plan, chosen.cycle);
  const prices = [
    [PRICE_IDS[chosen.cycle][terms.planId], 1],
    [ADD_ON_PRICE_IDS.additionalState, chosen.additionalStates],
    [ADD_ON_PRICE_IDS.additionalUser, chosen.additionalUsers],
  ];
  const items = await Promise.all(
    prices
      .filter(([, n]) => n)
      .map(async ([id, quantity]) => {
        const p = await stripe.prices.retrieve(id);
        if (
          !p.active ||
          p.currency !== "usd" ||
          !Number.isInteger(p.unit_amount) ||
          p.recurring?.interval !==
            (chosen.cycle === "annual" ? "year" : "month") ||
          p.recurring.interval_count !== 1
        )
          throw Object.assign(new Error("Price unavailable"), {
            statusCode: 400,
          });
        return { id, quantity, unit: p.unit_amount };
      }),
  );
  return saveQuote(disclosure(chosen, terms, items));
}

export async function createCheckoutSession({
  plan,
  customerEmail,
  userId,
  billingCycle,
  additionalStates = 0,
  additionalUsers = 0,
  consentRecord,
}) {
  plan = normalizePlan(plan);
  const cycle = normalizeBillingCycle(billingCycle);
  const priceId = PRICE_IDS[cycle]?.[plan];
  const extraStateCount = Math.max(
    Number.parseInt(additionalStates, 10) || 0,
    0,
  );
  const extraUserCount = Math.max(Number.parseInt(additionalUsers, 10) || 0, 0);

  if (!plan || !priceId) {
    const error = new Error("Invalid plan");
    error.statusCode = 400;
    throw error;
  }

  if (!customerEmail || !customerEmail.includes("@")) {
    const error = new Error("Invalid email");
    error.statusCode = 400;
    throw error;
  }

  if (!userId) {
    const error = new Error("User ID required");
    error.statusCode = 400;
    throw error;
  }

  if (!consentRecord?.id) {
    const error = new Error("Subscription agreement acceptance is required.");
    error.statusCode = 400;
    throw error;
  }

  if (extraStateCount > 0 && !ADD_ON_PRICE_IDS.additionalState) {
    const error = new Error("Stripe additional-state price is not configured.");
    error.statusCode = 503;
    throw error;
  }

  if (extraUserCount > 0 && !ADD_ON_PRICE_IDS.additionalUser) {
    const error = new Error("Stripe additional-user price is not configured.");
    error.statusCode = 503;
    throw error;
  }

  const lineItems = [
    {
      price: priceId,
      quantity: 1,
    },
  ];

  if (extraStateCount > 0) {
    lineItems.push({
      price: ADD_ON_PRICE_IDS.additionalState,
      quantity: extraStateCount,
    });
  }

  if (extraUserCount > 0) {
    lineItems.push({
      price: ADD_ON_PRICE_IDS.additionalUser,
      quantity: extraUserCount,
    });
  }

  const proof = consentRecord.proof;
  if (
    !proof ||
    JSON.stringify(lineItems) !==
      JSON.stringify(
        proof.items.map((i) => ({ price: i.id, quantity: i.quantity })),
      )
  )
    throw new Error("Quote mismatch");
  const user = (
    await query(
      "SELECT stripe_customer_id,stripe_subscription_id,subscription_status FROM users WHERE id=$1",
      [userId],
    )
  ).rows[0];
  if (
    !user ||
    user.stripe_subscription_id ||
    ["active", "trialing"].includes(user.subscription_status)
  )
    throw Object.assign(
      new Error("Manage your current subscription in Settings"),
      { statusCode: 409 },
    );
  if (user.stripe_customer_id) {
    const active = await stripe.subscriptions.list({
      customer: user.stripe_customer_id,
      status: "all",
      limit: 100,
    });
    if (
      active.data.some(
        (s) => !["canceled", "incomplete_expired"].includes(s.status),
      )
    )
      throw Object.assign(
        new Error("Subscription already exists. Manage billing in Settings."),
        { statusCode: 409 },
      );
  }
  const previous = (
    await query("SELECT * FROM billing_sessions WHERE account=$1", [userId])
  ).rows[0];
  if (previous?.session) {
    const prior = await stripe.checkout.sessions.retrieve(previous.session);
    if (prior.status === "open") {
      const old = (
        await query(
          "SELECT proof FROM subscription_consents WHERE user_id=$1 AND checkout_session_id=$2 ORDER BY id LIMIT 1",
          [userId, prior.id],
        )
      ).rows[0]?.proof;
      if (
        old &&
        JSON.stringify(old.selection) === JSON.stringify(proof.selection) &&
        JSON.stringify(old.items) === JSON.stringify(proof.items) &&
        JSON.stringify(old.versions) === JSON.stringify(proof.versions)
      ) {
        return { ...prior, resumed: true };
      }
      throw Object.assign(
        new Error(
          "Previous checkout still open. Complete it or retry after " +
            new Date(prior.expires_at * 1000).toISOString(),
        ),
        { statusCode: 409 },
      );
    }
    if (prior.status !== "expired")
      throw Object.assign(
        new Error("Checkout complete. Sign in or manage billing in Settings."),
        { statusCode: 409 },
      );
    await query(
      "DELETE FROM billing_sessions WHERE account=$1 AND session=$2",
      [userId, previous.session],
    );
  }
  const lock = await query(
    "INSERT INTO billing_sessions VALUES($1,$2,null,now()+interval '32 minutes') ON CONFLICT(account) DO UPDATE SET quote=$2,session=null,expires=excluded.expires WHERE billing_sessions.expires<now() RETURNING account",
    [userId, proof.quoteId],
  );
  if (!lock.rowCount)
    throw Object.assign(new Error("Checkout already started"), {
      statusCode: 409,
    });
  const metadata = {
    userId: userId.toString(),
    planId: plan,
    plan,
    billingCycle: cycle,
    additionalStates: String(extraStateCount),
    additionalUsers: String(extraUserCount),
    ...consentMetadata(consentRecord),
  };

  try {
    const session = await stripe.checkout.sessions.create(
      {
        expires_at: Math.floor(Date.now() / 1000) + 1860,
        mode: "subscription",
        line_items: lineItems,
        ...(user.stripe_customer_id
          ? { customer: user.stripe_customer_id }
          : { customer_email: customerEmail }),
        payment_method_collection: "always",
        client_reference_id: userId.toString(),
        success_url: `${process.env.FRONTEND_URL}/user-dashboard.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.FRONTEND_URL}/pricing.html?plan=${plan}&billing=${cycle}&checkout=cancelled`,
        metadata,
        subscription_data: {
          trial_period_days: PLAN_DETAILS[plan]?.trialDays || 3,
          trial_settings: {
            end_behavior: {
              missing_payment_method: "cancel",
            },
          },
          metadata,
        },
      },
      { idempotencyKey: "checkout-" + proof.quoteId },
    );
    await query("UPDATE billing_sessions SET session=$2 WHERE account=$1", [
      userId,
      session.id,
    ]);
    return session;
  } catch (err) {
    console.error("Stripe checkout error:", err.message);
    const error = new Error("Failed to create checkout session");
    error.statusCode = 500;
    throw error;
  }
}

export async function createBillingPortalSessionForUser(userId, returnUrl) {
  const userResult = await query(
    `SELECT id, email, stripe_customer_id
     FROM users
     WHERE id = $1`,
    [userId],
  );

  const user = userResult.rows[0];
  if (!user) {
    const error = new Error("User not found");
    error.statusCode = 404;
    throw error;
  }

  if (!user.stripe_customer_id) {
    const error = new Error(
      "Billing portal is not configured yet. Please contact support to cancel.",
    );
    error.statusCode = 503;
    throw error;
  }

  try {
    return await stripe.billingPortal.sessions.create({
      customer: user.stripe_customer_id,
      return_url: returnUrl || `${process.env.FRONTEND_URL || ""}/settings`,
    });
  } catch (err) {
    console.warn("Stripe billing portal session failed:", err.message);
    const error = new Error(
      "Billing portal is not configured yet. Please contact support to cancel.",
    );
    error.statusCode = 503;
    throw error;
  }
}

export async function getSessionDetails(sessionId) {
  try {
    return await stripe.checkout.sessions.retrieve(sessionId);
  } catch (err) {
    console.error("Stripe session retrieval error:", err.message);
    const error = new Error("Failed to retrieve session");
    error.statusCode = 500;
    throw error;
  }
}

export async function syncCheckoutSession(sessionId, userId = null) {
  if (!sessionId) {
    const error = new Error("sessionId is required");
    error.statusCode = 400;
    throw error;
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    const sessionUserId =
      session.client_reference_id || session.metadata?.userId;

    if (userId && String(sessionUserId) !== String(userId)) {
      const error = new Error("Checkout session does not belong to this user");
      error.statusCode = 403;
      throw error;
    }

    if (session.subscription) {
      const subscription = await stripe.subscriptions.retrieve(
        session.subscription,
      );
      await handleSubscriptionEvent(subscription, sessionUserId || userId);
    }

    return session;
  } catch (err) {
    if (err.statusCode) throw err;
    console.error("Stripe checkout sync error:", err.message);
    const error = new Error("Failed to sync checkout session");
    error.statusCode = 500;
    throw error;
  }
}

export async function syncUserSubscriptionFromStripe(userId) {
  if (!userId) return null;

  const userResult = await query(
    `SELECT id, email, plan, lead_state, subscription_status, stripe_subscription_id
     FROM users
     WHERE id = $1`,
    [userId],
  );

  if (userResult.rows.length === 0) return null;

  const user = userResult.rows[0];
  const currentStatus = String(user.subscription_status || "").toLowerCase();
  if (
    ["active", "trialing"].includes(currentStatus) &&
    user.stripe_subscription_id
  ) {
    return user;
  }

  try {
    if (user.stripe_subscription_id) {
      const subscription = await stripe.subscriptions.retrieve(
        user.stripe_subscription_id,
      );
      await handleSubscriptionEvent(subscription, userId);
      return getSyncedUser(userId);
    }

    if (!user.email) return user;

    const customers = await stripe.customers.list({
      email: user.email,
      limit: 10,
    });

    for (const customer of customers.data) {
      const subscriptions = await stripe.subscriptions.list({
        customer: customer.id,
        status: "all",
        limit: 10,
      });

      const subscription = subscriptions.data.find((item) =>
        ["trialing", "active", "past_due", "incomplete"].includes(item.status),
      );

      if (subscription) {
        await handleSubscriptionEvent(subscription, userId);
        return getSyncedUser(userId);
      }
    }

    return user;
  } catch (err) {
    console.warn(
      `Stripe subscription sync skipped for user ${userId}:`,
      err.message,
    );
    return user;
  }
}

export async function cancelSubscriptionForUser(userId, review = null) {
  if (!userId) {
    const error = new Error("User ID required");
    error.statusCode = 400;
    throw error;
  }

  const userResult = await query(
    `SELECT id, plan, subscription_status, stripe_customer_id, stripe_subscription_id
     FROM users
     WHERE id = $1`,
    [userId],
  );

  if (userResult.rows.length === 0) {
    const error = new Error("User not found");
    error.statusCode = 404;
    throw error;
  }

  const user = userResult.rows[0];
  const subscriptionId = user.stripe_subscription_id;

  if (review && !subscriptionId)
    throw Object.assign(
      Error("Subscription changed. Refresh billing details."),
      { statusCode: 409 },
    );
  if (!subscriptionId) {
    await updateUserPlan(userId, "basic", null, "canceled", null);
    return {
      status: "canceled",
      effectiveImmediately: true,
      message:
        "No active Stripe subscription was found. Account access has been canceled.",
    };
  }

  try {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (review) {
      const { resource } = cancellationTerms(subscription);
      if (
        !user.stripe_customer_id ||
        subscription.customer !== user.stripe_customer_id ||
        !resource ||
        !valid(review.confirmation, "cancel", userId, resource)
      ) {
        throw Object.assign(
          Error(
            "Billing details changed or confirmation expired. Please review again.",
          ),
          { statusCode: 409 },
        );
      }
    }
    const isTrialing = subscription.status === "trialing";
    const shouldCancelImmediately =
      isTrialing ||
      ["incomplete", "past_due", "unpaid"].includes(subscription.status);

    if (shouldCancelImmediately) {
      await stripe.subscriptions.cancel(subscriptionId, {
        invoice_now: false,
        prorate: false,
      });
      await updateUserPlan(userId, "basic", null, "canceled", null);

      return {
        status: "canceled",
        effectiveImmediately: true,
        message: isTrialing
          ? "Your trial was canceled before billing started. You will not be charged."
          : "Your subscription was canceled immediately.",
      };
    }

    const updatedSubscription = await stripe.subscriptions.update(
      subscriptionId,
      {
        cancel_at_period_end: true,
        proration_behavior: "none",
      },
    );
    const expiresAt = getSubscriptionPeriodEnd(updatedSubscription);

    await updateUserPlan(
      userId,
      getPlanFromPriceId(updatedSubscription.items.data[0].price.id),
      subscriptionId,
      updatedSubscription.status,
      expiresAt,
    );

    return {
      status: updatedSubscription.status,
      effectiveImmediately: false,
      cancelAtPeriodEnd: updatedSubscription.cancel_at_period_end,
      accessEndsAt: expiresAt,
      message:
        "Your subscription will end at the close of the current paid billing period. You will not be charged again.",
    };
  } catch (err) {
    if (review && (err.statusCode === 409 || err.code === "resource_missing"))
      throw err;
    if (
      err.type === "StripeInvalidRequestError" &&
      err.code === "resource_missing"
    ) {
      await updateUserPlan(userId, "basic", null, "canceled", null);
      return {
        status: "canceled",
        effectiveImmediately: true,
        message:
          "The Stripe subscription no longer exists. Account access has been canceled.",
      };
    }

    console.error(`Stripe cancellation error for user ${userId}:`, err.message);
    const error = new Error("Failed to cancel subscription");
    error.statusCode = 500;
    throw error;
  }
}

export async function listStripeSignupRecords({
  limit = 100,
  backfillLocalUsers = false,
} = {}) {
  try {
    const normalizedLimit = Math.min(
      Math.max(Number.parseInt(limit, 10) || 100, 1),
      250,
    );
    const subscriptions = await stripe.subscriptions.list({
      status: "all",
      limit: normalizedLimit,
      expand: ["data.customer"],
    });

    const records = [];
    for (const subscription of subscriptions.data) {
      const customer =
        subscription.customer && typeof subscription.customer !== "string"
          ? subscription.customer
          : null;
      if (backfillLocalUsers && shouldBackfillLocalUser(subscription.status)) {
        await ensureLocalUserForSubscription(subscription);
      }
      const expiresAt = getSubscriptionPeriodEnd(subscription);
      const metadataUserId = Number.parseInt(subscription.metadata?.userId, 10);
      const normalizedStatus = String(subscription.status || "").toLowerCase();
      const hasAccess =
        ["active", "trialing"].includes(normalizedStatus) &&
        (!expiresAt || new Date(expiresAt).getTime() > Date.now());

      records.push({
        id: Number.isFinite(metadataUserId) ? metadataUserId : null,
        name: customer?.name || null,
        first_name: null,
        last_name: null,
        username: null,
        email: customer?.email || null,
        phone: customer?.phone || null,
        business_name: null,
        plan: getPlanFromPriceId(subscription.items?.data?.[0]?.price?.id),
        lead_state: null,
        role: "user",
        stripe_customer_id:
          customer?.id ||
          (typeof subscription.customer === "string"
            ? subscription.customer
            : null),
        stripe_subscription_id: subscription.id,
        subscription_status: subscription.status || null,
        subscription_expires_at: expiresAt,
        monthly_price:
          subscription.items?.data?.[0]?.price?.recurring?.interval === "year"
            ? Number(
                (
                  (subscription.items?.data?.[0]?.price?.unit_amount || 0) /
                  100 /
                  12
                ).toFixed(2),
              )
            : Number(
                (
                  (subscription.items?.data?.[0]?.price?.unit_amount || 0) / 100
                ).toFixed(2),
              ),
        billing_interval:
          subscription.items?.data?.[0]?.price?.recurring?.interval || null,
        seats: subscription.items?.data?.[0]?.quantity || 1,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        created_at: subscription.created
          ? new Date(subscription.created * 1000).toISOString()
          : null,
        updated_at: subscription.created
          ? new Date(subscription.created * 1000).toISOString()
          : null,
        has_access: hasAccess,
        is_local_user: false,
        source: "stripe_only",
        sync_issue: "Stripe signup is missing from the local users table",
      });
    }

    return records;
  } catch (err) {
    console.error("Stripe admin signup listing error:", err.message);
    return [];
  }
}

async function getSyncedUser(userId) {
  const result = await query(
    `SELECT id, email, plan, lead_state, subscription_status, stripe_subscription_id, subscription_expires_at
     FROM users
     WHERE id = $1`,
    [userId],
  );

  return result.rows[0] || null;
}

export async function handleWebhook(req) {
  const signature = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch (err) {
    const error = new Error(`Webhook Error: ${err.message}`);
    error.statusCode = 400;
    throw error;
  }

  return processVerifiedEvent(event);
}

export async function processVerifiedEvent(event) {
  const claim = await query(
    `INSERT INTO stripe_webhook_events(id,type,livemode,status,processed_at,created_at)
 VALUES($1,$2,$3,'processing',now(),to_timestamp($4))
 ON CONFLICT(id) DO UPDATE SET status='processing',processed_at=now()
 WHERE stripe_webhook_events.status='failed' OR (stripe_webhook_events.status='processing' AND stripe_webhook_events.processed_at<now()-interval '10 minutes')
 RETURNING id`,
    [event.id, event.type, event.livemode, event.created],
  );
  if (!claim.rowCount) return { eventId: event.id, duplicate: true };
  try {
    const o = event.data.object;
    if (
      [
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
      ].includes(event.type)
    )
      await handleCheckoutCompleted(o);
    if (
      [
        "customer.subscription.created",
        "customer.subscription.updated",
        "customer.subscription.deleted",
      ].includes(event.type)
    ) {
      const current = await stripe.subscriptions.retrieve(o.id);
      const uid = current.metadata?.userId;
      const other =
        uid &&
        (
          await query(
            "SELECT 1 FROM users WHERE id=$1 AND stripe_subscription_id<>$2 AND subscription_status IN ('active','trialing')",
            [uid, o.id],
          )
        ).rowCount;
      if (!other) {
        if (current.status === "canceled")
          await handleSubscriptionCancellation(current);
        else await handleSubscriptionEvent(current);
      }
    }
    if (
      [
        "invoice.paid",
        "invoice.payment_succeeded",
        "invoice.payment_failed",
      ].includes(event.type)
    ) {
      const context = await getInvoiceUserContext({
        ...o,
        subscription:
          o.subscription || o.parent?.subscription_details?.subscription,
      });
      if (context && context.subscription.status !== "canceled")
        await handleSubscriptionEvent(context.subscription, context.user.id);
    }
    await persist(stripe, event);
    if (
      event.type === "checkout.session.completed" ||
      event.type === "customer.subscription.created"
    )
      await reconcileLinks();
    await recordWebhookEvent(event, "processed");
    if (process.env.BILLING_MAIL_ENABLED === "true") kickMail();
    return { eventId: event.id };
  } catch (e) {
    await recordWebhookEvent(event, "failed", "Processing error");
    throw e;
  }
}
let sending;
function kickMail() {
  if (!sending)
    sending = drain(stripe)
      .catch(() => console.warn("Notice queue unavailable"))
      .finally(() => {
        sending = null;
      });
  return sending;
}
export async function billingWorker() {
  await query("DELETE FROM billing_codes WHERE expires<now()");
  await query("DELETE FROM billing_quotes WHERE expires<now()");
  const failed = await query(
    "SELECT id FROM stripe_webhook_events WHERE (status='failed' OR status='processing') AND processed_at<now()-interval '10 minutes' AND created_at>now()-interval '29 days' AND processed_at >= (SELECT installed_at FROM billing_install WHERE singleton) ORDER BY processed_at LIMIT 10",
  );
  for (const { id } of failed.rows) {
    try {
      await processVerifiedEvent(await stripe.events.retrieve(id));
    } catch {
      console.warn("Webhook retry pending", id);
    }
  }
  if (process.env.BILLING_MAIL_ENABLED === "true") await kickMail();
}

async function handleCheckoutCompleted(session) {
  if (!session.subscription) return;

  const subscription = await stripe.subscriptions.retrieve(
    session.subscription,
  );
  await attachStripeIdsToConsent({
    consentId: session.metadata?.consentId,
    userId: Number.parseInt(session.metadata?.userId, 10),
    stripeCustomerId:
      typeof session.customer === "string"
        ? session.customer
        : session.customer?.id,
    stripeSubscriptionId:
      typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id,
    checkoutSessionId: session.id,
  }).catch((err) =>
    console.warn("Subscription consent Stripe ID update skipped:", err.message),
  );
  await handleSubscriptionEvent(
    subscription,
    session.client_reference_id || session.metadata?.userId || null,
  );
}

async function handleSubscriptionEvent(subscription, fallbackUserId = null) {
  console.log(
    `Subscription ${subscription.id} created/updated for customer ${subscription.customer}`,
  );

  if (subscription.status === "canceled")
    return handleSubscriptionCancellation(subscription);
  const linked = subscription.metadata?.userId || fallbackUserId;
  if (
    linked &&
    (
      await query(
        "SELECT 1 FROM users WHERE id=$1 AND stripe_subscription_id<>$2 AND subscription_status IN ('active','trialing')",
        [linked, subscription.id],
      )
    ).rowCount
  )
    return;
  const plan = getPlanFromPriceId(subscription.items.data[0].price.id);
  const localUser = await ensureLocalUserForSubscription(
    subscription,
    fallbackUserId,
  );
  const userId =
    localUser?.id ||
    Number.parseInt(subscription.metadata?.userId || fallbackUserId, 10);
  const subscriptionStatus = subscription.status;
  const expiresAt = getSubscriptionPeriodEnd(subscription);

  if (!Number.isFinite(userId)) {
    console.warn(
      `No userId in subscription metadata for subscription ${subscription.id}`,
    );
    return;
  }

  await updateUserPlan(
    userId,
    plan,
    subscription.id,
    subscriptionStatus,
    expiresAt,
  );
  await attachStripeIdsToConsent({
    consentId: subscription.metadata?.consentId,
    userId,
    stripeCustomerId:
      typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id,
    stripeSubscriptionId: subscription.id,
  }).catch((err) =>
    console.warn("Subscription consent sync skipped:", err.message),
  );
  console.log(`Updated user ${userId} to plan: ${plan}`);
}

async function handleSubscriptionCancellation(subscription) {
  console.log(
    `Subscription ${subscription.id} cancelled for customer ${subscription.customer}`,
  );

  const userId = subscription.metadata?.userId;
  if (!userId) {
    console.warn(
      `No userId in subscription metadata for subscription ${subscription.id}`,
    );
    return;
  }

  await query(
    "UPDATE users SET plan='basic',stripe_subscription_id=NULL,subscription_status='canceled',trial_ends_at=NULL,subscription_expires_at=NULL,updated_at=now() WHERE id=$1 AND stripe_subscription_id=$2",
    [userId, subscription.id],
  );
  console.log(`Downgraded user ${userId} to basic plan`);
}

async function getInvoiceUserContext(invoice) {
  if (!invoice.subscription) {
    console.warn(`No subscription linked to invoice ${invoice.id}`);
    return null;
  }

  const subscription = await stripe.subscriptions.retrieve(
    invoice.subscription,
  );
  const userId = subscription.metadata?.userId;

  if (!userId) {
    console.warn(
      `No userId in subscription metadata for invoice ${invoice.id}`,
    );
    return null;
  }

  const userResult = await query(
    "SELECT id, name, email, plan FROM users WHERE id = $1",
    [userId],
  );

  if (userResult.rows.length === 0) {
    console.warn(`User ${userId} not found for invoice ${invoice.id}`);
    return null;
  }

  return {
    subscription,
    user: userResult.rows[0],
    plan: getPlanFromPriceId(subscription.items.data[0].price.id),
  };
}

async function updateUserPlan(
  userId,
  plan,
  subscriptionId,
  subscriptionStatus,
  expiresAt,
) {
  try {
    const normalizedStatus = String(subscriptionStatus || "").toLowerCase();
    const trialEndsAt = normalizedStatus === "trialing" ? expiresAt : null;
    const result = await query(
      `UPDATE users
       SET plan = $1,
           stripe_subscription_id = $2,
           subscription_status = $3,
           subscription_expires_at = $4,
           trial_ends_at = $5,
           account_status = CASE WHEN lower(COALESCE($3, '')) IN ('active', 'trialing') THEN 'active' ELSE account_status END,
           updated_at = NOW()
       WHERE id = $6
       RETURNING id, email, plan, subscription_status`,
      [
        plan,
        subscriptionId,
        subscriptionStatus,
        expiresAt,
        trialEndsAt,
        userId,
      ],
    );

    if (result.rows.length === 0) {
      console.warn(`User ${userId} not found when updating subscription`);
      return null;
    }

    return result.rows[0];
  } catch (err) {
    console.error(`Database error updating user ${userId}:`, err.message);
    throw err;
  }
}

function getPlanFromPriceId(priceId) {
  const reverseMap = {
    [PRICE_IDS.monthly.pro]: "pro",
    [PRICE_IDS.annual.pro]: "pro",
    [process.env.STRIPE_PRICE_BASIC_MONTHLY]: "pro",
    [process.env.STRIPE_PRICE_BASIC]: "pro",
    [process.env.STRIPE_PRICE_NEW_DOT]: "pro",
    [process.env.STRIPE_PRICE_STARTER]: "pro",
    [process.env.STRIPE_PRICE_PREMIUM_MONTHLY]: "pro",
    [process.env.STRIPE_PRICE_PREMIUM]: "pro",
    [process.env.STRIPE_PRICE_AGENCY]: "pro",
    [process.env.STRIPE_PRICE_AGENCY_ANNUAL]: "pro",
    [process.env.STRIPE_PRICE_STATE_PROSPECTING]: "pro",
  };
  return reverseMap[priceId] || "pro";
}
