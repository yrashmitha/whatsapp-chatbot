import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import Drawer from '../ui/Drawer';
import Spinner from '../ui/Spinner';
import Button from '../ui/Button';
import { useToast } from '../ui/Toast';
import { STATUS, statusText } from './useQuiz';
import VoiceRecordButton from '../chat/VoiceRecordButton';

// Wording typed by the owner. He can still edit it before sending; the edited wording is remembered.
export const DEFAULT_INVITE = `ආයුබෝවන් 🙏🏽 ඔයාගේ ප්‍රශ්නය හරියට තේරුම් ගන්න අපිට පොඩි ප්‍රශ්න කිහිපයකට උත්තර දෙන්න. 🤍

පහළ link එකෙන් ඒ ප්‍රශ්නවලට උත්තර දෙන්න.`;

const fmt = d => d ? new Date(d).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : null;

function Row({ label, value }) {
  if (!value) return null;
  return (
    <div className="flex justify-between gap-3 text-xs py-1">
      <span style={{ color: 'var(--text-3)' }}>{label}</span>
      <span className="text-right" style={{ color: 'var(--text-1)' }}>{value}</span>
    </div>
  );
}

export default function QuizPanel({ open, onClose, phone, name, clientId, canSend = true }) {
  const [edited, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState(null); // null = closed, string = editable nudge text
  const toast = useToast();
  const qc = useQueryClient();

  const { data, isLoading } = useQuery({
    queryKey: ['quiz-customer', phone],
    queryFn: () => api.get(`/quiz/customer/${phone}`).then(r => r.data),
    enabled: open,
    refetchInterval: open ? 10_000 : false,
  });
  const q = data?.quiz;
  // The wording last sent becomes the starting text; saved on the server so every device sees it.
  const { data: settings } = useQuery({
    queryKey: ['quiz-portal'],
    queryFn: () => api.get('/quiz/portal').then(r => r.data),
    enabled: open,
  });
  const message = edited ?? settings?.invite_text ?? DEFAULT_INVITE;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['quiz-customer', phone] });
    qc.invalidateQueries({ queryKey: ['quiz-sessions'] });
    qc.invalidateQueries({ queryKey: ['messages', phone] });
  };

  const openNudge = async () => {
    setBusy(true);
    try {
      const r = await api.get(`/quiz/nudge/${phone}`);
      setNudge(r.data.text || '');
      if (r.data.nudged_at) toast.success('A nudge was already sent to this person. You can send another.');
    } catch (e) { toast.error(e?.response?.data?.error || 'Could not build the nudge'); }
    finally { setBusy(false); }
  };
  const sendNudge = async () => {
    if (!confirm(`Send this nudge to ${name || phone} on WhatsApp now?`)) return;
    setBusy(true);
    try {
      await api.post('/quiz/nudge', { phone, text: nudge });
      toast.success('Nudge sent');
      setNudge(null);
      refresh();
    } catch (e) { toast.error(e?.response?.data?.error || 'Could not send the nudge'); }
    finally { setBusy(false); }
  };

  const run = async (send) => {
    if (send && !confirm(`Send the quiz link to ${name || phone} on WhatsApp now?`)) return;
    setBusy(true);
    try {
      const r = await api.post('/quiz/send', { phone, message, send });
      if (send) { toast.success('Quiz link sent'); setMessage(null); qc.invalidateQueries({ queryKey: ['quiz-portal'] }); }
      else { await navigator.clipboard?.writeText(r.data.link); toast.success('Link copied'); }
      refresh();
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not send the quiz');
    } finally { setBusy(false); }
  };

  const discountOpen = q?.discount_expires_at && new Date(q.discount_expires_at) > new Date();

  return (
    <Drawer open={open} onClose={onClose} title={`Quiz · ${name || phone}`} width="440px">
      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
        {isLoading ? <div className="flex justify-center py-6"><Spinner /></div> : (
          <>
            {q && q.status !== 'link' && (
              <div>
                <span className="text-xs font-semibold rounded-full px-2 py-1"
                  style={{ background: STATUS[q.status]?.bg, color: STATUS[q.status]?.color }}>{statusText(q)}</span>
                {q.priced && <span className="ml-2 text-xs font-semibold rounded-full px-2 py-1"
                  style={{ background: 'rgba(250,204,21,0.2)', color: '#facc15' }}>Checked prices</span>}
                {q.journey?.length > 0 && (
                  <div className="mt-3 flex gap-1 overflow-x-auto pb-1">
                    {q.journey.map(j => {
                      const c = { done: ['rgba(16,185,129,0.18)', '#34d399'], doing: ['rgba(59,130,246,0.2)', '#60a5fa'],
                        dropped: ['rgba(239,68,68,0.2)', '#f87171'], ahead: ['var(--bg-card)', 'var(--text-3)'] }[j.state];
                      const mark = { done: '✅', doing: '●', dropped: '✕', ahead: '' }[j.state];
                      return (
                        <div key={j.key} className="flex flex-col items-center shrink-0 rounded-lg px-1.5 py-1"
                          style={{ background: c[0], color: c[1], minWidth: 46 }}>
                          <span className="text-xs font-bold">{j.n} {mark}</span>
                          <span className="text-[10px] font-medium">{j.label}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                <div className="mt-3">
                  {q.opened_at && <Row label="Last page they saw" value={`${q.journey?.find(j => j.key === q.step)?.n ?? ''} · ${q.step_name}`} />}
                  <Row label="Sent" value={fmt(q.sent_at)} />
                  <Row label="Opened" value={fmt(q.opened_at)} />
                  <Row label="Last activity" value={fmt(q.last_seen_at)} />
                  <Row label="Reached the pricing page" value={fmt(q.completed_at)} />
                  <Row label="Checked prices" value={q.priced ? 'Yes' : q.completed_at ? 'No' : ''} />
                  <Row label="10% discount" value={q.discount_expires_at && `${discountOpen ? 'Open until' : 'Ended'} ${fmt(q.discount_expires_at)}`} />
                  <Row label="Button pressed" value={q.claimed_choice && `${q.claimed_choice === 'refund' ? 'Royal (money back)' : 'WhatsApp'} · ${fmt(q.claimed_at)}`} />
                  <Row label="Paid" value={q.paid ? 'Yes' : 'Not yet'} />
                </div>
              </div>
            )}

            {q?.answers?.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="text-xs font-semibold" style={{ color: 'var(--text-2)' }}>Their answers</div>
                {q.answers.map(a => (
                  <div key={a.step} className="rounded-lg px-3 py-2" style={{ background: 'var(--bg-card)' }}>
                    <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>{a.question}</div>
                    <div className="text-sm whitespace-pre-wrap break-words" style={{ color: 'var(--text-1)' }}>{a.answer}</div>
                  </div>
                ))}
              </div>
            )}

            {canSend && <div className="flex flex-col gap-2">
              <div className="text-xs font-semibold" style={{ color: 'var(--text-2)' }}>Voice message</div>
              <div className="flex flex-wrap items-center gap-2">
                <VoiceRecordButton phone={phone} clientId={clientId} onSent={refresh} inline />
                <span className="text-[11px]" style={{ color: 'var(--text-3)' }}>Tap the microphone to start, tap Send when you finish. It goes straight to {name || phone}, same as in the chat.</span>
              </div>
            </div>}

            {canSend && q && <div className="flex flex-col gap-2">
              <div className="text-xs font-semibold" style={{ color: 'var(--text-2)' }}>Nudge message</div>
              {nudge === null ? (
                <div><Button size="sm" variant="ghost" onClick={openNudge} disabled={busy}>Write the nudge for this person</Button></div>
              ) : (
                <>
                  <textarea value={nudge} onChange={e => setNudge(e.target.value)} rows={9} maxLength={1500}
                    className="w-full text-sm rounded-lg p-2 outline-none"
                    style={{ background: 'var(--bg-base)', color: 'var(--text-1)', border: '1px solid var(--border)' }} />
                  <div className="flex gap-2">
                    <Button size="sm" onClick={sendNudge} disabled={busy || !nudge.trim()}>Send nudge now</Button>
                    <Button size="sm" variant="ghost" onClick={() => setNudge(null)} disabled={busy}>Cancel</Button>
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                    Built from their answers. You can edit it before sending. It only goes if they messaged you in the last 24 hours.
                  </div>
                </>
              )}
            </div>}

            {canSend && <div className="flex flex-col gap-2">
              <div className="text-xs font-semibold" style={{ color: 'var(--text-2)' }}>
                {q?.sent_at ? 'Send again (they continue where they stopped)' : 'Send the quiz'}
              </div>
              <textarea
                value={message}
                onChange={e => setMessage(e.target.value)}
                rows={5}
                maxLength={900}
                className="w-full text-sm rounded-lg p-2 outline-none"
                style={{ background: 'var(--bg-base)', color: 'var(--text-1)', border: '1px solid var(--border)' }}
              />
              <div className="flex gap-2">
                <Button size="sm" onClick={() => run(true)} disabled={busy}>Send on WhatsApp</Button>
                <Button size="sm" variant="ghost" onClick={() => run(false)} disabled={busy}>Copy link only</Button>
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>
                The personal link is added under your message. The wording you send is kept as the starting text next time.
                {settings?.invite_text && (
                  <button type="button" className="ml-1 underline bg-transparent border-0 cursor-pointer" style={{ color: 'var(--text-2)' }}
                    onClick={async () => {
                      await api.put('/quiz/invite-text', { text: '' });
                      setMessage(null);
                      qc.invalidateQueries({ queryKey: ['quiz-portal'] });
                    }}>Use the original wording</button>
                )}
              </div>
            </div>}
          </>
        )}
      </div>
    </Drawer>
  );
}
