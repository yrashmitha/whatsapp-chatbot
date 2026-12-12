/**
 * @module mcp/readonlySql
 * @description Remote MCP server (Streamable HTTP, stateless) that lets Claude run
 * READ-ONLY SQL against the Postgres database, for checking profits etc.
 *
 * Enable by setting MCP_SECRET (24+ chars) in the environment. The endpoint is then
 * POST /mcp/<MCP_SECRET>. Claude.ai's "Add custom connector" takes that URL as is.
 * Without MCP_SECRET nothing is mounted.
 *
 * Optional: MCP_DATABASE_URL points at a dedicated read-only Postgres role
 * (recommended); otherwise the normal DATABASE_URL pool settings are reused.
 *
 * Defence in depth, since the secret lives in the URL:
 *   1. only a single SELECT/WITH/EXPLAIN/SHOW/VALUES/TABLE statement is accepted
 *   2. every query runs inside BEGIN READ ONLY and is always rolled back
 *   3. statement_timeout, row cap and output size cap
 *   4. a denylist of file/network/admin functions
 *   5. rate limit, and the secret is never logged (mounted before the request logger)
 */

'use strict';

const fs        = require('fs');
const path      = require('path');
const crypto    = require('crypto');
const express   = require('express');
const rateLimit = require('express-rate-limit');
const axios     = require('axios');
const { Pool }  = require('pg');
const { z }     = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const { VALUE_SQL, PAID_STATUSES, TZ } = require('../services/salesCredit');

const MAX_ROWS_DEFAULT = 500;
const MAX_ROWS_HARD    = 5000;
const MAX_OUTPUT_CHARS = 200000;
const STATEMENT_TIMEOUT_MS = 20000;

const ALLOWED_START = /^(select|with|explain|show|values|table)\b/i;
const DENIED = /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_\w+|pg_stat_file|lo_import|lo_export|lo_\w*open|dblink\w*|pg_terminate_backend|pg_cancel_backend|pg_sleep\w*|set_config|pg_reload_conf|pg_rotate_logfile|copy)\b/i;

// Tables and columns that hold credentials (WhatsApp / Meta access tokens, password hashes).
// Claude never needs them to answer money questions, and they must not enter a chat.
const DENIED_SECRETS = /\b(plugin_configs|client_configs|password_hash|api_key|wa_token|access_token)\b/i;

/** Strip comments and string literals so checks do not trip on their contents. */
function stripLiterals(sql) {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"(?:[^"]|"")*"/g, '""');
}

/**
 * Validate and normalise a user-supplied statement.
 * @returns {string} the SQL to run (trailing semicolon removed)
 * @throws {Error} when the statement is not an acceptable read-only query
 */
function checkSql(raw) {
  const sql = String(raw || '').trim().replace(/;+\s*$/, '');
  if (!sql) throw new Error('Empty query.');
  const bare = stripLiterals(sql);
  if (bare.includes(';')) throw new Error('Only a single statement is allowed.');
  if (!ALLOWED_START.test(bare.trim())) throw new Error('Only SELECT / WITH / EXPLAIN / SHOW / VALUES / TABLE statements are allowed.');
  if (DENIED.test(bare)) throw new Error('Query uses a function or keyword that is not allowed.');
  if (DENIED_SECRETS.test(bare)) throw new Error('Query touches credentials (tokens, passwords), which are not readable here.');
  return sql;
}

let pool;
function getPool() {
  if (pool) return pool;
  const url = process.env.MCP_DATABASE_URL || process.env.DATABASE_URL || '';
  if (!url || url.includes('${{')) throw new Error('No Postgres URL configured.');
  const needsSsl = /railway\.app|railway\.com|rlwy\.net/.test(url);
  pool = new Pool({
    connectionString: url,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
    max: 3, // keep well clear of the main app's pool of 20
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 10000,
  });
  pool.on('error', (e) => console.warn('[MCP] pool error:', e.message));
  return pool;
}

async function runReadOnly(sql, maxRows) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
    const res = await client.query({ text: sql });
    const rows = Array.isArray(res.rows) ? res.rows : [];
    return {
      rowCount: rows.length,
      truncated: rows.length > maxRows,
      fields: (res.fields || []).map(f => f.name),
      rows: rows.slice(0, maxRows),
    };
  } finally {
    try { await client.query('ROLLBACK'); } catch (_) { /* connection may already be dead */ }
    client.release();
  }
}

function asText(obj) {
  let text = JSON.stringify(obj, null, 1);
  if (text.length > MAX_OUTPUT_CHARS) {
    text = text.slice(0, MAX_OUTPUT_CHARS) + '\n... output cut off, add LIMIT or select fewer columns';
  }
  return { content: [{ type: 'text', text }] };
}

function asError(e) {
  return { isError: true, content: [{ type: 'text', text: `Error: ${e.message || e}` }] };
}

function loadRules() {
  return fs.readFileSync(path.join(__dirname, 'businessRules.md'), 'utf8');
}

function buildServer() {
  // `instructions` is sent to the client on connect, so Claude sees the business
  // rules before its first question. The same text is also a tool and a resource.
  const server = new McpServer(
    { name: 'crm-readonly-sql', version: '1.1.0' },
    { instructions: loadRules() },
  );

  server.registerTool('business_rules', {
    description: 'How this business measures income, costs and profit (clients, paid statuses, price parsing, what is and is not in the database). Read it before answering any money question.',
    inputSchema: {},
  }, async () => ({ content: [{ type: 'text', text: loadRules() }] }));

  server.registerResource('business-rules', 'crm://business-rules', {
    title: 'Business rules', description: 'How income, costs and profit are measured', mimeType: 'text/markdown',
  }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: loadRules() }] }));

  server.registerTool('list_tables', {
    description: 'List all tables in the public schema with approximate row counts.',
    inputSchema: {},
  }, async () => {
    try {
      return asText(await runReadOnly(
        `SELECT c.relname AS table_name, c.reltuples::bigint AS approx_rows
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY c.relname`, MAX_ROWS_HARD));
    } catch (e) { return asError(e); }
  });

  server.registerTool('describe_table', {
    description: 'Show the columns (name, type, nullable) of one table in the public schema.',
    inputSchema: { table: z.string().regex(/^[A-Za-z0-9_]+$/).describe('Table name') },
  }, async ({ table }) => {
    try {
      return asText(await runReadOnly(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = '${table}' ORDER BY ordinal_position`, MAX_ROWS_HARD));
    } catch (e) { return asError(e); }
  });

  server.registerTool('income', {
    description: 'Income / profit-side revenue exactly as the CRM Orders page reports it. ALWAYS use this for income or sales '
      + 'totals instead of summing columns yourself: order value lives in orders.custom_fields->>\'price\' as free text '
      + '(e.g. "1000.00", "Rs 1,500"), so stripping non-digits turns "1000.00" into 100000. The CRM rule is: statuses '
      + 'payment_received/paid/delivered/done/complete, dated by when the order was paid (credited_at, else created_at) in '
      + 'Colombo time, value = price, else payment slip amount, else line items. Returns totals per client and per status.',
    inputSchema: {
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('First Colombo day, YYYY-MM-DD'),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Last Colombo day, YYYY-MM-DD (inclusive)'),
      client_id: z.string().regex(/^[A-Za-z0-9_-]+$/).optional().describe('Limit to one client, e.g. pj'),
    },
  }, async ({ date_from, date_to, client_id }) => {
    try {
      const paidAt = 'COALESCE(o.credited_at, o.created_at)';
      const cid = client_id ? `AND o.client_id = '${client_id}'` : '';
      return asText(await runReadOnly(
        `SELECT o.client_id, o.status, COUNT(*)::int AS orders, SUM(${VALUE_SQL})::numeric AS total
         FROM orders o
         WHERE o.status IN (${PAID_STATUSES.map(s => `'${s}'`).join(',')}) ${cid}
           AND (${paidAt} AT TIME ZONE '${TZ}')::date BETWEEN DATE '${date_from}' AND DATE '${date_to}'
         GROUP BY ROLLUP (o.client_id, o.status) ORDER BY o.client_id NULLS LAST, o.status NULLS LAST`, MAX_ROWS_HARD));
    } catch (e) { return asError(e); }
  });

  server.registerTool('ad_spend', {
    description: 'Facebook/Instagram ad spend for the client, read live from Meta, plus the USD to LKR rate Meta itself applied. '
      + 'Meta bills in USD while the CRM is in LKR. The rate is derived, not fixed: on days where Meta counted exactly as many '
      + 'purchases as the CRM sent it (Purchase events, in LKR), rate = LKR sent / USD purchase value Meta recorded. '
      + 'Use this for ad spend and for converting any USD cost (AI generation cost) to LKR.',
    inputSchema: {
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('First day, YYYY-MM-DD'),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Last day, YYYY-MM-DD (inclusive)'),
      client_id: z.string().regex(/^[A-Za-z0-9_-]+$/).optional().describe('Client, default pj'),
    },
  }, async ({ date_from, date_to, client_id }) => {
    try {
      const cid = client_id || 'pj';
      const cfgRes = await getPool().query(
        `SELECT config FROM plugin_configs WHERE client_id = $1 AND plugin_id = 'meta_conversions'`, [cid]);
      const cfg = cfgRes.rows[0]?.config || {};
      if (!cfg.api_key || !cfg.ad_account_id) throw new Error(`No Meta ad account or token is set for client ${cid}.`);
      const acct = String(cfg.ad_account_id).startsWith('act_') ? cfg.ad_account_id : `act_${cfg.ad_account_id}`;

      let currency = null; const days = [];
      try {
        const a = await axios.get(`https://graph.facebook.com/v18.0/${acct}`,
          { params: { fields: 'currency', access_token: cfg.api_key }, timeout: 20000 });
        currency = a.data?.currency || null;
        let url = `https://graph.facebook.com/v18.0/${acct}/insights`;
        let params = { level: 'account', fields: 'spend,actions,action_values', time_increment: 1,
          time_range: JSON.stringify({ since: date_from, until: date_to }), limit: 500, access_token: cfg.api_key };
        while (url) {
          const r = await axios.get(url, { params, timeout: 20000 });
          for (const row of r.data.data || []) {
            const n = (arr) => parseFloat((arr || []).find(x => x.action_type === 'omni_purchase')?.value) || 0;
            days.push({ day: row.date_start, spend: parseFloat(row.spend) || 0,
              purchases: Math.round(n(row.actions)), purchase_value: n(row.action_values) });
          }
          url = r.data.paging?.next || null; params = undefined;
        }
      } catch (e) {
        // Never echo the request: the URL carries the access token.
        throw new Error(`Meta request failed: ${e.response?.data?.error?.message || e.code || 'unknown error'}`);
      }

      const capi = await runReadOnly(
        `SELECT day::text AS day, COUNT(*)::int AS events, SUM(v)::numeric AS lkr FROM (
           SELECT payload->>'event_id' AS eid,
                  (to_timestamp((payload->>'event_time')::bigint) AT TIME ZONE '${TZ}')::date AS day,
                  MAX((payload->'custom_data'->>'value')::numeric) AS v
           FROM meta_capi_log
           WHERE client_id = '${cid}' AND event_name = 'Purchase' AND status = 'ok'
             AND (payload->'user_data'->>'ctwa_clid') IS NOT NULL
             AND (to_timestamp((payload->>'event_time')::bigint) AT TIME ZONE '${TZ}')::date
                 BETWEEN DATE '${date_from}' AND DATE '${date_to}'
           GROUP BY 1, 2) t GROUP BY day`, MAX_ROWS_HARD);
      const byDay = new Map(capi.rows.map(r => [r.day, { events: r.events, lkr: parseFloat(r.lkr) || 0 }]));

      const ratios = [];
      const daily = days.map(d => {
        const c = byDay.get(d.day) || { events: 0, lkr: 0 };
        const match = d.purchases > 0 && d.purchases === c.events && d.purchase_value > 0;
        if (match && c.lkr > 0) ratios.push(c.lkr / d.purchase_value);
        return { day: d.day, spend: d.spend, meta_purchases: d.purchases, meta_purchase_value: d.purchase_value,
          crm_purchase_events: c.events, crm_lkr_sent: c.lkr, used_for_rate: match && c.lkr > 0 };
      });
      // Median, not a pooled total: a day where the counts agree by coincidence (a
      // different order paired with a different purchase) would drag a pooled rate.
      ratios.sort((a, b) => a - b);
      const used = ratios.length;
      const mid = Math.floor(used / 2);
      const median = used ? (used % 2 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2) : 0;
      const rate = used >= 3 ? Math.round(median * 100) / 100 : null;
      const spendTotal = Math.round(days.reduce((a, d) => a + d.spend, 0) * 100) / 100;
      return asText({
        client_id: cid, currency, date_from, date_to,
        spend_total: spendTotal,
        implied_lkr_per_usd: rate,
        rate_days_used: used,
        spend_total_lkr: rate && currency === 'USD' ? Math.round(spendTotal * rate) : null,
        note: rate ? 'Median of per-day rates, using days where Meta and CRM purchase counts matched.'
                   : 'Too few matching days to derive a rate; widen the date range. Do not guess one.',
        daily,
      });
    } catch (e) { return asError(e); }
  });

  server.registerTool('query', {
    description: 'Run ONE read-only SQL statement (SELECT / WITH / EXPLAIN) against the Postgres database. '
      + 'For income/sales totals use the income tool, not this (price is free text, do not strip non-digits). '
      + 'Runs in a read-only transaction with a 20s timeout. Use list_tables and describe_table first to learn the schema. '
      + 'Always aggregate or LIMIT large tables.',
    inputSchema: {
      sql: z.string().describe('A single read-only SQL statement'),
      max_rows: z.number().int().min(1).max(MAX_ROWS_HARD).optional().describe(`Row cap, default ${MAX_ROWS_DEFAULT}`),
    },
  }, async ({ sql, max_rows }) => {
    try {
      return asText(await runReadOnly(checkSql(sql), max_rows || MAX_ROWS_DEFAULT));
    } catch (e) { return asError(e); }
  });

  return server;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Mount the MCP endpoint on the app. No-op unless MCP_SECRET is set.
 * @param {import('express').Express} app
 */
function mountReadonlySqlMcp(app) {
  const secret = process.env.MCP_SECRET || '';
  if (!secret) return;
  if (secret.length < 24) {
    console.warn('[MCP] MCP_SECRET is shorter than 24 characters, endpoint NOT mounted.');
    return;
  }

  const limiter = rateLimit({
    windowMs: 60 * 1000, max: 60,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many requests' },
  });

  const router = express.Router();
  router.use(limiter);

  router.post('/:token', express.json({ limit: '1mb' }), async (req, res) => {
    if (!safeEqual(req.params.token, secret)) return res.status(404).json({ error: 'Not found' });
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      console.error('[MCP] request failed:', e.message);
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  });

  // Stateless server: no SSE stream or session teardown.
  const notAllowed = (_req, res) => res.status(405).json({
    jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
  });
  router.get('/:token', notAllowed);
  router.delete('/:token', notAllowed);

  app.use('/mcp', router);
  console.log('[MCP] Read-only SQL endpoint mounted at /mcp/<secret>');
}

module.exports = { mountReadonlySqlMcp, checkSql };
