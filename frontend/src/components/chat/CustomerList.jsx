import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../../lib/api';
import { timeAgoShort } from '../../lib/utils';
import Spinner from '../ui/Spinner';
import { StatusBadge } from '../leads/LeadControls';
import { todayStr, shortDate, LEAD_STATUSES } from '../../lib/leads';
import { usePermissions } from '../../lib/permissions';
import { useQuizEnabled, STATUS as QUIZ_STATUS, statusText } from '../quiz/useQuiz';

const WINDOW_MS = 24 * 3600_000;

/** Cut a long ad name down for the badge; the full name stays in the tooltip. */
function trimAdName(name, max = 22) {
  if (!name || name.length <= max) return name;
  return name.slice(0, max - 1).trimEnd() + '…';
}

/**
 * How long before the bot takes this chat back.
 *
 * The sweep releases a chat once the pause is older than the window and nothing
 * has been sent inside it, so the clock runs from whichever of those is later
 * and every reply pushes it out again. Returns null when the chat is not on a
 * clock at all, which includes a bot switched off deliberately.
 *
 * @param {Object} c     - a customer row
 * @param {number} hours - the release window
 * @param {number} now   - Date.now(), passed in so one timer drives the list
 * @returns {{mins: number, label: string}|null}
 */
function resumeCountdown(c, hours, now) {
  if (!c.paused_at || c.ai_enabled !== false) return null;
  const started = new Date(c.paused_at).getTime();
  const lastOut = c.last_outbound_at ? new Date(c.last_outbound_at).getTime() : 0;
  const from = Math.max(started, lastOut);
  const mins = Math.ceil((from + hours * 3600_000 - now) / 60000);
  if (mins <= 0) return { mins: 0, label: 'due' };
  if (mins < 60) return { mins, label: `${mins}m` };
  return { mins, label: `${Math.floor(mins / 60)}h ${mins % 60}m` };
}

function windowBadge(last_message_at) {
  if (!last_message_at) return null;
  const rem = WINDOW_MS - (Date.now() - new Date(last_message_at));
  if (rem <= 0) return { label: 'Expired', bg: 'rgba(239,68,68,0.15)', color: '#f87171' };
  const h = Math.floor(rem / 3600_000);
  const m = Math.floor((rem % 3600_000) / 60_000);
  if (rem < 3600_000)  return { label: `${m}m`,        bg: 'rgba(239,68,68,0.15)',    color: '#f87171' };
  if (rem < 4*3600_000) return { label: `${h}h ${m}m`, bg: 'rgba(245,158,11,0.15)',  color: '#fbbf24' };
  return { label: `${h}h`, bg: 'rgba(100,116,139,0.12)', color: 'var(--text-3)' };
}

const STATUS_LABEL = {
  pending:          'Pending',
  started:          'Started',
  delivered:        'Delivered',
  done:             'Done',
  cancelled:        'Cancelled',
  payment_received: 'Payment Rcvd',
  paid:             'Paid',
  complete:         'Complete',
};

// rgba-based so they work in both light and dark modes
const STATUS_BADGE = {
  pending:          { background: 'rgba(245,158,11,0.15)',  color: '#f59e0b' },
  started:          { background: 'rgba(59,130,246,0.15)',  color: '#60a5fa' },
  delivered:        { background: 'rgba(139,92,246,0.15)', color: '#a78bfa' },
  done:             { background: 'rgba(16,185,129,0.15)', color: '#34d399' },
  cancelled:        { background: 'rgba(239,68,68,0.15)',  color: '#f87171' },
  payment_received: { background: 'rgba(59,130,246,0.15)',  color: '#60a5fa' },
  paid:             { background: 'rgba(139,92,246,0.15)', color: '#a78bfa' },
  complete:         { background: 'rgba(16,185,129,0.15)', color: '#34d399' },
};

function Avatar({ name, phone }) {
  const char = (name?.[0] || phone?.[0] || '?').toUpperCase();
  return (
    <div
      className="shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold"
      style={{ background: 'rgba(99,102,241,0.18)', color: 'var(--accent)' }}
    >
      {char}
    </div>
  );
}

export default function CustomerList({ clientId, selectedPhone, onSelect }) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [, setTick] = useState(0);
  const now = Date.now();
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  // One active chip at a time: a lead status, or a call-back view.
  const [chip, setChip] = useState('');
  const perms = usePermissions();
  const canLeads = perms.can('followups.view');
  const chipFilter = !chip ? {}
    : chip === 'awaiting' ? { awaiting: 'yes' }
    : (chip === 'today' || chip === 'overdue') ? { callback: chip }
    : chip === 'not_called' ? { called: 'no' } : { lead_status: chip };

  const { data: summary } = useQuery({
    queryKey: ['leads-summary', clientId],
    queryFn: () => api.get('/leads/summary', { params: clientId ? { client_id: clientId } : {} }).then(r => r.data),
    enabled: canLeads && !!clientId,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const [statusOpen, setStatusOpen] = useState(false);
  const isStatusChip = chip && chip !== 'today' && chip !== 'overdue' && chip !== 'not_called' && chip !== 'awaiting';
  const statusMeta = isStatusChip ? LEAD_STATUSES.find(x => x.key === chip) : null;
  const pick = (key) => { setChip(key); setPage(1); setStatusOpen(false); };

  const params = { page, limit: 30, ...(search && { search }), ...chipFilter, ...(clientId && { client_id: clientId }) };

  const { data, isLoading } = useQuery({
    queryKey: ['customers', params],
    queryFn: () => api.get('/customers', { params }).then(r => r.data),
    keepPreviousData: true,
    // A minute is a long time to wait to notice someone replied.
    refetchInterval: 20_000,
  });

  const customers = data?.customers || [];

  const quizEnabled = useQuizEnabled();
  const { data: quizData } = useQuery({
    queryKey: ['quiz-sessions'],
    queryFn: () => api.get('/quiz/sessions').then(r => r.data),
    enabled: quizEnabled,
    refetchInterval: 30_000,
  });
  const quizByPhone = new Map((quizData?.sessions || []).map(s => [s.phone, s]));
  // The server owns the window, so the chip cannot disagree with the sweep.
  const resumeHours = data?.resume_hours ?? 4;

  return (
    <div className="flex flex-col h-full">
      {/* Search */}
      <div className="p-3" style={{ borderBottom: '1px solid var(--border)' }}>
        <input
          type="text"
          value={search}
          onChange={e => { setSearch(e.target.value); setPage(1); }}
          placeholder="Search customers…"
          className="w-full px-3 py-1.5 text-sm rounded-lg outline-none"
          style={{
            background: 'var(--bg-base)',
            color: 'var(--text-1)',
            border: '1px solid var(--border)',
          }}
          onFocus={e => e.target.style.borderColor = 'var(--accent)'}
          onBlur={e => e.target.style.borderColor = 'var(--border)'}
        />
        {/* Lead filters. Two queues an operator works all day sit as one-tap
            chips; every status lives behind one dropdown, so nothing scrolls
            sideways and a new status needs no new room. */}
        <div className="relative flex flex-wrap gap-1.5 mt-2">
          {/* Chats where the customer wrote last and nobody answered. Not the
              same as unread: opening a chat clears unread, only a reply clears this. */}
          {(() => {
            const active = chip === 'awaiting';
            const n = data?.awaiting_count;
            const hot = n > 0 && !active;
            return (
              <button onClick={() => pick(active ? '' : 'awaiting')}
                title="The customer wrote last and nobody has replied yet"
                className="text-[11px] px-2.5 py-1 rounded-full whitespace-nowrap cursor-pointer"
                style={{
                  background: active ? 'var(--accent)' : hot ? 'rgba(245,158,11,0.16)' : 'var(--bg-base)',
                  color: active ? '#fff' : hot ? '#b45309' : 'var(--text-2)',
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                }}
              >Not replied{n != null ? ` ${n}` : ''}</button>
            );
          })()}
        {canLeads && clientId && (
          <>
            {[
              { key: 'overdue', label: 'Overdue', count: summary?.overdue, red: true },
              { key: 'today', label: 'Call today', count: summary?.today },
              { key: 'not_called', label: 'Not called', count: summary?.not_called },
            ].map(c => {
              const active = chip === c.key;
              const hot = c.red && c.count > 0 && !active;
              return (
                <button key={c.key} onClick={() => pick(active ? '' : c.key)}
                  className="text-[11px] px-2.5 py-1 rounded-full whitespace-nowrap cursor-pointer"
                  style={{
                    background: active ? 'var(--accent)' : hot ? 'rgba(239,68,68,0.16)' : 'var(--bg-base)',
                    color: active ? '#fff' : hot ? '#dc2626' : 'var(--text-2)',
                    border: `1px solid ${active ? 'var(--accent)' : 'var(--border)'}`,
                  }}
                >{c.label}{c.count != null ? ` ${c.count}` : ''}</button>
              );
            })}
            <button onClick={() => setStatusOpen(v => !v)}
              className="text-[11px] px-2.5 py-1 rounded-full whitespace-nowrap cursor-pointer ml-auto flex items-center gap-1"
              style={{
                background: statusMeta ? 'var(--accent)' : 'var(--bg-base)',
                color: statusMeta ? '#fff' : 'var(--text-2)',
                border: `1px solid ${statusMeta ? 'var(--accent)' : 'var(--border)'}`,
              }}
            >
              {statusMeta ? statusMeta.label : 'Status'}
              {statusMeta
                ? <span onClick={e => { e.stopPropagation(); pick(''); }} aria-label="Clear filter">✕</span>
                : <span>▾</span>}
            </button>
            {statusOpen && (
              <>
                <div className="fixed inset-0 z-30" onClick={() => setStatusOpen(false)} />
                <div className="absolute left-0 right-0 top-full mt-1 z-40 rounded-xl shadow-lg py-1 overflow-hidden"
                  style={{ background: 'var(--bg-surface, var(--bg-base))', border: '1px solid var(--border)' }}>
                  {[{ key: '', label: 'All chats', count: summary?.all }, ...LEAD_STATUSES.map(s => ({ ...s, count: summary?.counts?.[s.key] ?? 0 }))].map(o => (
                    <button key={o.key || 'all'} onClick={() => pick(o.key)}
                      className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-left cursor-pointer border-0"
                      style={{
                        background: chip === o.key ? 'rgba(99,102,241,0.12)' : 'transparent',
                        color: 'var(--text-1)',
                        fontWeight: chip === o.key ? 600 : 400,
                      }}
                    >
                      <span className="flex items-center gap-2">
                        {o.key && <span className="w-2 h-2 rounded-full" style={{ background: o.fg }} />}
                        {o.label}
                      </span>
                      <span style={{ color: 'var(--text-3)' }}>{o.count ?? ''}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </>
        )}
        </div>
      </div>

      {/* List */}
      <div className="flex-1 overflow-y-auto">
        {isLoading ? (
          <div className="flex justify-center py-8"><Spinner /></div>
        ) : customers.length === 0 ? (
          <div className="text-center py-8 text-sm" style={{ color: 'var(--text-3)' }}>No customers found</div>
        ) : (
          customers.map(c => {
            const isSelected = selectedPhone === c.phone;
            const badge = windowBadge(c.last_message_at);
            const needsAttention = !!c.needs_attention;
            const quiz = quizEnabled && quizByPhone.get(c.phone);
            return (
              <button
                key={c.phone}
                onClick={() => onSelect(c)}
                className="w-full text-left px-3 py-2.5 transition-colors cursor-pointer bg-transparent border-0"
                style={{
                  borderBottom: '1px solid var(--border-sub)',
                  borderLeft: isSelected
                    ? '2px solid var(--accent)'
                    : needsAttention
                      ? '2px solid #ef4444'
                      : '2px solid transparent',
                  background: isSelected
                    ? 'rgba(99,102,241,0.10)'
                    : needsAttention
                      ? 'rgba(239,68,68,0.05)'
                      : 'transparent',
                }}
                onMouseEnter={e => { if (!isSelected) e.currentTarget.style.background = needsAttention ? 'rgba(239,68,68,0.10)' : 'rgba(99,102,241,0.05)'; }}
                onMouseLeave={e => { if (!isSelected) e.currentTarget.style.background = needsAttention ? 'rgba(239,68,68,0.05)' : 'transparent'; }}
              >
                <div className="flex items-start gap-2.5">
                  <Avatar name={c.name} phone={c.phone} />
                  <div className="flex-1 min-w-0 flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-medium truncate" style={{ color: needsAttention ? '#ef4444' : 'var(--text-1)' }}>
                          {c.name || c.phone}
                        </span>
                        {needsAttention && (
                          <span className="shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded-full" style={{ background: '#ef4444', color: '#fff' }}>!</span>
                        )}
                      </div>
                      {c.name && (
                        <div className="text-xs truncate" style={{ color: 'var(--text-3)' }}>{c.phone}</div>
                      )}
                      {c.last_message && (
                        <div className="text-xs truncate mt-0.5" style={{ color: 'var(--text-2)' }}>{c.last_message}</div>
                      )}
                      {(c.has_image || c.has_document || c.has_voice || c.latest_order_status || c.owned_by || c.ai_enabled === false || c.client_id || c.first_ad_name || c.prompt_strategy || c.lead_status || c.next_call_at || (quiz && quiz.status !== 'link')) && (
                        <div className="flex gap-1 mt-1 flex-wrap items-center">
                          {/* Lead quality and the day a call was promised. */}
                          {c.lead_status && <StatusBadge status={c.lead_status} />}
                          {quiz && quiz.status !== 'link' && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: QUIZ_STATUS[quiz.status]?.bg, color: QUIZ_STATUS[quiz.status]?.color }}
                            >{statusText(quiz)}</span>
                          )}
                          {quiz && quiz.priced && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(250,204,21,0.2)', color: '#facc15' }}
                            >Checked prices</span>
                          )}
                          {c.next_call_at && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={c.next_call_at < todayStr()
                                ? { background: 'rgba(239,68,68,0.16)', color: '#dc2626' }
                                : { background: 'rgba(34,197,94,0.16)', color: '#16a34a' }}
                              title="Call back on this day"
                            >📞 {shortDate(c.next_call_at)}</span>
                          )}
                          {/* Which ad this customer clicked to start the chat, if any. */}
                          {/* Which prompt strategy (A or B) the bot runs for this customer. */}
                          {c.prompt_strategy && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-semibold"
                              style={c.prompt_strategy === 'B'
                                ? { background: 'rgba(217,70,239,0.15)', color: '#e879f9' }
                                : { background: 'rgba(14,165,233,0.15)', color: '#38bdf8' }}
                              title={`Prompt strategy ${c.prompt_strategy}`}
                            >{c.prompt_strategy}</span>
                          )}
                          {c.first_ad_name && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(59,130,246,0.15)', color: '#60a5fa' }}
                              title={`Came from the ad "${c.first_ad_name}"`}
                            >📣 {trimAdName(c.first_ad_name)}</span>
                          )}
                          {c.has_image && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(59,130,246,0.15)', color: '#60a5fa' }}
                            >📷 Images</span>
                          )}
                          {/* Who is working this chat by hand. An owner is a
                              person's name; a paused chat with nobody on it is
                              the owner's own reply, or a switch someone flipped.
                              Either way the bot is not answering, which is the
                              thing worth seeing from the list. */}
                          {c.owned_by ? (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(139,92,246,0.18)', color: '#a78bfa' }}
                              title={`${c.owned_by_name || 'An operator'} has taken this chat over. The bot is not replying.`}
                            >👤 {c.owned_by_name || 'operator'}</span>
                          ) : c.ai_enabled === false ? (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(148,163,184,0.18)', color: 'var(--text-2)' }}
                              title="The bot is not replying to this chat. Nobody has taken it over."
                            >⏸ bot off</span>
                          ) : null}
                          {(() => {
                            // Only chats actually on a clock. A bot switched off
                            // deliberately has no paused_at and shows nothing,
                            // which is the point of the distinction.
                            const cd = resumeCountdown(c, resumeHours, now);
                            if (!cd) return null;
                            const urgent = cd.mins <= 30;
                            return (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                                style={urgent
                                  ? { background: 'rgba(239,68,68,0.18)', color: '#f87171' }
                                  : { background: 'rgba(245,158,11,0.15)', color: '#fbbf24' }}
                                title={cd.mins === 0
                                  ? 'The bot is about to take this chat back.'
                                  : `The bot takes this chat back in ${cd.label} unless somebody replies.`}
                              >⏱ {cd.label}</span>
                            );
                          })()}
                          {c.has_voice && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(139,92,246,0.15)', color: '#a78bfa' }}
                            >🎤 Voice</span>
                          )}
                          {c.has_document && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(245,158,11,0.15)', color: '#fbbf24' }}
                            >📄 Docs</span>
                          )}
                          {c.client_id && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={{ background: 'rgba(99,102,241,0.15)', color: 'var(--accent)' }}
                            >{c.client_id}</span>
                          )}
                          {c.latest_order_status && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                              style={STATUS_BADGE[c.latest_order_status] || { background: 'rgba(148,163,184,0.15)', color: 'var(--text-2)' }}
                            >
                              {STATUS_LABEL[c.latest_order_status] || c.latest_order_status}
                            </span>
                          )}
                        </div>
                      )}

                    </div>
                    <div className="shrink-0 text-right flex flex-col items-end gap-0.5">
                      {c.last_message_at && (
                        <div className="text-xs whitespace-nowrap" style={{ color: 'var(--text-3)' }}>{timeAgoShort(c.last_message_at)}</div>
                      )}
                      {c.unread_count > 0 && (
                        <span className="min-w-5 h-5 flex items-center justify-center rounded-full bg-green-500 text-white text-xs font-bold px-1">
                          {c.unread_count > 99 ? '99+' : c.unread_count}
                        </span>
                      )}
                      {c.order_count > 0 && (
                        <span
                          className="text-xs font-semibold text-white rounded-full px-2 py-0.5"
                          style={{ background: 'var(--accent)' }}
                        >
                          {c.order_count} {c.order_count === 1 ? 'order' : 'orders'}
                        </span>
                      )}
                      {badge && (
                        <span
                          className="text-[10px] font-medium rounded px-1.5 py-0.5"
                          style={{ background: badge.bg, color: badge.color }}
                        >{badge.label}</span>
                      )}
                    </div>
                  </div>
                </div>
              </button>
            );
          })
        )}
        {data?.total > 30 && (
          <div className="flex justify-center gap-2 py-3">
            <button
              disabled={page === 1}
              onClick={() => setPage(p => p - 1)}
              className="text-xs disabled:opacity-40 cursor-pointer bg-transparent border-0"
              style={{ color: 'var(--accent)' }}
            >← Prev</button>
            <span className="text-xs" style={{ color: 'var(--text-3)' }}>Page {page}</span>
            <button
              disabled={customers.length < 30}
              onClick={() => setPage(p => p + 1)}
              className="text-xs disabled:opacity-40 cursor-pointer bg-transparent border-0"
              style={{ color: 'var(--accent)' }}
            >Next →</button>
          </div>
        )}
      </div>
    </div>
  );
}
