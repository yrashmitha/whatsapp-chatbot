import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import api from '../../lib/api';
import { useToast } from '../ui/Toast';
import { usePermissions } from '../../lib/permissions';

/**
 * The sales playbook above the composer: which step this customer is on and,
 * one tap per customer reply, the exact message for what they just said.
 *
 * Tapping a reply puts that step's message in the box (it never sends) and
 * moves the chat to that step. Portal date and slots fill themselves from the
 * settings; anything else in {{...}} is asked for first, so no blank goes out.
 */

const AUTO = ['portal_date', 'next_portal_date', 'slots_left', 'balance_day'];
const AUTO_LABEL = {
  portal_date: 'Portal date',
  next_portal_date: 'Next portal date',
  slots_left: 'Slots left',
  balance_day: 'Balance due day',
};

/** "2026-12-05" → "Dec 5", the way the operators already write it. */
function shortDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function dayBefore(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() - 1);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function autoValues(config = {}) {
  return {
    portal_date: shortDate(config.portal_date),
    next_portal_date: shortDate(config.next_portal_date),
    slots_left: config.slots_left == null ? '' : String(config.slots_left),
    balance_day: dayBefore(config.portal_date),
  };
}

/** The {{...}} names in a message, in order, each once. */
function tokensOf(text = '') {
  return [...new Set([...text.matchAll(/\{\{(.+?)\}\}/g)].map(m => m[1]))];
}

/** "(තියෙනවනම්)" in a blank's name means the message reads fine without it. */
const isOptional = name => /තියෙනවනම්/.test(name);

function fill(text, values) {
  return text
    .replace(/\{\{(.+?)\}\}/g, (_, k) => (values[k] ?? '').trim())
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export default function PlaybookStrip({ phone, clientId, onUse }) {
  const qc = useQueryClient();
  const toast = useToast();
  const params = clientId ? { client_id: clientId } : {};
  const key = ['playbook', phone, clientId];

  const [pending, setPending] = useState(null);      // { to, fields: {name: value} } while blanks are typed
  const [showSteps, setShowSteps] = useState(false);
  const [showPortal, setShowPortal] = useState(false);
  const [editing, setEditing] = useState(false);
  const perms = usePermissions();
  const canEdit = perms.can('settings.quick_replies');

  const { data } = useQuery({
    queryKey: key,
    queryFn: () => api.get(`/playbook/${phone}`, { params }).then(r => r.data),
    enabled: !!phone,
    staleTime: 30_000,
  });

  const stepMutation = useMutation({
    mutationFn: step => api.put(`/playbook/${phone}/state`, { step }, { params }).then(r => r.data),
    onMutate: step => {
      qc.setQueryData(key, old => (old ? { ...old, state: { ...old.state, step } } : old));
    },
    onError: () => { toast.error('Could not save the step'); qc.invalidateQueries({ queryKey: key }); },
  });

  const configMutation = useMutation({
    mutationFn: cfg => api.put('/playbook/config', cfg, { params }).then(r => r.data),
    onSuccess: cfg => {
      // Every open chat reads the same portal settings.
      qc.setQueriesData({ queryKey: ['playbook'] }, old => (old?.playbook ? { ...old, config: cfg } : old));
      setShowPortal(false);
      toast.success?.('Portal settings saved');
    },
    onError: () => toast.error('Could not save portal settings'),
  });

  const textMutation = useMutation({
    mutationFn: ({ step, text }) => api.put(`/playbook/text/${step}`, { text }, { params }).then(r => r.data),
    onSuccess: (res) => {
      setEditing(false);
      qc.invalidateQueries({ queryKey: ['playbook'] });
      // Saved wording goes straight into the box, so fixing a reply and
      // sending it is one flow.
      const own = res?.text || '';
      const nowAuto = autoValues(qc.getQueryData(key)?.config);
      const need = tokensOf(own).filter(t => !AUTO.includes(t) || !nowAuto[t]);
      if (own && !need.length) onUse(fill(own, nowAuto));
      toast.success?.(need.length ? 'Saved. Tap the step chip ▸ Put this message in the box.' : 'Saved and put in the box');
    },
    onError: err => toast.error(err?.response?.data?.error || 'Could not save the message'),
  });

  const playbook = data?.playbook;
  if (!playbook) return null;

  const config = data.config || {};
  const auto = autoValues(config);
  const stepId = data.state?.step || playbook.start;
  const step = playbook.steps[stepId] || playbook.steps[playbook.start];

  const goTo = (to) => {
    setPending(null);
    setEditing(false);
    setShowSteps(false);
    setShowPortal(false);
    const target = playbook.steps[to];
    if (!target) return;
    if (target.auto || !target.text) { stepMutation.mutate(to); return; }
    // Blanks the operator must type: everything not filled from settings,
    // plus any setting that is still empty today.
    const need = tokensOf(target.text).filter(t => !AUTO.includes(t) || !auto[t]);
    if (need.length) {
      setPending({ to, fields: Object.fromEntries(need.map(n => [n, ''])) });
      return;
    }
    onUse(fill(target.text, auto));
    stepMutation.mutate(to);
  };

  const applyPending = () => {
    const target = playbook.steps[pending.to];
    const missing = Object.entries(pending.fields).filter(([k, v]) => !v.trim() && !isOptional(k));
    if (missing.length) { toast.error('Fill the yellow boxes first'); return; }
    onUse(fill(target.text, { ...auto, ...pending.fields }));
    stepMutation.mutate(pending.to);
    setPending(null);
  };

  const chip = 'shrink-0 h-7 px-2.5 rounded-full border text-[12px] leading-none cursor-pointer whitespace-nowrap';
  const tool = 'shrink-0 h-7 px-2 rounded-full border border-amber-300 bg-amber-100/70 text-[12px] leading-none text-amber-900 cursor-pointer whitespace-nowrap';
  const panel = 'mb-1.5 max-h-[45vh] overflow-y-auto';
  const closeAll = () => { setShowSteps(false); setShowPortal(false); setEditing(false); };
  const toggleOnly = (which) => {
    const was = { steps: showSteps, portal: showPortal }[which];
    closeAll();
    if (!was) ({ steps: setShowSteps, portal: setShowPortal })[which](true);
  };

  return (
    <div className="border-t border-slate-200 bg-amber-50/70 px-2 py-1.5 text-sm" aria-label="Playbook">
      {/* Panels open above the one row, only when asked for */}
      {showPortal && (
        <div className={panel}>
          <PortalForm config={config} saving={configMutation.isPending}
            onSave={cfg => configMutation.mutate(cfg)} onCancel={() => setShowPortal(false)} />
        </div>
      )}

      {showSteps && (
        <div className={`${panel} rounded-lg border border-amber-200 bg-white`}>
          <div className="p-2.5 text-[12px] text-amber-900 border-b border-amber-100">
            <div className="font-medium text-slate-800">Now: {step.title}</div>
            {step.note && <p className="mt-1">💡 {step.note}</p>}
            <div className="mt-2 flex flex-wrap gap-1.5">
              <button type="button" onClick={() => { setShowSteps(false); setShowPortal(true); }}
                className="h-8 px-3 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 cursor-pointer">
                📅 {config.portal_date ? `Portal ${auto.portal_date} · ${auto.slots_left || '?'} left` : 'Set portal date'}
              </button>
              {!step.auto && step.text && (
                <button type="button" onClick={() => goTo(stepId)}
                  className="h-8 px-3 rounded-lg bg-emerald-600 text-white cursor-pointer">
                  ⬇️ Put this message in the box
                </button>
              )}
              {canEdit && !step.auto && step.text && (
                <button type="button" onClick={() => { setShowSteps(false); setEditing(true); }}
                  className="h-8 px-3 rounded-lg border border-slate-200 text-slate-700 cursor-pointer">
                  ✏️ Edit message{step.edited ? ' (edited)' : ''}
                </button>
              )}
            </div>
          </div>
          <div className="px-3 pt-2 text-[11px] text-slate-500">Go to a step (its message goes into the box):</div>
          {playbook.lanes.map(lane => (
            <div key={lane.title}>
              <div className="px-3 pt-2 text-[11px] font-semibold uppercase tracking-wide text-slate-500">{lane.title}</div>
              {lane.steps.map(id => (
                <button key={id} type="button"
                  onClick={() => goTo(id)}
                  className={`block w-full text-left px-3 py-2 text-[13px] cursor-pointer ${id === stepId ? 'bg-amber-100 font-medium' : 'hover:bg-slate-50'}`}>
                  {playbook.steps[id].title}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}

      {editing && (
        <div className={panel}>
          <EditForm step={step} saving={textMutation.isPending}
            onSave={text => textMutation.mutate({ step: stepId, text })}
            onCancel={() => setEditing(false)} />
        </div>
      )}

      {pending && (
        <div className={`${panel} space-y-1.5`}>
          <div className="text-[12px] text-slate-600">{playbook.steps[pending.to].title}: fill in, then Use</div>
          {Object.keys(pending.fields).map((name, i) => (
            <label key={name} className="block">
              <span className="block text-[11px] text-slate-500 mb-0.5">
                {AUTO_LABEL[name] || name}{isOptional(name) ? ' (optional)' : ''}
              </span>
              <input
                autoFocus={i === 0}
                value={pending.fields[name]}
                onChange={e => setPending(p => ({ ...p, fields: { ...p.fields, [name]: e.target.value } }))}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); applyPending(); } }}
                className="w-full h-9 px-3 rounded-lg border border-amber-300 bg-yellow-50 text-[15px]"
              />
            </label>
          ))}
          <div className="flex gap-2">
            <button type="button" onClick={applyPending}
              className="flex-1 h-9 rounded-lg bg-emerald-600 text-white font-medium cursor-pointer">Use</button>
            <button type="button" onClick={() => setPending(null)}
              className="h-9 px-4 rounded-lg border border-slate-200 bg-white text-slate-600 cursor-pointer">Cancel</button>
          </div>
        </div>
      )}

      {/* The one row: where this customer is, then what they just said */}
      <div className="flex items-center gap-1.5 min-w-0">
        <button type="button" onClick={() => toggleOnly('steps')} aria-expanded={showSteps} title="Change step"
          className={`${tool} max-w-[7rem] truncate ${!config.portal_date ? 'ring-2 ring-red-300' : ''}`}>{step.title} ▾</button>
        <div className="flex-1 min-w-0 flex gap-1.5 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
          {step.next.map(n => (
            <button key={`${n.label}-${n.to}`} type="button" onClick={() => goTo(n.to)}
              className={`${chip} border-slate-300 bg-white text-slate-800 active:bg-amber-100`}>
              {n.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function EditForm({ step, saving, onSave, onCancel }) {
  const [text, setText] = useState(step.text);
  return (
    <div className="mt-2 rounded-lg border border-amber-200 bg-white p-3 space-y-2">
      <div className="text-[12px] text-slate-600">Message for: <b>{step.title}</b></div>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={8}
        className="w-full px-3 py-2 rounded-lg border border-slate-200 text-[15px] leading-snug" />
      <p className="text-[11px] text-slate-500">
        Keep words in {'{{ }}'} as they are: {'{{portal_date}}'}, {'{{slots_left}}'} and {'{{next_portal_date}}'} fill
        themselves; any other {'{{...}}'} becomes a box she types into. This changes the message for everyone.
      </p>
      <div className="flex gap-2 flex-wrap">
        <button type="button" disabled={saving || !text.trim()} onClick={() => onSave(text)}
          className="flex-1 h-10 rounded-lg bg-emerald-600 text-white font-medium cursor-pointer disabled:opacity-50">Save</button>
        {step.edited && (
          <button type="button" disabled={saving} onClick={() => onSave('')}
            className="h-10 px-3 rounded-lg border border-slate-200 text-slate-600 cursor-pointer">Back to original</button>
        )}
        <button type="button" onClick={onCancel}
          className="h-10 px-4 rounded-lg border border-slate-200 text-slate-600 cursor-pointer">Cancel</button>
      </div>
    </div>
  );
}

function PortalForm({ config, saving, onSave, onCancel }) {
  const [portal, setPortal] = useState(config.portal_date || '');
  const [next, setNext] = useState(config.next_portal_date || '');
  const [slots, setSlots] = useState(config.slots_left ?? '');
  return (
    <div className="mt-2 rounded-lg border border-amber-200 bg-white p-3 space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className="block text-[11px] text-slate-500 mb-0.5">Portal date</span>
          <input type="date" value={portal} onChange={e => setPortal(e.target.value)}
            className="w-full h-10 px-2 rounded-lg border border-slate-200 text-[15px]" />
        </label>
        <label className="block">
          <span className="block text-[11px] text-slate-500 mb-0.5">Slots left (of 5)</span>
          <input type="number" inputMode="numeric" min="0" max="99" value={slots} onChange={e => setSlots(e.target.value)}
            className="w-full h-10 px-2 rounded-lg border border-slate-200 text-[15px]" />
        </label>
      </div>
      <label className="block">
        <span className="block text-[11px] text-slate-500 mb-0.5">Next portal date (after that one)</span>
        <input type="date" value={next} onChange={e => setNext(e.target.value)}
          className="w-full h-10 px-2 rounded-lg border border-slate-200 text-[15px]" />
      </label>
      <p className="text-[11px] text-slate-500">Check the slot list every morning. The number goes into every message, so it must be true.</p>
      <div className="flex gap-2">
        <button type="button" disabled={saving}
          onClick={() => onSave({ portal_date: portal, next_portal_date: next, slots_left: slots })}
          className="flex-1 h-10 rounded-lg bg-emerald-600 text-white font-medium cursor-pointer disabled:opacity-50">Save</button>
        <button type="button" onClick={onCancel}
          className="h-10 px-4 rounded-lg border border-slate-200 text-slate-600 cursor-pointer">Cancel</button>
      </div>
    </div>
  );
}
