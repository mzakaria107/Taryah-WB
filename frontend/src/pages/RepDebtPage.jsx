import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as XLSX from 'xlsx';
import { ArrowRight, Printer, FileSpreadsheet, FileText, AlertCircle, Layers, Ban, EyeOff } from 'lucide-react';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import { usePermissions } from '../context/PermissionsContext';
import DebtNoteCell from '../components/DebtNoteCell';
import DebtNoteModal from '../components/DebtNoteModal';
import './RepDebtPage.css';

/* ── Formatters ──────────────────────────────────── */
const fmt = (n) =>
  n == null ? '—'
  : Number(n).toLocaleString('en-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtInt  = (n) => Math.round(Number(n || 0)).toLocaleString('en-SA');
/* Calendar day of a DATE value. The API serialises a DATE as the server's LOCAL midnight in UTC
   ("2026-12-01" → "2026-11-30T21:00:00.000Z" at UTC+3), so cutting the string at 'T' gave the
   PREVIOUS day — invoices of the 1st landed in the previous month's card. Read it back in local time. */
const dayOf = (d) => {
  if (!d) return null;
  const s = String(d);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const t = new Date(s);
  if (Number.isNaN(t.getTime())) return s.slice(0, 10);
  const p = n => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
};
const fmtDate = (d) => dayOf(d) || '—';
const ageDays = d => {
  const day = dayOf(d);
  if (!day) return null;
  const [y, m, dd] = day.split('-').map(Number);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  return Math.max(0, Math.round((today - new Date(y, m - 1, dd)) / 86400000));
};
const fmtNoteStamp = iso => iso
  ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '')
  : '';

/* ── Customers-tab print pagination ──────────────────
   The printed customers table is split into one table per A4 page so each page can carry its own
   total ("إجمالي الصفحة") and the last one the grand total. Rows vary in height (wrapped names and
   notes), so page sizes are MEASURED: the print tables are always rendered off-screen at the
   printable width (A4 landscape 297mm − 2cm margins ≈ 1047px, same CSS as in print) and rows are
   packed greedily into the printable height (210mm − 2.4cm ≈ 703px). */
const PRINT_PAGE_H = 703 - 12;        // printable height minus a small safety margin
const PRINT_FIRST_PAGE_RESERVE = 195; // print header (~95) + one row of KPI cards (~100) on page 1
function measurePrintPages(container) {
  if (!container) return null;
  // The app runs at `html { zoom: 0.9 }` on screen but prints at zoom 1 (RepDebtPage.css), and
  // getBoundingClientRect returns zoomed px — divide by the current zoom to get print px.
  const z = parseFloat(getComputedStyle(document.documentElement).zoom) || 1;
  const hOf = el => (el ? el.getBoundingClientRect().height / z : 0);
  const rows = [...container.querySelectorAll('tr[data-prow]')].map(hOf);
  if (!rows.length) return [];
  const theadH = hOf(container.querySelector('thead')) || 30;
  const footH = hOf(container.querySelector('tfoot tr')) || 26;
  const sizes = [];
  let page = 0, used = 0, count = 0;
  // Every page ends with its page-total row; the last one also carries the grand-total row.
  // Page 1 also carries the debt cards (month / age) — rendered inside this container at print
  // width and marked data-pfirst, so their real printed height is reserved too.
  const cardsH = hOf(container.querySelector('[data-pfirst]'));
  const avail = p => PRINT_PAGE_H - (p === 0 ? PRINT_FIRST_PAGE_RESERVE + cardsH : 0) - theadH - footH;
  for (const h of rows) {
    if (count > 0 && used + h > avail(page)) { sizes.push(count); page += 1; used = 0; count = 0; }
    used += h; count += 1;
  }
  if (count > 1 && used + footH > avail(page)) { sizes.push(count - 1); count = 1; } // room for the grand total
  sizes.push(count);
  // Pages are filled in order; the signature block follows the grand total and simply continues on
  // the next page when it doesn't fit (moving rows to keep it company left half-empty pages).
  return sizes;
}

/* Change in debt vs a snapshot day: more debt = red ▲, less debt = green ▼ (same as aging-by-period). */
function SnapDelta({ diff, pct, strong = false }) {
  const d = Math.round(Number(diff || 0));
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
  const arrow = d > 0 ? '▲' : d < 0 ? '▼' : '●';
  return (
    <span className={`rd-snap-delta rd-snap-delta--${cls}${strong ? ' is-strong' : ''}`}>
      {arrow} {d === 0 ? 'بدون تغير' : `${d > 0 ? 'زيادة' : 'نقص'} ${Math.abs(d).toLocaleString('en-SA')}`}
      {d !== 0 && pct != null && ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)`}
    </span>
  );
}

function DebtCards({ cards, className = '', pfirst = false, cmp = null, snapControls = null, snapTable = null }) {
  // With a snapshot comparison, months that were in the base day but are now fully settled still get a
  // (zero) card, so their decrease is visible and the cards foot to the total change.
  const months = cmp ? cmp.months : cards.months;
  return (
    <div className={`rd-debt-cards ${className}`} {...(pfirst ? { 'data-pfirst': '' } : {})}>
      <div className="rd-debt-cards-head">
        <div className="rd-debt-cards-title">المديونية شهر بشهر</div>
        {cmp && (
          <div className="rd-snap-bar">
            <span>مقارنة بلقطة يوم</span>
            {snapControls || <span>{cmp.baseDate}</span>}
            <span>: {fmtInt(cmp.baseTotal)} ← الآن {fmtInt(cmp.liveTotal)}</span>
            <SnapDelta diff={cmp.diff} pct={cmp.pct} strong />
          </div>
        )}
      </div>
      <div className="rd-debt-cards-grid">
        {months.map(m => (
          <div key={m.key} className={`rd-debt-card rd-debt-card--month${m.amount ? '' : ' is-empty'}`}>
            <span className="rd-debt-card-lbl">{m.label}</span>
            <span className="rd-debt-card-val">{fmtInt(m.amount)}</span>
            <span className="rd-debt-card-sub">{m.count} فاتورة · {(m.pct || 0).toFixed(1)}%</span>
            {cmp && (m.diff == null
              ? <span className="rd-snap-delta rd-snap-delta--flat">ضمن مقارنة سنة {m.key.slice(0, 4)}</span>
              : <SnapDelta diff={m.diff} pct={m.diffPct} />)}
          </div>
        ))}
      </div>
      {cmp?.years?.length > 0 && (
        <div className="rd-snap-years">
          {cmp.years.map(y => (
            <span key={y.year} className="rd-snap-year">
              ديون {y.year} (إجمالي السنة): {fmtInt(y.base)} ← {fmtInt(y.live)} <SnapDelta diff={y.diff} pct={y.pct} />
            </span>
          ))}
          <span className="rd-snap-note">لقطة {cmp.baseDate} من لقطات صفحة الأعمار — سنوات ما قبل {new Date().getFullYear()} محفوظة فيها كإجمالي سنة</span>
        </div>
      )}
      {snapTable}
      <div className="rd-debt-cards-title">أعمار المديونية</div>
      <div className="rd-debt-cards-grid">
        {cards.buckets.map(b => (
          <div key={b.key} className={`rd-debt-card rd-debt-card--${b.key}${b.amount ? '' : ' is-empty'}`}>
            <span className="rd-debt-card-lbl">{b.label}</span>
            <span className="rd-debt-card-val">{fmtInt(b.amount)}</span>
            <span className="rd-debt-card-sub">{b.count} فاتورة · {b.pct.toFixed(1)}%</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const STATUS_MAP = { paid: ['مسددة', 'paid'], partial: ['جزئي', 'partial'], unpaid: ['غير مسددة', 'unpaid'] };
function StatusBadge({ status }) {
  const [label, cls] = STATUS_MAP[status] || ['—', ''];
  return <span className={`rd-badge rd-badge--${cls}`}>{label}</span>;
}

const isCarrefour = (name) => /كارفور|carrefour/i.test(String(name || ''));

function rowClass(inv) {
  const bal  = parseFloat(inv.balance || 0);
  const orig = parseFloat(inv.original_amount || 1);
  if (bal > 0 && orig > 0 && bal / orig >= 0.8) return 'rd-row-danger';
  if (inv.status === 'partial') return 'rd-row-warning';
  return '';
}

/* ── Sortable columns ──────────────────────────────── */
const INV_COLUMNS = [
  { key: 'invoice_number',  label: 'رقم الفاتورة',   type: 'string' },
  { key: 'customer_id',     label: 'كود العميل',     type: 'string' },
  { key: 'customer_name',   label: 'العميل',         type: 'string' },
  { key: 'region_name_ar',  label: 'المنطقة',        type: 'string' },
  { key: 'invoice_date',    label: 'التاريخ',        type: 'date'   },
  { key: 'original_amount', label: 'المبلغ الأصلي',  type: 'number' },
  { key: 'paid_amount',     label: 'المدفوع',        type: 'number' },
  { key: 'balance',         label: 'المتبقي',        type: 'number' },
  { key: 'status',          label: 'الحالة',         type: 'string' },
];
function sortValue(row, col) {
  const { key, type } = col;
  if (type === 'date')   return row[key] ? new Date(row[key]).getTime() : 0;
  if (type === 'number') return parseFloat(row[key] || 0);
  return String(row[key] || '');
}

const CUST_COLUMNS = [
  { key: 'customer_id',     label: 'كود العميل',         type: 'string' },
  { key: 'customer_name',   label: 'العميل',             type: 'string' },
  { key: 'region_name_ar',  label: 'المنطقة',            type: 'string' },
  { key: 'total_balance',   label: 'صافي المديونية',      type: 'number' },
  { key: 'oldest_age_days', label: 'عمر أقدم مديونية',    type: 'number' },
  { key: 'newest_age_days', label: 'عمر أقرب مديونية',    type: 'number' },
];

// Same colour bands as the aging pages (≤15 / ≤30 / ≤60 / ≤90 / ≤120 / >120 days).
function AgeBadge({ days }) {
  if (days == null) return <span className="rd-age rd-age--none">—</span>;
  const b = days <= 15 ? 1 : days <= 30 ? 2 : days <= 60 ? 3 : days <= 90 ? 4 : days <= 120 ? 5 : 6;
  return <span className={`rd-age rd-age--b${b}`}>{days} يوم</span>;
}

/* ═══════════════════════════════════════════════════
   MAIN PAGE
   ══════════════════════════════════════════════════ */
export default function RepDebtPage() {
  const { repName } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const decodedName = decodeURIComponent(repName || '');

  const { data, isLoading, isError } = useQuery({
    queryKey: ['rep-debt', decodedName],
    queryFn: () => client.get(`/invoices/rep/${encodeURIComponent(decodedName)}`).then(r => r.data),
    staleTime: 60_000,
  });

  const { data: lastUploads } = useQuery({
    queryKey: ['last-uploads'],
    queryFn: () => client.get('/last-uploads').then(r => r.data),
    staleTime: 60_000,
  });
  const lastUpdateStr = lastUploads?.customer_balance
    ? new Date(lastUploads.customer_balance).toLocaleString('ar-SA-u-nu-latn', {
        year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
      })
    : null;

  const printDate = new Date().toLocaleString('ar-SA-u-nu-latn', {
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  const handlePrint = useCallback(() => {
    const prev = document.title;
    document.title = `مديونية المندوب — ${decodedName} — ${new Date().toLocaleDateString('ar-SA-u-nu-latn', { year: 'numeric', month: 'long', day: 'numeric' })}`;
    window.print();
    window.onafterprint = () => { document.title = prev; window.onafterprint = null; };
  }, [decodedName]);

  const [activeTab, setActiveTab] = useState('invoices'); // invoices | customers

  // ── Exclusion filters (apply to table, print, and Excel export alike) ──
  const [excludeCarrefour, setExcludeCarrefour] = useState(false);
  const [excludeZero, setExcludeZero] = useState(false);

  const [sortCol, setSortCol] = useState(null);
  const [sortDir, setSortDir] = useState('desc');
  const handleSort = useCallback((key) => {
    setSortCol(c => {
      if (c === key) { setSortDir(d => d === 'desc' ? 'asc' : 'desc'); return key; }
      setSortDir('desc');
      return key;
    });
  }, []);

  const [custSortCol, setCustSortCol] = useState('total_balance');
  const [custSortDir, setCustSortDir] = useState('desc');
  const handleCustSort = useCallback((key) => {
    setCustSortCol(c => {
      if (c === key) { setCustSortDir(d => d === 'desc' ? 'asc' : 'desc'); return key; }
      setCustSortDir('desc');
      return key;
    });
  }, []);

  const summary  = data?.summary  || {};
  const rawInvoices = data?.invoices || [];

  // Apply exclusion filters (كارفور / صفري) before sorting so they affect
  // the on-screen table, print, and Excel export consistently.
  const invoices = useMemo(() => {
    let rows = rawInvoices;
    if (excludeCarrefour) rows = rows.filter(inv => !isCarrefour(inv.customer_name));
    if (excludeZero) rows = rows.filter(inv => Number(inv.balance || 0) !== 0);
    return rows;
  }, [rawInvoices, excludeCarrefour, excludeZero]);

  /* Cards above the tabs: the rep's open debt by invoice MONTH and by AGE bucket (same buckets as the
     aging page). Built from the same filtered invoices as the totals, so they follow the exclusions. */
  const AGE_BUCKETS = [
    { key: 'b0',   label: '0 يوم',        test: d => d <= 0 },
    { key: 'b7',   label: '1-7 يوم',      test: d => d >= 1 && d <= 7 },
    { key: 'b15',  label: '8-15 يوم',     test: d => d >= 8 && d <= 15 },
    { key: 'b30',  label: '16-30 يوم',    test: d => d >= 16 && d <= 30 },
    { key: 'b60',  label: '31-60 يوم',    test: d => d >= 31 && d <= 60 },
    { key: 'b90',  label: '61-90 يوم',    test: d => d >= 61 && d <= 90 },
    { key: 'b120', label: '91-120 يوم',   test: d => d >= 91 && d <= 120 },
    { key: 'bmax', label: 'أكثر من 120',  test: d => d > 120 },
  ];
  const debtCards = useMemo(() => {
    const MONTHS_AR = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
    const total = invoices.reduce((t, inv) => t + Number(inv.balance || 0), 0);
    const months = new Map();
    const buckets = AGE_BUCKETS.map(b => ({ ...b, amount: 0, count: 0 }));
    invoices.forEach(inv => {
      const bal = Number(inv.balance || 0);
      const iso = inv.invoice_date ? dayOf(inv.invoice_date).slice(0, 7) : 'none';
      const m = months.get(iso) || { key: iso, amount: 0, count: 0 };
      m.amount += bal; m.count += 1; months.set(iso, m);
      const age = ageDays(inv.invoice_date);
      const b = buckets.find(x => x.test(age == null ? 9999 : age)); // no date → oldest bucket
      b.amount += bal; b.count += 1;
    });
    const monthList = [...months.values()].sort((a, b) => a.key.localeCompare(b.key)).map(m => ({
      ...m, label: m.key === 'none' ? 'بدون تاريخ' : `${MONTHS_AR[Number(m.key.slice(5, 7)) - 1]} ${m.key.slice(0, 4)}`,
    }));
    const pct = x => (total ? (x / total) * 100 : 0);
    monthList.forEach(m => { m.pct = pct(m.amount); });
    buckets.forEach(b => { b.pct = pct(b.amount); });
    return { months: monthList, buckets };
  }, [invoices]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── Daily snapshots: compare the month cards against a saved day (same rule as aging-by-period) ── */
  const [snapBase, setSnapBase] = useState(() => { try { return localStorage.getItem('rd-snap-base') || ''; } catch { return ''; } });
  const [showSnapDays, setShowSnapDays] = useState(false);
  const pickSnapBase = d => { setSnapBase(d); try { localStorage.setItem('rd-snap-base', d); } catch { /* ignore */ } };
  const { data: snapData } = useQuery({
    queryKey: ['rep-debt-snapshots', decodedName, snapBase],
    queryFn: () => client.get(`/invoices/rep/${encodeURIComponent(decodedName)}/snapshots`, { params: snapBase ? { from: snapBase } : {} }).then(r => r.data),
    staleTime: 5 * 60 * 1000,
  });
  const snapDates = snapData?.dates || [];
  const baseDate = snapDates.includes(snapBase) ? snapBase : (snapDates[0] || '');
  const todayIso = new Date().toLocaleDateString('en-CA');
  const snapCmp = useMemo(() => {
    if (!baseDate || !snapData) return null;
    const MONTHS_AR = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];
    const keep = r => (!excludeCarrefour || !isCarrefour(r.customer_name)) && (!excludeZero || Number(r.balance || 0) !== 0);
    const byDay = new Map();   // day → Map(monthKey → amount)
    for (const r of snapData.rows) {
      if (!keep(r)) continue;
      // `yr` rows come from the aging snapshots (older years held only as a year total) → key Y<year>.
      const k = r.yr ? `Y${r.yr}` : (r.invoice_date ? r.invoice_date.slice(0, 7) : 'none');
      const m = byDay.get(r.d) || new Map();
      m.set(k, (m.get(k) || 0) + Number(r.balance || 0));
      byDay.set(r.d, m);
    }
    const base = byDay.get(baseDate) || new Map();
    const sumMap = m => [...(m?.values() || [])].reduce((t, v) => t + v, 0);
    const live = new Map(debtCards.months.map(m => [m.key, m]));
    // Years the base day only knows as a total: their months are compared as one year figure.
    const yearOnly = new Set([...base.keys()].filter(k => k.startsWith('Y')).map(k => k.slice(1)));
    const keys = [...new Set([...live.keys(), ...base.keys()])].filter(k => !k.startsWith('Y')).sort();
    const months = keys.map(k => {
      const lm = live.get(k);
      const amount = lm ? lm.amount : 0;
      const b = base.get(k) || 0;
      const inYearOnly = yearOnly.has(k.slice(0, 4));
      return {
        key: k, amount, count: lm ? lm.count : 0, pct: lm ? lm.pct : 0,
        label: lm ? lm.label : (k === 'none' ? 'بدون تاريخ' : `${MONTHS_AR[Number(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}`),
        diff: inYearOnly ? null : amount - b, diffPct: !inYearOnly && b ? ((amount - b) / Math.abs(b)) * 100 : null,
        yearOnly: inYearOnly,
      };
    }).filter(m => !(m.yearOnly && !live.has(m.key)));
    const years = [...yearOnly].sort().map(y => {
      const lv = debtCards.months.filter(m => m.key.startsWith(y)).reduce((t, m) => t + m.amount, 0);
      const b = base.get(`Y${y}`) || 0;
      return { year: y, live: lv, base: b, diff: lv - b, pct: b ? ((lv - b) / Math.abs(b)) * 100 : null };
    });
    const liveTotal = debtCards.months.reduce((t, m) => t + m.amount, 0);
    const baseTotal = sumMap(base);
    const days = snapDates.filter(d => d >= baseDate);
    if (!days.includes(todayIso)) days.push(todayIso);
    let prev = null;
    const rows = days.map(d => {
      const total = d === todayIso ? liveTotal : sumMap(byDay.get(d));
      const r = { date: d, total, vsBase: total - baseTotal, vsBasePct: baseTotal ? ((total - baseTotal) / Math.abs(baseTotal)) * 100 : null,
                  vsPrev: prev == null ? null : total - prev, vsPrevPct: prev ? ((total - prev) / Math.abs(prev)) * 100 : null };
      prev = total;
      return r;
    }).reverse();
    return { baseDate, months, years, approx: (snapData.approx_dates || []).includes(baseDate), liveTotal, baseTotal, diff: liveTotal - baseTotal,
             pct: baseTotal ? ((liveTotal - baseTotal) / Math.abs(baseTotal)) * 100 : null, rows };
  }, [baseDate, snapData, snapDates, debtCards, excludeCarrefour, excludeZero, todayIso]);
  const snapControls = snapCmp && (
    <>
      <select className="rd-no-print" value={baseDate} onChange={e => pickSnapBase(e.target.value)}>
        {snapDates.map(d => <option key={d} value={d}>{d}</option>)}
      </select>
      <span className="rd-print-only-inline">{baseDate}</span>
      <button type="button" className="rd-snap-days-btn rd-no-print" onClick={() => setShowSnapDays(v => !v)}>
        {showSnapDays ? 'إخفاء التغير اليومي' : 'التغير اليومي'}
      </button>
    </>
  );
  const snapTable = snapCmp && showSnapDays && (
    <table className="rd-snap-table rd-no-print">
      <thead><tr><th>اليوم</th><th>إجمالي المديونية</th><th>التغير عن لقطة {baseDate}</th><th>التغير عن اليوم السابق</th></tr></thead>
      <tbody>
        {snapCmp.rows.map(r => (
          <tr key={r.date}>
            <td>{r.date}{r.date === todayIso ? ' (الآن)' : ''}</td>
            <td className="num">{fmtInt(r.total)}</td>
            <td><SnapDelta diff={r.vsBase} pct={r.vsBasePct} /></td>
            <td>{r.vsPrev == null ? '—' : <SnapDelta diff={r.vsPrev} pct={r.vsPrevPct} />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  /* Per-invoice notes (kind=invoice, keyed by invoice_number). Each customer row expands into its
     unpaid / partially-paid invoices, where a note can be written per invoice. Exports and print
     list a customer's invoices ONLY when they carry a note — otherwise the customer row alone. */
  const openInvByCust = useMemo(() => {
    const m = new Map();
    for (const inv of rawInvoices) {
      if (inv.status !== 'unpaid' && inv.status !== 'partial') continue;
      if (!m.has(inv.customer_id)) m.set(inv.customer_id, []);
      m.get(inv.customer_id).push(inv);
    }
    for (const list of m.values()) list.sort((a, b) => String(a.invoice_date || '').localeCompare(String(b.invoice_date || '')));
    return m;
  }, [rawInvoices]);
  // No ids filter: only noted invoices have rows, and a long id list could exceed IIS's query-string limit.
  const { data: invNotesData } = useQuery({
    queryKey: ['debt-invoice-notes'],
    queryFn: () => client.get('/aging/debt-notes', { params: { kind: 'invoice' } }).then(r => r.data.notes || {}),
    staleTime: 30_000,
  });
  const invNotes = invNotesData || {};
  // «العميل صاحب الدين الفعلي» per invoice (kind=invoice_owner) — same rules as the invoice note
  const { data: invOwnerNotesData } = useQuery({
    queryKey: ['debt-invoice-owner-notes'],
    queryFn: () => client.get('/aging/debt-notes', { params: { kind: 'invoice_owner' } }).then(r => r.data.notes || {}),
    staleTime: 30_000,
  });
  const invOwnerNotes = invOwnerNotesData || {};
  // An invoice counts as "noted" (listed in export/print) when either of its two notes is filled.
  const invHasNote = useCallback(inv => !!(invNotes[inv.invoice_number]?.note || invOwnerNotes[inv.invoice_number]?.note),
    [invNotes, invOwnerNotes]);
  const notedInvoices = useCallback(c => (openInvByCust.get(c.customer_id) || []).filter(invHasNote),
    [openInvByCust, invHasNote]);
  const sortedInvoices = useMemo(() => {
    if (!sortCol) return invoices;
    // Note columns: noted invoices first (desc = newest update first, asc = oldest), un-noted last.
    const noteMap = { inv_note: invNotes, inv_owner_note: invOwnerNotes }[sortCol];
    if (noteMap) {
      const stamp = inv => { const x = noteMap[inv.invoice_number]; return x?.note ? new Date(x.note_updated_at || 0).getTime() || 1 : 0; };
      const dir = sortDir === 'asc' ? 1 : -1;
      return invoices.map(inv => [inv, stamp(inv)]).sort(([, ka], [, kb]) => {
        if (!ka !== !kb) return ka ? -1 : 1;
        return (ka - kb) * dir;
      }).map(([inv]) => inv);
    }
    const col = INV_COLUMNS.find(c => c.key === sortCol);
    if (!col) return invoices;
    const dir = sortDir === 'asc' ? 1 : -1;
    return [...invoices].sort((a, b) => {
      const av = sortValue(a, col);
      const bv = sortValue(b, col);
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv), 'ar') * dir;
    });
  }, [invoices, sortCol, sortDir, invNotes, invOwnerNotes]);

  // True net debt per customer — from the backend's unconditional
  // SUM(balance) grouped by customer (same rule as summary.total_balance),
  // NOT aggregated client-side from the outstanding-only `invoices` list,
  // so these rows always foot exactly to the summary/footer total
  // (unless an exclusion filter is active, in which case the footer is
  // recomputed from the filtered rows — see filteredCustSummary below).
  const rawCustomerRows = data?.customers_net || [];
  /* Debt notes — the SAME notes (and history) as the debt-by-period page: one debt_notes table,
     so a note saved here shows there and vice-versa. Everyone sees them; editing needs full
     access on the debt-by-period page (same rule as there). */
  const queryClient = useQueryClient();
  const { perms } = usePermissions();
  const canEditNotes = !!user && (['super_admin', 'it_admin'].includes(user.role)
    || (perms?.aging_by_period?.[user.role] ?? 0) >= 2);
  const [noteCustomer, setNoteCustomer] = useState(null);

  const customerRows = useMemo(() => {
    let rows = rawCustomerRows;
    if (excludeCarrefour) rows = rows.filter(c => !isCarrefour(c.customer_name));
    if (excludeZero) rows = rows.filter(c => Number(c.total_balance || 0) !== 0);
    return rows;
  }, [rawCustomerRows, excludeCarrefour, excludeZero]);

  const noteIds = useMemo(() => customerRows.map(c => c.customer_id).filter(Boolean).sort().join(','), [customerRows]);
  const { data: notesData } = useQuery({
    queryKey: ['debt-notes', noteIds],
    queryFn: () => client.get('/aging/debt-notes', { params: { ids: noteIds } }).then(r => r.data.notes || {}),
    enabled: !!noteIds,
    staleTime: 30_000,
  });
  const notes = notesData || {};
  // «العميل صاحب الدين الفعلي» — second note kind, own tables + history (kind=owner)
  const { data: ownerNotesData } = useQuery({
    queryKey: ['debt-owner-notes', noteIds],
    queryFn: () => client.get('/aging/debt-notes', { params: { ids: noteIds, kind: 'owner' } }).then(r => r.data.notes || {}),
    enabled: !!noteIds,
    staleTime: 30_000,
  });
  const ownerNotes = ownerNotesData || {};

  const [expandedCust, setExpandedCust] = useState(() => new Set());
  const toggleCust = id => setExpandedCust(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  // Export / print follow what's open: an expanded customer brings ALL its open invoices,
  // a collapsed one only its noted invoices (none → the customer total row alone).
  const exportInvoices = useCallback(c => (expandedCust.has(c.customer_id)
    ? (openInvByCust.get(c.customer_id) || [])
    : notedInvoices(c)), [expandedCust, openInvByCust, notedInvoices]);

  const printPagesRef = useRef(null);
  const [printPageSizes, setPrintPageSizes] = useState(null);

  const sortedCustomers = useMemo(() => {
    if (!custSortCol) return customerRows;
    // Note columns sort by the latest update among the customer's note AND its invoices' notes of
    // the same kind: noted customers first (desc = newest first, asc = oldest first), un-noted always last.
    const NOTE_SORT = {
      note:       [notes,      invNotes],
      owner_note: [ownerNotes, invOwnerNotes],
    }[custSortCol];
    if (NOTE_SORT) {
      const [custMap, invMap] = NOTE_SORT;
      const stamp = x => (x?.note ? new Date(x.note_updated_at || 0).getTime() || 1 : 0);
      const key = c => Math.max(stamp(custMap[c.customer_id]),
        ...(openInvByCust.get(c.customer_id) || []).map(inv => stamp(invMap[inv.invoice_number])));
      const dir = custSortDir === 'asc' ? 1 : -1;
      return customerRows.map(c => [c, key(c)]).sort(([, ka], [, kb]) => {
        if (!ka !== !kb) return ka ? -1 : 1;
        return (ka - kb) * dir;
      }).map(([c]) => c);
    }
    const col = CUST_COLUMNS.find(c => c.key === custSortCol);
    if (!col) return customerRows;
    const dir = custSortDir === 'asc' ? 1 : -1;
    return [...customerRows].sort((a, b) => {
      const av = sortValue(a, col);
      const bv = sortValue(b, col);
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return String(av).localeCompare(String(bv), 'ar') * dir;
    });
  }, [customerRows, custSortCol, custSortDir, notes, ownerNotes, invNotes, invOwnerNotes, openInvByCust]);

  // Printed rows: each customer, followed by its noted invoices (highlighted sub-rows).
  const printItems = useMemo(() => sortedCustomers.flatMap(c => [
    { t: 'c', c },
    ...exportInvoices(c).map(inv => ({ t: 'i', c, inv })),
  ]), [sortedCustomers, exportInvoices]);
  // Rows grouped into printed pages (one chunk = one A4 page). Until measured — or when the row
  // count changed since — everything sits in a single chunk, which is what gets measured.
  const printChunks = useMemo(() => {
    const sizes = printPageSizes;
    if (!sizes || sizes.reduce((a, b) => a + b, 0) !== printItems.length) return [printItems];
    const out = []; let i = 0;
    for (const n of sizes) { out.push(printItems.slice(i, i + n)); i += n; }
    return out;
  }, [printPageSizes, printItems]);
  const remeasurePrint = useCallback(() => {
    const sizes = measurePrintPages(printPagesRef.current);
    if (sizes) setPrintPageSizes(prev => (prev && prev.join() === sizes.join() ? prev : sizes));
  }, []);
  useLayoutEffect(() => { if (activeTab === 'customers') remeasurePrint(); },
    [activeTab, printItems, debtCards, snapCmp, notes, ownerNotes, invNotes, invOwnerNotes, remeasurePrint]);
  useEffect(() => {
    // Ctrl+P / the print button: re-measure synchronously (fonts may have loaded since).
    const onBefore = () => flushSync(remeasurePrint);
    window.addEventListener('beforeprint', onBefore);
    return () => window.removeEventListener('beforeprint', onBefore);
  }, [remeasurePrint]);

  // Footer/summary totals: use the server-computed unconditional summary
  // when no filter is active (so it always matches the backend's rule
  // exactly); recompute from the filtered rows when a filter is on, so
  // the printed/exported total always matches what's actually shown.
  const filtersActive = excludeCarrefour || excludeZero;
  const custSummary = useMemo(() => {
    if (!filtersActive) return summary;
    return {
      total_amount:  sortedCustomers.reduce((s, c) => s + Number(c.total_amount  || 0), 0),
      total_paid:    sortedCustomers.reduce((s, c) => s + Number(c.total_paid    || 0), 0),
      total_balance: sortedCustomers.reduce((s, c) => s + Number(c.total_balance || 0), 0),
    };
  }, [filtersActive, summary, sortedCustomers]);
  const invSummary = useMemo(() => {
    if (!filtersActive) return summary;
    return {
      total_amount:  sortedInvoices.reduce((s, inv) => s + Number(inv.original_amount || 0), 0),
      total_paid:    sortedInvoices.reduce((s, inv) => s + Number(inv.paid_amount     || 0), 0),
      total_balance: sortedInvoices.reduce((s, inv) => s + Number(inv.balance         || 0), 0),
    };
  }, [filtersActive, summary, sortedInvoices]);

  const routeInfo = useMemo(() => {
    if (!invoices.length) return null;
    const sortRoutes = (routes) => [...routes].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

    const byRegion = new Map();
    const allRoutes = new Set();
    invoices.forEach(inv => {
      const region = inv.region_name_ar || 'غير محدد';
      if (!byRegion.has(region)) byRegion.set(region, new Set());
      if (inv.route_id != null && inv.route_id !== '') {
        byRegion.get(region).add(String(inv.route_id));
        allRoutes.add(String(inv.route_id));
      }
    });

    return {
      routeIds: sortRoutes(allRoutes),
      multiRegion: byRegion.size > 1,
      byRegion: [...byRegion.entries()].map(([region, routes]) => ({
        region,
        routes: sortRoutes(routes),
      })),
    };
  }, [invoices]);

  const handleExportExcel = useCallback(() => {
    const dateSuffix = new Date().toISOString().slice(0, 10);
    let header, rows, sheetName, fileTag;

    if (activeTab === 'customers') {
      // Invoice columns appear only when some invoice carries a note; such invoices follow their
      // customer as "↳" rows (balance column left blank there so the column still foots).
      const withInv = sortedCustomers.some(c => exportInvoices(c).length);
      const invHead = withInv ? ['رقم الفاتورة', 'تاريخ الفاتورة', 'عمر الفاتورة (يوم)', 'متبقي الفاتورة', 'حالة الفاتورة', 'ملاحظة الفاتورة', 'العميل صاحب الدين الفعلي (الفاتورة)'] : [];
      const blankInv = invHead.map(() => '');
      header = ['كود العميل', 'العميل', 'المنطقة', 'صافي المديونية', 'عمر أقدم مديونية (يوم)', 'عمر أقرب مديونية (يوم)', 'ملاحظات', 'العميل صاحب الدين الفعلي', ...invHead];
      rows = sortedCustomers.flatMap(c => [
        [
          c.customer_id || '',
          c.customer_name,
          c.region_name_ar || '—',
          Number(c.total_balance || 0),
          c.oldest_age_days ?? '',
          c.newest_age_days ?? '',
          notes[c.customer_id]?.note || '',
          ownerNotes[c.customer_id]?.note || '',
          ...blankInv,
        ],
        ...exportInvoices(c).map(inv => [
          c.customer_id || '', `↳ ${c.customer_name}`, '', '', '', '', '', '',
          inv.invoice_number, fmtDate(inv.invoice_date), ageDays(inv.invoice_date) ?? '',
          Number(inv.balance || 0), (STATUS_MAP[inv.status]?.[0]) || inv.status || '—',
          invNotes[inv.invoice_number]?.note || '',
          invOwnerNotes[inv.invoice_number]?.note || '',
        ]),
      ]);
      rows.push([
        `الإجمالي (${sortedCustomers.length} عميل)`, '', '',
        Number(custSummary.total_balance || 0),
        '', '', '', '', ...blankInv,
      ]);
      sheetName = 'صافي مديونية العملاء';
      fileTag = 'صافي_مديونية_العملاء';
    } else {
      header = ['رقم الفاتورة', 'كود العميل', 'العميل', 'المنطقة', 'التاريخ', 'المبلغ الأصلي', 'المدفوع', 'المتبقي', 'الحالة', 'ملاحظة الفاتورة', 'العميل صاحب الدين الفعلي'];
      rows = sortedInvoices.map(inv => [
        inv.invoice_number,
        inv.customer_id || '',
        inv.customer_name,
        inv.region_name_ar || '—',
        fmtDate(inv.invoice_date),
        Number(inv.original_amount || 0),
        Number(inv.paid_amount || 0),
        Number(inv.balance || 0),
        (STATUS_MAP[inv.status]?.[0]) || inv.status || '—',
        invNotes[inv.invoice_number]?.note || '',
        invOwnerNotes[inv.invoice_number]?.note || '',
      ]);
      rows.push([
        `الإجمالي (${sortedInvoices.length} فاتورة)`, '', '', '', '',
        Number(invSummary.total_amount || 0),
        Number(invSummary.total_paid || 0),
        Number(invSummary.total_balance || 0),
        '', '', '',
      ]);
      sheetName = 'مديونية المندوب';
      fileTag = 'مديونية_المندوب';
    }

    const ws = XLSX.utils.aoa_to_sheet([header, ...rows]);
    ws['!cols'] = header.map((_, i) => ({ wch: i === 1 ? 26 : 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, `${fileTag}_${decodedName}_${dateSuffix}.xlsx`);
  }, [activeTab, sortedInvoices, sortedCustomers, custSummary, invSummary, decodedName, notes, ownerNotes, exportInvoices, invNotes, invOwnerNotes]);

  return (
    <div className="rd-page">

      {/* ── Print-only header (hidden on screen) ── */}
      <div className="rd-print-header">
        <img src="/Logo.png" alt="طرية" className="rd-print-logo" />
        <div className="rd-print-titles">
          <div className="rd-print-title">مديونية المندوب — {decodedName}</div>
          <div className="rd-print-date">تاريخ الطباعة: {printDate}</div>
          {lastUpdateStr && (
            <div className="rd-print-update">آخر تحديث لرفع أرصدة بيانات العملاء والمديونية: {lastUpdateStr}</div>
          )}
        </div>
        {routeInfo && routeInfo.routeIds.length > 0 && (
          <div className="rd-print-routes">
            <div className="rd-print-routes-label">
              {routeInfo.multiRegion ? 'مناطق وخطوط السير' : 'خط السير'}
            </div>
            {routeInfo.multiRegion ? (
              routeInfo.byRegion.map(r => (
                <div key={r.region} className="rd-print-routes-row">
                  <strong>{r.region}</strong>: {r.routes.length ? r.routes.join('، ') : '—'}
                </div>
              ))
            ) : (
              <div className="rd-print-routes-row">{routeInfo.routeIds.join('، ')}</div>
            )}
          </div>
        )}
      </div>

      {/* ── Screen header ── */}
      <div className="rd-header rd-no-print">
        <button className="rd-back-btn" onClick={() => navigate(-1)}>
          <ArrowRight size={15} /> رجوع
        </button>
        <div className="rd-header-titles">
          <h1 className="rd-title">مديونية المندوب</h1>
          <p className="rd-subtitle">{decodedName}</p>
          {lastUpdateStr && (
            <p className="rd-update-note">آخر تحديث لرفع أرصدة بيانات العملاء والمديونية: {lastUpdateStr}</p>
          )}
        </div>
        {routeInfo && routeInfo.routeIds.length > 0 && (
          <div className="rd-header-routes">
            <div className="rd-header-routes-label">
              {routeInfo.multiRegion ? 'مناطق وخطوط السير' : 'خط السير'}
            </div>
            {routeInfo.multiRegion ? (
              routeInfo.byRegion.map(r => (
                <div key={r.region} className="rd-header-routes-row">
                  <strong>{r.region}</strong>: {r.routes.length ? r.routes.join('، ') : '—'}
                </div>
              ))
            ) : (
              <div className="rd-header-routes-row">{routeInfo.routeIds.join('، ')}</div>
            )}
          </div>
        )}
        <button className="rd-excel-btn" onClick={handleExportExcel}>
          <FileSpreadsheet size={14} /> تصدير Excel
        </button>
        <button className="rd-print-btn" onClick={handlePrint}>
          <Printer size={14} /> PDF / طباعة
        </button>
      </div>

      {isLoading ? (
        <div className="rd-loading">جارٍ التحميل…</div>
      ) : isError ? (
        <div className="rd-error">تعذّر تحميل بيانات المندوب</div>
      ) : (
        <>
          {/* ── KPI cards ── */}
          <div className="rd-kpis">
            <div className="rd-kpi rd-kpi--danger">
              <div className="rd-kpi-icon"><AlertCircle size={20} /></div>
              <div className="rd-kpi-body">
                <div className="rd-kpi-val">
                  {fmtInt((activeTab === 'customers' ? custSummary : invSummary).total_balance)} <span className="rd-kpi-unit">ر.س</span>
                </div>
                <div className="rd-kpi-lbl">صافي المديونية{filtersActive ? ' (بعد الاستبعاد)' : ' الإجمالية'}</div>
              </div>
            </div>
            <div className="rd-kpi">
              <div className="rd-kpi-icon"><FileText size={20} /></div>
              <div className="rd-kpi-body">
                <div className="rd-kpi-val">{fmtInt(filtersActive ? sortedInvoices.length : summary.invoice_count)}</div>
                <div className="rd-kpi-lbl">إجمالي الفواتير غير المسددة بالكامل</div>
              </div>
            </div>
            <div className="rd-kpi">
              <div className="rd-kpi-icon"><Layers size={20} /></div>
              <div className="rd-kpi-body">
                <div className="rd-kpi-val">{fmtInt(summary.unpaid_count)}</div>
                <div className="rd-kpi-lbl">فواتير غير مسددة</div>
              </div>
            </div>
            <div className="rd-kpi">
              <div className="rd-kpi-icon"><Layers size={20} /></div>
              <div className="rd-kpi-body">
                <div className="rd-kpi-val">{fmtInt(summary.partial_count)}</div>
                <div className="rd-kpi-lbl">فواتير مسددة جزئياً</div>
              </div>
            </div>
          </div>

          {/* ── Debt by invoice month + by age bucket ──
               Printed as-is on the invoices tab; on the customers tab the paginated print copy
               carries its own copy (measured), so this one is hidden there. */}
          {invoices.length > 0 && (
            <DebtCards cards={debtCards} className={activeTab === 'customers' ? 'rd-no-print' : ''}
              cmp={snapCmp} snapControls={snapControls} snapTable={snapTable} />
          )}

          {/* ── Tabs ── */}
          <div className="rd-tabs rd-no-print">
            <button
              className={`rd-tab${activeTab === 'invoices' ? ' rd-tab--active' : ''}`}
              onClick={() => setActiveTab('invoices')}
            >
              الفواتير
            </button>
            <button
              className={`rd-tab${activeTab === 'customers' ? ' rd-tab--active' : ''}`}
              onClick={() => setActiveTab('customers')}
            >
              صافي مديونية العملاء
            </button>
          </div>

          {/* ── Exclusion filters (affect table + print + Excel export) ── */}
          <div className="rd-filters rd-no-print">
            <button
              className={`rd-filter-btn${excludeCarrefour ? ' rd-filter-btn--active' : ''}`}
              onClick={() => setExcludeCarrefour(v => !v)}
              title="استبعاد عميل كارفور من الطباعة والتصدير والعرض"
            >
              <Ban size={13} /> استبعاد كارفور
            </button>
            <button
              className={`rd-filter-btn${excludeZero ? ' rd-filter-btn--active' : ''}`}
              onClick={() => setExcludeZero(v => !v)}
              title="استبعاد الصفوف بصافي مديونية = 0"
            >
              <EyeOff size={13} /> استبعاد القيم صفر
            </button>
            {activeTab === 'customers' && (() => {
              const withInv = sortedCustomers.filter(c => (openInvByCust.get(c.customer_id) || []).length);
              const allOpen = withInv.length > 0 && withInv.every(c => expandedCust.has(c.customer_id));
              return (
                <button
                  className={`rd-filter-btn${allOpen ? ' rd-filter-btn--active' : ''}`}
                  disabled={!withInv.length}
                  onClick={() => setExpandedCust(allOpen ? new Set() : new Set(withInv.map(c => c.customer_id)))}
                  title="المفتوح يُصدَّر ويُطبع مع كل فواتيره — المضموم يُصدَّر بإجمالي العميل فقط (مع الفواتير المعلّق عليها)"
                >
                  {allOpen ? '▴ ضم الكل' : '▾ فتح الكل'}
                </button>
              );
            })()}
          </div>

          {activeTab === 'invoices' ? (
            /* ── Invoice table ── */
            <div className="rd-table-wrap">
              <table className="rd-table rd-table--inv">
                <thead>
                  <tr>
                    {INV_COLUMNS.map(col => (
                      <th
                        key={col.key}
                        className={`rd-th${sortCol === col.key ? ' rd-th--sorted' : ''}`}
                        onClick={() => handleSort(col.key)}
                      >
                        {col.label}
                        <span className="rd-sort">
                          {sortCol === col.key ? (sortDir === 'desc' ? ' ▼' : ' ▲') : ' ⇅'}
                        </span>
                      </th>
                    ))}
                    {/* Same per-invoice notes as the customers tab drop-down (kind=invoice / invoice_owner) */}
                    {[['inv_note', 'ملاحظة الفاتورة', ' rd-th--note-main'], ['inv_owner_note', 'العميل صاحب الدين الفعلي', '']].map(([key, label, extra]) => (
                      <th
                        key={key}
                        className={`rd-th rd-th--note rd-th--note-sort${extra}${sortCol === key ? ' rd-th--sorted' : ''}`}
                        title="ترتيب: الفواتير التي عليها ملاحظات أولاً (الأحدث تعديلاً، أو الأقدم عند الضغط مرة أخرى)"
                        onClick={() => handleSort(key)}
                      >
                        {label}
                        <span className="rd-sort">
                          {sortCol === key ? (sortDir === 'desc' ? ' ▼' : ' ▲') : ' ⇅'}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sortedInvoices.length === 0 ? (
                    <tr><td colSpan={11} className="rd-empty">لا توجد فواتير غير مسددة لهذا المندوب</td></tr>
                  ) : (
                    sortedInvoices.map(inv => (
                      <tr key={inv.id} className={rowClass(inv)}>
                        <td className="rd-td-num">{inv.invoice_number}</td>
                        <td className="rd-td-num">{inv.customer_id || '—'}</td>
                        <td className="rd-td-name">{inv.customer_name}</td>
                        <td>{inv.region_name_ar || '—'}</td>
                        <td className="rd-td-num">{fmtDate(inv.invoice_date)}</td>
                        <td className="rd-td-num">{fmt(inv.original_amount)}</td>
                        <td className="rd-td-num">{fmt(inv.paid_amount)}</td>
                        <td className="rd-td-num rd-td-balance">{fmt(inv.balance)}</td>
                        <td><StatusBadge status={inv.status} /></td>
                        {[['invoice', invNotes, 'ملاحظة', ' rd-td-note--main'], ['invoice_owner', invOwnerNotes, 'بيانات', '']].map(([kind, map, addLabel, extra]) => {
                          const x = map[inv.invoice_number];
                          return (
                            <td key={kind} className={`rd-td-note${extra}`}>
                              <DebtNoteCell
                                note={x?.note}
                                updatedAt={x?.note_updated_at}
                                updatedBy={x?.note_updated_by}
                                canEdit={canEditNotes}
                                addLabel={addLabel}
                                onOpen={() => setNoteCustomer({ kind, customer_id: inv.invoice_number, customer_name: inv.customer_name, note: x?.note || '' })}
                              />
                            </td>
                          );
                        })}
                      </tr>
                    ))
                  )}
                </tbody>
                {invoices.length > 0 && (
                  <tfoot>
                    <tr>
                      <td colSpan={5} className="rd-tf-lbl">الإجمالي ({invoices.length} فاتورة)</td>
                      <td className="rd-td-num">{fmt(invSummary.total_amount)}</td>
                      <td className="rd-td-num">{fmt(invSummary.total_paid)}</td>
                      <td className="rd-td-num rd-td-balance">{fmt(invSummary.total_balance)}</td>
                      <td></td>
                      <td></td>
                      <td></td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          ) : (
            /* ── Per-customer net debt table ── */
            <>
            <div className="rd-table-wrap rd-cust-screen">
              <table className="rd-table rd-table--cust">
                <thead>
                  <tr>
                    {CUST_COLUMNS.map(col => (
                      <th
                        key={col.key}
                        className={`rd-th${custSortCol === col.key ? ' rd-th--sorted' : ''}`}
                        onClick={() => handleCustSort(col.key)}
                      >
                        {col.label}
                        <span className="rd-sort">
                          {custSortCol === col.key ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ' ⇅'}
                        </span>
                      </th>
                    ))}
                    {[['note', 'ملاحظات', ' rd-th--note-main'], ['owner_note', 'العميل صاحب الدين الفعلي', '']].map(([key, label, extra]) => (
                      <th
                        key={key}
                        className={`rd-th rd-th--note rd-th--note-sort${extra}${custSortCol === key ? ' rd-th--sorted' : ''}`}
                        title="ترتيب: العملاء الذين لديهم ملاحظات أولاً (الأحدث تعديلاً، أو الأقدم عند الضغط مرة أخرى)"
                        onClick={() => handleCustSort(key)}
                      >
                        {label}
                        <span className="rd-sort">
                          {custSortCol === key ? (custSortDir === 'desc' ? ' ▼' : ' ▲') : ' ⇅'}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {sortedCustomers.length === 0 ? (
                    <tr><td colSpan={8} className="rd-empty">لا توجد فواتير غير مسددة لهذا المندوب</td></tr>
                  ) : (
                    sortedCustomers.map(c => {
                      const openInv = openInvByCust.get(c.customer_id) || [];
                      const notedCount = notedInvoices(c).length;
                      const open = expandedCust.has(c.customer_id);
                      return (
                      <React.Fragment key={c.customer_id || c.customer_name}>
                      <tr className={open ? 'rd-row-open' : ''}>
                        <td className="rd-td-code">
                          {openInv.length > 0 ? (
                            <button type="button" className={`rd-inv-toggle${open ? ' rd-inv-toggle--open' : ''}`}
                              title={open ? 'إخفاء الفواتير' : 'عرض الفواتير غير المسددة / المسددة جزئياً'}
                              onClick={() => toggleCust(c.customer_id)}>
                              <span className="rd-inv-caret">{open ? '▾' : '◂'}</span>{c.customer_id}
                            </button>
                          ) : (c.customer_id || '—')}
                          {openInv.length > 0 && (
                            <div className="rd-inv-meta">
                              {openInv.length} فاتورة{notedCount > 0 && <span className="rd-inv-noted-chip" title="فواتير عليها ملاحظات">📝 {notedCount}</span>}
                            </div>
                          )}
                        </td>
                        <td className="rd-td-name">{c.customer_name}</td>
                        <td>{c.region_name_ar || '—'}</td>
                        <td className="rd-td-num rd-td-balance">{fmt(c.total_balance)}</td>
                        <td className="rd-td-age"><AgeBadge days={c.oldest_age_days} /></td>
                        <td className="rd-td-age"><AgeBadge days={c.newest_age_days} /></td>
                        <td className="rd-td-note rd-td-note--main">
                          {c.customer_id && (
                            <DebtNoteCell
                              note={notes[c.customer_id]?.note}
                              updatedAt={notes[c.customer_id]?.note_updated_at}
                              updatedBy={notes[c.customer_id]?.note_updated_by}
                              canEdit={canEditNotes}
                              onOpen={() => setNoteCustomer({ kind: 'debt', customer_id: c.customer_id, customer_name: c.customer_name, note: notes[c.customer_id]?.note || '' })}
                            />
                          )}
                        </td>
                        <td className="rd-td-note">
                          {c.customer_id && (
                            <DebtNoteCell
                              note={ownerNotes[c.customer_id]?.note}
                              updatedAt={ownerNotes[c.customer_id]?.note_updated_at}
                              updatedBy={ownerNotes[c.customer_id]?.note_updated_by}
                              canEdit={canEditNotes}
                              addLabel="بيانات"
                              onOpen={() => setNoteCustomer({ kind: 'owner', customer_id: c.customer_id, customer_name: c.customer_name, note: ownerNotes[c.customer_id]?.note || '' })}
                            />
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="rd-inv-detail">
                          <td colSpan={8}>
                            <table className="rd-inv-table">
                              <thead>
                                <tr>
                                  <th>رقم الفاتورة</th><th>التاريخ</th><th>العمر</th><th>المبلغ الأصلي</th>
                                  <th>المدفوع</th><th>المتبقي</th><th>الحالة</th><th>ملاحظة الفاتورة</th><th>العميل صاحب الدين الفعلي</th>
                                </tr>
                              </thead>
                              <tbody>
                                {openInv.map(inv => {
                                  const n = invNotes[inv.invoice_number], o = invOwnerNotes[inv.invoice_number];
                                  return (
                                    <tr key={inv.invoice_number} className={invHasNote(inv) ? 'rd-inv-row--noted' : ''}>
                                      <td className="rd-td-code">{inv.invoice_number}</td>
                                      <td>{fmtDate(inv.invoice_date)}</td>
                                      <td className="rd-td-age"><AgeBadge days={ageDays(inv.invoice_date)} /></td>
                                      <td className="rd-td-num">{fmt(inv.original_amount)}</td>
                                      <td className="rd-td-num">{fmt(inv.paid_amount)}</td>
                                      <td className="rd-td-num rd-td-balance">{fmt(inv.balance)}</td>
                                      <td><StatusBadge status={inv.status} /></td>
                                      <td className="rd-td-note rd-inv-note">
                                        <DebtNoteCell
                                          note={n?.note}
                                          updatedAt={n?.note_updated_at}
                                          updatedBy={n?.note_updated_by}
                                          canEdit={canEditNotes}
                                          onOpen={() => setNoteCustomer({ kind: 'invoice', customer_id: inv.invoice_number, customer_name: c.customer_name, note: n?.note || '' })}
                                        />
                                      </td>
                                      <td className="rd-td-note rd-inv-note rd-inv-note--owner">
                                        <DebtNoteCell
                                          note={o?.note}
                                          updatedAt={o?.note_updated_at}
                                          updatedBy={o?.note_updated_by}
                                          canEdit={canEditNotes}
                                          addLabel="بيانات"
                                          onOpen={() => setNoteCustomer({ kind: 'invoice_owner', customer_id: inv.invoice_number, customer_name: c.customer_name, note: o?.note || '' })}
                                        />
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      )}
                      </React.Fragment>
                      );
                    })
                  )}
                </tbody>
                {customerRows.length > 0 && (
                  <tfoot>
                    <tr>
                      <td colSpan={3} className="rd-tf-lbl">الإجمالي ({customerRows.length} عميل)</td>
                      <td className="rd-td-num rd-td-balance">{fmt(custSummary.total_balance)}</td>
                      <td />
                      <td />
                      <td />
                      <td />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>

            {/* ── Print-only: same rows split into A4 pages, each with its own total ── */}
            <div className="rd-print-pages" aria-hidden="true">
              <div className="rd-print-pages-inner" ref={printPagesRef}>
                {invoices.length > 0 && <DebtCards cards={debtCards} className="rd-debt-cards--print" pfirst cmp={snapCmp} />}
                {printChunks.map((chunk, pi) => {
                  const last = pi === printChunks.length - 1;
                  const custs = chunk.filter(x => x.t === 'c');
                  const pageTotal = custs.reduce((s, x) => s + Number(x.c.total_balance || 0), 0);
                  return (
                    <table key={pi} className={`rd-ptable${last ? '' : ' rd-ptable--break'}`}>
                      <colgroup>
                        <col style={{ width: 70 }} /><col style={{ width: 165 }} /><col style={{ width: 62 }} />
                        <col style={{ width: 92 }} /><col style={{ width: 70 }} /><col style={{ width: 70 }} />
                        <col /><col style={{ width: 185 }} />
                      </colgroup>
                      <thead>
                        <tr>
                          {CUST_COLUMNS.map(col => <th key={col.key}>{col.label}</th>)}
                          <th>ملاحظات</th>
                          <th>العميل صاحب الدين الفعلي</th>
                        </tr>
                      </thead>
                      <tbody>
                        {chunk.map(item => {
                          const c = item.c;
                          if (item.t === 'i') {
                            const inv = item.inv;
                            return (
                              <tr key={`i-${inv.invoice_number}`} data-prow="" className="rd-p-inv">
                                <td />
                                <td colSpan={5}>
                                  ↳ فاتورة <b>{inv.invoice_number}</b> · {fmtDate(inv.invoice_date)} · {ageDays(inv.invoice_date) ?? '—'} يوم
                                  {' '}· المتبقي <b className="rd-p-bal">{fmt(inv.balance)}</b>
                                  {' '}· {(STATUS_MAP[inv.status]?.[0]) || inv.status}
                                </td>
                                {/* invoice note under «ملاحظات», invoice owner under «العميل صاحب الدين الفعلي» */}
                                {[invNotes[inv.invoice_number], invOwnerNotes[inv.invoice_number]].map((x, k) => (
                                  <td key={k} className="rd-p-note">
                                    {x?.note && <>
                                      <div className="rd-p-note-text">{x.note}</div>
                                      <div className="rd-p-note-meta">{x.note_updated_by || '—'} · {fmtNoteStamp(x.note_updated_at)}</div>
                                    </>}
                                  </td>
                                ))}
                              </tr>
                            );
                          }
                          const n = notes[c.customer_id], o = ownerNotes[c.customer_id];
                          return (
                            <tr key={c.customer_id || c.customer_name} data-prow="">
                              <td className="rd-p-code">{c.customer_id || '—'}</td>
                              <td className="rd-p-name">{c.customer_name}</td>
                              <td>{c.region_name_ar || '—'}</td>
                              <td className="rd-p-num rd-p-bal">{fmt(c.total_balance)}</td>
                              <td className="rd-p-age"><AgeBadge days={c.oldest_age_days} /></td>
                              <td className="rd-p-age"><AgeBadge days={c.newest_age_days} /></td>
                              {[n, o].map((x, k) => (
                                <td key={k} className="rd-p-note">
                                  {x?.note && <>
                                    <div className="rd-p-note-text">{x.note}</div>
                                    <div className="rd-p-note-meta">{x.note_updated_by || '—'} · {fmtNoteStamp(x.note_updated_at)}</div>
                                  </>}
                                </td>
                              ))}
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        {printChunks.length > 1 && (
                          <tr className="rd-p-pagetotal">
                            <td colSpan={3}>إجمالي الصفحة {pi + 1} من {printChunks.length} ({custs.length} عميل)</td>
                            <td className="rd-p-num rd-p-bal">{fmt(pageTotal)}</td>
                            <td colSpan={4} />
                          </tr>
                        )}
                        {last && (
                          <tr className="rd-p-grand">
                            <td colSpan={3}>الإجمالي العام ({sortedCustomers.length} عميل)</td>
                            <td className="rd-p-num rd-p-bal">{fmt(custSummary.total_balance)}</td>
                            <td colSpan={4} />
                          </tr>
                        )}
                      </tfoot>
                    </table>
                  );
                })}
              </div>
            </div>
            </>
          )}

          {/* ── Print-only footer note + signature ── */}
          <div className="rd-print-footer">
            <p className="rd-print-note">
              رصيد المندوب بتاريخ الطباعة هو <strong>{fmt((activeTab === 'customers' ? custSummary : invSummary).total_balance)} ر.س</strong>
              {filtersActive && <> (بعد استبعاد {[excludeCarrefour && 'كارفور', excludeZero && 'القيم الصفرية'].filter(Boolean).join(' و')})</>}
            </p>
            <p className="rd-print-meta">
              تمت الطباعة بواسطة: <strong>{user?.name || '—'}</strong> — تاريخ الطباعة: <strong>{printDate}</strong>
            </p>
            {/* Approvals: sales (rep → supervisor → region manager) and accounts (accounts → CFO) */}
            <div className="rd-print-signatures">
              {[
                ['اعتماد المبيعات', ['المندوب', 'المشرف - المدير المباشر', 'مدير المنطقة'], 3],
                ['اعتماد الحسابات', ['الحسابات', 'المدير المالي'], 2],
              ].map(([title, roles, grow]) => (
                <div key={title} className="rd-print-sig-group" style={{ flexGrow: grow }}>
                  <div className="rd-print-sig-group-title">{title}</div>
                  <div className="rd-print-sig-row">
                    {roles.map(r => (
                      <div key={r} className="rd-print-signature">
                        <span className="rd-print-signature-label">{r}</span>
                        <div className="rd-print-signature-box"></div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <div className="rd-print-other-notes">
              <span className="rd-print-signature-label">ملاحظات أخرى</span>
              <div className="rd-print-other-notes-box"></div>
            </div>
          </div>
        </>
      )}

      {noteCustomer && (
        <DebtNoteModal
          customer={noteCustomer}
          kind={noteCustomer.kind}
          canEdit={canEditNotes}
          isAdmin={!!user && ['super_admin', 'it_admin'].includes(user.role)}
          onClose={() => setNoteCustomer(null)}
          onSaved={res => {
            const kind = noteCustomer.kind;
            const cacheKey = kind === 'invoice' ? ['debt-invoice-notes']
              : kind === 'invoice_owner' ? ['debt-invoice-owner-notes']
              : [kind === 'owner' ? 'debt-owner-notes' : 'debt-notes', noteIds];
            queryClient.setQueryData(cacheKey, old => {
              const next = { ...(old || {}) };
              if (res.note) next[res.customer_id] = { note: res.note, note_updated_at: res.note_updated_at, note_updated_by: res.note_updated_by };
              else delete next[res.customer_id];
              return next;
            });
            if (kind === 'debt') queryClient.invalidateQueries({ queryKey: ['aging-by-period'] });   // same notes on that page
            setNoteCustomer(cur => cur && ({ ...cur, note: res.note || '' }));
          }}
        />
      )}
    </div>
  );
}
