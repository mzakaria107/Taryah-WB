/**
 * aging.js — GET /api/aging
 *
 * Debt Aging Matrix:
 *   Returns per-customer outstanding balances bucketed by invoice age,
 *   plus daily-change vs yesterday's snapshot (lazy-saved on first call each day).
 *
 * Query params:
 *   region_id        – filter by region (RBAC-enforced for region_manager)
 *   route_id         – filter by route
 *   search           – ILIKE on customer_name / customer_name_en / customer_id (رقم العميل)
 *   customer_type    – 'route' | 'direct'
 *   sort_by          – column to sort (default: total_balance)
 *   sort_dir         – ASC | DESC (default: DESC)
 *   page / limit     – pagination (default 500)
 */

const express = require('express');
const pool    = require('../db/pool');
const { verifyToken, applyRegionFilter, requirePagePermission, requireRoles } = require('../middleware/auth');
const { suiteQL } = require('../utils/netsuite');

const router = express.Router();

// A region-restricted user (req.regionFilter is a non-empty array) may still
// narrow down to ONE of their own assigned regions via ?region_id= — honour
// it only if it's actually one of theirs, else fall back to their full set.
function resolveRegionIdsParam(req, region_id) {
  const requested = region_id ? parseInt(region_id, 10) : null;
  if (req.regionFilter && req.regionFilter.length) {
    return (requested && req.regionFilter.includes(requested)) ? [requested] : req.regionFilter;
  }
  return requested ? [requested] : null;
}

/* ── Shared WHERE builder for every aging view ────────────────
   Open invoices (unpaid/partial) plus credit notes (balance < 0) so they net
   into each customer's total, then the page's filters. Returns the condition
   list and its bind values; callers append their own params after these. */
function buildAgingFilters(req) {
  const { region_id, route_id, search, customer_type, sales_rep_name, exclude_carrefour } = req.query;
  const conditions = [`(i.status IN ('unpaid','partial') OR i.balance < 0)`];
  const params     = [];
  let   p          = 1;

  const effectiveRegionIds = resolveRegionIdsParam(req, region_id);
  if (effectiveRegionIds) {
    conditions.push(`i.region_id = ANY($${p++}::int[])`);
    params.push(effectiveRegionIds);
  }
  if (route_id) {
    conditions.push(`i.route_id = $${p++}`);
    params.push(parseInt(route_id, 10));
  }
  if (customer_type) {
    conditions.push(`i.customer_type = $${p++}`);
    params.push(customer_type);
  }
  if (search && String(search).trim()) {
    conditions.push(`(i.customer_name ILIKE $${p} OR i.customer_name_en ILIKE $${p} OR i.customer_id ILIKE $${p})`);
    params.push(`%${String(search).trim()}%`);
    p++;
  }
  if (sales_rep_name) {
    conditions.push(`i.sales_rep_name = $${p++}`);
    params.push(sales_rep_name);
  }
  /* Carrefour is a single hypermarket group whose 13 branches carry ~560K of
     open balance on long agreed terms — big enough to dominate the ageing
     buckets and hide how the rest of the book behaves. Matching BOTH name
     columns: they agree on every current row (434 either way), and relying
     on one alone would break the day a record fills in only the other. */
  if (exclude_carrefour === '1' || exclude_carrefour === 'true') {
    conditions.push(`(COALESCE(i.customer_name,'') NOT ILIKE '%كارفور%'
                  AND COALESCE(i.customer_name_en,'') NOT ILIKE '%carrefour%')`);
  }
  return { conditions, params };
}

/* ── Allowed sort columns ────────────────────────────────────── */
const SORT_COLS = {
  total_balance:   'total_balance',
  b_1_15:          'b_1_15',
  b_0:             'b_0',
  b_1_7:           'b_1_7',
  b_8_15:          'b_8_15',
  b_16_30:         'b_16_30',
  b_31_60:         'b_31_60',
  b_61_90:         'b_61_90',
  b_91_120:        'b_91_120',
  b_120_plus:      'b_120_plus',
  customer_name:   'customer_name',
  daily_change:    'daily_change',
  collection_rate: 'collection_rate',
  avg_age_days:    'avg_age_days',
  newest_age_days: 'newest_age_days',
};

/* ═══════════════════════════════════════════════════════════════
   GET /api/aging
═══════════════════════════════════════════════════════════════ */
router.get('/', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    const { sort_by = 'total_balance', sort_dir = 'DESC', page = 1, limit = 500 } = req.query;
    const { conditions, params } = buildAgingFilters(req);
    const p = params.length + 1;

    const where    = conditions.join(' AND ');
    const safeSort = SORT_COLS[sort_by] ?? 'total_balance';
    const safeDir  = sort_dir?.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const pageNum  = Math.max(parseInt(page)  || 1, 1);
    const limNum   = Math.min(parseInt(limit) || 500, 2000);
    const offsetNum = (pageNum - 1) * limNum;

    /* ── Lazy daily snapshot ─────────────────────────────────── */
    // Save today's balances once per day (first API call triggers it)
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
    const { rows: snapCheck } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM balance_snapshots WHERE snapshot_date = $1`, [todayStr]
    );
    if ((snapCheck[0].n) === 0) {
      await pool.query(`
        INSERT INTO balance_snapshots (snapshot_date, customer_id, customer_name, total_balance, invoice_count)
        SELECT
          $1::date,
          customer_id,
          MAX(customer_name),
          ROUND(SUM(balance)::numeric, 2),
          COUNT(*)::int
        FROM invoices
        WHERE (status IN ('unpaid','partial') OR balance < 0)
        GROUP BY customer_id
        ON CONFLICT (snapshot_date, customer_id) DO UPDATE
          SET total_balance = EXCLUDED.total_balance,
              invoice_count = EXCLUDED.invoice_count,
              customer_name = EXCLUDED.customer_name
      `, [todayStr]);
    }

    /* ── Previous snapshot date (subquery — avoids extra param) ─ */
    // Used inline in the main query via:
    //   bs.snapshot_date = (SELECT MAX(snapshot_date) FROM balance_snapshots WHERE snapshot_date < CURRENT_DATE)

    /* ── Main aging query ────────────────────────────────────── */
    // p now equals params.length + 1
    // lim → $p, offset → $p+1
    params.push(limNum, offsetNum);

    const { rows } = await pool.query(`
      SELECT
        i.customer_id,
        MAX(i.customer_name)      AS customer_name,
        MAX(i.customer_name_en)   AS customer_name_en,
        MAX(i.region_id)          AS region_id,
        MAX(i.route_id)           AS route_id,
        -- Aging buckets (NULL invoice_date falls through to b_120_plus)
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 15
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_1_15,
        -- 0 days = invoiced today (or future-dated) — previously fell in NO bucket
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) <= 0
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_0,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 7
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_1_7,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 8  AND 15
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_8_15,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 16 AND 30
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_16_30,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 31 AND 60
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_31_60,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 61 AND 90
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_61_90,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 91 AND 120
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_91_120,
        ROUND(SUM(CASE
          WHEN i.invoice_date IS NULL OR (CURRENT_DATE - i.invoice_date) > 120
          THEN i.balance ELSE 0 END)::numeric, 2) AS b_120_plus,
        -- Totals
        ROUND(SUM(i.balance)::numeric, 2)         AS total_balance,
        ROUND(SUM(i.original_amount)::numeric, 2)  AS total_amount,
        ROUND(SUM(i.paid_amount)::numeric, 2)       AS total_paid,
        COUNT(*)::int                               AS invoice_count,
        ROUND((SUM(i.paid_amount) / NULLIF(SUM(i.original_amount),0) * 100)::numeric, 1) AS collection_rate,
        -- Age of the oldest outstanding invoice (days)
        MAX(
          CASE WHEN i.invoice_date IS NOT NULL
          THEN (CURRENT_DATE - i.invoice_date)
          ELSE 121 END
        )::int AS avg_age_days,
        -- Age of the newest invoice still carrying debt; credit notes (balance < 0) aren't debt
        MIN(
          CASE WHEN i.balance > 0
          THEN COALESCE(CURRENT_DATE - i.invoice_date, 121) END
        )::int AS newest_age_days,
        -- Daily change vs most recent previous snapshot
        COALESCE(bs.total_balance, SUM(i.balance)) AS prev_balance,
        ROUND((SUM(i.balance) - COALESCE(bs.total_balance, SUM(i.balance)))::numeric, 2) AS daily_change
      FROM invoices i
      LEFT JOIN balance_snapshots bs
        ON  bs.customer_id    = i.customer_id
        AND bs.snapshot_date  = (
          SELECT MAX(snapshot_date) FROM balance_snapshots WHERE snapshot_date < CURRENT_DATE
        )
      WHERE ${where}
      GROUP BY i.customer_id, bs.total_balance
      HAVING SUM(i.balance) > 0
      ORDER BY ${safeSort} ${safeDir}
      LIMIT $${p} OFFSET $${p + 1}
    `, params);

    /* ── Count ───────────────────────────────────────────────── */
    // Use params minus lim/offset (last 2 elements)
    const filterParams = params.slice(0, -2);
    const { rows: countRows } = await pool.query(`
      SELECT COUNT(DISTINCT i.customer_id)::int AS total
      FROM invoices i
      WHERE ${where}
    `, filterParams);

    /* ── Bucket totals (KPI cards) ───────────────────────────── */
    const { rows: totals } = await pool.query(`
      SELECT
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 15  THEN i.balance ELSE 0 END)::numeric,2) AS b_1_15,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) <= 0              THEN i.balance ELSE 0 END)::numeric,2) AS b_0,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 7   THEN i.balance ELSE 0 END)::numeric,2) AS b_1_7,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 8  AND 15  THEN i.balance ELSE 0 END)::numeric,2) AS b_8_15,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 16 AND 30  THEN i.balance ELSE 0 END)::numeric,2) AS b_16_30,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 31 AND 60  THEN i.balance ELSE 0 END)::numeric,2) AS b_31_60,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 61 AND 90  THEN i.balance ELSE 0 END)::numeric,2) AS b_61_90,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 91 AND 120 THEN i.balance ELSE 0 END)::numeric,2) AS b_91_120,
        ROUND(SUM(CASE WHEN i.invoice_date IS NULL OR (CURRENT_DATE - i.invoice_date) > 120                   THEN i.balance ELSE 0 END)::numeric,2) AS b_120_plus,
        ROUND(SUM(i.balance)::numeric, 2)         AS total_balance,
        COUNT(DISTINCT i.customer_id)::int         AS customer_count,
        COUNT(*)::int                              AS invoice_count
      FROM invoices i
      WHERE ${where}
    `, filterParams);

    /* ── Region breakdown ────────────────────────────────────── */
    const { rows: byRegion } = await pool.query(`
      SELECT
        i.region_id,
        r.name_ar AS region_name,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 15  THEN i.balance ELSE 0 END)::numeric,2) AS b_1_15,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) <= 0              THEN i.balance ELSE 0 END)::numeric,2) AS b_0,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 1  AND 7   THEN i.balance ELSE 0 END)::numeric,2) AS b_1_7,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 8  AND 15  THEN i.balance ELSE 0 END)::numeric,2) AS b_8_15,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 16 AND 30  THEN i.balance ELSE 0 END)::numeric,2) AS b_16_30,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 31 AND 60  THEN i.balance ELSE 0 END)::numeric,2) AS b_31_60,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 61 AND 90  THEN i.balance ELSE 0 END)::numeric,2) AS b_61_90,
        ROUND(SUM(CASE WHEN i.invoice_date IS NOT NULL AND (CURRENT_DATE - i.invoice_date) BETWEEN 91 AND 120 THEN i.balance ELSE 0 END)::numeric,2) AS b_91_120,
        ROUND(SUM(CASE WHEN i.invoice_date IS NULL OR (CURRENT_DATE - i.invoice_date) > 120                   THEN i.balance ELSE 0 END)::numeric,2) AS b_120_plus,
        ROUND(SUM(i.balance)::numeric, 2)         AS total_balance,
        COUNT(DISTINCT i.customer_id)::int         AS customer_count
      FROM invoices i
      LEFT JOIN regions r ON r.id = i.region_id
      WHERE ${where}
      GROUP BY i.region_id, r.name_ar
      ORDER BY total_balance DESC
    `, filterParams);

    /* ── Last recorded collection per customer — same rule as /by-period: latest tran_date with
       a positive payment, and the sum of every positive payment on that date ── */
    const custIds = [...new Set(rows.map(r => r.customer_id).filter(Boolean))];
    const { rows: lastPay } = custIds.length ? await pool.query(`
        WITH last AS (
          SELECT customer_code, MAX(tran_date) AS d
          FROM payments
          WHERE customer_code = ANY($1::text[]) AND total_paid > 0 AND tran_date IS NOT NULL
          GROUP BY customer_code
        )
        SELECT l.customer_code AS customer_id, l.d::text AS last_pay_date,
               ROUND(SUM(p.total_paid)::numeric, 2) AS last_pay_amount
        FROM last l
        JOIN payments p ON p.customer_code = l.customer_code AND p.tran_date = l.d AND p.total_paid > 0
        GROUP BY l.customer_code, l.d`, [custIds])
      .catch(err => { console.error('[Aging] last payments:', err.message); return { rows: [] }; })
      : { rows: [] };
    const lastPayMap = new Map(lastPay.map(r => [r.customer_id, r]));
    rows.forEach(r => {
      const lp = lastPayMap.get(r.customer_id);
      r.last_pay_date = lp?.last_pay_date ?? null;
      r.last_pay_amount = lp ? Number(lp.last_pay_amount) : null;
    });

    /* ── Previous snapshot date (for display) ────────────────── */
    const { rows: prevSnap } = await pool.query(
      `SELECT MAX(snapshot_date)::text AS prev_date FROM balance_snapshots WHERE snapshot_date < $1`,
      [todayStr]
    );

    res.json({
      customers:     rows,
      total:         countRows[0]?.total || 0,
      kpis:          totals[0] || {},
      by_region:     byRegion,
      snapshot_date: todayStr,
      prev_date:     prevSnap[0]?.prev_date || null,
    });
  } catch (err) {
    console.error('[Aging]', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   GET /api/aging/by-period
   Each customer's open balance split by WHEN the invoice was issued:
   one column per past (or future) year, and one per month of the
   current year. Same invoice set and filters as GET / — so the grand
   total matches the aging page's "إجمالي المديونية". Customers are kept
   whenever their net balance is non-zero (a net-credit customer shows
   negative), so the rows always foot to that grand total.
═══════════════════════════════════════════════════════════════ */
const MONTHS_AR = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];

/* ═══════════════════════════════════════════════════════════════
   Daily debt snapshots for «دين السنة شهر بشهر» (aging by period)
   One snapshot per day, stored at the finest grain the page filters on
   (customer × names × region × route × type × rep × period), so ANY filter
   combination — all regions, one region, one route, one rep, search,
   Direct / Carrefour exclusions, bad-debt / match — can be rebuilt for any
   past day with the same WHERE as the live page. Today's row set is
   refreshed (at most every 10 min, and hourly in the background); past days
   are frozen. Created lazily: the startup migration runner may be blocked.
═══════════════════════════════════════════════════════════════ */
let snapTableReady = null;
function ensureSnapTable() {
  if (!snapTableReady) {
    snapTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS aging_period_snapshots (
        snap_date        DATE         NOT NULL,
        snap_year        INT          NOT NULL,
        customer_id      VARCHAR(100) NOT NULL,
        customer_name    TEXT,
        customer_name_en TEXT,
        region_id        INT,
        route_id         INT,
        customer_type    TEXT,
        sales_rep_name   TEXT,
        period           VARCHAR(12)  NOT NULL,
        amount           NUMERIC(14,2) NOT NULL,
        taken_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_aps_date ON aging_period_snapshots (snap_date);
    `).catch(err => { snapTableReady = null; throw err; });
  }
  return snapTableReady;
}
let lastSnapAt = 0;
let snapRunning = null;
async function refreshTodaySnapshot(force = false) {
  if (!force && Date.now() - lastSnapAt < 10 * 60 * 1000) return;
  if (snapRunning) return snapRunning;
  snapRunning = (async () => {
    await ensureSnapTable();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(778201)`);
      await client.query(`DELETE FROM aging_period_snapshots WHERE snap_date = CURRENT_DATE`);
      await client.query(`
        INSERT INTO aging_period_snapshots
          (snap_date, snap_year, customer_id, customer_name, customer_name_en, region_id, route_id,
           customer_type, sales_rep_name, period, amount)
        SELECT CURRENT_DATE, EXTRACT(YEAR FROM CURRENT_DATE)::int,
               i.customer_id, i.customer_name, i.customer_name_en, i.region_id, i.route_id,
               i.customer_type::text, i.sales_rep_name,
               CASE
                 WHEN i.invoice_date IS NULL THEN 'unknown'
                 WHEN EXTRACT(YEAR FROM i.invoice_date) <> EXTRACT(YEAR FROM CURRENT_DATE)
                   THEN 'y' || EXTRACT(YEAR FROM i.invoice_date)::int
                 ELSE 'm' || EXTRACT(MONTH FROM i.invoice_date)::int
               END,
               ROUND(SUM(i.balance)::numeric, 2)
        FROM invoices i
        WHERE (i.status IN ('unpaid','partial') OR i.balance < 0)
        GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
        HAVING SUM(i.balance) <> 0`);
      await client.query('COMMIT');
      lastSnapAt = Date.now();
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
      snapRunning = null;
    }
  })();
  return snapRunning;
}
// Background: keeps a snapshot for every day even if nobody opens the page.
if (process.env.NODE_ENV !== 'test') {
  setTimeout(() => refreshTodaySnapshot(true).catch(e => console.error('[Aging/snapshot]', e.message)), 60 * 1000).unref?.();
  setInterval(() => refreshTodaySnapshot(true).catch(e => console.error('[Aging/snapshot]', e.message)), 60 * 60 * 1000).unref?.();
}

/* GET /api/aging/by-period/snapshots — same filters as /by-period (+ bad_debt=only|exclude,
   match=matched|unmatched). Returns, per snapshot day of the current year, the debt per period
   and the number of customers carrying it, for the filtered slice. */
router.get('/by-period/snapshots', verifyToken, applyRegionFilter, requirePagePermission('aging_by_period', 1), async (req, res) => {
  try {
    await refreshTodaySnapshot().catch(e => console.error('[Aging/snapshot]', e.message));
    await ensureSnapTable();
    const { conditions, params } = buildAgingFilters(req);
    const conds = conditions.slice(1);   // the open/credit rule was applied when the snapshot was taken
    conds.push(`i.snap_year = EXTRACT(YEAR FROM CURRENT_DATE)::int`);
    const { bad_debt, match } = req.query;
    if (bad_debt === 'only' || bad_debt === 'exclude') {
      await ensureBadDebtTable().catch(() => {});
      conds.push(`i.customer_id ${bad_debt === 'only' ? '' : 'NOT '}IN (SELECT customer_id FROM bad_debt_customers)`);
    }
    if (match === 'matched' || match === 'unmatched') {
      conds.push(`${match === 'matched' ? '' : 'NOT '}EXISTS (SELECT 1 FROM customer_reconciliations cr WHERE cr.customer_id = i.customer_id)`);
    }
    const { rows } = await pool.query(`
      WITH c AS (
        SELECT i.snap_date, i.period, i.customer_id, SUM(i.amount) AS amt
        FROM aging_period_snapshots i
        WHERE ${conds.join(' AND ')}
        GROUP BY 1, 2, 3
      )
      SELECT snap_date::text AS d, period,
             ROUND(SUM(amt)::numeric, 2) AS amount,
             COUNT(*) FILTER (WHERE amt <> 0)::int AS customers
      FROM c GROUP BY 1, 2 ORDER BY 1`, params);
    const byDate = new Map();
    for (const r of rows) {
      const d = byDate.get(r.d) || { date: r.d, by_period: {}, counts: {} };
      d.by_period[r.period] = Number(r.amount);
      d.counts[r.period] = r.customers;
      byDate.set(r.d, d);
    }
    const { rows: [{ dates }] } = await pool.query(
      `SELECT COALESCE(array_agg(DISTINCT snap_date::text ORDER BY snap_date::text), '{}') AS dates
       FROM aging_period_snapshots WHERE snap_year = EXTRACT(YEAR FROM CURRENT_DATE)::int`);
    // A day with a snapshot but nothing in this slice still appears (all zero).
    const series = dates.map(d => byDate.get(d) || { date: d, by_period: {}, counts: {} });
    res.json({ dates, series });
  } catch (err) {
    console.error('[Aging/by-period/snapshots]', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/by-period', verifyToken, applyRegionFilter, requirePagePermission('aging_by_period', 1), async (req, res) => {
  try {
    const { conditions, params } = buildAgingFilters(req);
    const where = conditions.join(' AND ');

    const [{ rows: [now] }, { rows }, { rows: regions }, { rows: custInfo }, { rows: badDebt }, { rows: debtNotes }, { rows: reconRows }, { rows: ageRows }] = await Promise.all([
      pool.query(`SELECT EXTRACT(YEAR FROM CURRENT_DATE)::int AS y, EXTRACT(MONTH FROM CURRENT_DATE)::int AS m`),
      pool.query(`
        SELECT
          i.customer_id,
          MAX(i.customer_name) AS customer_name,
          MAX(i.region_id)     AS region_id,
          CASE
            WHEN i.invoice_date IS NULL THEN 'unknown'
            WHEN EXTRACT(YEAR FROM i.invoice_date) <> EXTRACT(YEAR FROM CURRENT_DATE)
              THEN 'y' || EXTRACT(YEAR FROM i.invoice_date)::int
            ELSE 'm' || EXTRACT(MONTH FROM i.invoice_date)::int
          END AS period,
          ROUND(SUM(i.balance)::numeric, 2) AS amount,
          -- open = still owed (unpaid or partially paid); credit notes / settled rows don't count
          COUNT(*) FILTER (WHERE i.balance > 0)::int AS open_count
        FROM invoices i
        WHERE ${where}
        GROUP BY i.customer_id, period
      `, params),
      pool.query(`
        SELECT DISTINCT i.region_id, r.name_ar AS region_name
        FROM invoices i
        LEFT JOIN regions r ON r.id = i.region_id
        WHERE ${where} AND i.region_id IS NOT NULL
        ORDER BY r.name_ar
      `, params),
      // Same age definitions as the aging page: oldest over every row (NULL date → 121),
      // newest over invoices still carrying debt only.
      pool.query(`
        SELECT
          i.customer_id,
          MAX(r.name_ar) AS region_name,
          MAX(CASE WHEN i.invoice_date IS NOT NULL THEN CURRENT_DATE - i.invoice_date ELSE 121 END)::int AS oldest_age_days,
          MIN(CASE WHEN i.balance > 0 THEN COALESCE(CURRENT_DATE - i.invoice_date, 121) END)::int AS newest_age_days
        FROM invoices i
        LEFT JOIN regions r ON r.id = i.region_id
        WHERE ${where}
        GROUP BY i.customer_id
      `, params),
      // Never let the bad-debt label take the whole page down (e.g. table not created yet).
      ensureBadDebtTable()
        .then(() => pool.query(BAD_DEBT_SELECT))
        .catch(err => { console.error('[Aging/by-period] bad_debt_customers:', err.message); return { rows: [] }; }),
      ensureDebtNotesTables()
        .then(() => pool.query(`SELECT customer_id, note_text, updated_at, updated_by_name FROM debt_notes WHERE note_text <> ''`))
        .catch(err => { console.error('[Aging/by-period] debt_notes:', err.message); return { rows: [] }; }),
      // Reconciliation status = same rule as the customer page: ≥ 1 uploaded file → مطابق.
      pool.query(`SELECT customer_id, COUNT(*)::int AS cnt, MAX(uploaded_at) AS last_at
                  FROM customer_reconciliations GROUP BY customer_id`)
        .catch(err => { console.error('[Aging/by-period] customer_reconciliations:', err.message); return { rows: [] }; }),
      // Debt per age bucket (same rows as the period columns, so the buckets foot to the total).
      // Age = days since invoice date; no date → oldest bucket (same 121 convention as above).
      pool.query(`
        SELECT i.customer_id,
          CASE
            WHEN i.invoice_date IS NULL THEN 'unknown'
            WHEN EXTRACT(YEAR FROM i.invoice_date) <> EXTRACT(YEAR FROM CURRENT_DATE)
              THEN 'y' || EXTRACT(YEAR FROM i.invoice_date)::int
            ELSE 'm' || EXTRACT(MONTH FROM i.invoice_date)::int
          END AS period,
          CASE
            WHEN i.invoice_date IS NULL                     THEN 'bmax'
            WHEN CURRENT_DATE - i.invoice_date <= 0         THEN 'b0'
            WHEN CURRENT_DATE - i.invoice_date <= 7         THEN 'b7'
            WHEN CURRENT_DATE - i.invoice_date <= 15        THEN 'b15'
            WHEN CURRENT_DATE - i.invoice_date <= 30        THEN 'b30'
            WHEN CURRENT_DATE - i.invoice_date <= 60        THEN 'b60'
            WHEN CURRENT_DATE - i.invoice_date <= 90        THEN 'b90'
            WHEN CURRENT_DATE - i.invoice_date <= 120       THEN 'b120'
            ELSE 'bmax'
          END AS bucket,
          ROUND(SUM(i.balance)::numeric, 2) AS amount
        FROM invoices i
        WHERE ${where}
        GROUP BY i.customer_id, period, bucket
      `, params),
    ]);
    // age_by_period[period][bucket] — split by the same period keys so the page's client-side
    // year filter can narrow the age cards exactly like it narrows the period columns.
    const ageById = new Map();
    for (const r of ageRows) {
      const m = ageById.get(r.customer_id) || {};
      (m[r.period] = m[r.period] || {})[r.bucket] = Number(r.amount);
      ageById.set(r.customer_id, m);
    }
    // Last collection per customer (payments.customer_code = invoices.customer_id): the latest
    // tran_date with a positive payment, and the sum of every positive payment on that date.
    const ids = [...new Set(rows.map(r => r.customer_id))];
    const { rows: lastPay } = ids.length ? await pool.query(`
        WITH last AS (
          SELECT customer_code, MAX(tran_date) AS d
          FROM payments
          WHERE customer_code = ANY($1::text[]) AND total_paid > 0 AND tran_date IS NOT NULL
          GROUP BY customer_code
        )
        SELECT l.customer_code AS customer_id, l.d::text AS last_pay_date,
               ROUND(SUM(p.total_paid)::numeric, 2) AS last_pay_amount
        FROM last l
        JOIN payments p ON p.customer_code = l.customer_code AND p.tran_date = l.d AND p.total_paid > 0
        GROUP BY l.customer_code, l.d`, [ids])
      .catch(err => { console.error('[Aging/by-period] payments:', err.message); return { rows: [] }; })
      : { rows: [] };
    const lastPayById = new Map(lastPay.map(r => [r.customer_id, r]));
    const reconById = new Map(reconRows.map(r => [r.customer_id, r]));
    const noteById = new Map(debtNotes.map(r => [r.customer_id, r]));
    const infoById = new Map(custInfo.map(r => [r.customer_id, r]));
    const badDebtById = new Map(badDebt.map(r => [r.customer_id, r]));

    const customers = new Map();
    const years = new Set();
    let maxMonth = now.m;
    let hasUnknown = false;

    for (const r of rows) {
      const amount = Number(r.amount);
      if (r.period === 'unknown') hasUnknown = true;
      else if (r.period[0] === 'y') years.add(Number(r.period.slice(1)));
      else maxMonth = Math.max(maxMonth, Number(r.period.slice(1)));

      let c = customers.get(r.customer_id);
      if (!c) {
        c = { customer_id: r.customer_id, customer_name: r.customer_name, region_id: r.region_id, by_period: {}, open_by_period: {}, total: 0, open_count: 0 };
        customers.set(r.customer_id, c);
      }
      if (r.region_id && !c.region_id) c.region_id = r.region_id;
      c.by_period[r.period] = (c.by_period[r.period] || 0) + amount;
      c.total += amount;
      c.open_by_period[r.period] = (c.open_by_period[r.period] || 0) + r.open_count;
      c.open_count += r.open_count;
    }

    const periods = [
      ...[...years].sort((a, b) => a - b).map(y => ({ key: `y${y}`, label: `دين ${y}`, kind: 'year' })),
      ...Array.from({ length: maxMonth }, (_, i) => ({
        key: `m${i + 1}`, label: `${MONTHS_AR[i]} ${now.y}`, kind: 'month',
      })),
      ...(hasUnknown ? [{ key: 'unknown', label: 'بدون تاريخ', kind: 'unknown' }] : []),
    ];

    const list = [...customers.values()]
      .map(c => {
        const info = infoById.get(c.customer_id) || {};
        return {
          ...c,
          total: Math.round(c.total * 100) / 100,
          region_name:     info.region_name ?? null,
          oldest_age_days: info.oldest_age_days ?? null,
          newest_age_days: info.newest_age_days ?? null,
          age_by_period: ageById.get(c.customer_id) || {},
          bad_debt:           badDebtById.has(c.customer_id),
          bad_debt_marked_at: badDebtById.get(c.customer_id)?.marked_at ?? null,
          bad_debt_marked_by: badDebtById.get(c.customer_id)?.marked_by_name ?? null,
          note: noteById.get(c.customer_id)?.note_text ?? '',
          last_pay_date:   lastPayById.get(c.customer_id)?.last_pay_date ?? null,
          last_pay_amount: lastPayById.has(c.customer_id) ? Number(lastPayById.get(c.customer_id).last_pay_amount) : null,
          reconciliation_count: reconById.get(c.customer_id)?.cnt ?? 0,
          reconciliation_last_at: reconById.get(c.customer_id)?.last_at ?? null,
          note_updated_at: noteById.get(c.customer_id)?.updated_at ?? null,
          note_updated_by: noteById.get(c.customer_id)?.updated_by_name ?? null,
        };
      })
      .filter(c => c.total !== 0)
      .sort((a, b) => b.total - a.total);

    // Summed from the rows actually returned so the footer always foots.
    const totals = { total: 0 };
    for (const c of list) {
      totals.total += c.total;
      for (const [k, v] of Object.entries(c.by_period)) totals[k] = (totals[k] || 0) + v;
    }

    res.json({ current_year: now.y, periods, customers: list, totals, regions });
  } catch (err) {
    console.error('[Aging/by-period]', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   PUT /api/aging/bad-debt/:customerId   body: { bad_debt: boolean }
   Flags / un-flags a customer's debt as uncollectable ("مديونية معدومة").
   Pure label — it does not change any balance or total.
═══════════════════════════════════════════════════════════════ */
// Also created by migration 119; done here too so the feature works even if the
// startup migration run stopped at an earlier file (it logs and starts anyway).
let badDebtTableReady = null;
function ensureBadDebtTable() {
  if (!badDebtTableReady) {
    badDebtTableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS bad_debt_customers (
        customer_id VARCHAR(100) PRIMARY KEY,
        marked_by   UUID,
        marked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE bad_debt_customers ADD COLUMN IF NOT EXISTS marked_by_name VARCHAR(200);
      CREATE TABLE IF NOT EXISTS bad_debt_log (
        id          SERIAL PRIMARY KEY,
        customer_id VARCHAR(100) NOT NULL,
        action      VARCHAR(10)  NOT NULL,   -- 'mark' | 'unmark'
        user_id     UUID,
        user_name   VARCHAR(200),
        created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
      );
    `).catch(err => { badDebtTableReady = null; throw err; });
  }
  return badDebtTableReady;
}

// Who flagged it: the live user name, falling back to the name captured at flag time
// (kept so the signature survives the user being renamed or deleted).
const BAD_DEBT_SELECT = `
  SELECT b.customer_id, b.marked_at, COALESCE(u.name, b.marked_by_name) AS marked_by_name
  FROM bad_debt_customers b
  LEFT JOIN users u ON u.id = b.marked_by`;

router.put('/bad-debt/:customerId', verifyToken, requirePagePermission('aging_by_period', 2), async (req, res) => {
  const { customerId } = req.params;
  const flag = req.body?.bad_debt;
  if (typeof flag !== 'boolean') return res.status(400).json({ error: 'bad_debt يجب أن يكون true أو false' });
  try {
    await ensureBadDebtTable();
    const { rows: [me] } = await pool.query('SELECT name FROM users WHERE id = $1', [req.user.id]);
    const userName = me?.name || req.user.name || req.user.email || null;
    if (flag) {
      const { rowCount } = await pool.query(
        `INSERT INTO bad_debt_customers (customer_id, marked_by, marked_by_name) VALUES ($1, $2, $3)
         ON CONFLICT (customer_id) DO NOTHING`,
        [customerId, req.user.id, userName]
      );
      if (rowCount) {
        await pool.query(
          `INSERT INTO bad_debt_log (customer_id, action, user_id, user_name) VALUES ($1, 'mark', $2, $3)`,
          [customerId, req.user.id, userName]
        );
      }
      const { rows: [row] } = await pool.query(`${BAD_DEBT_SELECT} WHERE b.customer_id = $1`, [customerId]);
      return res.json({
        customer_id: customerId, bad_debt: true,
        bad_debt_marked_at: row?.marked_at ?? null, bad_debt_marked_by: row?.marked_by_name ?? null,
      });
    }
    const { rowCount } = await pool.query('DELETE FROM bad_debt_customers WHERE customer_id = $1', [customerId]);
    if (rowCount) {
      await pool.query(
        `INSERT INTO bad_debt_log (customer_id, action, user_id, user_name) VALUES ($1, 'unmark', $2, $3)`,
        [customerId, req.user.id, userName]
      );
    }
    res.json({ customer_id: customerId, bad_debt: false, bad_debt_marked_at: null, bad_debt_marked_by: null });
  } catch (err) {
    console.error('[Aging/bad-debt]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   Debt notes (عمود «ملاحظات» on the debt-by-period page)
   debt_notes = current note per customer; debt_notes_history = every save (who / when / text),
   including clearing a note. Created lazily — startup migrations can stall (see CLAUDE.md).
═══════════════════════════════════════════════════════════════ */
let debtNotesReady = null;
/* Two note kinds share one code path, each in its own pair of tables:
   debt  = «ملاحظات» (debt-by-period + rep-debt pages)
   owner = «العميل صاحب الدين الفعلي» (rep-debt page) — who actually owes the debt. Picked by ?kind=. */
const NOTE_TABLES = {
  debt:  { cur: 'debt_notes',       hist: 'debt_notes_history' },
  owner: { cur: 'debt_owner_notes', hist: 'debt_owner_notes_history' },
  // invoice = notes on one open invoice (rep-debt customer drill-down); keyed by invoice_number,
  // which is unique and survives the truncate-and-reload balance upload (invoice ids do not).
  invoice: { cur: 'debt_invoice_notes', hist: 'debt_invoice_notes_history', key: 'invoice_number' },
  // invoice_owner = «العميل صاحب الدين الفعلي» for one invoice (same idea as `owner`, per invoice)
  invoice_owner: { cur: 'debt_invoice_owner_notes', hist: 'debt_invoice_owner_notes_history', key: 'invoice_number' },
};
for (const t of Object.values(NOTE_TABLES)) t.key = t.key || 'customer_id';
// The URL/response field stays "customer_id" for every kind; for kind=invoice it carries the invoice number.
const noteTables = req => NOTE_TABLES[NOTE_TABLES[req.query.kind] ? req.query.kind : 'debt'];
function ensureDebtNotesTables() {
  if (!debtNotesReady) {
    debtNotesReady = pool.query(Object.values(NOTE_TABLES).map(({ cur, hist, key }) => `
      CREATE TABLE IF NOT EXISTS ${cur} (
        ${key}     VARCHAR(100) PRIMARY KEY,
        note_text       TEXT         NOT NULL DEFAULT '',
        updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_by      UUID,
        updated_by_name VARCHAR(200)
      );
      CREATE TABLE IF NOT EXISTS ${hist} (
        id          SERIAL PRIMARY KEY,
        ${key} VARCHAR(100) NOT NULL,
        note_text   TEXT         NOT NULL DEFAULT '',
        saved_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        saved_by    UUID,
        saved_by_name VARCHAR(200)
      );
      CREATE INDEX IF NOT EXISTS idx_${hist}_cust ON ${hist} (${key}, saved_at DESC);
    `).join('')).catch(err => { debtNotesReady = null; throw err; });
  }
  return debtNotesReady;
}

router.put('/debt-notes/:customerId', verifyToken, requirePagePermission('aging_by_period', 2), async (req, res) => {
  const { customerId } = req.params;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 2000) : null;
  if (note == null) return res.status(400).json({ error: 'note مطلوب' });
  try {
    await ensureDebtNotesTables();
    const T = noteTables(req);
    const { rows: [me] } = await pool.query('SELECT name FROM users WHERE id = $1', [req.user.id]);
    const userName = me?.name || req.user.name || req.user.email || null;
    const { rows: [cur] } = await pool.query(`SELECT note_text FROM ${T.cur} WHERE ${T.key} = $1`, [customerId]);
    if ((cur?.note_text ?? '') === note) {
      return res.json({ customer_id: customerId, note, unchanged: true });
    }
    const { rows: [row] } = await pool.query(
      `INSERT INTO ${T.cur} (${T.key}, note_text, updated_at, updated_by, updated_by_name)
       VALUES ($1, $2, NOW(), $3, $4)
       ON CONFLICT (${T.key}) DO UPDATE
         SET note_text = EXCLUDED.note_text, updated_at = NOW(),
             updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name
       RETURNING note_text, updated_at, updated_by_name`,
      [customerId, note, req.user.id, userName]
    );
    await pool.query(
      `INSERT INTO ${T.hist} (${T.key}, note_text, saved_by, saved_by_name) VALUES ($1, $2, $3, $4)`,
      [customerId, note, req.user.id, userName]
    );
    res.json({ customer_id: customerId, note: row.note_text, note_updated_at: row.updated_at, note_updated_by: row.updated_by_name });
  } catch (err) {
    console.error('[Aging/debt-notes PUT]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* GET /api/aging/debt-notes?ids=a,b,c — current notes for a set of customers (rep-debt page).
   Any signed-in user; omit ids for all. Same debt_notes rows the debt-by-period page shows. */
router.get('/debt-notes', verifyToken, async (req, res) => {
  try {
    await ensureDebtNotesTables();
    const T = noteTables(req);
    const ids = String(req.query.ids || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 5000);
    const { rows } = await pool.query(
      `SELECT ${T.key} AS customer_id, note_text, updated_at, updated_by_name FROM ${T.cur}
       WHERE note_text <> ''${ids.length ? ` AND ${T.key} = ANY($1::text[])` : ''}`,
      ids.length ? [ids] : []
    );
    res.json({ notes: Object.fromEntries(rows.map(r => [r.customer_id, {
      note: r.note_text, note_updated_at: r.updated_at, note_updated_by: r.updated_by_name,
    }])) });
  } catch (err) {
    console.error('[Aging/debt-notes GET]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* Admin-only: delete one history entry. The current note always mirrors the newest remaining
   history entry, so deleting the latest one rolls the note back (or clears it when none remain). */
router.delete('/debt-notes/history/:id', verifyToken, requireRoles('super_admin', 'it_admin'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'معرّف غير صالح' });
  const client = await pool.connect();
  try {
    await ensureDebtNotesTables();
    const T = noteTables(req);
    await client.query('BEGIN');
    const { rows: [del] } = await client.query(`DELETE FROM ${T.hist} WHERE id = $1 RETURNING ${T.key} AS customer_id`, [id]);
    if (!del) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'السجل غير موجود' }); }
    const { rows: [latest] } = await client.query(
      `SELECT note_text, saved_at, saved_by, saved_by_name FROM ${T.hist}
       WHERE ${T.key} = $1 ORDER BY saved_at DESC, id DESC LIMIT 1`, [del.customer_id]);
    if (latest) {
      await client.query(
        `INSERT INTO ${T.cur} (${T.key}, note_text, updated_at, updated_by, updated_by_name)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (${T.key}) DO UPDATE SET note_text = EXCLUDED.note_text, updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by, updated_by_name = EXCLUDED.updated_by_name`,
        [del.customer_id, latest.note_text, latest.saved_at, latest.saved_by, latest.saved_by_name]);
    } else {
      await client.query(`DELETE FROM ${T.cur} WHERE ${T.key} = $1`, [del.customer_id]);
    }
    await client.query('COMMIT');
    res.json({
      customer_id: del.customer_id, deleted_id: id,
      note: latest?.note_text ?? '', note_updated_at: latest?.saved_at ?? null, note_updated_by: latest?.saved_by_name ?? null,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[Aging/debt-notes DELETE]', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Readable by every signed-in user (notes are shown on the rep-debt page too); editing stays level 2.
router.get('/debt-notes/:customerId/history', verifyToken, async (req, res) => {
  try {
    await ensureDebtNotesTables();
    const T = noteTables(req);
    const { rows } = await pool.query(
      `SELECT id, note_text, saved_at, saved_by_name FROM ${T.hist}
       WHERE ${T.key} = $1 ORDER BY saved_at DESC, id DESC LIMIT 100`,
      [req.params.customerId]
    );
    res.json({ history: rows });
  } catch (err) {
    console.error('[Aging/debt-notes history]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   GET /api/aging/collections
   Old-debt collection tracker: invoices dated within [date_from,
   date_to] define the "old debt" set. "دين الفواتير" is a FROZEN
   SNAPSHOT of each customer's balance for that set, taken the first
   time this exact period is queried for them (stored in
   old_debt_snapshots) — later calls reuse the stored value instead of
   recomputing it, so it stays fixed even as invoices.balance changes.
   "الرصيد الحالي" always reflects the live balance, so the gap between
   the two columns is exactly what's been collected since the period
   was first opened. Also returned: a flat list of payments received
   per customer per day — scoped to the CURRENT CALENDAR MONTH ONLY
   (1st of this month through today), independent of date_from/date_to.
   Payments only soft-link to a customer (via customer_code), not to a
   specific invoice, so daily collection is tracked at the customer
   level rather than per-invoice.
═══════════════════════════════════════════════════════════════ */
router.get('/collections', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    const { date_from, date_to, region_id, sales_rep_name, exclude_carrefour } = req.query;
    if (!date_from || !date_to) {
      return res.status(400).json({ error: 'date_from و date_to مطلوبان' });
    }

    const conditions = [`i.invoice_date BETWEEN $1 AND $2`];
    const params = [date_from, date_to];
    let p = 3;

    const effectiveRegionIds = resolveRegionIdsParam(req, region_id);
    if (effectiveRegionIds) {
      conditions.push(`i.region_id = ANY($${p++}::int[])`);
      params.push(effectiveRegionIds);
    }
    if (sales_rep_name) {
      conditions.push(`i.sales_rep_name = $${p++}`);
      params.push(sales_rep_name);
    }
    /* Carrefour is a single hypermarket group whose 13 branches carry ~560K of
       open balance on long agreed terms — big enough to dominate the ageing
       buckets and hide how the rest of the book behaves. Matching BOTH name
       columns: they agree on every current row (434 either way), and relying
       on one alone would break the day a record fills in only the other. */
    if (exclude_carrefour === '1' || exclude_carrefour === 'true') {
      conditions.push(`(COALESCE(i.customer_name,'') NOT ILIKE '%كارفور%'
                    AND COALESCE(i.customer_name_en,'') NOT ILIKE '%carrefour%')`);
    }

    const where = conditions.join(' AND ');

    /* Rep attribution — split by ACTUAL invoice rep, not one name picked
       for the whole customer. 1,062 of ~2,600 customers here (40%) have
       invoices tied to more than one distinct sales_rep_name historically
       (route reassignment, a substitute covering a day, inconsistent
       recording) — collapsing that to a single MAX()-picked name pinned
       the customer's ENTIRE balance on whoever happened to sort last, which
       both misattributed debt and hid that it was ever shared. Grouping by
       (customer_id, sales_rep_name) instead gives each rep their own row —
       the parent "دين الفواتير" total below is simply these summed back up,
       so it can never disagree with its own breakdown. */
    const { rows: repRows } = await pool.query(`
      SELECT
        i.customer_id,
        i.sales_rep_name,
        MAX(i.customer_name)    AS customer_name,
        MAX(i.region_id)        AS region_id,
        MAX(r.name_ar)          AS region_name,
        COUNT(*)::int                              AS invoice_count,
        COUNT(*) FILTER (WHERE i.balance > 0)::int AS unpaid_count,
        ROUND(SUM(i.balance)::numeric, 2)          AS current_balance
      FROM invoices i
      LEFT JOIN regions r ON r.id = i.region_id
      WHERE ${where}
      GROUP BY i.customer_id, i.sales_rep_name
      HAVING SUM(i.original_amount) > 0
    `, params);

    if (!repRows.length) {
      return res.json({ customers: [], payments: [], date_from, date_to });
    }

    // Freeze each (customer, rep) combo the first time this period is seen
    // for it — same idempotent ON CONFLICT DO NOTHING as before, now keyed
    // one level finer so a rep's own frozen share never gets overwritten
    // by a later, changed balance either.
    await pool.query(`
      INSERT INTO old_debt_snapshots
        (customer_id, sales_rep_name, period_from, period_to, snapshot_balance, invoice_count, unpaid_count)
      SELECT t.customer_id, t.sales_rep_name, $2::date, $3::date, t.balance, t.invoice_count, t.unpaid_count
      FROM UNNEST($1::text[], $4::text[], $5::numeric[], $6::int[], $7::int[])
        AS t(customer_id, sales_rep_name, balance, invoice_count, unpaid_count)
      ON CONFLICT (customer_id, sales_rep_name, period_from, period_to) DO NOTHING
    `, [
      repRows.map(c => c.customer_id),
      date_from,
      date_to,
      repRows.map(c => c.sales_rep_name),
      repRows.map(c => c.current_balance),
      repRows.map(c => c.invoice_count),
      repRows.map(c => c.unpaid_count),
    ]);

    const { rows: snaps } = await pool.query(`
      SELECT customer_id, sales_rep_name, snapshot_balance, invoice_count, unpaid_count, taken_at
      FROM old_debt_snapshots
      WHERE customer_id = ANY($1::text[]) AND period_from = $2 AND period_to = $3
        AND sales_rep_name != ''
    `, [repRows.map(c => c.customer_id), date_from, date_to]);
    const snapMap = {};
    snaps.forEach(s => { snapMap[`${s.customer_id}|${s.sales_rep_name}`] = s; });

    const repRowsResolved = repRows.map(c => {
      const snap = snapMap[`${c.customer_id}|${c.sales_rep_name}`];
      return {
        ...c,
        total_debt:        snap ? Number(snap.snapshot_balance) : Number(c.current_balance),
        invoice_count:     snap ? snap.invoice_count : c.invoice_count,
        unpaid_count:      snap ? snap.unpaid_count  : c.unpaid_count,
        snapshot_taken_at: snap ? snap.taken_at : null,
      };
    });

    // Roll the per-rep rows back up into one row per customer — the totals
    // are a plain sum of the breakdown, so "دين الفواتير" at the top and
    // the sum of the expanded rep rows are always the same number. The
    // headline "sales_rep_name" shown collapsed is whichever rep holds the
    // largest share of the FROZEN debt, purely for the one-line view; the
    // full split travels in rep_breakdown for the UI to expand.
    const byCustomer = new Map();
    repRowsResolved.forEach(r => {
      if (!byCustomer.has(r.customer_id)) {
        byCustomer.set(r.customer_id, {
          customer_id: r.customer_id, customer_name: r.customer_name,
          region_id: r.region_id, region_name: r.region_name,
          current_balance: 0, total_debt: 0, invoice_count: 0, unpaid_count: 0,
          snapshot_taken_at: r.snapshot_taken_at, rep_breakdown: [],
        });
      }
      const g = byCustomer.get(r.customer_id);
      g.current_balance += Number(r.current_balance);
      g.total_debt      += Number(r.total_debt);
      g.invoice_count   += r.invoice_count;
      g.unpaid_count    += r.unpaid_count;
      if (r.snapshot_taken_at && (!g.snapshot_taken_at || r.snapshot_taken_at < g.snapshot_taken_at)) {
        g.snapshot_taken_at = r.snapshot_taken_at; // earliest freeze across the group
      }
      g.rep_breakdown.push({
        sales_rep_name: r.sales_rep_name,
        current_balance: Number(r.current_balance),
        total_debt: Number(r.total_debt),
        invoice_count: r.invoice_count,
        unpaid_count: r.unpaid_count,
      });
    });

    const customers = [...byCustomer.values()].map(g => {
      g.rep_breakdown.sort((a, b) => b.total_debt - a.total_debt);
      return {
        ...g,
        current_balance: +g.current_balance.toFixed(2),
        total_debt: +g.total_debt.toFixed(2),
        historical_rep_count: g.rep_breakdown.length,
        sales_rep_name: g.rep_breakdown[0]?.sales_rep_name || null,
      };
    }).sort((a, b) => b.current_balance - a.current_balance);

    const customerIds = customers.map(c => c.customer_id);
    let payments = [];
    if (customerIds.length) {
      // Only pass the one parameter this query actually references —
      // Postgres requires every bound $n to appear in the query text to
      // infer its type, so reusing the larger `params` array (which also
      // carries unused region/rep/date_to values) throws "could not
      // determine data type of parameter $2".
      const { rows } = await pool.query(`
        SELECT
          pay.customer_code                       AS customer_id,
          pay.tran_date::text                      AS pay_date,
          ROUND(SUM(pay.total_paid)::numeric, 2)   AS amount
        FROM payments pay
        WHERE pay.customer_code = ANY($1::text[])
          AND pay.tran_date >= date_trunc('month', CURRENT_DATE)::date
          AND pay.tran_date <= CURRENT_DATE
        GROUP BY pay.customer_code, pay.tran_date
        HAVING SUM(pay.total_paid) <> 0
        ORDER BY pay.tran_date ASC
      `, [customerIds]);
      payments = rows;
    }

    res.json({ customers, payments, date_from, date_to });
  } catch (err) {
    console.error('[Aging/collections]', err.message, err.stack);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   POST /api/aging/collections/reset-snapshot
   Re-opens the "دين الفواتير (لقطة ثابتة)" baseline for one [date_from,
   date_to] period: deletes its rows from old_debt_snapshots so the next
   GET /collections call re-freezes every customer at TODAY's live
   invoices.balance instead of whatever value was locked in the first
   time this period was ever viewed.

   Scoped to the period only, not to region/sales_rep — those two only
   filter which customers are DISPLAYED, but the snapshot itself is keyed
   on (customer_id, period_from, period_to) with no region/rep dimension.
   Resetting just the on-screen subset would leave the period's snapshot
   half-fresh, half-stale; every customer in the period is reset together
   so "متى أُخذت اللقطة" stays one answer, not one per region. ═══════════════════════════════════════════════════════════════ */
router.post('/collections/reset-snapshot', verifyToken, requirePagePermission('aging', 2), async (req, res) => {
  try {
    const { date_from, date_to } = req.body || {};
    if (!date_from || !date_to) {
      return res.status(400).json({ error: 'date_from و date_to مطلوبان' });
    }
    const { rowCount } = await pool.query(
      `DELETE FROM old_debt_snapshots WHERE period_from = $1 AND period_to = $2`,
      [date_from, date_to]
    );
    res.json({ success: true, deleted: rowCount, date_from, date_to });
  } catch (err) {
    console.error('[Aging/reset-snapshot]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   GET /api/aging/collections/payments/:customerId?date=YYYY-MM-DD
   Payment-document detail behind one daily cell of the collection
   tracker: every payment row for that customer on that day, with the
   invoice_number it was recorded against (when present — the Excel
   source sometimes leaves it blank) and the cash/cheque/bank/POS
   split. Date omitted → all payments for the current month.
═══════════════════════════════════════════════════════════════ */
router.get('/collections/payments/:customerId', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    const { customerId } = req.params;
    const { date } = req.query;

    if (req.regionFilter && req.regionFilter.length) {
      const own = await pool.query(
        `SELECT 1 FROM invoices WHERE customer_id = $1 AND region_id = ANY($2::int[]) LIMIT 1`,
        [customerId, req.regionFilter]
      );
      if (!own.rowCount) return res.status(403).json({ error: 'غير مصرح' });
    }

    const params = [customerId];
    let dateCond = `AND p.tran_date >= date_trunc('month', CURRENT_DATE)::date AND p.tran_date <= CURRENT_DATE`;
    if (date) {
      params.push(date);
      dateCond = `AND p.tran_date = $2`;
    }

    // Reference resolution, in order of trust:
    //   1. invoices table (live dues file)         → real invoice, full data
    //   2. sales_activity (sales transaction log)  → real invoice that was
    //      settled and dropped out of the dues file → "فاتورة مغلقة",
    //      date/amount reconstructed best-effort from the sales lines
    //   3. neither → not a sales invoice at all (e.g. NetSuite settlement
    //      or advance-payment document) → "مرجع غير مطابق لفاتورة"
    const { rows } = await pool.query(`
      SELECT
        p.document_number,
        p.invoice_number,
        p.tran_date::text AS tran_date,
        p.cash, p.cheque, p.bank_tran, p.pos,
        p.total_paid,
        i.invoice_date::text  AS invoice_date,
        i.original_amount     AS invoice_amount,
        i.balance             AS invoice_balance,
        i.status              AS invoice_status,
        (i.invoice_number IS NULL AND sa.sa_date IS NOT NULL) AS closed_invoice,
        sa.sa_date::text      AS closed_invoice_date,
        sa.sa_amount          AS closed_invoice_amount
      FROM payments p
      LEFT JOIN invoices i ON i.invoice_number = TRIM(p.invoice_number)
      LEFT JOIN LATERAL (
        SELECT
          MIN(make_date(s.report_year, s.month_num,
                        LEAST(GREATEST(COALESCE(s.day, 1), 1), 28))) AS sa_date,
          NULLIF(SUM(s.net_revenue), 0) AS sa_amount
        FROM sales_activity s
        WHERE i.invoice_number IS NULL
          AND s.invoice_number = TRIM(p.invoice_number)
      ) sa ON TRUE
      WHERE p.customer_code = $1
        ${dateCond}
        AND p.total_paid <> 0
      ORDER BY p.tran_date ASC, p.document_number ASC
    `, params);

    // ── Resolve the TRUE invoice applications from NetSuite ──
    // The Excel's "Invoice Number" column is unreliable (often carries a
    // Mirna settlement-document reference, e.g. the 11076xxxxx series,
    // that matches no invoice). NetSuite stores each Mirna document
    // number in the transaction's externalid, and its payment-
    // application links record exactly which invoice(s) each payment
    // settled and for how much. Best-effort: if NetSuite is not
    // configured or unreachable, payments are returned without
    // applications and the frontend falls back to the Excel reference.
    try {
      const docNumbers = rows.map(r => String(r.document_number).trim()).filter(Boolean);
      if (docNumbers.length) {
        const cfgRes = await pool.query("SELECT value FROM app_settings WHERE key = 'netsuite_config'");
        const cfg = cfgRes.rows[0]?.value;
        if (cfg && cfg.account_id && cfg.consumer_key) {
          const nsConfig = {
            accountId: cfg.account_id, consumerKey: cfg.consumer_key,
            consumerSecret: cfg.consumer_secret, tokenKey: cfg.token_key, tokenSecret: cfg.token_secret,
          };
          const inList = docNumbers.map(d => `'${d.replace(/'/g, "''")}'`).join(',');
          const ns = await suiteQL(nsConfig, `
            SELECT pay.externalid AS pay_ext, inv.externalid AS inv_ext,
                   inv.trandate AS inv_date, inv.foreigntotal AS inv_total,
                   ptll.foreignamount AS applied_amount
            FROM PreviousTransactionLineLink ptll
            JOIN transaction inv ON inv.id = ptll.previousdoc
            JOIN transaction pay ON pay.id = ptll.nextdoc
            WHERE pay.externalid IN (${inList}) AND inv.type = 'CustInvc'
          `);
          const appsByDoc = {};
          const invNumbers = new Set();
          (ns.items || []).forEach(a => {
            const key = String(a.pay_ext).trim();
            if (!appsByDoc[key]) appsByDoc[key] = [];
            appsByDoc[key].push({
              invoice_number: a.inv_ext,
              invoice_date:   a.inv_date,
              invoice_total:  Math.abs(Number(a.inv_total) || 0),
              applied_amount: Math.abs(Number(a.applied_amount) || 0),
            });
            if (a.inv_ext) invNumbers.add(String(a.inv_ext).trim());
          });

          // Attach the local (dashboard) current balance for each applied invoice
          if (invNumbers.size) {
            const { rows: localInv } = await pool.query(
              `SELECT invoice_number, balance FROM invoices WHERE invoice_number = ANY($1::text[])`,
              [[...invNumbers]]
            );
            const balByInv = {};
            localInv.forEach(li => { balByInv[li.invoice_number] = Number(li.balance); });
            Object.values(appsByDoc).forEach(apps => apps.forEach(a => {
              a.invoice_balance = balByInv[String(a.invoice_number).trim()] ?? null;
            }));
          }

          rows.forEach(r => {
            r.applications = appsByDoc[String(r.document_number).trim()] || null;
          });
        }
      }
    } catch (nsErr) {
      console.error('[Aging/collections/payments] NetSuite lookup failed (non-fatal):', nsErr.message);
    }

    res.json({ payments: rows });
  } catch (err) {
    console.error('[Aging/collections/payments]', err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═══════════════════════════════════════════════════════════════
   GET /api/aging/invoices/:customerId
   Invoice-level breakdown for one customer
═══════════════════════════════════════════════════════════════ */
router.get('/invoices/:customerId', verifyToken, applyRegionFilter, async (req, res) => {
  try {
    const { customerId } = req.params;

    if (req.regionFilter && req.regionFilter.length) {
      const own = await pool.query(
        `SELECT 1 FROM invoices WHERE customer_id = $1 AND region_id = ANY($2::int[]) LIMIT 1`,
        [customerId, req.regionFilter]
      );
      if (!own.rowCount) return res.status(403).json({ error: 'غير مصرح' });
    }

    const { rows } = await pool.query(`
      SELECT
        invoice_number,
        invoice_date::text AS invoice_date,
        NULLIF(TRIM(sales_rep_name), '') AS sales_rep_name,
        original_amount,
        paid_amount,
        balance,
        status,
        COALESCE((CURRENT_DATE - invoice_date)::int, 0)                          AS age_days,
        ROUND((paid_amount / NULLIF(original_amount,0) * 100)::numeric, 1)        AS paid_pct,
        ROUND((balance     / NULLIF(original_amount,0) * 100)::numeric, 1)        AS remaining_pct
      FROM invoices
      WHERE customer_id = $1
        AND status IN ('unpaid','partial')
        AND balance > 0
      ORDER BY invoice_date ASC NULLS LAST
    `, [customerId]);
    res.json({ invoices: rows });
  } catch (err) {
    console.error('[Aging/invoices]', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
