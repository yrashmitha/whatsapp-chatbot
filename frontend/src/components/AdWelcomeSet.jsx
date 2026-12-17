import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import api from '../lib/api';
import { DEFAULT_INVITE as DEFAULT_QUIZ_INVITE } from './quiz/QuizPanel';

/**
 * The welcome message set for one ad: several messages (text or an image from
 * the media library), sent in this order to a brand-new customer who arrives
 * from this ad, instead of the single welcome message. Once per customer.
 *
 * Text is saved exactly as typed: nothing here trims or rewrites it.
 */
export default function AdWelcomeSet({ adId, clientId, toast, ruleSaved }) {
  const qc = useQueryClient();
  const params = { client_id: clientId };
  const key = ['ad-welcome-steps', clientId, adId];
  const { data, isLoading } = useQuery({
    queryKey: key,
    queryFn: () => api.get(`/plugins/ads/rules/${encodeURIComponent(adId)}/steps`, { params }).then(r => r.data.steps),
  });
  const { data: media = [] } = useQuery({
    queryKey: ['media', clientId],
    queryFn: () => api.get('/media', { params }).then(r => r.data.media || []),
  });
  const [steps, setSteps] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [pasteError, setPasteError] = useState('');
  // Copy the saved list into the form once, when it arrives.
  useEffect(() => { if (data && steps === null) setSteps(data.map(s => ({ ...s }))); }, [data, steps]);
  if (isLoading || steps === null) return <p className="text-xs text-slate-400">Loading the message set…</p>;

  const update = (i, patch) => setSteps(list => list.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i, d) => setSteps(list => {
    const j = i + d; if (j < 0 || j >= list.length) return list;
    const next = list.slice(); [next[i], next[j]] = [next[j], next[i]]; return next;
  });
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/plugins/ads/rules/${encodeURIComponent(adId)}/steps`, { steps }, { params });
      toast.success(steps.length ? `Message set saved (${steps.length})` : 'Message set removed');
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ['ad-welcome-stats', clientId] });
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not save the message set');
    } finally { setBusy(false); }
  };
  const field = 'w-full text-sm border border-slate-200 rounded-lg px-3 py-2 outline-none focus:border-violet-400 bg-white';

  // "Paste a whole set": messages separated by a line holding only ---, an
  // image written as [image: <media title>] on its first line with the caption
  // below it. Only the line breaks around each --- are removed; the text of
  // each message is kept exactly as pasted.
  const applyPaste = () => {
    setPasteError('');
    const chunks = pasteText.replace(/\r\n/g, '\n').split(/\n[ \t]*---[ \t]*\n/)
      .map(c => c.replace(/^\n+|\n+$/g, ''))
      .filter(c => c.trim());
    if (!chunks.length) { setPasteError('Nothing to add. Separate messages with a line that is only ---'); return; }
    const out = [];
    for (const [i, c] of chunks.entries()) {
      const m = /^\[image:\s*([^\]]+)\]\n?/i.exec(c);
      if (m) {
        const title = m[1].trim().toLowerCase();
        const item = media.find(x => String(x.title || '').trim().toLowerCase() === title);
        if (!item) { setPasteError(`Message ${i + 1}: no image called "${m[1].trim()}" in your media library. Upload it there first, with that exact title.`); return; }
        out.push({ kind: 'image', media_id: item.id, caption: c.slice(m[0].length) });
      } else {
        out.push({ kind: 'text', message: c });
      }
    }
    setSteps(out);
    setPasteOpen(false);
    setPasteText('');
    toast.success(`${out.length} messages filled in. Check them, then press Save message set.`);
  };

  return (
    <div className="flex flex-col gap-2 border-t border-slate-200 pt-3">
      <div>
        <div className="text-xs font-medium text-slate-600">Welcome message set (new customers only)</div>
        <div className="text-xs text-slate-400">
          Sent in this order, one after another, to someone whose very first message comes from this ad.
          Replaces the single welcome message above for them. Each customer gets it once. Leave empty to keep the single welcome.
        </div>
      </div>

      {steps.map((s, i) => (
        <div key={i} className="rounded-lg border border-slate-200 bg-white p-2 flex flex-col gap-1.5">
          <div className="flex items-center gap-2 text-xs">
            <span className="font-semibold text-slate-700">Message {i + 1}</span>
            <span className="text-slate-400">{s.kind === 'image' ? 'Image' : s.kind === 'quiz' ? 'Quiz invite + link' : 'Text'}</span>
            <span className="ml-auto flex gap-1">
              <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up" className="px-1.5 border border-slate-200 rounded bg-white cursor-pointer disabled:opacity-30">↑</button>
              <button type="button" onClick={() => move(i, 1)} disabled={i === steps.length - 1} aria-label="Move down" className="px-1.5 border border-slate-200 rounded bg-white cursor-pointer disabled:opacity-30">↓</button>
              <button type="button" onClick={() => setSteps(list => list.filter((_, j) => j !== i))} aria-label="Remove" className="px-1.5 border border-slate-200 rounded bg-white text-red-500 cursor-pointer">×</button>
            </span>
          </div>
          {s.kind === 'image' ? (
            <>
              <select className={field} value={s.media_id || ''} onChange={e => update(i, { media_id: e.target.value ? Number(e.target.value) : null })}>
                <option value="">Pick an image from the media library…</option>
                {media.map(m => <option key={m.id} value={m.id}>{m.title}</option>)}
              </select>
              {s.media_id && media.find(m => m.id === s.media_id)?.image_url && (
                <img src={media.find(m => m.id === s.media_id).image_url} alt="" className="h-24 w-auto self-start rounded border border-slate-200 object-contain" />
              )}
              <textarea className={field} rows={2} value={s.caption || ''} onChange={e => update(i, { caption: e.target.value })} placeholder="Caption (optional)" />
            </>
          ) : s.kind === 'quiz' ? (
            <>
              <textarea className={field} rows={5} value={s.message ?? ''} onChange={e => update(i, { message: e.target.value })} placeholder="Quiz invite text" />
              <div className="text-xs text-slate-400">The customer's own quiz link is added under this text when it is sent.</div>
            </>
          ) : (
            <textarea className={field} rows={5} value={s.message || ''} onChange={e => update(i, { message: e.target.value })} placeholder="Message text, exactly as it should be sent" />
          )}
        </div>
      ))}

      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => setSteps(l => [...l, { kind: 'text', message: '' }])}
          className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 cursor-pointer">+ Text message</button>
        <button type="button" onClick={() => setSteps(l => [...l, { kind: 'image', media_id: null, caption: '' }])}
          className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 cursor-pointer">+ Image</button>
        <button type="button" onClick={() => setSteps(l => [...l, { kind: 'quiz', message: DEFAULT_QUIZ_INVITE }])}
          className="text-xs px-3 py-1.5 rounded-lg border border-amber-200 bg-amber-50 text-amber-700 cursor-pointer">+ Quiz link</button>
        <button type="button" onClick={() => setPasteOpen(v => !v)}
          className="text-xs px-3 py-1.5 rounded-lg border border-violet-200 bg-violet-50 text-violet-700 cursor-pointer">Paste a whole set</button>
        <button type="button" onClick={save} disabled={busy || !ruleSaved}
          title={ruleSaved ? '' : 'Save this ad\'s mode first'}
          className="ml-auto text-xs px-3 py-1.5 rounded-lg border-0 bg-violet-600 text-white cursor-pointer disabled:opacity-50">
          {busy ? 'Saving…' : 'Save message set'}
        </button>
      </div>
      {pasteOpen && (
        <div className="rounded-lg border border-violet-200 bg-white p-2 flex flex-col gap-1.5">
          <div className="text-xs text-slate-500">
            Paste the whole set. Put a line with only <b>---</b> between messages. For an image, start that message with
            <b> [image: title]</b> (its title in the media library) and put the caption on the next lines.
            This replaces the messages above until you save.
          </div>
          <textarea className={field} rows={8} value={pasteText} onChange={e => setPasteText(e.target.value)} />
          {pasteError && <div className="text-xs text-red-600">{pasteError}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setPasteOpen(false)} className="text-xs px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 cursor-pointer">Cancel</button>
            <button type="button" onClick={applyPaste} className="text-xs px-3 py-1.5 rounded-lg border-0 bg-violet-600 text-white cursor-pointer">Fill in the messages</button>
          </div>
        </div>
      )}
      {!ruleSaved && <div className="text-xs text-amber-600">Save this ad's mode above first; the set runs only for an ad with a rule.</div>}
    </div>
  );
}
