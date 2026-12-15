import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import api from '../../lib/api';

const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '');

export default function QuizSummary() {
  const [days, setDays] = useState(30);
  const { data } = useQuery({
    queryKey: ['quiz-summary', days],
    queryFn: () => api.get('/quiz/summary', { params: { days } }).then(r => r.data),
    refetchInterval: 60_000,
  });
  if (!data) return null;

  const steps = [
    ['Sent', data.sent], ['Opened', data.opened], ['Completed', data.completed],
    ['Pressed WhatsApp', data.pressed], ['Paid', data.paid],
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
          {data.pressed_refund} of {data.pressed} chose the money back ritual.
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
