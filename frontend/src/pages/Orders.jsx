import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useAuthStore, isSuperAdmin } from '../stores/auth';
import { usePermissions } from '../lib/permissions';
import IncomeBadges from '../components/orders/IncomeBadges';

/** Statuses that mean the money arrived. Mirrors the server's list. */
const PAID_STATUSES = ['payment_received', 'paid', 'delivered', 'done', 'complete'];
import Layout from '../components/Layout';
import { useFeatureGate, LockBadge } from '../components/FeatureLock';
import Pagination from '../components/ui/Pagination';
import Spinner from '../components/ui/Spinner';
import Drawer from '../components/ui/Drawer';
import { useToast } from '../components/ui/Toast';
import api from '../lib/api';
import { formatDateTime, STATUS_COLORS, STATUS_OPTIONS, STATUS_FILTER_OPTIONS } from '../lib/utils';
import ChatThread from '../components/chat/ChatThread';
import CreateOrderDrawer from '../components/chat/CreateOrderDrawer';
import HoroscopeModal from '../components/orders/HoroscopeModal';
import HoroscopeEditorDrawer from '../components/orders/HoroscopeEditorDrawer';
import OrderRemarks from '../components/orders/OrderRemarks';
import OrderDetailDrawer from '../components/orders/OrderDetailDrawer';
import { orderFacts, statusLabel, parseJson } from '../components/orders/orderView';
import MetaRowMarker from '../components/orders/MetaRowMarker';
import OrderCardMobile from '../components/orders/OrderCardMobile';
import OrdersWeb from './OrdersWeb';
import SendTemplateModal from '../components/orders/SendTemplateModal';
import WaMessageModal from '../components/orders/WaMessageModal';
import TarotGenerateModal from '../components/orders/TarotGenerateModal';
import TarotEditorDrawer from '../components/orders/TarotEditorDrawer';
import MarriageEditorDrawer from '../components/orders/MarriageEditorDrawer';
import SectionReportEditorDrawer from '../components/orders/SectionReportEditorDrawer';
import { SECTION_KIND_LIST, isGenerating } from '../components/orders/sectionReports';
import MatchEditorDrawer from '../components/orders/MatchEditorDrawer';

/** The two statuses looked at all day: one tap each, always on screen. */
const QUICK_STATUSES = ['payment_received', 'delivered'];
/** The rest are rarely wanted, so they sit one tap further in, under More. Legacy
 *  statuses stay reachable through the chip the filter adds. */
const MORE_STATUSES = ['pending', 'started', 'payment_identified', 'done', 'cancelled', 'pending-payment', 'chart_generated'];

const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };

/** Date ranges worth one tap. Each returns [from, to] as the YYYY-MM-DD the API takes. */
const DATE_PRESETS = [
  { key: 'today',     label: 'Today',     range: () => [isoDay(daysAgo(0)), isoDay(daysAgo(0))] },
  { key: 'yesterday', label: 'Yesterday', range: () => [isoDay(daysAgo(1)), isoDay(daysAgo(1))] },
  { key: '7d',        label: '7 days',    range: () => [isoDay(daysAgo(6)), isoDay(daysAgo(0))] },
  { key: 'month',     label: 'Month',     range: () => { const n = new Date(); return [isoDay(new Date(n.getFullYear(), n.getMonth(), 1)), isoDay(n)]; } },
];

function parseCustomFields(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/** Hover text for the per-order generation-cost badge: one line per run. */
function genCostTooltip(runs) {
  let list = runs;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
  if (!Array.isArray(list) || !list.length) return 'AI report generation cost (accumulates over regenerations)';
  const total = list.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0);
  const lines = list.map(r => {
    const when = r.at ? new Date(r.at).toLocaleString() : '?';
    return `${when}  ${r.kind || 'run'}  $${(Number(r.cost_usd) || 0).toFixed(6)}  (${r.in_tokens || 0}→${r.out_tokens || 0} tok)`;
  });
  return `${list.length} generation run(s) — total $${total.toFixed(6)}\n\n${lines.join('\n')}`;
}

function OrdersPhone() {
  const { user, selectedClientId } = useAuthStore();
  const superAdmin = isSuperAdmin(user);
  const { can, isOwner } = usePermissions();
  // Report generation (horoscope/match/tarot): the buttons follow the same
  // permissions the server checks, so there is nothing to click that only 403s.
  // Shown to the owner, and to an operator the owner has given the report
  // permissions (Operators page). The server checks the same permissions.
  const showHoroscope = isOwner || can('ai.generate_report') || can('reports.edit');

  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  // ?source=web (set by the header's Web chip) narrows the list to website orders.
  const [searchParams, setSearchParams] = useSearchParams();
  const sourceFilter = searchParams.get('source') || '';
  const setSourceFilter = (v) => {
    const next = new URLSearchParams(searchParams);
    if (v) next.set('source', v); else next.delete('source');
    setSearchParams(next);
    setPage(1);
  };
  const [priceFilter, setPriceFilter] = useState(''); // '' any, a rupee amount, or 'none'
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [dir, setDir] = useState('desc'); // order date sort direction
  // '' every sale, 'bot' the ones nobody claimed, or a crm_users id.
  const [operator, setOperator] = useState('');
  const [openOrderId, setOpenOrderId] = useState(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [incomeOpen, setIncomeOpen] = useState(false);
  // Ticked orders, for sending a template to several people at once.
  const [selected, setSelected] = useState([]);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [editingOrder, setEditingOrder] = useState(null); // { id, orderId, fields }
  const [editingNoteId, setEditingNoteId] = useState(null);
  const [noteText, setNoteText] = useState('');
  const [productPopup, setProductPopup] = useState(null); // product object or 'loading'
  const [drawerCustomer, setDrawerCustomer] = useState(null); // { phone, name }
  const [showCreate, setShowCreate] = useState(false);
  const [horoscopeOrder, setHoroscopeOrder]   = useState(null);  // horoscope generate modal
  const [editorOrder, setEditorOrder]         = useState(null);  // horoscope editor drawer
  const [waMessageOrder, setWaMessageOrder]   = useState(null);  // WA message popup
  const [tarotOrder, setTarotOrder]           = useState(null);  // tarot generate modal
  const [tarotEditorOrder, setTarotEditorOrder] = useState(null); // tarot editor drawer
  const [marriageOrder, setMarriageOrder]       = useState(null); // marriage editor drawer
  const [matchOrder, setMatchOrder]             = useState(null); // match making editor drawer
  const [matchModalOrder, setMatchModalOrder]   = useState(null); // order modal opened on the match tab
  const [sectionEditor, setSectionEditor]       = useState(null); // { kind, order }: abroad / pregnancy editor drawer
  const [sectionModal, setSectionModal]         = useState(null); // { kind, order }: order modal opened on that report's tab
  const toast = useToast();
  const qc = useQueryClient();

  const clientId = superAdmin ? (selectedClientId || null) : user?.clientId;

  // Everything in the catalogue is shown to everyone. `isEnabled` controls what
  // happens on click, not whether the control exists — a feature nobody can see
  // is a feature nobody asks for. The backend still enforces entitlement.
  const { isEnabled, guard, showLocked, lockModal } = useFeatureGate(clientId, superAdmin);
  const showTarot = isOwner || can('ai.generate_report') || can('reports.edit');

  // Only the owner picks whose sales to look at. An operator has one
  // answer available to them and the server enforces it either way.
  const canPickOperator = isOwner && can('finance.income');
  const canMarkPaid = can('orders.mark_paid');
  const showIncome = true;
  const showMatch  = showHoroscope;
  const { data: operators = [] } = useQuery({
    queryKey: ['crm-users', clientId],
    queryFn: () => api.get('/crm-users', { params: { client_id: clientId } }).then(r => r.data),
    enabled: canPickOperator,
    // A missing list is not worth a red toast on a page that works without it.
    retry: false,
  });

  const { data: incomeData } = useQuery({
    queryKey: ['orders-income-summary', clientId, operator],
    queryFn: () => api.get('/orders/income-summary', {
      params: { ...(clientId && { client_id: clientId }), ...(operator && { operator }) },
    }).then(r => r.data),
    enabled: isEnabled('income_summary'),
  });


  // The prices orders were taken at, for the price filter. If the list cannot
  // be loaded the filter is simply not shown.
  const { data: priceData } = useQuery({
    queryKey: ['order-price-options', clientId],
    queryFn: () => api.get('/orders/price-options', { params: clientId ? { client_id: clientId } : {} }).then(r => r.data),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const priceOptions = (priceData?.prices || []).filter(p => p.price > 0);
  const hasNoPrice = (priceData?.prices || []).some(p => p.price === 0);

  const params = {
    page, limit: 20, dir,
    ...(search && { search }),
    ...(statusFilter && { status: statusFilter }),
    ...(sourceFilter && { source: sourceFilter }),
    ...(priceFilter && { price: priceFilter }),
    ...(dateFrom && { date_from: dateFrom }),
    ...(dateTo && { date_to: dateTo }),
    ...(operator && { operator }),
    ...(clientId && { client_id: clientId }),
  };

  const [hasGenerating, setHasGenerating] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ['orders', params],
    queryFn: () => api.get('/orders', { params }).then(r => r.data),
    keepPreviousData: true,
    refetchInterval: hasGenerating ? 8000 : false,
  });

  const orders = data?.orders || [];

  // Update hasGenerating whenever orders data changes (includes both horoscope and tarot)
  React.useEffect(() => {
    const anyGenerating = orders.some(o => {
      const hd = o.horoscope_data && typeof o.horoscope_data === 'string'
        ? (() => { try { return JSON.parse(o.horoscope_data); } catch { return {}; } })()
        : (o.horoscope_data || {});
      if (hd.generating === true || hd.quantum_generating === true || hd.marriage_generating === true || hd.match_generating === true) return true;
      if (SECTION_KIND_LIST.some(k => isGenerating(hd, k.key))) return true;
      const td = o.tarot_data && typeof o.tarot_data === 'string'
        ? (() => { try { return JSON.parse(o.tarot_data); } catch { return {}; } })()
        : (o.tarot_data || {});
      return td.generating === true;
    });
    setHasGenerating(anyGenerating);
  }, [orders]);

  // A report finishing used to be visible only by opening the order. Say so
  // when it happens, for any order still on this page.
  const wasGenerating = React.useRef(new Map());
  React.useEffect(() => {
    const now = new Map();
    for (const o of orders) {
      const f = orderFacts(o);
      if (f.generating) now.set(o.order_id, f.name);
    }
    for (const [id, name] of wasGenerating.current) {
      if (now.has(id)) continue;
      const cur = orders.find(o => o.order_id === id);
      if (!cur) continue;
      if (orderFacts(cur).failed) toast.error(`Report for ${name} failed`);
      else toast.success(`Report for ${name} is ready`);
    }
    wasGenerating.current = now;
  }, [orders]);
  const generatingNow = orders.filter(o => orderFacts(o).generating).length;

  // The three report buttons on a phone card: Horoscope, Match and Tarot, each in
  // the state it is in. Owner-only, like every report control.
  const reportButtons = (o, f) => {
    const hd = f.hd || {};
    const td = f.td || {};
    const items = [];
    if (showHoroscope) {
      items.push({
        key: 'horoscope', label: 'Horoscope',
        busy: hd.generating === true || hd.quantum_generating === true,
        pct: hd.progress?.percent ?? null,
        done: f.horoscopeDone, error: f.horoscopeError,
        locked: !isEnabled('horoscope_reading'),
        onClick: f.horoscopeDone && !f.horoscopeError
          ? () => setEditorOrder(o)
          : guard('horoscope_reading', () => setHoroscopeOrder(o)),
      });
      items.push({
        key: 'match', label: 'Match',
        busy: hd.match_generating === true,
        pct: hd.match_progress?.percent ?? null,
        done: f.matchDone, error: !f.matchDone ? f.matchError : null,
        locked: !isEnabled('match_making'),
        onClick: guard('match_making', f.matchDone ? () => setMatchOrder(o) : () => setMatchModalOrder(o)),
      });
    }
    if (showTarot) {
      items.push({
        key: 'tarot', label: 'Tarot',
        busy: td.generating === true,
        pct: null,
        done: f.tarotDone, error: f.tarotError,
        locked: !isEnabled('tarot_reading'),
        onClick: f.tarotDone && !f.tarotError
          ? () => setTarotEditorOrder(o)
          : guard('tarot_reading', () => setTarotOrder(o)),
      });
    }
    return items;
  };


  const updateStatus = useMutation({
    mutationFn: ({ orderId, status }) => api.patch(`/orders/${orderId}/status`, { status }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['orders'] }); toast.success('Status updated'); },
    onError: () => toast.error('Failed to update status'),
  });

  const updateFields = useMutation({
    mutationFn: ({ orderId, custom_fields }) => api.patch(`/orders/${orderId}/fields`, { custom_fields }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['orders'] }); setEditingOrder(null); toast.success('Order updated'); },
    onError: () => toast.error('Failed to update order'),
  });

  const deleteOrder = useMutation({
    mutationFn: (orderId) => api.delete(`/orders/${orderId}`, { params: clientId ? { client_id: clientId } : {} }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['orders'] }); toast.success('Order deleted'); },
    onError: (e) => toast.error(e?.response?.data?.error || 'Failed to delete order'),
  });

  const confirmDelete = (o) => {
    const who = o.customer_name || o.phone || o.phone_number || '';
    if (window.confirm(`Delete order ${o.order_id}${who ? ` for ${who}` : ''}?\n\nThis cannot be undone. The conversation is kept.`)) {
      deleteOrder.mutate(o.order_id);
    }
  };

  const updateNotes = useMutation({
    mutationFn: ({ orderId, notes }) => api.patch(`/orders/${orderId}/notes`, { notes }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['orders'] }); setEditingNoteId(null); toast.success('Note saved'); },
    onError: () => toast.error('Failed to save note'),
  });

  const handleProductClick = async (cf, orderClientId) => {
    setProductPopup('loading');
    try {
      if (cf.product_id) {
        const ids = String(cf.product_id).split(',').map(s => s.trim()).filter(Boolean);
        const results = await Promise.all(ids.map(id => api.get(`/products/${id}`).then(r => r.data.product).catch(() => null)));
        const products = results.filter(Boolean);
        setProductPopup(products.length ? products : 'notfound');
      } else if (cf.product) {
        const searchClientId = orderClientId || clientId;
        const names = String(cf.product).split(',').map(s => s.split(/\s*[—–-]\s*Rs/i)[0].trim()).filter(Boolean);
        const results = await Promise.all(names.map(name =>
          api.get('/products', { params: { search: name, limit: 1, ...(searchClientId && { client_id: searchClientId }) } })
            .then(r => r.data.products?.[0]).catch(() => null)
        ));
        const products = results.filter(Boolean);
        setProductPopup(products.length ? products : 'notfound');
      } else {
        setProductPopup('notfound');
      }
    } catch { setProductPopup('notfound'); }
  };

  const handleExport = async () => {
    const exportParams = new URLSearchParams({ ...(clientId && { client_id: clientId }), ...(statusFilter && { status: statusFilter }), ...(priceFilter && { price: priceFilter }), ...(search && { search }), ...(dateFrom && { date_from: dateFrom }), ...(dateTo && { date_to: dateTo }), ...(operator && { operator }) });
    const token = localStorage.getItem('crm_token');
    const res = await fetch(`/api/orders/export?${exportParams}`, { headers: { Authorization: `Bearer ${token}` } });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'orders.csv'; a.click();
    URL.revokeObjectURL(url);
  };

  // Column count for colSpan
  const colCount = superAdmin ? 7 : 6;

  // One request for the page rather than one per row. The ids come from the
  // orders already loaded, so this follows whatever filter and page is showing.
  const visibleOrderIds = (data?.orders || []).map(o => o.order_id).filter(Boolean);
  const { data: metaStatusData } = useQuery({
    queryKey: ['meta-statuses', clientId, visibleOrderIds.join(',')],
    queryFn: () => api.get('/plugins/meta/statuses', {
      params: { order_ids: visibleOrderIds.join(','), ...(clientId && { client_id: clientId }) },
    }).then(r => r.data.statuses),
    enabled: visibleOrderIds.length > 0,
    staleTime: 30_000,
    retry: false,
  });
  const metaStatuses = metaStatusData || {};

  // Who has already had a marketing template. The send skips repeats on its
  // own, but only once it is running - by then you have already decided how
  // many people to message. This is what makes the count right beforehand.
  const { data: templateSendData } = useQuery({
    queryKey: ['template-sends', clientId, visibleOrderIds.join(',')],
    queryFn: () => api.get('/plugins/whatsapp/template-sends', {
      params: { order_ids: visibleOrderIds.join(','), ...(clientId && { client_id: clientId }) },
    }).then(r => r.data.sends),
    enabled: visibleOrderIds.length > 0,
    staleTime: 30_000,
    retry: false,
  });
  const templateSends = templateSendData || {};


  const openOrder = orders.find(x => x.id === openOrderId) || null;
  const filtersActive = !!(operator || dateFrom || dateTo || priceFilter || sourceFilter);
  // Which preset the current dates are, if any; dates that match none are a custom range.
  const activePreset = (dateFrom && dateTo)
    ? (DATE_PRESETS.find(p => { const [a, b] = p.range(); return a === dateFrom && b === dateTo; })?.key || null)
    : null;
  const customDates = !!(dateFrom || dateTo) && !activePreset;
  // What the phone's More panel is hiding that is switched on, so a hidden filter never goes unnoticed.
  const moreCount = (operator ? 1 : 0) + (priceFilter ? 1 : 0) + (dir !== 'desc' ? 1 : 0);
  // The phone's date select: a preset, a custom range, or nothing.
  const dateSelect = activePreset || ((customDates || customOpen) ? 'custom' : '');
  const statusOptions = [...QUICK_STATUSES, ...MORE_STATUSES];
  if (statusFilter && !statusOptions.includes(statusFilter)) statusOptions.push(statusFilter);
  const chip = (active) => ({
    background: active ? 'var(--accent)' : 'var(--bg-card)',
    color: active ? '#fff' : 'var(--text-2)',
    border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
  });
  const fieldCls = 'text-sm rounded-lg px-3 py-2 outline-none';
  const fieldStyle = { background: 'var(--bg-card)', color: 'var(--text-1)', border: '1px solid var(--border)' };

  const pill = (bg, color) => ({ background: bg, color });

  return (
    <Layout>
      {lockModal}
      <div className="flex flex-col h-full">
        {/* Phone: one slim line. Income and the filters scroll with the list, so once you
            start scrolling the list has the whole screen. */}
        <div className="md:hidden px-4 pt-3 pb-3 shrink-0" style={{ background: 'var(--bg-surface)', borderBottom: '1px solid var(--border)' }}>
          <div className="flex items-center gap-2">
            <h1 className="text-lg font-semibold m-0 mr-1" style={{ color: 'var(--text-1)' }}>Orders</h1>
            <input value={search} onChange={e => { setSearch(e.target.value); setPage(1); }}
              placeholder="Search name, phone or order number"
              aria-label="Search orders"
              className={`${fieldCls} flex-1 min-w-0 text-base`} style={fieldStyle} />
            <button type="button" onClick={() => setShowCreate(true)} aria-label="New order"
              className="text-lg font-medium text-white rounded-lg w-10 h-10 cursor-pointer border-0 shrink-0 leading-none"
              style={{ background: 'var(--accent)' }}>
              +
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto px-4 sm:px-6 py-4">
          {/* Phone filters: two select boxes and More, one row. Income is one line that opens. */}
          <div className="md:hidden">
            {isEnabled('income_summary') ? (
              <div className="mb-2">
                <button type="button" onClick={() => setIncomeOpen(v => !v)} aria-expanded={incomeOpen}
                  className="w-full flex items-center justify-between text-xs font-medium px-3 py-2 rounded-lg cursor-pointer"
                  style={{ background: 'rgba(16,185,129,0.10)', color: '#047857', border: '1px solid rgba(16,185,129,0.25)' }}>
                  <span>This month: LKR {Math.round(Number(incomeData?.total) || 0).toLocaleString()}</span>
                  <span>{incomeOpen ? '▲' : '▼'}</span>
                </button>
                {incomeOpen && (
                  <div className="flex gap-1.5 flex-wrap mt-1.5 empty:hidden">
                    <IncomeBadges income={incomeData} operator={operator} onPick={(v) => { setOperator(v); setPage(1); }} />
                  </div>
                )}
              </div>
            ) : (
              <button
                onClick={() => showLocked('income_summary')}
                title="Income Summary: see what this does"
                className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 mb-2 rounded-lg bg-slate-50 text-slate-400 border border-slate-200 border-dashed cursor-pointer hover:bg-slate-100"
              >
                This month: LKR ••••• <LockBadge />
              </button>
            )}

            <div className="grid grid-cols-[1fr_1fr_auto] gap-2 mb-2">
              <select aria-label="Date" value={dateSelect}
                onChange={e => {
                  const v = e.target.value;
                  if (v === '') { setDateFrom(''); setDateTo(''); setCustomOpen(false); }
                  else if (v === 'custom') { setCustomOpen(true); }
                  else { const p = DATE_PRESETS.find(x => x.key === v); const [a, b] = p.range(); setDateFrom(a); setDateTo(b); setCustomOpen(false); }
                  setPage(1);
                }}
                className={`${fieldCls} w-full min-w-0 text-base`}
                style={dateSelect ? { ...fieldStyle, borderColor: 'var(--accent)', color: 'var(--accent)' } : fieldStyle}>
                <option value="">All dates</option>
                {DATE_PRESETS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                <option value="custom">Custom range</option>
              </select>
              <select aria-label="Status" value={statusFilter}
                onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
                className={`${fieldCls} w-full min-w-0 text-base`}
                style={statusFilter ? { ...fieldStyle, borderColor: 'var(--accent)', color: 'var(--accent)' } : fieldStyle}>
                <option value="">All statuses</option>
                {statusOptions.map(s => <option key={s} value={s}>{statusLabel(s)}</option>)}
              </select>
              <button type="button" onClick={() => setFiltersOpen(v => !v)} aria-expanded={filtersOpen}
                className={`${fieldCls} cursor-pointer`}
                style={moreCount ? { ...fieldStyle, borderColor: 'var(--accent)', color: 'var(--accent)' } : fieldStyle}>
                More{moreCount ? ` (${moreCount})` : ''}
              </button>
            </div>

            {dateSelect === 'custom' && (
              <div className="grid grid-cols-2 gap-2 mb-2">
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-3)' }}>
                  From
                  <input type="date" value={dateFrom} onChange={e => { setDateFrom(e.target.value); setPage(1); }}
                    className={`${fieldCls} text-base min-w-0`} style={fieldStyle} />
                </label>
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-3)' }}>
                  To
                  <input type="date" value={dateTo} onChange={e => { setDateTo(e.target.value); setPage(1); }}
                    className={`${fieldCls} text-base min-w-0`} style={fieldStyle} />
                </label>
              </div>
            )}

            {filtersOpen && (
              <div className="flex flex-col gap-3 mb-2 p-3 rounded-xl" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }}>
                {(priceOptions.length > 0 || priceFilter) && (
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-3)' }}>
                    Price
                    <select value={priceFilter} onChange={e => { setPriceFilter(e.target.value); setPage(1); }}
                      className={`${fieldCls} text-base`}
                      style={priceFilter ? { ...fieldStyle, borderColor: 'var(--accent)', color: 'var(--accent)' } : fieldStyle}>
                      <option value="">All prices</option>
                      {priceOptions.map(p => <option key={p.price} value={String(p.price)}>Rs {p.price.toLocaleString()} ({p.count})</option>)}
                      {hasNoPrice && <option value="none">No price recorded</option>}
                    </select>
                  </label>
                )}
                <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-3)' }}>
                  Channel
                  <select value={sourceFilter} onChange={e => setSourceFilter(e.target.value)}
                    className={`${fieldCls} text-base`}
                    style={sourceFilter ? { ...fieldStyle, borderColor: 'var(--accent)', color: 'var(--accent)' } : fieldStyle}>
                    <option value="">All channels</option>
                    <option value="web">Website only</option>
                  </select>
                </label>
                {canPickOperator && (
                  <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-3)' }}>
                    Whose sales
                    <select value={operator} onChange={e => { setOperator(e.target.value); setPage(1); }}
                      className={`${fieldCls} text-base`} style={fieldStyle}>
                      <option value="">Everyone</option>
                      <option value="bot">Bot only</option>
                      {operators.map(o => (
                        <option key={o.id} value={String(o.id)}>
                          {o.display_name || o.username}{o.active ? '' : ' (disabled)'}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="flex items-center gap-2 flex-wrap">
                  <button type="button"
                    onClick={() => { setDir(d => (d === 'desc' ? 'asc' : 'desc')); setPage(1); }}
                    className={`${fieldCls} cursor-pointer`} style={fieldStyle}>
                    {dir === 'desc' ? 'Newest first' : 'Oldest first'}
                  </button>
                  <button type="button" onClick={handleExport} className={`${fieldCls} cursor-pointer`} style={fieldStyle}>Export</button>
                  {(moreCount > 0 || filtersActive || statusFilter) && (
                    <button type="button" className="text-sm cursor-pointer bg-transparent border-0 ml-auto"
                      style={{ color: 'var(--accent)' }}
                      onClick={() => { setOperator(''); setDateFrom(''); setDateTo(''); setStatusFilter(''); setPriceFilter(''); setSourceFilter(''); setCustomOpen(false); setDir('desc'); setPage(1); }}>
                      Clear all
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {selected.length > 0 && (
            <div className="flex items-center gap-3 mb-3 px-3 py-2 rounded-xl sticky top-0 z-10"
                 style={{ background: 'var(--bg-card)', border: '1px solid var(--accent)' }}>
              <span className="text-sm font-medium" style={{ color: 'var(--text-1)' }}>{selected.length} selected</span>
              <button onClick={() => setTemplateOpen(true)}
                className="px-3 py-1.5 text-sm font-medium text-white rounded-lg border-0 cursor-pointer"
                style={{ background: 'var(--accent)' }}>
                Send WhatsApp template
              </button>
              <button onClick={() => setSelected([])}
                className="text-sm bg-transparent border-0 cursor-pointer ml-auto" style={{ color: 'var(--text-3)' }}>Clear</button>
            </div>
          )}

          {generatingNow > 0 && (
            <div role="status" className="flex items-center gap-2 mb-3 px-3 py-2 rounded-xl text-sm"
                 style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid var(--border)', color: 'var(--text-2)' }}>
              <span className="w-3 h-3 border-2 rounded-full animate-spin inline-block"
                style={{ borderColor: 'var(--border)', borderTopColor: 'var(--accent)' }} />
              {generatingNow} report{generatingNow === 1 ? '' : 's'} generating. This list updates by itself.
            </div>
          )}

          {isLoading ? (
            <div className="flex justify-center py-12"><Spinner /></div>
          ) : orders.length === 0 ? (
            <div className="py-16 text-center">
              <div className="text-base font-medium" style={{ color: 'var(--text-1)' }}>No orders match</div>
              <div className="text-sm mt-1" style={{ color: 'var(--text-3)' }}>
                {(search || statusFilter || filtersActive) ? 'Try clearing the search or filters.' : 'New orders from chats appear here.'}
              </div>
              {(search || statusFilter || filtersActive) && (
                <button type="button" className="mt-3 text-sm cursor-pointer bg-transparent border-0" style={{ color: 'var(--accent)' }}
                  onClick={() => { setSearch(''); setStatusFilter(''); setPriceFilter(''); setOperator(''); setDateFrom(''); setDateTo(''); setSourceFilter(''); setPage(1); }}>
                  Clear everything
                </button>
              )}
            </div>
          ) : (
            <ul className="list-none m-0 p-0 flex flex-col gap-2">
              {orders.map(o => {
                const f = orderFacts(o);
                const needsPayment = !!f.paymentIdentified && o.status !== 'payment_received';
                const isOpen = openOrderId === o.id;
                const paidLocked = (s) => !canMarkPaid && PAID_STATUSES.includes(s) && !o.credited_at;
                const statusControl = (
                  <select aria-label={`Status of order ${o.order_id}`} value={o.status}
                    onChange={e => updateStatus.mutate({ orderId: o.order_id, status: e.target.value })}
                    className={`text-xs font-medium rounded-lg px-2 py-1.5 border cursor-pointer outline-none max-w-[10.5rem] ${STATUS_COLORS[o.status] || 'bg-slate-100 text-slate-600 border-slate-200'}`}>
                    {!STATUS_OPTIONS.includes(o.status) && <option value={o.status}>{statusLabel(o.status)}</option>}
                    {STATUS_OPTIONS.map(s => (
                      <option key={s} value={s} disabled={paidLocked(s)}>
                        {statusLabel(s)}{paidLocked(s) ? ' (owner only)' : ''}
                      </option>
                    ))}
                  </select>
                );
                const cfRow = parseJson(o.custom_fields, {}) || {};
                const card = cfRow.online_payment;
                const webBadges = cfRow.source === 'web' && (
                  <span className="flex items-center gap-1 flex-wrap">
                    <span className="px-1.5 py-0.5 rounded text-[11px] font-medium bg-orange-50 border border-orange-200 text-orange-700">🌐 Web</span>
                    {card && (() => {
                      const st = card.status || 'captured';
                      const look = card.expected_amount != null ? ['bg-red-50 border-red-300 text-red-700', 'Card: amount mismatch']
                        : st === 'captured'   ? ['bg-emerald-50 border-emerald-200 text-emerald-700', 'Paid by card']
                        : st === 'authorized' ? ['bg-amber-50 border-amber-300 text-amber-700', 'Card held, not charged yet']
                        : ['bg-slate-50 border-slate-200 text-slate-600', 'Card hold released (not charged)'];
                      const when = card.captured_at || card.paid_at || card.authorized_at || card.released_at || '';
                      return (
                        <span className={`px-1.5 py-0.5 rounded text-[11px] font-medium border ${look[0]}`}
                          title={`${st} · ${card.currency} ${card.amount} via ${card.provider} on ${String(when).slice(0, 10)} · ref ${card.reference}${card.expected_amount != null ? ` · ORDER PRICE WAS ${card.expected_amount}` : ''}${card.release_reason ? ` · ${card.release_reason}` : ''}`}>
                          💳 {look[1]}
                        </span>
                      );
                    })()}
                  </span>
                );
                const statusWithBadges = webBadges
                  ? <span className="flex flex-col gap-1">{statusControl}{webBadges}</span>
                  : statusControl;
                return (
                  <li key={o.id}>
                    {/* Phone: its own card. Web: the row below, with its columns. */}
                    <OrderCardMobile
                      o={o} f={f} needsPayment={needsPayment} isOpen={isOpen}
                      checked={selected.includes(o.order_id)}
                      onCheck={on => setSelected(prev => on ? [...prev, o.order_id] : prev.filter(x => x !== o.order_id))}
                      onOpen={() => setOpenOrderId(o.id)}
                      onChat={() => setDrawerCustomer({ phone: f.phone, name: f.name })}
                      statusControl={statusWithBadges}
                      metaMarker={<MetaRowMarker orderId={o.order_id} clientId={clientId} state={metaStatuses[o.order_id]} />}
                      reports={reportButtons(o, f)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {data && (
          <div className="px-4 sm:px-6 py-3 flex items-center justify-between shrink-0" style={{ borderTop: '1px solid var(--border)', background: 'var(--bg-surface)' }}>
            <span className="text-sm" style={{ color: 'var(--text-3)' }}>{data.total} total</span>
            {data.total > 20 && <Pagination page={page} total={data.total} limit={20} onChange={setPage} />}
          </div>
        )}
      </div>

      <OrderDetailDrawer
        order={openOrder}
        clientId={clientId}
        canMarkPaid={canMarkPaid}
        showHoroscope={showHoroscope}
        showMatch={showMatch}
        showTarot={showTarot}
        isEnabled={isEnabled}
        guard={guard}
        open={{
          horoscope:     () => setHoroscopeOrder(openOrder),
          horoscopeEdit: () => setEditorOrder(openOrder),
          wa:            () => setWaMessageOrder(openOrder),
          marriage:      () => setMarriageOrder(openOrder),
          sectionReport:    (kind) => setSectionEditor({ kind, order: openOrder }),
          sectionReportNew: (kind) => setSectionModal({ kind, order: openOrder }),
          match:         () => setMatchOrder(openOrder),
          matchNew:      () => setMatchModalOrder(openOrder),
          tarot:         () => setTarotOrder(openOrder),
          tarotEdit:     () => setTarotEditorOrder(openOrder),
        }}
        onChat={() => {
          const f = orderFacts(openOrder);
          setDrawerCustomer({ phone: f.phone, name: f.name });
        }}
        onProduct={() => handleProductClick(orderFacts(openOrder).cf || {}, openOrder.client_id)}
        onDelete={() => { confirmDelete(openOrder); setOpenOrderId(null); }}
        onClose={() => setOpenOrderId(null)}
      />
      {/* Product detail popup */}
      {productPopup && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={() => setProductPopup(null)}>
          <div className="rounded-2xl shadow-xl w-full max-w-sm mx-4 overflow-hidden" style={{ background: 'var(--bg-card)', border: '1px solid var(--border)' }} onClick={e => e.stopPropagation()}>
            {productPopup === 'loading' ? (
              <div className="flex justify-center items-center py-16"><Spinner /></div>
            ) : productPopup === 'notfound' ? (
              <div className="p-6 text-center text-sm" style={{ color: 'var(--text-3)' }}>Product not found</div>
            ) : (
              <div className="max-h-[80vh] overflow-y-auto">
                {productPopup.map((p, i) => (
                  <div key={p.id} style={i > 0 ? { borderTop: '1px solid var(--border)' } : {}}>
                    {p.image_url && (
                      <img src={p.image_url} alt={p.name} className="w-full h-48 object-cover" />
                    )}
                    <div className="p-5">
                      <div className="font-semibold text-base mb-0.5" style={{ color: 'var(--text-1)' }}>{p.name}</div>
                      {p.category && <div className="text-xs mb-2" style={{ color: 'var(--accent)' }}>{p.category}{p.subcategory ? ` · ${p.subcategory}` : ''}</div>}
                      {p.description && <div className="text-sm mb-3" style={{ color: 'var(--text-2)' }}>{p.description}</div>}
                      <div className="text-sm font-semibold mb-3" style={{ color: 'var(--text-1)' }}>
                        {p.currency || 'Rs'} {p.price_max ? `${p.price} – ${p.price_max}` : p.price}
                      </div>
                      {p.attributes && Object.keys(p.attributes).length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {Object.entries(p.attributes).map(([k, v]) => (
                            <span key={k} className="text-xs rounded-full px-2 py-0.5" style={{ background: 'var(--bg-surface)', color: 'var(--text-2)' }}>{k}: {v}</span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="px-5 py-3 flex justify-end" style={{ borderTop: '1px solid var(--border)' }}>
              <button onClick={() => setProductPopup(null)} className="text-sm cursor-pointer bg-transparent border-0" style={{ color: 'var(--text-3)' }}>Close</button>
            </div>
          </div>
        </div>
      )}
      {templateOpen && (
        <SendTemplateModal
          orderIds={selected}
          alreadySent={selected.filter(id => templateSends[id])}
          clientId={clientId}
          onClose={() => setTemplateOpen(false)}
          onSent={() => setSelected([])}
        />
      )}

      <CreateOrderDrawer
        open={showCreate}
        onClose={() => setShowCreate(false)}
        clientId={clientId}
      />
      {horoscopeOrder && (
        <HoroscopeModal
          order={horoscopeOrder}
          clientId={clientId}
          showMatch={showMatch}
          showMarriage={showHoroscope}
          sectionKinds={showHoroscope ? SECTION_KIND_LIST.map(k => k.key) : []}
          onClose={() => setHoroscopeOrder(null)}
          onGenerated={() => qc.invalidateQueries({ queryKey: ['orders'] })}
        />
      )}
      {sectionModal && (
        <HoroscopeModal
          order={sectionModal.order}
          clientId={clientId}
          sectionKinds={[sectionModal.kind]}
          initialTab={sectionModal.kind}
          onClose={() => setSectionModal(null)}
          onGenerated={() => qc.invalidateQueries({ queryKey: ['orders'] })}
        />
      )}
      {matchModalOrder && (
        <HoroscopeModal
          order={matchModalOrder}
          clientId={clientId}
          showMatch
          initialTab="match"
          onClose={() => setMatchModalOrder(null)}
          onGenerated={() => qc.invalidateQueries({ queryKey: ['orders'] })}
        />
      )}
      {tarotOrder && (
        <TarotGenerateModal
          order={tarotOrder}
          clientId={clientId}
          onClose={() => setTarotOrder(null)}
          onGenerated={() => {
            qc.invalidateQueries({ queryKey: ['orders'] });
            setTarotOrder(null);
          }}
        />
      )}
      <TarotEditorDrawer
        order={tarotEditorOrder}
        clientId={clientId}
        open={!!tarotEditorOrder}
        onClose={() => setTarotEditorOrder(null)}
      />
      <HoroscopeEditorDrawer
        order={editorOrder}
        clientId={clientId}
        open={!!editorOrder}
        onClose={() => setEditorOrder(null)}
      />
      <MarriageEditorDrawer
        order={orders.find(o => o.order_id === marriageOrder?.order_id) || marriageOrder}
        clientId={clientId}
        open={!!marriageOrder}
        onClose={() => setMarriageOrder(null)}
      />
      <SectionReportEditorDrawer
        kind={sectionEditor?.kind}
        order={orders.find(o => o.order_id === sectionEditor?.order?.order_id) || sectionEditor?.order}
        clientId={clientId}
        open={!!sectionEditor}
        onClose={() => setSectionEditor(null)}
      />
      <MatchEditorDrawer
        order={orders.find(o => o.order_id === matchOrder?.order_id) || matchOrder}
        clientId={clientId}
        open={!!matchOrder}
        onClose={() => setMatchOrder(null)}
      />
      {waMessageOrder && (
        <WaMessageModal
          order={waMessageOrder}
          clientId={clientId}
          onClose={() => setWaMessageOrder(null)}
        />
      )}
      <Drawer
        open={!!drawerCustomer}
        onClose={() => setDrawerCustomer(null)}
        title={drawerCustomer?.name || drawerCustomer?.phone || 'Chat'}
      >
        {drawerCustomer && (
          <ChatThread customer={drawerCustomer} clientId={clientId} />
        )}
      </Drawer>
    </Layout>
  );
}

/** True from the md breakpoint up. Follows the window, so rotating a tablet swaps the layout. */
function useIsWide() {
  const query = '(min-width: 768px)';
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  React.useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setWide(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return wide;
}

/**
 * Two interfaces for one list. Desktop keeps the table it has always had: the
 * report buttons on the row, details that open in place, no drawer between you
 * and a report. Phones get the card layout built for a thumb. They are separate
 * pages rather than one squeezed to fit, so each can be right for its screen.
 */
export default function Orders() {
  return useIsWide() ? <OrdersWeb /> : <OrdersPhone />;
}
