/**
 * @module controllers/adWelcome
 * @description Read and save an ad's welcome message set, and the per-ad counts.
 * The text is stored exactly as sent in; nothing here trims inside it or
 * rewrites it.
 */

'use strict';

const db = require('../db');
const { pool } = require('../db/connection');
const resolveClientId = require('../middleware/resolveClientId');
const set = require('../services/adWelcomeSet');

const MAX_STEPS = 15;

/** GET /api/plugins/ads/rules/:adId/steps */
async function getSteps(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  try {
    const { rows } = await db.pgQuery(
      `SELECT step_no, kind, message, media_id, caption FROM ad_welcome_steps
        WHERE client_id=$1 AND ad_id=$2 ORDER BY step_no`, [clientId, req.params.adId]);
    res.json({ steps: rows });
  } catch (e) {
    if (e.code === '42P01') return res.json({ steps: [] });
    res.status(500).json({ error: e.message });
  }
}

/**
 * PUT /api/plugins/ads/rules/:adId/steps  { steps: [{kind, message|media_id, caption}] }
 * Replaces the whole list, numbered in the order given. An empty list removes
 * the set, and the ad goes back to its single welcome message.
 */
async function saveSteps(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  const adId = String(req.params.adId || '');
  const steps = Array.isArray(req.body?.steps) ? req.body.steps : null;
  if (!adId || !steps) return res.status(400).json({ error: 'steps must be a list' });
  if (steps.length > MAX_STEPS) return res.status(400).json({ error: `At most ${MAX_STEPS} messages in a set` });
  try {
    // The set only runs for an ad that has a rule (it sets what happens after).
    const rule = await db.getAdRule(clientId, adId);
    if (!rule && steps.length) return res.status(400).json({ error: 'Save this ad\'s rule (mode) first, then its message set' });
    for (const [i, s] of steps.entries()) {
      if (s?.kind === 'text') {
        if (typeof s.message !== 'string' || !s.message.trim()) return res.status(400).json({ error: `Message ${i + 1} is empty` });
        if (s.message.length > 4096) return res.status(400).json({ error: `Message ${i + 1} is longer than WhatsApp allows` });
      } else if (s?.kind === 'image') {
        const id = parseInt(s.media_id, 10);
        const ok = id && (await db.pgQuery('SELECT 1 FROM client_media WHERE id=$1 AND client_id=$2', [id, clientId])).rows.length;
        if (!ok) return res.status(400).json({ error: `Message ${i + 1}: pick an image from your media library` });
        if (s.caption && s.caption.length > 1024) return res.status(400).json({ error: `Message ${i + 1}: caption is too long` });
      } else if (s?.kind === 'quiz') {
        if (clientId !== (process.env.QUIZ_CLIENT_ID || 'pj')) return res.status(400).json({ error: `Message ${i + 1}: the quiz belongs to another brand and cannot be used here` });
        if (s.message != null && (typeof s.message !== 'string' || s.message.length > 900)) return res.status(400).json({ error: `Message ${i + 1}: quiz text is longer than 900 characters` });
      } else {
        return res.status(400).json({ error: `Message ${i + 1}: must be text or an image` });
      }
    }
    // One connection for the whole replace, so the list is never half saved.
    const conn = await pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query('DELETE FROM ad_welcome_steps WHERE client_id=$1 AND ad_id=$2', [clientId, adId]);
      for (const [i, s] of steps.entries()) {
        await conn.query(
          `INSERT INTO ad_welcome_steps (client_id, ad_id, step_no, kind, message, media_id, caption)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [clientId, adId, i + 1, s.kind, s.kind === 'text' || s.kind === 'quiz' ? (s.message ?? null) : null,
           s.kind === 'image' ? parseInt(s.media_id, 10) : null, s.kind === 'image' ? (s.caption || null) : null]);
      }
      await conn.query('COMMIT');
    } catch (e) {
      await conn.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ ok: true, count: steps.length });
  } catch (e) {
    if (e.code === '42P01') return res.status(503).json({ error: 'The message set tables are not set up yet. Try again after the next deploy.' });
    res.status(500).json({ error: e.message });
  }
}

/** GET /api/plugins/ads/welcome-stats: per ad, counts only. */
async function getStats(req, res) {
  const clientId = resolveClientId(req);
  if (!clientId) return res.status(400).json({ error: 'client_id required' });
  try {
    res.json({ stats: await set.stats(clientId) });
  } catch (e) {
    if (e.code === '42P01') return res.json({ stats: {} });
    res.status(500).json({ error: e.message });
  }
}

module.exports = { getSteps, saveSteps, getStats };
