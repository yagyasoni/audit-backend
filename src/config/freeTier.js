// ─────────────────────────────────────────────────────────────
// FILE: src/config/freeTier.js
//
// What an account WITHOUT a paid plan may use. Every number can be changed
// in .env without touching code; the value here is used when the variable
// is missing or not a whole number of 0 or more.
//
//   FREE_REPORTS        reports a free account may create, ever
//                       (a deleted report still counts)
//   FREE_REPORT_ROWS    rows of a report shown in full; the rest are locked
//   FREE_LEADS          newest leads shown in full; the rest are locked
//   FREE_DRUG_LOOKUPS   different drugs / NDCs a free account may look up
//   FREE_TRIAL_DAYS     free trial given at checkout to a pharmacy that has
//                       never had a trial or a subscription (0 = no trial)
// ─────────────────────────────────────────────────────────────

function wholeNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export const FREE_TIER = {
  reports: wholeNumber("FREE_REPORTS", 2),
  reportRows: wholeNumber("FREE_REPORT_ROWS", 20),
  leads: wholeNumber("FREE_LEADS", 2),
  drugLookups: wholeNumber("FREE_DRUG_LOOKUPS", 2),
  trialDays: wholeNumber("FREE_TRIAL_DAYS", 14),
};

// Saved in subscriptions.trial_code when the trial was given automatically
// (no code typed). It is the "this pharmacy has had its trial" marker, the
// same as a typed code. It is not a row in trial_codes.
export const AUTO_TRIAL_CODE = "AUTO-TRIAL";

// ── Refusals ─────────────────────────────────────────────────
// A free account that asks for something only a paid plan gives gets 403
// with code "UPGRADE_REQUIRED". The website opens its plans screen on that
// code (lib/api.ts in the frontend). `reason` says which limit was met.
export const UPGRADE_REQUIRED_CODE = "UPGRADE_REQUIRED";

export const UPGRADE_REASON = {
  REPORT_LIMIT: "FREE_REPORT_LIMIT",
  REPORT_ROW_LOCKED: "REPORT_ROW_LOCKED",
  REPORT_FEATURE_LOCKED: "REPORT_FEATURE_LOCKED",
  LEAD_LOCKED: "LEAD_LOCKED",
  DRUG_LOOKUPS_USED: "FREE_LOOKUPS_USED",
};

export function sendUpgradeRequired(res, reason, message) {
  return res.status(403).json({
    code: UPGRADE_REQUIRED_CODE,
    reason,
    message,
    error: message,
  });
}
