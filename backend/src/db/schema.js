/**
 * @module db/schema
 * @description Database schema initialisation and migrations.
 * Call init() once at startup to ensure all tables and columns exist.
 */

'use strict';

const { pool, db, IS_PG } = require('./connection');

/**
 * Create all required tables and run incremental migrations.
 * Safe to call on every startup — all statements are idempotent.
 *
 * @returns {Promise<void>}
 */
async function init() {
  if (IS_PG) {
    // customers must exist before messages/orders reference it
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customers (
        phone_number TEXT PRIMARY KEY,
        name         TEXT,
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS messages (
        id           SERIAL PRIMARY KEY,
        phone_number TEXT NOT NULL REFERENCES customers(phone_number) ON DELETE CASCADE,
        message_text TEXT NOT NULL,
        sender_type  TEXT NOT NULL CHECK(sender_type IN ('user','bot')),
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS orders (
        id                  SERIAL PRIMARY KEY,
        order_id            TEXT UNIQUE NOT NULL,
        phone_number        TEXT NOT NULL REFERENCES customers(phone_number) ON DELETE CASCADE,
        status              TEXT NOT NULL DEFAULT 'pending',
        custom_fields       JSONB,
        created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Migrate: add missing columns
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='cost_usd') THEN
          ALTER TABLE messages ADD COLUMN cost_usd NUMERIC(12,8);
        END IF;
      END $$;
    `);

    // ── Remove legacy pj-specific order columns ───────────────────────────────
    await pool.query(`
      ALTER TABLE orders DROP COLUMN IF EXISTS horoscope_received;
      ALTER TABLE orders DROP COLUMN IF EXISTS receipt_received;
    `);

    // Migrate existing deployments: backfill missing customers, then add FK constraints
    await pool.query(`
      -- Insert a customer row for any phone that has messages/orders but no customer record
      INSERT INTO customers (phone_number)
        SELECT DISTINCT phone_number FROM messages
        WHERE phone_number NOT IN (SELECT phone_number FROM customers)
      ON CONFLICT DO NOTHING;

      INSERT INTO customers (phone_number)
        SELECT DISTINCT phone_number FROM orders
        WHERE phone_number NOT IN (SELECT phone_number FROM customers)
      ON CONFLICT DO NOTHING;

      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE constraint_name = 'fk_messages_customer' AND table_name = 'messages'
        ) THEN
          ALTER TABLE messages ADD CONSTRAINT fk_messages_customer
            FOREIGN KEY (phone_number) REFERENCES customers(phone_number) ON DELETE CASCADE;
        END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
          WHERE constraint_name = 'fk_orders_customer' AND table_name = 'orders'
        ) THEN
          ALTER TABLE orders ADD CONSTRAINT fk_orders_customer
            FOREIGN KEY (phone_number) REFERENCES customers(phone_number) ON DELETE CASCADE;
        END IF;
      END $$;
    `);

    // ── Multi-tenant tables ──────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS clients (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        type       TEXT NOT NULL DEFAULT 'astrology',
        active     BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS client_configs (
        client_id                TEXT PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
        phone_number_id          TEXT,
        wa_token_env             TEXT,
        webhook_verify_token     TEXT,
        ai_model                 TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
        system_prompt_mode       TEXT NOT NULL DEFAULT 'builtin',
        custom_prompt            TEXT,
        temperature              NUMERIC(3,2) NOT NULL DEFAULT 0.70,
        brand_name               TEXT,
        brand_color              TEXT NOT NULL DEFAULT '#075e54',
        logo_url                 TEXT,
        order_id_prefix          TEXT UNIQUE DEFAULT 'ORD',
        product_catalog_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
        max_products_in_context  INT NOT NULL DEFAULT 10,
        catalog_search_mode      TEXT NOT NULL DEFAULT 'fts',
        order_flow_enabled       BOOLEAN NOT NULL DEFAULT TRUE,
        admin_password_env       TEXT,
        updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS client_products (
        id          SERIAL PRIMARY KEY,
        client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        description TEXT,
        price       NUMERIC(12,2),
        price_max   NUMERIC(12,2),
        currency    TEXT NOT NULL DEFAULT 'LKR',
        category    TEXT,
        subcategory TEXT,
        sku         TEXT,
        image_url   TEXT,
        sort_order  INT NOT NULL DEFAULT 0,
        attributes  JSONB NOT NULL DEFAULT '{}',
        active      BOOLEAN NOT NULL DEFAULT TRUE,
        search_vec  TSVECTOR GENERATED ALWAYS AS (
          to_tsvector('english',
            coalesce(name,'') || ' ' || coalesce(description,'') || ' ' ||
            coalesce(category,'') || ' ' || coalesce(subcategory,'') || ' ' ||
            coalesce(sku,'') || ' ' || coalesce(attributes::text,'')
          )
        ) STORED,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_client_products_search     ON client_products USING GIN (search_vec);
      CREATE INDEX IF NOT EXISTS idx_client_products_attributes ON client_products USING GIN (attributes);
      CREATE INDEX IF NOT EXISTS idx_client_products_client     ON client_products (client_id, active);
      CREATE INDEX IF NOT EXISTS idx_client_products_category   ON client_products (client_id, category, active);
      CREATE TABLE IF NOT EXISTS client_attribute_schemas (
        id          SERIAL PRIMARY KEY,
        client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        field_key   TEXT NOT NULL,
        field_label TEXT NOT NULL,
        field_type  TEXT NOT NULL DEFAULT 'text',
        options     JSONB,
        unit        TEXT,
        filterable  BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order  INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(client_id, field_key)
      );
      CREATE INDEX IF NOT EXISTS idx_attr_schema_client ON client_attribute_schemas (client_id, sort_order);
    `);

    // qty column for products
    await pool.query(`ALTER TABLE client_products ADD COLUMN IF NOT EXISTS qty INT NOT NULL DEFAULT 0`);

    // pgvector extension + embedding column
    await pool.query(`
      CREATE EXTENSION IF NOT EXISTS vector;
      ALTER TABLE client_products ADD COLUMN IF NOT EXISTS embedding VECTOR(768);
      CREATE INDEX IF NOT EXISTS idx_products_embedding
        ON client_products USING hnsw (embedding vector_cosine_ops);
    `);

    // No auto-seed — clients are created via /onboard.html
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='customers' AND column_name='client_id') THEN
          ALTER TABLE customers ADD COLUMN client_id TEXT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='messages' AND column_name='client_id') THEN
          ALTER TABLE messages ADD COLUMN client_id TEXT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='client_id') THEN
          ALTER TABLE orders ADD COLUMN client_id TEXT;
        END IF;
      END $$;

      CREATE INDEX IF NOT EXISTS idx_customers_client ON customers (client_id);
      CREATE INDEX IF NOT EXISTS idx_messages_client  ON messages  (client_id);
      CREATE INDEX IF NOT EXISTS idx_orders_client    ON orders    (client_id);
      -- Everything reads these two by conversation, never by client alone: the
      -- chat history, the unread badge, the wamid attach, the latest order on
      -- the chat list. The foreign key on phone_number creates no index, so
      -- each of those read the whole table. messages had reached 23 billion
      -- rows read sequentially off 56k live rows, which is where the CPU went
      -- and why unrelated requests queued behind the connection pool.
      -- created_at is on the end so the ORDER BY is served by the index too.
      CREATE INDEX IF NOT EXISTS idx_messages_phone_client ON messages (client_id, phone_number, created_at);
      CREATE INDEX IF NOT EXISTS idx_orders_phone_client   ON orders   (client_id, phone_number, created_at DESC);

      -- Backfill orders.client_id from customers table where null
      UPDATE orders o SET client_id = c.client_id
      FROM customers c WHERE c.phone_number = o.phone_number AND o.client_id IS NULL AND c.client_id IS NOT NULL;

      -- Backfill messages.client_id from customers table where null
      UPDATE messages m SET client_id = c.client_id
      FROM customers c WHERE c.phone_number = m.phone_number AND m.client_id IS NULL AND c.client_id IS NOT NULL;
    `);

    // ── Dynamic order fields migration ──────────────────────────────────────
    await pool.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='client_configs' AND column_name='order_fields') THEN
          ALTER TABLE client_configs ADD COLUMN order_fields JSONB NOT NULL DEFAULT '[]';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='client_configs' AND column_name='contact_number') THEN
          ALTER TABLE client_configs ADD COLUMN contact_number TEXT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='custom_fields') THEN
          ALTER TABLE orders ADD COLUMN custom_fields JSONB;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='notes') THEN
          ALTER TABLE orders ADD COLUMN notes TEXT;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='ai_summary') THEN
          ALTER TABLE orders ADD COLUMN ai_summary TEXT;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='package') THEN
          ALTER TABLE orders DROP COLUMN package;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='birth_date') THEN
          ALTER TABLE orders DROP COLUMN birth_date;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='birth_time') THEN
          ALTER TABLE orders DROP COLUMN birth_time;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='birth_city') THEN
          ALTER TABLE orders DROP COLUMN birth_city;
        END IF;
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='orders' AND column_name='problems') THEN
          ALTER TABLE orders DROP COLUMN problems;
        END IF;
      END $$;
    `);

    // ── Knowledge base ───────────────────────────────────────────────────────
    await pool.query(`
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS knowledge_base_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS client_knowledge_chunks (
        id         SERIAL PRIMARY KEY,
        client_id  TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        title      TEXT NOT NULL,
        content    TEXT NOT NULL,
        embedding  VECTOR(768),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_embedding
        ON client_knowledge_chunks USING hnsw (embedding vector_cosine_ops);
      CREATE INDEX IF NOT EXISTS idx_knowledge_client
        ON client_knowledge_chunks (client_id);
      -- NULL = shared by both prompt strategies; 'A' or 'B' = that arm only.
      ALTER TABLE client_knowledge_chunks ADD COLUMN IF NOT EXISTS strategy TEXT;
      CREATE INDEX IF NOT EXISTS idx_knowledge_strategy
        ON client_knowledge_chunks (client_id, strategy);
    `);

    // ── media_type / media_url / wamid / is_deleted columns on messages ──────
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_type TEXT`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_url  TEXT`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS wamid TEXT`);
    // Delivery receipts. Without these, a report that never arrived looks
    // exactly like one that did.
    // An operator's running log against an order, kept apart from `notes`,
    // which holds the AI summary and gets rewritten.
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS remarks JSONB NOT NULL DEFAULT '[]'::jsonb`);

    // Which follow-up was sent, so replies and payments afterwards can be
    // attributed to the approach that earned them.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS follow_up_sends (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        order_id     TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        angle        TEXT,
        temp         TEXT,
        message      TEXT NOT NULL,
        edited       BOOLEAN NOT NULL DEFAULT FALSE,
        sent_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_follow_up_sends_client ON follow_up_sends (client_id, sent_at DESC)`);

    // Judging a conversation costs a model call, and the answer only changes
    // when the conversation does. Keyed on a fingerprint of exactly that, so an
    // unchanged conversation is never judged twice.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scheduled_follow_ups (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        order_id     TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        message      TEXT NOT NULL,
        angle        TEXT,
        temp         TEXT,
        send_at      TIMESTAMPTZ NOT NULL,
        status       TEXT NOT NULL DEFAULT 'pending',
        outcome      TEXT,
        approved_by  TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at  TIMESTAMPTZ
      )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sched_due ON scheduled_follow_ups (status, send_at)`);
    // A message scheduled from a chat, with no order behind it ('chat'), and
    // whether it stands down if the customer writes first. Order reminders
    // keep kind 'order' and their own rules.
    try {
      await pool.query(`ALTER TABLE scheduled_follow_ups ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'order'`);
      await pool.query(`ALTER TABLE scheduled_follow_ups ADD COLUMN IF NOT EXISTS cancel_if_reply BOOLEAN NOT NULL DEFAULT TRUE`);
    } catch (e) { console.warn('[SCHEMA] chat scheduling columns not added:', e.message); }
    // Automatic messages: rules the owner builds, and every send they make.
    // The unique key on sends is what makes "once per silence" hold even if two
    // runs overlap.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS auto_rules (
          id          SERIAL PRIMARY KEY,
          client_id   TEXT NOT NULL,
          name        TEXT NOT NULL,
          enabled     BOOLEAN NOT NULL DEFAULT FALSE,
          min_hours   NUMERIC NOT NULL,
          max_hours   NUMERIC NOT NULL,
          gap_hours   NUMERIC NOT NULL DEFAULT 24,
          quiet_start INT NOT NULL DEFAULT 22,
          quiet_end   INT NOT NULL DEFAULT 8,
          conditions  JSONB NOT NULL DEFAULT '[]',
          message     TEXT NOT NULL,
          created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS auto_rule_sends (
          id           BIGSERIAL PRIMARY KEY,
          rule_id      INT NOT NULL,
          client_id    TEXT NOT NULL,
          phone_number TEXT NOT NULL,
          trigger_at   TIMESTAMPTZ NOT NULL,
          status       TEXT NOT NULL,
          reason       TEXT,
          wamid        TEXT,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          sent_at      TIMESTAMPTZ,
          UNIQUE (rule_id, phone_number, trigger_at)
        );
        CREATE INDEX IF NOT EXISTS idx_auto_sends_phone ON auto_rule_sends (client_id, phone_number, sent_at DESC);
      `);
    } catch (e) { console.warn('[SCHEMA] automation tables not created:', e.message); }
    // A rule that should reach each customer once ever (a channel invite),
    // not once after every silence.
    try {
      await pool.query(`ALTER TABLE auto_rules ADD COLUMN IF NOT EXISTS once_per_customer BOOLEAN NOT NULL DEFAULT FALSE`);
    } catch (e) { console.warn('[SCHEMA] once_per_customer not added:', e.message); }
    // A set of welcome messages (text and images) for selected ads, sent to a
    // brand-new customer in place of the ad's single welcome message, and one
    // log row per customer it went to (the unique key is what makes it once
    // per customer). An ad with no steps behaves exactly as before.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ad_welcome_steps (
          id          SERIAL PRIMARY KEY,
          client_id   TEXT NOT NULL,
          ad_id       TEXT NOT NULL,
          step_no     INT  NOT NULL,
          kind        TEXT NOT NULL CHECK (kind IN ('text', 'image')),
          message     TEXT,
          media_id    INT,
          caption     TEXT,
          updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (client_id, ad_id, step_no)
        );
        CREATE TABLE IF NOT EXISTS ad_welcome_log (
          id           BIGSERIAL PRIMARY KEY,
          client_id    TEXT NOT NULL,
          ad_id        TEXT NOT NULL,
          phone_number TEXT NOT NULL,
          steps_total  INT  NOT NULL,
          steps_sent   INT  NOT NULL DEFAULT 0,
          status       TEXT NOT NULL,
          error        TEXT,
          created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (client_id, phone_number)
        );
        CREATE INDEX IF NOT EXISTS idx_ad_welcome_log_ad ON ad_welcome_log (client_id, ad_id);
      `);
      // A third kind of step: the quiz invite (text, then the customer's own quiz link).
      await pool.query(`
        ALTER TABLE ad_welcome_steps DROP CONSTRAINT IF EXISTS ad_welcome_steps_kind_check;
        ALTER TABLE ad_welcome_steps ADD CONSTRAINT ad_welcome_steps_kind_check CHECK (kind IN ('text', 'image', 'quiz'));
      `);
    } catch (e) { console.warn('[SCHEMA] ad welcome set tables not created:', e.message); }

    // An operator flags a chat with a day the customer named ("Monday",
    // "heta"). Unlike scheduled_follow_ups this never sends on its own and is
    // not bound to the 24-hour window — it only resurfaces the customer on the
    // Follow-ups screen on that date, with an AI-suggested draft.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS follow_up_reminders (
        id             SERIAL PRIMARY KEY,
        client_id      TEXT NOT NULL,
        order_id       TEXT NOT NULL,
        phone_number   TEXT NOT NULL,
        remind_on      DATE NOT NULL,
        note           TEXT,
        draft          TEXT,
        draft_at       TIMESTAMPTZ,
        status         TEXT NOT NULL DEFAULT 'pending',
        created_by_uid INT,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at    TIMESTAMPTZ
      )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_fu_reminders_open ON follow_up_reminders (client_id, status, remind_on)`);

    // Customers are read in their own local time, not the server's.
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS timezone TEXT`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS follow_up_judgements (
        client_id   TEXT NOT NULL,
        order_id    TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        temp        TEXT,
        why         TEXT,
        angle       TEXT,
        draft       TEXT,
        send_at     TEXT,
        when_why    TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (client_id, order_id)
      )`);
    await pool.query(`ALTER TABLE follow_up_judgements ADD COLUMN IF NOT EXISTS send_at TEXT`);
    await pool.query(`ALTER TABLE follow_up_judgements ADD COLUMN IF NOT EXISTS when_why TEXT`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status TEXT`);
    // The list or buttons that were sent, so the CRM can draw the real thing.
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS interactive JSONB`);
    // What the vision pass read out of an attachment, so the CRM can show it
    // instead of an operator having to open the file and check by hand.
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS extracted JSONB`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS error_code INT`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS error_message TEXT`);
    // Every status callback looks a message up by wamid, several per message.
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_messages_wamid ON messages(wamid) WHERE wamid IS NOT NULL`);
    await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_deleted BOOLEAN NOT NULL DEFAULT FALSE`);
    // Reactions. Kept apart from the rest of startup on purpose: if any of this
    // fails, the error is logged and startup carries on, so the bot, the chat
    // and the workers run exactly as before; only reactions fall back to the old
    // "[Reaction]" line in the thread.
    try {
      // The customer's reaction (an emoji) to this message. WhatsApp allows one
      // reaction per person per message, a new one replaces the old and an empty
      // one removes it, so a pair of columns is the whole model.
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_emoji TEXT`);
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_at TIMESTAMPTZ`);
      // Which part of a split reply was reacted to (0 = first). NULL when the
      // message went out in one piece, or when it is not known.
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS reaction_part INT`);
      // Our own reaction to the message, sent from the CRM, and who sent it.
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS our_reaction_emoji TEXT`);
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS our_reaction_at TIMESTAMPTZ`);
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS our_reaction_by INT`);
      // One bot reply can go out as several WhatsApp messages (split on
      // [[MSG_BREAK]]) but is stored as one row, and messages.wamid holds only the
      // last part's id. A customer can react to any part, so every part's id is
      // kept here against the row it belongs to.
      await pool.query(`
        CREATE TABLE IF NOT EXISTS message_wamids (
          wamid      TEXT PRIMARY KEY,
          message_id INT  NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          part_idx   INT  NOT NULL DEFAULT 0
        )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_message_wamids_message ON message_wamids(message_id)`);
    } catch (e) {
      console.error('[DB] reactions schema could not be added, carrying on without it:', e.message);
    }

    // Media groups: a named, ordered set of library items the operator sends in
    // one go ("Ritual pack": poster, video, PDF). Its own step, like reactions,
    // so a failure here is logged and startup carries on unchanged. media_ids
    // keeps the order; an item deleted from the library is skipped when sent.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS client_media_groups (
          id         SERIAL PRIMARY KEY,
          client_id  TEXT NOT NULL,
          name       TEXT NOT NULL,
          media_ids  INT[] NOT NULL DEFAULT '{}',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
      await pool.query(`CREATE INDEX IF NOT EXISTS idx_media_groups_client ON client_media_groups(client_id)`);
    } catch (e) {
      console.error('[DB] media groups table could not be added, carrying on without it:', e.message);
    }

    // ── CRM auth tables ──────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS crm_users (
        id            SERIAL PRIMARY KEY,
        username      TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL DEFAULT 'client'
      );
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS crm_password_hash TEXT;
      -- Which operator sent this, or NULL for the bot. Outbound messages are all
      -- stored as sender_type 'bot' regardless of who wrote them, so without
      -- this there is no way to tell a person's reply from the model's.
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_by INT;
      -- A person typed this, whether or not we know which person. pj signs in
      -- on the shared client password and has no crm_users row, so sent_by
      -- alone cannot tell pj's replies from the model's.
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_manual BOOLEAN NOT NULL DEFAULT FALSE;
      -- Every click that arrived through an ad, kept in full. WhatsApp sends
      -- this once, on the first message after the click, and never again.
      CREATE TABLE IF NOT EXISTS ad_referrals (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        source_id    TEXT,
        source_type  TEXT,
        source_url   TEXT,
        headline     TEXT,
        body         TEXT,
        media_type   TEXT,
        ctwa_clid    TEXT,
        raw          JSONB,
        -- A local copy of the ad's image. The fbcdn original is signed and
        -- expires, so it cannot be linked to from a chat that will be read
        -- weeks later.
        thumb_url    TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      -- What an ad id means, in words. The referral carries an id and the page
      -- name, which is the same for every ad, so on its own it cannot tell one
      -- ad from another. Filled from Meta and cached here so reading a chat
      -- does not depend on an API call.
      CREATE TABLE IF NOT EXISTS ad_details (
        ad_id            TEXT PRIMARY KEY,
        client_id        TEXT,
        name             TEXT,
        campaign_id      TEXT,
        campaign_name    TEXT,
        adset_id         TEXT,
        effective_status TEXT,
        amount_spent     TEXT,
        impressions      BIGINT,
        clicks           BIGINT,
        cost_per_result  TEXT,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ad_referrals_ad
        ON ad_referrals (client_id, source_id, created_at DESC);
      -- Website ad visits handed over to WhatsApp (services/webReferrals.js):
      -- a code in the pre-filled message, claimed by the phone that sends it.
      CREATE TABLE IF NOT EXISTS web_referrals (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        code         TEXT NOT NULL,
        fields       JSONB NOT NULL DEFAULT '{}'::jsonb,
        phone_number TEXT,
        claimed_at   TIMESTAMPTZ,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (client_id, code)
      );
      CREATE INDEX IF NOT EXISTS idx_web_referrals_phone
        ON web_referrals (client_id, phone_number, claimed_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ad_referrals_phone
        ON ad_referrals (client_id, phone_number, created_at);
      -- What brought this person in the first time. A sale is credited to the
      -- ad that produced the customer, not the one they happened to click last.
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS first_ad_id       TEXT;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS first_ad_headline TEXT;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS first_ad_at       TIMESTAMPTZ;
      -- approved_by holds a name for reading; the id is what payroll joins on,
      -- and it survives the person being renamed.
      ALTER TABLE scheduled_follow_ups ADD COLUMN IF NOT EXISTS approved_by_uid INT;
      -- Who is working this chat by hand, and since when. NULL means the bot has
      -- it, which is the default and the overwhelming majority.
      -- Frozen at the moment payment is received, never recomputed. A formula
      -- that steps up after N sales in a Colombo month needs the position as
      -- well as the fact, so credit_seq is stamped here rather than derived
      -- later, when a reassignment or a correction could change it.
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS credited_to   INT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS credited_at   TIMESTAMPTZ;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS credit_reason TEXT;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS credit_seq    INT;
      CREATE INDEX IF NOT EXISTS idx_orders_credited
        ON orders (client_id, credited_to, credited_at) WHERE credited_to IS NOT NULL;
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS owned_by INT;
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS owned_at TIMESTAMPTZ;
      -- Set when the bot was paused by somebody replying by hand, and left NULL
      -- when it was switched off deliberately. Only the first kind resumes on
      -- its own; the second is a decision and stays until it is reversed.
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
      -- Append only, never updated. Payroll needs to know who owned a chat when
      -- a payment landed, which is often weeks after they handed it back, and a
      -- disputed commission is settled by reading this rather than by argument.
      CREATE TABLE IF NOT EXISTS chat_ownership_log (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        user_id      INT,
        actor_id     INT,
        action       TEXT NOT NULL,
        reason       TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_ownership_chat
        ON chat_ownership_log (client_id, phone_number, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ownership_user
        ON chat_ownership_log (user_id, created_at DESC) WHERE user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_messages_sent_by ON messages (sent_by) WHERE sent_by IS NOT NULL;
      -- Operators are users; the owner is still the shared client password above.
      -- client_id is NULL for a superadmin and set for everyone else, so a row's
      -- tenant is never inferred from its username.
      -- Sent when the bot is switched off, if the client has written one.
      -- Empty means silence, which is what switching the bot off should mean.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS away_message TEXT;
      -- Sent once, to a brand-new customer's first-ever message. Unlike
      -- away_message, the bot keeps replying normally afterward.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS first_welcome_message TEXT;
      ALTER TABLE crm_users ADD COLUMN IF NOT EXISTS client_id    TEXT;
      ALTER TABLE crm_users ADD COLUMN IF NOT EXISTS display_name TEXT;
      ALTER TABLE crm_users ADD COLUMN IF NOT EXISTS permissions  JSONB NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE crm_users ADD COLUMN IF NOT EXISTS active       BOOLEAN NOT NULL DEFAULT TRUE;
      ALTER TABLE crm_users ADD COLUMN IF NOT EXISTS created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW();
      CREATE INDEX IF NOT EXISTS idx_crm_users_client ON crm_users (client_id) WHERE client_id IS NOT NULL;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS error_message TEXT;
      CREATE TABLE IF NOT EXISTS message_retry_queue (
        id           SERIAL PRIMARY KEY,
        phone_number TEXT NOT NULL,
        client_id    TEXT NOT NULL,
        message_text TEXT NOT NULL,
        attempts     INT NOT NULL DEFAULT 0,
        max_attempts INT NOT NULL DEFAULT 5,
        retry_after  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        resolved_at  TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_retry_queue_pending
        ON message_retry_queue (retry_after) WHERE resolved_at IS NULL;
    `);

    // ── Per-chat AI mode ─────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS customer_settings (
        phone_number TEXT    NOT NULL,
        client_id    TEXT    NOT NULL,
        ai_enabled   BOOLEAN NOT NULL DEFAULT TRUE,
        PRIMARY KEY (phone_number, client_id)
      );
    `);

    // ── Lead tracking ────────────────────────────────────────────────────────
    // How good a lead is (NULL means nobody has judged it yet) and the day an
    // operator promised to ring back, kept on the chat row so the list can
    // filter on both without joining the log. The log beside it is the record
    // of every call, append only.
    await pool.query(`
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS lead_status    TEXT;
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS lead_status_at TIMESTAMPTZ;
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS lead_status_by INT;
      ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS next_call_at   DATE;
      CREATE INDEX IF NOT EXISTS idx_cs_lead_status
        ON customer_settings (client_id, lead_status) WHERE lead_status IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_cs_next_call
        ON customer_settings (client_id, next_call_at) WHERE next_call_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS lead_call_log (
        id           SERIAL PRIMARY KEY,
        client_id    TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        outcome      TEXT NOT NULL,
        note         TEXT,
        callback_on  DATE,
        created_by   INT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_call_log_chat
        ON lead_call_log (client_id, phone_number, created_at DESC);
      -- The tracker sorts the open list by newest chat and filters one client at a time.
      CREATE INDEX IF NOT EXISTS idx_customers_client_lastmsg
        ON customers (client_id, last_customer_message_at DESC NULLS LAST);
      -- Who logged what, for "my calls" and payroll-style questions later.
      CREATE INDEX IF NOT EXISTS idx_call_log_user
        ON lead_call_log (created_by, created_at DESC) WHERE created_by IS NOT NULL;
      -- Filtering by last outcome and "calls today" style reports.
      CREATE INDEX IF NOT EXISTS idx_call_log_outcome
        ON lead_call_log (client_id, outcome, created_at DESC);
    `);

    // Search is ILIKE '%text%', which a btree cannot serve. Trigram indexes
    // can. The extension may be unavailable on a managed database, and a
    // missing search index must never stop the app booting, so it is guarded.
    try {
      await pool.query(`
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
        CREATE INDEX IF NOT EXISTS idx_customers_name_trgm
          ON customers USING gin (name gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS idx_customers_phone_trgm
          ON customers USING gin (phone_number gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS idx_call_log_note_trgm
          ON lead_call_log USING gin (note gin_trgm_ops) WHERE note IS NOT NULL;
      `);
    } catch (e) {
      console.warn('[DB] pg_trgm search indexes skipped:', e.message);
    }

    // ── Media library ─────────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_media (
        id          SERIAL PRIMARY KEY,
        client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        title       TEXT NOT NULL,
        description TEXT NOT NULL,
        image_url   TEXT NOT NULL,
        sort_order  INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_client_media_client ON client_media (client_id, sort_order);
    `);
    // ── Plugin system ──────────────────────────────────────────────────────────
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS plugin_enabled BOOLEAN NOT NULL DEFAULT FALSE`);
    // ── Unread message tracking ───────────────────────────────────────────────
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMPTZ`);
    // Who opened the chat last, and on what ("Nimal, phone"), so a chat that
    // went read without anyone answering can be traced to a person or device.
    try {
      await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_read_by TEXT`);
    } catch (e) { console.warn('[SCHEMA] last_read_by not added:', e.message); }
    // Every time a chat is opened in the CRM: who, on what, from which tab and
    // network, and how (a tap, a link, a background tab coming back). Answers
    // "who opened this?" when a chat went read and nobody remembers opening it.
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS chat_open_log (
          id           BIGSERIAL PRIMARY KEY,
          client_id    TEXT NOT NULL,
          phone_number TEXT NOT NULL,
          opened_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          opened_by    TEXT,
          device       TEXT,
          browser      TEXT,
          tab_id       TEXT,
          ip           TEXT,
          source       TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_chat_open_log_chat ON chat_open_log (client_id, phone_number, opened_at DESC);
      `);
    } catch (e) { console.warn('[SCHEMA] chat_open_log not created:', e.message); }
    // ── 24h window tracking (customer messages only) ──────────────────────────
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_customer_message_at TIMESTAMPTZ`);
    // ── Addon system ──────────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_addons (
        client_id  TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        addon_id   TEXT NOT NULL,
        enabled    BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (client_id, addon_id)
      );
    `);
    // ── Horoscope reading data ────────────────────────────────────────────────
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS horoscope_data JSONB`);
    // ── Tarot reading data ────────────────────────────────────────────────────
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS tarot_data JSONB`);

    // ── Per-order report-generation cost (USD, accumulates over regenerations) ─
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS gen_cost_usd NUMERIC(14,8) NOT NULL DEFAULT 0`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS gen_runs JSONB NOT NULL DEFAULT '[]'::jsonb`);

    // ── Global AI kill switch per client ─────────────────────────────────────
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN NOT NULL DEFAULT TRUE`);
    // ── Per-client token storage (no restart needed for new clients) ──────────
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS wa_token TEXT`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS gemini_api_key TEXT`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS use_system_wa_token BOOLEAN NOT NULL DEFAULT FALSE`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS use_system_gemini_key BOOLEAN NOT NULL DEFAULT FALSE`);
    // ── Per-client freeastroapi key (mirrors the Gemini pair above) ───────────
    // Previously lived in plugin_configs.config->>'api_key', a generic field name
    // shared with unrelated plugins. Promoted here so report generation bills the
    // client's own account rather than the platform's.
    // The one-time migration below must not re-run on later boots, or it would
    // silently undo an admin who deliberately turned the system-key opt-in off.
    // Detect a genuinely fresh column rather than relying on ADD COLUMN IF NOT EXISTS.
    const freeastroCol = await pool.query(`
      SELECT 1 FROM information_schema.columns
       WHERE table_name = 'client_configs' AND column_name = 'freeastro_api_key'
    `);
    const freeastroIsNew = freeastroCol.rows.length === 0;
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS freeastro_api_key TEXT`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS use_system_freeastro_key BOOLEAN NOT NULL DEFAULT FALSE`);
    if (freeastroIsNew) {
      // Move any key already stored under the old plugin_configs.config->>'api_key'.
      await pool.query(`
        UPDATE client_configs cc
           SET freeastro_api_key = pc.config->>'api_key'
          FROM plugin_configs pc
         WHERE pc.client_id = cc.client_id
           AND pc.plugin_id = 'horoscope_reading'
           AND COALESCE(pc.config->>'api_key', '') <> ''
      `);
      // Clients that predate per-client keys keep running on the platform key,
      // but from now on by explicit opt-in rather than a silent fallback.
      await pool.query(`
        UPDATE client_configs
           SET use_system_freeastro_key = (freeastro_api_key IS NULL),
               use_system_gemini_key    = use_system_gemini_key OR (gemini_api_key IS NULL)
      `);
      console.log('[SCHEMA] freeastro_api_key added; migrated existing keys and set system-key opt-ins');
    }

    // ── Per-client report branding ───────────────────────────────────────────
    // Nothing here has a default: an unset field renders as nothing rather than
    // inheriting another client's identity. See services/branding.js.
    for (const col of [
      'report_signature TEXT', 'report_footer TEXT', 'report_invocation TEXT',
      'report_divider TEXT', 'report_font TEXT', 'report_logo_url TEXT',
      'pdf_title TEXT', 'pdf_author TEXT', 'pdf_subject TEXT', 'pdf_producer TEXT',
    ]) {
      await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS ${col}`);
    }
    // Draft system prompt, applied to Test Chat sessions only so a prompt can
    // be tried against real behaviour without changing what customers get.
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS test_system_prompt TEXT`);
    // ── Two prompt strategies, A/B ────────────────────────────────────────────
    // A is the normal custom_prompt. B is a second prompt; while the split is
    // on, each NEW customer is given A or B once and keeps it. Knowledge chunks
    // and quick replies are shared (strategy NULL) unless tagged to one arm, in
    // which case the arm's copy replaces the shared one of the same title.
    await pool.query(`
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS custom_prompt_b        TEXT;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS test_system_prompt_b   TEXT;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS strategy_test_enabled  BOOLEAN NOT NULL DEFAULT FALSE;
      -- Share of NEW customers given strategy B while the test is on (0 to 100). 50 is an even split.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS strategy_b_percent     INTEGER NOT NULL DEFAULT 50;
      -- Title of the quick reply sent as the whole reply to the first message of a chat with no ad welcome, per strategy. Empty means the model answers.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS first_message_block_a  TEXT;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS first_message_block_b  TEXT;
      -- When the split was last switched on: a customer whose conversation began before this is not part of the test.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS strategy_test_started_at TIMESTAMPTZ;
      -- What the bot did to produce a reply: strategy, prompt version, searches, chunks, blocks.
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS trace JSONB;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS prompt_strategy    TEXT;
      ALTER TABLE customers ADD COLUMN IF NOT EXISTS prompt_strategy_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_customers_strategy ON customers (client_id, prompt_strategy);
    `);
    // Named interactive-list menus the bot can send with [[LIST:<id>]].
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS interactive_menus JSONB`);
    // NULL means 'use the platform default'. 0 means reasoning off, which is
    // the right setting for a prompt that already scripts the whole flow.
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS thinking_budget INT`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS report_logo_width  INT NOT NULL DEFAULT 160`);
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS report_logo_height INT NOT NULL DEFAULT 160`);

    // ── Backfill addons that replaced hardcoded gating ───────────────────────
    // match_making and income_summary used to be decided by client ID in code.
    // Grant them to whichever clients already have the horoscope addon so the
    // switch to data-driven entitlement is not a feature removal. Idempotent,
    // and ON CONFLICT DO NOTHING means a later boot cannot re-enable something
    // an admin has since turned off.
    await pool.query(`
      INSERT INTO client_addons (client_id, addon_id, enabled)
      SELECT ca.client_id, a.addon_id, TRUE
        FROM client_addons ca
        CROSS JOIN (VALUES ('match_making'), ('income_summary')) AS a(addon_id)
       WHERE ca.addon_id = 'horoscope_reading' AND ca.enabled = TRUE
      ON CONFLICT (client_id, addon_id) DO NOTHING
    `);

    // ── Quick replies ─────────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quick_replies (
        id         SERIAL PRIMARY KEY,
        client_id  TEXT NOT NULL,
        title      TEXT NOT NULL,
        text       TEXT NOT NULL,
        sort_order INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_quick_replies_client ON quick_replies (client_id, sort_order);
      -- Groups the replies in the mobile picker. Empty means uncategorised.
      ALTER TABLE quick_replies ADD COLUMN IF NOT EXISTS category TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS idx_quick_replies_category ON quick_replies (client_id, category, sort_order);
      -- NULL = shared by both prompt strategies; 'A' or 'B' = that arm only.
      ALTER TABLE quick_replies ADD COLUMN IF NOT EXISTS strategy TEXT;
      CREATE INDEX IF NOT EXISTS idx_quick_replies_strategy ON quick_replies (client_id, strategy);
      -- The WhatsApp Business Account that owns this client's number.
      -- Meta requires it alongside messaging_channel on any
      -- business_messaging conversion. Neither of our tokens can read
      -- it, but it arrives on every inbound webhook, so it is captured
      -- there rather than typed.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS waba_id TEXT;
      -- The dataset Meta attaches to that WABA, which is the only one that
      -- accepts click-to-WhatsApp conversions. Cached after the first
      -- retrieve-or-create so it is not asked for on every sale.
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS wa_dataset_id TEXT;
    `);

    // ── AI Call Answering ─────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS calls (
        id               SERIAL PRIMARY KEY,
        call_sid         TEXT UNIQUE NOT NULL,
        client_id        TEXT NOT NULL,
        caller_phone     TEXT NOT NULL,
        called_phone     TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'in-progress',
        duration_seconds INT,
        transcript       JSONB NOT NULL DEFAULT '[]',
        ai_summary       TEXT,
        started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at         TIMESTAMPTZ,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_calls_client_id  ON calls(client_id);
      CREATE INDEX IF NOT EXISTS idx_calls_created_at ON calls(created_at DESC);
    `);

    // ── Plugin config + customer data ─────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS plugin_configs (
        client_id  TEXT NOT NULL,
        plugin_id  TEXT NOT NULL,
        config     JSONB NOT NULL DEFAULT '{}',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (client_id, plugin_id)
      );
      CREATE TABLE IF NOT EXISTS plugin_customer_data (
        client_id    TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        plugin_id    TEXT NOT NULL,
        data         JSONB NOT NULL DEFAULT '{}',
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (client_id, phone_number, plugin_id)
      );
    `);

    // ── Packages ──────────────────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS packages (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        message_limit    INT NOT NULL,
        per_message_cost NUMERIC(10,6) NOT NULL DEFAULT 0,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Package billing fields on client_configs ──────────────────────────────
    await pool.query(`
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS package_id        TEXT REFERENCES packages(id) DEFAULT NULL;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS bonus_messages    INT NOT NULL DEFAULT 0;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS overage_limit     INT NOT NULL DEFAULT 0;
      ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS per_message_cost  NUMERIC(10,6) NOT NULL DEFAULT 0;
    `);

    // ── Nova Consult (public web chat) ────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS consult_config (
        id            INT PRIMARY KEY DEFAULT 1 CHECK(id = 1),
        system_prompt TEXT,
        max_sessions  INT NOT NULL DEFAULT 10,
        max_messages  INT NOT NULL DEFAULT 50,
        access_code   TEXT,
        updated_at    TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO consult_config (id) VALUES (1) ON CONFLICT DO NOTHING;
      ALTER TABLE consult_config ADD COLUMN IF NOT EXISTS max_messages INT NOT NULL DEFAULT 50;

      CREATE TABLE IF NOT EXISTS consult_sessions (
        id            SERIAL PRIMARY KEY,
        session_token TEXT UNIQUE NOT NULL,
        name          TEXT,
        business_name TEXT,
        business_type TEXT,
        phone         TEXT,
        created_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS consult_messages (
        id         SERIAL PRIMARY KEY,
        session_id INTEGER REFERENCES consult_sessions(id) ON DELETE CASCADE,
        role       TEXT NOT NULL CHECK(role IN ('user','model')),
        text       TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_consult_messages_session ON consult_messages (session_id, created_at);
    `);

    // ── Nova Solutions website — consultation leads ───────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS website_leads (
        id                SERIAL PRIMARY KEY,
        name              TEXT NOT NULL,
        business_name     TEXT,
        email             TEXT NOT NULL,
        phone             TEXT,
        country           TEXT,
        service_interest  TEXT,
        message           TEXT,
        created_at        TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE website_leads ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT false;
    `);

    // ── Owner/admin notification phone ────────────────────────────────────────
    await pool.query(`ALTER TABLE client_configs ADD COLUMN IF NOT EXISTS owner_phone TEXT`);

    // ── Fallback attention flag ───────────────────────────────────────────────
    await pool.query(`ALTER TABLE customers ADD COLUMN IF NOT EXISTS needs_attention BOOLEAN NOT NULL DEFAULT FALSE`);

    // ── Voice clips library ───────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS voice_clips (
        id               SERIAL PRIMARY KEY,
        client_id        TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        trigger_keyword  TEXT NOT NULL,
        audio_url        TEXT NOT NULL,
        created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(client_id, trigger_keyword)
      );
      CREATE INDEX IF NOT EXISTS idx_voice_clips_client ON voice_clips (client_id);
    `);

    // ── Meta CAPI event log ───────────────────────────────────────────────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS meta_capi_log (
        id          SERIAL PRIMARY KEY,
        client_id   TEXT NOT NULL,
        event_name  TEXT NOT NULL,
        phone_last4 TEXT,
        status      TEXT NOT NULL CHECK(status IN ('ok','error')),
        detail      TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_meta_capi_log_client ON meta_capi_log (client_id, created_at DESC);
      -- The event as it was sent, so it can be sent again. Conversions are
      -- currently going to a dataset the spending ad account cannot see;
      -- when that is unblocked there will be weeks of sales to replay, and
      -- nothing to replay them from unless the bodies were kept.
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS payload       JSONB;
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS dataset_id    TEXT;
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS event_id      TEXT;
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS order_id      TEXT;
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS action_source TEXT;
      ALTER TABLE meta_capi_log ADD COLUMN IF NOT EXISTS replayed_at   TIMESTAMPTZ;
      -- 'test' was being written the moment test mode landed, and the old
      -- check refused it, so those rows were lost to a silent catch.
      ALTER TABLE meta_capi_log DROP CONSTRAINT IF EXISTS meta_capi_log_status_check;
      CREATE INDEX IF NOT EXISTS idx_meta_capi_log_replay
        ON meta_capi_log (client_id, dataset_id, created_at DESC);
    `);

    // ── Astro chart cache (dedupe freeastroapi calls by birth params) ─────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS astro_cache (
        birth_hash  TEXT PRIMARY KEY,
        response    JSONB NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // teaser_si: cached AI-written teaser reading (one Gemini call per unique
    // birth chart, reused on every subsequent view of the same chart).
    await pool.query(`ALTER TABLE astro_cache ADD COLUMN IF NOT EXISTS teaser_si TEXT`);

    // ── Match (Ashtakoota compatibility) cache — dedupe freeastroapi calls ────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS match_cache (
        match_hash  TEXT PRIMARY KEY,
        response    JSONB NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Deep match analysis cache (Gemini classification + narrative) ────────
    await pool.query(`
      CREATE TABLE IF NOT EXISTS match_deep_cache (
        match_hash  TEXT PRIMARY KEY,
        response    JSONB NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // ── Self-service report delivery ─────────────────────────────────────────
    // The customer is handed www.puranajothirwedaya.com/r/<delivery_token> at order time.
    // The report only becomes downloadable once an operator presses "Report is
    // ready" in the editor drawer (delivery_released_at). Generated-but-not-
    // released still shows the "come back later" page.
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_token       TEXT`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_kind        TEXT`);
    // The set of report kinds released for this order's link. One order can carry
    // several (a full report + a tarot, say); delivery_kind stays as the legacy
    // single-value mirror of the most recent release.
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_kinds       JSONB NOT NULL DEFAULT '[]'::jsonb`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_released_at TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_phone_gate  BOOLEAN NOT NULL DEFAULT TRUE`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_opened_at   TIMESTAMPTZ`);
    await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_downloads   INT NOT NULL DEFAULT 0`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_delivery_token ON orders (delivery_token) WHERE delivery_token IS NOT NULL`);

    // ── Per-ad bot override ──────────────────────────────────────────────────
    // Some ads need a human from the first reply — a mentorship pitch, say,
    // that the bot's normal flow was never written to sell. Unconfigured ads
    // are untouched: this table only ever narrows, never changes, the default
    // conversation.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ad_rules (
        client_id       TEXT NOT NULL,
        ad_id           TEXT NOT NULL,
        welcome_message TEXT,
        -- 'off_immediately': the bot never answers this customer, not even once.
        -- 'off_after_reply': one reply goes out (the welcome message, or the
        -- bot's own normal first reply if none is set), then the chat goes
        -- manual, same as an operator taking it over by hand.
        -- 'bot_stays_on': the welcome message goes out same as the others,
        -- but the bot keeps answering normally after it — never goes manual.
        off_mode        TEXT NOT NULL DEFAULT 'off_after_reply'
                          CHECK (off_mode IN ('off_immediately','off_after_reply','bot_stays_on')),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (client_id, ad_id)
      );
    `);
    // A table created before 'bot_stays_on' existed still carries the old,
    // narrower CHECK — widen it so existing deployments accept the new mode.
    await pool.query(`ALTER TABLE ad_rules DROP CONSTRAINT IF EXISTS ad_rules_off_mode_check;`);
    await pool.query(`ALTER TABLE ad_rules ADD CONSTRAINT ad_rules_off_mode_check CHECK (off_mode IN ('off_immediately','off_after_reply','bot_stays_on'));`);
    // One more reply is owed to this customer before the bot goes silent, for
    // an 'off_after_reply' ad with no welcome message: the bot's own generated
    // reply counts as the one reply, so the pause has to happen just after it
    // is sent rather than before the bot is asked to answer at all.
    await pool.query(`ALTER TABLE customer_settings ADD COLUMN IF NOT EXISTS ad_off_after_reply BOOLEAN NOT NULL DEFAULT FALSE`);
  } else {
    db.exec(`PRAGMA foreign_keys = ON;`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS customers (
        phone_number TEXT PRIMARY KEY,
        name         TEXT,
        updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS messages (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        phone_number TEXT NOT NULL REFERENCES customers(phone_number) ON DELETE CASCADE,
        message_text TEXT NOT NULL,
        sender_type  TEXT NOT NULL CHECK(sender_type IN ('user','bot')),
        cost_usd     REAL,
        created_at   TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS orders (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id            TEXT UNIQUE NOT NULL,
        phone_number        TEXT NOT NULL REFERENCES customers(phone_number) ON DELETE CASCADE,
        status              TEXT NOT NULL DEFAULT 'pending',
        custom_fields       TEXT,
        created_at          TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // Migrate: add missing columns (existing DBs)
    try { db.exec(`ALTER TABLE messages ADD COLUMN cost_usd REAL`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN media_type TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN media_url TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN wamid TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN delivery_status TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN interactive TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN extracted TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN delivered_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN read_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN error_code INTEGER`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN error_message TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    // NOTE: SQLite cannot DROP columns — horoscope_received and receipt_received are ignored if present
    try { db.exec(`ALTER TABLE orders ADD COLUMN notes TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN ai_summary TEXT`); } catch (_) {}

    // ── Multi-tenant tables (SQLite) ─────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS clients (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        type       TEXT NOT NULL DEFAULT 'astrology',
        active     INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS client_configs (
        client_id                TEXT PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
        phone_number_id          TEXT,
        wa_token_env             TEXT,
        webhook_verify_token     TEXT,
        ai_model                 TEXT NOT NULL DEFAULT 'gemini-2.5-flash',
        system_prompt_mode       TEXT NOT NULL DEFAULT 'builtin',
        custom_prompt            TEXT,
        temperature              REAL NOT NULL DEFAULT 0.70,
        brand_name               TEXT,
        brand_color              TEXT NOT NULL DEFAULT '#075e54',
        logo_url                 TEXT,
        order_id_prefix          TEXT UNIQUE DEFAULT 'ORD',
        product_catalog_enabled  INTEGER NOT NULL DEFAULT 0,
        max_products_in_context  INTEGER NOT NULL DEFAULT 10,
        catalog_search_mode      TEXT NOT NULL DEFAULT 'fts',
        order_flow_enabled       INTEGER NOT NULL DEFAULT 1,
        admin_password_env       TEXT,
        updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS client_products (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        description TEXT,
        price       REAL,
        price_max   REAL,
        currency    TEXT NOT NULL DEFAULT 'LKR',
        category    TEXT,
        subcategory TEXT,
        sku         TEXT,
        image_url   TEXT,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        attributes  TEXT NOT NULL DEFAULT '{}',
        active      INTEGER NOT NULL DEFAULT 1,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS client_attribute_schemas (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id   TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
        field_key   TEXT NOT NULL,
        field_label TEXT NOT NULL,
        field_type  TEXT NOT NULL DEFAULT 'text',
        options     TEXT,
        unit        TEXT,
        filterable  INTEGER NOT NULL DEFAULT 1,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(client_id, field_key)
      );
    `);

    // No auto-seed — clients are created via /onboard.html

    // Add client_id to existing tables
    try { db.exec(`ALTER TABLE customers ADD COLUMN client_id TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE messages  ADD COLUMN client_id TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders    ADD COLUMN client_id TEXT`); } catch (_) {}
    // Local SQLite dev only: adopt pre-tenancy rows under the neutral dev client
    // rather than assigning them to a real tenant.
    db.exec(`UPDATE customers SET client_id='local_dev' WHERE client_id IS NULL`);
    db.exec(`UPDATE messages  SET client_id='local_dev' WHERE client_id IS NULL`);
    db.exec(`UPDATE orders    SET client_id='local_dev' WHERE client_id IS NULL`);
    // Dynamic order fields migration
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN order_fields TEXT NOT NULL DEFAULT '[]'`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN custom_fields TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN contact_number TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN plugin_enabled INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE customers ADD COLUMN last_read_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE customers ADD COLUMN last_customer_message_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE customers ADD COLUMN prompt_strategy TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE customers ADD COLUMN prompt_strategy_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE quick_replies ADD COLUMN strategy TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN ai_enabled INTEGER NOT NULL DEFAULT 1`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN wa_token TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN gemini_api_key TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN use_system_wa_token INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN use_system_gemini_key INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN freeastro_api_key TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN use_system_freeastro_key INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    for (const col of [
      'report_signature TEXT', 'report_footer TEXT', 'report_invocation TEXT',
      'report_divider TEXT', 'report_font TEXT', 'report_logo_url TEXT',
      'pdf_title TEXT', 'pdf_author TEXT', 'pdf_subject TEXT', 'pdf_producer TEXT',
      'test_system_prompt TEXT',
      'custom_prompt_b TEXT', 'test_system_prompt_b TEXT',
      'strategy_test_enabled INTEGER NOT NULL DEFAULT 0',
      'strategy_b_percent INTEGER NOT NULL DEFAULT 50',
      'first_message_block_a TEXT', 'first_message_block_b TEXT',
      'strategy_test_started_at TEXT',
      'interactive_menus TEXT',
      'thinking_budget INTEGER',
      'report_logo_width INTEGER NOT NULL DEFAULT 160',
      'report_logo_height INTEGER NOT NULL DEFAULT 160',
    ]) {
      try { db.exec(`ALTER TABLE client_configs ADD COLUMN ${col}`); } catch (_) {}
    }
    // SQLite cannot DROP columns — old columns (package, birth_date, etc.) remain but are ignored

    // ── Per-chat AI mode (SQLite) ────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS customer_settings (
        phone_number TEXT    NOT NULL,
        client_id    TEXT    NOT NULL,
        ai_enabled   INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (phone_number, client_id)
      );
    `);

    // ── Media library (SQLite) ────────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS client_media (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id   TEXT NOT NULL,
        title       TEXT NOT NULL,
        description TEXT NOT NULL,
        image_url   TEXT NOT NULL,
        sort_order  INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    // ── Horoscope reading data (SQLite) ──────────────────────────────────────
    try { db.exec(`ALTER TABLE orders ADD COLUMN horoscope_data TEXT`); } catch (_) {}
    // ── Tarot reading data (SQLite) ───────────────────────────────────────────
    try { db.exec(`ALTER TABLE orders ADD COLUMN tarot_data TEXT`); } catch (_) {}

    // ── Per-order report-generation cost (SQLite) ────────────────────────────
    try { db.exec(`ALTER TABLE orders ADD COLUMN gen_cost_usd REAL NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN gen_runs TEXT NOT NULL DEFAULT '[]'`); } catch (_) {}

    // ── Self-service report delivery (SQLite) ────────────────────────────────
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_token TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_kind TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_kinds TEXT NOT NULL DEFAULT '[]'`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_released_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_phone_gate INTEGER NOT NULL DEFAULT 1`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_opened_at TEXT`); } catch (_) {}
    try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_downloads INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_delivery_token ON orders (delivery_token) WHERE delivery_token IS NOT NULL`); } catch (_) {}

    // ── Astro chart cache (dedupe freeastroapi calls by birth params) ─────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS astro_cache (
        birth_hash  TEXT PRIMARY KEY,
        response    TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    try { db.exec(`ALTER TABLE astro_cache ADD COLUMN teaser_si TEXT`); } catch (_) {}

    // ── Match (Ashtakoota compatibility) cache (SQLite) ──────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS match_cache (
        match_hash  TEXT PRIMARY KEY,
        response    TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // ── Deep match analysis cache (SQLite) ───────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS match_deep_cache (
        match_hash  TEXT PRIMARY KEY,
        response    TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // ── Voice clips library (SQLite) ─────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS voice_clips (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id       TEXT NOT NULL,
        name            TEXT NOT NULL,
        trigger_keyword TEXT NOT NULL,
        audio_url       TEXT NOT NULL,
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(client_id, trigger_keyword)
      );
    `);

    // ── Quick replies (SQLite) ────────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS quick_replies (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        client_id  TEXT NOT NULL,
        title      TEXT NOT NULL,
        text       TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    try { db.exec(`ALTER TABLE quick_replies ADD COLUMN category TEXT NOT NULL DEFAULT ''`); } catch (_) {}

    // ── Plugin config + customer data (SQLite) ────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_configs (
        client_id  TEXT NOT NULL,
        plugin_id  TEXT NOT NULL,
        config     TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (client_id, plugin_id)
      );
      CREATE TABLE IF NOT EXISTS plugin_customer_data (
        client_id    TEXT NOT NULL,
        phone_number TEXT NOT NULL,
        plugin_id    TEXT NOT NULL,
        data         TEXT NOT NULL DEFAULT '{}',
        updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (client_id, phone_number, plugin_id)
      );
    `);

    // ── Packages (SQLite) ─────────────────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS packages_local (
        id               TEXT PRIMARY KEY,
        name             TEXT NOT NULL,
        message_limit    INTEGER NOT NULL,
        per_message_cost REAL NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    // ── Package billing fields on client_configs (SQLite) ─────────────────────
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN package_id       TEXT DEFAULT NULL`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN bonus_messages   INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN overage_limit    INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
    try { db.exec(`ALTER TABLE client_configs ADD COLUMN per_message_cost REAL NOT NULL DEFAULT 0`); } catch (_) {}

    // ── Per-ad bot override (SQLite) ──────────────────────────────────────────
    db.exec(`
      CREATE TABLE IF NOT EXISTS ad_rules (
        client_id       TEXT NOT NULL,
        ad_id           TEXT NOT NULL,
        welcome_message TEXT,
        off_mode        TEXT NOT NULL DEFAULT 'off_after_reply',
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (client_id, ad_id)
      );
    `);
    try { db.exec(`ALTER TABLE customer_settings ADD COLUMN ad_off_after_reply INTEGER NOT NULL DEFAULT 0`); } catch (_) {}
  }
}

module.exports = { init };
