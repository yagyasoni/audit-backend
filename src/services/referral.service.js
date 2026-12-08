// ─────────────────────────────────────────────────────────────
// FILE: src/services/referral.service.js
//
// Referrals and free months.
//
//   "Refer a pharmacy: you both get a month free."
//
// HOW A FREE MONTH IS GIVEN
//   A Stripe coupon "100% off for N months" is put on the pharmacy's
//   subscription. The next N monthly bills come out as $0, then normal
//   billing goes on by itself. The billing date, the plan and the "active"
//   status do not change, and a $0 bill still arrives here as "invoice.paid",
//   so the access rules in webhook.js need nothing extra.
//
// TABLES (migration 20261204_referrals_free_months.sql)
//   users.referral_code / users.referral_month_limit
//   referrals          one row per pharmacy that joined with a code
//   free_month_grants  every free month given (reason: referral | admin)
//
// Used by routes/payment.routes.js and config/webhook.js.
// ─────────────────────────────────────────────────────────────

import crypto from "crypto";
import Stripe from "stripe";
import { pool } from "../config/db.js";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// How many free months one pharmacy can earn from referrals in 12 months.
// The admin can raise it for one pharmacy (users.referral_month_limit).
export const DEFAULT_REFERRAL_MONTH_LIMIT = (() => {
  const fromEnv = Number.parseInt(process.env.REFERRAL_MONTH_LIMIT, 10);
  return Number.isInteger(fromEnv) && fromEnv >= 0 ? fromEnv : 3;
})();

// One referral = one free month for each side.
export const REFERRAL_FREE_MONTHS = 1;

// The most free months that can sit on one subscription at a time.
export const MAX_FREE_MONTHS_AT_ONCE = 36;

// The longest coupon we ever make. Longer than the limit above, because a
// coupon sometimes has to run a little longer than the number of bills it
// pays for (see monthsToCover).
const LONGEST_COUPON_MONTHS = 60;

// Our free-month coupons in Stripe are named AUDITPRO_FREE_1M, _2M, ...
const FREE_COUPON_PREFIX = "AUDITPRO_FREE_";

const LIVE_STATES = ["active", "trialing"];
const ENDED_STATES = ["canceled", "incomplete_expired"];

// The tables are added by a migration. Until it has been run, the queries
// here fail with "table / column does not exist". Callers use this to carry
// on without the referral feature in that case.
export const isMissingReferralSchema = (error) =>
  error?.code === "42P01" || error?.code === "42703";

const normalizeCode = (code) =>
  String(code || "")
    .trim()
    .toUpperCase();

// =========================================
// THE PHARMACY'S OWN CODE
// Looks like REF-7KQ2M9. Letters and digits that are easy to mix up
// (0/O, 1/I/L) are left out. Made the first time it is asked for.
// =========================================

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function newReferralCode() {
  let code = "REF-";
  for (let i = 0; i < 6; i += 1)
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

export async function getOrCreateReferralCode(userId) {
  const existing = await pool.query(
    `SELECT referral_code FROM users WHERE id = $1`,
    [userId],
  );
  if (!existing.rows.length) return null; // account is gone
  if (existing.rows[0].referral_code) return existing.rows[0].referral_code;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = newReferralCode();

    // A referral code must never be the same as a trial code: both are
    // typed into the same "Have a code?" box.
    const clash = await pool.query(
      `SELECT 1 FROM trial_codes WHERE code = $1`,
      [code],
    );
    if (clash.rows.length) continue;

    try {
      const saved = await pool.query(
        `UPDATE users SET referral_code = $1
          WHERE id = $2 AND referral_code IS NULL
          RETURNING referral_code`,
        [code, userId],
      );
      if (saved.rows.length) return saved.rows[0].referral_code;

      // Another request saved a code a moment earlier: use that one.
      const again = await pool.query(
        `SELECT referral_code FROM users WHERE id = $1`,
        [userId],
      );
      return again.rows[0]?.referral_code || null;
    } catch (error) {
      if (error?.code === "23505") continue; // code already taken, try another
      throw error;
    }
  }
  throw new Error("Could not create a referral code");
}

// =========================================
// HOW MANY REFERRAL MONTHS A PHARMACY HAS USED
// Counts the free months earned from referrals in the last 12 months.
// =========================================

export async function referralUsage(userId, db = pool) {
  const { rows } = await db.query(
    `SELECT u.referral_month_limit,
            COALESCE((
              SELECT SUM(g.months) FROM free_month_grants g
               WHERE g.user_id = u.id
                 AND g.reason = 'referral'
                 AND g.status <> 'cancelled'
                 AND g.created_at > NOW() - INTERVAL '12 months'
            ), 0)::int AS used
       FROM users u WHERE u.id = $1`,
    [userId],
  );
  const row = rows[0];
  const limit = row?.referral_month_limit ?? DEFAULT_REFERRAL_MONTH_LIMIT;
  const used = row?.used ?? 0;
  return {
    limit,
    custom_limit: row?.referral_month_limit ?? null,
    used,
    left: Math.max(0, limit - used),
  };
}

// =========================================
// CHECK A REFERRAL CODE (for the pharmacy that wants to use it)
// Returns { ok: true, code, referrerUserId }
//      or { ok: false, found, reason }
//   found = false : this is not a referral code at all
//   found = true  : it is one, but this pharmacy cannot use it
// =========================================

export async function validateReferralCode(code, userId) {
  const normalized = normalizeCode(code);
  if (!normalized) return { ok: false, found: false, reason: "Invalid code" };

  const owner = await pool.query(
    `SELECT id FROM users WHERE referral_code = $1`,
    [normalized],
  );
  if (!owner.rows.length)
    return { ok: false, found: false, reason: "Invalid code" };

  const referrerUserId = owner.rows[0].id;

  if (String(referrerUserId) === String(userId))
    return {
      ok: false,
      found: true,
      reason: "You cannot use your own referral code",
    };

  // One referral per account, ever.
  const already = await pool.query(
    `SELECT 1 FROM referrals WHERE referred_user_id = $1`,
    [userId],
  );
  if (already.rows.length)
    return {
      ok: false,
      found: true,
      reason: "A referral code has already been used on this account",
    };

  // Only a pharmacy that has never had a subscription. A subscription that
  // is running, was cancelled, or started with a free trial all count.
  const NOT_NEW = "Referral codes are for new subscribers only";

  const sub = await pool.query(
    `SELECT stripe_customer_id, stripe_subscription_id, status, trial_code
       FROM subscriptions WHERE user_id = $1`,
    [userId],
  );
  const row = sub.rows[0];
  if (row) {
    if (row.stripe_subscription_id || row.trial_code || row.status === "canceled")
      return { ok: false, found: true, reason: NOT_NEW };

    // Our database forgets a subscription once it has ended. Stripe does
    // not: ask it whether this customer ever had one.
    if (row.stripe_customer_id) {
      try {
        const list = await stripe.subscriptions.list({
          customer: row.stripe_customer_id,
          status: "all",
          limit: 1,
        });
        if (list.data.length) return { ok: false, found: true, reason: NOT_NEW };
      } catch (error) {
        // The customer no longer exists in Stripe: no history to find.
        if (error?.code !== "resource_missing") throw error;
      }
    }
  }

  return { ok: true, code: normalized, referrerUserId };
}

// =========================================
// THE STRIPE COUPON "100% OFF FOR N MONTHS"
// Made in Stripe the first time it is needed, then reused. Using a fixed
// id per length (AUDITPRO_FREE_1M, _2M, ...) means nothing has to be set
// up by hand in the Stripe dashboard, in test mode or in live mode.
// =========================================

// Coupons we have seen in Stripe, with the time we last looked. After ten
// minutes a coupon is looked up again, so one that was deleted or changed by
// hand in the Stripe dashboard is noticed without restarting the server.
const couponCache = new Map(); // coupon id → time checked (ms)
const COUPON_RECHECK_MS = 10 * 60 * 1000;

// Forget a coupon, so the next use looks it up (and makes it) again.
export const forgetFreeMonthsCoupon = (id) => couponCache.delete(id);

// Stripe's answer when a coupon we tried to use is not there (someone
// deleted it in the Stripe dashboard).
export const isMissingCoupon = (error) =>
  error?.code === "resource_missing" &&
  /coupon/i.test(`${error?.param || ""} ${error?.message || ""}`);

// A coupon with our name must really be "100% off for N months". If one was
// made by hand with other settings, stop here instead of giving a wrong
// discount.
function checkFreeMonthsCoupon(coupon, months) {
  const right =
    coupon.percent_off === 100 &&
    coupon.duration === "repeating" &&
    coupon.duration_in_months === months &&
    coupon.valid !== false;
  if (!right)
    throw new Error(
      `Stripe coupon ${coupon.id} exists but is not "100% off for ${months} month(s)". Delete it in Stripe; the server makes the right one by itself.`,
    );
}

export async function ensureFreeMonthsCoupon(months) {
  const count = Number.parseInt(months, 10);
  if (!Number.isInteger(count) || count < 1 || count > LONGEST_COUPON_MONTHS)
    throw new Error(`Free months must be between 1 and ${LONGEST_COUPON_MONTHS}`);

  const id = `${FREE_COUPON_PREFIX}${count}M`;
  const checkedAt = couponCache.get(id);
  if (checkedAt && Date.now() - checkedAt < COUPON_RECHECK_MS) return id;

  try {
    const found = await stripe.coupons.retrieve(id);
    checkFreeMonthsCoupon(found, count);
    couponCache.set(id, Date.now());
    return id;
  } catch (error) {
    if (error?.code !== "resource_missing") throw error;
  }

  try {
    await stripe.coupons.create({
      id,
      name: count === 1 ? "1 free month" : `${count} free months`,
      percent_off: 100,
      duration: "repeating",
      duration_in_months: count,
    });
  } catch (error) {
    // Two requests made it at the same moment: the coupon exists now.
    if (error?.code !== "resource_already_exists") throw error;
  }
  couponCache.set(id, Date.now());
  return id;
}

// =========================================
// FREE MONTHS ALREADY ON A SUBSCRIPTION
// Reads our own coupon from a subscription that was fetched with
// { expand: ["discounts"] }.
//   freeUntil     : when the discount stops (seconds), or null
//   freeBillsLeft : how many coming monthly bills are still $0
// =========================================

const couponIdOf = (discount) => {
  const coupon = discount?.source?.coupon ?? discount?.coupon ?? null;
  return typeof coupon === "string" ? coupon : coupon?.id || null;
};

const isFreeMonthDiscount = (discount) =>
  typeof discount === "object" &&
  String(couponIdOf(discount) || "").startsWith(FREE_COUPON_PREFIX);

const periodEndOf = (subscription) =>
  subscription?.current_period_end ??
  subscription?.items?.data?.[0]?.current_period_end ??
  null;

const lastDayOfMonth = (date) =>
  new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
  ).getUTCDate();

// Same day next month(s); the 31st falls back to the last day of a short
// month. "day" is the day of the month to land on, when that is not the day
// of "date" itself (see billingDay).
function addMonths(date, months, day = date.getUTCDate()) {
  const result = new Date(date.getTime());
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  result.setUTCDate(Math.min(day, lastDayOfMonth(result)));
  return result;
}

// Stripe bills on the same day every month: the day the subscription
// started (its "billing anchor"). In a month that is too short it bills on
// the last day, and goes back to the real day afterwards: started on the
// 31st → Feb 28, then Mar 31, Apr 30, May 31.
// "first" is the next bill; the anchor is only trusted when that bill really
// falls on it.
function billingDay(first, anchor) {
  const own = first.getUTCDate();
  if (!anchor) return own;
  const anchorDay = new Date(anchor * 1000).getUTCDate();
  return Math.min(anchorDay, lastDayOfMonth(first)) === own ? anchorDay : own;
}

// How many monthly bills, starting with the one on "nextBill", fall before
// "until"? (both in seconds; "anchor" = the subscription's
// billing_cycle_anchor) A bill on the exact second a coupon stops is not
// covered by it (checked against Stripe in test mode).
function billsBefore(nextBill, until, anchor = null) {
  if (!nextBill || !until) return 0;
  const first = new Date(nextBill * 1000);
  const day = billingDay(first, anchor);
  let count = 0;
  while (count < 120 && addMonths(first, count, day).getTime() < until * 1000)
    count += 1;
  return count;
}

// How long must a coupon that starts NOW run to make the next "bills" bills
// free? The answer is the shortest coupon that covers at least that many.
// A Stripe coupon counts months from the moment it is added, not bills.
// Almost always the answer is simply "bills" months. It is longer in two
// cases, which would otherwise lose a free month without anyone noticing:
//   - the next bill is more than a month away (a long free trial)
//   - the coupon is added on the very second a billing period starts
// ("now" is in seconds; pass the time Stripe stamped to get its exact answer.)
export function monthsToCover(
  nextBill,
  bills,
  anchor = null,
  now = Date.now() / 1000,
) {
  if (!nextBill) return bills;
  // Stripe keeps times in whole seconds.
  const start = new Date(Math.floor(now) * 1000);
  for (
    let months = Math.max(1, bills - 1);
    months <= LONGEST_COUPON_MONTHS;
    months += 1
  ) {
    const until = addMonths(start, months).getTime() / 1000;
    if (billsBefore(nextBill, until, anchor) >= bills) return months;
  }
  return LONGEST_COUPON_MONTHS;
}

export function freeMonthsOn(subscription) {
  const discounts = Array.isArray(subscription?.discounts)
    ? subscription.discounts
    : [];
  const ours = discounts.find(isFreeMonthDiscount);
  const freeUntil = ours?.end ?? null;

  const freeBillsLeft = subscription?.cancel_at_period_end
    ? 0
    : billsBefore(
        periodEndOf(subscription),
        freeUntil,
        subscription?.billing_cycle_anchor,
      );

  return {
    discountId: ours?.id || null,
    couponId: ours ? couponIdOf(ours) : null,
    freeFrom: ours?.start ?? null,
    freeUntil,
    freeBillsLeft,
    otherDiscountIds: discounts
      .filter((d) => typeof d === "object" && d?.id && d !== ours)
      .map((d) => d.id),
  };
}

// =========================================
// WHICH GRANTS ARE ALREADY ON A SUBSCRIPTION
// The change that puts the coupon on a Stripe subscription also writes the
// ids of the grants it covers on that subscription (its "metadata"). Stripe
// saves both together. If the change reached Stripe but could not be saved
// in our database afterwards (connection lost, server restarted, Stripe's
// answer never arrived), the next try reads this note and does not add the
// same months a second time.
// =========================================

const GRANTS_NOTE = "free_month_grants";

const grantsNotedOn = (subscription) =>
  new Set(
    String(subscription?.metadata?.[GRANTS_NOTE] || "")
      .split(",")
      .filter(Boolean),
  );

function grantsNote(grants) {
  let note = "";
  for (const grant of grants) {
    const longer = note ? `${note},${grant.id}` : String(grant.id);
    if (longer.length > 480) break; // Stripe allows 500 characters
    note = longer;
  }
  return note;
}

// =========================================
// IS THIS PHARMACY INSIDE ITS FREE MONTHS RIGHT NOW?
// True when a free-month coupon is on the subscription, or when the bill
// for the month that is running came out as $0 because of a discount.
// Needs a subscription fetched with
// { expand: ["discounts", "latest_invoice"] }.
//
// Used when a pharmacy upgrades its plan: inside free months the plan is
// simply switched, with nothing charged or credited for the days left in
// the month. Stripe's usual part-month sums go wrong there (checked in test
// mode): it gives money back for the month already paid and charges $0 for
// the new plan, which leaves the pharmacy with a credit it never paid for.
// =========================================

export function insideFreeMonths(subscription) {
  if (freeMonthsOn(subscription).discountId) return true;

  const bill = subscription?.latest_invoice;
  return (
    !!bill &&
    typeof bill === "object" &&
    bill.total === 0 &&
    Number(bill.subtotal) > 0
  );
}

// =========================================
// DISCOUNTS TO CARRY THROUGH A PLANNED DOWNGRADE
// A downgrade is held in a Stripe "schedule" with two steps: the current
// plan until the end of the paid month, then the new plan. A schedule sets
// the discounts of each step itself, so the discounts that are on the
// subscription (free months, a promo code) have to be named in the steps or
// they are lost.
//   untilChange : every discount on the subscription now
//   afterChange : only those still running when the new plan starts
// Stripe refuses a step that names a discount which has run out by the time
// that step starts (checked in test mode). That is the normal case for a
// pharmacy in its free first month: its discount ends on the very second
// the month ends.
// Needs a subscription fetched with { expand: ["discounts"] };
// "changeAt" = when the new plan starts (seconds).
// =========================================

export function discountsForPlanChange(subscription, changeAt) {
  const discounts = (subscription?.discounts || []).filter(Boolean);
  const idOf = (d) => (typeof d === "string" ? d : d.id);
  const endOf = (d) => (typeof d === "string" ? null : (d.end ?? null));
  const named = (list) =>
    list.map((d) => ({ discount: idOf(d) })).filter((d) => d.discount);

  return {
    untilChange: named(discounts),
    afterChange: named(
      discounts.filter((d) => {
        const end = endOf(d);
        return !end || end > changeAt;
      }),
    ),
  };
}

// =========================================
// A PLANNED DOWNGRADE THAT HAS ALREADY HAPPENED
// A downgrade is held in a Stripe "schedule" with two steps: the current
// plan until the end of the paid month, then the new plan. Stripe leaves
// the schedule on the subscription for one more month after the plan has
// changed. In that last step it has nothing left to do, and taking it off
// ("release") changes nothing on the subscription.
// =========================================

const scheduleIdOf = (subscription) =>
  typeof subscription?.schedule === "string"
    ? subscription.schedule
    : subscription?.schedule?.id || null;

async function planChangeIsDone(scheduleId) {
  const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId);
  const phases = schedule.phases || [];
  const last = phases[phases.length - 1];
  return (
    schedule.status === "active" &&
    // "release" = the subscription simply carries on afterwards. A schedule
    // that is set to cancel the subscription at its end is left alone.
    schedule.end_behavior === "release" &&
    !!last &&
    schedule.current_phase?.start_date === last.start_date
  );
}

// =========================================
// CAN FREE MONTHS BE PUT ON THIS PHARMACY RIGHT NOW?
// Returns { ok: true, subscription } or { ok: false, reason, message }.
// "subscription" is the live Stripe subscription with its discounts (also
// given with ok: false when the subscription exists but cannot take them).
//
// finishPlanChange: true is passed by the code that is about to add the
// free months. A schedule whose plan change has already happened is then
// taken off first (see above). Without it nothing is changed in Stripe.
// db: the database connection to use (a caller that is inside a transaction
// passes its own, so it never needs a second one).
// =========================================

export async function freeMonthsTarget(
  userId,
  { finishPlanChange = false, db = pool } = {},
) {
  const { rows } = await db.query(
    `SELECT stripe_subscription_id FROM subscriptions WHERE user_id = $1`,
    [userId],
  );
  const subscriptionId = rows[0]?.stripe_subscription_id;
  if (!subscriptionId)
    return {
      ok: false,
      reason: "no_subscription",
      message:
        "This pharmacy has no paid subscription running. Free months can only be added to a paid subscription.",
    };

  let subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId, {
      expand: ["discounts"],
    });
  } catch (error) {
    if (error?.code === "resource_missing")
      return {
        ok: false,
        reason: "no_subscription",
        message: "This pharmacy's subscription no longer exists in Stripe.",
      };
    throw error;
  }

  if (ENDED_STATES.includes(subscription.status))
    return {
      ok: false,
      reason: "no_subscription",
      message: "This pharmacy's subscription has ended.",
    };

  if (!LIVE_STATES.includes(subscription.status))
    return {
      ok: false,
      subscription,
      reason: "not_paid",
      message:
        "This pharmacy's last payment has not gone through. Free months can be added once it is paid.",
    };

  if (subscription.cancel_at_period_end)
    return {
      ok: false,
      subscription,
      reason: "cancelling",
      message:
        "This pharmacy has cancelled and its subscription stops at the end of the current period, so there is no next bill to make free.",
    };

  // A planned downgrade is held in a Stripe "schedule". While the plan
  // change is still to come, Stripe replaces the subscription's discounts
  // when it happens, so a free month added now would be lost (checked in
  // test mode). It is added once the plan change is done (see
  // applyPendingGrants, which runs on every subscription event).
  const scheduleId = scheduleIdOf(subscription);
  if (scheduleId) {
    const planChangeWaiting = {
      ok: false,
      reason: "plan_change_scheduled",
      message:
        "This pharmacy has a plan change scheduled. Free months can be added after the plan change has happened.",
    };

    if (!(await planChangeIsDone(scheduleId)))
      return { ...planChangeWaiting, subscription };

    if (finishPlanChange) {
      try {
        await stripe.subscriptionSchedules.release(scheduleId);
      } catch (error) {
        // Stripe took the schedule off by itself a moment ago. Whether it
        // is really gone is checked just below.
        if (error?.type !== "StripeInvalidRequestError") throw error;
      }
      subscription = await stripe.subscriptions.retrieve(subscriptionId, {
        expand: ["discounts"],
      });
      if (scheduleIdOf(subscription))
        return { ...planChangeWaiting, subscription };
    }
  }

  return { ok: true, subscription };
}

// =========================================
// PUT WAITING FREE MONTHS ON THE SUBSCRIPTION
// Takes every grant of this pharmacy that is still "pending" and puts the
// months on its Stripe subscription as one coupon. Months add up: free
// months that are already there and not yet used are kept.
//
// Safe to call at any time and more than once: with nothing pending, or
// with no subscription to put it on, it does nothing and the grants stay
// pending for the next call.
// Returns { applied: <months added now>, reason?, message? }.
// =========================================

export async function applyPendingGrants(userId) {
  if (!userId) return { applied: 0 };

  const waiting = await pool.query(
    `SELECT 1 FROM free_month_grants
      WHERE user_id = $1 AND status = 'pending' LIMIT 1`,
    [userId],
  );
  if (!waiting.rows.length) return { applied: 0 };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // One at a time per pharmacy. Without this, two payments that arrive in
    // the same second (two referred pharmacies paying together) would both
    // read the subscription, both add their month to what they read, and the
    // second would overwrite the first: one free month lost. The lock is
    // given back by COMMIT / ROLLBACK.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `free-months:${userId}`,
    ]);

    const { rows: grants } = await client.query(
      `SELECT id, months FROM free_month_grants
        WHERE user_id = $1 AND status = 'pending'
        ORDER BY id
        FOR UPDATE`,
      [userId],
    );
    if (!grants.length) {
      await client.query("ROLLBACK");
      return { applied: 0 };
    }

    // The subscription is read only now, inside the lock, so it already
    // shows what an earlier call has just put on it.
    const target = await freeMonthsTarget(userId, {
      finishPlanChange: true,
      db: client,
    });
    if (!target.ok) {
      await client.query("ROLLBACK");
      return { applied: 0, reason: target.reason, message: target.message };
    }
    const { subscription } = target;

    const current = freeMonthsOn(subscription);

    // Grants that an earlier try already put on this subscription, but could
    // not mark as done here (see grantsNotedOn). Their months are there:
    // they are only marked as done now, not added again.
    const alreadyOn = grantsNotedOn(subscription);
    const adding = grants
      .filter((g) => !alreadyOn.has(String(g.id)))
      .reduce((sum, g) => sum + g.months, 0);

    // "total" = how many coming bills are free once this is done. The coupon
    // is made long enough to really cover that many bills.
    const total = Math.min(
      current.freeBillsLeft + adding,
      MAX_FREE_MONTHS_AT_ONCE,
    );
    // Any other discount on the subscription (a promo code, for example)
    // is kept. Our own older free-month coupon is replaced by the longer one.
    const putCoupon = async (months) => {
      const id = await ensureFreeMonthsCoupon(months);
      const send = () =>
        stripe.subscriptions.update(subscription.id, {
          discounts: [
            ...current.otherDiscountIds.map((other) => ({ discount: other })),
            { coupon: id },
          ],
          // Stripe adds this to the subscription's other notes (the user id
          // and so on stay as they are).
          metadata: { [GRANTS_NOTE]: grantsNote(grants) },
          expand: ["discounts"],
        });

      let updated;
      try {
        updated = await send();
      } catch (error) {
        // The coupon was deleted in the Stripe dashboard a moment ago: make
        // it again and try once more.
        if (!isMissingCoupon(error)) throw error;
        forgetFreeMonthsCoupon(id);
        await ensureFreeMonthsCoupon(months);
        updated = await send();
      }
      const now = freeMonthsOn(updated);
      return { id, covered: now.freeBillsLeft, stampedAt: now.freeFrom };
    };

    const nextBill = periodEndOf(subscription);
    const anchor = subscription.billing_cycle_anchor;

    // What is on the subscription when this is done. With nothing new to add
    // (every waiting grant is already there) Stripe is not touched at all.
    let coupon = { id: current.couponId, covered: current.freeBillsLeft };

    if (adding > 0) {
      // The length is first worked out from our own clock. Stripe stamps
      // the coupon with its clock, and reports back which bills it covers.
      // If a bill ended up just inside or outside, the length is worked out
      // again from the time Stripe really stamped, and the coupon is put on
      // again.
      let months = monthsToCover(nextBill, total, anchor);
      coupon = await putCoupon(months);
      for (let tries = 0; tries < 3 && coupon.covered !== total; tries += 1) {
        const exact = coupon.stampedAt
          ? monthsToCover(nextBill, total, anchor, coupon.stampedAt)
          : months + (total - coupon.covered);
        // Already the shortest coupon that is enough (see the note below).
        if (exact === months) break;
        months = exact;
        coupon = await putCoupon(months);
      }
      // Never leave a pharmacy short of a month it was given.
      for (
        let tries = 0;
        tries < 2 && coupon.covered < total && months < LONGEST_COUPON_MONTHS;
        tries += 1
      ) {
        months = Math.min(
          months + (total - coupon.covered),
          LONGEST_COUPON_MONTHS,
        );
        coupon = await putCoupon(months);
      }
      // A coupon runs in whole calendar months from the second it is added.
      // Around the end of a month (a pharmacy billed on the 28th-31st, or a
      // coupon added on the 29th-31st) one month more can add two bills at
      // once, so no length gives exactly the number wanted. The pharmacy
      // then gets one free bill extra, never one too few, and the number
      // that is returned and shown on the screens is the real one.
      if (coupon.covered !== total)
        console.warn(
          `⚠️  Free months: wanted ${total} free bill(s) for user ${userId}, the coupon covers ${coupon.covered}`,
        );
    }
    const couponId = coupon.id;
    const given = grants.reduce((sum, g) => sum + g.months, 0);

    await client.query(
      `UPDATE free_month_grants
          SET status = 'applied', applied_at = NOW(),
              stripe_subscription_id = $2, stripe_coupon_id = $3
        WHERE id = ANY($1::int[])`,
      [grants.map((g) => g.id), subscription.id, couponId],
    );
    await client.query("COMMIT");

    console.log(
      adding > 0
        ? `🎁 Free months: +${adding} for user ${userId} (sub ${subscription.id}, next ${coupon.covered} bill(s) free)`
        : `🎁 Free months: ${given} for user ${userId} were already on sub ${subscription.id}, now marked as done`,
    );
    return { applied: given, total: coupon.covered };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// =========================================
// ADMIN: GIVE FREE MONTHS
// Only for a pharmacy with a paid subscription that is running. The grant
// is saved and put on the subscription in one go; if Stripe refuses,
// nothing is kept.
// Returns { ok: true, total } or { ok: false, message }.
// =========================================

export async function adminGiveFreeMonths({ userId, months, note, adminId }) {
  const target = await freeMonthsTarget(userId);
  if (!target.ok) return { ok: false, message: target.message };

  const current = freeMonthsOn(target.subscription);
  if (current.freeBillsLeft + months > MAX_FREE_MONTHS_AT_ONCE)
    return {
      ok: false,
      message: `This pharmacy already has ${current.freeBillsLeft} free month(s) waiting. The most at one time is ${MAX_FREE_MONTHS_AT_ONCE}.`,
    };

  const inserted = await pool.query(
    `INSERT INTO free_month_grants (user_id, months, reason, granted_by, note)
     VALUES ($1, $2, 'admin', $3, $4)
     RETURNING id`,
    [userId, months, adminId || null, note || null],
  );
  const grantId = inserted.rows[0].id;

  try {
    const result = await applyPendingGrants(userId);
    if (result.applied) return { ok: true, total: result.total };

    // Not added by this call. Another request in the same second can have
    // added it: a payment event for this pharmacy puts on every month that
    // is waiting, this one included.
    const saved = await pool.query(
      `SELECT status FROM free_month_grants WHERE id = $1`,
      [grantId],
    );
    if (saved.rows[0]?.status === "applied") {
      const now = await freeMonthsTarget(userId);
      return {
        ok: true,
        total: now.subscription
          ? freeMonthsOn(now.subscription).freeBillsLeft
          : months,
      };
    }

    await pool.query(
      `DELETE FROM free_month_grants WHERE id = $1 AND status = 'pending'`,
      [grantId],
    );
    return {
      ok: false,
      message: result.message || "The free months could not be added.",
    };
  } catch (error) {
    // Something failed after the grant was saved, and Stripe may or may not
    // have taken the change. One more try settles it either way: months that
    // are already on the subscription are noted there (see grantsNotedOn) and
    // are not added twice.
    try {
      const again = await applyPendingGrants(userId);
      if (again.applied) return { ok: true, total: again.total };
    } catch {
      // still failing: give up below and report the first error
    }
    await pool
      .query(
        `DELETE FROM free_month_grants WHERE id = $1 AND status = 'pending'`,
        [grantId],
      )
      .catch(() => {});
    throw error;
  }
}

// =========================================
// WEBHOOK: REMEMBER WHO REFERRED A NEW SUBSCRIBER
// Checkout writes the referral code and the referrer's id on the Stripe
// subscription (metadata). The first event for that subscription saves the
// referral row; later events find it already there and change nothing.
// =========================================

export async function recordReferral(subscription) {
  const metadata = subscription?.metadata || {};
  const code = normalizeCode(metadata.referralCode);
  const referrerUserId = metadata.referrerUserId;
  const referredUserId =
    metadata.userId || metadata.userid || metadata.user_id;

  if (!code || !referrerUserId || !referredUserId) return;
  if (String(referrerUserId) === String(referredUserId)) return;

  try {
    const saved = await pool.query(
      `INSERT INTO referrals
         (referrer_user_id, referred_user_id, code, referred_subscription_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (referred_user_id) DO NOTHING
       RETURNING id`,
      [referrerUserId, referredUserId, code, subscription.id],
    );
    if (saved.rows.length)
      console.log(
        `🤝 Referral saved: ${referredUserId} joined with ${code} (referrer ${referrerUserId})`,
      );
  } catch (error) {
    // 23503: the referrer's (or the new pharmacy's) account was deleted in
    // the meantime. There is nobody to reward.
    if (error?.code === "23503") {
      console.warn(`⚠️  Referral ${code} not saved: an account no longer exists`);
      return;
    }
    throw error;
  }
}

// =========================================
// SAME CARD CHECK
// A referral paid with the referrer's own card earns nothing: it is most
// likely the same person with a second account. Stripe gives every card a
// "fingerprint" that is the same wherever that card is used.
// =========================================

async function cardFingerprints(customerId) {
  const prints = new Set();
  if (!customerId) return prints;
  try {
    const cards = await stripe.paymentMethods.list({
      customer: customerId,
      type: "card",
      limit: 100,
    });
    for (const method of cards.data)
      if (method.card?.fingerprint) prints.add(method.card.fingerprint);
  } catch (error) {
    if (error?.code !== "resource_missing") throw error;
  }
  return prints;
}

async function paidWithReferrersCard(referredCustomerId, referrerUserId) {
  const { rows } = await pool.query(
    `SELECT stripe_customer_id FROM subscriptions WHERE user_id = $1`,
    [referrerUserId],
  );
  const referrerCustomerId = rows[0]?.stripe_customer_id;
  if (!referrerCustomerId || !referredCustomerId) return false;
  if (referrerCustomerId === referredCustomerId) return true;

  const [theirs, mine] = await Promise.all([
    cardFingerprints(referredCustomerId),
    cardFingerprints(referrerCustomerId),
  ]);
  for (const print of theirs) if (mine.has(print)) return true;
  return false;
}

// =========================================
// WEBHOOK: A REFERRED PHARMACY PAID A BILL
// The referrer is rewarded on the new pharmacy's FIRST REAL payment (a bill
// above $0). Its first month is free, so that is normally its second bill.
//
// Decided once, inside one database transaction:
//   same card as the referrer        → cancelled, no reward
//   referrer is at the 12-month cap  → cap_reached, no reward
//   otherwise                        → rewarded, 1 free month for the referrer
// The free month is then put on the referrer's subscription. If the referrer
// has no running subscription, it waits (status "pending") and is added the
// next time one of their subscription events arrives.
//
// The decision is made on this one payment event and on no other. If it
// cannot be made (the database or Stripe fails for a moment), the error is
// marked with mustBeSentAgain: the webhook then answers Stripe with an
// error, and Stripe sends the same event again a little later.
// =========================================

// Marks an error from a step that only this event can do.
const sendAgain = (error) => {
  try {
    error.mustBeSentAgain = true;
  } catch {
    /* an error that cannot be marked is passed on as it is */
  }
  return error;
};

// True for an error after which Stripe has to send the event again.
export const mustBeSentAgain = (error) => error?.mustBeSentAgain === true;

export async function handleReferredPayment(subscription, invoice) {
  if (!(Number(invoice?.amount_paid) > 0)) return;

  const metadata = subscription?.metadata || {};
  const referredUserId =
    metadata.userId || metadata.userid || metadata.user_id;
  if (!referredUserId) return;

  let referral;
  try {
    referral = await decideReferral(subscription, referredUserId);
  } catch (error) {
    throw sendAgain(error);
  }

  // Also on a repeat of this event: if the free month was saved but could
  // not be put on the referrer's subscription last time, try again. (A
  // failure here needs no repeat: the month is saved and is added by the
  // referrer's next subscription event.)
  if (referral?.status === "rewarded")
    await applyPendingGrants(referral.referrer_user_id);
}

// Decides a waiting referral (see above) and returns the referral row, or
// null when this pharmacy did not join with a referral code.
async function decideReferral(subscription, referredUserId) {
  const found = await pool.query(
    `SELECT id, referrer_user_id, status FROM referrals
      WHERE referred_user_id = $1`,
    [referredUserId],
  );
  const referral = found.rows[0];
  if (!referral) return null;

  if (referral.status === "waiting") {
    const customerId =
      typeof subscription.customer === "string"
        ? subscription.customer
        : subscription.customer?.id;
    const sameCard = await paidWithReferrersCard(
      customerId,
      referral.referrer_user_id,
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Lock the referrer first: two of their referrals paying at the same
      // moment are counted one after the other, so the cap holds.
      await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [
        referral.referrer_user_id,
      ]);
      const locked = await client.query(
        `SELECT status FROM referrals WHERE id = $1 FOR UPDATE`,
        [referral.id],
      );

      if (locked.rows[0]?.status === "waiting") {
        const usage = await referralUsage(referral.referrer_user_id, client);

        let status = "rewarded";
        let reason = null;
        if (sameCard) {
          status = "cancelled";
          reason = "same_card";
        } else if (usage.used + REFERRAL_FREE_MONTHS > usage.limit) {
          status = "cap_reached";
          reason = `limit_${usage.limit}_in_12_months`;
        }

        if (status === "rewarded")
          await client.query(
            `INSERT INTO free_month_grants (user_id, months, reason, referral_id)
             VALUES ($1, $2, 'referral', $3)`,
            [referral.referrer_user_id, REFERRAL_FREE_MONTHS, referral.id],
          );

        await client.query(
          `UPDATE referrals
              SET status = $2, status_reason = $3, decided_at = NOW()
            WHERE id = $1`,
          [referral.id, status, reason],
        );
        referral.status = status;
        console.log(
          `🤝 Referral ${referral.id}: ${status}${reason ? ` (${reason})` : ""}`,
        );
      } else {
        referral.status = locked.rows[0]?.status;
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return referral;
}

// =========================================
// WEBHOOK: A REFERRED PHARMACY LEFT BEFORE PAYING
// Its subscription ended while the referral was still waiting for the first
// real payment: no reward.
//
// "Still waiting" can also mean that the pharmacy did pay, but the payment
// event could not be handled at the time. So Stripe is asked first whether
// this subscription has a paid bill above $0. If it has, the referral is
// decided now as it would have been then, and is not written off.
// =========================================

export async function cancelWaitingReferral(stripeSubscriptionId) {
  if (!stripeSubscriptionId) return;

  const waiting = await pool.query(
    `SELECT 1 FROM referrals
      WHERE referred_subscription_id = $1 AND status = 'waiting'`,
    [stripeSubscriptionId],
  );
  if (!waiting.rows.length) return;

  const bills = await stripe.invoices.list({
    subscription: stripeSubscriptionId,
    status: "paid",
    limit: 100,
  });
  const realBill = bills.data.find((bill) => Number(bill.amount_paid) > 0);
  if (realBill) {
    const subscription =
      await stripe.subscriptions.retrieve(stripeSubscriptionId);
    await handleReferredPayment(subscription, realBill);
    return;
  }

  await pool.query(
    `UPDATE referrals
        SET status = 'cancelled', status_reason = 'left_before_first_payment',
            decided_at = NOW()
      WHERE referred_subscription_id = $1 AND status = 'waiting'`,
    [stripeSubscriptionId],
  );
}
