import pg from "pg";

const { Pool } = pg;

const pool = new Pool({
  host: process.env.DB_HOST || "localhost",
  port: parseInt(process.env.DB_PORT || "5432", 10),
  user: process.env.DB_USER || process.env.POSTGRES_USER || "postgres",
  password: process.env.DB_PASS || process.env.POSTGRES_PASSWORD,
  database: process.env.DB_NAME || process.env.POSTGRES_DB || "jessy",
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

pool.on("error", (err) => {
  console.error("[DB] Pool error:", err.message);
});

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        jid TEXT UNIQUE NOT NULL,
        name TEXT,
        profile JSONB DEFAULT '{}'::jsonb,
        first_seen TIMESTAMPTZ DEFAULT NOW(),
        last_seen TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS messages (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT,
        message_key TEXT,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        message_type TEXT DEFAULT 'text',
        content TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS downloads (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT,
        type TEXT NOT NULL,
        query TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS cv_sessions (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT,
        step INT DEFAULT 0,
        template TEXT DEFAULT 'modern',
        active BOOL DEFAULT TRUE,
        last_prompted_field TEXT,
        started_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );

      CREATE TABLE IF NOT EXISTS cv_data (
        id BIGSERIAL PRIMARY KEY,
        session_id INT REFERENCES cv_sessions(id) ON DELETE CASCADE,
        field_key TEXT NOT NULL,
        field_value TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(session_id, field_key)
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS command_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT,
        command_name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'manual',
        args TEXT,
        status TEXT NOT NULL DEFAULT 'requested',
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ai_interactions (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT,
        provider TEXT,
        model TEXT,
        user_input TEXT,
        raw_output TEXT,
        cleaned_output TEXT,
        action JSONB,
        success BOOL DEFAULT TRUE,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_messages_user_created_at
        ON messages (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_created_at
        ON messages (chat_jid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_downloads_user_created_at
        ON downloads (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_commands_user_created_at
        ON command_logs (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ai_user_created_at
        ON ai_interactions (user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_cv_sessions_active
        ON cv_sessions (user_id, active, started_at DESC);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS download_requests (
        id BIGSERIAL PRIMARY KEY,
        user_id INT REFERENCES users(id) ON DELETE CASCADE,
        chat_jid TEXT NOT NULL,
        request_kind TEXT NOT NULL CHECK (request_kind IN ('mp3', 'mp4')),
        source TEXT NOT NULL DEFAULT 'manual',
        query TEXT,
        target_url TEXT,
        title TEXT,
        status TEXT NOT NULL DEFAULT 'options_shown',
        options JSONB DEFAULT '[]'::jsonb,
        selected_option JSONB,
        prepared_file_path TEXT,
        prepared_file_name TEXT,
        exact_size_bytes BIGINT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_download_requests_chat_status
        ON download_requests (chat_jid, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_download_requests_user_status
        ON download_requests (user_id, status, created_at DESC);
    `,
  },
];

async function withClient(fn) {
  const client = await pool.connect();
  try {
    return await fn(client);
  } finally {
    client.release();
  }
}

function safeJson(value) {
  if (!value || typeof value !== "object") return {};
  return value;
}

function queryTimestamp() {
  return new Date();
}

export async function runMigrations() {
  try {
    await withClient(async (client) => {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_versions (
          version INT PRIMARY KEY,
          applied_at TIMESTAMPTZ DEFAULT NOW()
        )
      `);

      for (const migration of MIGRATIONS) {
        const { rows } = await client.query(
          "SELECT 1 FROM schema_versions WHERE version = $1",
          [migration.version]
        );
        if (rows.length) continue;

        await client.query("BEGIN");
        try {
          await client.query(migration.sql);
          await client.query(
            "INSERT INTO schema_versions (version) VALUES ($1)",
            [migration.version]
          );
          await client.query("COMMIT");
          console.log(`[DB] Migration v${migration.version} applied`);
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }
      }
    });
    console.log("[DB] Migrations OK");
  } catch (err) {
    console.error("[DB] Migrations failed:", err.message);
  }
}

export async function upsertUser(jid, name = null, profile = {}) {
  if (!jid) return null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (jid, name, profile, first_seen, last_seen)
       VALUES ($1, $2, $3::jsonb, NOW(), NOW())
       ON CONFLICT (jid) DO UPDATE
         SET last_seen = NOW(),
             name = COALESCE($2, users.name),
             profile = users.profile || EXCLUDED.profile
       RETURNING id`,
      [jid, name, JSON.stringify(safeJson(profile))]
    );
    return rows[0]?.id ?? null;
  } catch (err) {
    console.error("[DB] upsertUser:", err.message);
    return null;
  }
}

export async function logMessage(userId, direction, content, options = {}) {
  if (!userId) return;
  const {
    chatJid = null,
    messageKey = null,
    messageType = "text",
    metadata = {},
  } = options;

  try {
    await pool.query(
      `INSERT INTO messages (
         user_id, chat_jid, message_key, direction, message_type, content, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        userId,
        chatJid,
        messageKey,
        direction,
        messageType,
        (content || "").slice(0, 12000),
        JSON.stringify(safeJson(metadata)),
      ]
    );
  } catch (err) {
    console.error("[DB] logMessage:", err.message);
  }
}

export async function logDownload(userId, type, query, options = {}) {
  if (!userId) return;
  try {
    await pool.query(
      `INSERT INTO downloads (user_id, chat_jid, type, query, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        userId,
        options.chatJid || null,
        type,
        (query || "").slice(0, 1000),
        JSON.stringify(safeJson(options.metadata)),
      ]
    );
  } catch (err) {
    console.error("[DB] logDownload:", err.message);
  }
}

export async function logCommand(userId, commandName, options = {}) {
  if (!userId || !commandName) return;
  const {
    chatJid = null,
    source = "manual",
    args = "",
    status = "requested",
    metadata = {},
  } = options;

  try {
    await pool.query(
      `INSERT INTO command_logs (
         user_id, chat_jid, command_name, source, args, status, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        userId,
        chatJid,
        commandName,
        source,
        (args || "").slice(0, 2000),
        status,
        JSON.stringify(safeJson(metadata)),
      ]
    );
  } catch (err) {
    console.error("[DB] logCommand:", err.message);
  }
}

export async function logAiInteraction(userId, data = {}) {
  if (!userId) return;
  try {
    await pool.query(
      `INSERT INTO ai_interactions (
         user_id, chat_jid, provider, model, user_input, raw_output, cleaned_output,
         action, success, metadata
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb)`,
      [
        userId,
        data.chatJid || null,
        data.provider || null,
        data.model || null,
        (data.userInput || "").slice(0, 12000),
        (data.rawOutput || "").slice(0, 12000),
        (data.cleanedOutput || "").slice(0, 12000),
        JSON.stringify(data.action || null),
        data.success !== false,
        JSON.stringify(safeJson(data.metadata)),
      ]
    );
  } catch (err) {
    console.error("[DB] logAiInteraction:", err.message);
  }
}

export async function getActiveCvSession(userId, chatJid = null) {
  if (!userId) return null;
  try {
    const { rows } = await pool.query(
      `SELECT *
       FROM cv_sessions
       WHERE user_id = $1
         AND active = TRUE
         AND ($2::text IS NULL OR chat_jid = $2)
       ORDER BY started_at DESC
       LIMIT 1`,
      [userId, chatJid]
    );
    return rows[0] || null;
  } catch (err) {
    console.error("[DB] getActiveCvSession:", err.message);
    return null;
  }
}

export async function createCvSession(userId, chatJid = null, template = "modern") {
  try {
    const { rows } = await pool.query(
      `INSERT INTO cv_sessions (user_id, chat_jid, template)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [userId, chatJid, template]
    );
    return rows[0]?.id ?? null;
  } catch (err) {
    console.error("[DB] createCvSession:", err.message);
    return null;
  }
}

export async function updateCvSession(sessionId, fields = {}) {
  if (!sessionId) return;

  const mappings = [
    ["step", fields.step],
    ["template", fields.template],
    ["active", fields.active],
    ["last_prompted_field", fields.lastPromptedField],
    ["finished_at", fields.finishedAt],
  ];

  const sets = [];
  const values = [];
  let index = 1;

  for (const [column, value] of mappings) {
    if (value === undefined) continue;
    sets.push(`${column} = $${index++}`);
    values.push(value);
  }

  if (!sets.length) return;

  sets.push("updated_at = NOW()");
  values.push(sessionId);

  try {
    await pool.query(
      `UPDATE cv_sessions
       SET ${sets.join(", ")}
       WHERE id = $${index}`,
      values
    );
  } catch (err) {
    console.error("[DB] updateCvSession:", err.message);
  }
}

export async function closeCvSession(sessionId) {
  await updateCvSession(sessionId, {
    active: false,
    finishedAt: queryTimestamp(),
  });
}

export async function upsertCvField(sessionId, key, value) {
  if (!sessionId || !key) return;
  try {
    await pool.query(
      `INSERT INTO cv_data (session_id, field_key, field_value)
       VALUES ($1, $2, $3)
       ON CONFLICT (session_id, field_key)
       DO UPDATE SET field_value = EXCLUDED.field_value, updated_at = NOW()`,
      [sessionId, key, value]
    );
  } catch (err) {
    console.error("[DB] upsertCvField:", err.message);
  }
}

export async function getCvData(sessionId) {
  if (!sessionId) return {};
  try {
    const { rows } = await pool.query(
      `SELECT field_key, field_value
       FROM cv_data
       WHERE session_id = $1`,
      [sessionId]
    );
    return rows.reduce((acc, row) => {
      acc[row.field_key] = row.field_value;
      return acc;
    }, {});
  } catch (err) {
    console.error("[DB] getCvData:", err.message);
    return {};
  }
}

export async function createDownloadRequest(userId, data = {}) {
  if (!userId || !data.chatJid || !data.requestKind) return null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO download_requests (
         user_id, chat_jid, request_kind, source, query, target_url, title, status, options,
         selected_option, prepared_file_path, prepared_file_name, exact_size_bytes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13)
       RETURNING *`,
      [
        userId,
        data.chatJid,
        data.requestKind,
        data.source || "manual",
        data.query || null,
        data.targetUrl || null,
        data.title || null,
        data.status || "options_shown",
        JSON.stringify(Array.isArray(data.options) ? data.options : []),
        JSON.stringify(data.selectedOption || null),
        data.preparedFilePath || null,
        data.preparedFileName || null,
        data.exactSizeBytes || null,
      ]
    );
    return rows[0] || null;
  } catch (err) {
    console.error("[DB] createDownloadRequest:", err.message);
    return null;
  }
}

export async function getPendingDownloadRequest(userId, chatJid) {
  if (!userId || !chatJid) return null;
  try {
    const { rows } = await pool.query(
      `SELECT *
       FROM download_requests
       WHERE user_id = $1
         AND chat_jid = $2
         AND status IN ('awaiting_media_choice', 'options_shown', 'ready_to_send')
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId, chatJid]
    );
    return rows[0] || null;
  } catch (err) {
    console.error("[DB] getPendingDownloadRequest:", err.message);
    return null;
  }
}

export async function updateDownloadRequest(requestId, fields = {}) {
  if (!requestId) return null;
  const mappings = [
    ["status", fields.status],
    ["selected_option", fields.selectedOption ? JSON.stringify(fields.selectedOption) : fields.selectedOption],
    ["prepared_file_path", fields.preparedFilePath],
    ["prepared_file_name", fields.preparedFileName],
    ["exact_size_bytes", fields.exactSizeBytes],
    ["options", Array.isArray(fields.options) ? JSON.stringify(fields.options) : fields.options],
    ["target_url", fields.targetUrl],
    ["title", fields.title],
  ];

  const sets = [];
  const values = [];
  let index = 1;
  for (const [column, value] of mappings) {
    if (value === undefined) continue;
    sets.push(`${column} = $${index++}${column === "selected_option" || column === "options" ? "::jsonb" : ""}`);
    values.push(value);
  }
  if (!sets.length) return null;

  sets.push("updated_at = NOW()");
  values.push(requestId);

  try {
    const { rows } = await pool.query(
      `UPDATE download_requests
       SET ${sets.join(", ")}
       WHERE id = $${index}
       RETURNING *`,
      values
    );
    return rows[0] || null;
  } catch (err) {
    console.error("[DB] updateDownloadRequest:", err.message);
    return null;
  }
}

export async function closeDownloadRequest(requestId, status = "cancelled") {
  return updateDownloadRequest(requestId, { status });
}

export async function getStats() {
  try {
    const [users, messages, downloads, commands, activeToday, cvActive, aiToday, pendingRequests] = await Promise.all([
      pool.query("SELECT COUNT(*) FROM users"),
      pool.query("SELECT COUNT(*) FROM messages"),
      pool.query("SELECT COUNT(*) FROM downloads"),
      pool.query("SELECT COUNT(*) FROM command_logs"),
      pool.query("SELECT COUNT(*) FROM users WHERE last_seen > NOW() - INTERVAL '24 hours'"),
      pool.query("SELECT COUNT(*) FROM cv_sessions WHERE active = TRUE"),
      pool.query("SELECT COUNT(*) FROM ai_interactions WHERE created_at > NOW() - INTERVAL '24 hours'"),
      pool.query("SELECT COUNT(*) FROM download_requests WHERE status IN ('awaiting_media_choice', 'options_shown', 'ready_to_send')"),
    ]);

    return {
      users: parseInt(users.rows[0].count, 10),
      messages: parseInt(messages.rows[0].count, 10),
      downloads: parseInt(downloads.rows[0].count, 10),
      commands: parseInt(commands.rows[0].count, 10),
      activeToday: parseInt(activeToday.rows[0].count, 10),
      activeCvSessions: parseInt(cvActive.rows[0].count, 10),
      aiToday: parseInt(aiToday.rows[0].count, 10),
      pendingDownloads: parseInt(pendingRequests.rows[0].count, 10),
    };
  } catch (err) {
    console.error("[DB] getStats:", err.message);
    return {
      users: 0,
      messages: 0,
      downloads: 0,
      commands: 0,
      activeToday: 0,
      activeCvSessions: 0,
      aiToday: 0,
      pendingDownloads: 0,
    };
  }
}

export async function getRecentUsers(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT jid, name, first_seen, last_seen
       FROM users
       ORDER BY last_seen DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentUsers:", err.message);
    return [];
  }
}

export async function getRecentDownloads(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT d.type, d.query, d.created_at, u.jid
       FROM downloads d
       JOIN users u ON u.id = d.user_id
       ORDER BY d.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentDownloads:", err.message);
    return [];
  }
}

export async function getRecentCommands(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT c.command_name, c.source, c.status, c.args, c.created_at, u.jid
       FROM command_logs c
       JOIN users u ON u.id = c.user_id
       ORDER BY c.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentCommands:", err.message);
    return [];
  }
}

export async function getRecentAiInteractions(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT a.provider, a.model, a.success, a.cleaned_output, a.created_at, u.jid
       FROM ai_interactions a
       JOIN users u ON u.id = a.user_id
       ORDER BY a.created_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentAiInteractions:", err.message);
    return [];
  }
}

export async function getActiveCvSessions(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT c.id, c.chat_jid, c.step, c.template, c.started_at, c.last_prompted_field, u.jid
       FROM cv_sessions c
       JOIN users u ON u.id = c.user_id
       WHERE c.active = TRUE
       ORDER BY c.started_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getActiveCvSessions:", err.message);
    return [];
  }
}

export async function getPendingDownloadRequests(limit = 10) {
  try {
    const { rows } = await pool.query(
      `SELECT d.id, d.request_kind, d.title, d.status, d.exact_size_bytes, d.chat_jid, d.updated_at, u.jid
       FROM download_requests d
       JOIN users u ON u.id = d.user_id
       WHERE d.status IN ('awaiting_media_choice', 'options_shown', 'ready_to_send')
       ORDER BY d.updated_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getPendingDownloadRequests:", err.message);
    return [];
  }
}

export async function getRecentConversations(limit = 12) {
  try {
    const { rows } = await pool.query(
      `WITH ranked AS (
         SELECT
           m.chat_jid,
           m.content,
           m.direction,
           m.created_at,
           ROW_NUMBER() OVER (PARTITION BY m.chat_jid ORDER BY m.created_at DESC) AS rn
         FROM messages m
         WHERE m.chat_jid IS NOT NULL
       ),
       counts AS (
         SELECT
           chat_jid,
           COUNT(*) AS total_messages,
           MAX(created_at) AS last_message_at
         FROM messages
         WHERE chat_jid IS NOT NULL
         GROUP BY chat_jid
       )
       SELECT
         r.chat_jid,
         COALESCE(u.name, r.chat_jid) AS title,
         r.content AS last_message,
         r.direction AS last_direction,
         c.total_messages,
         c.last_message_at
       FROM ranked r
       JOIN counts c ON c.chat_jid = r.chat_jid
       LEFT JOIN users u ON u.jid = r.chat_jid
       WHERE r.rn = 1
       ORDER BY c.last_message_at DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentConversations:", err.message);
    return [];
  }
}

export async function getRecentContacts(limit = 12) {
  try {
    const { rows } = await pool.query(
      `SELECT
         u.jid,
         u.name,
         u.last_seen,
         COUNT(m.id) AS total_messages
       FROM users u
       LEFT JOIN messages m ON m.user_id = u.id
       GROUP BY u.id, u.jid, u.name, u.last_seen
       ORDER BY u.last_seen DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  } catch (err) {
    console.error("[DB] getRecentContacts:", err.message);
    return [];
  }
}

export async function getDashboardData() {
  const [
    stats,
    recentUsers,
    recentDownloads,
    recentCommands,
    recentAi,
    activeCvSessions,
    conversations,
    contacts,
    pendingDownloadRequests,
  ] = await Promise.all([
    getStats(),
    getRecentUsers(8),
    getRecentDownloads(8),
    getRecentCommands(8),
    getRecentAiInteractions(8),
    getActiveCvSessions(8),
    getRecentConversations(12),
    getRecentContacts(12),
    getPendingDownloadRequests(8),
  ]);

  return {
    stats,
    recentUsers,
    recentDownloads,
    recentCommands,
    recentAi,
    activeCvSessions,
    conversations,
    contacts,
    pendingDownloadRequests,
  };
}

export async function pingDatabase() {
  try {
    await pool.query("SELECT 1");
    return true;
  } catch (err) {
    console.error("[DB] pingDatabase:", err.message);
    return false;
  }
}

export { pool };
