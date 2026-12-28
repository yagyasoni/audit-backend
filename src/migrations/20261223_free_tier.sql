-- Free tier: what an account without a paid plan has used.
-- Limits themselves are in src/config/freeTier.js (.env can change them).

-- Reports created while the account had no paid plan. Counted on creation
-- and never lowered when a report is deleted, so deleting a report does not
-- give the free creation back.
CREATE TABLE IF NOT EXISTS free_tier_usage (
  user_id         UUID        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  reports_created INTEGER     NOT NULL DEFAULT 0,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per different drug or NDC a free account has looked up in Drug
-- Lookup. Looking the same one up again (other filters, a refresh) matches
-- the existing row and uses nothing.
CREATE TABLE IF NOT EXISTS free_drug_lookups (
  user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lookup_key TEXT        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, lookup_key)
);
