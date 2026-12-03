import React, { useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createPortal } from 'react-dom';
import * as XLSX from 'xlsx';
import {
  RefreshCw, ChevronDown, ChevronLeft, Printer,
  TrendingUp, Users, MapPin, Package, RotateCcw, Award, FileText,
  EyeOff, BarChart2, CalendarDays, Calendar, Table2,
  SlidersHorizontal, Check, X, FileDown, DollarSign, ShieldAlert, Wallet, Maximize2, Minimize2,
} from 'lucide-react';
import client from '../api/client';
import { useAuth } from '../context/AuthContext';
import './SalesReportPage.css';

const ADMIN_ROLES        = ['super_admin', 'it_admin'];
const FULL_VIEW_ROLES    = ['super_admin', 'it_admin', 'sales_manager', 'top_management'];
const TYPE_FILTER_KEY    = 'sales_report_item_types';
const REGION_FILTER_KEY  = 'sales_report_regions';

/* ── Constants ───────────────────────────────────────────────── */
const WAREHOUSE_NAME = 'مخزن دجاج حي';

const MONTH_NAMES = {
  1:'يناير',2:'فبراير',3:'مارس',4:'أبريل',5:'مايو',6:'يونيو',
  7:'يوليو',8:'أغسطس',9:'سبتمبر',10:'أكتوبر',11:'نوفمبر',12:'ديسمبر',
};

/* ── API helpers ─────────────────────────────────────────────── */
const api = {
  today:          () => client.get('/sales-report').then(r => r.data),
  todayRefresh:   () => client.get('/sales-report/refresh').then(r => r.data),
  monthly:        () => client.get('/sales-report/monthly').then(r => r.data),
  monthlyRefresh: () => client.get('/sales-report/monthly/refresh').then(r => r.data),
};

/* ── Formatters ─────────────────────────────────────────────── */
const fmt    = n => (n ?? 0).toLocaleString('en-SA', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const fmtC   = n => (n ?? 0).toLocaleString('en-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtR0  = n => Math.round(n ?? 0).toLocaleString('en-SA'); // whole riyals, no decimals
// KPI cards: rounded integers, no decimals
const fmtKpi = n => Math.round(n ?? 0).toLocaleString('en-SA');

/* ── Signed cell ─────────────────────────────────────────────── */
function NetVal({ n, isQty = false, bold = false }) {
  const abs = Math.abs(n ?? 0);
  const str = isQty ? fmt(abs) : fmtC(abs);
  if ((n ?? 0) < 0) return <span className={`srp-neg${bold ? ' srp-bold' : ''}`}>−{str}</span>;
  if ((n ?? 0) === 0) return <span className={bold ? 'srp-bold' : ''}>—</span>;
  return <span className={bold ? 'srp-bold' : ''}>{str}</span>;
}

/* ── Type badge color ────────────────────────────────────────── */
const typeColor = (t = '') => {
  if (t.includes('مقطع')) return '#8b5cf6';
  if (t.includes('GB'))   return '#0ea5e9';
  if (t.includes('حية'))  return '#f59e0b';
  return '#10b981';
};

/* ── KPI Card ────────────────────────────────────────────────── */
function KpiCard({ icon, label, value, sub, color = '#1d4ed8', loading }) {
  return (
    <div className="srp-kpi" style={{ '--kpi-color': color }}>
      <div className="srp-kpi-icon">{icon}</div>
      <div className="srp-kpi-body">
        <div className="srp-kpi-val">
          {loading ? <span className="srp-shimmer" style={{ width: 80 }} /> : value}
        </div>
        <div className="srp-kpi-lbl">{label}</div>
        {sub && <div className="srp-kpi-sub">{sub}</div>}
      </div>
    </div>
  );
}

/* ── Unique invoices ──────────────────────────────────────────
   Each NetSuite line carries its Transaction ID (`txn`); an invoice is counted once however many
   lines/items it has. Return-only transactions (credit memos: no line with qty or value > 0) are
   not invoices and are left out. Null when the feed has no Transaction ID column. */
function uniqueIds(items, field, setField) {
  const ids = new Set();
  let any = false;
  for (const it of items) {
    if (it[field]) any = true;
    else if (it[setField]) { any = true; it[setField].forEach(t => ids.add(t)); continue; }
    if (it[field] && (it.qty > 0 || it.total > 0)) ids.add(it[field]);
  }
  return any ? ids : null;
}
const invCount  = items => { const s = uniqueIds(items, 'txn', 'txns'); return s ? s.size : null; };
// Unique customers (Customer/Project: External Id) — same rule: a customer with returns only isn't a visit.
const custCount = items => { const s = uniqueIds(items, 'cust', 'custs'); return s ? s.size : null; };
const fmtInv = n => (n == null ? '—' : Number(n).toLocaleString('en-US'));
// BAD / GOOD RETURN sums (null when no line carries the column).
const retSum = (items, f) => { let any = false, t = 0; for (const i of items) if (i[f] != null) { any = true; t += Number(i[f]) || 0; } return any ? t : null; };
const fmtRet = n => (n == null ? '—' : n === 0 ? '—' : Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2 }));
function RetCells({ items, cls = '' }) {
  return (<>
    <td className={`srp-td srp-td-num srp-td-bad ${cls}`}>{fmtRet(retSum(items, 'badRet'))}</td>
    <td className={`srp-td srp-td-num srp-td-good ${cls}`}>{fmtRet(retSum(items, 'goodRet'))}</td>
  </>);
}

/* ── Full-screen wrapper for a table ──────────────────────────
   A ⛶ button on the table's corner opens it over the whole screen (real Fullscreen API where the
   browser allows it, plus landscape lock on Android; on iPhone a fixed overlay). By default the
   table is zoomed to fit the screen width so every column shows; «حجم طبيعي» switches back to
   1:1 with horizontal scroll. Esc / ✕ / leaving browser full-screen closes it. */
function FsWrap({ className = '', title = '', children }) {
  // Full-screen copy is rendered in a PORTAL on <body>: inside the page it sat under the app navbar
  // (an ancestor stacking context) and iOS Safari drew it blank. In the portal it is above everything.
  const [box, setBox] = useState(null);           // the full-screen container (portal) when open
  const [fs, setFs] = useState(false);
  const [fit, setFit] = useState(true);
  const applyZoom = useCallback(() => {
    const tbl = box?.querySelector('table');
    if (!tbl) return;
    tbl.style.zoom = '';
    if (!fs || !fit) return;
    // Visible width = the visual viewport (a page wider than the phone must not inflate it).
    const natural = tbl.scrollWidth;
    const avail = Math.min(box.clientWidth, window.visualViewport?.width || window.innerWidth) - 10;
    if (natural > avail) tbl.style.zoom = String(Math.max(0.3, avail / natural));
  }, [box, fs, fit]);
  useLayoutEffect(() => { applyZoom(); if (box) { box.scrollTop = 0; box.scrollLeft = 0; } }, [applyZoom, box]);
  useEffect(() => {
    if (!fs) return undefined;
    const onResize = () => applyZoom();
    const onKey = e => { if (e.key === 'Escape') close(); };
    const onFsChange = () => { if (!document.fullscreenElement && !document.webkitFullscreenElement) setFs(false); };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    document.body.classList.add('srp-fs-lock');
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
      document.body.classList.remove('srp-fs-lock');
    };
  }, [fs, applyZoom]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ask the browser for real full-screen once the portal exists (Android / desktop; iPhone: overlay only).
  useEffect(() => {
    if (!fs || !box) return;
    try {
      const p = box.requestFullscreen?.() || box.webkitRequestFullscreen?.();
      if (p && p.then) p.then(() => window.screen?.orientation?.lock?.('landscape').catch(() => {})).catch(() => {});
    } catch { /* overlay only */ }
  }, [fs, box]);
  const open = () => { setFit(true); setFs(true); };
  // Frozen first column without CSS sticky (Safari mis-places sticky cells in RTL tables): the cells
  // are shifted by the container's scrollLeft, so they stay on the right edge in every browser.
  const onFrzScroll = e => { e.currentTarget.style.setProperty('--frz-x', `${e.currentTarget.scrollLeft}px`); };
  function close() {
    try {
      if (document.fullscreenElement) document.exitFullscreen();
      else if (document.webkitFullscreenElement) document.webkitExitFullscreen();
    } catch { /* ignore */ }
    setFs(false); setBox(null);
  }
  return (
    <div className="srp-fs-outer">
      <button type="button" className="srp-fs-btn srp-no-print" onClick={open} title="عرض الجدول بملء الشاشة" aria-label="ملء الشاشة">
        <Maximize2 size={15} />
      </button>
      <div className={className} onScroll={onFrzScroll}>{children}</div>
      {fs && createPortal(
        <div ref={setBox} className={`srp-fs-portal${fit ? ' srp-fs-fit' : ''}`} dir="rtl" role="dialog" aria-label={title} onScroll={onFrzScroll}>
          <div className="srp-fs-bar">
            <span className="srp-fs-title">{title}</span>
            <button type="button" onClick={() => setFit(v => !v)}>{fit ? 'حجم طبيعي' : 'ملاءمة للشاشة'}</button>
            <button type="button" className="srp-fs-close" onClick={close} aria-label="إغلاق"><Minimize2 size={15} /> إغلاق</button>
          </div>
          <div className="srp-fs-body">{children}</div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/* ── Column sort for the main table (every level: region / rep / customer / item) ──
   A column's value is computed from the level's own lines, so sorting by «عدد الفواتير» orders reps
   by their unique invoices, customers by theirs, and so on. Null values always sink to the bottom. */
function metricOf(key, lines) {
  switch (key) {
    case 'qty':   return lines.reduce((t, i) => t + i.qty, 0);
    case 'total': return lines.reduce((t, i) => t + i.total, 0);
    case 'inv':   return invCount(lines);
    case 'cust':  return custCount(lines);
    case 'bad':   return retSum(lines, 'badRet');
    case 'good':  return retSum(lines, 'goodRet');
    case 'asp': { const q = lines.reduce((t, i) => t + i.qty, 0); return q ? lines.reduce((t, i) => t + i.total, 0) / Math.abs(q) : null; }
    case 'type':  return lines[0]?.itemType || '';
    default:      return null;
  }
}
function sortLevel(list, sort, linesOf, nameOf) {
  if (!sort) return list;
  const dir = sort.dir === 'asc' ? 1 : -1;
  const vals = list.map(x => ({ x, v: sort.key === 'name' ? nameOf(x) : metricOf(sort.key, linesOf(x)) }));
  vals.sort((a, b) => {
    if (a.v == null && b.v == null) return 0;
    if (a.v == null) return 1;
    if (b.v == null) return -1;
    return typeof a.v === 'string' ? dir * a.v.localeCompare(b.v, 'ar') : dir * (a.v - b.v);
  });
  return vals.map(o => o.x);
}

/* ── Item row ────────────────────────────────────────────────── */
function ItemRow({ item, nested = false, showRet = false }) {
  const isReturn = item.qty < 0 || item.total < 0;
  const avg = item.qty !== 0
    ? Math.abs(item.avgPrice != null ? item.avgPrice : item.total / item.qty)
    : null;
  return (
    <tr className={`srp-item-row${isReturn ? ' srp-return' : ''}`}>
      <td className={`srp-td srp-td-item${nested ? ' srp-td-item--nested' : ''}`}>
        <span className="srp-item-dot" style={{ background: typeColor(item.itemType) }} />
        {isReturn && <span className="srp-return-badge">↩ مرتجع</span>}
        {item.itemName}
      </td>
      <td className="srp-td srp-td-type">
        <span className="srp-type-badge" style={{ background: typeColor(item.itemType) + '22', color: typeColor(item.itemType) }}>
          {item.itemType || '—'}
        </span>
      </td>
      <td className="srp-td srp-td-num"><NetVal n={item.qty} isQty /></td>
      <td className="srp-td srp-td-num srp-td-total"><NetVal n={item.total} /></td>
      <td className="srp-td srp-td-num srp-td-inv">{fmtInv(item.txns ? item.txns.size : null)}</td>
      <td className="srp-td srp-td-num srp-td-inv">{fmtInv(item.custs ? item.custs.size : null)}</td>
      {showRet && <RetCells items={[item]} />}
      <td className="srp-td srp-td-num srp-td-avg">{avg != null ? fmtC(avg) : '—'}</td>
    </tr>
  );
}

/* ── Merge a rep's item lines into one row per item ─────────────
   The monthly feed carries one line per item PER DAY, so the same item repeated under a rep with
   different quantities. Filters (day/month/range/type) run on the daily lines first; this only
   merges what survives them — qty and value summed (net of returns), average price recomputed. */
function mergeItems(items) {
  const map = new Map();
  for (const it of items) {
    const key = `${it.itemName}|${it.itemType || ''}`;
    const m = map.get(key);
    const sale = it.txn && (it.qty > 0 || it.total > 0);
    const pos = it.qty > 0 || it.total > 0;
    if (m) {
      m.qty += it.qty; m.total += it.total;
      if (it.badRet != null)  m.badRet  = (m.badRet  || 0) + Number(it.badRet);
      if (it.goodRet != null) m.goodRet = (m.goodRet || 0) + Number(it.goodRet);
      if (sale) (m.txns = m.txns || new Set()).add(it.txn);
      if (it.cust && pos) (m.custs = m.custs || new Set()).add(it.cust);
    }
    else map.set(key, { itemName: it.itemName, itemType: it.itemType, qty: it.qty, total: it.total, avgPrice: null,
                        badRet: it.badRet ?? null, goodRet: it.goodRet ?? null,
                        txns: it.txn ? new Set(sale ? [it.txn] : []) : null,
                        custs: it.cust ? new Set(pos ? [it.cust] : []) : null });
  }
  return [...map.values()].sort((a, b) => b.qty - a.qty);
}

/* ── Group a rep's lines by customer (Customer/Project: External Id + Company Name) ── */
function groupByCustomer(items) {
  const map = new Map();
  for (const it of items) {
    const key = it.cust || '—';
    let g = map.get(key);
    if (!g) { g = { key, code: it.cust || '', name: it.custName || '', lines: [], qty: 0, total: 0 }; map.set(key, g); }
    if (!g.name && it.custName) g.name = it.custName;
    g.lines.push(it); g.qty += it.qty; g.total += it.total;
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}
const custLabel = c => (c.code ? `${c.name || 'بدون اسم'} (${c.code})` : (c.name || 'عميل غير محدد'));

/* ── Customer block (between rep and items) ─────────────────── */
function CustomerBlock({ cust, showRet = false, sort = null }) {
  const [open, setOpen] = useState(false);
  const items = useMemo(() => sortLevel(mergeItems(cust.lines), sort, i => [i], i => i.itemName), [cust.lines, sort]);
  return (
    <>
      <tr className="srp-cust-row" onClick={() => setOpen(v => !v)}>
        <td className="srp-td srp-td-cust">
          <span className="srp-toggle-btn">{open ? <ChevronDown size={12}/> : <ChevronLeft size={12}/>}</span>
          {custLabel(cust)}
          <span className="srp-rep-items-count">{items.length} صنف</span>
        </td>
        <td className="srp-td srp-td-type" />
        <td className="srp-td srp-td-num srp-cust-num"><NetVal n={cust.qty} isQty /></td>
        <td className="srp-td srp-td-num srp-cust-num srp-td-total"><NetVal n={cust.total} /></td>
        <td className="srp-td srp-td-num srp-td-inv srp-cust-num">{fmtInv(invCount(cust.lines))}</td>
        <td className="srp-td srp-td-num srp-td-inv srp-cust-num">{fmtInv(custCount(cust.lines))}</td>
        {showRet && <RetCells items={cust.lines} cls="srp-cust-num" />}
        <td className="srp-td srp-td-num srp-td-avg srp-cust-num">
          {cust.qty !== 0 ? fmtC(Math.abs(cust.total / cust.qty)) : '—'}
        </td>
      </tr>
      {open && items.map(item => <ItemRow key={`${item.itemName}|${item.itemType || ''}`} item={item} nested showRet={showRet} />)}
    </>
  );
}

/* ── Rep block ───────────────────────────────────────────────── */
function RepBlock({ rep, defaultOpen = false, showRet = false, sort = null }) {
  const [open, setOpen] = useState(defaultOpen);
  const items = useMemo(() => sortLevel(mergeItems(rep.items), sort, i => [i], i => i.itemName), [rep.items, sort]);
  // Customer level only when the feed carries the customer columns; otherwise items directly.
  const customers = useMemo(() => (rep.items.some(i => i.cust || i.custName)
    ? sortLevel(groupByCustomer(rep.items), sort, c => c.lines, c => custLabel(c)) : null), [rep.items, sort]);
  return (
    <>
      <tr className="srp-rep-row" onClick={() => setOpen(v => !v)}>
        <td className="srp-td srp-td-rep">
          <span className="srp-toggle-btn">{open ? <ChevronDown size={13}/> : <ChevronLeft size={13}/>}</span>
          <span className="srp-rep-avatar">{rep.repName.charAt(0)}</span>
          {rep.repName}
          <span className="srp-rep-items-count">{customers ? `${customers.length} عميل · ` : ''}{items.length} صنف</span>
        </td>
        <td className="srp-td srp-td-type" />
        <td className="srp-td srp-td-num srp-rep-num"><NetVal n={rep.qty} isQty /></td>
        <td className="srp-td srp-td-num srp-rep-num srp-td-total"><NetVal n={rep.total} /></td>
        <td className="srp-td srp-td-num srp-td-inv srp-rep-num">{fmtInv(invCount(rep.items))}</td>
        <td className="srp-td srp-td-num srp-td-inv srp-rep-num">{fmtInv(custCount(rep.items))}</td>
        {showRet && <RetCells items={rep.items} cls="srp-rep-num" />}
        <td className="srp-td srp-td-num srp-td-avg srp-rep-num">
          {rep.qty !== 0 ? fmtC(Math.abs(rep.avgPrice ?? 0)) : '—'}
        </td>
      </tr>
      {open && (customers
        ? customers.map(c => <CustomerBlock key={c.key} cust={c} showRet={showRet} sort={sort} />)
        : items.map(item => <ItemRow key={`${item.itemName}|${item.itemType || ''}`} item={item} showRet={showRet} />))}
    </>
  );
}

/* ── Region block ────────────────────────────────────────────── */
function RegionBlock({ region, rank, showRet = false, sort = null }) {
  const [open, setOpen] = useState(rank === 0);
  return (
    <>
      <tr className="srp-region-row" onClick={() => setOpen(v => !v)}>
        <td className="srp-td srp-region-name">
          <span className="srp-toggle-btn srp-toggle-btn--region">
            {open ? <ChevronDown size={15}/> : <ChevronLeft size={15}/>}
          </span>
          {rank === 0 && <span className="srp-crown">🏆</span>}
          📍 {region.regionName}
          <span className="srp-region-meta">{region.repsCount} مندوب</span>
        </td>
        <td className="srp-td srp-td-type srp-region-type" />
        <td className="srp-td srp-td-num srp-region-num"><NetVal n={region.qty} isQty bold /></td>
        <td className="srp-td srp-td-num srp-region-num srp-td-total"><NetVal n={region.total} bold /></td>
        <td className="srp-td srp-td-num srp-td-inv srp-region-num"><strong>{fmtInv(invCount(region.reps.flatMap(r => r.items)))}</strong></td>
        <td className="srp-td srp-td-num srp-td-inv srp-region-num"><strong>{fmtInv(custCount(region.reps.flatMap(r => r.items)))}</strong></td>
        {showRet && <RetCells items={region.reps.flatMap(r => r.items)} cls="srp-region-num" />}
        <td className="srp-td srp-td-num srp-td-avg srp-region-num">
          {region.qty !== 0 ? <strong>{fmtC(Math.abs(region.avgPrice ?? 0))}</strong> : '—'}
        </td>
      </tr>
      {open && sortLevel(region.reps, sort, p => p.items, p => p.repName).map(rep => (
        <RepBlock key={rep.repName} rep={rep} defaultOpen={region.reps.length === 1} showRet={showRet} sort={sort} />
      ))}
    </>
  );
}

/* ── ASP trend — small multiples per branch / per rep (monthly feed, dated lines) ──
   ASP per day = Σvalue ÷ Σqty (net, weighted); days with net qty ≤ 0 or ASP ≤ 0 are skipped.
   The entity with the highest period ASP gets a glowing green number; each chart labels its
   own peak (green) and low (red) day and the latest day. */
const parseDMY = d => {
  const p = String(d || '').split('/');
  if (p.length !== 3) return null;
  return `${p[2]}-${p[1].padStart(2, '0')}-${p[0].padStart(2, '0')}`;
};
function aspSeries(items) {
  const byDay = new Map();
  let q = 0, v = 0;
  for (const it of items) {
    q += it.qty; v += it.total;
    const d = parseDMY(it.date);
    if (!d) continue;
    const e = byDay.get(d) || { q: 0, v: 0 };
    e.q += it.qty; e.v += it.total; byDay.set(d, e);
  }
  const points = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .filter(([, e]) => e.q > 0 && e.v > 0).map(([d, e]) => ({ d, asp: e.v / e.q, q: e.q }));
  return { asp: q > 0 && v > 0 ? v / q : null, qty: q, points };
}
function AspSpark({ points }) {
  const W = Math.max(240, points.length * 34), H = 96, PX = 14, PT = 18, PB = 20;
  if (!points.length) return <div className="srp-asp-empty">لا توجد أيام كافية</div>;
  const vals = points.map(p => p.asp);
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const x = i => (points.length === 1 ? W / 2 : PX + (i * (W - 2 * PX)) / (points.length - 1));
  const y = v => PT + (1 - (v - lo) / span) * (H - PT - PB);
  const iMax = vals.indexOf(hi), iMin = vals.indexOf(lo), iLast = points.length - 1;
  const lbl = new Set([iMax, iMin, iLast]);
  const ref = el => { if (el) el.scrollLeft = el.scrollWidth; };   // RTL-agnostic: open on newest
  return (
    <div className="srp-asp-scroll" ref={ref} dir="ltr">
      <svg width={W} height={H} className="srp-asp-svg" role="img" aria-label="ترند متوسط السعر اليومي">
        <polyline fill="none" stroke="#0f766e" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round"
          points={points.map((p, i) => `${x(i)},${y(p.asp)}`).join(' ')} />
        {points.map((p, i) => (
          <g key={p.d}>
            <circle cx={x(i)} cy={y(p.asp)} r={i === iMax || i === iMin ? 4.5 : 3}
              className={i === iMax ? 'srp-asp-pt srp-asp-pt--max' : i === iMin ? 'srp-asp-pt srp-asp-pt--min' : 'srp-asp-pt'} />
            <circle cx={x(i)} cy={y(p.asp)} r={12} fill="transparent">
              <title>{`${p.d.slice(8)}/${p.d.slice(5, 7)} — ${p.asp.toFixed(2)} ر.س · ${Math.round(p.q).toLocaleString('en-US')} قطعة`}</title>
            </circle>
            {lbl.has(i) && (
              <text x={x(i)} y={y(p.asp) - 7} textAnchor="middle"
                className={i === iMax ? 'srp-asp-lbl srp-asp-lbl--max' : i === iMin ? 'srp-asp-lbl srp-asp-lbl--min' : 'srp-asp-lbl'}>
                {p.asp.toFixed(2)}
              </text>
            )}
            <text x={x(i)} y={H - 5} textAnchor="middle" className="srp-asp-day">{p.d.slice(8)}/{p.d.slice(5, 7)}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}
function AspTrendSection({ regions }) {
  const [open, setOpen] = useState(true);
  const [level, setLevel] = useState('region');
  const rows = useMemo(() => {
    if (level === 'region') {
      return regions.map(r => ({ key: r.regionName, name: r.regionName, sub: `${r.reps.length} مندوب`,
        ...aspSeries(r.reps.flatMap(p => p.items)) }));
    }
    return regions.flatMap(r => r.reps.map(p => ({ key: `${r.regionName}|${p.repName}`, name: p.repName,
      sub: r.regionName, ...aspSeries(p.items) })));
  }, [regions, level]);
  const ranked = useMemo(() => [...rows].filter(r => r.asp != null).sort((a, b) => b.asp - a.asp), [rows]);
  const topAsp = ranked[0]?.asp;
  // Daily feed: one day, no dates → no line to draw; show today's ASP ranking as bars instead.
  const dated = rows.some(r => r.points.length);
  if (!ranked.length) return null;
  const maxAsp = topAsp || 1;
  return (
    <div className="srp-perf-wrap">
      <div className="srp-perf-hdr" onClick={() => setOpen(v => !v)}>
        <span className="srp-perf-hdr-title">📈 {dated ? 'ترند متوسط السعر' : 'متوسط السعر اليوم'} — {level === 'region' ? 'الفروع' : 'المناديب'}</span>
        <span className="srp-perf-hdr-toggle">{open ? <ChevronDown size={16}/> : <ChevronLeft size={16}/>}</span>
      </div>
      {open && (
        <div className="srp-asp-body">
          <div className="srp-asp-toggle srp-no-print" role="tablist">
            <button type="button" className={level === 'region' ? 'is-on' : ''} onClick={() => setLevel('region')}>الفروع</button>
            <button type="button" className={level === 'rep' ? 'is-on' : ''} onClick={() => setLevel('rep')}>المناديب</button>
          </div>
          {!dated && (
            <div className="srp-asp-bars">
              {ranked.map((r, i) => (
                <div key={r.key} className={`srp-asp-bar-row${r.asp === topAsp ? ' is-top' : ''}`}>
                  <div className="srp-asp-bar-name">
                    <span className="srp-asp-rank">{i + 1}</span>{r.name}
                    <span className="srp-asp-sub"> · {r.sub} · {Math.round(r.qty).toLocaleString('en-US')} قطعة</span>
                  </div>
                  <div className="srp-asp-bar-track">
                    <div className="srp-asp-bar-fill" style={{ width: `${Math.max(2, (r.asp / maxAsp) * 100)}%` }} />
                  </div>
                  <div className={`srp-asp-val${r.asp === topAsp ? ' srp-asp-val--top' : ''}`}>
                    {r.asp.toFixed(2)}<small> ر.س</small>
                  </div>
                </div>
              ))}
            </div>
          )}
          {dated && <div className="srp-asp-grid">
            {ranked.map((r, i) => (
              <div key={r.key} className={`srp-asp-card${r.asp === topAsp ? ' is-top' : ''}`}>
                <div className="srp-asp-card-head">
                  <div>
                    <div className="srp-asp-name"><span className="srp-asp-rank">{i + 1}</span>{r.name}</div>
                    <div className="srp-asp-sub">{r.sub} · {Math.round(r.qty).toLocaleString('en-US')} قطعة</div>
                  </div>
                  <div className={`srp-asp-val${r.asp === topAsp ? ' srp-asp-val--top' : ''}`}>
                    {r.asp.toFixed(2)}<small> ر.س</small>
                    {r.asp === topAsp && <div className="srp-asp-badge">الأعلى</div>}
                  </div>
                </div>
                <AspSpark points={r.points} />
              </div>
            ))}
          </div>}
        </div>
      )}
    </div>
  );
}

/* ── Performance Section ─────────────────────────────────────── */
function PerfSection({ regions }) {
  const [open, setOpen] = useState(true);

  const enriched = useMemo(() => regions.map(region => {
    const allItems   = region.reps.flatMap(r => r.items);
    const grossQty   = allItems.filter(i => i.qty   > 0).reduce((s,i) => s + i.qty,   0);
    const grossSales = allItems.filter(i => i.total > 0).reduce((s,i) => s + i.total, 0);
    const returnsAmt = Math.abs(allItems.filter(i => i.total < 0).reduce((s,i) => s + i.total, 0));
    const reps = region.reps.map(rep => {
      const pos = rep.items.filter(i => i.total > 0);
      const neg = rep.items.filter(i => i.total < 0);
      return {
        ...rep,
        grossSales:  pos.reduce((s,i) => s + i.total, 0),
        grossQty:    pos.reduce((s,i) => s + i.qty,   0),
        returns:     Math.abs(neg.reduce((s,i) => s + i.total, 0)),
        returnsQty:  Math.abs(neg.reduce((s,i) => s + i.qty,   0)),
      };
    });
    return { ...region, grossQty, grossSales, returns: returnsAmt, reps };
  }), [regions]);

  const bestByQty   = useMemo(() => [...enriched].sort((a,b) => b.grossQty   - a.grossQty  )[0], [enriched]);
  const bestByPrice = useMemo(() => [...enriched].filter(r => r.avgPrice > 0).sort((a,b) => b.avgPrice - a.avgPrice)[0], [enriched]);
  const maxRepGross = useMemo(() => Math.max(...enriched.flatMap(r => r.reps).map(r => r.grossSales), 1), [enriched]);

  if (!regions.length) return null;

  return (
    <div className="srp-perf-wrap">
      <div className="srp-perf-hdr" onClick={() => setOpen(v => !v)}>
        <span className="srp-perf-hdr-title"><BarChart2 size={16}/> مؤشر أداء المناديب بالمناطق</span>
        <span className="srp-perf-hdr-toggle">{open ? <ChevronDown size={15}/> : <ChevronLeft size={15}/>}</span>
      </div>

      {open && (
        <>
          <div className="srp-perf-highlights">
            {bestByQty && (
              <div className="srp-perf-hl srp-perf-hl--qty">
                <span className="srp-perf-hl-icon">🏆</span>
                <div>
                  <div className="srp-perf-hl-lbl">أفضل منطقة — الكمية</div>
                  <div className="srp-perf-hl-name">{bestByQty.regionName}</div>
                  <div className="srp-perf-hl-sub">{fmt(bestByQty.grossQty)} قطعة مُباعة</div>
                </div>
              </div>
            )}
            {bestByPrice && (
              <div className="srp-perf-hl srp-perf-hl--price">
                <span className="srp-perf-hl-icon">💰</span>
                <div>
                  <div className="srp-perf-hl-lbl">أفضل منطقة — متوسط السعر</div>
                  <div className="srp-perf-hl-name">{bestByPrice.regionName}</div>
                  <div className="srp-perf-hl-sub">{fmtC(bestByPrice.avgPrice)} ر.س / وحدة</div>
                </div>
              </div>
            )}
          </div>

          <FsWrap className="srp-perf-table-wrap" title="أداء المناديب">
            <table className="srp-perf-table">
              <thead>
                <tr className="srp-perf-thead">
                  <th className="srp-pth srp-pth-name">المندوب</th>
                  <th className="srp-pth srp-pth-num">المبيعات</th>
                  <th className="srp-pth srp-pth-num srp-pth-ret">المرتجعات</th>
                  <th className="srp-pth srp-pth-num srp-pth-net">الصافي</th>
                  <th className="srp-pth srp-pth-num">الكمية</th>
                  <th className="srp-pth srp-pth-num srp-pth-avg">متوسط السعر</th>
                  <th className="srp-pth srp-pth-bar">الأداء النسبي</th>
                </tr>
              </thead>
              <tbody>
                {enriched.map(region => (
                  <React.Fragment key={region.regionName}>
                    <tr className="srp-perf-region-sep">
                      <td colSpan={7}>
                        <span className="srp-perf-region-label">📍 {region.regionName}</span>
                        <span className="srp-perf-region-stat">{fmt(region.grossQty)} قطعة · {fmtC(region.grossSales)} ر.س</span>
                        {region.regionName === bestByQty?.regionName  && <span className="srp-perf-badge srp-perf-badge--qty">🏆 أعلى كمية</span>}
                        {region.regionName === bestByPrice?.regionName && <span className="srp-perf-badge srp-perf-badge--price">💰 أعلى سعر</span>}
                      </td>
                    </tr>
                    {region.reps.map(rep => {
                      const barPct   = Math.min(100, maxRepGross > 0 ? (rep.grossSales / maxRepGross) * 100 : 0);
                      const isNegRep = rep.total < 0;
                      return (
                        <tr key={`${region.regionName}-${rep.repName}`} className={`srp-perf-rep${isNegRep ? ' srp-perf-rep--neg' : ''}`}>
                          <td className="srp-ptd srp-ptd-name">
                            <span className="srp-perf-avatar">{rep.repName.charAt(0)}</span>
                            {rep.repName}
                          </td>
                          <td className="srp-ptd srp-ptd-num">{fmtC(rep.grossSales)}</td>
                          <td className="srp-ptd srp-ptd-num srp-ptd-ret">
                            {rep.returns > 0 ? <span className="srp-neg">−{fmtC(rep.returns)}</span> : <span className="srp-muted">—</span>}
                          </td>
                          <td className="srp-ptd srp-ptd-num srp-ptd-net"><NetVal n={rep.total} /></td>
                          <td className="srp-ptd srp-ptd-num"><NetVal n={rep.qty} isQty /></td>
                          <td className="srp-ptd srp-ptd-num srp-ptd-avg">
                            {rep.qty !== 0 ? fmtC(Math.abs(rep.avgPrice ?? 0)) : '—'}
                          </td>
                          <td className="srp-ptd srp-ptd-bar">
                            <div className="srp-perf-bar-row">
                              <div className="srp-perf-bar-track">
                                <div className="srp-perf-bar-fill" style={{
                                  width: `${barPct}%`,
                                  background: isNegRep ? '#dc2626' : barPct > 66 ? '#059669' : barPct > 33 ? '#d97706' : '#3b82f6',
                                }}/>
                              </div>
                              <span className="srp-perf-bar-pct">{barPct.toFixed(0)}%</span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </FsWrap>
        </>
      )}
    </div>
  );
}

/* ── Item × region matrix (items, reps under each item) ──────────
   Built from the SAME filtered `regions` the main table renders, so it follows every filter and
   foots to the KPIs. Rows = items (sorted by net qty), expandable to the reps who sold them;
   columns = one per region (net qty, value below) + total qty / value / avg price. */
function buildItemMatrix(regions) {
  const regionNames = regions.map(r => r.regionName);
  const items = new Map();
  regions.forEach(region => region.reps.forEach(rep => rep.items.forEach(it => {
    const key = it.itemName || '—';
    if (!items.has(key)) items.set(key, { itemName: key, itemType: it.itemType, qty: 0, total: 0, byRegion: {}, reps: new Map() });
    const row = items.get(key);
    row.qty += it.qty; row.total += it.total;
    const cell = row.byRegion[region.regionName] || (row.byRegion[region.regionName] = { qty: 0, total: 0 });
    cell.qty += it.qty; cell.total += it.total;
    const rk = `${region.regionName}|${rep.repName}`;
    if (!row.reps.has(rk)) row.reps.set(rk, { repName: rep.repName, regionName: region.regionName, qty: 0, total: 0 });
    const r = row.reps.get(rk);
    r.qty += it.qty; r.total += it.total;
  })));
  const rows = [...items.values()]
    .map(r => ({ ...r, reps: [...r.reps.values()].sort((a, b) => b.qty - a.qty) }))
    .sort((a, b) => b.qty - a.qty);
  const sumInto = (acc, r) => {
    acc.qty += r.qty; acc.total += r.total;
    Object.entries(r.byRegion).forEach(([k, c]) => {
      const t = acc.byRegion[k] || (acc.byRegion[k] = { qty: 0, total: 0 });
      t.qty += c.qty; t.total += c.total;
    });
    return acc;
  };
  const totals = rows.reduce(sumInto, { qty: 0, total: 0, byRegion: {} });
  // Category (item type) level above the items, each with its own subtotals
  const catMap = new Map();
  rows.forEach(r => {
    const k = r.itemType || 'بدون فئة';
    if (!catMap.has(k)) catMap.set(k, { category: k, itemType: r.itemType, qty: 0, total: 0, byRegion: {}, items: [] });
    const c = catMap.get(k);
    c.items.push(r); sumInto(c, r);
  });
  const categories = [...catMap.values()].sort((a, b) => b.qty - a.qty);
  return { regionNames, rows, categories, totals };
}
const avgOf = (qty, total) => (qty !== 0 ? fmtC(Math.abs(total / qty)) : '—');

function MatrixCell({ c, bold = false }) {
  if (!c || (c.qty === 0 && c.total === 0)) return <td className="srp-td srp-td-num srp-im-cell srp-muted">—</td>;
  return (
    <td className="srp-td srp-td-num srp-im-cell">
      <div><NetVal n={c.qty} isQty bold={bold} /></div>
      <div className="srp-im-val"><NetVal n={c.total} /></div>
    </td>
  );
}

function ItemMatrixSection({ regions }) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(() => new Set());        // items showing their reps
  const [closedCats, setClosedCats] = useState(() => new Set());    // categories start open
  const { regionNames, rows, categories, totals } = useMemo(() => buildItemMatrix(regions), [regions]);
  if (!rows.length) return null;
  const allOpen = expanded.size === rows.length && closedCats.size === 0;
  const toggleIn = setter => key => setter(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  const toggle = toggleIn(setExpanded);
  const toggleCat = toggleIn(setClosedCats);
  return (
    <div className="srp-perf-wrap srp-im-wrap">
      <div className="srp-perf-hdr" onClick={() => setOpen(v => !v)}>
        <span className="srp-perf-hdr-title"><Package size={16}/> تفاصيل المبيعات بالأصناف — المناديب تحت كل صنف</span>
        <span className="srp-im-hdr-actions">
          {open && (
            <button type="button" className="srp-im-expand-all srp-no-print"
              onClick={e => {
                e.stopPropagation();
                if (allOpen) { setExpanded(new Set()); setClosedCats(new Set(categories.map(c => c.category))); }
                else { setExpanded(new Set(rows.map(r => r.itemName))); setClosedCats(new Set()); }
              }}>
              {allOpen ? 'طي الكل' : 'توسيع الكل'}
            </button>
          )}
          <span className="srp-perf-hdr-toggle">{open ? <ChevronDown size={15}/> : <ChevronLeft size={15}/>}</span>
        </span>
      </div>
      {open && (
        <FsWrap className="srp-perf-table-wrap" title="تفاصيل المبيعات بالأصناف">
          <table className="srp-table srp-im-table srp-table--frozen">
            <thead>
              <tr className="srp-thead-row">
                <th className="srp-th srp-th-name srp-im-name">الفئة / الصنف / المندوب</th>
                <th className="srp-th srp-th-type">النوع</th>
                {regionNames.map(n => <th key={n} className="srp-th srp-th-num srp-im-region">📍 {n}</th>)}
                <th className="srp-th srp-th-num">الكمية</th>
                <th className="srp-th srp-th-num srp-th-total">الإجمالي (ر.س)</th>
                <th className="srp-th srp-th-num srp-th-avg">متوسط السعر</th>
              </tr>
            </thead>
            <tbody>
              {categories.map(cat => {
                const catOpen = !closedCats.has(cat.category);
                const color = typeColor(cat.itemType || '');
                return (
                <React.Fragment key={cat.category}>
                <tr className="srp-im-cat-row" style={{ '--cat-color': color }} onClick={() => toggleCat(cat.category)}>
                  <td className="srp-td srp-im-name srp-im-cat-name">
                    <span className="srp-toggle-btn srp-toggle-btn--region">{catOpen ? <ChevronDown size={15}/> : <ChevronLeft size={15}/>}</span>
                    <span className="srp-item-dot" style={{ background: color }} />
                    {cat.category}
                    <span className="srp-region-meta">{cat.items.length} صنف</span>
                  </td>
                  <td className="srp-td" />
                  {regionNames.map(n => <MatrixCell key={n} c={cat.byRegion[n]} bold />)}
                  <td className="srp-td srp-td-num"><NetVal n={cat.qty} isQty bold /></td>
                  <td className="srp-td srp-td-num srp-td-total"><NetVal n={cat.total} bold /></td>
                  <td className="srp-td srp-td-num srp-td-avg"><strong>{avgOf(cat.qty, cat.total)}</strong></td>
                </tr>
                {catOpen && cat.items.map(row => {
                const isOpen = expanded.has(row.itemName);
                return (
                  <React.Fragment key={row.itemName}>
                    <tr className="srp-region-row srp-im-item-row" onClick={() => toggle(row.itemName)}>
                      <td className="srp-td srp-region-name srp-im-name srp-im-item-name">
                        <span className="srp-toggle-btn">{isOpen ? <ChevronDown size={13}/> : <ChevronLeft size={13}/>}</span>
                        <span className="srp-item-dot" style={{ background: typeColor(row.itemType) }} />
                        {row.itemName}
                        <span className="srp-region-meta">{row.reps.length} مندوب</span>
                      </td>
                      <td className="srp-td srp-td-type">
                        <span className="srp-type-badge" style={{ background: typeColor(row.itemType) + '22', color: typeColor(row.itemType) }}>
                          {row.itemType || '—'}
                        </span>
                      </td>
                      {regionNames.map(n => <MatrixCell key={n} c={row.byRegion[n]} bold />)}
                      <td className="srp-td srp-td-num srp-region-num"><NetVal n={row.qty} isQty bold /></td>
                      <td className="srp-td srp-td-num srp-region-num srp-td-total"><NetVal n={row.total} bold /></td>
                      <td className="srp-td srp-td-num srp-td-avg srp-region-num"><strong>{avgOf(row.qty, row.total)}</strong></td>
                    </tr>
                    {isOpen && row.reps.map(rep => (
                      <tr key={`${rep.regionName}|${rep.repName}`} className={`srp-rep-row srp-im-rep-row${rep.qty < 0 ? ' srp-return' : ''}`}>
                        <td className="srp-td srp-td-rep srp-im-name">
                          <span className="srp-rep-avatar">{rep.repName.charAt(0)}</span>
                          {rep.repName}
                          <span className="srp-rep-items-count">📍 {rep.regionName}</span>
                        </td>
                        <td className="srp-td" />
                        {regionNames.map(n => <MatrixCell key={n} c={n === rep.regionName ? rep : null} />)}
                        <td className="srp-td srp-td-num srp-rep-num"><NetVal n={rep.qty} isQty /></td>
                        <td className="srp-td srp-td-num srp-rep-num srp-td-total"><NetVal n={rep.total} /></td>
                        <td className="srp-td srp-td-num srp-td-avg srp-rep-num">{avgOf(rep.qty, rep.total)}</td>
                      </tr>
                    ))}
                  </React.Fragment>
                );
                })}
                </React.Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="srp-tfoot-row">
                <td className="srp-td"><strong>الإجمالي الكلي (صافي) — {categories.length} فئة · {rows.length} صنف</strong></td>
                <td className="srp-td" />
                {regionNames.map(n => <MatrixCell key={n} c={totals.byRegion[n]} bold />)}
                <td className="srp-td srp-td-num"><NetVal n={totals.qty} isQty bold /></td>
                <td className="srp-td srp-td-num srp-td-total"><NetVal n={totals.total} bold /></td>
                <td className="srp-td srp-td-num srp-td-avg"><strong>{avgOf(totals.qty, totals.total)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </FsWrap>
      )}
    </div>
  );
}

/* ── Sales Content (shared between tabs) ─────────────────────── */
function SalesContent({ period }) {
  const isMonthly  = period === 'monthly';
  // Monthly tab names the unique-customer column plainly; the daily one keeps «/ الزيارات».
  const custColLabel = isMonthly ? 'عدد العملاء' : 'عدد العملاء / الزيارات';
  // BAD / GOOD RETURN columns — daily and monthly. Bad = credit memos listed in NetSuite report
  // cr=580 (linked by Transaction ID); every other credit memo in the report = good.
  const showRet = true;
  // Column sort: null = the report's own order; click a header → desc, again → asc, third → off.
  const [tblSort, setTblSort] = useState(null);
  const onSortCol = key => setTblSort(s => (!s || s.key !== key ? { key, dir: 'desc' } : s.dir === 'desc' ? { key, dir: 'asc' } : null));
  const SortTh = ({ k, className, children }) => (
    <th className={`${className} srp-th-sort${tblSort?.key === k ? ' is-sorted' : ''}`} onClick={() => onSortCol(k)}
        title="ترتيب تصاعدي / تنازلي">
      {children}
      <span className="srp-sort-ic">{tblSort?.key === k ? (tblSort.dir === 'desc' ? ' ▼' : ' ▲') : ' ⇅'}</span>
    </th>
  );
  const fetchFn    = isMonthly ? api.monthly        : api.today;
  const refreshFn  = isMonthly ? api.monthlyRefresh : api.todayRefresh;
  const queryKey   = isMonthly ? 'sales-report-monthly' : 'sales-report-today';

  const { user }     = useAuth();
  const isAdmin      = user && ADMIN_ROLES.includes(user.role);
  const isFullView   = user && FULL_VIEW_ROLES.includes(user.role);
  const queryClient  = useQueryClient();

  const [refreshing,       setRefreshing]       = useState(false);
  const [excelExporting,   setExcelExporting]   = useState(false);
  const [excludeWarehouse, setExcludeWarehouse] = useState(true);
  const [filterRegion,     setFilterRegion]     = useState('');
  const [filterDay,        setFilterDay]        = useState('');
  const [filterMonth,      setFilterMonth]      = useState('');
  const [filterYear,       setFilterYear]       = useState('');
  const [filterFrom,       setFilterFrom]       = useState('');   // YYYY-MM-DD
  const [filterTo,         setFilterTo]         = useState('');   // YYYY-MM-DD



  /* ── Type filter (server-persisted, shared across all users) ── */
  const { data: savedTypes = [] } = useQuery({
    queryKey: ['sales-item-type-filter'],
    queryFn:  () => client.get(`/settings/${TYPE_FILTER_KEY}`)
                    .then(r => Array.isArray(r.data?.value) ? r.data.value : []),
    staleTime: Infinity,
  });

  const [typeFilterOpen, setTypeFilterOpen] = useState(false);
  const [draftTypes,     setDraftTypes]     = useState([]);
  const [typeSaving,     setTypeSaving]     = useState(false);
  const typeFilterRef = useRef(null);

  // Close panel on outside click
  useEffect(() => {
    if (!typeFilterOpen) return;
    function handleClick(e) {
      if (typeFilterRef.current && !typeFilterRef.current.contains(e.target)) {
        setTypeFilterOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [typeFilterOpen]);

  function openTypePanel() {
    setDraftTypes([...savedTypes]);
    setTypeFilterOpen(true);
  }

  function toggleDraftType(t) {
    setDraftTypes(prev => prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]);
  }

  async function saveTypeFilter() {
    setTypeSaving(true);
    try {
      await client.put(`/settings/${TYPE_FILTER_KEY}`, { value: draftTypes });
      queryClient.setQueryData(['sales-item-type-filter'], draftTypes);
    } finally {
      setTypeSaving(false);
      setTypeFilterOpen(false);
    }
  }

  async function resetTypeFilter() {
    setTypeSaving(true);
    try {
      await client.put(`/settings/${TYPE_FILTER_KEY}`, { value: [] });
      queryClient.setQueryData(['sales-item-type-filter'], []);
    } finally {
      setTypeSaving(false);
      setTypeFilterOpen(false);
    }
  }

  /* ── Region filter (server-persisted, admin-only) ───────────── */
  const { data: savedRegions = [] } = useQuery({
    queryKey: ['sales-region-filter'],
    queryFn:  () => client.get(`/settings/${REGION_FILTER_KEY}`)
                    .then(r => Array.isArray(r.data?.value) ? r.data.value : []),
    staleTime: Infinity,
  });

  const [regionFilterOpen, setRegionFilterOpen] = useState(false);
  const [draftRegions,     setDraftRegions]     = useState([]);
  const [regionSaving,     setRegionSaving]     = useState(false);
  const regionFilterRef = useRef(null);

  useEffect(() => {
    if (!regionFilterOpen) return;
    function handleClick(e) {
      if (regionFilterRef.current && !regionFilterRef.current.contains(e.target)) {
        setRegionFilterOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [regionFilterOpen]);

  function openRegionPanel() {
    setDraftRegions([...savedRegions]);
    setRegionFilterOpen(true);
  }

  function toggleDraftRegion(r) {
    setDraftRegions(prev => prev.includes(r) ? prev.filter(x => x !== r) : [...prev, r]);
  }

  async function saveRegionFilter() {
    setRegionSaving(true);
    try {
      await client.put(`/settings/${REGION_FILTER_KEY}`, { value: draftRegions });
      queryClient.setQueryData(['sales-region-filter'], draftRegions);
    } finally {
      setRegionSaving(false);
      setRegionFilterOpen(false);
    }
  }

  async function resetRegionFilter() {
    setRegionSaving(true);
    try {
      await client.put(`/settings/${REGION_FILTER_KEY}`, { value: [] });
      queryClient.setQueryData(['sales-region-filter'], []);
    } finally {
      setRegionSaving(false);
      setRegionFilterOpen(false);
    }
  }

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: [queryKey],
    queryFn:  fetchFn,
    staleTime: 5 * 60 * 1000,
    refetchInterval: 10 * 60 * 1000,
  });

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try { await refreshFn(); await refetch(); }
    catch (_) { await refetch(); }
    finally { setRefreshing(false); }
  }, [refetch, refreshFn]);

  const handlePrint = useCallback(() => {
    const label = isMonthly ? 'الشهرية' : 'اليوم';
    const prev  = document.title;
    document.title = `تقرير المبيعات ${label} — ${new Date().toLocaleDateString('ar-SA-u-nu-latn', { year:'numeric', month:'long', day:'numeric' })}`;
    window.print();
    window.onafterprint = () => { document.title = prev; window.onafterprint = null; };
  }, [isMonthly]);

  async function handleExcelExport() {
    setExcelExporting(true);
    try {
      const XLSX = await import('xlsx');
      const rows = [];
      regions.forEach(region => {
        region.reps.forEach(rep => {
          const hasCust = rep.items.some(i => i.cust || i.custName);
          (hasCust ? groupByCustomer(rep.items) : [{ lines: rep.items }]).forEach(c => mergeItems(c.lines).forEach(item => {
            const avg = item.qty !== 0
              ? Math.abs(item.avgPrice != null ? item.avgPrice : item.total / item.qty)
              : null;
            rows.push({
              'المنطقة':         region.regionName,
              'المندوب':         rep.repName,
              ...(hasCust ? { 'رقم العميل': c.code || '', 'اسم العميل': c.name || '' } : {}),
              'الصنف':           item.itemName,
              'النوع':           item.itemType || '',
              'الكمية':          item.qty,
              'الإجمالي (ر.س)': item.total,
              'عدد الفواتير':    item.txns ? item.txns.size : '',
              [custColLabel]:    item.custs ? item.custs.size : '',
              ...(showRet ? { 'مرتجع تالف (BAD RETURN)': item.badRet == null ? '' : Math.abs(item.badRet),
                              'مرتجع سليم (GOOD RETURN)': item.goodRet == null ? '' : Math.abs(item.goodRet) } : {}),
              'متوسط السعر':     avg != null ? +avg.toFixed(2) : '',
            });
          }));
        });
      });
      const ws = XLSX.utils.json_to_sheet(rows);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'تقرير المبيعات');
      // Second sheet: the item × region matrix (item rows, their reps underneath)
      const { regionNames, categories: mCats, totals } = buildItemMatrix(regions);
      const head = ['الفئة', 'الصنف', 'المندوب', ...regionNames.flatMap(n => [`${n} - كمية`, `${n} - قيمة`]), 'الكمية', 'الإجمالي (ر.س)', 'متوسط السعر'];
      const avgNum = (q, t) => (q !== 0 ? +Math.abs(t / q).toFixed(2) : '');
      const aoa = [head];
      const cells = x => regionNames.flatMap(n => [x.byRegion[n]?.qty ?? '', x.byRegion[n]?.total ?? '']);
      mCats.forEach(c => {
        aoa.push([`إجمالي ${c.category}`, '', '', ...cells(c), c.qty, c.total, avgNum(c.qty, c.total)]);
        c.items.forEach(r => {
          aoa.push([c.category, r.itemName, '', ...cells(r), r.qty, r.total, avgNum(r.qty, r.total)]);
          r.reps.forEach(p => aoa.push([c.category, `↳ ${r.itemName}`, `${p.repName} (${p.regionName})`,
            ...regionNames.flatMap(n => (n === p.regionName ? [p.qty, p.total] : ['', ''])), p.qty, p.total, avgNum(p.qty, p.total)]));
        });
      });
      aoa.push(['الإجمالي الكلي (صافي)', '', '', ...regionNames.flatMap(n => [totals.byRegion[n]?.qty ?? '', totals.byRegion[n]?.total ?? '']), totals.qty, totals.total, avgNum(totals.qty, totals.total)]);
      const ws2 = XLSX.utils.aoa_to_sheet(aoa);
      XLSX.utils.book_append_sheet(wb, ws2, 'الأصناف × المناطق');
      const label = isMonthly ? 'الشهرية' : 'اليوم';
      const date  = new Date().toISOString().slice(0, 10);
      XLSX.writeFile(wb, `تقرير_المبيعات_${label}_${date}.xlsx`);
    } finally {
      setExcelExporting(false);
    }
  }

  const rawKpi     = data?.kpi     || {};
  const rawRegions = data?.regions || [];

  /* ── Step 1: warehouse filter ───────────────────────────────── */
  // Non-full-view users (supervisor/region_manager): always exclude warehouse
  // Full-view users (admin/manager): respect the toggle
  const shouldExcludeWarehouse = !isFullView || excludeWarehouse;
  const warehouseFiltered = useMemo(() =>
    shouldExcludeWarehouse
      ? rawRegions.filter(r => !r.regionName.includes('مخزن'))
      : rawRegions,
  [rawRegions, shouldExcludeWarehouse]);

  /* ── All available regions (for admin panel) ────────────────── */
  const allRegions = useMemo(() =>
    warehouseFiltered.map(r => r.regionName).sort(),
  [warehouseFiltered]);

  /* ── All available item types (for admin panel) ─────────────── */
  const allTypes = useMemo(() => {
    const set = new Set();
    warehouseFiltered.forEach(r => r.reps.forEach(rep =>
      rep.items.forEach(item => { if (item.itemType) set.add(item.itemType); })
    ));
    return [...set].sort();
  }, [warehouseFiltered]);

  /* ── Step 2: available filter options (from warehouse-filtered) */
  const filterOptions = useMemo(() => {
    const regionSet = new Set();
    const monthSet  = new Set();
    const yearSet   = new Set();
    const daySet    = new Set();
    const m = filterMonth ? Number(filterMonth) : null;
    const y = filterYear  ? Number(filterYear)  : null;
    warehouseFiltered.forEach(region => {
      regionSet.add(region.regionName);
      region.reps.forEach(rep => rep.items.forEach(item => {
        if (item.date) {
          const parts = item.date.split('/');
          if (parts.length === 3) {
            const id = Number(parts[0]), im = Number(parts[1]), iy = Number(parts[2]);
            monthSet.add(im);
            yearSet.add(iy);
            // Show days only for the selected month/year context
            if ((!m || m === im) && (!y || y === iy)) daySet.add(id);
          }
        }
      }));
    });
    return {
      regions: [...regionSet].sort(),
      months:  [...monthSet].sort((a,b) => a - b),
      years:   [...yearSet].sort((a,b) => a - b),
      days:    [...daySet].sort((a,b) => a - b),
    };
  }, [warehouseFiltered, filterMonth, filterYear]);

  const hasDateData    = filterOptions.months.length > 0;
  const hasActiveFilter = filterRegion || filterDay || filterMonth || filterYear || filterFrom || filterTo;

  /* ── Step 3: apply region + date filters ────────────────────── */
  const regions = useMemo(() => {
    let result = warehouseFiltered;

    // Saved-regions filter (server-persisted, admin-only — empty = show all)
    if (savedRegions.length > 0) {
      result = result.filter(r => savedRegions.includes(r.regionName));
    }

    // Per-session region dropdown filter
    if (filterRegion) result = result.filter(r => r.regionName === filterRegion);

    // Day / Month / Year filter — rebuild aggregates per rep/region
    if (filterDay || filterMonth || filterYear) {
      const d = filterDay   ? Number(filterDay)   : null;
      const m = filterMonth ? Number(filterMonth) : null;
      const y = filterYear  ? Number(filterYear)  : null;

      result = result.map(region => {
        const filteredReps = region.reps.map(rep => {
          const filteredItems = rep.items.filter(item => {
            if (!item.date) return true;
            const parts = item.date.split('/');
            if (parts.length !== 3) return true;
            const id = Number(parts[0]), im = Number(parts[1]), iy = Number(parts[2]);
            if (d && id !== d) return false;
            if (m && im !== m) return false;
            if (y && iy !== y) return false;
            return true;
          });
          if (!filteredItems.length) return null;
          const rQty   = filteredItems.reduce((s,i) => s + i.qty,   0);
          const rTotal = filteredItems.reduce((s,i) => s + i.total, 0);
          return { ...rep, items: filteredItems, qty: rQty, total: rTotal,
            avgPrice: rQty !== 0 ? rTotal / Math.abs(rQty) : 0 };
        }).filter(Boolean);

        if (!filteredReps.length) return null;
        const rgQty   = filteredReps.reduce((s,r) => s + r.qty,   0);
        const rgTotal = filteredReps.reduce((s,r) => s + r.total, 0);
        return { ...region, reps: filteredReps, qty: rgQty, total: rgTotal,
          avgPrice: rgQty !== 0 ? rgTotal / Math.abs(rgQty) : 0,
          repsCount: filteredReps.length };
      }).filter(Boolean);
    }

    // Date range filter (from / to) — DD/MM/YYYY → compared as YYYY-MM-DD string
    if (filterFrom || filterTo) {
      result = result.map(region => {
        const filteredReps = region.reps.map(rep => {
          const filteredItems = rep.items.filter(item => {
            if (!item.date) return true;
            const parts = item.date.split('/');
            if (parts.length !== 3) return true;
            const d = `${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}`;
            if (filterFrom && d < filterFrom) return false;
            if (filterTo   && d > filterTo)   return false;
            return true;
          });
          if (!filteredItems.length) return null;
          const rQty   = filteredItems.reduce((s,i) => s + i.qty,   0);
          const rTotal = filteredItems.reduce((s,i) => s + i.total, 0);
          return { ...rep, items: filteredItems, qty: rQty, total: rTotal,
            avgPrice: rQty !== 0 ? rTotal / Math.abs(rQty) : 0 };
        }).filter(Boolean);
        if (!filteredReps.length) return null;
        const rgQty   = filteredReps.reduce((s,r) => s + r.qty,   0);
        const rgTotal = filteredReps.reduce((s,r) => s + r.total, 0);
        return { ...region, reps: filteredReps, qty: rgQty, total: rgTotal,
          avgPrice: rgQty !== 0 ? rgTotal / Math.abs(rgQty) : 0,
          repsCount: filteredReps.length };
      }).filter(Boolean);
    }

    // Type filter — applied globally for all users (savedTypes empty = show all)
    if (savedTypes.length > 0) {
      result = result.map(region => {
        const filteredReps = region.reps.map(rep => {
          const filteredItems = rep.items.filter(item =>
            savedTypes.includes(item.itemType)
          );
          if (!filteredItems.length) return null;
          const rQty   = filteredItems.reduce((s,i) => s + i.qty,   0);
          const rTotal = filteredItems.reduce((s,i) => s + i.total, 0);
          return { ...rep, items: filteredItems, qty: rQty, total: rTotal,
            avgPrice: rQty !== 0 ? rTotal / Math.abs(rQty) : 0 };
        }).filter(Boolean);
        if (!filteredReps.length) return null;
        const rgQty   = filteredReps.reduce((s,r) => s + r.qty,   0);
        const rgTotal = filteredReps.reduce((s,r) => s + r.total, 0);
        return { ...region, reps: filteredReps, qty: rgQty, total: rgTotal,
          avgPrice: rgQty !== 0 ? rgTotal / Math.abs(rgQty) : 0,
          repsCount: filteredReps.length };
      }).filter(Boolean);
    }


    return result;
  }, [warehouseFiltered, savedRegions, filterRegion, filterDay, filterMonth, filterYear, filterFrom, filterTo, savedTypes]);

  /* ── Step 4: KPIs always reflect visible filtered regions ────── */
  const kpi = useMemo(() => {
    const allItems = regions.flatMap(r => r.reps.flatMap(p => p.items));
    const negItems = allItems.filter(i => i.total < 0);
    return {
      ...rawKpi,
      totalRevenue: allItems.reduce((s,i) => s + i.total, 0),
      totalQty:     allItems.reduce((s,i) => s + i.qty,   0),
      totalReturns: Math.abs(negItems.reduce((s,i) => s + i.total, 0)),
      // Good / bad split (cr=580); null when the split isn't available.
      retGoodQty: retSum(allItems, 'goodRet'), retGoodVal: retSum(allItems, 'goodVal'),
      retBadQty:  retSum(allItems, 'badRet'),  retBadVal:  retSum(allItems, 'badVal'),
      invoiceCount: invCount(allItems),
      customerCount: custCount(allItems),
      regionsCount: regions.length,
      repsCount:    new Set(regions.flatMap(r => r.reps.map(p => p.repName))).size,
      topRegion:    regions[0]?.regionName || '—',
      topRep:       regions[0]?.reps[0]?.repName || '—',
    };
  }, [regions, rawKpi]);

  return (
    <div className="srp-tab-content">

      {/* Toolbar */}
      <div className="srp-toolbar srp-no-print">
        {/* Warehouse toggle — only for admin/manager roles with full regional view */}
        {isFullView && (
          <button
            className={`srp-btn srp-btn--toggle${excludeWarehouse ? ' srp-btn--toggle-active' : ''}`}
            onClick={() => setExcludeWarehouse(v => !v)}
            title={excludeWarehouse ? 'مخزن دجاج حي مستثنى' : 'اضغط لاستثناء مخزن دجاج حي'}
          >
            <EyeOff size={14}/>
            {excludeWarehouse ? 'مخزن دجاج حي: مستثنى' : 'مخزن دجاج حي: مُدرج'}
          </button>
        )}

        {/* Region filter button — admin sees edit panel, others see passive badge */}
        <div className="srp-type-filter-wrap" ref={regionFilterRef}>
          {isAdmin ? (
            <button
              className={`srp-btn srp-btn--region${savedRegions.length ? ' srp-btn--region-active' : ''}`}
              onClick={openRegionPanel}
            >
              <MapPin size={14}/>
              فلتر المناطق
              {savedRegions.length > 0 && (
                <span className="srp-type-badge-count">{savedRegions.length}</span>
              )}
            </button>
          ) : (
            savedRegions.length > 0 && (
              <span className="srp-type-passive-badge srp-type-passive-badge--region">
                <MapPin size={12}/> {savedRegions.length} منطقة مفعّلة
              </span>
            )
          )}

          {/* Multi-select panel (admin only) */}
          {regionFilterOpen && isAdmin && (
            <div className="srp-type-panel">
              <div className="srp-type-panel-hdr">
                <MapPin size={14}/>
                <span>اختر المناطق المعروضة</span>
                <button className="srp-type-panel-close" onClick={() => setRegionFilterOpen(false)}>
                  <X size={14}/>
                </button>
              </div>
              <p className="srp-type-panel-hint">يُطبَّق على جميع المستخدمين · فارغ = الكل</p>

              <div className="srp-type-list">
                <label className="srp-type-item srp-type-item--all">
                  <input
                    type="checkbox"
                    checked={draftRegions.length === 0}
                    onChange={() => setDraftRegions([])}
                    className="srp-type-checkbox"
                  />
                  <span className="srp-type-label">الكل (بدون فلتر)</span>
                </label>
                <div className="srp-type-divider"/>
                {allRegions.map(reg => (
                  <label key={reg} className="srp-type-item">
                    <input
                      type="checkbox"
                      checked={draftRegions.includes(reg)}
                      onChange={() => toggleDraftRegion(reg)}
                      className="srp-type-checkbox"
                    />
                    <span className="srp-type-dot" style={{ background: '#7c3aed' }}/>
                    <span className="srp-type-label">📍 {reg}</span>
                  </label>
                ))}
              </div>

              <div className="srp-type-panel-footer">
                <button className="srp-type-save" onClick={saveRegionFilter} disabled={regionSaving}>
                  <Check size={13}/> {regionSaving ? 'جارٍ الحفظ…' : 'حفظ للجميع'}
                </button>
                <button className="srp-type-reset" onClick={resetRegionFilter} disabled={regionSaving}>
                  إظهار الكل
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Type filter button — admin sees edit panel, others see passive badge */}
        <div className="srp-type-filter-wrap" ref={typeFilterRef}>
          {isAdmin ? (
            <button
              className={`srp-btn srp-btn--type${savedTypes.length ? ' srp-btn--type-active' : ''}`}
              onClick={openTypePanel}
            >
              <SlidersHorizontal size={14}/>
              فلتر النوع
              {savedTypes.length > 0 && (
                <span className="srp-type-badge-count">{savedTypes.length}</span>
              )}
            </button>
          ) : (
            savedTypes.length > 0 && (
              <span className="srp-type-passive-badge">
                <SlidersHorizontal size={12}/> {savedTypes.length} نوع مفعّل
              </span>
            )
          )}

          {/* Multi-select panel (admin only) */}
          {typeFilterOpen && isAdmin && (
            <div className="srp-type-panel">
              <div className="srp-type-panel-hdr">
                <SlidersHorizontal size={14}/>
                <span>اختر الأنواع المعروضة</span>
                <button className="srp-type-panel-close" onClick={() => setTypeFilterOpen(false)}>
                  <X size={14}/>
                </button>
              </div>
              <p className="srp-type-panel-hint">يُطبَّق على جميع المستخدمين · فارغ = الكل</p>

              <div className="srp-type-list">
                <label className="srp-type-item srp-type-item--all">
                  <input
                    type="checkbox"
                    checked={draftTypes.length === 0}
                    onChange={() => setDraftTypes([])}
                    className="srp-type-checkbox"
                  />
                  <span className="srp-type-label">الكل (بدون فلتر)</span>
                </label>
                <div className="srp-type-divider"/>
                {allTypes.map(t => (
                  <label key={t} className="srp-type-item">
                    <input
                      type="checkbox"
                      checked={draftTypes.includes(t)}
                      onChange={() => toggleDraftType(t)}
                      className="srp-type-checkbox"
                    />
                    <span className="srp-type-dot" style={{ background: typeColor(t) }}/>
                    <span className="srp-type-label">{t || '—'}</span>
                  </label>
                ))}
              </div>

              <div className="srp-type-panel-footer">
                <button className="srp-type-save" onClick={saveTypeFilter} disabled={typeSaving}>
                  <Check size={13}/> {typeSaving ? 'جارٍ الحفظ…' : 'حفظ للجميع'}
                </button>
                <button className="srp-type-reset" onClick={resetTypeFilter} disabled={typeSaving}>
                  إظهار الكل
                </button>
              </div>
            </div>
          )}
        </div>

        <button className="srp-btn srp-btn--refresh" onClick={handleRefresh} disabled={refreshing || isLoading}>
          <RefreshCw size={14} className={refreshing ? 'srp-spin' : ''}/>
          {refreshing ? 'جارٍ التحديث…' : 'تحديث'}
        </button>
        <button className="srp-btn srp-btn--excel" onClick={handleExcelExport}
          disabled={excelExporting || isLoading || regions.length === 0}>
          <FileDown size={14}/>
          {excelExporting ? 'جارٍ التصدير…' : 'Excel'}
        </button>
        <button className="srp-btn srp-btn--print" onClick={handlePrint}>
          <Printer size={14}/> PDF
        </button>
      </div>

      {/* Error */}
      {error && <div className="srp-error">⚠️ تعذّر الاتصال بـ NetSuite — يتم عرض آخر بيانات محفوظة.</div>}

      {/* Date range badge — monthly only */}
      {isMonthly && rawKpi.dateRange && (
        <div className="srp-date-range srp-no-print">
          📅 نطاق البيانات: <strong>{rawKpi.dateRange.from}</strong> — <strong>{rawKpi.dateRange.to}</strong>
        </div>
      )}

      {/* Active custom date-range badge — monthly only */}
      {isMonthly && (filterFrom || filterTo) && (
        <div className="srp-date-range srp-date-range--custom srp-no-print">
          🔍 الفترة المحددة:&nbsp;
          <strong>{filterFrom ? new Date(filterFrom).toLocaleDateString('ar-SA-u-nu-latn', {day:'numeric',month:'long',year:'numeric'}) : '…'}</strong>
          &nbsp;—&nbsp;
          <strong>{filterTo   ? new Date(filterTo  ).toLocaleDateString('ar-SA-u-nu-latn', {day:'numeric',month:'long',year:'numeric'}) : '…'}</strong>
          {filterFrom && filterTo && (() => {
            const days = Math.round((new Date(filterTo) - new Date(filterFrom)) / 86400000) + 1;
            return <span className="srp-date-range-days"> ({days} يوم)</span>;
          })()}
          <button className="srp-date-range-clear" onClick={() => { setFilterFrom(''); setFilterTo(''); }}>✕</button>
        </div>
      )}


      {/* Category filter note */}
      <div className="srp-cat-note srp-no-print">
        <span className="srp-cat-note-icon">ℹ️</span>
        تقرير NetSuite لا يحتوي على بيانات تصنيف العملاء — للتصفية حسب نوع العميل استخدم&nbsp;
        <a href="/sales-activity" className="srp-cat-note-link">تقرير العملاء</a>
      </div>

      {/* Filters */}
      {!isLoading && (filterOptions.regions.length > 1 || hasDateData) && (
        <div className="srp-filters srp-no-print">
          {/* Region */}
          {filterOptions.regions.length > 1 && (
            <div className="srp-filter-group">
              <label className="srp-filter-label">📍 المنطقة</label>
              <select className="srp-filter-select" value={filterRegion} onChange={e => setFilterRegion(e.target.value)}>
                <option value="">الكل</option>
                {filterOptions.regions.map(r => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
            </div>
          )}

          {/* Month — only if date data exists */}
          {hasDateData && (
            <div className="srp-filter-group">
              <label className="srp-filter-label">🗓 الشهر</label>
              <select className="srp-filter-select" value={filterMonth} onChange={e => { setFilterMonth(e.target.value); setFilterDay(''); }}>
                <option value="">الكل</option>
                {filterOptions.months.map(m => (
                  <option key={m} value={m}>{MONTH_NAMES[m] || m}</option>
                ))}
              </select>
            </div>
          )}

          {/* Year — only if date data exists */}
          {hasDateData && filterOptions.years.length > 1 && (
            <div className="srp-filter-group">
              <label className="srp-filter-label">📆 السنة</label>
              <select className="srp-filter-select" value={filterYear} onChange={e => { setFilterYear(e.target.value); setFilterDay(''); }}>
                <option value="">الكل</option>
                {filterOptions.years.map(y => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </div>
          )}

          {/* Day — only if date data exists */}
          {hasDateData && filterOptions.days.length > 1 && (
            <div className="srp-filter-group">
              <label className="srp-filter-label">📅 اليوم</label>
              <select className="srp-filter-select" value={filterDay} onChange={e => setFilterDay(e.target.value)}>
                <option value="">الكل</option>
                {filterOptions.days.map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </div>
          )}

          {/* ── Date range — monthly only ── */}
          {isMonthly && (<>
            <div className="srp-filter-divider" />
            <div className="srp-filter-group">
              <label className="srp-filter-label">🗓 من تاريخ</label>
              <input
                type="date"
                className="srp-filter-select srp-filter-date"
                value={filterFrom}
                max={filterTo || undefined}
                onChange={e => setFilterFrom(e.target.value)}
              />
            </div>
            <div className="srp-filter-group">
              <label className="srp-filter-label">🗓 إلى تاريخ</label>
              <input
                type="date"
                className="srp-filter-select srp-filter-date"
                value={filterTo}
                min={filterFrom || undefined}
                onChange={e => setFilterTo(e.target.value)}
              />
            </div>
          </>)}

          {/* Reset */}
          {hasActiveFilter && (
            <button className="srp-filter-reset" onClick={() => {
              setFilterRegion(''); setFilterDay('');
              setFilterMonth(''); setFilterYear('');
              setFilterFrom('');  setFilterTo('');
              setFilterCustCats(new Set());
            }}>
              ✕ إعادة تعيين
            </button>
          )}

          {/* Active count */}
          {hasActiveFilter && (
            <span className="srp-filter-count">
              {regions.length} منطقة · {regions.reduce((s,r) => s + r.repsCount, 0)} مندوب
            </span>
          )}
        </div>
      )}

      {showRet && rawKpi.returnsSplit?.source === 'failed' && (
        <div className="srp-ret-warn srp-no-print">
          ⚠️ تعذّر جلب تقرير المرتجعات التالفة من NetSuite (cr=580) — أعمدة المرتجع التالف / السليم غير متاحة حالياً.
        </div>
      )}
      {/* KPIs */}
      <div className="srp-kpi-row">
        <KpiCard icon={<TrendingUp size={20}/>} label="إجمالي المبيعات (صافي)"
          value={isLoading ? undefined : (kpi.totalRevenue ?? 0) < 0
            ? <span className="srp-neg">{fmtKpi(Math.abs(kpi.totalRevenue))} ر.س −</span>
            : `${fmtKpi(kpi.totalRevenue ?? 0)} ر.س`}
          color="#1d4ed8" loading={isLoading} />
        <KpiCard icon={<Package size={20}/>} label="إجمالي الكميات (صافي)"
          value={isLoading ? undefined : (kpi.totalQty ?? 0) < 0
            ? <span className="srp-neg">{fmtKpi(Math.abs(kpi.totalQty))} قطعة −</span>
            : `${fmtKpi(kpi.totalQty ?? 0)} قطعة`}
          color="#059669" loading={isLoading} />
        <KpiCard icon={<MapPin size={20}/>} label="عدد المناطق"
          value={kpi.regionsCount || '—'} sub={kpi.topRegion ? `الأفضل: ${kpi.topRegion}` : undefined}
          color="#7c3aed" loading={isLoading} />
        <KpiCard icon={<Users size={20}/>} label="عدد المناديب"
          value={kpi.repsCount || '—'} sub={kpi.topRep ? `الأعلى: ${kpi.topRep}` : undefined}
          color="#0891b2" loading={isLoading} />
        <KpiCard icon={<FileText size={20}/>} label="عدد الفواتير"
          value={kpi.invoiceCount == null ? '—' : fmtInv(kpi.invoiceCount)}
          sub={kpi.invoiceCount == null ? 'التقرير بدون Transaction ID' : 'فواتير غير مكررة'}
          color="#4f46e5" loading={isLoading} />
        <KpiCard icon={<Users size={20}/>} label={custColLabel}
          value={kpi.customerCount == null ? '—' : fmtInv(kpi.customerCount)}
          sub={kpi.customerCount == null ? 'التقرير بدون External Id' : 'عملاء غير مكررين'}
          color="#0f766e" loading={isLoading} />
        {kpi.retGoodQty != null || kpi.retBadQty != null ? (<>
          <KpiCard icon={<RotateCcw size={20}/>} label="مرتجعات صالحة"
            value={`${fmtKpi(kpi.retGoodQty)} قطعة`} sub={`القيمة: ${fmtKpi(kpi.retGoodVal)} ر.س`}
            color="#16a34a" loading={isLoading} />
          <KpiCard icon={<RotateCcw size={20}/>} label="مرتجعات تالفة"
            value={`${fmtKpi(kpi.retBadQty)} قطعة`} sub={`القيمة: ${fmtKpi(kpi.retBadVal)} ر.س`}
            color="#dc2626" loading={isLoading} />
        </>) : (
          <KpiCard icon={<RotateCcw size={20}/>} label="المرتجعات"
            value={`${fmtKpi(kpi.totalReturns)} ر.س`} color="#dc2626" loading={isLoading} />
        )}
        <KpiCard icon={<Award size={20}/>} label="متوسط المبيعات / مندوب"
          value={kpi.repsCount ? `${fmtKpi((kpi.totalQty||0) / kpi.repsCount)} قطعة` : '—'}
          sub={kpi.repsCount ? `القيمة: ${fmtKpi((kpi.totalRevenue||0) / kpi.repsCount)} ر.س` : undefined}
          color="#d97706" loading={isLoading} />
      </div>

      {/* Matrix Table */}
      <FsWrap className="srp-table-wrap" title={`تقرير المبيعات ${isMonthly ? 'الشهرية' : 'اليوم'}`}>
        {isLoading ? (
          <div className="srp-loading"><RefreshCw size={24} className="srp-spin"/><span>جارٍ تحميل البيانات من NetSuite…</span></div>
        ) : regions.length === 0 ? (
          <div className="srp-empty">لا توجد بيانات متاحة</div>
        ) : (
          <table className="srp-table srp-table--main srp-table--frozen">
            <thead>
              <tr className="srp-thead-row">
                <SortTh k="name" className="srp-th srp-th-name">المنطقة / المندوب / العميل / الصنف</SortTh>
                <SortTh k="type" className="srp-th srp-th-type">النوع</SortTh>
                <SortTh k="qty" className="srp-th srp-th-num">الكمية</SortTh>
                <SortTh k="total" className="srp-th srp-th-num srp-th-total">الإجمالي (ر.س)</SortTh>
                <SortTh k="inv" className="srp-th srp-th-num srp-th-inv">عدد الفواتير</SortTh>
                <SortTh k="cust" className="srp-th srp-th-num srp-th-inv">{custColLabel}</SortTh>
                {showRet && <SortTh k="bad" className="srp-th srp-th-num srp-th-bad">مرتجع تالف<br/><small>BAD RETURN</small></SortTh>}
                {showRet && <SortTh k="good" className="srp-th srp-th-num srp-th-good">مرتجع سليم<br/><small>GOOD RETURN</small></SortTh>}
                <SortTh k="asp" className="srp-th srp-th-num srp-th-avg">متوسط السعر</SortTh>
              </tr>
            </thead>
            <tbody>
              {sortLevel(regions, tblSort, r => r.reps.flatMap(p => p.items), r => r.regionName).map(region => (
                <RegionBlock key={region.regionName} region={region} rank={regions.indexOf(region)} showRet={showRet} sort={tblSort} />
              ))}
            </tbody>
            <tfoot>
              <tr className="srp-tfoot-row">
                <td className="srp-td"><strong>الإجمالي الكلي (صافي)</strong></td>
                <td className="srp-td" />
                <td className="srp-td srp-td-num"><NetVal n={regions.reduce((s,r)=>s+r.qty,0)} isQty bold /></td>
                <td className="srp-td srp-td-num srp-td-total">
                  <NetVal n={regions.reduce((s,r)=>s+r.total,0)} bold />
                  <span className="srp-tfoot-unit"> ر.س</span>
                </td>
                <td className="srp-td srp-td-num srp-td-inv"><strong>{fmtInv(kpi.invoiceCount)}</strong></td>
                <td className="srp-td srp-td-num srp-td-inv"><strong>{fmtInv(kpi.customerCount)}</strong></td>
                {showRet && <RetCells items={regions.flatMap(r => r.reps.flatMap(p => p.items))} cls="srp-bold" />}
                <td className="srp-td srp-td-num srp-td-avg">
                  <strong>{kpi.totalQty ? fmtC(kpi.totalRevenue / Math.abs(kpi.totalQty)) : '—'}</strong>
                </td>
              </tr>
            </tfoot>
          </table>
        )}
      </FsWrap>

      {/* Item × region matrix — items, with their reps underneath */}
      {!isLoading && regions.length > 0 && <ItemMatrixSection regions={regions} />}

      {/* ASP trend per branch / rep (monthly feed only — needs dated lines) */}
      {!isLoading && regions.length > 0 && <AspTrendSection regions={regions} />}

      {/* Performance Section */}
      {!isLoading && regions.length > 0 && <PerfSection regions={regions} />}

    </div>
  );
}

/* ══════════════════════════════════════════════════════════════
   BRANCH SUMMARY TAB — drillable Branch → Rep → Category → Customer,
   built from our own sales_activity + payments + quality_issues, not
   the live NetSuite feed the other two tabs use. See the backend route's
   header comment for why Free/Good Return/Expire are absent rather than
   shown as zero.
   ══════════════════════════════════════════════════════════════ */
const BS_LEVEL_LABEL = { branch: 'المنطقة', rep: 'المندوب', category: 'فئة العميل', customer: 'العميل' };
const BS_LEVELS_FE = ['branch', 'rep', 'category', 'customer'];

/* First day of the month → today (if the current month) or the month's
   last day — a sane default for the calendar range the first time it's
   opened, same convention as the coverage page's visits-range picker. */
function monthBoundsSRP(year, month) {
  const today   = new Date();
  const isCur   = today.getFullYear() === year && today.getMonth() + 1 === month;
  const lastDay = isCur ? today.getDate() : new Date(year, month, 0).getDate();
  const pad = n => String(n).padStart(2, '0');
  return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(lastDay)}` };
}

/* «نوع الصنف» multi-select — empty = all item types. «فقط» picks one in a click. */
function ItemCatMultiSelect({ options, selected, onChange }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const onDoc = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);
  const toggle = v => onChange(selected.includes(v) ? selected.filter(x => x !== v) : [...selected, v]);
  const label = !selected.length ? 'كل الأصناف'
    : selected.length === 1 ? selected[0] : `${selected.length} أنواع أصناف`;
  return (
    <div className="srp-ms" ref={ref}>
      <button type="button" className="srp-filter-select srp-ms__btn" onClick={() => setOpen(o => !o)} title={selected.join('، ')}>
        <span className="srp-ms__lbl">{label}</span> <span className="srp-ms__caret">▾</span>
      </button>
      {open && (
        <div className="srp-ms__panel">
          <div className="srp-ms__actions">
            <button type="button" onClick={() => onChange([])}>الكل</button>
            <button type="button" onClick={() => onChange([...options])}>تحديد الكل</button>
          </div>
          {options.map(o => (
            <div key={o} className="srp-ms__opt">
              <label>
                <input type="checkbox" checked={selected.includes(o)} onChange={() => toggle(o)} />
                <span>{o}</span>
              </label>
              <button type="button" className="srp-ms__only" onClick={() => onChange([o])}>فقط</button>
            </div>
          ))}
          {!options.length && <div className="srp-ms__empty">لا توجد أصناف</div>}
        </div>
      )}
    </div>
  );
}

function BranchSummaryTab() {
  const now = new Date();
  const [year,      setYear]      = useState(now.getFullYear());
  const [fromMonth, setFromMonth] = useState(1);
  const [toMonth,   setToMonth]   = useState(now.getMonth() + 1);

  /* Calendar range — an alternative to year/from-month/to-month, not an
     addition to it: when active it overrides them entirely and can span
     multiple months or years, since the backend rebuilds a real date from
     sales_activity's report_year/month_num/day instead of matching whole
     months. */
  const [useDateRange, setUseDateRange] = useState(false);
  const defaultRangeSRP = monthBoundsSRP(now.getFullYear(), now.getMonth() + 1);
  const [dateFrom, setDateFrom] = useState(defaultRangeSRP.from);
  const [dateTo,   setDateTo]   = useState(defaultRangeSRP.to);
  const rangeInvalid = useDateRange && dateFrom && dateTo && dateTo < dateFrom;

  /* Drill path — each entry is the {level, value, label} picked to get
     here; params sent to the API are just the flattened branch/rep/
     category from this stack. */
  const [path, setPath] = useState([]); // [{level:'branch', value:'Riyadh', label:'حائل - Hail'}, ...]

  const level    = path.length === 0 ? 'branch' : BS_LEVELS_FE[path.length];
  const branch   = path[0]?.value;
  const rep      = path[1]?.value;
  const category = path[2]?.value;

  // «نوع الصنف» — item categories to keep; empty = all
  const [itemCats, setItemCats] = useState([]);
  const { data: itemCatData } = useQuery({
    queryKey: ['srp-item-categories'],
    queryFn:  () => client.get('/sales-report/branch-summary/item-categories').then(r => r.data),
    staleTime: 10 * 60 * 1000,
  });
  const itemCatOptions = itemCatData?.categories || [];

  const params = new URLSearchParams({ level });
  itemCats.forEach(c => params.append('item_cat', c));
  if (useDateRange) { params.set('date_from', dateFrom); params.set('date_to', dateTo); }
  else { params.set('year', year); params.set('from_month', fromMonth); params.set('to_month', toMonth); }
  if (branch)   params.set('branch', branch);
  if (rep)      params.set('rep', rep);
  if (category) params.set('category', category);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['srp-branch-summary', useDateRange, useDateRange ? dateFrom : year,
               useDateRange ? dateTo : fromMonth, toMonth, level, branch, rep, category, itemCats.join('|')],
    queryFn:  () => client.get(`/sales-report/branch-summary?${params}`).then(r => r.data),
    enabled:  !rangeInvalid,
    staleTime: 2 * 60 * 1000,
  });

  /* ── Item-category breakdown — same scope/filters as the table above ── */
  const catParams = new URLSearchParams();
  if (useDateRange) { catParams.set('date_from', dateFrom); catParams.set('date_to', dateTo); }
  else { catParams.set('year', year); catParams.set('from_month', fromMonth); catParams.set('to_month', toMonth); }
  if (branch)   catParams.set('branch', branch);
  if (rep)      catParams.set('rep', rep);
  if (category) catParams.set('category', category);

  const { data: catData, isLoading: catLoading } = useQuery({
    queryKey: ['srp-category-summary', useDateRange, useDateRange ? dateFrom : year,
               useDateRange ? dateTo : fromMonth, toMonth, branch, rep, category],
    queryFn:  () => client.get(`/sales-report/category-summary?${catParams}`).then(r => r.data),
    enabled:  !rangeInvalid,
    staleTime: 2 * 60 * 1000,
  });
  const catRows = catData?.rows || [];
  const catTotals = catData?.totals;

  const drillInto = row => {
    if (!row.drillable) return;
    setPath(p => [...p, { level, value: row.customer_code ?? row.label, label: row.label }]);
  };
  const goToDepth = depth => setPath(p => p.slice(0, depth));

  const t = data?.totals;
  const rows = data?.rows || [];

  const periodLabel = useDateRange
    ? `${dateFrom} → ${dateTo}`
    : `${MONTH_NAMES[fromMonth]}–${MONTH_NAMES[toMonth]} ${year}`;

  const handleExport = () => {
    if (!data) return;
    const wb = XLSX.utils.book_new();
    const header = [BS_LEVEL_LABEL[level], 'الكمية', 'القيمة', 'متوسط السعر', 'التوالف',
      'توالف الجودة', 'العملاء', 'التحصيل'];
    const body = rows.map(r => [r.label, r.qty, Math.round(r.value), r.avg_price, r.returns,
      r.quality_issue ?? '', r.customers, Math.round(r.collections)]);
    const totalRow = ['الإجمالي', t.qty, Math.round(t.value), t.avg_price, t.returns,
      t.quality_issue ?? '', t.customers, Math.round(t.collections)];
    const filterRows = itemCats.length ? [['نوع الصنف', itemCats.join('، ')], []] : [];
    const ws = XLSX.utils.aoa_to_sheet([...filterRows, header, ...body, totalRow]);
    ws['!cols'] = header.map(() => ({ wch: 16 }));
    XLSX.utils.book_append_sheet(wb, ws, 'ملخص المبيعات');
    XLSX.writeFile(wb, `ملخص_المبيعات_${periodLabel.replace(/\s/g, '')}.xlsx`);
  };

  const handlePrint = () => {
    const prev = document.title;
    document.title = `ملخص المبيعات — ${periodLabel}`;
    window.print();
    window.onafterprint = () => { document.title = prev; window.onafterprint = null; };
  };

  return (
    <div className="srp-tab-content">
      {/* ── Filters ── */}
      <div className="srp-filters srp-no-print">
        <label className="srp-range-toggle">
          <input type="checkbox" checked={useDateRange}
                 onChange={e => { setUseDateRange(e.target.checked); setPath([]); }} />
          فترة محددة بالتاريخ
        </label>

        {useDateRange ? (
          <>
            <div className="srp-filter-group">
              <label className="srp-filter-label">من تاريخ</label>
              <input type="date" className="srp-filter-select" value={dateFrom} max={dateTo || undefined}
                     onChange={e => { setDateFrom(e.target.value); setPath([]); }} />
            </div>
            <div className="srp-filter-group">
              <label className="srp-filter-label">إلى تاريخ</label>
              <input type="date" className="srp-filter-select" value={dateTo} min={dateFrom || undefined}
                     onChange={e => { setDateTo(e.target.value); setPath([]); }} />
            </div>
          </>
        ) : (
          <>
            <div className="srp-filter-group">
              <label className="srp-filter-label">السنة</label>
              <select className="srp-filter-select" value={year} onChange={e => { setYear(Number(e.target.value)); setPath([]); }}>
                {[year - 1, year, year + 1].map(y => <option key={y} value={y}>{y}</option>)}
              </select>
            </div>
            <div className="srp-filter-group">
              <label className="srp-filter-label">من شهر</label>
              <select className="srp-filter-select" value={fromMonth} onChange={e => { setFromMonth(Number(e.target.value)); setPath([]); }}>
                {Object.entries(MONTH_NAMES).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
            <div className="srp-filter-group">
              <label className="srp-filter-label">إلى شهر</label>
              <select className="srp-filter-select" value={toMonth} onChange={e => { setToMonth(Number(e.target.value)); setPath([]); }}>
                {Object.entries(MONTH_NAMES).filter(([v]) => Number(v) >= fromMonth).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
          </>
        )}

        <div className="srp-filter-group">
          <label className="srp-filter-label">نوع الصنف</label>
          <ItemCatMultiSelect options={itemCatOptions} selected={itemCats} onChange={setItemCats} />
        </div>

        <button className="srp-btn srp-btn--excel" onClick={handleExport} disabled={!data}>
          <FileDown size={14}/> تصدير Excel
        </button>
        <button className="srp-btn srp-btn--print" onClick={handlePrint} disabled={!data}>
          <Printer size={14}/> طباعة PDF
        </button>
      </div>

      {rangeInvalid && (
        <div className="srp-error">نطاق التاريخ غير صحيح — «إلى» قبل «من».</div>
      )}

      {/* ── Breadcrumb ── */}
      {path.length > 0 && (
        <div className="srp-breadcrumb srp-no-print">
          <button className="srp-breadcrumb__crumb" onClick={() => goToDepth(0)}>الكل</button>
          {path.map((p, i) => (
            <React.Fragment key={i}>
              <ChevronLeft size={13}/>
              <button className="srp-breadcrumb__crumb" onClick={() => goToDepth(i + 1)}>{p.label}</button>
            </React.Fragment>
          ))}
        </div>
      )}

      {isError && (
        <div className="srp-error">
          خطأ في تحميل البيانات{error?.response?.data?.error ? ` — ${error.response.data.error}` : ''}
        </div>
      )}

      {/* ── KPI cards ── */}
      <div className="srp-kpi-row">
        <KpiCard icon={<Package size={18}/>}     label="الكمية"        value={t ? fmtKpi(t.qty) : '—'} loading={isLoading} color="#1d4ed8"/>
        <KpiCard icon={<DollarSign size={18}/>}  label="القيمة"        value={t ? fmtKpi(t.value) : '—'} loading={isLoading} color="#059669"/>
        <KpiCard icon={<TrendingUp size={18}/>}  label="متوسط السعر"   value={t ? fmtC(t.avg_price) : '—'} loading={isLoading} color="#7c3aed"/>
        <KpiCard icon={<RotateCcw size={18}/>}   label="التوالف"       value={t ? fmtKpi(t.returns) : '—'} loading={isLoading} color="#dc2626"/>
        <KpiCard icon={<ShieldAlert size={18}/>} label="توالف الجودة"
                 value={t ? (t.quality_issue != null ? fmtKpi(t.quality_issue) : '—') : '—'}
                 loading={isLoading} color="#ea580c"/>
        <KpiCard icon={<Users size={18}/>}       label="العملاء"       value={t ? fmtKpi(t.customers) : '—'} loading={isLoading} color="#0891b2"/>
        <KpiCard icon={<Wallet size={18}/>}      label="التحصيل"       value={t ? fmtKpi(t.collections) : '—'} loading={isLoading} color="#be185d"/>
      </div>

      {/* ── Table ── */}
      <div className="srp-table-wrap">
        <table className="srp-table">
          <thead>
            <tr>
              <th>{BS_LEVEL_LABEL[level]}</th>
              <th>الكمية</th>
              <th>القيمة</th>
              <th>متوسط السعر</th>
              <th>التوالف</th>
              <th>توالف الجودة</th>
              <th>العملاء</th>
              <th>التحصيل</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i} className={r.drillable ? 'srp-row--drillable' : ''}
                  onClick={() => drillInto(r)}
                  title={r.drillable ? `اضغط للانتقال إلى ${BS_LEVEL_LABEL[data.meta.next_level]}` : undefined}>
                <td className="srp-td-name">{r.label}</td>
                <td>{fmt(r.qty)}</td>
                <td>{fmtR0(r.value)}</td>
                <td>{fmtC(r.avg_price)}</td>
                <td>{r.returns > 0 ? fmt(r.returns) : <span className="srp-dash">—</span>}</td>
                <td>{r.quality_issue != null ? (r.quality_issue > 0 ? fmt(r.quality_issue) : <span className="srp-dash">—</span>) : <span className="srp-dash" title="غير متاحة على هذا المستوى">—</span>}</td>
                <td>{fmt(r.customers)}</td>
                <td>{fmtR0(r.collections)}</td>
              </tr>
            ))}
            {!isLoading && !rows.length && (
              <tr><td colSpan={8} className="srp-empty">لا توجد بيانات</td></tr>
            )}
          </tbody>
          {t && (
            <tfoot>
              <tr className="srp-tf-row">
                <td>الإجمالي</td>
                <td>{fmt(t.qty)}</td>
                <td>{fmtR0(t.value)}</td>
                <td>{fmtC(t.avg_price)}</td>
                <td>{fmt(t.returns)}</td>
                <td>{t.quality_issue != null ? fmt(t.quality_issue) : '—'}</td>
                <td>{fmt(t.customers)}</td>
                <td>{fmtR0(t.collections)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {data?.meta && (
        <div className="srp-caveat">
          {data.meta.item_cat_caveat && <div><b>{data.meta.item_cat_caveat}</b></div>}
          <div>{data.meta.qty_caveat}</div>
          <div>{data.meta.quality_issue_caveat}</div>
          <div>اضغط على اسم الصف للانتقال للمستوى التالي.</div>
        </div>
      )}

      {/* ── Item-category breakdown table ── */}
      <h3 className="srp-subheading">📦 توزيع المبيعات حسب فئة الصنف</h3>
      <div className="srp-table-wrap">
        <table className="srp-table">
          <thead>
            <tr>
              <th>فئة الصنف</th>
              <th>الكمية</th>
              <th>متوسط يومي</th>
              <th>القيمة</th>
              <th>متوسط السعر</th>
              <th>التوالف</th>
              <th>العملاء</th>
            </tr>
          </thead>
          <tbody>
            {catRows.map((r, i) => (
              <tr key={i}>
                <td className="srp-td-name">{r.label}</td>
                <td>{fmt(r.qty)}</td>
                <td>{fmtR0(r.daily_avg_qty)}</td>
                <td>{fmtR0(r.value)}</td>
                <td>{fmtC(r.avg_price)}</td>
                <td>{r.returns > 0 ? fmt(r.returns) : <span className="srp-dash">—</span>}</td>
                <td>{fmt(r.customers)}</td>
              </tr>
            ))}
            {!catLoading && !catRows.length && (
              <tr><td colSpan={7} className="srp-empty">لا توجد بيانات</td></tr>
            )}
          </tbody>
          {catTotals && (
            <tfoot>
              <tr className="srp-tf-row">
                <td>الإجمالي</td>
                <td>{fmt(catTotals.qty)}</td>
                <td>{fmtR0(catTotals.daily_avg_qty)}</td>
                <td>{fmtR0(catTotals.value)}</td>
                <td>{fmtC(catTotals.avg_price)}</td>
                <td>{fmt(catTotals.returns)}</td>
                <td>{fmt(catTotals.customers)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
/* ── Main Page ───────────────────────────────────────────────── */
export default function SalesReportPage() {
  const [activeTab, setActiveTab] = useState('today');

  return (
    <div className="srp-page">

      {/* Print header */}
      <div className="srp-print-header">
        <span>📊</span>
        <span>تقرير المبيعات — {activeTab === 'monthly' ? 'الشهرية' : 'اليوم'}</span>
        <span>{new Date().toLocaleDateString('ar-SA-u-nu-latn',{year:'numeric',month:'long',day:'numeric',weekday:'long'})}</span>
      </div>

      {/* Page header */}
      <div className="srp-header srp-no-print">
        <div>
          <h1 className="srp-title">📊 تقرير المبيعات</h1>
          <p className="srp-subtitle">بيانات مباشرة من NetSuite — مبيعات المناديب حسب المنطقة</p>
        </div>
      </div>

      {/* Tab bar */}
      <div className="srp-tabs srp-no-print">
        <button
          className={`srp-tab${activeTab === 'today' ? ' srp-tab--active' : ''}`}
          onClick={() => setActiveTab('today')}
        >
          <CalendarDays size={15}/>
          المبيعات اليوم
        </button>
        <button
          className={`srp-tab${activeTab === 'monthly' ? ' srp-tab--active' : ''}`}
          onClick={() => setActiveTab('monthly')}
        >
          <Calendar size={15}/>
          المبيعات الشهرية
        </button>
        <button
          className={`srp-tab${activeTab === 'summary' ? ' srp-tab--active' : ''}`}
          onClick={() => setActiveTab('summary')}
        >
          <Table2 size={15}/>
          ملخص المبيعات
        </button>
      </div>

      {/* Tab content — key forces remount on tab switch to reset state */}
      {activeTab === 'today'   && <SalesContent key="today"   period="today"   />}
      {activeTab === 'monthly' && <SalesContent key="monthly" period="monthly" />}
      {activeTab === 'summary' && <BranchSummaryTab key="summary" />}

    </div>
  );
}
