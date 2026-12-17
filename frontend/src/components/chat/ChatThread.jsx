import { Fragment, useEffect, useRef, useCallback, useState } from 'react';
import { useInfiniteQuery, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import MetaTracking from '../orders/MetaTracking';
import MetaTrackingBadge from '../orders/MetaTrackingBadge';
import OrderWebLinks from '../orders/OrderWebLinks';
import MessageBubble from './MessageBubble';
import MessageInput from './MessageInput';
import PlaybookStrip from './PlaybookStrip';
import AstroChartModal from './AstroChartModal';
import HoroscopeQaPanel from './HoroscopeQaPanel';
import TarotModal from './TarotModal';
import GuardianAngelModal from './GuardianAngelModal';
import CreateOrderDrawer from './CreateOrderDrawer';
import { LeadPanel, LeadBody } from '../leads/LeadControls';
import QuizPanel from '../quiz/QuizPanel';
import { useQuizEnabled } from '../quiz/useQuiz';
import Spinner from '../ui/Spinner';
import { useToast } from '../ui/Toast';
import { ScheduledBar, ScheduleDialog } from './ScheduleMessage';
import { usePermissions } from '../../lib/permissions';
import { STATUS_OPTIONS, STATUS_COLORS } from '../../lib/utils';
import useSwipeBack from '../../lib/useSwipeBack';

/** The calendar day of a timestamp on the viewer's clock, for grouping. */
function dayKey(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}` : null;
}

/** "Today", "Yesterday", or "28 Sep" (with the year once it is not this one). */
function dayLabel(iso) {
  const d = new Date(iso);
  const now = new Date();
  if (dayKey(iso) === dayKey(now.toISOString())) return 'Today';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (dayKey(iso) === dayKey(y.toISOString())) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

export default function ChatThread({ customer, clientId, onBack, onCustomerDeleted, lastSeen = null, onMarkedUnread }) {
  const { phone, name } = customer;
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState(null);
  const [astroModalOpen, setAstroModalOpen]   = useState(false);
  const [horoscopeQaOpen, setHoroscopeQaOpen] = useState(false);
  const [tarotModalOpen, setTarotModalOpen]   = useState(false);
  const [guardianOpen, setGuardianOpen]       = useState(false);
  const [createOrderOpen, setCreateOrderOpen] = useState(false);
  const [messagePrefill, setMessagePrefill] = useState('');
  const [quizOpen, setQuizOpen] = useState(false);
  const quizEnabled = useQuizEnabled();
  useEffect(() => { setQuizOpen(false); }, [phone]);
  const toast = useToast();
  const perms = usePermissions();
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // The open history, fetched only when asked for.
  const [opensShown, setOpensShown] = useState(false);
  const { data: openLogData } = useQuery({
    queryKey: ['open-log', customer?.phone, clientId],
    queryFn: () => api.get(`/customers/${customer.phone}/open-log`, { params: clientId ? { client_id: clientId } : {} }).then(r => r.data),
    enabled: opensShown && !!customer?.phone,
    retry: false,
  });
  const qc = useQueryClient();
  const topRef = useRef();
  const bottomRef = useRef();
  const threadRef = useRef();
  const prevScrollHeight = useRef(0);

  // Swipe right to go back, as on a phone. Only bound when there is somewhere
  // to go back to.
  const swipe = useSwipeBack(onBack, !!onBack);

  // Escape closes the actions menu, as a keyboard user expects of any popover.
  useEffect(() => {
    if (!actionsOpen) return;
    const onKey = (e) => { if (e.key === 'Escape') setActionsOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actionsOpen]);

  const { data, fetchNextPage, hasNextPage, isFetchingNextPage, isLoading } = useInfiniteQuery({
    queryKey: ['messages', phone, clientId],
    queryFn: ({ pageParam }) => {
      const params = { limit: 50, ...(pageParam && { before: pageParam }), ...(clientId && { client_id: clientId }) };
      return api.get(`/messages/${phone}`, { params }).then(r => r.data);
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.messages[0]?.created_at : undefined,
    initialPageParam: null,
    // There is no push channel, so an open conversation has to ask. Eight
    // seconds is close enough to feel live when someone is replying for a
    // living; the interval stops while the tab is hidden so an idle CRM in a
    // background tab costs nothing.
    refetchInterval: 8_000,
    refetchIntervalInBackground: false,
  });

  // Flatten pages: reverse page order so oldest page first, newest page last → oldest msg at top, newest at bottom
  const allMessages = data?.pages.slice().reverse().flatMap(p => p.messages) ?? [];

  // Scroll to bottom on initial load and new messages, but not when loading older pages
  const prevPageCount = useRef(0);
  // Whether the reader is at the bottom; scrolling up turns it off.
  const stickToBottom = useRef(true);
  const prevMsgCount = useRef(0);
  useEffect(() => {
    const curPageCount = data?.pages.length ?? 0;
    const addedOlderPage = curPageCount > prevPageCount.current && prevPageCount.current > 0;
    prevPageCount.current = curPageCount;

    const first = prevMsgCount.current === 0;
    prevMsgCount.current = allMessages.length;
    if (addedOlderPage) return;

    // Follow the conversation only when already at the bottom. Someone reading
    // back through history should not be dragged away by an arriving message.
    const el = threadRef.current;
    const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (first || nearBottom) {
      // Scroll the message list only. scrollIntoView also scrolls every box
      // around it, the page included, which on an iPhone home screen app
      // pushed the whole screen up under the status bar.
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: first ? 'auto' : 'smooth' });
      else bottomRef.current?.scrollIntoView({ block: 'nearest', behavior: 'auto' });
      // Just opened: pictures already on the phone appear at once, before the
      // load listener below can see them, so settle at the bottom a few times.
      if (first && el) {
        for (const ms of [100, 400, 1000]) {
          setTimeout(() => { if (stickToBottom.current) el.scrollTop = el.scrollHeight; }, ms);
        }
      }
    }
  }, [allMessages.length, data?.pages.length]);

  // Pictures and videos arrive after the text, slowly on 4G, and each one makes
  // the chat taller after it has already scrolled down. While the reader is at
  // the bottom, keep them there as things load. Scrolling up stops this.
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    const onScroll = () => { stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; };
    // Again a moment later: a picture's caption and link appear just after it loads.
    const pin = () => { if (stickToBottom.current) el.scrollTop = el.scrollHeight; };
    const onLoaded = () => { pin(); requestAnimationFrame(pin); setTimeout(pin, 200); };
    el.addEventListener('scroll', onScroll, { passive: true });
    // load does not bubble, so listen in the capture phase for every img/video inside.
    el.addEventListener('load', onLoaded, true);
    el.addEventListener('loadedmetadata', onLoaded, true);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('load', onLoaded, true);
      el.removeEventListener('loadedmetadata', onLoaded, true);
    };
  }, []);

  // Preserve scroll position when older messages prepended
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    const diff = el.scrollHeight - prevScrollHeight.current;
    if (diff > 0 && prevScrollHeight.current > 0) {
      el.scrollTop += diff;
    }
    prevScrollHeight.current = el.scrollHeight;
  });

  // IntersectionObserver: load more when top sentinel visible
  const observerCb = useCallback((entries) => {
    if (entries[0].isIntersecting && hasNextPage && !isFetchingNextPage) {
      const el = threadRef.current;
      prevScrollHeight.current = el?.scrollHeight ?? 0;
      fetchNextPage();
    }
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  useEffect(() => {
    const el = topRef.current;
    if (!el) return;
    const obs = new IntersectionObserver(observerCb, { threshold: 0.1 });
    obs.observe(el);
    return () => obs.disconnect();
  }, [observerCb]);

  const handleDeleteMessage = async (msgId) => {
    if (!confirm('Hide this message from CRM? (Customer will still see it on WhatsApp)')) return;
    try {
      await api.delete(`/messages/${msgId}`, { params: clientId ? { client_id: clientId } : {} });
      qc.invalidateQueries({ queryKey: ['messages', phone] });
    } catch {
      toast.error('Failed to delete message');
    }
  };

  const handleDeleteHistory = async () => {
    if (!confirm('Clear all messages for this customer?')) return;
    try {
      await api.delete(`/customers/${phone}/messages`, { params: clientId ? { client_id: clientId } : {} });
      qc.invalidateQueries({ queryKey: ['messages', phone] });
      qc.invalidateQueries({ queryKey: ['customers'] });
      toast.success('Chat history cleared');
    } catch {
      toast.error('Failed to clear history');
    }
  };

  const handleDeleteCustomer = async () => {
    if (!confirm(`Delete customer ${name || phone} and all their data?`)) return;
    try {
      await api.delete(`/customers/${phone}`, { params: clientId ? { client_id: clientId } : {} });
      qc.invalidateQueries({ queryKey: ['customers'] });
      toast.success('Customer deleted');
      onCustomerDeleted?.();
    } catch {
      toast.error('Failed to delete customer');
    }
  };

  const totalCost = allMessages.reduce((sum, m) => sum + (parseFloat(m.cost_usd) || 0), 0);

  const { data: aiModeData, refetch: refetchAiMode } = useQuery({
    queryKey: ['ai-mode', phone, clientId],
    queryFn: () => api.get(`/customers/${phone}/ai-mode`, {
      params: clientId ? { client_id: clientId } : {}
    }).then(r => r.data),
  });
  const aiEnabled = aiModeData?.ai_enabled ?? true;
  const ownedBy = aiModeData?.owned_by ?? null;
  const mineAlready = ownedBy != null && ownedBy === perms.user?.uid;

  const { data: addonsData } = useQuery({
    queryKey: ['addons-status', clientId],
    queryFn: () => api.get('/crm/addons-status', { params: clientId ? { client_id: clientId } : {} }).then(r => r.data),
    enabled: !!clientId,
  });
  const crmMediaEnabled = addonsData?.addons?.includes('crm_media_send') ?? false;

  const { data: ordersData, refetch: refetchOrders } = useQuery({
    queryKey: ['chat-orders', phone, clientId],
    queryFn: () => api.get('/orders', { params: { search: phone, limit: 20, ...(clientId && { client_id: clientId }) } }).then(r => r.data),
  });
  const customerOrders = ordersData?.orders || [];

  // ── Lead quality and call log ───────────────────────────────────────────────
  const cp = clientId ? { client_id: clientId } : {};
  const canLead = perms.can('followups.schedule');
  const { data: lead } = useQuery({
    queryKey: ['lead', phone, clientId],
    queryFn: () => api.get(`/customers/${encodeURIComponent(phone)}/lead`, { params: cp }).then(r => r.data),
    enabled: perms.can('followups.view'),
  });

  const updateStatusMutation = useMutation({
    mutationFn: ({ orderId, status }) => api.patch(`/orders/${orderId}/status`, { status }),
    onSuccess: () => { refetchOrders(); qc.invalidateQueries({ queryKey: ['customers'] }); toast.success('Status updated'); },
    onError: () => toast.error('Failed to update status'),
  });

  // React to a message with an emoji. WhatsApp shows it to the customer; the
  // thread is refreshed so the badge appears without waiting for the poll.
  const reactMutation = useMutation({
    mutationFn: ({ id, emoji }) => api.post(`/messages/${id}/react`, { emoji }, { params: cp }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['messages', phone] }),
    onError: (e) => toast.error(e?.response?.data?.error || 'Could not send the reaction'),
  });

  const reextractMutation = useMutation({
    mutationFn: () => api.post('/crm/media/reextract', { phone }, { params: cp }),
    onSuccess: (r) => {
      const d = r.data || {};
      qc.invalidateQueries({ queryKey: ['messages', phone] });
      toast.success(
        d.candidates === 0 ? 'Nothing to re-extract'
        : `${d.extracted}/${d.candidates} media re-read` + (d.file_missing ? ` (${d.file_missing} file gone)` : ''),
      );
    },
    onError: (e) => toast.error(e?.response?.data?.error || 'Re-extract failed'),
  });

  const handleDragOver = (e) => {
    if (!crmMediaEnabled) return;
    e.preventDefault();
    setDragOver(true);
  };
  const handleDragLeave = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false);
  };
  // Dropped files are handed to the composer, which sends them with the same
  // checks and the same progress banner as files picked with the paperclip.
  const handleDrop = (e) => {
    if (!crmMediaEnabled) return;
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) setDroppedFiles(files);
  };

  // Claiming silences the bot and records who is working the chat. Releasing
  // hands it back. Credit for a sale is decided from that record, not from who
  // happened to type last.
  const claimMutation = useMutation({
    mutationFn: () => api.post(`/customers/${phone}/claim`, {},
      { params: clientId ? { client_id: clientId } : {} }),
    onSuccess: () => refetchAiMode(),
    onError: (e) => toast.error(e?.response?.data?.error || 'Could not take over this chat'),
  });
  const releaseMutation = useMutation({
    mutationFn: () => api.post(`/customers/${phone}/release`, {},
      { params: clientId ? { client_id: clientId } : {} }),
    onSuccess: () => refetchAiMode(),
    onError: (e) => toast.error(e?.response?.data?.error || 'Could not hand this chat back'),
  });

  const toggleAiMutation = useMutation({
    mutationFn: (enabled) => api.patch(`/customers/${phone}/ai-mode`, { enabled },
      { params: clientId ? { client_id: clientId } : {} }
    ),
    onSuccess: () => refetchAiMode(),
  });

  // Occasional AI tools. In the actions menu on a narrow screen, listed in the
  // side rail on a laptop so they cost one click, not two.
  const toolActions = [
    addonsData?.addons?.includes('astro_vedic_chart') && perms.can('ai.astro_chart') && customerOrders.some(o => o.status === 'pending')
      && ['Astrology message', () => setAstroModalOpen(true)],
    addonsData?.addons?.includes('tarot_reading') && perms.can('ai.generate_report')
      && ['Tarot reading', () => setTarotModalOpen(true)],
    addonsData?.addons?.includes('tarot_reading') && perms.can('ai.generate_report')
      && ['Guardian Angel message', () => setGuardianOpen(true)],
    addonsData?.addons?.includes('horoscope_followup_qa') && perms.can('ai.generate_report')
      && ['Report Q&A', () => setHoroscopeQaOpen(true)],
  ].filter(Boolean);
  const railHasLead = perms.can('followups.view');
  const showRail = railHasLead || toolActions.length > 0;

  return (
    <div
      className={`chat-thread relative flex flex-col h-full bg-white ${swipe.dragging ? 'shadow-2xl' : ''}`}
      style={swipe.style}
      {...swipe.handlers}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag & drop overlay */}
      {dragOver && (
        <div className="absolute inset-0 z-50 flex items-center justify-center bg-violet-500/10 border-2 border-dashed border-violet-400 rounded pointer-events-none">
          <div className="flex flex-col items-center gap-2 text-violet-600">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
            </svg>
            <span className="text-sm font-semibold">Drop file to send</span>
            <span className="text-xs opacity-70">Image, PDF or audio</span>
          </div>
        </div>
      )}
      {/* The thread's own width decides its layout (the @ variants), because it
          is also shown in a drawer and a modal on a wide window. Modals sit
          outside this wrapper so they still cover the screen. */}
      <div className="@container flex-1 min-h-0 flex flex-col">
      {/* Header. One component for every width: name, the lead, who is
          answering, and the order button, with everything occasional behind one
          menu. On a phone the controls wrap to a second line under the name; on
          a desk they sit on the same line. */}
      <header className="border-b border-slate-200 bg-white shrink-0 z-10 flex flex-wrap items-center gap-x-2 gap-y-1.5 px-2 py-2 @xl:px-4 @xl:py-2.5">
        {onBack && (
          <button
            onClick={onBack}
            className="order-1 @xl:hidden shrink-0 w-10 h-10 -ml-1 flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 border-0 bg-transparent cursor-pointer"
            aria-label="Back to chats"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>
        )}

        <div className="order-2 flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="text-[15px] font-semibold text-slate-800 truncate leading-snug">{name || phone}</div>
            {/* Which prompt strategy this chat runs, so a reply can be judged against the right rules. */}
            {(aiModeData?.prompt_strategy || aiModeData?.strategy_test_enabled) && (
              <span
                className={`shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded ${aiModeData?.prompt_strategy === 'B' ? 'bg-fuchsia-100 text-fuchsia-700' : 'bg-sky-100 text-sky-700'}`}
                title={aiModeData?.prompt_strategy ? `This chat runs prompt strategy ${aiModeData.prompt_strategy}` : 'Started before the A/B split, so it runs strategy A'}
              >{aiModeData?.prompt_strategy === 'B' ? 'Strategy B' : aiModeData?.prompt_strategy === 'A' ? 'Strategy A' : 'A (existing)'}</span>
            )}
          </div>
          {name && <div className="text-xs text-slate-500 truncate tabular-nums">{phone}</div>}
          {lastSeen?.at && (
            // Wraps instead of cutting off, so the whole time is readable on a phone.
            // Tap it for the full open history.
            <button type="button" onClick={() => setOpensShown(v => !v)}
              className="block text-left text-[11px] leading-snug text-slate-400 whitespace-normal break-words bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted"
              title="Tap to see every time this chat was opened">
              Opened earlier: {lastSeen.by || 'unknown'} · {new Date(lastSeen.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </button>
          )}
          {opensShown && (
            <div className="mt-1 text-[11px] leading-snug text-slate-500 max-h-48 overflow-y-auto rounded-md border border-slate-200 p-1.5">
              {!openLogData ? 'Loading…' : !openLogData.opens?.length ? 'No opens recorded yet.' : openLogData.opens.map((o, i) => (
                <div key={i} className="py-0.5">
                  {new Date(o.opened_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                  {' · '}{o.opened_by || '?'} · {o.browser || o.device || '?'}
                  {' · '}{o.source === 'tap' ? 'tapped in the list' : o.source === 'link' ? 'opened from a link' : o.source === 'tab_shown' ? 'tab came back into view' : 'how unknown'}
                  {o.tab_id ? ` · tab ${o.tab_id}` : ''}{o.ip ? ` · ${o.ip}` : ''}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Primary controls: second line on a phone, inline on a desk. */}
        <div className="order-4 @xl:order-3 basis-full @xl:basis-auto flex items-center gap-1.5 @xl:gap-2 min-w-0">
          <a
            href={`tel:+${String(phone).replace(/\D/g, '')}`}
            onClick={() => {
              // Tapping Call counts as having called. The dialer opens either
              // way; a failed save must never block the call.
              if (!canLead) return;
              api.post(`/customers/${encodeURIComponent(phone)}/calls`, { outcome: 'dialed' }, { params: cp })
                .then(() => {
                  ['leads', 'leads-summary', 'lead', 'customers', 'leads-stats']
                    .forEach(k => qc.invalidateQueries({ queryKey: [k] }));
                  qc.invalidateQueries({ queryKey: ['calls', phone] });
                })
                .catch(() => {});
            }}
            title="Call this customer, then log the result"
            className="shrink-0 inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium no-underline"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 5a2 2 0 012-2h3.28a1 1 0 01.948.684l1.498 4.493a1 1 0 01-.502 1.21l-2.257 1.13a11.042 11.042 0 005.516 5.516l1.13-2.257a1 1 0 011.21-.502l4.493 1.498a1 1 0 01.684.949V19a2 2 0 01-2 2h-1C9.716 21 3 14.284 3 6V5z" />
            </svg>
            Call
          </a>
          {canLead &&<div className={`min-w-0 ${railHasLead ? '@4xl:hidden' : ''}`}><LeadPanel phone={phone} clientId={clientId} lead={lead} /></div>}
          {perms.isOperator ? (
            <button
              onClick={() => (mineAlready ? releaseMutation.mutate() : claimMutation.mutate())}
              disabled={claimMutation.isPending || releaseMutation.isPending}
              title={mineAlready
                ? 'Hand this chat back to the bot'
                : (ownedBy ? 'Another operator has this chat. Taking over moves it to you.' : 'Reply yourself. The bot stops answering this customer.')}
              className={`shrink-0 text-xs px-3 py-1.5 rounded-full font-medium transition-colors border-0 cursor-pointer disabled:opacity-60 ${
                mineAlready
                  ? 'bg-violet-100 text-violet-700 hover:bg-violet-200'
                  : ownedBy
                    ? 'bg-amber-100 text-amber-700 hover:bg-amber-200'
                    : 'bg-slate-200 text-slate-600 hover:bg-slate-300'
              }`}
            >
              {mineAlready ? 'Mine · hand back' : 'Take over'}
            </button>
          ) : (
            <button
              onClick={() => toggleAiMutation.mutate(!aiEnabled)}
              disabled={toggleAiMutation.isPending}
              aria-pressed={aiEnabled}
              className={`shrink-0 text-xs px-3 py-1.5 rounded-full font-medium transition-colors border-0 cursor-pointer disabled:opacity-60 ${
                aiEnabled ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200' : 'bg-slate-200 text-slate-500 hover:bg-slate-300'
              }`}
            >
              AI {aiEnabled ? 'on' : 'off'}
            </button>
          )}
          {quizEnabled && (
            <button
              onClick={() => setQuizOpen(true)}
              className="shrink-0 text-xs px-3 py-1.5 rounded-full font-medium transition-colors bg-sky-100 text-sky-700 hover:bg-sky-200 border-0 cursor-pointer"
            >
              Quiz
            </button>
          )}
          <button
            onClick={() => setCreateOrderOpen(true)}
            className="shrink-0 text-xs px-3 py-1.5 rounded-full font-medium transition-colors bg-indigo-100 text-indigo-700 hover:bg-indigo-200 border-0 cursor-pointer"
          >
            + Order
          </button>
        </div>

        {/* Everything occasional, in one menu at every width. */}
        <div className="order-3 @xl:order-4 relative shrink-0">
          <button
            onClick={() => setActionsOpen(o => !o)}
            aria-haspopup="menu"
            aria-expanded={actionsOpen}
            aria-label="More actions"
            className="w-10 h-10 @xl:w-9 @xl:h-9 flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 border-0 bg-transparent cursor-pointer"
          >
            <svg xmlns="http://www.w3.org/2000/svg" className="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" />
            </svg>
          </button>
          {actionsOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setActionsOpen(false)} />
              <div role="menu" className="absolute right-0 top-full mt-1 z-40 w-60 bg-white border border-slate-200 rounded-xl shadow-lg py-1 overflow-hidden">
                {(() => {
                  const item = 'w-full text-left px-4 min-h-11 @xl:min-h-9 flex items-center text-sm text-slate-700 hover:bg-slate-50 border-0 bg-transparent cursor-pointer disabled:opacity-50';
                  const run = (fn) => () => { setActionsOpen(false); fn(); };
                  const tools = toolActions;
                  return (
                    <>
                      {tools.map(([label, fn]) => (
                        <button key={label} role="menuitem" onClick={run(fn)} className={`${item} ${showRail ? '@4xl:hidden' : ''}`}>{label}</button>
                      ))}
                      {perms.can('chat.reply') && (
                        <button role="menuitem" className={item} onClick={run(() => setScheduleOpen(true))}>
                          ⏰ Schedule a message
                        </button>
                      )}
                      {onMarkedUnread && (
                        <button role="menuitem" className={item}
                          title="Show this chat as unread again, like WhatsApp"
                          onClick={run(() => {
                            api.post(`/customers/${phone}/mark-unread`, {}, { params: clientId ? { client_id: clientId } : {} })
                              .then(() => onMarkedUnread())
                              .catch(() => alert('Could not mark this chat as unread. Try again.'));
                          })}>
                          Mark as unread
                        </button>
                      )}
                      <button role="menuitem" disabled={reextractMutation.isPending}
                        onClick={run(() => reextractMutation.mutate())} className={item}
                        title="Re-read voice notes and PDFs on this chat">
                        {reextractMutation.isPending ? 'Reading media…' : 'Re-extract media'}
                      </button>
                      <div className="my-1 border-t border-slate-100" />
                      <button role="menuitem" onClick={run(handleDeleteHistory)} className={`${item} text-red-500`}>Clear history</button>
                      <button role="menuitem" onClick={run(handleDeleteCustomer)} className={`${item} text-red-500`}>Delete customer</button>
                      {totalCost > 0 && (
                        <div className="px-4 py-2 text-xs text-slate-500 border-t border-slate-100 tabular-nums">
                          AI spend on this chat ${totalCost.toFixed(6)}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>
            </>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col">
      {/* One slim row for orders and the last call, so the chat keeps the screen. */}
      {customerOrders.length > 0 && (
        <div className="shrink-0 border-b border-slate-200 bg-white">
          <div className="flex items-center justify-between gap-2 min-w-0">
            {customerOrders.length > 0 ? (
              <button
                onClick={() => setOrdersOpen(o => !o)}
                className="shrink-0 flex items-center gap-2 pl-4 pr-2 py-1.5 text-xs font-medium text-slate-500 hover:bg-slate-50 transition-colors bg-transparent border-0 cursor-pointer"
              >
                <span className="flex items-center gap-2">
                  {customerOrders.length} order{customerOrders.length !== 1 ? 's' : ''}
                  {/* Visible without opening anything. A warning that has to be
                      looked for is not a warning. */}
                  <MetaTrackingBadge phone={phone} clientId={clientId} />
                </span>
                <svg xmlns="http://www.w3.org/2000/svg" className={`w-3.5 h-3.5 transition-transform ${ordersOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                </svg>
              </button>
            ) : <span />}
          </div>
          {ordersOpen && (
            <div className="px-3 pb-2 flex flex-col gap-1.5">
              {customerOrders.map(o => (
                <div key={o.order_id} className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs bg-slate-50 rounded-lg px-3 py-2">
                  <span className="font-mono font-semibold text-slate-700 shrink-0">#{o.order_id}</span>
                  <span className="text-slate-400 shrink-0">{new Date(o.created_at).toLocaleDateString()}</span>
                  {/* The detail, and the Retry button when a send failed. The
                      summary on the header above says whether to bother
                      opening this at all. */}
                  <MetaTracking orderId={o.order_id} clientId={clientId} compact />
                  <OrderWebLinks order={o} />
                  {o.delivery_url && (
                    <button
                      onClick={() => navigator.clipboard.writeText(o.delivery_url).then(
                        () => toast.success('Report link copied'),
                        () => toast.error('Copy failed — long-press the link'),
                      )}
                      title={`${o.delivery_released_at ? 'READY to download' : 'Not released yet — press "Report is ready" in the editor'}\n${o.delivery_url}`}
                      className={`shrink-0 text-xs px-1.5 py-0.5 rounded border cursor-pointer ${o.delivery_released_at ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-500 border-slate-200'}`}
                    >
                      🔗 {o.delivery_released_at ? 'link' : 'link·hold'}
                    </button>
                  )}
                  <div className="ml-auto">
                    <select
                      value={o.status}
                      onChange={e => updateStatusMutation.mutate({ orderId: o.order_id, status: e.target.value })}
                      className={`text-xs font-medium rounded-md px-2 py-0.5 border cursor-pointer outline-none ${STATUS_COLORS[o.status] || 'bg-slate-100 text-slate-600 border-slate-200'}`}
                    >
                      {!STATUS_OPTIONS.includes(o.status) && <option value={o.status}>{o.status}</option>}
                      {STATUS_OPTIONS.map(s => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Messages */}
      <div ref={threadRef} className="flex-1 min-h-0 overflow-y-auto px-2 @xl:px-4 py-2 @xl:py-3 bg-slate-50">
        {/* Top sentinel for infinite scroll */}
        <div ref={topRef} className="h-1" />
        {(isLoading || isFetchingNextPage) && (
          <div className="flex justify-center py-4"><Spinner size="sm" /></div>
        )}
        {!hasNextPage && allMessages.length > 0 && (
          <div className="text-center text-xs text-slate-400 py-2">Beginning of conversation</div>
        )}
        {allMessages.map((msg, i) => {
          // A pill whenever the day changes. Operators read back through a
          // thread to answer "when did they say that", and times alone cannot.
          const day = dayKey(msg.created_at);
          const newDay = day && day !== dayKey(allMessages[i - 1]?.created_at);
          return (
            <Fragment key={msg.id ?? i}>
              {newDay && (
                <div className="flex justify-center my-3">
                  <span className="text-[11px] font-medium text-slate-500 bg-white border border-slate-200 rounded-full px-3 py-0.5">
                    {dayLabel(msg.created_at)}
                  </span>
                </div>
              )}
              <MessageBubble msg={msg} onDelete={() => handleDeleteMessage(msg.id)} onReact={(m, emoji) => reactMutation.mutate({ id: m.id, emoji })} />
            </Fragment>
          );
        })}
        {allMessages.length === 0 && !isLoading && (
          <div className="text-center py-12 text-sm text-slate-400">No messages yet</div>
        )}
        <div ref={bottomRef} />
      </div>

      {/* Messages waiting to be sent later, with Cancel */}
      <ScheduledBar phone={phone} clientId={clientId} />
      {scheduleOpen && <ScheduleDialog phone={phone} clientId={clientId} onClose={() => setScheduleOpen(false)} />}

      {/* Sales playbook: where this customer is, and the reply for what they said */}
      <PlaybookStrip phone={phone} clientId={clientId} onUse={setMessagePrefill} />

      {/* Input */}
      <MessageInput
        phone={phone}
        clientId={clientId}
        strategy={aiModeData?.prompt_strategy || null}
        crmMediaEnabled={crmMediaEnabled}
        followUpEnabled={addonsData?.addons?.includes('follow_up_generator') ?? false}
        reportLink={(customerOrders.find(o => o.delivery_url) || {}).delivery_url || null}
        reportReleased={!!(customerOrders.find(o => o.delivery_url) || {}).delivery_released_at}
        prefill={messagePrefill}
        onPrefillConsumed={() => setMessagePrefill('')}
        droppedFiles={droppedFiles}
        onDropConsumed={() => setDroppedFiles(null)}
        onSent={() => qc.invalidateQueries({ queryKey: ['messages', phone] })}
      />
        </div>

        {/* Laptop and up: the lead, its history and the tools stay open beside
            the chat, so logging a call is one click and the history is never
            behind one. */}
        {showRail && (
          <aside className="hidden @4xl:flex flex-col gap-5 w-80 shrink-0 border-l border-slate-200 bg-white overflow-y-auto p-4" aria-label="Lead">
            {railHasLead && <LeadBody phone={phone} clientId={clientId} lead={lead} canEdit={canLead} />}
            {toolActions.length > 0 && (
              <section>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 mb-1.5">Tools</div>
                <div className="flex flex-col gap-1.5">
                  {toolActions.map(([label, fn]) => (
                    <button key={label} onClick={fn}
                      className="h-9 px-3 rounded-lg border border-slate-200 bg-white text-sm text-slate-700 hover:bg-slate-50 text-left cursor-pointer">{label}</button>
                  ))}
                </div>
              </section>
            )}
          </aside>
        )}
      </div>
      </div>

      {quizEnabled && (
        <QuizPanel key={phone} open={quizOpen} onClose={() => setQuizOpen(false)} phone={phone} name={name} clientId={clientId}
          canSend={perms.can('chat.reply')} />
      )}

      {/* Create Order Drawer */}
      <CreateOrderDrawer
        open={createOrderOpen}
        onClose={() => setCreateOrderOpen(false)}
        customer={{ phone, name }}
        clientId={clientId}
      />

      {/* Follow-up Q&A on an already-delivered report */}
      <HoroscopeQaPanel
        open={horoscopeQaOpen}
        onClose={() => setHoroscopeQaOpen(false)}
        phone={phone}
        clientId={clientId}
        onDraft={(text) => setMessagePrefill(text)}
        orders={customerOrders}
        tarotEnabled={!!addonsData?.addons?.includes('tarot_reading') && perms.can('ai.generate_report')}
        onOrdersChanged={refetchOrders}
      />

      {/* Astro Chart Modal */}
      {astroModalOpen && (
        <AstroChartModal
          phone={phone}
          clientId={clientId}
          onClose={() => setAstroModalOpen(false)}
          onResult={(text) => {
            setMessagePrefill(text);
            setAstroModalOpen(false);
          }}
        />
      )}

      {/* Guardian Angel message (tarot add-on) */}
      {guardianOpen && (
        <GuardianAngelModal
          phone={phone}
          clientId={clientId}
          orders={customerOrders}
          onClose={() => setGuardianOpen(false)}
          onDraft={(text) => setMessagePrefill(text)}
        />
      )}

      {/* Tarot Modal */}
      {tarotModalOpen && (
        <TarotModal
          phone={phone}
          clientId={clientId}
          onClose={() => setTarotModalOpen(false)}
          onResult={(result) => {
            setMessagePrefill(typeof result === 'string' ? result : result.reading);
            setTarotModalOpen(false);
          }}
        />
      )}
    </div>
  );
}
