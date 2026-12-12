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

const crypto    = require('crypto');
const express   = require('express');
const rateLimit = require('express-rate-limit');
const { Pool }  = require('pg');
const { z }     = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const MAX_ROWS_DEFAULT = 500;
const MAX_ROWS_HARD    = 5000;
const MAX_OUTPUT_CHARS = 200000;
const STATEMENT_TIMEOUT_MS = 20000;

const ALLOWED_START = /^(select|with|explain|show|values|table)\b/i;
const DENIED = /\b(pg_read_file|pg_read_binary_file|pg_ls_dir|pg_ls_\w+|pg_stat_file|lo_import|lo_export|lo_\w*open|dblink\w*|pg_terminate_backend|pg_cancel_backend|pg_sleep\w*|set_config|pg_reload_conf|pg_rotate_logfile|copy)\b/i;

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

function buildServer() {
  const server = new McpServer({ name: 'crm-readonly-sql', version: '1.0.0' });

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

  server.registerTool('query', {
    description: 'Run ONE read-only SQL statement (SELECT / WITH / EXPLAIN) against the Postgres database. '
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
