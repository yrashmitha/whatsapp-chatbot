'use strict';

const resolveClientId = require('../middleware/resolveClientId');
const { getPlaybook } = require('../playbooks');
const { getPluginConfig, upsertPluginConfig, getPluginCustomerData, upsertPluginCustomerData } = require('../db/plugins.db');

const PLUGIN_ID = 'chat_playbook';
const TEXTS_ID  = 'chat_playbook_texts';   // { stepId: text } the owner has rewritten
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Only the settings the messages read, cleaned. */
function cleanConfig(body = {}) {
  const out = {};
  for (const k of ['portal_date', 'next_portal_date']) {
    const v = String(body[k] ?? '').trim();
    out[k] = DATE_RE.test(v) ? v : '';
  }
  const n = parseInt(body.slots_left, 10);
  out.slots_left = Number.isFinite(n) && n >= 0 && n <= 99 ? n : null;
  return out;
}

/** The playbook with the owner's own wording in place of the defaults. */
async function withEdits(clientId, playbook) {
  const edits = await getPluginConfig(clientId, TEXTS_ID);
  const steps = {};
  for (const [id, st] of Object.entries(playbook.steps)) {
    const own = typeof edits[id] === 'string' && edits[id].trim() ? edits[id] : null;
    steps[id] = own ? { ...st, text: own, edited: true, default_text: st.text } : st;
  }
  return { ...playbook, steps };
}

/** GET /api/playbook/:phone → the playbook, the portal settings and where this chat is. */
async function get(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  const playbook = getPlaybook(clientId);
  if (!playbook) return res.json({ playbook: null });
  try {
    const [config, data, merged] = await Promise.all([
      getPluginConfig(clientId, PLUGIN_ID),
      getPluginCustomerData(clientId, req.params.phone, PLUGIN_ID),
      withEdits(clientId, playbook),
    ]);
    const step = playbook.steps[data.step] ? data.step : playbook.start;
    res.json({ playbook: merged, config: cleanConfig(config), state: { step, updated_at: data.updated_at || null } });
  } catch (e) { res.status(500).json({ error: e.message }); }
}

/** PUT /api/playbook/:phone/state { step } — the step this customer is now on. */
async function setState(req, res) {
  const clientId = resolveClientId(req);
  const playbook = getPlaybook(clientId);
  if (!playbook) return res.status(404).json({ error: 'No playbook for this client' });
  const step = String(req.body?.step || '');
  if (!playbook.steps[step]) return res.status(400).json({ error: 'Unknown step' });
  try {
    const data = { step, updated_at: new Date().toISOString(), by: req.user?.username || req.user?.id || null };
    await upsertPluginCustomerData(clientId, req.params.phone, PLUGIN_ID, data);
    res.json({ step });
  } catch (e) { res.status(500).json({ error: e.message }); }
}

/** PUT /api/playbook/config { portal_date, next_portal_date, slots_left } */
async function setConfig(req, res) {
  const clientId = resolveClientId(req);
  if (!getPlaybook(clientId)) return res.status(404).json({ error: 'No playbook for this client' });
  try {
    const config = cleanConfig(req.body);
    await upsertPluginConfig(clientId, PLUGIN_ID, config);
    res.json(config);
  } catch (e) { res.status(500).json({ error: e.message }); }
}

/** PUT /api/playbook/text/:step { text } — rewrite one step's message; empty text goes back to the default. */
async function setText(req, res) {
  const clientId = resolveClientId(req);
  const playbook = getPlaybook(clientId);
  if (!playbook) return res.status(404).json({ error: 'No playbook for this client' });
  const id = req.params.step;
  const st = playbook.steps[id];
  if (!st || st.auto) return res.status(400).json({ error: 'This step has no message to edit' });
  const text = String(req.body?.text ?? '').replace(/\r\n/g, '\n').trim();
  if (text.length > 4000) return res.status(400).json({ error: 'Message too long' });
  try {
    const edits = await getPluginConfig(clientId, TEXTS_ID);
    if (!text || text === st.text) delete edits[id]; else edits[id] = text;
    await upsertPluginConfig(clientId, TEXTS_ID, edits);
    res.json({ step: id, text: text || st.text, edited: !!edits[id] });
  } catch (e) { res.status(500).json({ error: e.message }); }
}

module.exports = { get, setState, setConfig, setText, cleanConfig };
