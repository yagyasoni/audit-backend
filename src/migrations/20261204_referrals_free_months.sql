-- Referrals and free months (2026-12-04)
--
-- "Refer a pharmacy: you both get a month free."
--
--   users.referral_code         each pharmacy's own code (made the first time
--                               the pharmacy opens "Refer & Earn")
--   users.referral_month_limit  how many free months this pharmacy may earn
--                               from referrals in 12 months. NULL = the
--                               normal limit (3, or REFERRAL_MONTH_LIMIT).
--                               The admin raises it for one pharmacy here.
--   referrals                   one row per pharmacy that joined with a code
--   free_month_grants           every free month given, by a referral or by
--                               the admin
--
-- Run once with:
--   node src/scripts/runSql.js src/migrations/20261204_referrals_free_months.sql
-- Safe to run again: every statement is "IF NOT EXISTS".

ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT;

ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_month_limit INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS users_referral_code_key
  ON users (referral_code);

-- status:
--   waiting      joined with the code, has not paid a real bill yet
--   rewarded     first real bill paid, the referrer got a free month
--   cap_reached  first real bill paid, but the referrer was at the limit
--   cancelled    no reward (left before paying, same card, or the admin)
CREATE TABLE IF NOT EXISTS referrals (
  id                       SERIAL PRIMARY KEY,
  referrer_user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  referred_user_id         UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  code                     TEXT NOT NULL,
  status                   TEXT NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'rewarded', 'cap_reached', 'cancelled')),
  status_reason            TEXT,
  referred_subscription_id TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at               TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS referrals_referrer_idx
  ON referrals (referrer_user_id);

CREATE INDEX IF NOT EXISTS referrals_referred_subscription_idx
  ON referrals (referred_subscription_id);

-- status:
--   pending    saved, not yet put on a Stripe subscription (for example the
--              pharmacy has no running subscription right now)
--   applied    the Stripe discount is on the subscription
--   cancelled  taken back before it was applied
CREATE TABLE IF NOT EXISTS free_month_grants (
  id                     SERIAL PRIMARY KEY,
  user_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  months                 INTEGER NOT NULL CHECK (months > 0),
  reason                 TEXT NOT NULL CHECK (reason IN ('referral', 'admin')),
  referral_id            INTEGER REFERENCES referrals(id) ON DELETE SET NULL,
  granted_by             UUID,
  note                   TEXT,
  status                 TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'applied', 'cancelled')),
  stripe_subscription_id TEXT,
  stripe_coupon_id       TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_at             TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS free_month_grants_user_idx
  ON free_month_grants (user_id, status);
