// ─────────────────────────────────────────────────────────────
// FILE: src/services/freeTier.service.js
//
// Counting for the free tier (limits: src/config/freeTier.js, tables:
// migrations/20261223_free_tier.sql). Every "claim" is one statement or one
// locked transaction, so two requests at the same moment can never both
// take the last free use.
// ─────────────────────────────────────────────────────────────

import { pool } from "../config/db.js";
import { FREE_TIER } from "../config/freeTier.js";

// ── Free reports ─────────────────────────────────────────────

// Takes one free report creation. False when the account has none left.
export async function claimFreeReport(userId) {
  if (FREE_TIER.reports <= 0) return false;
  const { rows } = await pool.query(
    `INSERT INTO free_tier_usage (user_id, reports_created)
     VALUES ($1, 1)
     ON CONFLICT (user_id) DO UPDATE
       SET reports_created = free_tier_usage.reports_created + 1,
           updated_at      = NOW()
       WHERE free_tier_usage.reports_created < $2
     RETURNING reports_created`,
    [userId, FREE_TIER.reports],
  );
  return rows.length > 0;
}

// Gives a claimed creation back (the report could not be created after all).
export async function releaseFreeReport(userId) {
  await pool.query(
    `UPDATE free_tier_usage
        SET reports_created = GREATEST(reports_created - 1, 0),
            updated_at      = NOW()
      WHERE user_id = $1`,
    [userId],
  );
}

// ── Free drug lookups ────────────────────────────────────────

// The same drug typed in another case, or the same NDC with dashes, is one
// lookup.
export function drugLookupKey({ ingredient, ndc }) {
  // Same reading as the lookup query, RIGHT(LPAD(digits, 11, '0'), 10):
  // LPAD keeps only the first 11 digits of a longer value, so extra digits
  // typed after an NDC must not make a different key.
  const digits = String(ndc ?? "").replace(/\D/g, "").slice(0, 11);
  if (digits) return `NDC:${digits.padStart(11, "0").slice(-10)}`;
  const name = String(ingredient ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();
  return name ? `DRUG:${name.slice(0, 200)}` : "";
}

// Whether this account may look `key` up:
//   "seen"  it has looked it up before (nothing is used)
//   "new"   it had a free lookup left, which is now used
//   false   no free lookup left
export async function claimFreeDrugLookup(userId, key) {
  if (!key) return false;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One account at a time, so two different drugs asked for at the same
    // moment cannot both take the last free lookup.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
      `free-drug-lookup:${userId}`,
    ]);

    const seen = await client.query(
      `SELECT 1 FROM free_drug_lookups WHERE user_id = $1 AND lookup_key = $2`,
      [userId, key],
    );
    let allowed = seen.rows.length > 0 ? "seen" : false;

    if (!allowed) {
      const used = await client.query(
        `SELECT COUNT(*)::int AS n FROM free_drug_lookups WHERE user_id = $1`,
        [userId],
      );
      if (used.rows[0].n < FREE_TIER.drugLookups) {
        await client.query(
          `INSERT INTO free_drug_lookups (user_id, lookup_key) VALUES ($1, $2)`,
          [userId, key],
        );
        allowed = "new";
      }
    }

    await client.query("COMMIT");
    return allowed;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Gives a lookup back: it found no drug, or it failed. A typing mistake
// must not cost one of the free lookups.
export async function releaseFreeDrugLookup(userId, key) {
  await pool.query(
    `DELETE FROM free_drug_lookups WHERE user_id = $1 AND lookup_key = $2`,
    [userId, key],
  );
}

// ── What the website shows ───────────────────────────────────

// The limits and how much of them this account has used. Sent with the
// subscription (GET /pay/subscription/:userId) so the pages need no extra
// request.
export async function freeTierStatus(userId) {
  const [usage, lookups] = await Promise.all([
    pool.query(
      `SELECT reports_created FROM free_tier_usage WHERE user_id = $1`,
      [userId],
    ),
    pool.query(
      `SELECT COUNT(*)::int AS n FROM free_drug_lookups WHERE user_id = $1`,
      [userId],
    ),
  ]);

  return {
    limits: {
      reports: FREE_TIER.reports,
      report_rows: FREE_TIER.reportRows,
      leads: FREE_TIER.leads,
      drug_lookups: FREE_TIER.drugLookups,
      trial_days: FREE_TIER.trialDays,
    },
    usage: {
      reports_created: usage.rows[0]?.reports_created ?? 0,
      drug_lookups_used: lookups.rows[0]?.n ?? 0,
    },
  };
}

// ── Automatic free trial ─────────────────────────────────────

// A pharmacy gets the free trial at checkout without typing a code when it
// has never had a trial and never had a subscription:
//   trial_code               set once a trial was given, kept for ever
//   stripe_subscription_id   set while a subscription exists
//   status 'canceled'        a subscription existed and ended
// A row left by a checkout that was never paid (status 'inactive') does not
// count as a subscription. Pass `stripe` (checkout does) to also check the
// customer's history in Stripe; without it only our own row is read.
export async function autoTrialAvailable(userId, stripe = null) {
  if (FREE_TIER.trialDays <= 0) return false;
  const { rows } = await pool.query(
    `SELECT trial_code, stripe_subscription_id, stripe_customer_id, status
       FROM subscriptions WHERE user_id = $1`,
    [userId],
  );
  const sub = rows[0];
  if (!sub) return true;
  if (sub.trial_code || sub.stripe_subscription_id || sub.status === "canceled")
    return false;

  // Our row can lose the trace of an ended subscription (an admin grant sets
  // the status back to active). Stripe keeps it: at checkout, ask Stripe
  // whether this customer ever had a subscription. Same check as for a
  // referral code (referral.service.js).
  if (stripe && sub.stripe_customer_id) {
    try {
      const list = await stripe.subscriptions.list({
        customer: sub.stripe_customer_id,
        status: "all",
        limit: 1,
      });
      if (list.data.length) return false;
    } catch (error) {
      // The customer no longer exists in Stripe: no history to find.
      if (error?.code !== "resource_missing") throw error;
    }
  }
  return true;
}
