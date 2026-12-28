import express from "express";
import Stripe from "stripe";
import { pool } from "../config/db.js";
import {
  requireAuth,
  requireAnyAuth,
  requireAdmin,
} from "../middleware/auth.js";
import { getClientInfo } from "../services/metaCapi.service.js";
import { sendGA4Event } from "../services/ga4mp.service.js";
import {
  DEFAULT_REFERRAL_MONTH_LIMIT,
  REFERRAL_FREE_MONTHS,
  adminGiveFreeMonths,
  discountsForPlanChange,
  ensureFreeMonthsCoupon,
  forgetFreeMonthsCoupon,
  freeMonthsOn,
  freeMonthsTarget,
  getOrCreateReferralCode,
  insideFreeMonths,
  isMissingCoupon,
  isMissingReferralSchema,
  referralUsage,
  validateReferralCode,
} from "../services/referral.service.js";
import { AUTO_TRIAL_CODE, FREE_TIER } from "../config/freeTier.js";
import {
  autoTrialAvailable,
  freeTierStatus,
} from "../services/freeTier.service.js";

const router = express.Router();

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// =========================================
// PLAN MAP — 3 fixed tiers, no add-ons
// base        → $99  /mo → inventory_reports_access
// professional→ $249 /mo → inventory_reports_access + inventory_view_access
// full_access → $399 /mo → all access
// =========================================

const PRICE_MAP = {
  base: process.env.STRIPE_BASE_PRICE_ID,
  professional: process.env.STRIPE_PROFESSIONAL_PRICE_ID,
  full_access: process.env.STRIPE_FULL_ACCESS_PRICE_ID,
};

// Reverse map: Stripe price ID → plan key (live source of truth)
const PLAN_BY_PRICE_ID = {
  [process.env.STRIPE_BASE_PRICE_ID]: "base",
  [process.env.STRIPE_PROFESSIONAL_PRICE_ID]: "professional",
  [process.env.STRIPE_FULL_ACCESS_PRICE_ID]: "full_access",
};

// Tier order — higher index = higher tier
const PLAN_TIER = {
  base: 1,
  professional: 2,
  full_access: 3,
};

const VALID_PLANS = ["base", "professional", "full_access"];

// The website address Stripe sends the customer back to. Taken from
// FRONTEND_URL when it is set; otherwise the live site. (Without the
// fallback a server with no FRONTEND_URL would hand Stripe the address
// "undefined/Mainpage" and every checkout would fail.)
const SITE_URL = (process.env.FRONTEND_URL || "https://www.auditprorx.com")
  .split(",")[0]
  .trim()
  .replace(/\/+$/, "");

// =========================================
// TRIAL CODE VALIDATION
// The "coupon" lives in our trial_codes table (NOT in Stripe), because
// trial_period_days can only be set when the checkout session is created.
// One trial per user: enforced via subscriptions.trial_code (one row/user).
// Returns { ok: true, trialDays, code } or { ok: false, reason }.
// =========================================

async function validateTrialCode(code, userId) {
  if (!code) return { ok: false, reason: "No code provided" };

  const normalized = code.trim().toUpperCase();

  // Basic checks before attempting the atomic increment
  const { rows } = await pool.query(
    `SELECT trial_days, active, max_redemptions, times_redeemed, expires_at
       FROM trial_codes WHERE code = $1`,
    [normalized],
  );
  const tc = rows[0];

  if (!tc) return { ok: false, reason: "Invalid code" };
  if (!tc.active) return { ok: false, reason: "Code is no longer active" };
  if (tc.expires_at && new Date(tc.expires_at) < new Date())
    return { ok: false, reason: "Code has expired" };

  if (tc.max_redemptions !== null && tc.times_redeemed >= tc.max_redemptions)
    return { ok: false, reason: "Code redemption limit reached" };

  // One trial per user — if their row already has a trial_code, they've used it
  const used = await pool.query(
    `SELECT 1 FROM subscriptions WHERE user_id = $1 AND trial_code IS NOT NULL`,
    [userId],
  );
  if (used.rows.length)
    return { ok: false, reason: "You have already used a free trial" };

  return { ok: true, trialDays: tc.trial_days, code: normalized };
}

// =========================================
// WHICH KIND OF CODE IS THIS?
// The pricing page has one "Have a code?" box. A pharmacy types either a
// trial code (free days before the first payment) or another pharmacy's
// referral code (first month free). One code per checkout.
// Returns one of:
//   { ok: true, type: "trial", code, trialDays }
//   { ok: true, type: "referral", code, referrerUserId }
//   { ok: false, reason }
// =========================================

async function resolveEnteredCode(code, userId) {
  const trial = await validateTrialCode(code, userId);
  if (trial.ok) return { ...trial, type: "trial" };

  // A real trial code that cannot be used (expired, used up, ...) keeps its
  // own reason. Only an unknown code is looked up as a referral code.
  if (trial.reason !== "Invalid code") return trial;

  let referral;
  try {
    referral = await validateReferralCode(code, userId);
  } catch (error) {
    // The referral tables are not there yet (migration not run): behave as
    // before the feature existed.
    if (isMissingReferralSchema(error)) return trial;
    throw error;
  }
  if (referral.ok) return { ...referral, type: "referral" };
  return { ok: false, reason: referral.found ? referral.reason : "Invalid code" };
}

// =========================================
// IS A SAVED SUBSCRIPTION STILL ALIVE IN STRIPE?
// "canceled" and "incomplete_expired" are final states: that subscription
// can never bill again, so it does not count. A subscription Stripe no
// longer knows is gone too.
// =========================================
const ENDED_SUBSCRIPTION_STATES = ["canceled", "incomplete_expired"];

async function isSubscriptionAlive(stripeSubscriptionId) {
  try {
    const subscription =
      await stripe.subscriptions.retrieve(stripeSubscriptionId);
    return !ENDED_SUBSCRIPTION_STATES.includes(subscription.status);
  } catch (error) {
    if (error?.code === "resource_missing") return false;
    throw error;
  }
}

// =========================================
// DOES THIS STRIPE CUSTOMER ALREADY HAVE A SUBSCRIPTION?
// Our database learns about a new subscription only when the webhook
// arrives, a moment after payment. A second checkout started in another tab
// in that moment would create a second subscription and charge twice. So
// before starting a checkout, Stripe itself is asked.
// =========================================
async function customerHasLiveSubscription(customerId) {
  try {
    const list = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 20,
    });
    return list.data.some(
      (subscription) => !ENDED_SUBSCRIPTION_STATES.includes(subscription.status),
    );
  } catch (error) {
    // The customer no longer exists in Stripe: nothing to protect.
    if (error?.code === "resource_missing") return false;
    throw error;
  }
}

// =========================================
// VALIDATE A CODE (live check for the frontend)
// Lets the pricing page show "✓ 14-day trial applied" or "✓ first month
// free" before checkout. Takes a trial code or a referral code.
// =========================================

// The pharmacy routes below always act on the logged-in user (taken from the
// login token). A user id sent in the request body is ignored, so nobody can
// act on another pharmacy's subscription.
router.post("/validate-trial-code", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { code } = req.body;
    if (!code) return res.status(400).json({ error: "Missing fields: code" });

    const result = await resolveEnteredCode(code, userId);

    if (!result.ok) return res.json({ valid: false, reason: result.reason });

    if (result.type === "referral")
      return res.json({
        valid: true,
        type: "referral",
        free_months: REFERRAL_FREE_MONTHS,
        message: "Referral code applied. Your first month is free.",
      });

    return res.json({
      valid: true,
      type: "trial",
      trial_days: result.trialDays,
      message: `${result.trialDays}-day free trial will be applied.`,
    });
  } catch (error) {
    console.error("❌ validate-trial-code error:", error);
    return res.status(500).json({ error: "Failed to validate code" });
  }
});

// =========================================
// CREATE CHECKOUT SESSION  (new subscriber)
// Free trial:
//   - no code typed  → the FREE_TIER.trialDays trial is applied by itself,
//                      once per pharmacy: only when it has never had a
//                      trial or a subscription (autoTrialAvailable).
//                      Otherwise billed from day one.
//   - a trial code   → that code's trial, as before.
//   - a referral code → the first month is free instead of a trial, as
//                      before (the two are never combined).
// The card is still taken at checkout; the first charge comes when the
// trial ends.
// =========================================

router.post("/create-checkout-session", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const {
      plan,
      referralCode = null,
      trialCode = null,
      fbp = null,
      fbc = null,
      ga4ClientId = null,
    } = req.body;

    if (!plan)
      return res.status(400).json({ error: "Missing required field: plan" });

    // The email for Stripe comes from the account, not from the request.
    const account = await pool.query(`SELECT email FROM users WHERE id = $1`, [
      userId,
    ]);
    const email = account.rows[0]?.email;
    if (!email) return res.status(404).json({ error: "Account not found" });

    if (!VALID_PLANS.includes(plan))
      return res.status(400).json({
        error: `Invalid plan. Must be one of: ${VALID_PLANS.join(", ")}`,
      });

    const priceId = PRICE_MAP[plan];
    if (!priceId)
      return res
        .status(500)
        .json({ error: `Price ID not configured for plan: ${plan}` });

    // ─── Validate trial code (if supplied). We DON'T count it here — the
    //     webhook counts it once the subscription is actually created, so
    //     abandoned checkouts never burn a redemption. ──────────────────────

    // The code may arrive in either field: the pricing page sends its one
    // code box as "trialCode". Trial code and referral code cannot be
    // combined.
    const enteredCodes = [
      ...new Set(
        [trialCode, referralCode]
          .filter(Boolean)
          .map((c) => String(c).trim().toUpperCase())
          .filter(Boolean),
      ),
    ];
    if (enteredCodes.length > 1)
      return res
        .status(400)
        .json({ error: "Only one code can be used per checkout." });

    let trial = null;
    let referral = null;
    if (enteredCodes.length) {
      const entered = await resolveEnteredCode(enteredCodes[0], userId);
      if (!entered.ok) return res.status(400).json({ error: entered.reason });
      if (entered.type === "referral") referral = entered;
      else trial = entered;
    }

    // No code typed: the free trial is applied automatically, once per
    // pharmacy. AUTO_TRIAL_CODE is saved by the webhook as the "trial
    // used" marker, exactly like a typed code.
    if (!trial && !referral && (await autoTrialAvailable(userId, stripe)))
      trial = {
        ok: true,
        type: "trial",
        code: AUTO_TRIAL_CODE,
        trialDays: FREE_TIER.trialDays,
      };

    // ─── Existing customer check ───────────────────────────────────────────

    let customerId;
    const existing = await pool.query(
      `SELECT stripe_customer_id, stripe_subscription_id
         FROM subscriptions WHERE user_id = $1`,
      [userId],
    );

    if (existing.rows.length > 0 && existing.rows[0].stripe_customer_id) {
      customerId = existing.rows[0].stripe_customer_id;
      // A saved subscription blocks a new checkout only while it is still
      // alive in Stripe. A subscription that was cancelled (or never
      // completed) must not stop the customer from subscribing again.
      if (
        (existing.rows[0].stripe_subscription_id &&
          (await isSubscriptionAlive(
            existing.rows[0].stripe_subscription_id,
          ))) ||
        (await customerHasLiveSubscription(customerId))
      )
        return res.status(400).json({
          error:
            "User already has an active subscription. Use update-subscription-plans to change plan.",
        });
    } else {
      const customer = await stripe.customers.create({ email });
      customerId = customer.id;
    }

    // ─── Upsert placeholder row ────────────────────────────────────────────

    await pool.query(
      `INSERT INTO subscriptions (user_id, stripe_customer_id, referral_code, status)
       VALUES ($1, $2, $3, 'inactive')
       ON CONFLICT (user_id) DO UPDATE SET
         stripe_customer_id = EXCLUDED.stripe_customer_id,
         referral_code      = EXCLUDED.referral_code,
         updated_at         = NOW()`,
      [userId, customerId, referral?.code || null],
    );

    // ─── Build subscription_data — trial ONLY when a valid code exists ─────

    const subscription_data = { metadata: { userId: String(userId) } };
    if (trial?.ok) {
      subscription_data.trial_period_days = trial.trialDays;
      subscription_data.metadata.trialCode = trial.code;
    }

    // ─── Referral: the first month is free ─────────────────────────────────
    // The code and the referrer travel on the Stripe subscription. The
    // webhook saves the referral from there once the checkout is completed,
    // so an abandoned checkout leaves nothing behind. The referrer's own
    // free month comes later, on this pharmacy's first real payment.

    let referralCouponId = null;
    if (referral?.ok) {
      referralCouponId = await ensureFreeMonthsCoupon(REFERRAL_FREE_MONTHS);
      subscription_data.metadata.referralCode = referral.code;
      subscription_data.metadata.referrerUserId = String(
        referral.referrerUserId,
      );
    }

    // ─── Meta CAPI context — read back by the webhook on completion ────────

    const { ip, userAgent } = getClientInfo(req);
    const metadata = { userId: String(userId), plan };
    if (ip) metadata.ip = ip;
    if (userAgent) metadata.ua = userAgent;
    if (fbp) metadata.fbp = String(fbp).slice(0, 200);
    if (fbc) metadata.fbc = String(fbc).slice(0, 500);

    // ─── Stripe Checkout ───────────────────────────────────────────────────
    // allow_promotion_codes is for real discounts only (separate from trials).
    // Remove it if you don't offer discount coupons.
    // {CHECKOUT_SESSION_ID} is filled in by Stripe — the frontend uses it as
    // the purchase transaction_id / Meta event_id.

    // Stripe takes either its own promo-code box or a discount we attach,
    // never both on one checkout. So a referral checkout carries the
    // "first month free" coupon and shows no promo-code box.

    const createSession = () =>
      stripe.checkout.sessions.create({
        mode: "subscription",
        customer: customerId,
        ...(referralCouponId
          ? { discounts: [{ coupon: referralCouponId }] }
          : { allow_promotion_codes: true }),
        payment_method_collection: "always",
        metadata,
        subscription_data,
        line_items: [{ price: priceId, quantity: 1 }],
        success_url: `${SITE_URL}/Mainpage?payment=success&session_id={CHECKOUT_SESSION_ID}`,
        // Leaving the payment page goes back to the app, where the plan
        // screen is shown again. (There is no /cancel page.)
        cancel_url: `${SITE_URL}/Mainpage`,
      });

    let session;
    try {
      session = await createSession();
    } catch (error) {
      // The "first month free" coupon was deleted in the Stripe dashboard a
      // moment ago: make it again and try once more.
      if (!referralCouponId || !isMissingCoupon(error)) throw error;
      forgetFreeMonthsCoupon(referralCouponId);
      referralCouponId = await ensureFreeMonthsCoupon(REFERRAL_FREE_MONTHS);
      session = await createSession();
    }

    // GA4 — begin_checkout fires when the Stripe session is successfully created.
    sendGA4Event({
      eventName: "begin_checkout",
      clientId: ga4ClientId,
      userId,
      params: {
        currency: "USD",
        value: plan === "base" ? 99 : plan === "professional" ? 249 : 399,
        items: [{ item_id: plan, item_name: plan }],
        ...(trial?.ok
          ? { coupon: trial.code }
          : referral?.ok
            ? { coupon: "REFERRAL" }
            : {}),
      },
    });

    // code_type tells the pricing page which kind of code was used, so its
    // own tracking does not call a referral checkout a "trial".
    return res.json({
      url: session.url,
      code_type: trial?.ok ? "trial" : referral?.ok ? "referral" : null,
    });
  } catch (error) {
    console.error("❌ Checkout error:", error);
    return res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// =========================================
// UPGRADE / DOWNGRADE SUBSCRIPTION
//
//  UPGRADE   → applied immediately, prorated, access via webhook
//  DOWNGRADE → scheduled for end of billing period (keeps higher access until then)
//
// Current plan is resolved from the LIVE Stripe price ID (not the DB column),
// so a stale/null subscription_type can never misroute an upgrade into the
// downgrade branch.
// =========================================

router.post("/update-subscription-plans", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { plan } = req.body;

    if (!plan) return res.status(400).json({ error: "Missing field: plan" });

    if (!VALID_PLANS.includes(plan))
      return res.status(400).json({
        error: `Invalid plan. Must be one of: ${VALID_PLANS.join(", ")}`,
      });

    const newPriceId = PRICE_MAP[plan];
    if (!newPriceId)
      return res
        .status(500)
        .json({ error: `Price ID not configured for plan: ${plan}` });

    const result = await pool.query(
      `SELECT stripe_subscription_id FROM subscriptions WHERE user_id = $1`,
      [userId],
    );

    const row = result.rows[0];
    if (!row?.stripe_subscription_id)
      return res.status(404).json({ error: "No active subscription found" });

    const subscriptionId = row.stripe_subscription_id;

    // The discounts and the latest bill are read too: they tell whether
    // the pharmacy is inside free months (see the upgrade below).
    const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["discounts", "latest_invoice"],
    });

    if (subscription.status === "canceled")
      return res.status(400).json({
        error: "Subscription is canceled. Please subscribe again.",
      });

    const currentItem = subscription.items.data[0];
    if (!currentItem)
      return res
        .status(500)
        .json({ error: "Could not find current subscription item" });

    const currentItemId = currentItem.id;

    // Current plan resolved from the LIVE Stripe price ID (not the DB, which can lag)
    const currentPlanKey = PLAN_BY_PRICE_ID[currentItem.price?.id] || null;

    if (!PLAN_TIER[currentPlanKey])
      return res.status(400).json({
        error: "Could not determine current plan from Stripe. Contact support.",
      });

    if (currentPlanKey === plan)
      return res.status(400).json({ error: "User is already on this plan" });

    const isUpgrade = PLAN_TIER[plan] > PLAN_TIER[currentPlanKey];

    // ─── UPGRADE — immediate, prorated ────────────────────────────────────

    if (isUpgrade) {
      // Normally Stripe works out the part-month difference ("proration")
      // and adds it to the next bill. Inside free months (from a referral or
      // given by the admin) the plan is simply switched instead: Stripe's
      // sums go wrong there. It gives money back for the month already paid
      // and charges $0 for the new plan, so the pharmacy would end up with a
      // credit it never paid for; and late in a free month it would charge
      // the new plan in full for the days left. Checked in test mode.
      const freeMonthsRunning = insideFreeMonths(subscription);

      await stripe.subscriptions.update(subscriptionId, {
        items: [{ id: currentItemId, price: newPriceId }],
        proration_behavior: freeMonthsRunning ? "none" : "create_prorations",
      });

      console.log(`✅ Upgraded user ${userId}: ${currentPlanKey} → ${plan}`);

      return res.json({
        success: true,
        type: "upgrade",
        message: `Upgraded to ${plan}. Access updated immediately.`,
      });
    }

    // ─── DOWNGRADE — takes effect at end of billing period ────────────────
    // Period fields can live on the subscription OR on the item depending on
    // the Stripe API version — read both, prefer the subscription.

    const periodStart =
      subscription.current_period_start ?? currentItem.current_period_start;
    const periodEnd =
      subscription.current_period_end ?? currentItem.current_period_end;
    const currentPriceId = currentItem.price.id;
    let schedule;

    // Discounts already on the subscription (free months from a referral or
    // from the admin, a promo code) must survive the plan change. A schedule
    // sets the discounts of each phase itself, so they are named in the
    // phases: all of them until the change, and after it only those that are
    // still running then (Stripe refuses a phase that names a discount which
    // has already run out when it starts). With no discount the request is
    // the same as it always was.
    const kept = discountsForPlanChange(subscription, periodEnd);
    const keepUntilChange = kept.untilChange.length
      ? { discounts: kept.untilChange }
      : {};
    const keepAfterChange = kept.afterChange.length
      ? { discounts: kept.afterChange }
      : {};

    if (subscription.schedule) {
      schedule = await stripe.subscriptionSchedules.update(
        subscription.schedule,
        {
          phases: [
            {
              items: [{ price: currentPriceId }],
              start_date: periodStart,
              end_date: periodEnd,
              trial_end: subscription.trial_end || undefined,
              ...keepUntilChange,
            },
            {
              items: [{ price: newPriceId }],
              start_date: periodEnd,
              ...keepAfterChange,
            },
          ],
          end_behavior: "release",
        },
      );
    } else {
      schedule = await stripe.subscriptionSchedules.create({
        from_subscription: subscriptionId,
      });

      try {
        schedule = await stripe.subscriptionSchedules.update(schedule.id, {
          phases: [
            {
              items: [{ price: currentPriceId }],
              start_date: periodStart,
              end_date: periodEnd,
              ...keepUntilChange,
            },
            {
              items: [{ price: newPriceId }],
              start_date: periodEnd,
              ...keepAfterChange,
            },
          ],
          end_behavior: "release",
        });
      } catch (error) {
        // Stripe refused the plan change. Take the schedule that was just
        // made off again, so nothing half-done stays on the subscription.
        await stripe.subscriptionSchedules
          .release(schedule.id)
          .catch(() => {});
        throw error;
      }
    }

    await pool.query(
      `UPDATE subscriptions SET pending_plan = $1, updated_at = NOW()
       WHERE user_id = $2`,
      [plan, userId],
    );

    console.log(
      `⏬ Downgrade scheduled for user ${userId}: ${currentPlanKey} → ${plan} at period end`,
    );

    return res.json({
      success: true,
      type: "downgrade",
      effective_date: new Date(periodEnd * 1000),
      message: `Downgrade to ${plan} scheduled. Current access continues until ${new Date(
        periodEnd * 1000,
      ).toLocaleDateString()}.`,
    });
  } catch (error) {
    console.error("❌ Update subscription error:", error);
    return res.status(500).json({ error: "Failed to update subscription" });
  }
});

// =========================================
// CANCEL SUBSCRIPTION
//  In trial → cancel immediately (no charge)
//  Paid     → cancel at period end (access until then)
// =========================================

router.post("/cancel-subscription", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `SELECT stripe_subscription_id FROM subscriptions WHERE user_id = $1`,
      [userId],
    );

    if (!result.rows.length || !result.rows[0].stripe_subscription_id)
      return res.status(404).json({ error: "No active subscription found" });

    const stripeSubscriptionId = result.rows[0].stripe_subscription_id;
    const subscription =
      await stripe.subscriptions.retrieve(stripeSubscriptionId);

    if (subscription.status === "canceled")
      return res
        .status(400)
        .json({ error: "Subscription is already canceled" });

    // M31: if a subscription schedule (downgrade) is attached, release it first
    // so Stripe doesn't reject the cancel/update call
    if (subscription.schedule) {
      await stripe.subscriptionSchedules.release(subscription.schedule);
      // The planned downgrade is gone with the schedule.
      await pool.query(
        `UPDATE subscriptions SET pending_plan = NULL, updated_at = NOW()
          WHERE user_id = $1`,
        [userId],
      );
    }

    // ── In trial: cancel immediately, user never charged ──────────────────
    // NOTE: trial_code is intentionally NOT cleared — it stays as the
    // permanent "this user already used a trial" marker.

    // if (subscription.status === "trialing") {
    //   await stripe.subscriptions.cancel(stripeSubscriptionId);

    //   await pool.query(
    //     `UPDATE subscriptions
    //      SET status='canceled', subscription_type='none', cancel_at_period_end=false,
    //          inventory_reports_access=false, inventory_view_access=false,
    //          drug_lookup_access=false, leads_access=false, full_access=false,
    //          active_price_ids=ARRAY[]::TEXT[], trial_end=NULL, grace_period_end=NULL,
    //          updated_at=NOW()
    //      WHERE user_id = $1`,
    //     [userId],
    //   );

    //   console.log(`🚫 Trial canceled immediately for user ${userId}`);

    //   return res.json({
    //     success: true,
    //     type: "immediate",
    //     message: "Trial canceled. You have not been charged.",
    //   });
    // }

    if (subscription.status === "trialing") {
      // Don't kill the trial now — let it run to trial_end, then Stripe stops
      // it instead of charging. cancel_at_period_end works on a trialing sub too.
      const updatedTrial = await stripe.subscriptions.update(
        stripeSubscriptionId,
        { cancel_at_period_end: true },
      );

      // For a trial, the "period end" IS the trial end date.
      const trialCutoff =
        updatedTrial.trial_end ??
        updatedTrial.current_period_end ??
        updatedTrial.items?.data?.[0]?.current_period_end;

      await pool.query(
        `UPDATE subscriptions
         SET cancel_at_period_end=true,
             grace_period_end=to_timestamp($1),
             updated_at=NOW()
         WHERE user_id = $2`,
        [trialCutoff, userId],
      );

      console.log(`⏰ Trial cancel scheduled at trial end for user ${userId}`);

      return res.json({
        success: true,
        type: "at_period_end",
        grace_period_end: new Date(trialCutoff * 1000),
        message: `Trial canceled. Access continues until ${new Date(
          trialCutoff * 1000,
        ).toLocaleDateString()}, and you won't be charged.`,
      });
    }

    // ── Paid: cancel at period end ────────────────────────────────────────
    // Read period end from the subscription OR the item (API-version safe).

    const updated = await stripe.subscriptions.update(stripeSubscriptionId, {
      cancel_at_period_end: true,
    });
    const cancelPeriodEnd =
      updated.current_period_end ??
      updated.items?.data?.[0]?.current_period_end;
    const gracePeriodEnd = new Date(cancelPeriodEnd * 1000);

    await pool.query(
      `UPDATE subscriptions
       SET cancel_at_period_end=true, grace_period_end=to_timestamp($1), updated_at=NOW()
       WHERE user_id = $2`,
      [cancelPeriodEnd, userId],
    );

    console.log(`⏰ Cancellation scheduled at period end for user ${userId}`);

    return res.json({
      success: true,
      type: "at_period_end",
      grace_period_end: gracePeriodEnd,
      message: `Subscription canceled. Access until ${gracePeriodEnd.toLocaleDateString()}.`,
    });
  } catch (error) {
    console.error("❌ Cancel error:", error);
    return res.status(500).json({ error: "Failed to cancel subscription" });
  }
});


// =========================================
// BILLING PORTAL
// =========================================

router.post("/update-subscription", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const result = await pool.query(
      `SELECT stripe_customer_id FROM subscriptions WHERE user_id = $1`,
      [userId],
    );

    if (!result.rows.length || !result.rows[0].stripe_customer_id)
      return res.status(404).json({ error: "Subscription not found" });

    const session = await stripe.billingPortal.sessions.create({
      customer: result.rows[0].stripe_customer_id,
      return_url: "https://www.auditprorx.com/settings",
    });

    return res.json({ url: session.url });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Failed to open billing portal" });
  }
});

// =========================================
// ADMIN ACCESS CONTROL
// Comp a client without making them pay. Booleans are coerced so partial
// grants never hit the NOT NULL columns, and subscription_type is set so the
// UI shows a real plan label instead of null.
//
// A pharmacy that is paying keeps what it pays for. The admin can give it
// more than its plan, and can take that extra away again, but the access of
// the paid plan itself is never switched off here: "remove access" brings a
// paying pharmacy back to its own plan, not to nothing.
// =========================================

const ACCESS_BY_PLAN = {
  base: { inventoryReports: true },
  professional: { inventoryReports: true, inventoryView: true },
  full_access: {
    inventoryReports: true,
    inventoryView: true,
    drugLookup: true,
    leads: true,
    fullAccess: true,
  },
};

// The plan this pharmacy is paying for right now ("base", "professional",
// "full_access"), or null when it has no paid subscription running.
// Stripe is asked, because the status saved in our database is also set by
// the admin grant itself.
async function paidPlanOf(userId) {
  const { rows } = await pool.query(
    `SELECT stripe_subscription_id FROM subscriptions WHERE user_id = $1`,
    [userId],
  );
  const subscriptionId = rows[0]?.stripe_subscription_id;
  if (!subscriptionId) return null;

  let subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId);
  } catch (error) {
    // The subscription no longer exists in Stripe: nothing is paid for.
    if (error?.code === "resource_missing") return null;
    throw error;
  }
  if (!["active", "trialing"].includes(subscription.status)) return null;

  return (
    subscription.items.data
      .map((item) => PLAN_BY_PRICE_ID[item.price?.id])
      .find(Boolean) || null
  );
}

router.post("/admin/grant-access", requireAdmin, async (req, res) => {
  try {
    const {
      userId,
      inventory_reports_access,
      inventory_view_access,
      drug_lookup_access,
      leads_access,
      full_access,
    } = req.body;

    if (!userId) return res.status(400).json({ error: "Missing field: userId" });

    let inventoryReports = Boolean(inventory_reports_access);
    let inventoryView = Boolean(inventory_view_access);
    let drugLookup = Boolean(drug_lookup_access);
    let leads = Boolean(leads_access);
    let fullAccess = Boolean(full_access);

    if (fullAccess) {
      inventoryReports = true;
      inventoryView = true;
      drugLookup = true;
      leads = true;
    }

    // What the pharmacy pays for stays on, whatever was sent.
    const paidPlan = await paidPlanOf(userId);
    const paid = ACCESS_BY_PLAN[paidPlan] || {};
    const extraGiven =
      (inventoryReports && !paid.inventoryReports) ||
      (inventoryView && !paid.inventoryView) ||
      (drugLookup && !paid.drugLookup) ||
      (leads && !paid.leads) ||
      (fullAccess && !paid.fullAccess);

    inventoryReports = inventoryReports || !!paid.inventoryReports;
    inventoryView = inventoryView || !!paid.inventoryView;
    drugLookup = drugLookup || !!paid.drugLookup;
    leads = leads || !!paid.leads;
    fullAccess = fullAccess || !!paid.fullAccess;

    // The "admin granted" mark: as before for a pharmacy that is not paying.
    // For a paying pharmacy it is on only while the admin gives something
    // its plan does not (the same rule the Stripe webhook applies).
    const adminOverride = paidPlan ? extraGiven : true;

    // Clean plan label so the UI shows a real plan instead of null. For a
    // paying pharmacy the label stays the plan it pays for (the Stripe
    // webhook writes the same on every event); what the admin gave on top
    // is read from the access switches.
    const subscriptionType =
      paidPlan ||
      (fullAccess
        ? "full_access"
        : inventoryView
          ? "professional"
          : inventoryReports
            ? "base"
            : "none");

    await pool.query(
      `INSERT INTO subscriptions (
         user_id, status, admin_override, subscription_type,
         inventory_reports_access, inventory_view_access,
         drug_lookup_access, leads_access, full_access, updated_at
       )
       VALUES ($1, 'active', $8, $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         status='active', admin_override=EXCLUDED.admin_override,
         subscription_type=EXCLUDED.subscription_type,
         inventory_reports_access=EXCLUDED.inventory_reports_access,
         inventory_view_access=EXCLUDED.inventory_view_access,
         drug_lookup_access=EXCLUDED.drug_lookup_access,
         leads_access=EXCLUDED.leads_access,
         full_access=EXCLUDED.full_access,
         updated_at=NOW()`,
      [
        userId,
        subscriptionType,
        inventoryReports,
        inventoryView,
        drugLookup,
        leads,
        fullAccess,
        adminOverride,
      ],
    );

    // What was really saved, so the admin screen can show it (for a paying
    // pharmacy this can be more than what was sent).
    return res.json({
      success: true,
      paid_plan: paidPlan,
      admin_override: adminOverride,
      subscription_type: subscriptionType,
      access: {
        inventory_reports_access: inventoryReports,
        inventory_view_access: inventoryView,
        drug_lookup_access: drugLookup,
        leads_access: leads,
        full_access: fullAccess,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to grant access" });
  }
});

// =========================================
// GET SUBSCRIPTION (DB)
// =========================================

// A pharmacy always gets its own subscription, whatever id is in the URL.
// The admin dashboard (admin login) may read any pharmacy's subscription.
const subscriptionOwner = (req) =>
  req.role === "admin" ? req.params.userId : req.user.userId;

router.get("/subscription/:userId", requireAnyAuth, async (req, res) => {
  try {
    const userId = subscriptionOwner(req);
    const result = await pool.query(
      `SELECT * FROM subscriptions WHERE user_id = $1`,
      [userId],
    );
    // Free tier: the limits, what this pharmacy has used of them, and
    // whether checkout would start with the automatic free trial. The
    // pages read this to show "2 of 2 free lookups left" and the like.
    // It must never stop the subscription itself from being sent.
    let free_tier = null;
    try {
      const [status, trialAvailable] = await Promise.all([
        freeTierStatus(userId),
        autoTrialAvailable(userId),
      ]);
      free_tier = { ...status, trial_available: trialAvailable };
    } catch (err) {
      console.error("Free tier status error:", err);
    }

    return res.json({ subscription: result.rows[0] || null, free_tier });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: "Failed to fetch subscription" });
  }
});

// =========================================
// GET LIVE STRIPE SUBSCRIPTION DETAILS
// =========================================

// The access a row's switches add up to, as a plan name.
const planOfAccess = (row) =>
  row.full_access
    ? "full_access"
    : row.inventory_view_access
      ? "professional"
      : row.inventory_reports_access
        ? "base"
        : "none";

// What the admin has given this pharmacy, for the screens:
// the plan it adds up to and the single switches.
const adminAccessOf = (row) => ({
  plan: planOfAccess(row),
  inventory_reports_access: !!row.inventory_reports_access,
  inventory_view_access: !!row.inventory_view_access,
  drug_lookup_access: !!row.drug_lookup_access,
  leads_access: !!row.leads_access,
  full_access: !!row.full_access,
});

router.get("/stripe-subscription/:userId", requireAnyAuth, async (req, res) => {
  try {
    const userId = subscriptionOwner(req);

    const result = await pool.query(
      `SELECT * FROM subscriptions WHERE user_id = $1`,
      [userId],
    );

    if (!result.rows.length)
      return res.status(404).json({ error: "Subscription not found" });

    const dbSub = result.rows[0];

    // ── Admin-granted client — access comped, no Stripe subscription. ──────
    // Return a real plan label + price from the DB flags so the UI doesn't
    // show "No Active Plan / $0".

    if (!dbSub.stripe_subscription_id && dbSub.admin_override) {
      const planKey =
        dbSub.subscription_type && dbSub.subscription_type !== "none"
          ? dbSub.subscription_type
          : dbSub.full_access
            ? "full_access"
            : dbSub.inventory_view_access
              ? "professional"
              : dbSub.inventory_reports_access
                ? "base"
                : "none";

      const adminLabels = {
        base: "Base — Inventory Reports ($99/mo)",
        professional: "Professional ($249/mo)",
        full_access: "Complete Suite ($399/mo)",
        none: "Admin Access",
      };
      const adminAmounts = {
        base: 9900,
        professional: 24900,
        full_access: 39900,
        none: 0,
      };

      return res.json({
        subscription: {
          status: "active",
          current_plan: adminLabels[planKey],
          active_plans: planKey === "none" ? [] : [planKey],
          current_period_end: null,
          current_period_start: null,
          cancel_at_period_end: false,
          auto_renew: false,
          amount: adminAmounts[planKey],
          currency: "usd",
          trial_end: null,
          pending_plan: null,
          subscription_type: dbSub.subscription_type,
          admin_override: true,
          admin_access: adminAccessOf(dbSub),
          paid_plan: null,
        },
      });
    }

    if (!dbSub.stripe_subscription_id)
      return res.json({
        subscription: {
          status: dbSub.status || "inactive",
          current_plan: "No Active Plan",
          active_plans: [],
          current_period_end: null,
          current_period_start: null,
          cancel_at_period_end: false,
          auto_renew: false,
          amount: 0,
          currency: "usd",
          trial_end: null,
          pending_plan: null,
        },
      });

    const subscription = await stripe.subscriptions.retrieve(
      dbSub.stripe_subscription_id,
      { expand: ["items.data.price", "latest_invoice", "discounts"] },
    );

    // Free months (from a referral or given by the admin): how many coming
    // bills are $0 and until when.
    const freeMonths = freeMonthsOn(subscription);

    // Derive the plan from the LIVE Stripe price IDs so the label and the
    // amount (also from Stripe) always agree — no stale-DB mismatch.
    const livePlanKey =
      subscription.items.data
        .map((item) => PLAN_BY_PRICE_ID[item.price?.id])
        .find(Boolean) || null;

    const active_plans = livePlanKey ? [livePlanKey] : [];

    // Admin-granted access on top of a paid plan. It is shown only while it
    // really gives more than the plan the pharmacy pays for; a mark left
    // over from an earlier grant is not shown.
    const paidPlanKey = ["active", "trialing"].includes(subscription.status)
      ? livePlanKey
      : null;
    const adminGranted =
      !!dbSub.admin_override &&
      (PLAN_TIER[planOfAccess(dbSub)] || 0) > (PLAN_TIER[paidPlanKey] || 0);

    const labels = {
      base: "Base — Inventory Reports ($99/mo)",
      professional:
        "Professional — Inventory Reports + Inventory View ($249/mo)",
      full_access: "Complete Suite ($399/mo)",
    };

    const formatPlanName = (plans) =>
      plans.length
        ? plans.map((p) => labels[p] || p).join(", ")
        : "No Active Plan";

    let amount = 0;
    let currency = "usd";
    subscription.items.data.forEach((item) => {
      amount += item.price?.unit_amount || 0;
      currency = item.price?.currency || "usd";
    });

    const periodEnd =
      subscription.current_period_end ||
      subscription.items?.data?.[0]?.current_period_end ||
      null;
    const periodStart =
      subscription.current_period_start ||
      subscription.items?.data?.[0]?.current_period_start ||
      null;
    const trialEnd = subscription.trial_end
      ? new Date(subscription.trial_end * 1000)
      : null;

    return res.json({
      subscription: {
        id: subscription.id,
        status: subscription.status,
        cancel_at_period_end: subscription.cancel_at_period_end,
        current_period_end: periodEnd ? new Date(periodEnd * 1000) : null,
        current_period_start: periodStart ? new Date(periodStart * 1000) : null,
        trial_end: trialEnd,
        customer: subscription.customer,
        current_plan: formatPlanName(active_plans),
        active_plans,
        auto_renew: !subscription.cancel_at_period_end,
        amount,
        currency,
        subscription_type: dbSub.subscription_type,
        grace_period_end: dbSub.grace_period_end,
        admin_override: adminGranted,
        admin_access: adminGranted ? adminAccessOf(dbSub) : null,
        paid_plan: paidPlanKey,
        pending_plan: dbSub.pending_plan || null,
        trial_code: dbSub.trial_code || null,
        free_bills_left: freeMonths.freeBillsLeft,
        free_until: freeMonths.freeUntil
          ? new Date(freeMonths.freeUntil * 1000)
          : null,
      },
    });
  } catch (error) {
    console.error(error);
    return res
      .status(500)
      .json({ error: "Failed to fetch Stripe subscription" });
  }
});

// =========================================
// REFERRALS AND FREE MONTHS
//
//   "Refer a pharmacy: you both get a month free."
//
// The rules and the Stripe work live in services/referral.service.js.
// The routes below are the screens' way in:
//   GET  /pay/referral/me                    pharmacy: my code and my referrals
//   GET  /pay/admin/referrals                admin: every referral
//   GET  /pay/admin/referrals/user/:userId   admin: one pharmacy
//   POST /pay/admin/free-months              admin: give free months
//   POST /pay/admin/referral-limit           admin: raise one pharmacy's limit
//   POST /pay/admin/referrals/:id/cancel     admin: cancel a waiting referral
// =========================================

// Until the migration has been run the tables are missing. Answer with one
// clear message instead of a bare "500".
function referralFailure(res, error, fallback) {
  if (isMissingReferralSchema(error)) {
    console.warn(
      "[referrals] Tables are missing. Run migration 20261204_referrals_free_months.sql.",
    );
    return res
      .status(503)
      .json({ error: "Referrals are not switched on yet. Please try again later." });
  }
  // 22P02 = the id that was sent is not a valid account id at all.
  if (error?.code === "22P02")
    return res.status(404).json({ error: "Pharmacy not found" });
  console.error(`❌ ${fallback}:`, error);
  return res.status(500).json({ error: fallback });
}

// The name shown for a pharmacy: its registered pharmacy name, or the
// account holder's name when no registration is on file.
const PHARMACY_NAME_SQL = (userAlias) => `COALESCE(NULLIF((
    SELECT pd.pharmacy_name FROM pharmacy_details pd
     WHERE pd.user_id = ${userAlias}.id
     ORDER BY pd.created_at DESC LIMIT 1
  ), ''), ${userAlias}.name)`;

// ─── Pharmacy: my code, my link, my referrals ────────────────────────────

router.get("/referral/me", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const code = await getOrCreateReferralCode(userId);
    if (!code) return res.status(404).json({ error: "Account not found" });

    const usage = await referralUsage(userId);

    const referrals = await pool.query(
      `SELECT r.id, r.status, r.created_at, r.decided_at,
              ${PHARMACY_NAME_SQL("u")} AS name
         FROM referrals r
         JOIN users u ON u.id = r.referred_user_id
        WHERE r.referrer_user_id = $1
        ORDER BY r.created_at DESC`,
      [userId],
    );

    // Free months that are earned but not on a subscription yet.
    const waiting = await pool.query(
      `SELECT COALESCE(SUM(months), 0)::int AS months
         FROM free_month_grants
        WHERE user_id = $1 AND status = 'pending'`,
      [userId],
    );

    // Why they are waiting, so the screen can say when they will be added:
    //   no_subscription       no paid plan running
    //   not_paid              the last payment has not gone through
    //   cancelling            the plan is set to stop at the end of the period
    //   plan_change_scheduled a planned plan change has to happen first
    let waitingReason = null;
    if (waiting.rows[0].months > 0) {
      try {
        const target = await freeMonthsTarget(userId);
        waitingReason = target.ok ? null : target.reason;
      } catch (error) {
        console.warn(
          "[referrals] Could not read why free months are waiting:",
          error?.message,
        );
      }
    }

    return res.json({
      code,
      share_url: `${SITE_URL}/auth?mode=signup&ref=${encodeURIComponent(code)}`,
      free_months_per_referral: REFERRAL_FREE_MONTHS,
      limit: usage.limit,
      used: usage.used,
      left: usage.left,
      waiting_free_months: waiting.rows[0].months,
      waiting_reason: waitingReason,
      referrals: referrals.rows,
    });
  } catch (error) {
    return referralFailure(res, error, "Failed to load your referrals");
  }
});

// ─── Admin: every referral, newest first ─────────────────────────────────

router.get("/admin/referrals", requireAdmin, async (req, res) => {
  try {
    const referrals = await pool.query(
      `SELECT r.id, r.code, r.status, r.status_reason, r.created_at, r.decided_at,
              r.referrer_user_id, ${PHARMACY_NAME_SQL("a")} AS referrer_name,
              a.email AS referrer_email,
              r.referred_user_id, ${PHARMACY_NAME_SQL("b")} AS referred_name,
              b.email AS referred_email
         FROM referrals r
         JOIN users a ON a.id = r.referrer_user_id
         JOIN users b ON b.id = r.referred_user_id
        ORDER BY r.created_at DESC
        LIMIT 500`,
    );

    const grants = await pool.query(
      `SELECT g.id, g.user_id, ${PHARMACY_NAME_SQL("u")} AS name, u.email,
              g.months, g.reason, g.note, g.status, g.created_at, g.applied_at
         FROM free_month_grants g
         JOIN users u ON u.id = g.user_id
        ORDER BY g.created_at DESC
        LIMIT 500`,
    );

    return res.json({
      default_limit: DEFAULT_REFERRAL_MONTH_LIMIT,
      referrals: referrals.rows,
      grants: grants.rows,
    });
  } catch (error) {
    return referralFailure(res, error, "Failed to load referrals");
  }
});

// ─── Admin: one pharmacy (for the detail panel) ──────────────────────────

router.get("/admin/referrals/user/:userId", requireAdmin, async (req, res) => {
  try {
    const { userId } = req.params;

    const account = await pool.query(
      `SELECT referral_code FROM users WHERE id = $1`,
      [userId],
    );
    if (!account.rows.length)
      return res.status(404).json({ error: "Pharmacy not found" });

    const usage = await referralUsage(userId);

    const made = await pool.query(
      `SELECT r.id, r.status, r.status_reason, r.created_at, r.decided_at,
              ${PHARMACY_NAME_SQL("u")} AS name, u.email
         FROM referrals r
         JOIN users u ON u.id = r.referred_user_id
        WHERE r.referrer_user_id = $1
        ORDER BY r.created_at DESC`,
      [userId],
    );

    const referredBy = await pool.query(
      `SELECT r.id, r.status, r.created_at,
              ${PHARMACY_NAME_SQL("u")} AS name, u.email
         FROM referrals r
         JOIN users u ON u.id = r.referrer_user_id
        WHERE r.referred_user_id = $1`,
      [userId],
    );

    const grants = await pool.query(
      `SELECT id, months, reason, note, status, created_at, applied_at
         FROM free_month_grants
        WHERE user_id = $1
        ORDER BY created_at DESC`,
      [userId],
    );

    // What is on the Stripe subscription right now, and whether free
    // months can be added (the screen shows the reason when they cannot).
    const target = await freeMonthsTarget(userId);
    const free = target.subscription ? freeMonthsOn(target.subscription) : null;
    const freeNow = {
      can_give: target.ok,
      reason: target.ok ? null : target.message,
      free_bills_left: free?.freeBillsLeft || 0,
      free_until: free?.freeUntil ? new Date(free.freeUntil * 1000) : null,
    };

    return res.json({
      code: account.rows[0].referral_code,
      default_limit: DEFAULT_REFERRAL_MONTH_LIMIT,
      limit: usage.limit,
      custom_limit: usage.custom_limit,
      used: usage.used,
      left: usage.left,
      referrals: made.rows,
      referred_by: referredBy.rows[0] || null,
      grants: grants.rows,
      free_now: freeNow,
    });
  } catch (error) {
    return referralFailure(res, error, "Failed to load this pharmacy's referrals");
  }
});

// ─── Admin: give free months ─────────────────────────────────────────────
// The month already paid for carries on. The next N bills are $0, then
// normal billing goes on. Free months that are already waiting are kept
// and the new ones are added on top.

router.post("/admin/free-months", requireAdmin, async (req, res) => {
  try {
    const { userId, note } = req.body || {};
    const months = Number(req.body?.months);

    if (!userId) return res.status(400).json({ error: "Missing field: userId" });
    if (!Number.isInteger(months) || months < 1 || months > 12)
      return res
        .status(400)
        .json({ error: "Months must be a whole number from 1 to 12." });

    const cleanNote =
      typeof note === "string" && note.trim() ? note.trim().slice(0, 300) : null;

    const result = await adminGiveFreeMonths({
      userId,
      months,
      note: cleanNote,
      adminId: req.admin?.userId,
    });
    if (!result.ok) return res.status(400).json({ error: result.message });

    return res.json({
      success: true,
      free_bills_left: result.total,
      message:
        result.total === 1
          ? "Done. This pharmacy's next bill is $0."
          : `Done. This pharmacy's next ${result.total} bills are $0.`,
    });
  } catch (error) {
    return referralFailure(res, error, "Failed to give free months");
  }
});

// ─── Admin: one pharmacy's referral limit ────────────────────────────────
// limit = a number  → this pharmacy may earn that many free months from
//                     referrals in 12 months
// limit = null      → back to the normal limit

router.post("/admin/referral-limit", requireAdmin, async (req, res) => {
  try {
    const { userId } = req.body || {};
    const raw = req.body?.limit;

    if (!userId) return res.status(400).json({ error: "Missing field: userId" });

    let limit = null;
    if (raw !== null && raw !== undefined && raw !== "") {
      limit = Number(raw);
      if (!Number.isInteger(limit) || limit < 0 || limit > 120)
        return res
          .status(400)
          .json({ error: "The limit must be a whole number from 0 to 120." });
    }

    const updated = await pool.query(
      `UPDATE users SET referral_month_limit = $2 WHERE id = $1 RETURNING id`,
      [userId, limit],
    );
    if (!updated.rows.length)
      return res.status(404).json({ error: "Pharmacy not found" });

    const usage = await referralUsage(userId);
    return res.json({ success: true, ...usage });
  } catch (error) {
    return referralFailure(res, error, "Failed to save the referral limit");
  }
});

// ─── Admin: cancel a referral that has not paid out yet ──────────────────

router.post("/admin/referrals/:id/cancel", requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id))
      return res.status(400).json({ error: "Invalid referral" });

    const updated = await pool.query(
      `UPDATE referrals
          SET status = 'cancelled', status_reason = 'cancelled_by_admin',
              decided_at = NOW()
        WHERE id = $1 AND status = 'waiting'
        RETURNING id`,
      [id],
    );
    if (!updated.rows.length)
      return res.status(400).json({
        error:
          "Only a referral that is still waiting for its first payment can be cancelled.",
      });

    return res.json({ success: true });
  } catch (error) {
    return referralFailure(res, error, "Failed to cancel the referral");
  }
});

export default router;
