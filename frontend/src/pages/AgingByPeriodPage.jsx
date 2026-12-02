import React, { useState, useMemo, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Printer, CalendarRange, FileSpreadsheet, ChevronUp, ChevronDown, ChevronsUpDown } from 'lucide-react';
import * as XLSX from 'xlsx';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';
import { usePermissions } from '../context/PermissionsContext';
import AgingInvoiceModal from '../components/AgingInvoiceModal';
import DebtNoteModal from '../components/DebtNoteModal';
import DebtNoteCell from '../components/DebtNoteCell';
import './AgingPage.css';
import './AgingByPeriodPage.css';

const fmt = n => (n == null || n === 0) ? '—' : Number(n).toLocaleString('en-SA', { maximumFractionDigits: 0 });

const fmtStamp = iso => iso
  ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '—';

// Compact stamp for the in-row signature: "09/10/26 17:55".
const fmtStampShort = iso => iso
  ? new Date(iso).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '')
  : '—';

// Same colour bands as the aging page's age badge.
function AgeBadge({ days }) {
  if (days == null) return <span className="age-cell--zero">—</span>;
  const cls = days <= 15 ? 'age-avg--b1' : days <= 30 ? 'age-avg--b2' : days <= 60 ? 'age-avg--b3'
    : days <= 90 ? 'age-avg--b4' : days <= 120 ? 'age-avg--b5' : 'age-avg--b6';
  return <span className={`age-avg-badge ${cls}`}>{days} يوم</span>;
}

const TEXT_COLS = ['customer_name', 'customer_id', 'region_name'];
const ROW_COLS  = [...TEXT_COLS, 'total', 'oldest_age_days', 'newest_age_days', 'bad_debt', 'reconciliation_count', 'open_count', 'last_pay_date', 'last_pay_amount'];
// ISO "YYYY-MM-DD" strings sort correctly as text
const DATE_COLS = ['last_pay_date'];
// whole days since the date (local midnight), so "today" = 0 and a week ago = 7
const daysSince = d => { if (!d) return null; const t = new Date(); t.setHours(0, 0, 0, 0); const [y, m, dd] = d.split("-").map(Number); return Math.max(0, Math.round((t - new Date(y, m - 1, dd)) / 86400000)); };

function SortIcon({ col, sortBy, sortDir }) {
  if (sortBy !== col) return <ChevronsUpDown size={12} style={{ opacity: 0.4 }} />;
  return sortDir === 'desc' ? <ChevronDown size={12} /> : <ChevronUp size={12} />;
}

const BAD_DEBT_FILTERS = [
  ['',        'كل العملاء'],
  ['only',    'المديونية المعدومة فقط'],
  ['exclude', 'استبعاد المعدومة'],
];

/* Change in debt vs a snapshot: more debt = red ▲, less debt = green ▼. */
function SnapDelta({ diff, pct, strong = false }) {
  const d = Math.round(Number(diff || 0));
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
  const arrow = d > 0 ? '▲' : d < 0 ? '▼' : '●';
  return (
    <span className={`abp-snap-delta abp-snap-delta--${cls}${strong ? ' is-strong' : ''}`}>
      {arrow} {d === 0 ? 'بدون تغير' : `${d > 0 ? 'زيادة' : 'نقص'} ${Math.abs(d).toLocaleString('en-SA')}`}
      {d !== 0 && pct != null && ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)`}
    </span>
  );
}

export default function AgingByPeriodPage() {
  const { user }  = useAuth();
  const { perms } = usePermissions();
  const canEditBadDebt = !!user && (['super_admin', 'it_admin'].includes(user.role)
    || (perms?.aging_by_period?.[user.role] ?? 0) >= 2);
  const queryClient = useQueryClient();
  const [badDebtFilter,    setBadDebtFilter]    = useState('');
  const [selectedYears,    setSelectedYears]    = useState([]);
  const [viewMode, setViewModeState] = useState(() => {
    try { return localStorage.getItem('abp-view-mode') === 'yearly' ? 'yearly' : 'monthly'; } catch { return 'monthly'; }
  });
  const setViewMode = m => { setViewModeState(m); try { localStorage.setItem('abp-view-mode', m); } catch { /* ignore */ } };
  const [noteCustomer,     setNoteCustomer]     = useState(null);
  const [matchFilter,      setMatchFilter]      = useState(''); // '' | matched | unmatched (reconciliation file uploaded?)
  const [regionId,         setRegionId]         = useState('');
  const [routeId,          setRouteId]          = useState('');
  const [salesRep,         setSalesRep]         = useState('');
  const [search,           setSearch]           = useState('');
  const [excludeDirect,    setExcludeDirect]    = useState(true);
  const [excludeCarrefour, setExcludeCarrefour] = useState(false);
  const [modalCustomer,    setModalCustomer]    = useState(null);
  const [sortBy,  setSortBy]  = useState('total');
  const [sortDir, setSortDir] = useState('desc');

  // Routes / reps lists limited to the selected region (all when none is picked)
  const { data: meta } = useQuery({
    queryKey: ['meta', 'aging', regionId || 'all'],
    queryFn: () => api.get('/invoices/meta', { params: regionId ? { region_id: regionId } : {} }).then(r => r.data),
    staleTime: 300_000,
  });
  // A route / rep that doesn't exist in the newly selected region is cleared
  useEffect(() => {
    if (!meta) return;
    if (routeId && !(meta.routes || []).map(String).includes(String(routeId))) setRouteId('');
    if (salesRep && !(meta.reps || []).includes(salesRep)) setSalesRep('');
  }, [meta]); // eslint-disable-line react-hooks/exhaustive-deps

  const params = useMemo(() => {
    const p = {};
    if (regionId)         p.region_id         = regionId;
    if (routeId)          p.route_id          = routeId;
    if (salesRep)         p.sales_rep_name    = salesRep;
    if (search)           p.search            = search;
    if (excludeDirect)    p.customer_type     = 'route';
    if (excludeCarrefour) p.exclude_carrefour = '1';
    return p;
  }, [regionId, routeId, salesRep, search, excludeDirect, excludeCarrefour]);

  const { data, isLoading, isError } = useQuery({
    queryKey: ['aging-by-period', params],
    queryFn: () => api.get('/aging/by-period', { params }).then(r => r.data),
    keepPreviousData: true,
    staleTime: 120_000,
  });

  // Flag/un-flag a customer's debt as uncollectable; patch every cached by-period result in place.
  const badDebtMutation = useMutation({
    mutationFn: ({ customerId, badDebt }) =>
      api.put(`/aging/bad-debt/${encodeURIComponent(customerId)}`, { bad_debt: badDebt }).then(r => r.data),
    onSuccess: res => {
      queryClient.setQueriesData({ queryKey: ['aging-by-period'] }, old => old && ({
        ...old,
        customers: old.customers.map(c => c.customer_id === res.customer_id
          ? { ...c, bad_debt: res.bad_debt, bad_debt_marked_at: res.bad_debt_marked_at, bad_debt_marked_by: res.bad_debt_marked_by }
          : c),
      }));
    },
    onError: err => alert(err.response?.data?.error || 'تعذّر حفظ حالة المديونية'),
  });


  const curYear   = data?.current_year;

  /* Year filter (multi-select, client-side). Empty = all years. A selected year keeps its own
     column (prior years) or its month columns (current year); "بدون تاريخ" only shows with no
     filter. Each customer's total is recomputed over the visible columns and customers with
     nothing in the chosen years drop out — so table, footer, KPIs, bad-debt cards and Excel all
     follow the selection. Ages (oldest/newest) stay customer-wide. */
  const yearOptions = useMemo(() => {
    const ys = new Set();
    for (const p of data?.periods || []) {
      if (p.kind === 'year') ys.add(Number(p.key.slice(1)));
      else if (p.kind === 'month' && curYear) ys.add(curYear);
    }
    return [...ys].sort((a, b) => a - b);
  }, [data, curYear]);
  const filteredPeriods = useMemo(() => {
    const all = data?.periods || [];
    if (!selectedYears.length) return all;
    return all.filter(p => (p.kind === 'year' && selectedYears.includes(Number(p.key.slice(1))))
                        || (p.kind === 'month' && selectedYears.includes(curYear)));
  }, [data, selectedYears, curYear]);
  const filteredCustomers = useMemo(() => {
    const all = data?.customers || [];
    if (!selectedYears.length) return all;
    const keys = filteredPeriods.map(p => p.key);
    return all.map(c => {
      const by_period = Object.fromEntries(keys.filter(k => c.by_period[k] != null).map(k => [k, c.by_period[k]]));
      const total = Math.round(Object.values(by_period).reduce((s, v) => s + Number(v || 0), 0) * 100) / 100;
      // open invoices (balance > 0) in the selected years only — follows the year filter like `total`
      const open_count = keys.reduce((s, k) => s + Number(c.open_by_period?.[k] || 0), 0);
      return { ...c, by_period, total, open_count };
    }).filter(c => c.total !== 0);
  }, [data, filteredPeriods, selectedYears]);

  /* Tabs: "تفصيل شهري" (current year split by month) vs "إجمالي السنة" (the current year's months
     merged into ONE column, key 'cur', kind 'curyear'). Same query, same customer objects — so
     notes, bad-debt flags and reconciliation are shared by both tabs automatically. */
  const periods = useMemo(() => {
    if (viewMode !== 'yearly') return filteredPeriods;
    const out = [];
    let added = false;
    for (const p of filteredPeriods) {
      if (p.kind === 'month') {
        if (!added) { out.push({ key: 'cur', label: `دين ${curYear}`, kind: 'curyear' }); added = true; }
      } else out.push(p);
    }
    return out;
  }, [filteredPeriods, viewMode, curYear]);
  const customers = useMemo(() => {
    if (viewMode !== 'yearly') return filteredCustomers;
    const monthKeys = filteredPeriods.filter(p => p.kind === 'month').map(p => p.key);
    return filteredCustomers.map(c => {
      const by_period = {};
      let cur = 0, hasCur = false;
      for (const [k, v] of Object.entries(c.by_period)) {
        if (monthKeys.includes(k)) { cur += Number(v || 0); hasCur = true; } else by_period[k] = v;
      }
      if (hasCur) by_period.cur = Math.round(cur * 100) / 100;
      return { ...c, by_period };
    });
  }, [filteredCustomers, filteredPeriods, viewMode]);
  const yearCols  = periods.filter(p => p.kind === 'year');
  const toggleYear = y => setSelectedYears(cur => cur.includes(y) ? cur.filter(x => x !== y) : [...cur, y].sort((a, b) => a - b));
  const rows = useMemo(() => {
    let list = customers;
    if (badDebtFilter === 'only')    list = list.filter(c => c.bad_debt);
    if (badDebtFilter === 'exclude') list = list.filter(c => !c.bad_debt);
    if (matchFilter === 'matched')   list = list.filter(c => (c.reconciliation_count || 0) > 0);
    if (matchFilter === 'unmatched') list = list.filter(c => !(c.reconciliation_count > 0));
    list = [...list];
    const isText = TEXT_COLS.includes(sortBy) || DATE_COLS.includes(sortBy);
    const val = c => ROW_COLS.includes(sortBy) ? c[sortBy] : (c.by_period[sortBy] || 0);
    list.sort((a, b) => {
      const va = val(a), vb = val(b);
      const cmp = isText
        ? String(va ?? '').localeCompare(String(vb ?? ''), 'ar', { numeric: true })
        : (va ?? -1) - (vb ?? -1);
      return sortDir === 'desc' ? -cmp : cmp;
    });
    return list;
  }, [customers, sortBy, sortDir, badDebtFilter, matchFilter]);

  // Footer/KPIs summed from the visible rows so they follow the bad-debt filter.
  const totals = useMemo(() => {
    const t = { total: 0, open_count: 0 };
    for (const c of rows) {
      t.total += Number(c.total || 0);
      t.open_count += Number(c.open_count || 0);
      for (const [k, v] of Object.entries(c.by_period)) t[k] = (t[k] || 0) + Number(v || 0);
    }
    return t;
  }, [rows]);
  const badDebtCount = useMemo(() => customers.filter(c => c.bad_debt).length, [customers]);

  // Bad-debt cards: flagged customers under the current filters, independent of the bad-debt
  // filter itself (so "استبعاد المعدومة" doesn't zero them). Per year: amount, how many flagged
  // customers carry debt from that year, and its share of that year's whole debt.
  const badDebtStats = useMemo(() => {
    const all = customers;
    const sum = (list, key) => list.reduce((s, c) => s + Number((key ? c.by_period[key] : c.total) || 0), 0);
    const flagged = all.filter(c => c.bad_debt);
    const yearOf = p => (p.kind === 'year' ? p.key : (p.kind === 'month' || p.kind === 'curyear') ? `y${curYear}` : null);
    const groups = new Map();   // yKey -> period keys
    for (const p of periods) {
      const y = yearOf(p);
      if (!y) continue;
      if (!groups.has(y)) groups.set(y, []);
      groups.get(y).push(p.key);
    }
    const years = [...groups].map(([key, keys]) => {
      const amountOf = c => keys.reduce((s, k) => s + Number(c.by_period[k] || 0), 0);
      const amount = flagged.reduce((s, c) => s + amountOf(c), 0);
      const whole  = all.reduce((s, c) => s + amountOf(c), 0);
      return {
        key, label: `معدومة ${key.slice(1)}`, amount,
        count: flagged.filter(c => amountOf(c) !== 0).length,
        pct: whole ? (amount / whole) * 100 : 0,
      };
    });
    const total = sum(flagged), whole = sum(all);
    return { count: flagged.length, total, pct: whole ? (total / whole) * 100 : 0, years };
  }, [customers, periods, curYear]);

  const curYearTotal = periods
    .filter(p => p.kind === 'month' || p.kind === 'curyear')
    .reduce((s, p) => s + Number(totals[p.key] || 0), 0);

  /* One card per month of the current year — from the month columns of the ORIGINAL customers
     (so it works in both tabs), with the same bad-debt / match filters the table applies. */
  const monthCards = useMemo(() => {
    let list = filteredCustomers;
    if (badDebtFilter === 'only')    list = list.filter(c => c.bad_debt);
    if (badDebtFilter === 'exclude') list = list.filter(c => !c.bad_debt);
    if (matchFilter === 'matched')   list = list.filter(c => (c.reconciliation_count || 0) > 0);
    if (matchFilter === 'unmatched') list = list.filter(c => !(c.reconciliation_count > 0));
    const months = filteredPeriods.filter(p => p.kind === 'month');
    const cards = months.map(p => {
      const vals = list.map(c => Number(c.by_period[p.key] || 0));
      return { key: p.key, label: p.label, amount: vals.reduce((a, b) => a + b, 0), count: vals.filter(v => v !== 0).length };
    });
    const yearSum = cards.reduce((a, c) => a + c.amount, 0);
    cards.forEach(c => { c.pct = yearSum ? (c.amount / yearSum) * 100 : 0; });
    return cards;
  }, [filteredCustomers, filteredPeriods, badDebtFilter, matchFilter]);

  /* Same customers as the month cards, split by invoice age (backend `age_by_period`). */
  const ageCards = useMemo(() => {
    const BUCKETS = [
      ['b0', '0 يوم'], ['b7', '1-7 يوم'], ['b15', '8-15 يوم'], ['b30', '16-30 يوم'],
      ['b60', '31-60 يوم'], ['b90', '61-90 يوم'], ['b120', '91-120 يوم'], ['bmax', 'أكثر من 120'],
    ];
    let list = filteredCustomers;
    if (badDebtFilter === 'only')    list = list.filter(c => c.bad_debt);
    if (badDebtFilter === 'exclude') list = list.filter(c => !c.bad_debt);
    if (matchFilter === 'matched')   list = list.filter(c => (c.reconciliation_count || 0) > 0);
    if (matchFilter === 'unmatched') list = list.filter(c => !(c.reconciliation_count > 0));
    if (!list.some(c => c.age_by_period)) return [];   // older backend
    const periodKeys = filteredPeriods.map(p => p.key);  // follows the year filter
    const cards = BUCKETS.map(([key, label]) => {
      const vals = list.map(c => periodKeys.reduce((t, pk) => t + Number(c.age_by_period?.[pk]?.[key] || 0), 0));
      return { key, label, amount: vals.reduce((a, b) => a + b, 0), count: vals.filter(v => v !== 0).length };
    });
    const all = cards.reduce((a, c) => a + c.amount, 0);
    cards.forEach(c => { c.pct = all ? (c.amount / all) * 100 : 0; });
    return cards;
  }, [filteredCustomers, filteredPeriods, badDebtFilter, matchFilter]);

  /* ── Daily snapshots of the month cards: compare today against a saved day ── */
  const snapParams = useMemo(() => ({
    ...params,
    ...(badDebtFilter ? { bad_debt: badDebtFilter } : {}),
    ...(matchFilter ? { match: matchFilter } : {}),
  }), [params, badDebtFilter, matchFilter]);
  const { data: snapData } = useQuery({
    queryKey: ['aging-by-period-snapshots', snapParams],
    queryFn: () => api.get('/aging/by-period/snapshots', { params: snapParams }).then(r => r.data),
    staleTime: 5 * 60 * 1000,
  });
  const [snapBase, setSnapBase] = useState(() => { try { return localStorage.getItem('abp-snap-base') || ''; } catch { return ''; } });
  const [showSnapDays, setShowSnapDays] = useState(false);
  const pickSnapBase = d => { setSnapBase(d); try { localStorage.setItem('abp-snap-base', d); } catch { /* ignore */ } };
  const snapDates = snapData?.dates || [];
  const baseDate = snapDates.includes(snapBase) ? snapBase : (snapDates[0] || '');
  const todayIso = new Date().toLocaleDateString('en-CA');
  const snapCmp = useMemo(() => {
    if (!baseDate || !snapData) return null;
    const bySnap = new Map(snapData.series.map(x => [x.date, x]));
    const base = bySnap.get(baseDate);
    const keys = monthCards.map(m => m.key);
    const sumOf = row => keys.reduce((t, k) => t + Number(row?.by_period?.[k] || 0), 0);
    const cards = {};
    monthCards.forEach(m => {
      const b = Number(base?.by_period?.[m.key] || 0);
      cards[m.key] = { base: b, diff: m.amount - b, pct: b ? ((m.amount - b) / Math.abs(b)) * 100 : null };
    });
    const liveTotal = monthCards.reduce((t, m) => t + m.amount, 0);
    const baseTotal = sumOf(base);
    // Daily rows: each saved day; today uses the live figure (the stored one may lag a few minutes).
    const days = [...snapDates];
    if (!days.includes(todayIso)) days.push(todayIso);
    let prev = null;
    const rows = days.map(d => {
      const total = d === todayIso ? liveTotal : sumOf(bySnap.get(d));
      const r = { date: d, total, vsBase: total - baseTotal, vsBasePct: baseTotal ? ((total - baseTotal) / Math.abs(baseTotal)) * 100 : null,
                  vsPrev: prev == null ? null : total - prev, vsPrevPct: prev ? ((total - prev) / Math.abs(prev)) * 100 : null };
      prev = total;
      return r;
    }).filter(r => r.date >= baseDate).reverse();
    return { cards, liveTotal, baseTotal, diff: liveTotal - baseTotal,
             pct: baseTotal ? ((liveTotal - baseTotal) / Math.abs(baseTotal)) * 100 : null, rows };
  }, [baseDate, snapData, snapDates, monthCards, todayIso]);

  const onSort = col => {
    if (sortBy === col) setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    else { setSortBy(col); setSortDir('desc'); }
  };

  const exclusionNote = [
    viewMode === 'yearly' && `عرض إجمالي ${curYear} بدون تقسيم شهور`,
    selectedYears.length && `السنوات: ${selectedYears.join('، ')}`,
    excludeDirect && 'مديونية المندوب مستبعدة',
    excludeCarrefour && 'مديونية كارفور مستبعدة',
    badDebtFilter === 'only' && 'المديونية المعدومة فقط',
    matchFilter && `المطابقة: ${matchFilter === 'matched' ? 'مطابق' : 'غير مطابق'}`,
    badDebtFilter === 'exclude' && 'المديونية المعدومة مستبعدة',
  ].filter(Boolean).join(' · ');

  const handleExport = () => {
    const header = ['العميل', 'رقم العميل', 'المنطقة', ...periods.map(p => p.label), 'إجمالي الدين', 'عدد الفواتير غير المسددة', 'تاريخ آخر تحصيل', 'قيمة آخر تحصيل', 'عمر أقدم دين (يوم)', 'عمر أقرب دين (يوم)', 'المطابقة', 'مديونية معدومة', 'سُجّلت بواسطة', 'تاريخ التسجيل', 'ملاحظات', 'آخر تعديل للملاحظة'];
    const body = rows.map(c => [
      c.customer_name, c.customer_id, c.region_name || '',
      ...periods.map(p => Number(c.by_period[p.key] || 0)),
      c.total, c.open_count || 0, c.last_pay_date || '', c.last_pay_amount ?? '', c.oldest_age_days ?? '', c.newest_age_days ?? '', c.reconciliation_count > 0 ? `مطابق (${c.reconciliation_count} ملف)` : 'غير مطابق', c.bad_debt ? 'نعم' : '',
      c.bad_debt ? (c.bad_debt_marked_by || '') : '', c.bad_debt ? fmtStamp(c.bad_debt_marked_at) : '',
      c.note || '', c.note ? `${c.note_updated_by || ''} ${fmtStamp(c.note_updated_at)}` : '',
    ]);
    const foot = ['الإجمالي', '', '', ...periods.map(p => Number(totals[p.key] || 0)), Number(totals.total || 0), totals.open_count || 0, '', '', '', '', '', '', '', '', '', ''];
    const ws = XLSX.utils.aoa_to_sheet([header, ...body, foot]);
    ws['!cols'] = [{ wch: 32 }, { wch: 12 }, { wch: 14 }, ...periods.map(() => ({ wch: 13 })), { wch: 14 }, { wch: 12 }, { wch: 13 }, { wch: 13 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 22 }, { wch: 22 }, { wch: 40 }, { wch: 26 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'المديونية حسب الفترة');
    XLSX.writeFile(wb, `المديونية_حسب_الفترة_${new Date().toLocaleDateString('en-CA')}.xlsx`);
  };

  const handlePrint = () => {
    const prev = document.title;
    document.title = 'أعمار المديونية حسب الفترة';
    window.print();
    window.onafterprint = () => { document.title = prev; };
  };

  /* ── Table pieces shared by the screen table and the per-page print tables ── */
  const headRow = (
                <tr>
                  <th onClick={() => onSort('customer_name')} className={sortBy === 'customer_name' ? 'age-th--sorted' : ''}>
                    <SortIcon col="customer_name" sortBy={sortBy} sortDir={sortDir} /> العميل
                  </th>
                  {[['customer_id', 'رقم العميل'], ['region_name', 'المنطقة']].map(([k, l]) => (
                    <th key={k} onClick={() => onSort(k)} className={sortBy === k ? 'age-th--sorted' : ''}>
                      <SortIcon col={k} sortBy={sortBy} sortDir={sortDir} /> {l}
                    </th>
                  ))}
                  {periods.map(p => (
                    <th
                      key={p.key}
                      onClick={() => onSort(p.key)}
                      className={`abp-th--${p.kind}${sortBy === p.key ? ' age-th--sorted' : ''}`}
                    >
                      <SortIcon col={p.key} sortBy={sortBy} sortDir={sortDir} /> {p.label}
                    </th>
                  ))}
                  <th onClick={() => onSort('total')} className={sortBy === 'total' ? 'age-th--sorted' : ''}>
                    <SortIcon col="total" sortBy={sortBy} sortDir={sortDir} /> إجمالي الدين
                  </th>
                  <th onClick={() => onSort('open_count')} className={`abp-th--open${sortBy === 'open_count' ? ' age-th--sorted' : ''}`}
                    title="عدد الفواتير التي ما زال عليها رصيد (غير مسددة أو مسددة جزئياً)">
                    <SortIcon col="open_count" sortBy={sortBy} sortDir={sortDir} /> فواتير غير مسددة
                  </th>
                  {[['last_pay_date', 'آخر تحصيل'], ['last_pay_amount', 'قيمة آخر تحصيل']].map(([k, l]) => (
                    <th key={k} onClick={() => onSort(k)} className={`abp-th--pay${sortBy === k ? ' age-th--sorted' : ''}`}>
                      <SortIcon col={k} sortBy={sortBy} sortDir={sortDir} /> {l}
                    </th>
                  ))}
                  {[['oldest_age_days', 'عمر أقدم دين'], ['newest_age_days', 'عمر أقرب دين']].map(([k, l]) => (
                    <th key={k} onClick={() => onSort(k)} className={sortBy === k ? 'age-th--sorted' : ''}>
                      <SortIcon col={k} sortBy={sortBy} sortDir={sortDir} /> {l}
                    </th>
                  ))}
                  <th onClick={() => onSort('reconciliation_count')} className={sortBy === 'reconciliation_count' ? 'age-th--sorted' : ''}>
                    <SortIcon col="reconciliation_count" sortBy={sortBy} sortDir={sortDir} /> المطابقة
                  </th>
                  <th onClick={() => onSort('bad_debt')} className={sortBy === 'bad_debt' ? 'age-th--sorted' : ''}>
                    <SortIcon col="bad_debt" sortBy={sortBy} sortDir={sortDir} /> مديونية معدومة
                  </th>
                  <th className="abp-th--note">ملاحظات</th>
                </tr>
  );
  const renderRow = c => (
                  <tr key={c.customer_id} className={c.bad_debt ? 'abp-row--bad-debt' : ''}>
                    <td>
                      <button
                        className="age-customer-link"
                        title={c.customer_name}
                        style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}
                        onClick={() => setModalCustomer({ id: c.customer_id, name: c.customer_name })}
                      >
                        {c.customer_name}
                      </button>
                    </td>
                    <td className="abp-td--code">{c.customer_id}</td>
                    <td className="abp-td--region">{c.region_name || '—'}</td>
                    {periods.map(p => {
                      const v = Number(c.by_period[p.key] || 0);
                      return (
                        <td key={p.key} className={`abp-td--${p.kind}${v === 0 ? ' age-cell--zero' : v < 0 ? ' abp-td--neg' : ''}`}>
                          {fmt(v)}
                        </td>
                      );
                    })}
                    <td style={{ fontWeight: 700 }}>{fmt(c.total)}</td>
                    <td className={`abp-td--open${c.open_count ? '' : ' age-cell--zero'}`}>{c.open_count || 0}</td>
                    <td className="abp-td--pay-date">
                      {c.last_pay_date ? (
                        <>
                          <div>{c.last_pay_date}</div>
                          <div className="abp-pay-ago">منذ {daysSince(c.last_pay_date)} يوم</div>
                        </>
                      ) : <span className="age-cell--zero">لا يوجد</span>}
                    </td>
                    <td className={`abp-td--pay-amount${c.last_pay_amount == null ? ' age-cell--zero' : ''}`}>
                      {c.last_pay_amount == null ? '—' : fmt(c.last_pay_amount)}
                    </td>
                    <td><AgeBadge days={c.oldest_age_days} /></td>
                    <td><AgeBadge days={c.newest_age_days} /></td>
                    <td className="abp-td--match">
                      {/* Same rule as the customer page: ≥ 1 uploaded reconciliation file → مطابق */}
                      <span
                        className={`abp-recon ${c.reconciliation_count > 0 ? 'abp-recon--ok' : 'abp-recon--missing'}`}
                        title={c.reconciliation_count > 0
                          ? `${c.reconciliation_count} ملف مطابقة — آخر رفع ${fmtStamp(c.reconciliation_last_at)}`
                          : 'لم يتم رفع ملف مطابقة في ملف العميل'}
                      >
                        <span className="abp-recon-dot" />
                        {c.reconciliation_count > 0 ? 'مطابق' : 'غير مطابق'}
                        {c.reconciliation_count > 0 && <span className="abp-recon-count">{c.reconciliation_count} ملف</span>}
                      </span>
                    </td>
                    <td className="abp-td--bad-debt">
                      <div className="abp-bd-cell">
                        <button
                          className={`abp-bad-debt-btn${c.bad_debt ? ' abp-bad-debt-btn--on' : ''}`}
                          disabled={!canEditBadDebt || badDebtMutation.isPending}
                          title={c.bad_debt
                            ? `معدومة — بواسطة ${c.bad_debt_marked_by || '—'} في ${fmtStamp(c.bad_debt_marked_at)}${canEditBadDebt ? ' — اضغط للإلغاء' : ''}`
                            : (canEditBadDebt ? 'اضغط لتحديدها كمديونية معدومة' : 'غير معدومة')}
                          onClick={() => badDebtMutation.mutate({ customerId: c.customer_id, badDebt: !c.bad_debt })}
                        >
                          {c.bad_debt
                            ? '✓ معدومة'
                            : (canEditBadDebt ? 'تنشيط' : '—')}
                        </button>
                        {c.bad_debt && (
                          <div className="abp-bad-debt-sig" title={`${c.bad_debt_marked_by || '—'} — ${fmtStamp(c.bad_debt_marked_at)}`}>
                            <b>{c.bad_debt_marked_by || '—'}</b>
                            <span>{fmtStampShort(c.bad_debt_marked_at)}</span>
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="abp-td--note">
                      <DebtNoteCell note={c.note} updatedAt={c.note_updated_at} updatedBy={c.note_updated_by}
                        canEdit={canEditBadDebt} onOpen={() => setNoteCustomer(c)} />
                    </td>
                  </tr>
  );
  const sumRows = list => {
    const t = { total: 0, open_count: 0 };
    for (const c of list) {
      t.total += Number(c.total || 0);
      t.open_count += Number(c.open_count || 0);
      for (const [k, v] of Object.entries(c.by_period)) t[k] = (t[k] || 0) + Number(v || 0);
    }
    return t;
  };
  const totalsRow = (label, tot, cls = '') => (
    <tr className={cls}>
      <td>{label}</td>
      <td />
      <td />
      {periods.map(p => <td key={p.key}>{fmt(tot[p.key])}</td>)}
      <td style={{ fontWeight: 800 }}>{fmt(tot.total)}</td>
      <td style={{ fontWeight: 800 }}>{(tot.open_count || 0).toLocaleString('en-US')}</td>
      <td />
      <td />
      <td />
      <td />
      <td />
      <td />
      <td />
    </tr>
  );
  // Rows per printed page (A4 landscape, fixed row height in print CSS). Page 1 is shorter —
  // it also carries the print header and the KPI cards.
  const PRINT_FIRST_PAGE_ROWS = 12, PRINT_PAGE_ROWS = 26;
  const printPages = useMemo(() => {
    if (!rows.length) return [];
    const out = [rows.slice(0, PRINT_FIRST_PAGE_ROWS)];
    for (let i = PRINT_FIRST_PAGE_ROWS; i < rows.length; i += PRINT_PAGE_ROWS) out.push(rows.slice(i, i + PRINT_PAGE_ROWS));
    return out;
  }, [rows]);

  // Boolean() — a bare `selectedYears.length` of 0 would render a stray "0" via {isDirty && …}.
  const isDirty = Boolean(regionId || routeId || salesRep || search || !excludeDirect || excludeCarrefour || badDebtFilter || matchFilter || selectedYears.length > 0);
  const reset = () => {
    setRegionId(''); setRouteId(''); setSalesRep(''); setSearch(''); setBadDebtFilter(''); setSelectedYears([]); setMatchFilter('');
    setExcludeDirect(true); setExcludeCarrefour(false);
  };

  return (
    <div className="age-page">
      <div className="age-print-header">
        <div className="age-print-title">أعمار المديونية حسب الفترة</div>
        <div className="age-print-meta">
          {new Date().toLocaleDateString('ar-SA-u-nu-latn', { year: 'numeric', month: 'long', day: 'numeric' })}
          {exclusionNote && <span> · {exclusionNote}</span>}
        </div>
      </div>

      <div className="age-header age-no-print">
        <CalendarRange size={24} color="#dc2626" />
        <h1 className="age-title">أعمار المديونية حسب الفترة</h1>
        <button className="age-export-btn" onClick={handleExport} disabled={!rows.length} title="تصدير إلى Excel">
          <FileSpreadsheet size={16} /> تصدير Excel
        </button>
        <button className="age-print-btn" onClick={handlePrint}>
          <Printer size={16} /> طباعة / PDF
        </button>
      </div>

      <div className="abp-tabs age-no-print" role="tablist">
        <button type="button" role="tab" aria-selected={viewMode === 'monthly'}
          className={`abp-tab${viewMode === 'monthly' ? ' abp-tab--on' : ''}`} onClick={() => setViewMode('monthly')}>
          تفصيل شهري {curYear || ''}
        </button>
        <button type="button" role="tab" aria-selected={viewMode === 'yearly'}
          className={`abp-tab${viewMode === 'yearly' ? ' abp-tab--on' : ''}`} onClick={() => setViewMode('yearly')}>
          إجمالي السنة {curYear || ''}
        </button>
      </div>

      <div className="age-filters age-no-print">
        <button
          className={`age-exclude-direct-btn${excludeDirect ? ' age-exclude-direct-btn--on' : ''}`}
          onClick={() => setExcludeDirect(v => !v)}
        >
          <span className={`age-exclude-dot${excludeDirect ? ' age-exclude-dot--on' : ''}`} />
          {excludeDirect ? '✕ مديونية المندوب مستبعدة' : '⊕ عرض مديونية المندوب'}
        </button>
        <button
          className={`age-exclude-direct-btn age-exclude-carrefour-btn${excludeCarrefour ? ' age-exclude-direct-btn--on' : ''}`}
          onClick={() => setExcludeCarrefour(v => !v)}
        >
          <span className={`age-exclude-dot${excludeCarrefour ? ' age-exclude-dot--on' : ''}`} />
          {excludeCarrefour ? '✕ مديونية كارفور مستبعدة' : '⊕ استبعاد مديونية كارفور'}
        </button>
        <div className="age-filter-group">
          <span className="age-filter-label">بحث عن عميل</span>
          <input className="age-filter-input" placeholder="اسم العميل أو رقمه..." value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">المنطقة</span>
          <select className="age-filter-select" value={regionId} onChange={e => setRegionId(e.target.value)}>
            <option value="">كل المناطق</option>
            {(data?.regions || []).map(r => (
              <option key={r.region_id} value={r.region_id}>{r.region_name || `منطقة ${r.region_id}`}</option>
            ))}
          </select>
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">رقم الخط</span>
          <select className="age-filter-select" value={routeId} onChange={e => setRouteId(e.target.value)}>
            <option value="">كل الخطوط</option>
            {(meta?.routes || []).map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">المندوب</span>
          <select className="age-filter-select" value={salesRep} onChange={e => setSalesRep(e.target.value)}>
            <option value="">كل المندوبين</option>
            {(meta?.reps || []).map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">العام (اختيار أكثر من عام)</span>
          <div className="abp-year-chips">
            <button type="button" className={`abp-year-chip${selectedYears.length === 0 ? ' abp-year-chip--on' : ''}`}
              onClick={() => setSelectedYears([])}>الكل</button>
            {yearOptions.map(y => (
              <button key={y} type="button" className={`abp-year-chip${selectedYears.includes(y) ? ' abp-year-chip--on' : ''}`}
                onClick={() => toggleYear(y)}>{y}</button>
            ))}
          </div>
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">المطابقة</span>
          <select className="age-filter-select" value={matchFilter} onChange={e => setMatchFilter(e.target.value)}>
            <option value="">الكل</option>
            <option value="matched">مطابق</option>
            <option value="unmatched">غير مطابق</option>
          </select>
        </div>
        <div className="age-filter-group">
          <span className="age-filter-label">المديونية المعدومة{badDebtCount ? ` (${badDebtCount})` : ''}</span>
          <select className="age-filter-select" value={badDebtFilter} onChange={e => setBadDebtFilter(e.target.value)}>
            {BAD_DEBT_FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
        {isDirty && <button className="age-filter-reset" onClick={reset}>إعادة تعيين</button>}
      </div>

      {isLoading && <div className="age-loading">جاري تحميل بيانات المديونيات…</div>}
      {isError   && <div className="age-loading">حدث خطأ في تحميل البيانات</div>}

      {!isLoading && !isError && data && (
        <>
          <div className="age-kpis">
            <div className="age-kpi-card age-kpi-card--total">
              <span className="age-kpi-label">إجمالي المديونية</span>
              <span className="age-kpi-value">{fmt(totals.total)}</span>
              <span className="age-kpi-pct" style={{ color: 'rgba(255,255,255,0.75)' }}>{rows.length} عميل</span>
            </div>
            {yearCols.map(p => (
              <div key={p.key} className="age-kpi-card abp-kpi--year">
                <span className="age-kpi-label">{p.label}</span>
                <span className="age-kpi-value">{fmt(totals[p.key])}</span>
              </div>
            ))}
            <div className="age-kpi-card abp-kpi--current">
              <span className="age-kpi-label">دين {curYear}</span>
              <span className="age-kpi-value">{fmt(curYearTotal)}</span>
            </div>
          </div>

          {monthCards.length > 0 && (
            <div className="abp-month-kpis">
              <div className="abp-month-kpis-head">
                <div className="abp-month-kpis-title">دين {curYear} شهر بشهر</div>
                {snapCmp && (
                  <div className="abp-snap-bar">
                    <span>مقارنة بلقطة يوم</span>
                    <select className="age-no-print" value={baseDate} onChange={e => pickSnapBase(e.target.value)}>
                      {snapDates.map(d => <option key={d} value={d}>{d}</option>)}
                    </select>
                    <span className="abp-print-only">{baseDate}</span>
                    <span>: {fmt(snapCmp.baseTotal) === '—' ? '0' : fmt(snapCmp.baseTotal)} ← الآن {fmt(snapCmp.liveTotal) === '—' ? '0' : fmt(snapCmp.liveTotal)}</span>
                    <SnapDelta diff={snapCmp.diff} pct={snapCmp.pct} strong />
                    <button type="button" className="abp-snap-days-btn age-no-print" onClick={() => setShowSnapDays(v => !v)}>
                      {showSnapDays ? 'إخفاء التغير اليومي' : 'التغير اليومي'}
                    </button>
                  </div>
                )}
              </div>
              <div className="abp-month-kpis-grid">
                {monthCards.map(m => (
                  <div key={m.key} className={`abp-month-kpi${m.amount ? '' : ' is-empty'}`}>
                    <span className="abp-month-kpi-label">{m.label}</span>
                    <span className="abp-month-kpi-value">{fmt(m.amount)}</span>
                    <span className="abp-month-kpi-sub">{m.count} عميل · {m.pct.toFixed(1)}%</span>
                    {snapCmp?.cards[m.key] && <SnapDelta diff={snapCmp.cards[m.key].diff} pct={snapCmp.cards[m.key].pct} />}
                  </div>
                ))}
              </div>
              {snapCmp && showSnapDays && (
                <table className="abp-snap-table">
                  <thead><tr><th>اليوم</th><th>إجمالي دين {curYear}</th><th>التغير عن لقطة {baseDate}</th><th>التغير عن اليوم السابق</th></tr></thead>
                  <tbody>
                    {snapCmp.rows.map(r => (
                      <tr key={r.date}>
                        <td>{r.date}{r.date === todayIso ? ' (الآن)' : ''}</td>
                        <td className="num">{Math.round(r.total).toLocaleString('en-SA')}</td>
                        <td><SnapDelta diff={r.vsBase} pct={r.vsBasePct} /></td>
                        <td>{r.vsPrev == null ? '—' : <SnapDelta diff={r.vsPrev} pct={r.vsPrevPct} />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {ageCards.length > 0 && (
            <div className="abp-month-kpis">
              <div className="abp-month-kpis-title">أعمار المديونية</div>
              <div className="abp-month-kpis-grid">
                {ageCards.map(m => (
                  <div key={m.key} className={`abp-month-kpi abp-age-kpi--${m.key}${m.amount ? '' : ' is-empty'}`}>
                    <span className="abp-month-kpi-label">{m.label}</span>
                    <span className="abp-month-kpi-value">{fmt(m.amount)}</span>
                    <span className="abp-month-kpi-sub">{m.count} عميل · {m.pct.toFixed(1)}%</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {badDebtStats.count > 0 && (
            <div className="age-kpis abp-bd-kpis">
              <button
                type="button"
                className={`age-kpi-card abp-bd-kpi abp-bd-kpi--total${badDebtFilter === 'only' ? ' abp-bd-kpi--active' : ''}`}
                onClick={() => setBadDebtFilter(f => (f === 'only' ? '' : 'only'))}
                title={badDebtFilter === 'only' ? 'إظهار كل العملاء' : 'عرض العملاء ذوي المديونية المعدومة فقط'}
              >
                <span className="age-kpi-label">إجمالي المديونية المعدومة</span>
                <span className="age-kpi-value">{fmt(badDebtStats.total)}</span>
                <span className="age-kpi-pct">{badDebtStats.count} عميل<br />{badDebtStats.pct.toFixed(1)}% من إجمالي المديونية</span>
              </button>
              {badDebtStats.years.map(y => (
                <div key={y.key} className="age-kpi-card abp-bd-kpi">
                  <span className="age-kpi-label">{y.label}</span>
                  <span className="age-kpi-value">{fmt(y.amount)}</span>
                  <span className="age-kpi-pct">{y.count} عميل<br />{y.pct.toFixed(1)}% من دين {y.key.slice(1)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="age-table-wrap abp-screen-table">
            <table className="age-table abp-table">
              <thead>
                {headRow}
              </thead>
              <tbody>
                {rows.map(renderRow)}
                {!rows.length && (
                  <tr><td colSpan={periods.length + 13} className="age-loading">لا توجد مديونيات مطابقة</td></tr>
                )}
              </tbody>
              {rows.length > 0 && (
                <tfoot>{totalsRow(`الإجمالي (${rows.length} عميل)`, totals)}</tfoot>
              )}
            </table>
          </div>

          {/* Print only: fixed-size page chunks, each table closes with the total of ITS rows;
              the last page also carries the grand total. Browsers repeat a single <tfoot> on
              every printed page, which is why the screen table is not reused for print. */}
          <div className="abp-print-pages">
            {printPages.map((chunk, i) => {
              const last = i === printPages.length - 1;
              return (
                <div key={i} className={`abp-print-page${last ? '' : ' abp-print-page--break'}`}>
                  <table className="age-table abp-table abp-print-table">
                    <thead>{headRow}</thead>
                    <tbody>{chunk.map(renderRow)}</tbody>
                    <tfoot>
                      {totalsRow(`إجمالي الصفحة ${i + 1} من ${printPages.length} (${chunk.length} عميل)`, sumRows(chunk), 'abp-page-total')}
                      {last && totalsRow(`الإجمالي العام (${rows.length} عميل)`, totals, 'abp-grand-total')}
                    </tfoot>
                  </table>
                </div>
              );
            })}
          </div>
        </>
      )}

      {noteCustomer && (
        <DebtNoteModal
          customer={noteCustomer}
          canEdit={canEditBadDebt}
          isAdmin={!!user && ['super_admin', 'it_admin'].includes(user.role)}
          onClose={() => setNoteCustomer(null)}
          onSaved={res => {
            queryClient.setQueriesData({ queryKey: ['aging-by-period'] }, old => old && ({
              ...old,
              customers: old.customers.map(x => x.customer_id === res.customer_id
                ? { ...x, note: res.note, note_updated_at: res.note_updated_at ?? x.note_updated_at, note_updated_by: res.note_updated_by ?? x.note_updated_by }
                : x),
            }));
            setNoteCustomer(cur => cur && ({ ...cur, note: res.note }));
            queryClient.invalidateQueries({ queryKey: ['debt-notes'] });   // same notes on the rep-debt page
          }}
        />
      )}

      {modalCustomer && (
        <AgingInvoiceModal customer={modalCustomer} onClose={() => setModalCustomer(null)} />
      )}
    </div>
  );
}
