import express from "express";
import { uploadInventory, uploadWholesalers } from "../utils/multer.js";
import { requireAccess, requireFeature } from "../middleware/auth.js";
import { pool } from "../config/db.js";
import { perUser } from "../middleware/rateLimit.js";
import {
  FREE_TIER,
  UPGRADE_REASON,
  sendUpgradeRequired,
} from "../config/freeTier.js";
import {
  claimFreeDrugLookup,
  releaseFreeDrugLookup,
  claimFreeReport,
  drugLookupKey,
  releaseFreeReport,
} from "../services/freeTier.service.js";
import {
  createAudit,
  updateAuditDates,
  uploadInventoryFile,
  uploadWholesalerFiles,
  createInventoryRows,
  getAudits,
  getAuditById,
  getInventoryRows,
  deleteAudit,
  getFullReport,
  getInventoryFiles,
  getWholesalerFiles,
  getDrugWholesalerDetail,
  getInventoryDetail,
  getWholesalerDetail,
  getCommunityData,
  getDrugLookup,
  searchDrugNames,
  getDrugLookupGlobal,
  getDrugLookupLanding,
  searchNdcSuggestions,
  getAberrantRiskSummary,
  deleteWholesalerFile,
   serveInventoryFile,
  serveWholesalerFile,
  getReportSuppliers,
  saveReportSuppliers,
  previewVisibleNdcs,
} from "../controllers/audit.controller.js";

const router = express.Router();

// ── Plan gates ───────────────────────────────────────────────
// Every route needs a logged-in user with an active account (admins pass
// through). Mapped to the flag the frontend gates each feature with:
// reports/uploads → inventory_reports_access, drug lookup →
// drug_lookup_access, NDC autocomplete → inventory_view_access.
//
// Free tier (src/config/freeTier.js): `reports` and `drugSearch` let an
// account WITHOUT the plan through as req.access = "preview". Such an
// account creates and uploads reports like anyone else (every row is
// stored), but is limited in what it gets back:
//   - a set number of report creations                 (freeReportCap)
//   - the first rows of a report, the rest locked      (getFullReport)
//   - claim / purchase details of those rows only      (visibleNdcOnly)
//   - a set number of different drug lookups           (freeLookupCap)
// `paidReports`, `drugLookup` and `inventoryView` stay paid only.
const reports = requireAccess("inventory_reports_access");
const drugSearch = requireAccess("drug_lookup_access");
const drugLookup = requireFeature("drug_lookup_access");
const inventoryView = requireFeature("inventory_view_access");

// Parts of a report a free account does not get at all.
function fullOnly(req, res, next) {
  if (req.access === "full") return next();
  return sendUpgradeRequired(
    res,
    UPGRADE_REASON.REPORT_FEATURE_LOCKED,
    "This part of the report is available on a paid plan. Please subscribe to unlock it.",
  );
}
const paidReports = [reports, fullOnly];

// A free account may create a set number of reports. The creation is taken
// before the report is made and given back if making it fails.
async function freeReportCap(req, res, next) {
  if (req.access !== "preview") return next();

  const userId = req.user.userId;
  try {
    if (!(await claimFreeReport(userId))) {
      const n = FREE_TIER.reports;
      return sendUpgradeRequired(
        res,
        UPGRADE_REASON.REPORT_LIMIT,
        `Free accounts can create ${n} ${n === 1 ? "report" : "reports"}. Please subscribe to create more.`,
      );
    }
  } catch (err) {
    console.error("Free report check error:", err);
    return res.status(500).json({ error: "Failed to check the report limit" });
  }

  res.on("finish", () => {
    if (res.statusCode >= 400)
      releaseFreeReport(userId).catch((err) =>
        console.error("Free report release error:", err),
      );
  });
  return next();
}

// A free account sees the details of the rows its report shows in full,
// and of no other drug.
const ndc11 = (value) =>
  String(value ?? "")
    .replace(/\D/g, "")
    .padStart(11, "0");

async function visibleNdcOnly(req, res, next) {
  if (req.access !== "preview") return next();
  try {
    const visible = await previewVisibleNdcs(req.params.id);
    if (visible.some((ndc) => ndc11(ndc) === ndc11(req.params.ndc)))
      return next();
    return sendUpgradeRequired(
      res,
      UPGRADE_REASON.REPORT_ROW_LOCKED,
      "This drug is locked on the free plan. Please subscribe to view the full report.",
    );
  } catch (err) {
    console.error("Report row access check error:", err);
    return res.status(500).json({ error: "Failed to check report access" });
  }
}

// A free account may look up a set number of different drugs / NDCs. The
// same one again (other BIN / PCN / group filters, a refresh) is free. A
// lookup that finds nothing, or fails, is given back.
async function freeLookupCap(req, res, next) {
  if (req.access !== "preview") return next();

  // Same reading of the request as getDrugLookupGlobal.
  const { ingredient, ndc, type } = req.query;
  const ndcMode = type === "ndc" || (ndc && String(ndc).trim());

  // The name search matches any drug that contains the text. One free
  // lookup must be one drug, not "%" or a single letter that matches the
  // whole list.
  if (!ndcMode && ingredient && String(ingredient).trim()) {
    const name = String(ingredient);
    if (/[%_\\]/.test(name) || name.replace(/[^a-z0-9]/gi, "").length < 3)
      return res.status(400).json({
        error: "Please enter at least 3 letters of the drug name.",
      });
  }

  const key = ndcMode
    ? drugLookupKey({ ndc: String(ndc || ingredient || "").trim() || "0" })
    : drugLookupKey({ ingredient });
  if (!key) return next(); // nothing asked for: the controller answers 400

  const userId = req.user.userId;
  let claim;
  try {
    claim = await claimFreeDrugLookup(userId, key);
  } catch (err) {
    console.error("Free drug lookup check error:", err);
    return res.status(500).json({ error: "Failed to check the lookup limit" });
  }

  if (!claim) {
    const n = FREE_TIER.drugLookups;
    return sendUpgradeRequired(
      res,
      UPGRADE_REASON.DRUG_LOOKUPS_USED,
      `You have used your ${n} free drug ${n === 1 ? "lookup" : "lookups"}. Upgrade your plan to continue.`,
    );
  }

  if (claim === "new") {
    const send = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 400 || !body?.drugs?.length)
        releaseFreeDrugLookup(userId, key).catch((err) =>
          console.error("Free drug lookup release error:", err),
        );
      return send(body);
    };
  }
  return next();
}

// ── Ownership ────────────────────────────────────────────────
// A pharmacy may only read, change or delete its OWN reports. This runs
// right after the plan gate on every /:id route, before any upload is
// saved. Someone else's report answers "not found", the same as a report
// that does not exist. The admin login passes, as it did before.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function ownAudit(req, res, next) {
  if (req.role === "admin") return next();

  const { id } = req.params;
  if (!UUID_RE.test(String(id)))
    return res.status(404).json({ error: "Audit not found" });

  try {
    const result = await pool.query(
      `SELECT user_id FROM audits WHERE id = $1`,
      [id],
    );
    const ownerId = result.rows[0]?.user_id;
    if (!ownerId || ownerId !== req.user?.userId)
      return res.status(404).json({ error: "Audit not found" });
    return next();
  } catch (err) {
    console.error("Audit ownership check error:", err);
    return res.status(500).json({ error: "Failed to check report access" });
  }
}

const ownReports = [reports, ownAudit];
const ownPaidReports = [...paidReports, ownAudit];
const ownVisibleRow = [reports, ownAudit, visibleNdcOnly];
const ownDrugLookup = [drugLookup, ownAudit];

// ============================
// CREATE & UPDATE
// ============================

// Drug lookup limits, counted per login AFTER the login check (not per
// address: pharmacies behind one office address must not share a limit).
// The search box asks while the user types, so it gets a higher limit.
const searchLimit = perUser({ minutes: 1, limit: 120 });
const lookupLimit = perUser({ minutes: 1, limit: 60 });

router.get("/drug-search", drugSearch, searchLimit, searchDrugNames);
router.get(
  "/drug-lookup-global",
  drugSearch,
  lookupLimit,
  freeLookupCap,
  getDrugLookupGlobal,
);
router.get("/drug-lookup-landing", drugSearch, lookupLimit, getDrugLookupLanding);
// In audit.routes.js, add this line with the other audit routes:
router.get("/ndc-suggestions", inventoryView, searchNdcSuggestions);

router.post("/", reports, freeReportCap, createAudit);
router.patch("/:id/dates", ownReports, updateAuditDates);

// ============================
// INVENTORY
// ============================

router.post(
  "/:id/inventory",
  ownReports,
  (req, res, next) => {
    // uploadInventory.single("file")
    uploadInventory.fields([
      { name: "file", maxCount: 1 },
      { name: "headerMapping", maxCount: 1 },
    ])(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message });
      }
      next();
    });
  },
  uploadInventoryFile,
);

// (the raw claim-rows routes were removed: the website never called them)

// ============================
// WHOLESALERS
// ============================

router.post("/:id/wholesalers", ownReports, uploadWholesalers.any(), uploadWholesalerFiles);

// ============================
// GET REPORTS
// ============================

router.get("/", reports, getAudits);
router.get("/:id", ownReports, getAuditById);
router.get("/:id/report", ownReports, getFullReport);
router.get("/:id/aberrant-summary", ownPaidReports, getAberrantRiskSummary);

router.get("/:id/inventory-files", ownReports, getInventoryFiles);
router.get("/:id/wholesaler-files", ownReports, getWholesalerFiles);
// The report's own supplier list: the suppliers picked for it, with or
// without an uploaded file. Saving changes this report only.
router.get("/:id/suppliers", ownReports, getReportSuppliers);
router.put("/:id/suppliers", ownReports, saveReportSuppliers);

// Serve a stored upload back: ?mode=preview → JSON rows, otherwise a CSV download.
// Keyed by audit id / wholesaler name rather than a file row id, because a
// re-upload replaces the row and would invalidate any id the client held.
router.get("/:id/inventory-file/content", ownReports, serveInventoryFile);
router.get("/:id/wholesaler-file/content", ownReports, serveWholesalerFile);
// ============================
// DELETE
// ============================

router.delete("/:id", ownReports, deleteAudit);
router.put("/:id/dates", ownReports, updateAuditDates);

// (the drug-detail route was removed: the website never called it)
router.delete("/:id/wholesalers", ownReports, deleteWholesalerFile);
router.get("/:id/inventory-detail/:ndc", ownVisibleRow, getInventoryDetail);
router.get("/:id/wholesaler-detail/:ndc", ownVisibleRow, getWholesalerDetail);
router.get("/community/:ndc", paidReports, getCommunityData);
router.get("/:id/drug-lookup", ownDrugLookup, getDrugLookup);

export default router;
