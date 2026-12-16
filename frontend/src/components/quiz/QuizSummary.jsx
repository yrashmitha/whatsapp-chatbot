import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import Button from '../ui/Button';
import { useToast } from '../ui/Toast';

const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '');

const dateInput = {
  background: 'var(--bg-card)', color: 'var(--text-1)', border: '1px solid var(--border)',
};

/** Set the next Portal date once; every quiz shows it until the day passes. */
function PortalDate() {
  const toast = useToast();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ['quiz-portal'],
    queryFn: () => api.get('/quiz/portal').then(r => r.data),
  });
  const [edit, setEdit] = useState(null);
  if (!data) return null;
  const from = edit?.from ?? data.from ?? '';
  const to = edit?.to ?? data.to ?? '';

  const save = async () => {
    try {
      await api.put('/quiz/portal', { from, to });
      await qc.invalidateQueries({ queryKey: ['quiz-portal'] });
      setEdit(null);
      toast.success('Portal date saved');
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not save the date');
    }
  };

  const toggleNudge = async () => {
    try {
      await api.put('/quiz/auto-nudge', { on: !data.auto_nudge });
      await qc.invalidateQueries({ queryKey: ['quiz-portal'] });
    } catch (e) { toast.error(e?.response?.data?.error || 'Could not change this'); }
  };

  return (
    <div className="flex flex-wrap items-center gap-2 mb-3 text-xs" style={{ color: 'var(--text-3)' }}>
      <span>Next Portal date</span>
      <input type="date" aria-label="Portal first day" value={from} style={dateInput} className="rounded-lg px-2 py-1"
        onChange={e => setEdit({ from: e.target.value, to })} />
      <span>to (optional)</span>
      <input type="date" aria-label="Portal last day" value={to} style={dateInput} className="rounded-lg px-2 py-1"
        onChange={e => setEdit({ from, to: e.target.value })} />
      <Button size="sm" onClick={save} disabled={!edit}>Save</Button>
      <label className="flex items-center gap-1.5 ml-auto cursor-pointer">
        <input type="checkbox" checked={data.auto_nudge !== false} onChange={toggleNudge} />
        Message people 30 min after they finish
      </label>
      {data.past && !edit && <span style={{ color: '#f59e0b' }}>This date has passed, so the quiz shows no date.</span>}
    </div>
  );
}

export default function QuizSummary() {
  const [days, setDays] = useState(30);
  const { data } = useQuery({
    queryKey: ['quiz-summary', days],
    queryFn: () => api.get('/quiz/summary', { params: { days } }).then(r => r.data),
    refetchInterval: 60_000,
  });
  if (!data) return null;

  const steps = [
    ['Sent', data.sent], ['Opened', data.opened], ['Reached pricing', data.completed],
    ['Checked prices', data.priced], ['Pressed WhatsApp', data.pressed], ['Paid', data.paid],
  ];
  const stops = data.drop_off.filter(d => d.count > 0);
  const max = Math.max(1, ...stops.map(d => d.count));

  return (
    <div className="rounded-xl p-4" style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)' }}>
      <div className="flex items-center justify-between mb-3">
        <div className="text-sm font-semibold" style={{ color: 'var(--text-1)' }}>Ritual quiz</div>
        <select value={days} onChange={e => setDays(Number(e.target.value))}
          className="text-xs rounded-lg px-2 py-1 outline-none"
          style={{ background: 'var(--bg-card)', color: 'var(--text-2)', border: '1px solid var(--border)' }}>
          <option value={7}>Last 7 days</option>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
        </select>
      </div>
      <PortalDate />
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
        {steps.map(([label, n]) => (
          <div key={label} className="rounded-lg p-2.5" style={{ background: 'var(--bg-card)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>{label}</div>
            <div className="text-lg font-bold" style={{ color: 'var(--text-1)' }}>{n}</div>
            <div className="text-[11px]" style={{ color: 'var(--text-3)' }}>{label === 'Sent' ? '' : pct(n, data.sent)}</div>
          </div>
        ))}
      </div>
      {data.pressed_refund > 0 && (
        <div className="text-xs mt-2" style={{ color: 'var(--text-3)' }}>
          {data.pressed_refund} of {data.pressed} chose Royal (money back).
        </div>
      )}
      {stops.length > 0 && (
        <div className="mt-4">
          <div className="text-xs font-semibold mb-2" style={{ color: 'var(--text-2)' }}>Where unfinished people are</div>
          {stops.map(d => (
            <div key={d.step} className="flex items-center gap-2 text-xs py-0.5">
              <span className="w-36 shrink-0 truncate" style={{ color: 'var(--text-3)' }}>{d.name}</span>
              <span className="h-2 rounded-full" style={{ width: `${(d.count / max) * 50}%`, background: '#f59e0b' }} />
              <span style={{ color: 'var(--text-1)' }}>{d.count}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
