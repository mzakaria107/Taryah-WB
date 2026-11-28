/**
 * specialCustomers.js — GET /api/special-customers/*
 * «أداء عملاء الاسبيشيال» — a full copy of discountShops.js (same endpoints, same maths) for a
 * second, independently maintained customer segment. The segment lives in `special_customers`
 * (uploaded / added from the page, admin-only) and saved contracts in `special_customer_contracts`.
 * Both tables are created lazily by ensureTables() below — production startup migrations stall at
 * 058 (see CLAUDE.md), so the page must not depend on its migration having run.
 * Keep in step with discountShops.js when fixing a bug in either.
 */

const express = require('express');
const xlsx    = require('xlsx');
const { v4: uuidv4 } = require('uuid');
const pool    = require('../db/pool');
const upload  = require('../middleware/upload');
const { verifyToken, applyRegionFilter, requireRoles } = require('../middleware/auth');

const router = express.Router();

/* Lazily-created tables (same columns as discount_shop_customers / discount_shop_contracts after
   migrations 087, 101–103, 114, 115). Runs once per process; retried if it fails. */
let tablesReady = null;
function ensureTables() {
  if (!tablesReady) {
    tablesReady = pool.query(`
      CREATE TABLE IF NOT EXISTS special_customers (
        customer_code VARCHAR(50) PRIMARY KEY,
        customer_name TEXT,
        uploaded_by   UUID,
        uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS special_customer_contracts (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        contract_no       SERIAL UNIQUE,
        customer_code     VARCHAR(50)  NOT NULL,
        customer_name     VARCHAR(300) NOT NULL,
        customer_name_ar  VARCHAR(300),
        region_name       VARCHAR(200),
        avg_monthly_value NUMERIC(14,2) NOT NULL DEFAULT 0,
        growth_pct        NUMERIC(6,2)  NOT NULL DEFAULT 0,
        target_value      NUMERIC(14,2) NOT NULL DEFAULT 0,
        basis             VARCHAR(10) NOT NULL DEFAULT 'qty' CHECK (basis IN ('qty', 'revenue')),
        tiers             JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_by        UUID,
        created_by_name   VARCHAR(200),
        created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by        UUID,
        updated_by_name   VARCHAR(200),
        updated_at        TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_sc_contracts_customer ON special_customer_contracts(customer_code, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sc_contracts_created  ON special_customer_contracts(created_at DESC);

      -- When/who added each customer to the list. Kept across full re-uploads (uploaded_at is not:
      -- it is rewritten on every upload). Rows that predate this column take uploaded_at.
      ALTER TABLE special_customers ADD COLUMN IF NOT EXISTS added_at      TIMESTAMPTZ;
      ALTER TABLE special_customers ADD COLUMN IF NOT EXISTS added_by_name VARCHAR(200);
      UPDATE special_customers SET added_at = uploaded_at WHERE added_at IS NULL;

      -- Append-only log of every add / remove (manual, by code, or through a full upload)
      CREATE TABLE IF NOT EXISTS special_customer_list_log (
        id            SERIAL PRIMARY KEY,
        action        VARCHAR(10)  NOT NULL CHECK (action IN ('add', 'remove')),
        customer_code VARCHAR(50)  NOT NULL,
        customer_name TEXT,
        source        VARCHAR(10)  NOT NULL CHECK (source IN ('manual', 'upload')),
        done_by       UUID,
        done_by_name  VARCHAR(200),
        done_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_sc_list_log_at   ON special_customer_list_log(done_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sc_list_log_code ON special_customer_list_log(customer_code);
    `).catch(err => { tablesReady = null; throw err; });
  }
  return tablesReady;
}
router.use((req, res, next) => {
  ensureTables().then(() => next()).catch(err => {
    console.error('[SpecialCustomers] ensureTables:', err.message);
    res.status(500).json({ error: 'تعذّر تجهيز جداول عملاء الاسبيشيال' });
  });
});

/* ── Arabic customer names ───────────────────────────────────
   Display names are always Arabic when one exists: the customers master's customer_name_ar first,
   then the row's own (sales_activity) name — whichever actually contains Arabic letters (a few
   master rows hold the English text in the Arabic column). The original name is kept as
   customer_name_en. Rows without any Arabic name keep what they had. */
const HAS_ARABIC = /[\u0600-\u06FF]/;
async function preferArabicNames(rows) {
  const codes = [...new Set(rows.map(r => r.customer_code).filter(Boolean))];
  if (!codes.length) return rows;
  const { rows: m } = await pool.query(
    'SELECT customer_code, customer_name_ar FROM customers WHERE customer_code = ANY($1::text[])', [codes]
  ).catch(() => ({ rows: [] }));
  const ar = new Map(m.map(r => [r.customer_code, r.customer_name_ar]));
  const latest = await latestInvoiceNames(codes);
  for (const r of rows) {
    // 1st choice: the name on the customer's MOST RECENT invoice (what the system prints today)
    const fromInvoice = latest.get(r.customer_code);
    if (fromInvoice) {
      if (fromInvoice !== r.customer_name) {
        if (!r.customer_name_en) r.customer_name_en = r.customer_name;
        r.customer_name = fromInvoice;
      }
      continue;
    }
    const name = [ar.get(r.customer_code), r.customer_name].find(n => n && HAS_ARABIC.test(n));
    if (name && name.trim() !== r.customer_name) {
      if (!r.customer_name_en) r.customer_name_en = r.customer_name;
      r.customer_name = name.trim();
    }
  }
  return rows;
}

/* Name on each customer's latest issued invoice: newest sales_activity line (every sales invoice,
   by year / month / day / upload time), else the newest row in `invoices` (open-balance file). */
async function latestInvoiceNames(codes) {
  const out = new Map();
  if (!codes.length) return out;
  const { rows } = await pool.query(`
    SELECT c.code,
           COALESCE(sa.name, inv.name) AS name
    FROM unnest($1::text[]) AS c(code)
    LEFT JOIN LATERAL (
      SELECT NULLIF(TRIM(x.customer_name), '') AS name FROM sales_activity x
      WHERE x.customer_code = c.code AND NULLIF(TRIM(x.customer_name), '') IS NOT NULL
      ORDER BY x.report_year DESC, x.month_num DESC, x.day DESC NULLS LAST, x.uploaded_at DESC
      LIMIT 1
    ) sa ON true
    LEFT JOIN LATERAL (
      SELECT NULLIF(TRIM(i.customer_name), '') AS name FROM invoices i
      WHERE i.customer_id = c.code AND NULLIF(TRIM(i.customer_name), '') IS NOT NULL
      ORDER BY i.invoice_date DESC NULLS LAST
      LIMIT 1
    ) inv ON true`, [codes]).catch(err => { console.error('[SpecialCustomers] latest names:', err.message); return { rows: [] }; });
  rows.forEach(r => { if (r.name) out.set(r.code, r.name); });
  return out;
}

/* Membership periods per customer, from the add/remove log + the list's add date.
   Each period is { s: 'YYYY-MM-DD' (inclusive), e: 'YYYY-MM-DD' (exclusive, the removal day) | null }.
   Dates are Riyadh calendar days. A removal with no logged add (customer predates the log) opens at
   '1900-01-01'; a current member with no logged add starts at its `added_at`. */
async function membershipIntervals() {
  const [log, list] = await Promise.all([
    pool.query(`SELECT customer_code, action, to_char(done_at AT TIME ZONE 'Asia/Riyadh', 'YYYY-MM-DD') AS d
                FROM special_customer_list_log ORDER BY done_at, id`).catch(() => ({ rows: [] })),
    pool.query(`SELECT customer_code, to_char(COALESCE(added_at, uploaded_at) AT TIME ZONE 'Asia/Riyadh', 'YYYY-MM-DD') AS d
                FROM special_customers`),
  ]);
  const inList = new Map(list.rows.map(r => [r.customer_code, r.d]));
  const ev = new Map();
  log.rows.forEach(r => { if (!ev.has(r.customer_code)) ev.set(r.customer_code, []); ev.get(r.customer_code).push(r); });
  const out = new Map();
  for (const code of new Set([...inList.keys(), ...ev.keys()])) {
    const ivs = []; let open = null;
    for (const e of ev.get(code) || []) {
      if (e.action === 'add') { if (open == null) open = e.d; }
      else { ivs.push({ s: open ?? '1900-01-01', e: e.d }); open = null; }
    }
    if (inList.has(code)) {
      if (open != null) ivs.push({ s: open, e: null });
      else ivs.push({ s: inList.get(code) || '1900-01-01', e: null }); // member with no open logged add
    }
    out.set(code, ivs.filter(iv => !iv.e || iv.e > iv.s));
  }
  return { intervals: out, inList };
}

/* ── Constants ────────────────────────────────────────────── */
// The customer_code segment now lives in the special_customers table
// (see migration 087) instead of a hardcoded JS array, so it can be
// refreshed periodically via POST /customer-list/upload without a code
// deploy. These two fragments are still built once as plain SQL strings —
// every call site below just interpolates them as a boolean condition,
// unchanged from the old hardcoded-array version.
const CATEGORY_FILTER = `sa.customer_code IN (SELECT customer_code FROM special_customers)`;
const CAT_PLAIN       = `customer_code IN (SELECT customer_code FROM special_customers)`;

const MONTH_AR = {
  1:'يناير',2:'فبراير',3:'مارس',4:'أبريل',5:'مايو',6:'يونيو',
  7:'يوليو',8:'أغسطس',9:'سبتمبر',10:'أكتوبر',11:'نوفمبر',12:'ديسمبر',
};

/* ── Shared helpers ────────────────────────────────────────── */
// regionId may be a single id or an array of ids (a user can now be
// assigned more than one region) — returns the flattened list of
// name_ar/name_en branch labels for all of them, or null if none.
async function resolveRegionBranch(regionId) {
  if (!regionId || (Array.isArray(regionId) && !regionId.length)) return null;
  const ids = Array.isArray(regionId) ? regionId : [regionId];
  try {
    const res = await pool.query(
      'SELECT name_ar, name_en FROM regions WHERE id = ANY($1::int[])', [ids]
    );
    if (!res.rows.length) return null;
    const names = res.rows.flatMap(r => [r.name_ar, r.name_en]).filter(Boolean);
    return names.length ? names : null;
  } catch { return null; }
}

/* Region filter as a REPEATED `branch_name` query key, so the caller can
   keep several regions at once or drop one and keep the rest — mkBranch()
   below already emits `= ANY($n::text[])` for an array, so this only needs
   to normalize the incoming param shape (single value, repeated values, or
   absent = "جميع المناطق"). De-duplicated; empty → null exactly like the
   old single-value branch_name did, so an unfiltered request is unchanged. */
function branchScope(query) {
  let v = query.branch_name;
  if (v == null) return null;
  if (!Array.isArray(v)) v = [v];
  const out = [...new Set(v.map(x => String(x).trim()).filter(Boolean))];
  return out.length ? (out.length === 1 ? out[0] : out) : null;
}

function mkBranch(branch, p, alias) {
  if (!branch) return { sql: '', val: null, p };
  const col = alias ? `${alias}.branch_name` : 'branch_name';
  if (Array.isArray(branch)) {
    return { sql: ` AND ${col} = ANY($${p}::text[])`, val: branch, p: p + 1 };
  }
  return { sql: ` AND ${col} = $${p}`, val: branch, p: p + 1 };
}

/* ── Period (year/month vs. explicit date range) helper ──────
   `period` is either { years:[...], months:[...] } (the page's normal
   multi-select filter) or { range: [dateFrom, dateTo] } (the calendar
   from/to override). Both consume exactly the next 1–2 slots of `params`
   and return a boolean SQL fragment — mirrors the exact pattern already
   proven in salesReport.js's /branch-summary (make_date reconstruction
   from report_year/month_num/day, day is NOT NULL on every row). */
function periodFragment(params, alias, period) {
  const a = alias ? `${alias}.` : '';
  if (period.range) {
    params.push(period.range[0], period.range[1]);
    const p = params.length;
    return `make_date(${a}report_year::int, ${a}month_num::int, ${a}day::int) BETWEEN $${p - 1}::date AND $${p}::date`;
  }
  params.push(period.years, period.months);
  const p = params.length;
  return `${a}report_year = ANY($${p - 1}::int[]) AND ${a}month_num = ANY($${p}::int[])`;
}

/* Parses ?date_from=&date_to= into { range: [from,to] } or null. */
function parseDateRange(query) {
  const dateFrom = (query.date_from || '').trim();
  const dateTo   = (query.date_to   || '').trim();
  if (!dateFrom || !dateTo) return { useRange: false, dateFrom: null, dateTo: null };
  return { useRange: true, dateFrom, dateTo };
}

/* ── Working days ─────────────────────────────────────────── */
const HOLIDAYS = [
  { year: 2026, month: 5, days: [27, 28, 29] },
];
function isHoliday(y, m, d) {
  return HOLIDAYS.some(h => h.year === y && h.month === m && h.days.includes(d));
}
function workingDays(year, month) {
  const today   = new Date();
  const isCur   = today.getFullYear() === year && today.getMonth() + 1 === month;
  const lastDay = isCur ? today.getDate() : new Date(year, month, 0).getDate();
  let n = 0;
  for (let d = 1; d <= lastDay; d++) {
    if (new Date(year, month - 1, d).getDay() !== 5 && !isHoliday(year, month, d)) n++;
  }
  return Math.max(n, 1);
}
// Same working-days rule (skip Friday only) applied to an explicit calendar
// range instead of a whole month; capped at "today" if the range runs into
// the future, same as workingDays() capping an in-progress current month.
function workingDaysInRange(fromStr, toStr) {
  const from = new Date(`${fromStr}T00:00:00`);
  const to   = new Date(`${toStr}T00:00:00`);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const cap = to > today ? today : to;
  let n = 0;
  for (let d = new Date(from); d <= cap; d.setDate(d.getDate() + 1)) {
    if (d.getDay() !== 5 && !isHoliday(d.getFullYear(), d.getMonth() + 1, d.getDate())) n++;
  }
  return Math.max(n, 1);
}

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/summary
   Full performance summary for the selected month, or for an
   explicit ?date_from=&date_to= calendar range which overrides
   the year/month selection entirely (see periodFragment above).
════════════════════════════════════════════════════════════ */
router.get('/summary', verifyToken, applyRegionFilter, async (req, res) => {
  /* Accept either a single ?year= or a multi-select ?years=2024,2025,2026.
     When multiple years are selected, "cur" aggregates the given month
     summed across all of them; the prev-month comparison is disabled
     (there's no single unambiguous "previous period" for a year set) by
     passing an empty prev-years array — every prev query then naturally
     returns zero rows, and the existing null-guarded deviation math
     already renders "—" for those fields without any special-casing. */
  const yearsParam = (req.query.years || '').trim();
  const yearsArr = yearsParam
    ? [...new Set(yearsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
    : [parseInt(req.query.year) || new Date().getFullYear()];
  const isMultiYear = yearsArr.length > 1;
  const year  = yearsArr[0];

  /* Same multi-select treatment as years: accept ?months=6,7,8 or a single
     ?month=. With several months selected, "cur" sums all of them and the
     prev-period comparison is disabled the same way (empty prev array →
     every prev query naturally returns zero, deviations render "—"). */
  const monthsParam = (req.query.months || '').trim();
  const monthsArr = monthsParam
    ? [...new Set(monthsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
    : [parseInt(req.query.month) || (new Date().getMonth() + 1)];
  const isMultiMonth = monthsArr.length > 1;
  const month = monthsArr[0];
  const isMultiPeriod = isMultiYear || isMultiMonth;

  /* An explicit calendar range overrides year/month entirely and can span
     multiple months/years — same pattern as salesReport.js /branch-summary. */
  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

  const rep = (req.query.salesrep_name || '').trim() || null;

  const prevMonth = month === 1 ? 12 : month - 1;
  const prevYear  = month === 1 ? year - 1 : year;
  const disablePrev   = isMultiPeriod || useRange;
  const prevYearsArr  = disablePrev ? [] : [prevYear];
  const prevMonthsArr = disablePrev ? [] : [prevMonth];

  const curPeriod  = useRange ? { range: [dateFrom, dateTo] } : { years: yearsArr, months: monthsArr };
  const prevPeriod = { years: prevYearsArr, months: prevMonthsArr };

  const wdCur  = useRange
    ? workingDaysInRange(dateFrom, dateTo)
    : yearsArr.reduce((s, y) => s + monthsArr.reduce((s2, m) => s2 + workingDays(y, m), 0), 0);
  const wdPrev = disablePrev ? 0 : workingDays(prevYear, prevMonth);

  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    /* ── Build base WHERE params for a period (current or prev) ── */
    function baseParams(period, extraRep) {
      const params = [];
      const periodSql = periodFragment(params, 'sa', period);
      const b = mkBranch(branch, params.length + 1, 'sa');
      if (b.val !== null) params.push(b.val);
      const r = extraRep || rep;
      if (r) params.push(r);
      const repSql = r ? ` AND sa.salesrep_name = $${params.length}` : '';
      return { params, periodSql, bSql: b.sql, repSql };
    }

    /* ── Helper: main aggregate for a period ────────────────
       active_customers = any invoice (no qty filter)
       inactive_customers = SUM(qty) <= 0                       */
    async function monthAgg(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const r = await pool.query(`
        WITH cust AS (
          SELECT sa.customer_code, SUM(sa.qty) AS net_qty
          FROM sales_activity sa
          WHERE ${periodSql}
            AND ${CATEGORY_FILTER}${bSql}${repSql}
          GROUP BY sa.customer_code
        )
        SELECT
          COUNT(*)::int                                  AS active_customers,
          COUNT(CASE WHEN net_qty <= 0 THEN 1 END)::int  AS inactive_customers,
          (SELECT COALESCE(SUM(qty),0)::bigint
           FROM sales_activity sa
           WHERE ${periodSql}
             AND ${CATEGORY_FILTER}${bSql}${repSql})     AS total_qty,
          (SELECT COALESCE(SUM(bad_return_qty),0)::bigint
           FROM sales_activity sa
           WHERE ${periodSql}
             AND ${CATEGORY_FILTER}${bSql}${repSql})     AS total_returns
        FROM cust
      `, params);
      return r.rows[0] ?? { active_customers:0, inactive_customers:0, total_qty:0, total_returns:0 };
    }

    /* ── Helper: customer codes present in a period ─────────── */
    async function codesInMonth(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const r = await pool.query(`
        SELECT DISTINCT customer_code
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${bSql}${repSql}
      `, params);
      return new Set(r.rows.map(x => x.customer_code));
    }

    /* ── Helper: new customers this period (not seen before it) ──
       "Earlier" means an earlier (year, month) than the EARLIEST of the
       selected years/months, or (in range mode) any date before the
       range's start — computed as a tuple/date comparison so it works
       correctly regardless of how many years/months are selected. */
    async function newCustCount(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      let cutoffSql;
      if (period.range) {
        params.push(period.range[0]);
        cutoffSql = `make_date(report_year::int, month_num::int, day::int) < $${params.length}::date`;
      } else {
        const earliestYear  = period.years.length ? Math.min(...period.years) : 0;
        const earliestMonth = period.months.length ? Math.min(...period.months) : 0;
        cutoffSql = `(report_year < ${earliestYear} OR (report_year = ${earliestYear} AND month_num < ${earliestMonth}))`;
      }
      const r = await pool.query(`
        SELECT COUNT(DISTINCT customer_code)::int AS cnt
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${bSql}${repSql}
          AND customer_code NOT IN (
            SELECT DISTINCT customer_code FROM sales_activity
            WHERE ${cutoffSql}
              AND ${CAT_PLAIN}
          )
      `, params);
      return Number(r.rows[0]?.cnt || 0);
    }

    /* ── Helper: monthly trend ──────────────────────────────
       Normal mode: every month of the selected year(s) (unfiltered by
       month, so the chart shows the whole year around the selection).
       Range mode: scoped to the explicit date range, still grouped by
       month_num — the same "sum across selected years by month_num"
       simplification the multi-year path already uses. */
    async function monthlyTrend() {
      const trendParams = [];
      let periodSql;
      if (useRange) {
        trendParams.push(dateFrom, dateTo);
        periodSql = `make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $1::date AND $2::date`;
      } else {
        trendParams.push(yearsArr);
        periodSql = `sa.report_year = ANY($1::int[])`;
      }
      const b = mkBranch(branch, trendParams.length + 1, 'sa');
      if (b.val !== null) trendParams.push(b.val);
      if (rep) trendParams.push(rep);
      const rSql = rep ? ` AND sa.salesrep_name = $${trendParams.length}` : '';

      const r = await pool.query(`
        SELECT
          sa.month_num,
          COALESCE(MAX(sa.month_name), '') AS month_name,
          COALESCE(SUM(sa.qty),0)::bigint             AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint  AS total_returns,
          COUNT(DISTINCT sa.customer_code)::int        AS active_customers
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${b.sql}${rSql}
        GROUP BY sa.month_num
        ORDER BY sa.month_num
      `, trendParams);
      return r.rows.map(row => ({
        month_num:        Number(row.month_num),
        month_name:       MONTH_AR[Number(row.month_num)] || row.month_name,
        total_qty:        Number(row.total_qty),
        total_returns:    Number(row.total_returns),
        active_customers: Number(row.active_customers),
        returns_pct:      Number(row.total_qty) > 0
          ? +(Number(row.total_returns) / Number(row.total_qty) * 100).toFixed(1)
          : 0,
      }));
    }

    /* ── Helper: per-region breakdown ─────────────────────── */
    async function byRegion(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const r = await pool.query(`
        SELECT
          COALESCE(TRIM(sa.branch_name), 'غير محدد') AS branch_name,
          COUNT(DISTINCT sa.customer_code)::int        AS active_customers,
          COALESCE(SUM(sa.qty),0)::bigint              AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint   AS total_returns
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${bSql}${repSql}
        GROUP BY COALESCE(TRIM(sa.branch_name), 'غير محدد')
        ORDER BY total_qty DESC
      `, params);
      return r.rows;
    }

    /* ── Helper: per-rep breakdown ─────────────────────────── */
    async function byRep(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const r = await pool.query(`
        SELECT
          TRIM(sa.salesrep_name)                      AS salesrep_name,
          COALESCE(TRIM(sa.branch_name), 'غير محدد')  AS branch_name,
          COUNT(DISTINCT sa.customer_code)::int        AS active_customers,
          COALESCE(SUM(sa.qty),0)::bigint              AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint   AS total_returns
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${bSql}${repSql}
          AND sa.salesrep_name IS NOT NULL AND TRIM(sa.salesrep_name) != ''
        GROUP BY TRIM(sa.salesrep_name), COALESCE(TRIM(sa.branch_name), 'غير محدد')
        ORDER BY total_qty DESC
      `, params);
      return r.rows;
    }

    /* ── Helper: per-item breakdown (top/bottom sellers) ───── */
    async function byItem(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const r = await pool.query(`
        SELECT
          COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد')     AS item_name,
          COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد') AS item_category,
          COALESCE(SUM(sa.qty),0)::bigint              AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint   AS total_returns,
          COUNT(DISTINCT sa.invoice_number)::int                                 AS invoice_count
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${CATEGORY_FILTER}${bSql}${repSql}
        GROUP BY
          COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد'),
          COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد')
        ORDER BY total_qty DESC
      `, params);
      return r.rows;
    }

    /* ── Helper: top customers ─────────────────────────────── */
    async function topCustomers(period) {
      const { params, periodSql, bSql, repSql } = baseParams(period);
      const custAgg = (filterSql, extra = []) => pool.query(`
        SELECT
          sa.customer_code,
          MAX(sa.customer_name)                       AS customer_name,
          MAX(TRIM(sa.branch_name))                   AS branch_name,
          MAX(TRIM(sa.salesrep_name))                 AS salesrep_name,
          COALESCE(SUM(sa.qty),0)::int                AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::int     AS total_returns,
          COUNT(DISTINCT sa.invoice_number)::int                               AS invoice_count,
          COALESCE(SUM(sa.net_revenue),0)::numeric    AS revenue,
          COALESCE(SUM(sa.qty)         FILTER (WHERE TRIM(COALESCE(sa.item_category_en,'')) LIKE 'دجاج مبرد%'),0)::numeric AS chilled_qty,
          COALESCE(SUM(sa.net_revenue) FILTER (WHERE TRIM(COALESCE(sa.item_category_en,'')) LIKE 'دجاج مبرد%'),0)::numeric AS chilled_revenue
        FROM sales_activity sa
        WHERE ${periodSql}
          AND ${filterSql}${bSql}${repSql}
        GROUP BY sa.customer_code
        ORDER BY total_qty DESC
      `, [...params, ...extra]);
      const r = await custAgg(CATEGORY_FILTER);

      /* Customers REMOVED from the list who are no longer members: listed too (flag removed_from_list)
         when they had sales in the period, since their in-list sales count in the membership columns. */
      const { intervals } = await membershipIntervals();
      const removedCodes = [...intervals.entries()]
        .filter(([code, ivs]) => ivs.length && ivs.every(iv => iv.e) && !r.rows.some(x => x.customer_code === code))
        .map(([code]) => code);
      if (removedCodes.length) {
        const rr = await custAgg(`sa.customer_code = ANY($${params.length + 1}::text[])`, [removedCodes]);
        rr.rows.forEach(x => { x.removed_from_list = true; r.rows.push(x); });
      }

      /* Membership qty / value: only invoices dated inside a membership period (add day … day before removal) */
      const ivCodes = [], ivS = [], ivE = [];
      intervals.forEach((ivs, code) => ivs.forEach(iv => { ivCodes.push(code); ivS.push(iv.s); ivE.push(iv.e); }));
      const memBy = new Map();
      if (ivCodes.length) {
        const k = params.length;
        const mem = await pool.query(`
          SELECT sa.customer_code, COALESCE(SUM(sa.qty),0)::numeric AS qty, COALESCE(SUM(sa.net_revenue),0)::numeric AS revenue
          FROM sales_activity sa
          JOIN unnest($${k + 1}::text[], $${k + 2}::date[], $${k + 3}::date[]) AS iv(code, s, e)
            ON iv.code = sa.customer_code
           AND make_date(sa.report_year::int, sa.month_num::int, COALESCE(sa.day, 1)::int) >= iv.s
           AND (iv.e IS NULL OR make_date(sa.report_year::int, sa.month_num::int, COALESCE(sa.day, 1)::int) < iv.e)
          WHERE ${periodSql}${bSql}${repSql}
          GROUP BY sa.customer_code
        `, [...params, ivCodes, ivS, ivE]);
        mem.rows.forEach(m => memBy.set(m.customer_code, m));
      }
      r.rows.forEach(c => {
        const m = memBy.get(c.customer_code);
        c.member_qty = m ? Number(m.qty) : 0;
        c.member_revenue = m ? Number(m.revenue) : 0;
        const ivs = intervals.get(c.customer_code) || [];
        c.member_since = ivs.length ? ivs[ivs.length - 1].s : null;
        c.member_until = ivs.length ? ivs[ivs.length - 1].e : null;
      });

      // Top 3 items per customer by net qty, each with its own weighted price
      const it = await pool.query(`
        SELECT customer_code, item_name, item_name_ar, qty, revenue FROM (
          SELECT sa.customer_code,
                 COALESCE(NULLIF(TRIM(sa.item_name_en),''),'غير محدد') AS item_name,
                 MAX(qi.item_name_ar) AS item_name_ar,
                 SUM(sa.qty)::numeric AS qty, SUM(sa.net_revenue)::numeric AS revenue,
                 ROW_NUMBER() OVER (PARTITION BY sa.customer_code ORDER BY SUM(sa.qty) DESC) AS rn
          FROM sales_activity sa
          LEFT JOIN quality_returns_item_info qi ON qi.item_name_en = TRIM(sa.item_name_en)
          WHERE ${periodSql}
            AND ${CATEGORY_FILTER}${bSql}${repSql}
          GROUP BY sa.customer_code, COALESCE(NULLIF(TRIM(sa.item_name_en),''),'غير محدد')
        ) x WHERE rn <= 3 AND qty > 0
        ORDER BY customer_code, rn
      `, params).catch(async err => {
        // quality_returns_item_info may not exist on an old database — retry without Arabic names
        console.error('[SpecialCustomers] top items (retrying without Arabic names):', err.message);
        return pool.query(`
          SELECT customer_code, item_name, NULL AS item_name_ar, qty, revenue FROM (
            SELECT sa.customer_code, COALESCE(NULLIF(TRIM(sa.item_name_en),''),'غير محدد') AS item_name,
                   SUM(sa.qty)::numeric AS qty, SUM(sa.net_revenue)::numeric AS revenue,
                   ROW_NUMBER() OVER (PARTITION BY sa.customer_code ORDER BY SUM(sa.qty) DESC) AS rn
            FROM sales_activity sa
            WHERE ${periodSql} AND ${CATEGORY_FILTER}${bSql}${repSql}
            GROUP BY sa.customer_code, COALESCE(NULLIF(TRIM(sa.item_name_en),''),'غير محدد')
          ) x WHERE rn <= 3 AND qty > 0 ORDER BY customer_code, rn`, params);
      });
      const topByCust = {};
      it.rows.forEach(x => {
        (topByCust[x.customer_code] = topByCust[x.customer_code] || []).push({
          item_name: x.item_name_ar || x.item_name, item_name_en: x.item_name,
          qty: Number(x.qty), asp: Number(x.qty) > 0 ? +(Number(x.revenue) / Number(x.qty)).toFixed(2) : null,
        });
      });
      r.rows.forEach(c => { c.top_items = topByCust[c.customer_code] || []; });

      /* List customers with NO sales line in the period (zero sales) — appended with zeros so the
         tab shows every customer of the list. Region = master → latest sale's branch → invoices
         (same as /customer-list); rep = rep of the latest sale. Branch / rep filters apply to those. */
      const seen = new Set(r.rows.map(x => x.customer_code));
      const z = await pool.query(`
        SELECT d.customer_code, d.customer_name,
               COALESCE(rg.name_ar, ls.branch_name, ir.name_ar) AS branch_name,
               ls.salesrep_name, ls.last_date
        FROM special_customers d
        LEFT JOIN customers c ON c.customer_code = d.customer_code
        LEFT JOIN regions rg ON rg.id = c.region_id
        LEFT JOIN LATERAL (
          SELECT NULLIF(TRIM(sa.branch_name),'') AS branch_name, NULLIF(TRIM(sa.salesrep_name),'') AS salesrep_name,
                 make_date(sa.report_year::int, sa.month_num::int, COALESCE(sa.day,1)::int)::text AS last_date
          FROM sales_activity sa WHERE sa.customer_code = d.customer_code
          ORDER BY sa.report_year DESC, sa.month_num DESC, sa.day DESC NULLS LAST LIMIT 1
        ) ls ON true
        LEFT JOIN LATERAL (
          SELECT g.name_ar FROM invoices i JOIN regions g ON g.id = i.region_id
          WHERE i.customer_id = d.customer_code GROUP BY g.name_ar ORDER BY COUNT(*) DESC LIMIT 1
        ) ir ON true`);
      const branchSet = branch ? new Set([].concat(branch)) : null;
      z.rows.filter(x => !seen.has(x.customer_code))
        .filter(x => !branchSet || branchSet.has(x.branch_name))
        .filter(x => !rep || x.salesrep_name === rep)
        .forEach(x => r.rows.push({
          customer_code: x.customer_code, customer_name: x.customer_name,
          branch_name: x.branch_name, salesrep_name: x.salesrep_name,
          total_qty: 0, total_returns: 0, invoice_count: 0, revenue: 0, chilled_qty: 0, chilled_revenue: 0,
          top_items: [], no_sales: true, last_sale_date: x.last_date || null,
          member_qty: 0, member_revenue: 0,
          member_since: (intervals.get(x.customer_code) || []).slice(-1)[0]?.s || null, member_until: null,
        }));
      return r.rows;
    }

    /* ── Run all queries in parallel ───────────────────────── */
    const [
      aCur, aPrev,
      codesCur, codesPrev,
      trend,
      regCur, regPrev,
      repCur, repPrev,
      customers,
      newCount,
      itemCur, itemPrev,
    ] = await Promise.all([
      monthAgg(curPeriod),
      monthAgg(prevPeriod),
      codesInMonth(curPeriod),
      codesInMonth(prevPeriod),
      monthlyTrend(),
      byRegion(curPeriod),
      byRegion(prevPeriod),
      byRep(curPeriod),
      byRep(prevPeriod),
      topCustomers(curPeriod),
      newCustCount(curPeriod),
      byItem(curPeriod),
      byItem(prevPeriod),
    ]);

    const stoppedCount = [...codesPrev].filter(c => !codesCur.has(c)).length;

    /* ── Merge prev qty into region/rep/item rows ──────────── */
    const prevRegMap  = Object.fromEntries(regPrev.map(r => [r.branch_name, Number(r.total_qty)]));
    const prevRepMap  = Object.fromEntries(repPrev.map(r => [r.salesrep_name, Number(r.total_qty)]));
    const prevItemMap = Object.fromEntries(itemPrev.map(r => [r.item_name, Number(r.total_qty)]));

    const tQtyCur  = Number(aCur.total_qty);
    const tQtyPrev = Number(aPrev.total_qty);
    const tRetCur  = Number(aCur.total_returns);
    const tRetPrev = Number(aPrev.total_returns);

    res.json({
      meta: {
        year, years: yearsArr, is_multi_year: isMultiYear,
        month, months: monthsArr, is_multi_month: isMultiMonth,
        prev_year: prevYear, prev_month: prevMonth,
        working_days_cur: wdCur, working_days_prev: wdPrev,
        category: 'Special Customers',
        use_date_range: useRange, date_from: dateFrom, date_to: dateTo,
      },

      cur: {
        total_qty:          tQtyCur,
        total_returns:      tRetCur,
        returns_pct:        tQtyCur > 0 ? +(tRetCur / tQtyCur * 100).toFixed(1) : 0,
        active_customers:   Number(aCur.active_customers),
        inactive_customers: Number(aCur.inactive_customers),
        daily_avg:          +(tQtyCur / wdCur).toFixed(1),
        avg_per_customer:   aCur.active_customers > 0
          ? +(tQtyCur / Number(aCur.active_customers)).toFixed(1)
          : 0,
        new_customers:      newCount,
        stopped_customers:  stoppedCount,
      },

      prev: {
        total_qty:        tQtyPrev,
        total_returns:    tRetPrev,
        returns_pct:      tQtyPrev > 0 ? +(tRetPrev / tQtyPrev * 100).toFixed(1) : 0,
        active_customers: Number(aPrev.active_customers),
        daily_avg:        +(tQtyPrev / wdPrev).toFixed(1),
      },

      deviation: {
        qty_pct:      tQtyPrev > 0 ? +((tQtyCur - tQtyPrev) / tQtyPrev * 100).toFixed(1) : null,
        returns_delta: tQtyCur > 0 && tQtyPrev > 0
          ? +((tRetCur/tQtyCur - tRetPrev/tQtyPrev) * 100).toFixed(1)
          : null,
        customers_pct: Number(aPrev.active_customers) > 0
          ? +((Number(aCur.active_customers) - Number(aPrev.active_customers)) / Number(aPrev.active_customers) * 100).toFixed(1)
          : null,
        daily_avg_pct: aPrev.daily_avg > 0
          ? +((tQtyCur/wdCur - tQtyPrev/wdPrev) / (tQtyPrev/wdPrev) * 100).toFixed(1)
          : null,
      },

      trend,

      by_region: regCur.map(r => ({
        branch_name:      r.branch_name,
        total_qty:        Number(r.total_qty),
        total_returns:    Number(r.total_returns),
        active_customers: Number(r.active_customers),
        prev_qty:         prevRegMap[r.branch_name] || 0,
        returns_pct:      Number(r.total_qty) > 0
          ? +(Number(r.total_returns) / Number(r.total_qty) * 100).toFixed(1)
          : 0,
      })),

      by_rep: repCur.map(r => ({
        salesrep_name:    r.salesrep_name,
        branch_name:      r.branch_name,
        total_qty:        Number(r.total_qty),
        total_returns:    Number(r.total_returns),
        active_customers: Number(r.active_customers),
        prev_qty:         prevRepMap[r.salesrep_name] || 0,
        returns_pct:      Number(r.total_qty) > 0
          ? +(Number(r.total_returns) / Number(r.total_qty) * 100).toFixed(1)
          : 0,
      })),

      by_item: itemCur.map(it => ({
        item_name:     it.item_name,
        item_category: it.item_category,
        total_qty:     Number(it.total_qty),
        prev_qty:      prevItemMap[it.item_name] || 0,
        total_returns: Number(it.total_returns),
        invoice_count: Number(it.invoice_count),
        returns_pct:   Number(it.total_qty) > 0
          ? +(Number(it.total_returns) / Number(it.total_qty) * 100).toFixed(1)
          : 0,
      })),

      customers: (await preferArabicNames(customers.map(c => ({ customer_code: c.customer_code, customer_name: c.customer_name })))).map((n, i) => ({ c: customers[i], n })).map(({ c, n }) => ({
        customer_code:   c.customer_code,
        customer_name:   n.customer_name,
        customer_name_en: n.customer_name_en || null,
        branch_name:     c.branch_name,
        salesrep_name:   c.salesrep_name,
        total_qty:       Number(c.total_qty),
        total_returns:   Number(c.total_returns),
        invoice_count:   Number(c.invoice_count),
        returns_pct:     Number(c.total_qty) > 0
          ? +(Number(c.total_returns) / Number(c.total_qty) * 100).toFixed(1)
          : 0,
        // weighted average prices: net revenue ÷ net qty (overall, and chilled «دجاج مبرد…» only)
        asp:         Number(c.total_qty) > 0 ? +(Number(c.revenue) / Number(c.total_qty)).toFixed(2) : null,
        chilled_asp: Number(c.chilled_qty) > 0 ? +(Number(c.chilled_revenue) / Number(c.chilled_qty)).toFixed(2) : null,
        top_items:   c.top_items || [],
        no_sales:    !!c.no_sales,               // in the list but no sales line at all in the period
        last_sale_date: c.last_sale_date || null,
        // sales counted only while the customer was in the list (add day … day before removal)
        member_qty:      c.member_qty != null ? Number(c.member_qty) : null,
        member_revenue:  c.member_revenue != null ? +Number(c.member_revenue).toFixed(2) : null,
        member_since:    c.member_since || null,
        member_until:    c.member_until || null,
        removed_from_list: !!c.removed_from_list,
      })),
    });

  } catch (err) {
    console.error('[SpecialCustomers]', err);
    res.status(500).json({ error: 'خطأ في جلب بيانات عملاء الاسبيشيال' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/customer-matrix
   Whole-period monthly sales/returns/revenue matrix per customer
   (summed across every year present, or narrowed to an explicit
   ?date_from=&date_to= range) — rows are the top N customers by
   period qty, columns are months 1-12. Each row also carries the
   customer's branch_name. Honors branch_name / salesrep_name filters.
════════════════════════════════════════════════════════════ */
router.get('/customer-matrix', verifyToken, applyRegionFilter, async (req, res) => {
  const rep   = (req.query.salesrep_name || '').trim() || null;
  const limit = Math.min(parseInt(req.query.limit) || 25, 50);
  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const params = [];
    let dateSql = '';
    if (useRange) {
      params.push(dateFrom, dateTo);
      dateSql = ` AND make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
    }
    const b = mkBranch(branch, params.length + 1, 'sa');
    if (b.val !== null) params.push(b.val);
    if (rep) params.push(rep);
    const repSql = rep ? ` AND sa.salesrep_name = $${params.length}` : '';

    const r = await pool.query(`
      SELECT
        sa.customer_code                              AS customer_code,
        MAX(sa.customer_name)                         AS customer_name,
        MAX(TRIM(sa.branch_name))                     AS branch_name,
        sa.month_num::int                              AS month_num,
        COALESCE(SUM(sa.qty),0)::bigint                AS total_qty,
        COALESCE(SUM(sa.bad_return_qty),0)::bigint     AS total_returns,
        COALESCE(SUM(sa.net_revenue),0)::numeric       AS net_revenue
      FROM sales_activity sa
      WHERE ${CATEGORY_FILTER}${dateSql}${b.sql}${repSql}
      GROUP BY sa.customer_code, sa.month_num
    `, params);

    /* ── Pivot rows → { customer_code → { name, branch, months[12], annual totals } } ── */
    const byCust = {};
    for (const row of r.rows) {
      const key = row.customer_code;
      if (!byCust[key]) {
        byCust[key] = {
          customer_code:  row.customer_code,
          customer_name:  row.customer_name,
          branch_name:    row.branch_name || 'غير محدد',
          annual_qty:     0,
          annual_returns: 0,
          annual_revenue: 0,
          months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, qty: 0, returns: 0, revenue: 0 })),
        };
      }
      const entry = byCust[key];
      const qty = Number(row.total_qty);
      const ret = Number(row.total_returns);
      const rev = Number(row.net_revenue);
      entry.months[row.month_num - 1].qty     = qty;
      entry.months[row.month_num - 1].returns = ret;
      entry.months[row.month_num - 1].revenue = rev;
      entry.annual_qty     += qty;
      entry.annual_returns += ret;
      entry.annual_revenue += rev;
    }

    const items = await preferArabicNames(Object.values(byCust)
      .sort((a, b2) => b2.annual_qty - a.annual_qty)
      .slice(0, limit));

    const maxQty = items.reduce((m, it) => Math.max(m, ...it.months.map(mo => mo.qty)), 1);

    res.json({ month_names: MONTH_AR, max_qty: maxQty, items });
  } catch (err) {
    console.error('[SpecialCustomers] customer-matrix:', err);
    res.status(500).json({ error: 'خطأ في جلب مصفوفة العملاء' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/item-overview
   Whole-period totals per item (or narrowed to an explicit
   ?date_from=&date_to= range) — powers the "كامل الفترة" best/worst
   sellers cards. Honors branch_name / salesrep_name filters.
════════════════════════════════════════════════════════════ */
router.get('/item-overview', verifyToken, applyRegionFilter, async (req, res) => {
  const rep = (req.query.salesrep_name || '').trim() || null;
  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const params = [];
    let dateSql = '';
    if (useRange) {
      params.push(dateFrom, dateTo);
      dateSql = ` AND make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
    }
    const b = mkBranch(branch, params.length + 1, 'sa');
    if (b.val !== null) params.push(b.val);
    if (rep) params.push(rep);
    const repSql = rep ? ` AND sa.salesrep_name = $${params.length}` : '';

    const r = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد')     AS item_name,
        COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد') AS item_category,
        COALESCE(SUM(sa.qty),0)::bigint              AS total_qty,
        COALESCE(SUM(sa.bad_return_qty),0)::bigint   AS total_returns,
        COUNT(DISTINCT sa.invoice_number)::int                                 AS invoice_count
      FROM sales_activity sa
      WHERE ${CATEGORY_FILTER}${dateSql}${b.sql}${repSql}
      GROUP BY
        COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد'),
        COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد')
      ORDER BY total_qty DESC
    `, params);

    const items = r.rows.map(row => ({
      item_name:     row.item_name,
      item_category: row.item_category,
      total_qty:     Number(row.total_qty),
      total_returns: Number(row.total_returns),
      invoice_count: Number(row.invoice_count),
      returns_pct:   Number(row.total_qty) > 0
        ? +(Number(row.total_returns) / Number(row.total_qty) * 100).toFixed(1)
        : 0,
    }));

    res.json({ items });
  } catch (err) {
    console.error('[SpecialCustomers] item-overview:', err);
    res.status(500).json({ error: 'خطأ في جلب إجمالي الأصناف لكامل الفترة' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/item-matrix
   Monthly sales/returns matrix per item for a given year, or for
   an explicit ?date_from=&date_to= range (which overrides ?year=)
   — rows are the top N items (by qty), columns are months 1-12.
   Honors branch_name / salesrep_name filters.
════════════════════════════════════════════════════════════ */
router.get('/item-matrix', verifyToken, applyRegionFilter, async (req, res) => {
  const year  = parseInt(req.query.year) || new Date().getFullYear();
  const rep   = (req.query.salesrep_name || '').trim() || null;
  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const params = [];
    let periodSql;
    if (useRange) {
      params.push(dateFrom, dateTo);
      periodSql = `make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $1::date AND $2::date`;
    } else {
      params.push(year);
      periodSql = `sa.report_year=$1`;
    }
    const b = mkBranch(branch, params.length + 1, 'sa');
    if (b.val !== null) params.push(b.val);
    if (rep) params.push(rep);
    const repSql = rep ? ` AND sa.salesrep_name = $${params.length}` : '';

    /* One row per (item, month) — aggregated in JS into a matrix
       so the whole year comes back in a single query. */
    const r = await pool.query(`
      SELECT
        COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد')     AS item_name,
        COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد') AS item_category,
        sa.month_num::int                            AS month_num,
        COALESCE(SUM(sa.qty),0)::bigint               AS total_qty,
        COALESCE(SUM(sa.bad_return_qty),0)::bigint    AS total_returns
      FROM sales_activity sa
      WHERE ${periodSql}
        AND ${CATEGORY_FILTER}${b.sql}${repSql}
      GROUP BY
        COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد'),
        COALESCE(NULLIF(TRIM(sa.item_category_en), ''), 'غير محدد'),
        sa.month_num
    `, params);

    /* ── Pivot rows → { item_name → { category, months[12], annual_qty, annual_returns } } ── */
    const byItem = {};
    for (const row of r.rows) {
      const key = row.item_name;
      if (!byItem[key]) {
        byItem[key] = {
          item_name:      row.item_name,
          item_category:  row.item_category,
          annual_qty:     0,
          annual_returns: 0,
          months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, qty: 0, returns: 0 })),
        };
      }
      const entry = byItem[key];
      const qty = Number(row.total_qty);
      const ret = Number(row.total_returns);
      entry.months[row.month_num - 1].qty     = qty;
      entry.months[row.month_num - 1].returns = ret;
      entry.annual_qty     += qty;
      entry.annual_returns += ret;
    }

    const items = Object.values(byItem)
      .sort((a, b2) => b2.annual_qty - a.annual_qty)
      .slice(0, limit);

    const maxQty = items.reduce((m, it) => Math.max(m, ...it.months.map(mo => mo.qty)), 1);

    res.json({
      year,
      month_names: MONTH_AR,
      max_qty: maxQty,
      items,
    });
  } catch (err) {
    console.error('[SpecialCustomers] item-matrix:', err);
    res.status(500).json({ error: 'خطأ في جلب مصفوفة الأصناف' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/overview
   Trend/branches/matrix performance: monthly trend, best-performing
   branches, and branch×month matrix. Honors branch_name /
   salesrep_name filters, plus the SAME optional period filter every
   other tab on this page uses — ?years=/?months= (CSV or repeated,
   same convention as /summary), or ?date_from=&date_to= which
   overrides years/months entirely and can span multiple months/years
   (same make_date() pattern as /summary and /chilled-chicken-baseline).
   Omitting all three means "no filter, whole period" — unchanged
   from this route's original behavior, and still what a direct API
   call with no params gets; the page always sends its live filter
   state, so in practice this tab now tracks whatever period is
   selected elsewhere on the page instead of always showing every
   year of history.
   NOTE: unlike hypermarkets.js this has no branch-expenses
   deduction — branch_monthly_expenses (fixed rebate / sell-out /
   vendor marketing / credit notes) is a Hypermarkets-only trade-
   terms concept with no category dimension, so net_revenue here
   is simply the raw SUM(sa.net_revenue).
════════════════════════════════════════════════════════════ */
router.get('/overview', verifyToken, applyRegionFilter, async (req, res) => {
  const rep = (req.query.salesrep_name || '').trim() || null;

  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

  const yearsParam = (req.query.years || '').trim();
  const yearsArr = yearsParam
    ? [...new Set(yearsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
    : null;
  const monthsParam = (req.query.months || '').trim();
  const monthsArr = monthsParam
    ? [...new Set(monthsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
    : null;
  const hasPeriodFilter = useRange || (yearsArr && yearsArr.length) || (monthsArr && monthsArr.length);

  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    /* ── Build filter clause, optionally narrowed to a period ── */
    function periodParams() {
      const params = [];
      let periodSql = '';
      if (useRange) {
        params.push(dateFrom, dateTo);
        periodSql = ` AND make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
      } else {
        if (yearsArr && yearsArr.length)  { params.push(yearsArr);  periodSql += ` AND sa.report_year = ANY($${params.length}::int[])`; }
        if (monthsArr && monthsArr.length) { params.push(monthsArr); periodSql += ` AND sa.month_num = ANY($${params.length}::int[])`; }
      }
      const b = mkBranch(branch, params.length + 1, 'sa');
      if (b.val !== null) params.push(b.val);
      if (rep) params.push(rep);
      const repSql = rep ? ` AND sa.salesrep_name = $${params.length}` : '';
      return { params, bSql: `${periodSql}${b.sql}`, repSql };
    }

    /* ── Totals across the whole period ─────────────────────── */
    async function totals() {
      const { params, bSql, repSql } = periodParams();
      const r = await pool.query(`
        SELECT
          COALESCE(SUM(sa.qty),0)::bigint             AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint  AS total_returns,
          COALESCE(SUM(sa.net_revenue),0)::numeric     AS net_revenue,
          COUNT(DISTINCT sa.customer_code)::int        AS active_customers,
          COUNT(DISTINCT sa.invoice_number)::int                                AS invoice_count,
          MIN(sa.report_year)::int                     AS min_year,
          MAX(sa.report_year)::int                     AS max_year
        FROM sales_activity sa
        WHERE ${CATEGORY_FILTER}${bSql}${repSql}
      `, params);
      return r.rows[0] ?? {};
    }

    /* ── Company-wide totals for the SAME period/branch/rep scope, but
       WITHOUT the discount-shop customer restriction — the denominator
       for "what share of total sales is this segment" on the KPI cards.
       Reuses periodParams() so the two totals are guaranteed to compare
       the exact same period/branch/rep slice, just with vs. without the
       CATEGORY_FILTER. ── */
    async function companyTotals() {
      const { params, bSql, repSql } = periodParams();
      const r = await pool.query(`
        SELECT
          COALESCE(SUM(sa.qty),0)::bigint          AS total_qty,
          COALESCE(SUM(sa.net_revenue),0)::numeric  AS net_revenue
        FROM sales_activity sa
        WHERE TRUE${bSql}${repSql}
      `, params);
      return r.rows[0] ?? {};
    }

    /* ── Monthly trend across every year present ────────────── */
    async function fullTrend() {
      const { params, bSql, repSql } = periodParams();
      const r = await pool.query(`
        SELECT
          sa.report_year::int                          AS year,
          sa.month_num::int                             AS month_num,
          COALESCE(SUM(sa.qty),0)::bigint               AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint    AS total_returns,
          COALESCE(SUM(sa.net_revenue),0)::numeric      AS net_revenue,
          COUNT(DISTINCT sa.customer_code)::int          AS active_customers,
          COUNT(DISTINCT sa.invoice_number)::int                                  AS invoice_count
        FROM sales_activity sa
        WHERE ${CATEGORY_FILTER}${bSql}${repSql}
        GROUP BY sa.report_year, sa.month_num
        ORDER BY sa.report_year, sa.month_num
      `, params);
      return r.rows.map(row => ({
        year:             row.year,
        month_num:        row.month_num,
        month_name:       MONTH_AR[row.month_num] || '',
        label:            `${MONTH_AR[row.month_num] || ''} ${row.year}`,
        total_qty:        Number(row.total_qty),
        total_returns:    Number(row.total_returns),
        net_revenue:      Number(row.net_revenue),
        active_customers: Number(row.active_customers),
        invoice_count:    Number(row.invoice_count),
        returns_pct:      Number(row.total_qty) > 0
          ? +(Number(row.total_returns) / Number(row.total_qty) * 100).toFixed(1)
          : 0,
      }));
    }

    /* ── Best branches ranking (whole period) ───────────────── */
    async function bestBranches() {
      const { params, bSql, repSql } = periodParams();
      const r = await pool.query(`
        SELECT
          COALESCE(TRIM(sa.branch_name), 'غير محدد') AS branch_name,
          COALESCE(SUM(sa.qty),0)::bigint              AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint   AS total_returns,
          COUNT(DISTINCT sa.customer_code)::int         AS active_customers,
          COUNT(DISTINCT sa.invoice_number)::int                                 AS invoice_count
        FROM sales_activity sa
        WHERE ${CATEGORY_FILTER}${bSql}${repSql}
        GROUP BY COALESCE(TRIM(sa.branch_name), 'غير محدد')
        ORDER BY total_qty DESC
      `, params);
      return r.rows.map(row => ({
        branch_name:      row.branch_name,
        total_qty:        Number(row.total_qty),
        total_returns:    Number(row.total_returns),
        active_customers: Number(row.active_customers),
        invoice_count:    Number(row.invoice_count),
        returns_pct:      Number(row.total_qty) > 0
          ? +(Number(row.total_returns) / Number(row.total_qty) * 100).toFixed(1)
          : 0,
      }));
    }

    /* ── Branch × month matrix (summed across every year present) ── */
    async function branchMonthMatrix() {
      const { params, bSql, repSql } = periodParams();
      const r = await pool.query(`
        SELECT
          COALESCE(TRIM(sa.branch_name), 'غير محدد') AS branch_name,
          sa.month_num::int                            AS month_num,
          COALESCE(SUM(sa.qty),0)::bigint               AS total_qty,
          COALESCE(SUM(sa.bad_return_qty),0)::bigint    AS total_returns,
          COALESCE(SUM(sa.net_revenue),0)::numeric      AS net_revenue
        FROM sales_activity sa
        WHERE ${CATEGORY_FILTER}${bSql}${repSql}
        GROUP BY COALESCE(TRIM(sa.branch_name), 'غير محدد'), sa.month_num
      `, params);
      return r.rows.map(row => ({
        branch_name:   row.branch_name,
        month_num:     row.month_num,
        total_qty:     Number(row.total_qty),
        total_returns: Number(row.total_returns),
        net_revenue:   Number(row.net_revenue),
      }));
    }

    const [t, company, trend, branches, branchMonth] = await Promise.all([
      totals(), companyTotals(), fullTrend(), bestBranches(), branchMonthMatrix(),
    ]);
    const companyQty = Number(company.total_qty || 0);
    const companyRevenue = Number(company.net_revenue || 0);

    // No branch_monthly_expenses deduction here (see file header note) —
    // gross_revenue and net_revenue are identical for Discount Shops.
    const branchMonthWithGross = branchMonth.map(c => ({
      ...c,
      gross_revenue: c.net_revenue,
    }));

    res.json({
      period: {
        from_year: t.min_year || null,
        to_year:   t.max_year || null,
        months_count: trend.length,
        filter_applied: hasPeriodFilter,
        date_range_applied: useRange
          ? `date_from=${dateFrom}; date_to=${dateTo}`
          : (hasPeriodFilter
            ? `years=${yearsArr && yearsArr.length ? yearsArr.join(',') : 'الكل'}; months=${monthsArr && monthsArr.length ? monthsArr.join(',') : 'الكل'}`
            : 'كامل الفترة المتاحة (لا يوجد فلتر تاريخ)'),
      },
      totals: {
        total_qty:        Number(t.total_qty || 0),
        total_returns:    Number(t.total_returns || 0),
        gross_revenue:    Number(t.net_revenue || 0),
        total_credit_notes: 0,
        net_revenue:      Number(t.net_revenue || 0),
        returns_pct:      Number(t.total_qty) > 0
          ? +(Number(t.total_returns) / Number(t.total_qty) * 100).toFixed(1)
          : 0,
        active_customers: Number(t.active_customers || 0),
        invoice_count:    Number(t.invoice_count || 0),
        // Share of TOTAL company sales (same period/branch/rep scope, but
        // across every customer — not just the discount-shop segment) —
        // "الحصة من إجمالي المبيعات". Null (not 0) when the company total
        // itself is zero, so an empty period reads as "no data" rather
        // than a real 0% share.
        company_total_qty:     companyQty,
        company_total_revenue: companyRevenue,
        qty_share_pct:     companyQty > 0     ? +(Number(t.total_qty || 0)      / companyQty     * 100).toFixed(2) : null,
        revenue_share_pct: companyRevenue > 0 ? +(Number(t.net_revenue || 0)    / companyRevenue * 100).toFixed(2) : null,
      },
      trend,
      branch_month_matrix: branchMonthWithGross,
      by_branch: branches,
      best_branch: branches[0] || null,
    });
  } catch (err) {
    console.error('[SpecialCustomers] overview:', err);
    res.status(500).json({ error: 'خطأ في جلب النظرة العامة' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/chilled-chicken-baseline
   Per-item and per-customer historical baseline for the "دجاج
   مبرد" (chilled chicken) category, scoped to the discount-shop
   customer codes. Powers the client-side 10+1 free-goods promo
   scenario tool. Optional ?years=/?months= (repeated or CSV,
   same convention as /summary), or an explicit ?date_from=&date_to=
   range which overrides years/months entirely (same pattern as
   /summary). When neither is given the baseline is ALL available
   history for these customers/category (reported in
   meta.date_range_applied).
════════════════════════════════════════════════════════════ */
const CHILLED_CHICKEN_CATEGORIES = [
  'دجاج مبرد طرية',
  'دجاج مبرد متبل',
  'دجاج مبرد  قريد بي-سجى', // NOTE: double space before "قريد" — verified against production, keep exact
];
router.get('/chilled-chicken-baseline', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
    if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

    // Same years/months multi-select convention as /summary — CSV or
    // repeated query key, defaulting to "no filter" (all history) here
    // rather than the current-month default /summary uses, since this
    // is a baseline/average tool, not a single-period snapshot.
    const yearsParam = (req.query.years || '').trim();
    const yearsArr = yearsParam
      ? [...new Set(yearsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
      : null;
    const monthsParam = (req.query.months || '').trim();
    const monthsArr = monthsParam
      ? [...new Set(monthsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
      : null;

    const params = [];
    let periodSql = '';
    if (useRange) {
      params.push(dateFrom, dateTo);
      periodSql += ` AND make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
    } else {
      if (yearsArr && yearsArr.length) { params.push(yearsArr); periodSql += ` AND sa.report_year = ANY($${params.length}::int[])`; }
      if (monthsArr && monthsArr.length) { params.push(monthsArr); periodSql += ` AND sa.month_num = ANY($${params.length}::int[])`; }
    }

    const b = mkBranch(branch, params.length + 1, 'sa');
    if (b.val !== null) params.push(b.val);

    const catParams = params.length + 1;
    params.push(CHILLED_CHICKEN_CATEGORIES);
    const catSql = ` AND sa.item_category_en = ANY($${catParams}::text[])`;

    // Optional item include-filter (?items=CSV of item_name_en) — lets the
    // scenario tool include/exclude specific SKUs from the 10+1 calc itself
    // (not just the display), by narrowing the exact same rows that feed
    // both the per-customer baseline and the per-item breakdown. Absent or
    // empty means "no filter, all items in the category" — byte-identical
    // to the SQL before this filter existed.
    const itemsParam = (req.query.items || '').trim();
    const itemsArr = itemsParam
      ? [...new Set(itemsParam.split(',').map(s => s.trim()).filter(Boolean))]
      : null;
    let itemsSql = '';
    if (itemsArr && itemsArr.length) {
      params.push(itemsArr);
      itemsSql = ` AND TRIM(COALESCE(sa.item_name_en,'')) = ANY($${params.length}::text[])`;
    }

    const whereSql = `${CATEGORY_FILTER}${catSql}${itemsSql}${periodSql}${b.sql}`;

    const [itemsRes, custRes, overallRes] = await Promise.all([
      pool.query(`
        SELECT
          COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد') AS item_name_en,
          COALESCE(SUM(sa.qty),0)::bigint             AS total_qty,
          COALESCE(SUM(sa.net_revenue),0)::numeric     AS total_revenue,
          COUNT(DISTINCT sa.customer_code)::int         AS n_customers
        FROM sales_activity sa
        WHERE ${whereSql}
        GROUP BY COALESCE(NULLIF(TRIM(sa.item_name_en), ''), 'غير محدد')
        ORDER BY total_qty DESC
      `, params),

      pool.query(`
        WITH cust_months AS (
          SELECT
            sa.customer_code,
            MAX(sa.customer_name)                         AS customer_name,
            sa.report_year, sa.month_num,
            SUM(sa.qty)                                    AS month_qty
          FROM sales_activity sa
          WHERE ${whereSql}
          GROUP BY sa.customer_code, sa.report_year, sa.month_num
        )
        SELECT
          customer_code,
          MAX(customer_name)                               AS customer_name,
          COUNT(*) FILTER (WHERE month_qty > 0)::int         AS active_months,
          COALESCE(SUM(month_qty),0)::bigint                 AS total_qty
        FROM cust_months
        GROUP BY customer_code
        ORDER BY total_qty DESC
      `, params),

      pool.query(`
        SELECT
          COALESCE(SUM(sa.qty),0)::bigint             AS total_qty,
          COALESCE(SUM(sa.net_revenue),0)::numeric     AS total_revenue,
          COUNT(DISTINCT sa.customer_code)::int         AS active_customers
        FROM sales_activity sa
        WHERE ${whereSql}
      `, params),
    ]);

    const items = itemsRes.rows.map(r => {
      const qty = Number(r.total_qty);
      const rev = Number(r.total_revenue);
      return {
        item_name_en: r.item_name_en,
        total_qty: qty,
        total_revenue: rev,
        asp: qty > 0 ? +(rev / qty).toFixed(4) : 0,
        n_customers: Number(r.n_customers),
      };
    });

    // total_revenue per customer isn't needed by the spec's response shape
    // beyond total_qty/avg_monthly_qty, but is included for completeness /
    // future use — computed here from a second, cheaper aggregate pass so
    // the CTE above (grouped by month, needed for active_months) doesn't
    // also need to carry revenue.
    const custRevRes = await pool.query(`
      SELECT sa.customer_code, COALESCE(SUM(sa.net_revenue),0)::numeric AS total_revenue
      FROM sales_activity sa
      WHERE ${whereSql}
      GROUP BY sa.customer_code
    `, params);
    const custRevMap = Object.fromEntries(custRevRes.rows.map(r => [r.customer_code, Number(r.total_revenue)]));

    const customers = await preferArabicNames(custRes.rows.map(r => {
      const qty = Number(r.total_qty);
      const activeMonths = Number(r.active_months);
      return {
        customer_code: r.customer_code,
        customer_name: r.customer_name,
        active_months: activeMonths,
        total_qty: qty,
        total_revenue: custRevMap[r.customer_code] || 0,
        avg_monthly_qty: activeMonths > 0 ? +(qty / activeMonths).toFixed(4) : 0,
      };
    }));

    const ov = overallRes.rows[0] || {};
    const overallQty = Number(ov.total_qty || 0);
    const overallRev = Number(ov.total_revenue || 0);

    res.json({
      items,
      customers,
      overall: {
        total_qty: overallQty,
        total_revenue: overallRev,
        asp: overallQty > 0 ? +(overallRev / overallQty).toFixed(4) : 0,
        active_customers: Number(ov.active_customers || 0),
      },
      meta: {
        date_range_applied: useRange
          ? `date_from=${dateFrom}; date_to=${dateTo}`
          : ((yearsArr && yearsArr.length) || (monthsArr && monthsArr.length)
            ? `years=${yearsArr && yearsArr.length ? yearsArr.join(',') : 'الكل'}; months=${monthsArr && monthsArr.length ? monthsArr.join(',') : 'الكل'}`
            : 'كامل الفترة المتاحة (لا يوجد فلتر تاريخ)'),
        categories: CHILLED_CHICKEN_CATEGORIES,
        items_filter_applied: itemsArr && itemsArr.length ? itemsArr : null,
      },
    });
  } catch (err) {
    console.error('[SpecialCustomers] chilled-chicken-baseline:', err);
    res.status(500).json({ error: 'خطأ في جلب بيانات دجاج مبرد الأساسية' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/incentive-baseline
   Per-customer historical baseline across the WHOLE discount-shop
   segment (every category, not just chilled chicken) — powers the
   "سيناريو حافز % من المبيعات" tool: a sales-value target each
   customer must reach to qualify for a tiered cash incentive.
   Same shape and period-filter convention as chilled-chicken-baseline
   (?years=/?months= CSV, or ?date_from=&date_to= overriding both;
   omitted = all available history), just without the item_category_en
   restriction. No item-level breakdown here — the incentive is priced
   on total sales VALUE per customer, not per SKU.
════════════════════════════════════════════════════════════ */
router.get('/incentive-baseline', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    let branch = branchScope(req.query);
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
    if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });

    const yearsParam = (req.query.years || '').trim();
    const yearsArr = yearsParam
      ? [...new Set(yearsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
      : null;
    const monthsParam = (req.query.months || '').trim();
    const monthsArr = monthsParam
      ? [...new Set(monthsParam.split(',').map(s => parseInt(s.trim())).filter(Boolean))]
      : null;

    const params = [];
    let periodSql = '';
    if (useRange) {
      params.push(dateFrom, dateTo);
      periodSql += ` AND make_date(sa.report_year::int, sa.month_num::int, sa.day::int) BETWEEN $${params.length - 1}::date AND $${params.length}::date`;
    } else {
      if (yearsArr && yearsArr.length) { params.push(yearsArr); periodSql += ` AND sa.report_year = ANY($${params.length}::int[])`; }
      if (monthsArr && monthsArr.length) { params.push(monthsArr); periodSql += ` AND sa.month_num = ANY($${params.length}::int[])`; }
    }

    const b = mkBranch(branch, params.length + 1, 'sa');
    if (b.val !== null) params.push(b.val);

    const whereSql = `${CATEGORY_FILTER}${periodSql}${b.sql}`;

    const [custRes, overallRes, monthlyRes] = await Promise.all([
      pool.query(`
        WITH cust_months AS (
          SELECT
            sa.customer_code,
            MAX(sa.customer_name)                          AS customer_name,
            MAX(sa.branch_name)                            AS branch_name,
            sa.report_year, sa.month_num,
            SUM(sa.qty)                                     AS month_qty,
            SUM(sa.net_revenue)                              AS month_revenue
          FROM sales_activity sa
          WHERE ${whereSql}
          GROUP BY sa.customer_code, sa.report_year, sa.month_num
        )
        SELECT
          cm.customer_code,
          -- customer_name here is meant to be the ENGLISH name (the contract
          -- print labels it "اسم العميل (إنجليزي)"). sales_activity.customer_name
          -- was wrongly assumed to always be English — live-verified it's
          -- actually Arabic for 2667 of 2668 distinct customer codes
          -- (a NetSuite export quirk, not a bug in this query). The customers
          -- MASTER's own customer_name (now correctly English after the real
          -- "Customer List - CM" upload) is preferred; sales_activity's raw
          -- value is only a last-resort fallback for a customer_code that
          -- somehow isn't in the master at all.
          COALESCE(MAX(c.customer_name), MAX(cm.customer_name)) AS customer_name,
          MAX(cm.customer_name)                            AS sa_customer_name,
          -- Arabic name for the contract print, resolved from the customers
          -- master (customer_name_ar, 081_customers_name_ar.sql) — left NULL
          -- (never fabricated from sales_activity) when the master doesn't
          -- have one for this code.
          MAX(c.customer_name_ar)                          AS customer_name_ar,
          -- Region for the contract's "المنطقة" column, resolved the same
          -- way as everywhere else in the app (customers.region_id → regions.name_ar).
          -- falls back to the sales branch for a customer absent from the master
          COALESCE(MAX(r.name_ar), MAX(cm.branch_name))     AS region_name,
          COUNT(*) FILTER (WHERE cm.month_qty > 0)::int      AS active_months,
          COALESCE(SUM(cm.month_qty),0)::bigint              AS total_qty,
          COALESCE(SUM(cm.month_revenue),0)::numeric         AS total_revenue
        FROM cust_months cm
        LEFT JOIN customers c ON c.customer_code = cm.customer_code
        LEFT JOIN regions   r ON r.id = c.region_id
        GROUP BY cm.customer_code
        ORDER BY total_revenue DESC
      `, params),

      pool.query(`
        SELECT
          COALESCE(SUM(sa.qty),0)::bigint             AS total_qty,
          COALESCE(SUM(sa.net_revenue),0)::numeric     AS total_revenue,
          COUNT(DISTINCT sa.customer_code)::int         AS active_customers
        FROM sales_activity sa
        WHERE ${whereSql}
      `, params),

      // Per-customer, per-month breakdown (صافي مبيعات شهر بشهر) — same
      // customer scope/filters as custRes above (identical whereSql), just
      // not collapsed down to one row per customer. Powers the "التفصيل
      // الشهري" tab so its per-customer totals always foot exactly to the
      // same total_qty/total_revenue custRes already reports — one query
      // shape, no risk of the two tabs silently disagreeing.
      pool.query(`
        SELECT
          sa.customer_code,
          sa.report_year::int                         AS year,
          sa.month_num::int                            AS month,
          COALESCE(SUM(sa.qty),0)::bigint               AS qty,
          COALESCE(SUM(sa.net_revenue),0)::numeric      AS revenue
        FROM sales_activity sa
        WHERE ${whereSql}
        GROUP BY sa.customer_code, sa.report_year, sa.month_num
        ORDER BY sa.report_year, sa.month_num
      `, params),
    ]);

    /* customer_code → [{year, month, qty, revenue}, …], chronological */
    const monthsByCustomer = new Map();
    const monthKeySet = new Set(); // distinct (year, month) across ALL customers, for the tab's column headers
    monthlyRes.rows.forEach(r => {
      const key = `${r.year}-${r.month}`;
      monthKeySet.add(key);
      if (!monthsByCustomer.has(r.customer_code)) monthsByCustomer.set(r.customer_code, new Map());
      monthsByCustomer.get(r.customer_code).set(key, { qty: Number(r.qty), revenue: Number(r.revenue) });
    });
    const monthKeys = [...monthKeySet].sort((a, b) => {
      const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
      return ay - by || am - bm;
    });
    const months = monthKeys.map(k => {
      const [year, month] = k.split('-').map(Number);
      return { key: k, year, month };
    });

    const customers = custRes.rows.map(r => {
      const qty = Number(r.total_qty);
      const rev = Number(r.total_revenue);
      const activeMonths = Number(r.active_months);
      const custMonths = monthsByCustomer.get(r.customer_code);
      return {
        customer_code: r.customer_code,
        customer_name: r.customer_name,
        // Arabic name: the master's, unless it isn't actually Arabic text — then the sales name if that is
        customer_name_ar: [r.customer_name_ar, r.sa_customer_name].find(n => n && HAS_ARABIC.test(n)) || r.customer_name_ar || null,
        region_name: r.region_name || null,
        active_months: activeMonths,
        total_qty: qty,
        total_revenue: rev,
        avg_monthly_qty:     activeMonths > 0 ? +(qty / activeMonths).toFixed(4) : 0,
        avg_monthly_revenue: activeMonths > 0 ? +(rev / activeMonths).toFixed(4) : 0,
        // { "<year>-<month>": { qty, revenue } } — only the months this
        // customer actually had activity in; a month absent here means
        // zero sales, same "missing = 0, not —" convention monthKeys/months
        // below is built from (a customer with zero months anywhere in the
        // filtered period simply has no key at all).
        by_month: custMonths ? Object.fromEntries(custMonths) : {},
      };
    });

    const ov = overallRes.rows[0] || {};
    const overallQty = Number(ov.total_qty || 0);
    const overallRev = Number(ov.total_revenue || 0);

    res.json({
      customers,
      months,
      overall: {
        total_qty: overallQty,
        total_revenue: overallRev,
        active_customers: Number(ov.active_customers || 0),
      },
      meta: {
        date_range_applied: useRange
          ? `date_from=${dateFrom}; date_to=${dateTo}`
          : ((yearsArr && yearsArr.length) || (monthsArr && monthsArr.length)
            ? `years=${yearsArr && yearsArr.length ? yearsArr.join(',') : 'الكل'}; months=${monthsArr && monthsArr.length ? monthsArr.join(',') : 'الكل'}`
            : 'كامل الفترة المتاحة (لا يوجد فلتر تاريخ)'),
      },
    });
  } catch (err) {
    console.error('[SpecialCustomers] incentive-baseline:', err);
    res.status(500).json({ error: 'خطأ في جلب بيانات الأساس لسيناريو الحافز' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/filters
════════════════════════════════════════════════════════════ */
router.get('/filters', verifyToken, applyRegionFilter, async (req, res) => {
  const year = parseInt(req.query.year) || new Date().getFullYear();
  const { useRange, dateFrom, dateTo } = parseDateRange(req.query);
  if (useRange && dateTo < dateFrom) return res.status(400).json({ error: 'نطاق التاريخ غير صحيح' });
  try {
    let branch = null;
    if (req.regionFilter && req.regionFilter.length) branch = await resolveRegionBranch(req.regionFilter);

    const params = [];
    let periodSql;
    if (useRange) {
      params.push(dateFrom, dateTo);
      periodSql = `make_date(report_year::int, month_num::int, day::int) BETWEEN $1::date AND $2::date`;
    } else {
      params.push(year);
      periodSql = `report_year=$1`;
    }
    const b = mkBranch(branch, params.length + 1, null);
    if (b.val !== null) params.push(b.val);

    const { rows } = await pool.query(`
      SELECT DISTINCT
        COALESCE(TRIM(branch_name), '')   AS branch_name,
        COALESCE(TRIM(salesrep_name), '') AS salesrep_name
      FROM sales_activity
      WHERE ${periodSql}
        AND ${CAT_PLAIN}
        AND salesrep_name IS NOT NULL AND TRIM(salesrep_name) != ''
        ${b.sql}
      ORDER BY branch_name, salesrep_name
    `, params);

    const branches = [...new Set(rows.map(r => r.branch_name).filter(Boolean))].sort();
    const reps     = rows.filter(r => r.salesrep_name).map(r => ({
      name: r.salesrep_name,
      branch: r.branch_name || '',
    }));

    res.json({ branches, reps });
  } catch (err) {
    console.error('[SpecialCustomers] filters:', err);
    res.status(500).json({ error: 'خطأ في جلب قوائم الفلترة' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/customer-list
   Current discount-shop customer segment — powers the admin-only
   upload card on the page (current count + last-uploaded timestamp
   + the list itself).
════════════════════════════════════════════════════════════ */
router.get('/customer-list', verifyToken, async (req, res) => {
  try {
    // d.customer_name is Arabic-PREFERRED by design (see /customer-list/upload
    // and /customer-list/add-one below — "nameAr || nameEn") for this segment
    // panel's own single-name display, so it must NOT be assumed to be the
    // English name elsewhere. customer_name_en is the customers MASTER's own
    // (always-English) column, resolved separately and unambiguously for
    // anything that needs a real English/Arabic split (the contract print).
    const r = await pool.query(`
      SELECT d.customer_code, d.customer_name, c.customer_name AS customer_name_en,
             c.customer_name_ar, d.uploaded_at, d.added_at, d.added_by_name,
             -- Region: customers master → latest sale's branch → region holding most of its invoices.
             -- Many list customers have no region in the master, which left the export blank.
             COALESCE(r.name_ar, ls.branch_name, ir.name_ar) AS region_name,
             CASE WHEN r.name_ar IS NOT NULL THEN 'master'
                  WHEN ls.branch_name IS NOT NULL THEN 'sales'
                  WHEN ir.name_ar IS NOT NULL THEN 'invoices' END AS region_source
      FROM special_customers d
      LEFT JOIN customers c ON c.customer_code = d.customer_code
      LEFT JOIN regions   r ON r.id = c.region_id
      LEFT JOIN LATERAL (
        SELECT NULLIF(TRIM(sa.branch_name), '') AS branch_name
        FROM sales_activity sa
        WHERE sa.customer_code = d.customer_code AND NULLIF(TRIM(sa.branch_name), '') IS NOT NULL
        ORDER BY sa.report_year DESC, sa.month_num DESC, sa.day DESC NULLS LAST
        LIMIT 1
      ) ls ON true
      LEFT JOIN LATERAL (
        SELECT rg.name_ar
        FROM invoices i JOIN regions rg ON rg.id = i.region_id
        WHERE i.customer_id = d.customer_code
        GROUP BY rg.name_ar ORDER BY COUNT(*) DESC
        LIMIT 1
      ) ir ON true
      ORDER BY d.customer_name NULLS LAST, d.customer_code
    `);
    const lastUploadedAt = r.rows.reduce((max, row) => {
      const t = row.uploaded_at ? new Date(row.uploaded_at).getTime() : 0;
      return t > max ? t : max;
    }, 0);
    await preferArabicNames(r.rows);
    // Keep the stored list names in step with the latest invoice name (log/export use them too)
    const stale = r.rows.filter(x => x.customer_name && x.customer_name_en && x.customer_name !== x.customer_name_en);
    if (stale.length) {
      await pool.query(`
        UPDATE special_customers s SET customer_name = v.name
        FROM unnest($1::text[], $2::text[]) AS v(code, name)
        WHERE s.customer_code = v.code AND s.customer_name IS DISTINCT FROM v.name`,
        [stale.map(x => x.customer_code), stale.map(x => x.customer_name)]).catch(() => {});
    }
    res.json({
      customers: r.rows,
      count: r.rows.length,
      last_uploaded_at: lastUploadedAt ? new Date(lastUploadedAt).toISOString() : null,
    });
  } catch (err) {
    console.error('[SpecialCustomers] customer-list:', err);
    res.status(500).json({ error: 'خطأ في جلب قائمة عملاء عملاء الاسبيشيال' });
  }
});

/* GET /api/special-customers/customer-list/log — add / remove history, newest first */
router.get('/customer-list/log', verifyToken, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 500, 2000);
    const r = await pool.query(`
      SELECT l.id, l.action, l.customer_code, l.customer_name, l.source, l.done_by_name, l.done_at,
             (s.customer_code IS NOT NULL) AS in_list_now
      FROM special_customer_list_log l
      LEFT JOIN special_customers s ON s.customer_code = l.customer_code
      ORDER BY l.done_at DESC, l.id DESC
      LIMIT $1`, [limit]);
    res.json({ log: r.rows });
  } catch (err) {
    console.error('[SpecialCustomers] customer-list/log:', err);
    res.status(500).json({ error: 'خطأ في جلب سجل القائمة' });
  }
});

/* ════════════════════════════════════════════════════════════
   POST /api/special-customers/customer-list/upload
   Refreshes the discount-shop customer segment from an uploaded
   Excel file (admin-only — same access matrix as the page itself,
   super_admin/it_admin). Expected columns: "Customer Code",
   "Customer Name", optional "Customer Name Local" (Arabic, preferred
   when present — matches the customers.customer_name_ar Arabic-
   preferred-fallback-to-English convention used elsewhere).

   Semantics: FULL TRUNCATE + INSERT REPLACE in one transaction — this
   list defines current segment membership, so a customer missing from
   a fresh upload should actually drop out (unlike the `customers`
   master's upsert-never-delete convention, which is right for that
   table but wrong here). On any parse/insert error the transaction is
   rolled back so the old list is never left partially destroyed.
════════════════════════════════════════════════════════════ */
router.post(
  '/customer-list/upload',
  verifyToken,
  requireRoles('super_admin', 'it_admin'),
  upload.single('file'),
  async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'لم يتم رفع ملف' });

    try {
      const workbook  = xlsx.readFile(req.file.path, { cellDates: false });
      const sheetName = workbook.SheetNames[0];
      const sheet     = workbook.Sheets[sheetName];
      const rawRows   = xlsx.utils.sheet_to_json(sheet, { defval: '' });

      const seen = new Set();
      const newRows = [];
      const errors = [];
      for (let i = 0; i < rawRows.length; i++) {
        const row = rawRows[i];
        const code = String(row['Customer Code'] ?? '').trim();
        if (!code) continue; // skip blank/total rows
        const nameEn = String(row['Customer Name'] ?? '').trim();
        const nameArRaw = row['Customer Name Local'];
        const nameAr = nameArRaw != null ? String(nameArRaw).trim() : '';
        const name = nameAr || nameEn || null;
        if (!name) {
          errors.push({ row: i + 2, error: 'اسم العميل مفقود', customer_code: code });
        }
        if (seen.has(code)) continue; // duplicate code in the file — keep first occurrence
        seen.add(code);
        newRows.push({ customer_code: code, customer_name: name });
      }

      if (!newRows.length) {
        return res.status(400).json({ error: 'لا توجد صفوف صالحة في الملف (عمود Customer Code مطلوب)' });
      }

      const client = await pool.connect();
      let previousCount = 0;
      let oldCodes = new Set();
      try {
        await client.query('BEGIN');

        const oldRes = await client.query('SELECT customer_code, customer_name, added_at, added_by_name FROM special_customers');
        const oldByCode = new Map(oldRes.rows.map(r => [r.customer_code, r]));
        oldCodes = new Set(oldByCode.keys());
        previousCount = oldCodes.size;

        await client.query('TRUNCATE special_customers');

        // A customer that stays in the list keeps its ORIGINAL add date / signature
        const now = new Date();
        const byName = req.user.name || null;
        const values = [];
        const placeholders = newRows.map((row, idx) => {
          const base = idx * 6;
          const prev = oldByCode.get(row.customer_code);
          values.push(row.customer_code, row.customer_name, req.user.id, now,
                      prev ? (prev.added_at || now) : now, prev ? prev.added_by_name : byName);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
        }).join(', ');

        await client.query(
          `INSERT INTO special_customers (customer_code, customer_name, uploaded_by, uploaded_at, added_at, added_by_name)
           VALUES ${placeholders}`,
          values
        );

        // Log what the upload changed: new codes → add, dropped codes → remove
        const logRows = [
          ...newRows.filter(r => !oldByCode.has(r.customer_code)).map(r => ['add', r.customer_code, r.customer_name]),
          ...oldRes.rows.filter(r => !newRows.some(n => n.customer_code === r.customer_code)).map(r => ['remove', r.customer_code, r.customer_name]),
        ];
        if (logRows.length) {
          const lv = [];
          const lp = logRows.map((r, i) => {
            lv.push(r[0], r[1], r[2], req.user.id, byName);
            const b = i * 5;
            return `($${b + 1}, $${b + 2}, $${b + 3}, 'upload', $${b + 4}, $${b + 5})`;
          }).join(', ');
          await client.query(
            `INSERT INTO special_customer_list_log (action, customer_code, customer_name, source, done_by, done_by_name)
             VALUES ${lp}`, lv);
        }

        await client.query('COMMIT');
      } catch (txErr) {
        await client.query('ROLLBACK');
        throw txErr;
      } finally {
        client.release();
      }

      const newCodes = new Set(newRows.map(r => r.customer_code));
      const added   = [...newCodes].filter(c => !oldCodes.has(c));
      const removed = [...oldCodes].filter(c => !newCodes.has(c));

      res.json({
        ok: true,
        previous_count: previousCount,
        new_count: newCodes.size,
        added,
        removed,
        row_errors: errors,
      });
    } catch (err) {
      console.error('[SpecialCustomers] customer-list/upload:', err);
      res.status(500).json({ error: 'خطأ في رفع قائمة العملاء: ' + (err.message || '') });
    }
  }
);

/* ════════════════════════════════════════════════════════════
   POST /api/special-customers/customer-list/add-one
   Adds (or updates) a SINGLE customer to the segment by code —
   the lighter-weight alternative to a full list re-upload for the
   common case of just onboarding/removing one customer at a time.
   Same admin-only gate as the rest of this list's endpoints.

   The name is resolved automatically so the admin only has to type
   a code: tries the `customers` master first (Arabic-preferred, same
   convention as customers.customer_name_ar elsewhere), then falls
   back to the latest `sales_activity` row for that code. A code that
   matches neither is still added (typos happen on both sides — a
   code not yet in the master doesn't mean it's wrong), but the
   response carries a warning so the admin isn't left thinking a name
   was found when none was.
════════════════════════════════════════════════════════════ */
router.post(
  '/customer-list/add-one',
  verifyToken,
  requireRoles('super_admin', 'it_admin'),
  async (req, res) => {
    const code = String(req.body.customer_code || '').trim();
    if (!code) return res.status(400).json({ error: 'كود العميل مطلوب' });

    try {
      const existing = await pool.query(
        'SELECT customer_code FROM special_customers WHERE customer_code = $1', [code]
      );
      const alreadyInList = existing.rows.length > 0;

      let name = null;
      const master = await pool.query(
        `SELECT COALESCE(NULLIF(TRIM(customer_name_ar), ''), customer_name) AS name
         FROM customers WHERE customer_code = $1`, [code]
      );
      if (master.rows.length && master.rows[0].name) {
        name = master.rows[0].name;
      } else {
        const sa = await pool.query(
          `SELECT MAX(customer_name) AS name FROM sales_activity WHERE customer_code = $1`, [code]
        );
        if (sa.rows.length && sa.rows[0].name) name = sa.rows[0].name;
      }

      // Re-adding a customer already in the list refreshes its name but keeps its original add date
      await pool.query(
        `INSERT INTO special_customers (customer_code, customer_name, uploaded_by, uploaded_at, added_at, added_by_name)
         VALUES ($1, $2, $3, NOW(), NOW(), $4)
         ON CONFLICT (customer_code) DO UPDATE SET
           customer_name = COALESCE(EXCLUDED.customer_name, special_customers.customer_name),
           uploaded_by   = EXCLUDED.uploaded_by,
           uploaded_at   = NOW()`,
        [code, name, req.user.id, req.user.name || null]
      );
      if (!alreadyInList) {
        await pool.query(
          `INSERT INTO special_customer_list_log (action, customer_code, customer_name, source, done_by, done_by_name)
           VALUES ('add', $1, $2, 'manual', $3, $4)`, [code, name, req.user.id, req.user.name || null]);
      }

      res.json({
        ok: true,
        customer_code: code,
        customer_name: name,
        was_already_in_list: alreadyInList,
        name_not_found: !name,
      });
    } catch (err) {
      console.error('[SpecialCustomers] customer-list/add-one:', err);
      res.status(500).json({ error: 'خطأ في إضافة العميل' });
    }
  }
);

/* ════════════════════════════════════════════════════════════
   DELETE /api/special-customers/customer-list/:customer_code
   Removes a single customer from the segment — same admin-only gate.
════════════════════════════════════════════════════════════ */
router.delete(
  '/customer-list/:customer_code',
  verifyToken,
  requireRoles('super_admin', 'it_admin'),
  async (req, res) => {
    const code = String(req.params.customer_code || '').trim();
    if (!code) return res.status(400).json({ error: 'كود العميل مطلوب' });

    try {
      const r = await pool.query(
        'DELETE FROM special_customers WHERE customer_code = $1 RETURNING customer_code, customer_name',
        [code]
      );
      if (!r.rows.length) return res.status(404).json({ error: 'العميل غير موجود في القائمة' });
      await pool.query(
        `INSERT INTO special_customer_list_log (action, customer_code, customer_name, source, done_by, done_by_name)
         VALUES ('remove', $1, $2, 'manual', $3, $4)`, [code, r.rows[0].customer_name, req.user.id, req.user.name || null]);
      res.json({ ok: true, removed: r.rows[0] });
    } catch (err) {
      console.error('[SpecialCustomers] customer-list delete:', err);
      res.status(500).json({ error: 'خطأ في حذف العميل' });
    }
  }
);

/* ════════════════════════════════════════════════════════════
   POST /api/special-customers/contracts
   Saves one printed customer contract as a permanent, numbered log
   row (append-only — see 101_special_customer_contracts.sql for why this
   IS the log, not a header+log pair like Carrefour/Quality Returns).
   The frontend sends the exact snapshot it just rendered/printed
   (avg_monthly_value, growth_pct, target_value, tiers, basis) so the
   saved record always matches what the customer actually signed, even
   if the incentive-scenario growth%/tiers get edited afterwards.
   `basis` ('qty' | 'revenue') records which unit avg_monthly_value/
   target_value are expressed in — added so a contract can be pegged
   to sales value (ر.س) instead of quantity (حبة) when that's how the
   deal was actually negotiated; see 102_special_customer_contracts_basis.sql.
════════════════════════════════════════════════════════════ */
router.post('/contracts', verifyToken, async (req, res) => {
  const { customer_code, customer_name, customer_name_ar, region_name, avg_monthly_value, growth_pct, target_value, tiers, basis } = req.body || {};
  if (!customer_code || !customer_name) {
    return res.status(400).json({ error: 'بيانات العميل مطلوبة' });
  }
  if (!Array.isArray(tiers) || !tiers.length) {
    return res.status(400).json({ error: 'شرائح العقد مطلوبة' });
  }
  const basisVal = basis === 'revenue' ? 'revenue' : 'qty';
  try {
    const r = await pool.query(
      `INSERT INTO special_customer_contracts
         (customer_code, customer_name, customer_name_ar, region_name, avg_monthly_value, growth_pct, target_value, tiers, basis, created_by, created_by_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, contract_no, created_at`,
      [
        String(customer_code).trim(), String(customer_name).trim(),
        customer_name_ar ? String(customer_name_ar).trim() : null,
        region_name ? String(region_name).trim() : null,
        Number(avg_monthly_value) || 0, Number(growth_pct) || 0, Number(target_value) || 0,
        JSON.stringify(tiers), basisVal, req.user.id, req.user.name || null,
      ]
    );
    res.json({ ok: true, contract: r.rows[0] });
  } catch (err) {
    console.error('[SpecialCustomers] contracts save:', err);
    res.status(500).json({ error: 'خطأ في حفظ سجل العقد' });
  }
});

/* ════════════════════════════════════════════════════════════
   GET /api/special-customers/contracts
   Save log — every contract ever saved, newest first. Optional
   ?customer_code= narrows to one customer's history (used by the
   "سجل العقود" list under the contract tab).
════════════════════════════════════════════════════════════ */
router.get('/contracts', verifyToken, async (req, res) => {
  const { customer_code } = req.query;
  try {
    const params = [];
    let where = '';
    if (customer_code) {
      params.push(String(customer_code).trim());
      where = 'WHERE customer_code = $1';
    }
    const r = await pool.query(
      `SELECT id, contract_no, customer_code, customer_name, customer_name_ar, region_name, avg_monthly_value, growth_pct,
              target_value, tiers, basis, created_by_name, created_at,
              updated_by_name, updated_at
       FROM special_customer_contracts
       ${where}
       ORDER BY created_at DESC
       LIMIT 500`,
      params
    );

    /* "صافي مبيعات الشهر الحالي" + "مستحق حافز؟" — computed fresh on every
       list load against the CURRENT calendar month (not whichever date
       filters happen to be selected elsewhere on the page, and not the
       month the contract was originally signed in) — this is a live
       compliance check against an ongoing agreement, not a historical
       snapshot, so it deliberately does NOT freeze like the rest of this
       table's fields do. */
    const now = new Date();
    const curYear = now.getFullYear(), curMonth = now.getMonth() + 1;
    const codes = [...new Set(r.rows.map(c => c.customer_code))];
    const salesByCode = new Map();
    if (codes.length) {
      const saRes = await pool.query(
        `SELECT customer_code, COALESCE(SUM(qty),0)::numeric AS qty, COALESCE(SUM(net_revenue),0)::numeric AS revenue
         FROM sales_activity
         WHERE report_year = $1 AND month_num = $2 AND customer_code = ANY($3::text[])
         GROUP BY customer_code`,
        [curYear, curMonth, codes]
      );
      saRes.rows.forEach(row => salesByCode.set(row.customer_code, { qty: Number(row.qty), revenue: Number(row.revenue) }));
    }

    /* Highest tier whose `from` the achieved value has reached — same rule
       as rateForAchievement/calcIncentiveScenario on the frontend, just the
       backend's own copy since this needs to run per contract row here. */
    const achievedTier = (value, tiers) => {
      let best = null;
      for (const t of (tiers || [])) {
        const from = Number(t.from);
        if (Number.isFinite(from) && value >= from) {
          if (!best || from > Number(best.from)) best = t;
        }
      }
      return best;
    };

    const contracts = r.rows.map(c => {
      const sales = salesByCode.get(c.customer_code) || { qty: 0, revenue: 0 };
      const currentValue = c.basis === 'revenue' ? sales.revenue : sales.qty;
      const tier = achievedTier(currentValue, c.tiers);
      return {
        ...c,
        current_month_label: `${MONTH_AR[curMonth]} ${curYear}`,
        current_month_value: currentValue,
        qualifies: !!tier,
        achieved_tier: tier,
        bonus_amount: tier ? +(currentValue * (Number(tier.rate) / 100)).toFixed(2) : 0,
      };
    });

    res.json({ contracts });
  } catch (err) {
    console.error('[SpecialCustomers] contracts list:', err);
    res.status(500).json({ error: 'خطأ في جلب سجل العقود' });
  }
});

/* ════════════════════════════════════════════════════════════
   PUT /api/special-customers/contracts/:id
   Corrects an already-saved contract's numbers in place — contract_no,
   created_at and created_by are never touched (the contract keeps its
   identity), only the editable fields change, and updated_by/updated_at
   record who last corrected it. See 103_special_customer_contracts_edit.sql
   for why this table allows edits despite otherwise being an append-only
   save log.
════════════════════════════════════════════════════════════ */
router.put('/contracts/:id', verifyToken, async (req, res) => {
  const { avg_monthly_value, growth_pct, target_value, tiers, basis } = req.body || {};
  if (!Array.isArray(tiers) || !tiers.length) {
    return res.status(400).json({ error: 'شرائح العقد مطلوبة' });
  }
  const basisVal = basis === 'revenue' ? 'revenue' : 'qty';
  try {
    const r = await pool.query(
      `UPDATE special_customer_contracts
       SET avg_monthly_value = $1, growth_pct = $2, target_value = $3, tiers = $4, basis = $5,
           updated_by = $6, updated_by_name = $7, updated_at = NOW()
       WHERE id = $8
       RETURNING id, contract_no, customer_code, customer_name, avg_monthly_value, growth_pct,
                 target_value, tiers, basis, created_by_name, created_at,
                 updated_by_name, updated_at`,
      [
        Number(avg_monthly_value) || 0, Number(growth_pct) || 0, Number(target_value) || 0,
        JSON.stringify(tiers), basisVal, req.user.id, req.user.name || null, req.params.id,
      ]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'العقد غير موجود' });
    res.json({ ok: true, contract: r.rows[0] });
  } catch (err) {
    console.error('[SpecialCustomers] contracts update:', err);
    res.status(500).json({ error: 'خطأ في تعديل العقد' });
  }
});

/* ════════════════════════════════════════════════════════════
   DELETE /api/special-customers/contracts/:id
   Removes one saved contract permanently — e.g. a duplicate save or a
   test/mistaken entry. Unlike an edit, there's no "corrected" trail left
   behind; the frontend gates this behind a confirm() dialog for the same
   reason customer-list delete does.
════════════════════════════════════════════════════════════ */
router.delete('/contracts/:id', verifyToken, async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM special_customer_contracts WHERE id = $1 RETURNING id, contract_no, customer_name',
      [req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'العقد غير موجود' });
    res.json({ ok: true, removed: r.rows[0] });
  } catch (err) {
    console.error('[SpecialCustomers] contracts delete:', err);
    res.status(500).json({ error: 'خطأ في حذف العقد' });
  }
});

module.exports = router;
