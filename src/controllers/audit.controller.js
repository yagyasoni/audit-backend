import * as auditService from "../services/audit.service.js";
import { pool } from "../config/db.js";
// import { createAudit, updateAuditDates, saveInventoryFile, saveWholesalerFiles } from "../services/audit.service.js";
import jwt from "jsonwebtoken";
import fs from "fs";
import path from "path";
import { parse } from "csv-parse/sync";
import { format } from "@fast-csv/format";
import { FREE_TIER } from "../config/freeTier.js";

export const createAudit = async (req, res) => {
  try {
    const { name } = req.body;

    if (!name || name.trim() === "") {
      return res.status(400).json({
        error: "Report name is required",
      });
    }

    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ message: "Authorization header missing" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({ message: "Token missing" });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const userId = decoded.userId;

    const audit = await auditService.createAudit(name, userId);

    res.status(201).json(audit);
  } catch (error) {
    if (error.name === "TokenExpiredError" || error.name === "JsonWebTokenError") {
      return res.status(401).json({ message: "Token expired or invalid" });
    }
    console.error("Create Audit Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

// export const createAudit = async (req, res) => {
//   try {
//     const { name } = req.body;

//     if (!name || name.trim() === "") {
//       return res.status(400).json({
//         error: "Report name is required",
//       });
//     }

//     const authHeader = req.headers.authorization;

//     if (!authHeader) {
//       return res.status(401).json({ message: "Authorization header missing" });
//     }

//     const token = authHeader.split(" ")[1];

//     if (!token) {
//       return res.status(401).json({ message: "Token missing" });
//     }

//     const decoded = jwt.verify(token, process.env.JWT_SECRET);

//     const userId = decoded.userId;

//     const audit = await auditService.createAudit(name, userId);

//     res.status(201).json(audit);
//   } catch (error) {
//     if (
//       error.name === "TokenExpiredError" ||
//       error.name === "JsonWebTokenError"
//     ) {
//       return res.status(401).json({ message: "Token expired or invalid" });
//     }
//     console.error("Create Audit Error:", error);
//     res.status(500).json({ error: "Internal server error" });
//   }
// };

// export const getFullReport = async (req, res) => {
//   try {
//     const { id } = req.params;

//     const countCheck = await pool.query(
//       `SELECT COUNT(*) FROM inventory_rows WHERE audit_id = $1`,
//       [id],
//     );
//     console.log("ROW COUNT FOR AUDIT:", id, countCheck.rows[0]);

//     const result = await pool.query(
//       `
//       WITH a AS (
//         SELECT
//           inventory_start_date,
//           inventory_end_date,
//           wholesaler_start_date,
//           wholesaler_end_date
//         FROM audits
//         WHERE id = $1
//       ),
//       ws AS (
//         SELECT
//           LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0') AS ndc_normalized,
//           SUM(wr.quantity) AS total_ordered,
//           SUM(COALESCE(wr.total_cost, 0)) AS total_cost
//         FROM wholesaler_rows wr
//         CROSS JOIN a
//         WHERE wr.audit_id = $1
//           AND (
//             wr.invoice_date IS NULL
//             OR (a.wholesaler_start_date IS NULL AND a.wholesaler_end_date IS NULL)
//             OR wr.invoice_date BETWEEN a.wholesaler_start_date AND a.wholesaler_end_date
//           )
//         GROUP BY LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0')
//       )
//       SELECT
//         i.ndc,
//         MAX(REGEXP_REPLACE(i.drug_name, '\\s*\\(\\d{5}-\\d{4}-\\d{2}\\).*$', '')) AS drug_name,
//         MAX(i.brand) AS brand,
//         MAX(i.package_size) AS package_size,
//         COALESCE(MAX(ws.total_ordered), 0) AS total_ordered,

//         SUM(CASE WHEN i.date_filled IS NULL
//                   OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                   OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
//                  THEN i.quantity ELSE 0 END) AS total_billed,

//         SUM(CASE WHEN i.date_filled IS NULL
//                   OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                   OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
//                  THEN COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0)
//                  ELSE 0 END) AS total_amount,

//         COALESCE(MAX(ws.total_cost), 0) AS cost,

//         COALESCE(MAX(ws.total_ordered), 0) - SUM(
//           CASE WHEN i.date_filled IS NULL
//                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
//                THEN i.quantity ELSE 0 END
//         ) AS total_shortage,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) = 'horizon'
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS horizon,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) = 'express scripts'
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS express,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) = 'caremark'
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS cvs_caremark,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) IN ('optum','optumrx')
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS optumrx,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) = 'humana'
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS humana,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.payer_type) = 'medicaid'
//                           THEN i.quantity ELSE 0 END), 0) AS nj_medicaid,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.payer_type) = 'medicare'
//                           THEN i.quantity ELSE 0 END), 0) AS medicare,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND (LOWER(pbm.pbm_name) ILIKE '%southern scripts%'
//                               OR LOWER(pbm.pbm_name) ILIKE '%liviniti%')
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS ssc,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.pbm_name) IN ('medimpact')
//                             AND LOWER(pbm.payer_type) = 'commercial'
//                           THEN i.quantity ELSE 0 END), 0) AS pdmi,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.payer_type) IN ('coupon','copay card')
//                           THEN i.quantity ELSE 0 END), 0) AS coupon,

//         COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
//                                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//                             AND LOWER(pbm.payer_type) = 'government/military'
//                           THEN i.quantity ELSE 0 END), 0) AS gov_military,

//         COUNT(DISTINCT CASE WHEN i.date_filled IS NULL
//                               OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                               OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
//                             THEN i.rx_number END) AS claims_count,

//         BOOL_OR(ab.ndc IS NOT NULL AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%') AS is_aberrant,

//         COUNT(DISTINCT CASE
//           WHEN ab.ndc IS NOT NULL
//             AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
//             AND (i.date_filled IS NULL
//                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//           THEN i.rx_number END) AS aberrant_caremark_claims,

//         SUM(CASE
//           WHEN ab.ndc IS NOT NULL
//             AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
//             AND (i.date_filled IS NULL
//                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
//                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
//           THEN COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) ELSE 0 END) AS aberrant_caremark_amount

//       FROM inventory_rows i
//       CROSS JOIN a

//       LEFT JOIN LATERAL (
//         SELECT ms.pbm_name, ms.payer_type
//         FROM (
//           SELECT pbm_name, payer_type, 1 AS priority FROM master_sheet m
//            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
//              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
//              AND UPPER(TRIM(COALESCE(m.grp,''))) = UPPER(TRIM(COALESCE(i.primary_group,'')))
//           UNION ALL
//           SELECT pbm_name, payer_type, 2 FROM master_sheet m
//            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
//              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
//           UNION ALL
//           SELECT pbm_name, payer_type, 3 FROM master_sheet m
//            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
//           ORDER BY priority LIMIT 1
//         ) ms
//       ) pbm ON true

//       LEFT JOIN ws ON ws.ndc_normalized
//                     = LPAD(REGEXP_REPLACE(i.ndc, '[^0-9]', '', 'g'), 11, '0')

//       LEFT JOIN aberrant_ndcs ab
//         ON ab.ndc = LPAD(REGEXP_REPLACE(i.ndc, '[^0-9]', '', 'g'), 11, '0')

//       WHERE i.audit_id = $1

//       GROUP BY i.ndc

//       -- ✅ SCENE 2 — NO HAVING clause, every drug stays in the result

//       ORDER BY total_billed DESC
//       `,
//       [id],
//     );

//     console.log("REPORT ROWS:", result.rows.length);
//     return res.json(result.rows);
//   } catch (error) {
//     console.error("Report aggregation error:", error);
//     return res.status(500).json({ message: error.message });
//   }
// };

// Business rule for every report-facing read of inventory_rows (alias `i`):
// status F is never counted; T and U are dropped when the audit's exclusion
// flags say so. Upload already applies this, but audits uploaded before
// 2026-10-13 still hold F rows, so it is enforced at read time as well.
// `aud` is the alias of the audits row that carries the flags.
const inventoryStatusFilter = (aud = "a") => `
        UPPER(TRIM(COALESCE(i.status, ''))) <> 'F'
        AND NOT (COALESCE(${aud}.exclude_transferred, false)
                 AND UPPER(TRIM(COALESCE(i.status, ''))) = 'T')
        AND NOT (COALESCE(${aud}.exclude_unbilled, false)
                 AND UPPER(TRIM(COALESCE(i.status, ''))) = 'U')`;

// ── Free preview of a report ─────────────────────────────────
// An account without a paid plan gets the first FREE_TIER.reportRows rows
// of the report (highest billed quantity first, the order of the report
// query) exactly as a paying account does. Of every other row it gets only
// the drug name and NDC, with no figures, so the page can show them as
// locked. `totals` are over the WHOLE report.
// The reply is an object; a paying account still gets the plain list.
function previewReport(rows) {
  const limit = FREE_TIER.reportRows;
  const visible = rows.slice(0, limit);
  const locked = rows.slice(limit);
  const num = (x) => Number(x ?? 0) || 0;

  const totals = {
    drugs: rows.length,
    drugs_short: 0, // drugs billed more than was purchased
    units_short: 0, // how many units those drugs are short, in total
    total_ordered: 0,
    total_billed: 0,
    total_amount: 0,
    // Caremark claims and the aberrant part of them (the report's header)
    caremark_claims: 0,
    caremark_amount: 0,
    aberrant_claims: 0,
    aberrant_amount: 0,
  };
  for (const r of rows) {
    const shortage = num(r.total_shortage);
    if (shortage < 0) {
      totals.drugs_short += 1;
      totals.units_short += -shortage;
    }
    totals.total_ordered += num(r.total_ordered);
    totals.total_billed += num(r.total_billed);
    totals.total_amount += num(r.total_amount);
    totals.caremark_claims += num(r.caremark_claims_count);
    totals.caremark_amount += num(r.caremark_amount_total);
    totals.aberrant_claims += num(r.aberrant_caremark_claims);
    totals.aberrant_amount += num(r.aberrant_caremark_amount);
  }

  return {
    inventory: visible,
    preview: {
      visible_rows: visible.length,
      total_rows: rows.length,
      locked_rows: locked.length,
      locked: locked.map((r) => ({ ndc: r.ndc, drug_name: r.drug_name })),
      totals,
    },
  };
}

// The NDCs of the rows a free account sees in full: the first
// FREE_TIER.reportRows of getFullReport. The WHERE, GROUP BY and ORDER BY
// here must stay the same as in that query. Used to refuse the claim and
// purchase details of a locked row (routes/audit.routes.js).
export async function previewVisibleNdcs(auditId) {
  const result = await pool.query(
    `WITH a AS (
       SELECT inventory_start_date, inventory_end_date,
              exclude_transferred, exclude_unbilled
       FROM audits WHERE id = $1
     )
     SELECT i.ndc
     FROM inventory_rows i
     CROSS JOIN a
     WHERE i.audit_id = $1
       AND ${inventoryStatusFilter("a")}
     GROUP BY i.ndc
     ORDER BY SUM(CASE WHEN i.date_filled IS NULL
                         OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                         OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
                       THEN i.quantity ELSE 0 END) DESC,
              i.ndc
     LIMIT $2`,
    [auditId, FREE_TIER.reportRows],
  );
  return result.rows.map((r) => r.ndc);
}

export const getFullReport = async (req, res) => {
  try {
    const { id } = req.params;

    const countCheck = await pool.query(
      `SELECT COUNT(*) FROM inventory_rows WHERE audit_id = $1`,
      [id],
    );
    console.log("ROW COUNT FOR AUDIT:", id, countCheck.rows[0]);

    const result = await pool.query(
      `
      WITH a AS (
        SELECT
          inventory_start_date,
          inventory_end_date,
          wholesaler_start_date,
          wholesaler_end_date,
          exclude_transferred,
          exclude_unbilled
        FROM audits
        WHERE id = $1
      ),
      ws AS (
        SELECT
          LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0') AS ndc_normalized,
          SUM(wr.quantity) AS total_ordered,
          SUM(COALESCE(wr.total_cost, 0)) AS total_cost
        FROM wholesaler_rows wr
        CROSS JOIN a
        WHERE wr.audit_id = $1
          AND (
            wr.invoice_date IS NULL
            OR (a.wholesaler_start_date IS NULL AND a.wholesaler_end_date IS NULL)
            OR wr.invoice_date BETWEEN a.wholesaler_start_date AND a.wholesaler_end_date
          )
        GROUP BY LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0')
      )
      SELECT
        i.ndc,
        MAX(REGEXP_REPLACE(i.drug_name, '\\s*\\(\\d{5}-\\d{4}-\\d{2}\\).*$', '')) AS drug_name,
        MAX(i.brand) AS brand,
        MAX(i.package_size) AS package_size,
        COALESCE(MAX(ws.total_ordered), 0) AS total_ordered,
 
        SUM(CASE WHEN i.date_filled IS NULL
                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
                 THEN i.quantity ELSE 0 END) AS total_billed,
 
        SUM(CASE WHEN i.date_filled IS NULL
                  OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                  OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
                 THEN COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0)
                 ELSE 0 END) AS total_amount,
 
        COALESCE(MAX(ws.total_cost), 0) AS cost,
 
        COALESCE(MAX(ws.total_ordered), 0) - SUM(
          CASE WHEN i.date_filled IS NULL
                OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
               THEN i.quantity ELSE 0 END
        ) AS total_shortage,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'horizon'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS horizon,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'express scripts'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS express,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND (LOWER(pbm.pbm_name) LIKE '%cvs%'
                              OR LOWER(pbm.pbm_name) LIKE '%caremark%')
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS cvs_caremark,

        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) IN ('optum','optumrx')
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS optumrx,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'humana'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS humana,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.payer_type) = 'medicaid'
                            AND LOWER(COALESCE(pbm.pbm_name, '')) <> 'dst pharmacy solutions'
                          THEN i.quantity ELSE 0 END), 0) AS nj_medicaid,

        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.payer_type) LIKE 'medicare%'
                            AND LOWER(COALESCE(pbm.pbm_name, '')) <> 'dst pharmacy solutions'
                          THEN i.quantity ELSE 0 END), 0) AS medicare,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND (LOWER(pbm.pbm_name) ILIKE '%southern scripts%'
                              OR LOWER(pbm.pbm_name) ILIKE '%liviniti%')
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS ssc,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'pdmi'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS pdmi,

        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'medimpact'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS medimpact,

        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'prime therapeutics'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS prime_therapeutics,

        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.pbm_name) = 'benecard'
                            AND LOWER(pbm.payer_type) = 'commercial'
                          THEN i.quantity ELSE 0 END), 0) AS benecard,

        -- Coupon is a merged total: coupon-type plans + DST Pharmacy Solutions
        -- (any payer type) + SSC + PDMI. ssc and pdmi above are its breakdown.
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND (LOWER(pbm.payer_type) IN ('coupon','copay card','discount card')
                              OR LOWER(pbm.pbm_name) = 'dst pharmacy solutions'
                              OR ((LOWER(pbm.pbm_name) ILIKE '%southern scripts%'
                                   OR LOWER(pbm.pbm_name) ILIKE '%liviniti%')
                                  AND LOWER(pbm.payer_type) = 'commercial')
                              OR (LOWER(pbm.pbm_name) = 'pdmi'
                                  AND LOWER(pbm.payer_type) = 'commercial'))
                          THEN i.quantity ELSE 0 END), 0) AS coupon,
 
        COALESCE(SUM(CASE WHEN (i.date_filled IS NULL
                                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
                            AND LOWER(pbm.payer_type) = 'government/military'
                          THEN i.quantity ELSE 0 END), 0) AS gov_military,

        COUNT(DISTINCT CASE WHEN i.date_filled IS NULL
                              OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                              OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date
                            THEN i.rx_number END) AS claims_count,

        BOOL_OR(ab.ndc IS NOT NULL AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%') AS is_aberrant,

        COUNT(DISTINCT CASE
          WHEN UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
            AND (i.date_filled IS NULL
                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
          THEN i.rx_number END) AS caremark_claims_count,

        SUM(CASE
          WHEN UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
            AND (i.date_filled IS NULL
                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
          THEN COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) ELSE 0 END) AS caremark_amount_total,

        COUNT(DISTINCT CASE
          WHEN ab.ndc IS NOT NULL
            AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
            AND (i.date_filled IS NULL
                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
          THEN i.rx_number END) AS aberrant_caremark_claims,

        SUM(CASE
          WHEN ab.ndc IS NOT NULL
            AND UPPER(TRIM(COALESCE(pbm.pbm_name, ''))) LIKE '%CAREMARK%'
            AND (i.date_filled IS NULL
                 OR (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL)
                 OR i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date)
          THEN COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) ELSE 0 END) AS aberrant_caremark_amount

      FROM inventory_rows i
      CROSS JOIN a
 
      LEFT JOIN LATERAL (
        SELECT ms.pbm_name, ms.payer_type
        FROM (
          SELECT pbm_name, payer_type, 1 AS priority FROM master_sheet m
           WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
             AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
             AND UPPER(TRIM(COALESCE(m.grp,''))) = UPPER(TRIM(COALESCE(i.primary_group,'')))
          UNION ALL
          SELECT pbm_name, payer_type, 2 FROM master_sheet m
           WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
             AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
          UNION ALL
          SELECT pbm_name, payer_type, 3 FROM master_sheet m
           WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
          ORDER BY priority LIMIT 1
        ) ms
      ) pbm ON true
 
      LEFT JOIN ws ON ws.ndc_normalized
                    = LPAD(REGEXP_REPLACE(i.ndc, '[^0-9]', '', 'g'), 11, '0')

      LEFT JOIN aberrant_ndcs ab
        ON ab.ndc = LPAD(REGEXP_REPLACE(i.ndc, '[^0-9]', '', 'g'), 11, '0')

      WHERE i.audit_id = $1
        AND ${inventoryStatusFilter("a")}

      GROUP BY i.ndc
 
      -- ✅ SCENE 2 — NO HAVING clause, every drug stays in the result
 
      -- The NDC settles equal quantities, so the order is the same on
      -- every request (the free preview depends on it, see
      -- previewVisibleNdcs).
      ORDER BY total_billed DESC, i.ndc
      `,
      [id],
    );

    console.log("REPORT ROWS:", result.rows.length);
    // A free account gets the first rows in full and the rest locked.
    if (req.access === "preview")
      return res.json(previewReport(result.rows));
    return res.json(result.rows);
  } catch (error) {
    console.error("Report aggregation error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const updateAuditDates = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      inventory_start_date,
      inventory_end_date,
      wholesaler_start_date,
      wholesaler_end_date,
    } = req.body;

    // Basic validation
    if (!inventory_start_date || !inventory_end_date) {
      return res.status(400).json({
        error: "Inventory start and end dates are required",
      });
    }

    // Every date that is sent must be a real date, and a range must not end
    // before it starts.
    const sent = {
      "Inventory start date": inventory_start_date,
      "Inventory end date": inventory_end_date,
      "Wholesaler start date": wholesaler_start_date,
      "Wholesaler end date": wholesaler_end_date,
    };
    for (const [label, value] of Object.entries(sent)) {
      if (value && Number.isNaN(Date.parse(value))) {
        return res.status(400).json({ error: `${label} is not a valid date` });
      }
    }
    if (Date.parse(inventory_start_date) > Date.parse(inventory_end_date)) {
      return res.status(400).json({
        error: "Inventory start date must be on or before the end date",
      });
    }
    if (
      wholesaler_start_date &&
      wholesaler_end_date &&
      Date.parse(wholesaler_start_date) > Date.parse(wholesaler_end_date)
    ) {
      return res.status(400).json({
        error: "Wholesaler start date must be on or before the end date",
      });
    }

    const updatedAudit = await auditService.updateAuditDates(id, {
      inventory_start_date,
      inventory_end_date,
      wholesaler_start_date,
      wholesaler_end_date,
    });

    if (!updatedAudit) {
      return res.status(404).json({
        error: "Audit not found",
      });
    }

    res.json(updatedAudit);
  } catch (error) {
    console.error("Update Dates Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

// Reply for a failed upload. A file the user has to correct (UploadRefused)
// gets its own clear message. Anything else is a server problem: it is
// logged here, and the reply carries no error trace or server paths.
const sendUploadError = (res, err, label) => {
  if (err?.name === "UploadRefused") {
    console.warn(label, err.message);
    return res.status(400).json({ error: err.message });
  }
  console.error(label, err);
  return res.status(500).json({
    error:
      "The upload could not be saved. Nothing was changed. Please try again.",
  });
};

export const uploadInventoryFile = async (req, res) => {
  try {
    const { id } = req.params;
    const file = req.files?.file?.[0];

    const headerMapping = req.body.headerMapping
      ? JSON.parse(req.body.headerMapping)
      : {};

    const excludeTransferred = req.body.excludeTransferred === "true";
    const excludeUnbilled = req.body.excludeUnbilled === "true";

    if (!file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    const saved = await auditService.saveInventoryFile(
      id,
      file.filename,
      headerMapping,
      { excludeTransferred, excludeUnbilled },
    );

    return res.status(200).json({
      message: "Inventory file uploaded successfully",
      file: saved.file,
      // total = data rows in the file, skipped = rows refused because they
      // have the wrong number of columns, inserted = rows saved
      rows: saved.rows,
      headerMapping,
      excluded: { excludeTransferred, excludeUnbilled },
    });
  } catch (err) {
    return sendUploadError(res, err, "UPLOAD INVENTORY ERROR:");
  }
};

export const createInventoryRows = async (req, res) => {
  try {
    const { id } = req.params;
    const { rows } = req.body;

    if (!rows || !Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: "rows array required" });
    }

    // always excluded (business rule)
    const keptRows = rows.filter(
      (r) => String(r.status || "").trim().toUpperCase() !== "F",
    );

    const result = await auditService.insertInventoryRows(id, keptRows);

    res.status(201).json({
      message: "Inventory rows inserted successfully",
      ...result,
    });
  } catch (err) {
    console.error("Insert Inventory Rows Error:", err);
    res.status(500).json({ error: "Failed to insert inventory rows" });
  }
};

export const uploadWholesalerFiles = async (req, res) => {
  try {
    const { id } = req.params;

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: "No files uploaded" });
    }

    if (!req.body.metadata) {
      return res.status(400).json({ error: "metadata required" });
    }

    const metadata = JSON.parse(req.body.metadata);

    const filesArray = req.files
      .map((file) => {
        const meta = metadata.find((m) => m.field === file.fieldname);
        if (!meta) return null;
        return {
          wholesaler_name: meta.wholesaler_name,
          file_name: file.filename,
          headerMapping: meta.headerMapping || {}, // 👈 pass mapping through
        };
      })
      .filter(Boolean);

    const saved = await auditService.saveWholesalerFiles(id, filesArray);

    res.status(200).json({
      message: "Wholesaler files uploaded",
      data: saved,
    });
  } catch (err) {
    return sendUploadError(res, err, "Wholesaler Upload Error:");
  }
};

// --- NEW ---

export const getAudits = async (req, res) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader) {
      return res.status(401).json({ message: "Authorization header missing" });
    }

    const token = authHeader.split(" ")[1];

    if (!token) {
      return res.status(401).json({ message: "Token missing" });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const userId = decoded.userId;

    const audits = await auditService.getAudits(userId);
    res.json(audits);
  } catch (error) {
    if (
      error.name === "TokenExpiredError" ||
      error.name === "JsonWebTokenError"
    ) {
      return res.status(401).json({ message: "Token expired or invalid" });
    }
    console.error("Get Audits Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

export const getAuditById = async (req, res) => {
  try {
    const { id } = req.params;
    const audit = await auditService.getAuditById(id);

    if (!audit) {
      return res.status(404).json({ error: "Audit not found" });
    }

    res.json(audit);
  } catch (error) {
    console.error("Get Audit By Id Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

export const getInventoryRows = async (req, res) => {
  try {
    const { id } = req.params;
    const rows = await auditService.getInventoryRows(id);
    res.json(rows);
  } catch (error) {
    console.error("Get Inventory Rows Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

export const deleteAudit = async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await auditService.deleteAudit(id);

    if (!deleted) {
      return res.status(404).json({ error: "Audit not found" });
    }

    res.json({ message: "Audit deleted successfully", audit: deleted });
  } catch (error) {
    console.error("Delete Audit Error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

export const getInventoryFiles = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      `SELECT id, file_name FROM audit_inventory_files WHERE audit_id = $1 ORDER BY id DESC`,
      [id],
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Get inventory files error:", err);
    res.status(500).json({ error: err.message });
  }
};

export const getWholesalerFiles = async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
  `SELECT id, wholesaler_name, file_name FROM wholesaler_files WHERE audit_id = $1 ORDER BY uploaded_at DESC`,
  [id]
);
    res.json(result.rows);
  } catch (err) {
    console.error("Get wholesaler files error:", err);
    res.status(500).json({ error: err.message });
  }
};

// ── A report's own supplier list ────────────────────────────────────────────
// The suppliers picked for ONE report (see audit_suppliers in the service).
//   GET /api/audits/:id/suppliers  → { suppliers: ["AXIA", "KINRAY", ...] }
//   PUT /api/audits/:id/suppliers  body { supplierNames: [...] } → same reply
// Saving replaces this report's list only. The account's own supplier list
// and every other report stay as they are.

const MAX_REPORT_SUPPLIERS = 500;
const MAX_SUPPLIER_NAME_LENGTH = 255;

export const getReportSuppliers = async (req, res) => {
  try {
    const suppliers = await auditService.getAuditSuppliers(req.params.id);
    res.json({ suppliers });
  } catch (err) {
    console.error("Get report suppliers error:", err);
    res.status(500).json({ error: "Could not load this report's suppliers" });
  }
};

export const saveReportSuppliers = async (req, res) => {
  const supplierNames = req.body?.supplierNames;
  if (
    !Array.isArray(supplierNames) ||
    supplierNames.length > MAX_REPORT_SUPPLIERS
  ) {
    return res
      .status(400)
      .json({ message: "supplierNames must be a list of supplier names" });
  }

  // Trimmed, no blanks, no repeats.
  const names = [
    ...new Set(
      supplierNames
        .map((n) => (typeof n === "string" ? n.trim() : ""))
        .filter((n) => n !== "" && n.length <= MAX_SUPPLIER_NAME_LENGTH),
    ),
  ];

  try {
    const suppliers = await auditService.saveAuditSuppliers(
      req.params.id,
      names,
    );
    res.json({ suppliers });
  } catch (err) {
    console.error("Save report suppliers error:", err);
    res.status(500).json({ error: "Could not save this report's suppliers" });
  }
};

// ── Serving stored upload CSVs back to the client ──────────────────────────
// The originals are kept on disk by multer (uploads/inventory, uploads/wholesalers)
// and the DB holds the exact basename, so Preview/Download serve the real file
// rather than a CSV rebuilt from parsed rows.

const PREVIEW_BYTES = 256 * 1024; // read at most this much for a preview
const PREVIEW_MAX_ROWS = 100;

// Strips multer's `Date.now() + "-"` prefix for a friendlier download name.
const prettyUploadName = (fileName) => fileName.replace(/^\d+-/, "");

const readFileSlice = (filePath, endByte) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    fs.createReadStream(filePath, { start: 0, end: endByte })
      .on("data", (chunk) => chunks.push(chunk))
      .on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      .on("error", reject);
  });

const STATUS_ALIASES = ["status", "rxstatus"];
const normalizeHeader = (v) => String(v || "").toLowerCase().replace(/[\s_]/g, "");

// Returns (row) => boolean, or null when nothing has to be filtered out.
const buildStatusFilter = (headers, exclusions) => {
  if (!exclusions) return null; // raw mode: untouched file
  const { statusHeader, excludeTransferred, excludeUnbilled } = exclusions;

  let idx = -1;
  if (statusHeader) {
    idx = headers.findIndex((h) => normalizeHeader(h) === normalizeHeader(statusHeader));
  }
  if (idx === -1) {
    idx = headers.findIndex((h) => STATUS_ALIASES.includes(normalizeHeader(h)));
  }
  if (idx === -1) return null;

  return (row) => {
    const status = String(row[idx] ?? "").trim().toUpperCase();
    if (status === "F") return false; // always excluded (business rule)
    if (excludeTransferred && status === "T") return false;
    if (excludeUnbilled && status === "U") return false;
    return true;
  };
};

// Shared by both file types. `fileName` always comes from the DB, never the URL.
const sendStoredCsv = async (res, { subdir, fileName, mode, exclusions = null }) => {
  // Guard against a traversal sequence ever reaching path.join.
  const safeName = path.basename(fileName);
  const filePath = path.join(process.cwd(), subdir, safeName);

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({
      code: "FILE_MISSING",
      message: "The uploaded file is no longer available on the server.",
    });
  }

  const stat = fs.statSync(filePath);

  if (mode === "preview") {
    const slice = await readFileSlice(
      filePath,
      Math.min(PREVIEW_BYTES, stat.size) - 1,
    );

    // A byte-capped read can end mid-line; drop the trailing partial record.
    const truncatedByBytes = stat.size > PREVIEW_BYTES;
    const text = truncatedByBytes
      ? slice.slice(0, slice.lastIndexOf("\n") + 1)
      : slice;

    // relax_quotes matters: inch marks in drug names (e.g. 4"X4.75") are common
    // in these exports and would otherwise abort the parse.
    const records = parse(text, {
      relax_quotes: true,
      relax_column_count: true,
      skip_empty_lines: true,
      trim: true,
    });

    const [headers = [], ...dataRows] = records;
    const keep = buildStatusFilter(headers, exclusions);
    const visibleRows = keep ? dataRows.filter(keep) : dataRows;
    const rows = visibleRows.slice(0, PREVIEW_MAX_ROWS);

    return res.json({
      fileName: prettyUploadName(safeName),
      headers,
      rows,
      truncated: truncatedByBytes || visibleRows.length > rows.length,
      sizeBytes: stat.size,
    });
  }

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${prettyUploadName(safeName)}"`,
  );

  const needsFilter = exclusions !== null;

  if (!needsFilter) {
    // raw mode, or nothing excluded: stream the file untouched
    res.setHeader("Content-Length", stat.size);
    return fs.createReadStream(filePath).pipe(res);
  }

  const text = fs.readFileSync(filePath, "utf8");
  const [headers = [], ...dataRows] = parse(text, {
    relax_quotes: true,
    relax_column_count: true,
    skip_empty_lines: true,
  });
  const keep = buildStatusFilter(headers, exclusions) || (() => true);

  // No Content-Length: the filtered size is not known up front.
  const out = format({ headers: false });
  out.pipe(res);
  out.write(headers);
  for (const row of dataRows) {
    if (keep(row)) out.write(row);
  }
  out.end();
};

export const serveInventoryFile = async (req, res) => {
  try {
    const { id } = req.params;
    // Resolved by audit id, not by a row id: re-uploading replaces the row
    // (delete + insert), so any id the client cached would already be dead.
    // An audit only ever keeps one inventory file.
    const result = await pool.query(
      `SELECT f.file_name, f.status_header,
              a.exclude_transferred, a.exclude_unbilled
         FROM audit_inventory_files f
         JOIN audits a ON a.id = f.audit_id
        WHERE f.audit_id = $1
        ORDER BY f.uploaded_at DESC
        LIMIT 1`,
      [id],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ code: "NOT_FOUND", message: "File not found" });
    }

    const row = result.rows[0];
    const mode =
      req.query.mode === "preview" ? "preview"
      : req.query.mode === "raw" ? "raw"
      : "download";

    await sendStoredCsv(res, {
      subdir: "uploads/inventory",
      fileName: row.file_name,
      mode,
      exclusions:
        mode === "raw"
          ? null
          : {
              statusHeader: row.status_header,
              excludeTransferred: row.exclude_transferred === true,
              excludeUnbilled: row.exclude_unbilled === true,
            },
    });
  } catch (err) {
    // 22P02 = malformed uuid in the URL; treat as not-found rather than
    // echoing the raw Postgres error back to the caller.
    if (err.code === "22P02") {
      return res.status(404).json({ code: "NOT_FOUND", message: "File not found" });
    }
    console.error("Serve inventory file error:", err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
};

export const serveWholesalerFile = async (req, res) => {
  try {
    const { id } = req.params;
    const name = (req.query.name || "").trim();

    if (!name) {
      return res
        .status(400)
        .json({ error: "wholesaler_name (query param 'name') is required" });
    }

    // Keyed on the supplier name — the stable identifier the UI already matches
    // on — because re-uploading mints a new row id for the same supplier.
    const result = await pool.query(
      `SELECT file_name FROM wholesaler_files
        WHERE audit_id = $1
          AND wholesaler_name = $2
        ORDER BY uploaded_at DESC
        LIMIT 1`,
      [id, name],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ code: "NOT_FOUND", message: "File not found" });
    }

    await sendStoredCsv(res, {
      subdir: "uploads/wholesalers",
      fileName: result.rows[0].file_name,
      mode: req.query.mode === "preview" ? "preview" : "download",
    });
  } catch (err) {
    // 22P02 = malformed uuid in the URL; treat as not-found rather than
    // echoing the raw Postgres error back to the caller.
    if (err.code === "22P02") {
      return res.status(404).json({ code: "NOT_FOUND", message: "File not found" });
    }
    console.error("Serve wholesaler file error:", err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
};

// export const getWholesalerFiles = async (req, res) => {
//   try {
//     const { id } = req.params;
//     const result = await pool.query(
//       `SELECT id, wholesaler_name, file_name FROM wholesaler_files WHERE audit_id = $1 ORDER BY id DESC`,
//       [id],
//     );
//     res.json(result.rows);
//   } catch (err) {
//     console.error("Get wholesaler files error:", err);
//     res.status(500).json({ error: err.message });
//   }
// };

export const deleteWholesalerFile = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const name = (req.query.name || req.body?.wholesaler_name || "").trim();

    if (!name) {
      return res
        .status(400)
        .json({ error: "wholesaler_name (query param 'name') is required" });
    }

    await client.query("BEGIN");

    const existingFiles = await client.query(
      `SELECT id, file_name
         FROM wholesaler_files
        WHERE audit_id = $1
          AND wholesaler_name = $2`,
      [id, name],
    );

    for (const file of existingFiles.rows) {
      // 1) delete child rows for this specific file
      await client.query(
        `DELETE FROM wholesaler_rows WHERE wholesaler_file_id = $1`,
        [file.id],
      );
      // 2) delete the file record
      await client.query(`DELETE FROM wholesaler_files WHERE id = $1`, [
        file.id,
      ]);
      // 3) remove the physical file from disk (best effort)
      const filePath = path.join(
        process.cwd(),
        "uploads/wholesalers",
        file.file_name,
      );
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (e) {
        console.warn(
          "Failed to delete wholesaler file from disk:",
          filePath,
          e.message,
        );
      }
    }

    await client.query("COMMIT");
    // The supplier also comes off this report's own list (this report only).
    await auditService.removeAuditSupplierQuietly(id, name);
    // The report may no longer be complete without this wholesaler's file.
    await auditService.refreshAuditStatus(id);
    res.json({ success: true, deleted: existingFiles.rows.length });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Delete wholesaler file error:", err);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
};

export const getInventoryDetail = async (req, res) => {
  try {
    const { id, ndc } = req.params;

    const result = await pool.query(
      `WITH a AS (
         SELECT inventory_start_date, inventory_end_date,
                exclude_transferred, exclude_unbilled
         FROM audits WHERE id = $1
       )
       SELECT
         i.rx_number,
         TO_CHAR(i.date_filled, 'YYYY-MM-DD') AS date_filled,
         i.quantity,
         'PRIMERX' AS type,
         i.primary_bin AS pri_bin,
         i.primary_pcn AS pri_pcn,
         i.primary_group AS pri_group,
         COALESCE(pbm.pbm_name, '') AS pri_insurance,
         COALESCE(i.primary_paid, 0) AS pri_paid,
         COALESCE(i.secondary_bin, '') AS sec_bin,
         COALESCE(i.secondary_pcn, '') AS sec_pcn,
         COALESCE(i.secondary_group, '') AS sec_group,
         COALESCE(spbm.pbm_name, '') AS sec_insurance,
         COALESCE(i.secondary_paid, 0) AS sec_paid,
         CASE
           WHEN LOWER(pbm.pbm_name) = 'horizon' AND LOWER(pbm.payer_type) = 'commercial' THEN 'horizon'
           WHEN LOWER(pbm.pbm_name) = 'express scripts' AND LOWER(pbm.payer_type) = 'commercial' THEN 'express'
           WHEN LOWER(pbm.pbm_name) = 'dst pharmacy solutions' THEN 'coupon'
           WHEN (LOWER(pbm.pbm_name) LIKE '%cvs%' OR LOWER(pbm.pbm_name) LIKE '%caremark%')
                AND LOWER(pbm.payer_type) = 'commercial' THEN 'cvsCaremark'
           WHEN LOWER(pbm.pbm_name) IN ('optum','optumrx') AND LOWER(pbm.payer_type) = 'commercial' THEN 'optumrx'
           WHEN LOWER(pbm.pbm_name) = 'humana' AND LOWER(pbm.payer_type) = 'commercial' THEN 'humana'
           WHEN (LOWER(pbm.pbm_name) ILIKE '%southern scripts%' OR LOWER(pbm.pbm_name) ILIKE '%liviniti%')
                AND LOWER(pbm.payer_type) = 'commercial' THEN 'ssc'
           WHEN LOWER(pbm.pbm_name) = 'pdmi' AND LOWER(pbm.payer_type) = 'commercial' THEN 'pdmi'
           WHEN LOWER(pbm.pbm_name) = 'medimpact' AND LOWER(pbm.payer_type) = 'commercial' THEN 'medimpact'
           WHEN LOWER(pbm.pbm_name) = 'prime therapeutics' AND LOWER(pbm.payer_type) = 'commercial' THEN 'primeTherapeutics'
           WHEN LOWER(pbm.pbm_name) = 'benecard' AND LOWER(pbm.payer_type) = 'commercial' THEN 'benecard'
           WHEN LOWER(pbm.payer_type) IN ('coupon','copay card','discount card') THEN 'coupon'
           WHEN LOWER(pbm.payer_type) = 'medicaid' THEN 'njMedicaid'
           WHEN LOWER(pbm.payer_type) LIKE 'medicare%' THEN 'medicare'
           WHEN LOWER(pbm.payer_type) = 'government/military' THEN 'govMilitary'
           ELSE NULL
         END AS pbm_column,
         CASE
           WHEN i.date_filled IS NULL THEN false
           WHEN (a.inventory_start_date IS NULL AND a.inventory_end_date IS NULL) THEN false
           WHEN i.date_filled BETWEEN a.inventory_start_date AND a.inventory_end_date THEN false
           ELSE true
         END AS is_outside_date_range
       FROM inventory_rows i
       CROSS JOIN a
       LEFT JOIN LATERAL (
         SELECT ms.pbm_name, ms.payer_type
         FROM (
           SELECT pbm_name, payer_type, 1 AS priority FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
              AND UPPER(TRIM(COALESCE(m.grp,''))) = UPPER(TRIM(COALESCE(i.primary_group,'')))
           UNION ALL
           SELECT pbm_name, payer_type, 2 FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.primary_pcn,'')))
           UNION ALL
           SELECT pbm_name, payer_type, 3 FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))),'0')
           ORDER BY priority LIMIT 1
         ) ms
       ) pbm ON true
       LEFT JOIN LATERAL (
         SELECT sms.pbm_name, sms.payer_type
         FROM (
           SELECT pbm_name, payer_type, 1 AS priority FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.secondary_bin,''))),'0')
              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.secondary_pcn,'')))
              AND UPPER(TRIM(COALESCE(m.grp,''))) = UPPER(TRIM(COALESCE(i.secondary_group,'')))
           UNION ALL
           SELECT pbm_name, payer_type, 2 FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.secondary_bin,''))),'0')
              AND UPPER(TRIM(COALESCE(m.pcn,''))) = UPPER(TRIM(COALESCE(i.secondary_pcn,'')))
           UNION ALL
           SELECT pbm_name, payer_type, 3 FROM master_sheet m
            WHERE LTRIM(UPPER(TRIM(m.bin)),'0') = LTRIM(UPPER(TRIM(COALESCE(i.secondary_bin,''))),'0')
           ORDER BY priority LIMIT 1
         ) sms
       ) spbm ON true
       WHERE i.audit_id = $1
         AND ${inventoryStatusFilter("a")}
         AND LPAD(REGEXP_REPLACE(i.ndc, '[^0-9]', '', 'g'), 11, '0')
           = LPAD(REGEXP_REPLACE($2, '[^0-9]', '', 'g'), 11, '0')
       ORDER BY i.date_filled ASC NULLS LAST`,
      [id, ndc],
    );

    return res.json(result.rows);
  } catch (error) {
    console.error("Inventory detail error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const getWholesalerDetail = async (req, res) => {
  try {
    const { id, ndc } = req.params;

    const result = await pool.query(
      `WITH a AS (
         SELECT wholesaler_start_date, wholesaler_end_date
         FROM audits WHERE id = $1
       )
       SELECT
         w.id,
         wf.wholesaler_name,
         TO_CHAR(w.invoice_date, 'YYYY-MM-DD') AS invoice_date,
         w.quantity,
         CASE
           WHEN w.invoice_date IS NULL THEN false
           WHEN (a.wholesaler_start_date IS NULL AND a.wholesaler_end_date IS NULL) THEN false
           WHEN w.invoice_date BETWEEN a.wholesaler_start_date AND a.wholesaler_end_date THEN false
           ELSE true
         END AS is_outside_date_range
       FROM wholesaler_rows w
       CROSS JOIN a
       LEFT JOIN wholesaler_files wf ON w.wholesaler_file_id = wf.id
       WHERE w.audit_id = $1
         AND LPAD(REGEXP_REPLACE(w.ndc, '[^0-9]', '', 'g'), 11, '0')
           = LPAD(REGEXP_REPLACE($2, '[^0-9]', '', 'g'), 11, '0')
       ORDER BY w.invoice_date ASC NULLS LAST, w.id ASC`,
      [id, ndc],
    );

    const rows = result.rows.map((r) => ({
      type: r.wholesaler_name || "MCKESSON",
      date_ordered: r.invoice_date || "",
      quantity: Number(r.quantity ?? 0),
      is_outside_date_range: !!r.is_outside_date_range,
    }));

    return res.json(rows);
  } catch (error) {
    console.error("Wholesaler detail error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const getDrugWholesalerDetail = async (req, res) => {
  try {
    const { id, ndc } = req.params;
    const decodedNdc = decodeURIComponent(ndc);
    const { outside_range = "false", include_billed = "false" } = req.query;

    const result = await auditService.getDrugWholesalerDetail(id, decodedNdc, {
      outsideRange: outside_range === "true",
      includeBilled: include_billed === "true",
    });

    return res.json(result);
  } catch (error) {
    console.error("getDrugWholesalerDetail error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const getCommunityData = async (req, res) => {
  try {
    const { ndc } = req.params;

    const {
      includeGroups = "false",
      mode = "state",
      bin,
      pcn,
      grp,
      range,
    } = req.query;

    // "My opportunities" is always the logged-in pharmacy's own claims. The
    // user comes from the login token, never from the request.
    const userId = req.role === "admin" ? undefined : req.user?.userId;

    const result = await auditService.getCommunityDataGlobal(ndc, {
      includeGroups: includeGroups === "true",
      mode,
      userId,
      bin,
      pcn,
      grp,
      range,
    });

    return res.json(result);
  } catch (error) {
    console.error("Community data error:", error);
    return res.status(500).json({ message: error.message });
  }
};

// export const getCommunityData1 = async (req, res) => {
//   try {
//     const { ndc } = req.params;

//     const {
//       includeGroups = "false",
//       startDate,
//       endDate,
//       range,
//       mode = "state",
//       userId,
//       bin,
//       pcn,
//       grp,
//     } = req.query;

//     let finalStartDate = startDate;
//     let finalEndDate = endDate;

//     // ✅ RANGE LOGIC
//     if (range) {
//       const now = new Date();

//       if (range === "last_90_days") {
//         const past = new Date();
//         past.setDate(now.getDate() - 90);
//         finalStartDate = past.toISOString().split("T")[0];
//         finalEndDate = now.toISOString().split("T")[0];
//       }

//       if (range === "this_year") {
//         const start = new Date(now.getFullYear(), 0, 1);
//         finalStartDate = start.toISOString().split("T")[0];
//         finalEndDate = now.toISOString().split("T")[0];
//       }
//     }

//     const result = await auditService.getCommunityDataGlobal(ndc, {
//       includeGroups: includeGroups === "true",
//       startDate: finalStartDate,
//       endDate: finalEndDate,
//       mode,
//       userId,
//       bin,
//       pcn,
//       grp,
//     });

//     return res.json(result);
//   } catch (error) {
//     console.error("Community data error:", error);
//     return res.status(500).json({ message: error.message });
//   }
// };

// export const getCommunityData = async (req, res) => {
//   try {
//     const { ndc } = req.params;

//     const {
//       includeGroups = "false",
//       startDate,
//       endDate,
//       mode = "state",
//       userId,
//       bin,
//       pcn,
//     } = req.query;

//     const result = await auditService.getCommunityDataGlobal(ndc, {
//       includeGroups: includeGroups === "true",
//       startDate,
//       endDate,
//       mode,
//       userId,
//       bin,
//       pcn,
//     });

//     return res.json(result);
//   } catch (error) {
//     console.error("Community data error:", error);
//     return res.status(500).json({ message: error.message });
//   }
// };

export const getDrugLookup = async (req, res) => {
  try {
    const { id } = req.params;
    const { ingredient } = req.query;
    if (!ingredient)
      return res.status(400).json({ error: "ingredient required" });
    const result = await auditService.getDrugLookup(id, ingredient);
    return res.json(result);
  } catch (error) {
    console.error("getDrugLookup error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const searchDrugNames = async (req, res) => {
  try {
    const { q, type = "name" } = req.query;

    if (!q || String(q).trim().length < 2) {
      return res.json([]);
    }

    const query = String(q).trim();

    // ── NDC autocomplete branch ──
    if (type === "ndc") {
      const results = await auditService.searchNdcAutocomplete(query, 10);
      return res.json(results);
    }

    // ── Drug-name autocomplete (default) ──
    // Fire-and-forget log only for name searches; NDCs aren't ingredients
    auditService.logDrugSearch(query);

    const results = await auditService.searchDrugNames(query, 10);
    return res.json(results);
  } catch (error) {
    console.error("Drug search error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const getDrugLookupGlobal = async (req, res) => {
  try {
    const { ingredient, bin, pcn, grp, ndc, type } = req.query;

    // ── NDC mode ──
    if (type === "ndc" || (ndc && String(ndc).trim())) {
      const ndcValue = String(ndc || ingredient || "").trim();
      if (!ndcValue) {
        return res.status(400).json({ error: "ndc required" });
      }
      const result = await auditService.getDrugLookupGlobal("", {
        bin,
        pcn,
        grp,
        ndc: ndcValue,
      });
      return res.json(result);
    }

    // ── Ingredient mode (existing behavior) ──
    if (!ingredient || !String(ingredient).trim()) {
      return res.status(400).json({ error: "ingredient required" });
    }

    const ing = String(ingredient).trim();
    auditService.logDrugSearch(ing);

    const result = await auditService.getDrugLookupGlobal(ing, {
      bin,
      pcn,
      grp,
    });
    return res.json(result);
  } catch (error) {
    console.error("getDrugLookupGlobal error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const getDrugLookupLanding = async (req, res) => {
  try {
    const result = await auditService.getDrugLookupLanding();
    return res.json(result);
  } catch (error) {
    console.error("getDrugLookupLanding error:", error);
    return res.status(500).json({ message: error.message });
  }
};

export const searchNdcSuggestions = async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || String(q).trim().length < 2) return res.json([]);
    const results = await auditService.searchNdcSuggestions(
      String(q).trim(),
      8,
    );
    return res.json(results);
  } catch (err) {
    // Only log/send safe scalar fields — never the raw error (it has the pg socket attached)
    const msg =
      err && err.message
        ? String(err.message).slice(0, 500)
        : "Failed to fetch NDC suggestions";
    const code = err && err.code ? String(err.code) : "";
    console.error("NDC suggestions error:", code, msg);
    return res.status(500).json({ error: msg });
  }
};

// export const getAberrantRiskSummary = async (req, res) => {
//   try {
//     const { id } = req.params;
//     const { month } = req.query; // format: "YYYY-MM"

//     const caremarkBinsCte = `
//       caremark_bins AS (
//         SELECT DISTINCT LTRIM(UPPER(TRIM(bin)), '0') AS bin_norm
//         FROM master_sheet
//         WHERE UPPER(TRIM(pbm_name)) LIKE '%CAREMARK%'
//       )`;

//     const summaryCte = `
//       WITH ${caremarkBinsCte},
//       filtered AS (
//         SELECT
//           i.rx_number,
//           i.ndc,
//           LTRIM(UPPER(TRIM(COALESCE(i.primary_bin, ''))), '0') AS bin_norm,
//           COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) AS amount
//         FROM inventory_rows i
//         WHERE i.audit_id = $1
//           AND i.date_filled IS NOT NULL
//           AND TO_CHAR(i.date_filled, 'YYYY-MM') = $2
//       )`;

//     const ndcCte = `
//       WITH ${caremarkBinsCte},
//       filtered AS (
//         SELECT
//           i.rx_number,
//           i.ndc,
//           i.quantity,
//           LTRIM(UPPER(TRIM(COALESCE(i.primary_bin, ''))), '0') AS bin_norm,
//           COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) AS amount
//         FROM inventory_rows i
//         WHERE i.audit_id = $1
//           AND i.date_filled IS NOT NULL
//           AND TO_CHAR(i.date_filled, 'YYYY-MM') = $2
//       ),
//       ws AS (
//         SELECT
//           LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0') AS ndc_normalized,
//           SUM(wr.quantity) AS total_ordered
//         FROM wholesaler_rows wr
//         WHERE wr.audit_id = $1
//           AND wr.invoice_date IS NOT NULL
//           AND TO_CHAR(wr.invoice_date, 'YYYY-MM') = $2
//         GROUP BY LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0')
//       )`;

//     const [summaryResult, ndcResult] = await Promise.all([
//       pool.query(
//         `${summaryCte}
//         SELECT
//           COUNT(DISTINCT f.rx_number)                                                                     AS total_claims,
//           COALESCE(SUM(f.amount), 0)                                                                      AS total_amount,
//           COUNT(DISTINCT CASE WHEN ab.ndc IS NOT NULL AND cb.bin_norm IS NOT NULL THEN f.rx_number END)   AS aberrant_claims,
//           COALESCE(SUM(CASE WHEN ab.ndc IS NOT NULL AND cb.bin_norm IS NOT NULL THEN f.amount ELSE 0 END), 0) AS aberrant_amount
//         FROM filtered f
//         LEFT JOIN aberrant_ndcs ab
//           ON ab.ndc = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
//         LEFT JOIN caremark_bins cb ON cb.bin_norm = f.bin_norm`,
//         [id, month],
//       ),
//       pool.query(
//         `${ndcCte}
//         SELECT
//           LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')  AS ndc,
//           ab.product_name                                            AS drug_name,
//           COUNT(DISTINCT f.rx_number)                               AS rx_count,
//           COALESCE(SUM(f.amount), 0)                                AS amount,
//           COALESCE(SUM(f.quantity), 0)                              AS total_billed,
//           COALESCE(MAX(ws.total_ordered), 0)                        AS total_ordered
//         FROM filtered f
//         INNER JOIN aberrant_ndcs ab
//           ON ab.ndc = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
//         INNER JOIN caremark_bins cb ON cb.bin_norm = f.bin_norm
//         LEFT JOIN ws
//           ON ws.ndc_normalized = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
//         GROUP BY LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0'), ab.product_name
//         ORDER BY rx_count DESC`,
//         [id, month],
//       ),
//     ]);

//     return res.json({
//       summary: summaryResult.rows[0],
//       ndcs: ndcResult.rows,
//     });
//   } catch (error) {
//     console.error("Aberrant risk summary error:", error);
//     return res.status(500).json({ message: error.message });
//   }
// };

export const getAberrantRiskSummary = async (req, res) => {
  try {
    const { id } = req.params;
    const { month } = req.query; // format: "YYYY-MM"

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ""))) {
      return res
        .status(400)
        .json({ error: "month is required in the form YYYY-MM (for example 2025-03)" });
    }

    const caremarkBinsCte = `
      caremark_bins AS (
        SELECT DISTINCT LTRIM(UPPER(TRIM(bin)), '0') AS bin_norm
        FROM master_sheet
        WHERE UPPER(TRIM(pbm_name)) LIKE '%CAREMARK%'
      )`;

    const summaryCte = `
      WITH ${caremarkBinsCte},
      filtered AS (
        SELECT
          i.rx_number,
          i.ndc,
          LTRIM(UPPER(TRIM(COALESCE(i.primary_bin, ''))), '0') AS bin_norm,
          COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) AS amount
        FROM inventory_rows i
        JOIN audits a ON a.id = i.audit_id
        WHERE i.audit_id = $1
          AND ${inventoryStatusFilter("a")}
          AND i.date_filled IS NOT NULL
          AND TO_CHAR(i.date_filled, 'YYYY-MM') = $2
      )`;

    const ndcCte = `
      WITH ${caremarkBinsCte},
      filtered AS (
        SELECT
          i.rx_number,
          i.ndc,
          i.quantity,
          LTRIM(UPPER(TRIM(COALESCE(i.primary_bin, ''))), '0') AS bin_norm,
          COALESCE(i.primary_paid, 0) + COALESCE(i.secondary_paid, 0) AS amount
        FROM inventory_rows i
        JOIN audits a ON a.id = i.audit_id
        WHERE i.audit_id = $1
          AND ${inventoryStatusFilter("a")}
          AND i.date_filled IS NOT NULL
          AND TO_CHAR(i.date_filled, 'YYYY-MM') = $2
      ),
      ws AS (
        SELECT
          LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0') AS ndc_normalized,
          SUM(wr.quantity) AS total_ordered
        FROM wholesaler_rows wr
        WHERE wr.audit_id = $1
          AND wr.invoice_date IS NOT NULL
          AND TO_CHAR(wr.invoice_date, 'YYYY-MM') = $2
        GROUP BY LPAD(REGEXP_REPLACE(wr.ndc, '[^0-9]', '', 'g'), 11, '0')
      )`;

    console.log("[AberrantRisk] NEW CODE v2 — audit:", id, "month:", month);

    // Debug: how many Caremark BINs exist + how many claims match them
    const debugResult = await pool.query(
      `WITH caremark_bins AS (
         SELECT DISTINCT LTRIM(UPPER(TRIM(bin)), '0') AS bin_norm
         FROM master_sheet WHERE UPPER(TRIM(pbm_name)) LIKE '%CAREMARK%'
       )
       SELECT
         (SELECT COUNT(*) FROM caremark_bins) AS caremark_bin_count,
         COUNT(i.rx_number) AS total_dec_rows,
         COUNT(CASE WHEN cb.bin_norm IS NOT NULL THEN 1 END) AS caremark_matched_rows,
         array_agg(DISTINCT LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))), '0')) FILTER (WHERE cb.bin_norm IS NOT NULL) AS matched_bins
       FROM inventory_rows i
       JOIN audits a ON a.id = i.audit_id
       LEFT JOIN caremark_bins cb
         ON cb.bin_norm = LTRIM(UPPER(TRIM(COALESCE(i.primary_bin,''))), '0')
       WHERE i.audit_id = $1
         AND ${inventoryStatusFilter("a")}
         AND i.date_filled IS NOT NULL
         AND TO_CHAR(i.date_filled, 'YYYY-MM') = $2`,
      [id, month],
    );
    console.log("[AberrantRisk] debug:", JSON.stringify(debugResult.rows[0]));

    const [summaryResult, ndcResult] = await Promise.all([
      pool.query(
        `${summaryCte}
        SELECT
          COUNT(DISTINCT CASE WHEN cb.bin_norm IS NOT NULL THEN f.rx_number END)                          AS total_claims,
          COALESCE(SUM(CASE WHEN cb.bin_norm IS NOT NULL THEN f.amount ELSE 0 END), 0)                    AS total_amount,
          COUNT(DISTINCT CASE WHEN ab.ndc IS NOT NULL AND cb.bin_norm IS NOT NULL THEN f.rx_number END)   AS aberrant_claims,
          COALESCE(SUM(CASE WHEN ab.ndc IS NOT NULL AND cb.bin_norm IS NOT NULL THEN f.amount ELSE 0 END), 0) AS aberrant_amount
        FROM filtered f
        LEFT JOIN aberrant_ndcs ab
          ON ab.ndc = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
        LEFT JOIN caremark_bins cb ON cb.bin_norm = f.bin_norm`,
        [id, month],
      ),
      pool.query(
        `${ndcCte}
        SELECT
          LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')  AS ndc,
          ab.product_name                                            AS drug_name,
          COUNT(DISTINCT f.rx_number)                               AS rx_count,
          COALESCE(SUM(f.amount), 0)                                AS amount,
          COALESCE(SUM(f.quantity), 0)                              AS total_billed,
          COALESCE(MAX(ws.total_ordered), 0)                        AS total_ordered
        FROM filtered f
        INNER JOIN aberrant_ndcs ab
          ON ab.ndc = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
        INNER JOIN caremark_bins cb ON cb.bin_norm = f.bin_norm
        LEFT JOIN ws
          ON ws.ndc_normalized = LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0')
        GROUP BY LPAD(REGEXP_REPLACE(f.ndc, '[^0-9]', '', 'g'), 11, '0'), ab.product_name
        ORDER BY rx_count DESC`,
        [id, month],
      ),
    ]);

    console.log(
      "[AberrantRisk] summary raw:",
      JSON.stringify(summaryResult.rows[0]),
    );

    return res.json({
      summary: summaryResult.rows[0],
      ndcs: ndcResult.rows,
    });
  } catch (error) {
    console.error("Aberrant risk summary error:", error);
    return res.status(500).json({ message: error.message });
  }
};
