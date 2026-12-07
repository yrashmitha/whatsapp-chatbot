import { useEffect, useState } from 'react';
import api from '../../lib/api';
import { useToast } from '../ui/Toast';

/**
 * Remedy Plan tab of the horoscope editor.
 *
 * The AI drafts the plan from the report's remedies section, offering only
 * remedies from the client's Remedy List. The operator edits every line and
 * sets this customer's prices, saves, and downloads the PDF.
 */

const box = { border: '1px solid #e2e8f0', borderRadius: 10, padding: 12, background: '#fff' };
const input = { width: '100%', padding: '6px 10px', fontSize: 13, border: '1px solid #cbd5e1', borderRadius: 8, outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit' };
const small = { fontSize: 11, fontWeight: 600, color: '#64748b', margin: '8px 0 4px' };
const btn = (bg, fg = '#fff', extra = {}) => ({ padding: '7px 14px', fontSize: 13, fontWeight: 600, background: bg, color: fg, border: bg === '#fff' ? '1px solid #cbd5e1' : 0, borderRadius: 8, cursor: 'pointer', whiteSpace: 'nowrap', ...extra });
const link = { background: 'none', border: 0, padding: 0, color: '#6366f1', fontSize: 12, cursor: 'pointer' };
const del = { background: 'none', border: 0, padding: '0 4px', color: '#94a3b8', fontSize: 16, cursor: 'pointer', lineHeight: 1 };

const emptyIssue = () => ({ title: '', why: '', self: [''], offers: [] });

export default function RemedyPlanPanel({ order, clientId }) {
  const toast = useToast();
  const params = clientId ? `?client_id=${clientId}` : '';
  const [plan, setPlan] = useState(null);
  const [catalogue, setCatalogue] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');   // 'suggest' | 'save' | 'pdf'
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api.get(`/plugins/horoscope/remedy-plan/${order.order_id}${params}`)
      .then((r) => { if (!live) return; setPlan(r.data.plan); setCatalogue(r.data.catalogue || []); })
      .catch(() => toast.error('Could not load the remedy plan'))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.order_id, clientId]);

  const edit = (fn) => { setPlan((p) => { const next = structuredClone(p || { intro: '', issues: [] }); fn(next); return next; }); setDirty(true); };

  const suggest = async () => {
    if (plan?.issues?.length && !window.confirm('Replace the current plan with a new AI draft?')) return;
    setBusy('suggest');
    try {
      const r = await api.post(`/plugins/horoscope/remedy-plan/${order.order_id}/suggest${params}`);
      setPlan(r.data.plan); setDirty(false);
      toast.success('Draft ready. Check every line and set the prices.');
    } catch (e) {
      toast.error(e.response?.data?.error || 'AI draft failed');
    } finally { setBusy(''); }
  };

  const save = async () => {
    setBusy('save');
    try {
      const r = await api.patch(`/plugins/horoscope/remedy-plan/${order.order_id}${params}`, { plan });
      setPlan(r.data.plan); setDirty(false);
      toast.success('Remedy plan saved');
      return true;
    } catch (e) {
      toast.error(e.response?.data?.error || 'Save failed');
      return false;
    } finally { setBusy(''); }
  };

  const downloadPdf = async () => {
    if (dirty && !(await save())) return;
    setBusy('pdf');
    try {
      const token = localStorage.getItem('crm_token');
      const res = await fetch(`/api/plugins/horoscope/remedy-plan-pdf/${order.order_id}${params}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Download failed');
      const blob = await res.blob();
      const m = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = m ? m[1] : `remedy-plan-${order.order_id}.pdf`; a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(e.message || 'Failed to download PDF');
    } finally { setBusy(''); }
  };

  if (loading) return <div style={{ padding: 24, color: '#94a3b8', fontSize: 13 }}>Loading…</div>;

  const issues = plan?.issues || [];
  const total = issues.flatMap((x) => x.offers || []).reduce((a, o) => a + (Number(o.price) || 0), 0);

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12, background: '#f8fafc' }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" style={btn('#0f766e', '#fff', { opacity: busy ? 0.6 : 1 })} disabled={!!busy} onClick={suggest}>
          {busy === 'suggest' ? '⏳ Drafting…' : issues.length ? '✨ Redo AI draft' : '✨ Draft from report'}
        </button>
        <button type="button" style={btn('#fff', '#334155')} disabled={!!busy} onClick={() => edit((p) => p.issues.push(emptyIssue()))}>+ Add issue</button>
        <span style={{ marginLeft: 'auto', fontSize: 13, color: '#334155' }}>
          {total > 0 && <>Total <b>Rs {total.toLocaleString('en-US')}</b></>}
        </span>
        <button type="button" style={btn('#6366f1', '#fff', { opacity: busy || !dirty ? 0.6 : 1 })} disabled={!!busy || !dirty} onClick={save}>
          {busy === 'save' ? 'Saving…' : '💾 Save'}
        </button>
        <button type="button" style={btn('#dc2626', '#fff', { opacity: busy || !issues.length ? 0.6 : 1 })} disabled={!!busy || !issues.length} onClick={downloadPdf}>
          {busy === 'pdf' ? 'Preparing…' : '⬇ Remedy Plan PDF'}
        </button>
      </div>

      {!catalogue.length && (
        <p style={{ margin: 0, fontSize: 12, color: '#92400e', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '8px 10px' }}>
          Your Remedy List is empty, so the AI cannot offer any paid remedies. Add it in Plugins → Horoscope → Remedy List.
        </p>
      )}

      {!issues.length ? (
        <div style={{ ...box, textAlign: 'center', color: '#64748b', fontSize: 13, padding: 28 }}>
          No remedy plan yet. Press <b>Draft from report</b>, then check and edit it before downloading.
        </div>
      ) : (
        <>
          <div style={box}>
            <p style={{ ...small, marginTop: 0 }}>Opening note</p>
            <textarea style={input} rows={3} value={plan.intro || ''} onChange={(e) => edit((p) => { p.intro = e.target.value; })} />
          </div>

          {issues.map((x, i) => (
            <div key={i} style={box}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: '#b5832a' }}>{String(i + 1).padStart(2, '0')}</span>
                <input style={{ ...input, fontWeight: 700 }} value={x.title} placeholder="Issue" onChange={(e) => edit((p) => { p.issues[i].title = e.target.value; })} />
                <button type="button" style={del} title="Move up" disabled={i === 0} onClick={() => edit((p) => { [p.issues[i - 1], p.issues[i]] = [p.issues[i], p.issues[i - 1]]; })}>↑</button>
                <button type="button" style={del} title="Remove issue" onClick={() => edit((p) => { p.issues.splice(i, 1); })}>×</button>
              </div>
              <p style={small}>Why it matters</p>
              <textarea style={input} rows={2} value={x.why} onChange={(e) => edit((p) => { p.issues[i].why = e.target.value; })} />

              <p style={small}>They can do themselves</p>
              {(x.self || []).map((t, k) => (
                <div key={k} style={{ display: 'flex', gap: 6, marginBottom: 4 }}>
                  <input style={input} value={t} onChange={(e) => edit((p) => { p.issues[i].self[k] = e.target.value; })} />
                  <button type="button" style={del} onClick={() => edit((p) => { p.issues[i].self.splice(k, 1); })}>×</button>
                </div>
              ))}
              <button type="button" style={link} onClick={() => edit((p) => { (p.issues[i].self ||= []).push(''); })}>+ add</button>

              <p style={small}>We do for them (price for this customer)</p>
              {(x.offers || []).map((o, k) => (
                <div key={k} style={{ display: 'flex', gap: 6, marginBottom: 4, alignItems: 'flex-start' }}>
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <input style={{ ...input, fontWeight: 600 }} value={o.name} onChange={(e) => edit((p) => { p.issues[i].offers[k].name = e.target.value; })} />
                    <input style={{ ...input, fontSize: 12 }} value={o.detail || ''} placeholder="When / why, for this customer" onChange={(e) => edit((p) => { p.issues[i].offers[k].detail = e.target.value; })} />
                  </div>
                  <input style={{ ...input, width: 110 }} type="number" min="0" step="100" placeholder="Rs" value={o.price ?? ''}
                    onChange={(e) => edit((p) => { p.issues[i].offers[k].price = e.target.value === '' ? null : Number(e.target.value); })} />
                  <button type="button" style={del} onClick={() => edit((p) => { p.issues[i].offers.splice(k, 1); })}>×</button>
                </div>
              ))}
              {catalogue.length > 0 && (
                <select style={{ ...input, width: 'auto', fontSize: 12, color: '#6366f1' }} value=""
                  onChange={(e) => { const c = catalogue[Number(e.target.value)]; if (c) edit((p) => { (p.issues[i].offers ||= []).push({ name: c.name, detail: c.detail || '', price: c.price }); }); }}>
                  <option value="">+ add from Remedy List…</option>
                  {catalogue.map((c, k) => <option key={k} value={k}>{c.name}{c.price ? ` (Rs ${c.price.toLocaleString('en-US')})` : ''}</option>)}
                </select>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
