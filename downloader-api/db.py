import os
import threading

try:
    import psycopg2
    from psycopg2 import pool as pg_pool
    from psycopg2.extras import Json, RealDictCursor

    HAS_PSYCOPG2 = True
except ImportError:
    HAS_PSYCOPG2 = False
    print("[DB] psycopg2 not installed - persistence disabled")


DB_CONFIG = {
    "host": os.getenv("DB_HOST", "localhost"),
    "port": int(os.getenv("DB_PORT", "5432")),
    "user": os.getenv("DB_USER", os.getenv("POSTGRES_USER", "postgres")),
    "password": os.getenv("DB_PASS", os.getenv("POSTGRES_PASSWORD", "")),
    "dbname": os.getenv("DB_NAME", os.getenv("POSTGRES_DB", "jessy")),
}

_pool = None
_pool_lock = threading.Lock()


SHARED_MIGRATIONS = [
    (
        1,
        """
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
        """,
    ),
    (
        2,
        """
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
        """,
    ),
    (
        3,
        """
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
        """,
    ),
]

API_MIGRATIONS = [
    (
        100,
        """
        CREATE TABLE IF NOT EXISTS api_requests (
            id BIGSERIAL PRIMARY KEY,
            endpoint TEXT NOT NULL,
            method TEXT NOT NULL,
            status_code INT,
            duration_ms INT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_api_requests_created_at
            ON api_requests (created_at DESC);
        """,
    ),
]


def _get_pool():
    global _pool
    if not HAS_PSYCOPG2:
        return None

    if _pool is None:
        with _pool_lock:
            if _pool is None:
                try:
                    _pool = pg_pool.ThreadedConnectionPool(1, 10, **DB_CONFIG)
                except Exception as exc:
                    print(f"[DB] Pool creation error: {exc}")
    return _pool


def _get_conn():
    pool = _get_pool()
    if pool is None:
        return None
    try:
        return pool.getconn()
    except Exception as exc:
        print(f"[DB] Connection error: {exc}")
        return None


def _put_conn(conn):
    pool = _get_pool()
    if pool and conn:
        try:
            pool.putconn(conn)
        except Exception:
            pass


def run_migrations():
    conn = _get_conn()
    if conn is None:
        return

    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS schema_versions (
                    version INT PRIMARY KEY,
                    applied_at TIMESTAMPTZ DEFAULT NOW()
                )
                """
            )

            for version, sql in [*SHARED_MIGRATIONS, *API_MIGRATIONS]:
                cur.execute("SELECT 1 FROM schema_versions WHERE version = %s", (version,))
                if cur.fetchone():
                    continue
                cur.execute(sql)
                cur.execute("INSERT INTO schema_versions (version) VALUES (%s)", (version,))
                print(f"[DB] Migration v{version} applied")

            conn.commit()
        print("[DB] Migrations OK")
    except Exception as exc:
        conn.rollback()
        print(f"[DB] Migration error: {exc}")
    finally:
        _put_conn(conn)


def log_request(endpoint: str, method: str, status_code: int, duration_ms: float):
    conn = _get_conn()
    if conn is None:
        return

    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO api_requests (endpoint, method, status_code, duration_ms)
                VALUES (%s, %s, %s, %s)
                """,
                (endpoint, method, status_code, int(duration_ms)),
            )
            conn.commit()
    except Exception as exc:
        conn.rollback()
        print(f"[DB] log_request error: {exc}")
    finally:
        _put_conn(conn)


def _fetch_all(query: str, params=()):
    conn = _get_conn()
    if conn is None:
        return []

    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(query, params)
            return cur.fetchall()
    except Exception as exc:
        print(f"[DB] fetch_all error: {exc}")
        return []
    finally:
        _put_conn(conn)


def _fetch_one(query: str, params=()):
    conn = _get_conn()
    if conn is None:
        return {}

    try:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(query, params)
            row = cur.fetchone()
            return dict(row) if row else {}
    except Exception as exc:
        print(f"[DB] fetch_one error: {exc}")
        return {}
    finally:
        _put_conn(conn)


def get_bot_stats():
    return _fetch_one(
        """
        SELECT
            (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM messages) AS messages,
            (SELECT COUNT(*) FROM downloads) AS downloads,
            (SELECT COUNT(*) FROM command_logs) AS commands,
            (SELECT COUNT(*) FROM users WHERE last_seen > NOW() - INTERVAL '24 hours') AS active_today,
            (SELECT COUNT(*) FROM messages WHERE created_at > NOW() - INTERVAL '24 hours') AS messages_today,
            (SELECT COUNT(*) FROM cv_sessions WHERE active = TRUE) AS active_cv_sessions,
            (SELECT COUNT(*) FROM ai_interactions WHERE created_at > NOW() - INTERVAL '24 hours') AS ai_today,
            (
                SELECT COUNT(*)
                FROM download_requests
                WHERE status IN ('awaiting_media_choice', 'options_shown', 'ready_to_send')
            ) AS pending_downloads,
            (SELECT COUNT(*) FROM api_requests) AS api_total,
            (SELECT COUNT(*) FROM api_requests WHERE created_at > NOW() - INTERVAL '24 hours') AS api_today,
            (
                SELECT COALESCE(ROUND(AVG(duration_ms)::numeric, 1), 0)
                FROM api_requests
                WHERE created_at > NOW() - INTERVAL '1 hour'
            ) AS avg_ms
        """
    )


def get_recent_users(limit: int = 10):
    return _fetch_all(
        """
        SELECT jid, name, first_seen, last_seen
        FROM users
        ORDER BY last_seen DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_recent_downloads(limit: int = 10):
    return _fetch_all(
        """
        SELECT d.type, d.query, d.created_at, u.jid
        FROM downloads d
        JOIN users u ON u.id = d.user_id
        ORDER BY d.created_at DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_recent_commands(limit: int = 10):
    return _fetch_all(
        """
        SELECT c.command_name, c.source, c.status, c.args, c.created_at, u.jid
        FROM command_logs c
        JOIN users u ON u.id = c.user_id
        ORDER BY c.created_at DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_recent_ai(limit: int = 10):
    return _fetch_all(
        """
        SELECT a.provider, a.model, a.success, a.cleaned_output, a.created_at, u.jid
        FROM ai_interactions a
        JOIN users u ON u.id = a.user_id
        ORDER BY a.created_at DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_active_cv_sessions(limit: int = 10):
    return _fetch_all(
        """
        SELECT c.id, c.chat_jid, c.step, c.template, c.last_prompted_field, c.started_at, u.jid
        FROM cv_sessions c
        JOIN users u ON u.id = c.user_id
        WHERE c.active = TRUE
        ORDER BY c.started_at DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_recent_conversations(limit: int = 12):
    return _fetch_all(
        """
        WITH ranked AS (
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
        LIMIT %s
        """,
        (limit,),
    )


def get_recent_contacts(limit: int = 12):
    return _fetch_all(
        """
        SELECT
            u.jid,
            u.name,
            u.last_seen,
            COUNT(m.id) AS total_messages
        FROM users u
        LEFT JOIN messages m ON m.user_id = u.id
        GROUP BY u.id, u.jid, u.name, u.last_seen
        ORDER BY u.last_seen DESC
        LIMIT %s
        """,
        (limit,),
    )


def get_pending_download_requests(limit: int = 10):
    return _fetch_all(
        """
        SELECT
            d.id,
            d.request_kind,
            d.title,
            d.status,
            d.exact_size_bytes,
            d.chat_jid,
            d.updated_at,
            u.jid
        FROM download_requests d
        JOIN users u ON u.id = d.user_id
        WHERE d.status IN ('awaiting_media_choice', 'options_shown', 'ready_to_send')
        ORDER BY d.updated_at DESC
        LIMIT %s
        """,
        (limit,),
    )


def ping_database() -> bool:
    conn = _get_conn()
    if conn is None:
        return False
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT 1")
            cur.fetchone()
        return True
    except Exception as exc:
        print(f"[DB] ping error: {exc}")
        return False
    finally:
        _put_conn(conn)


def get_dashboard_data():
    return {
        "stats": get_bot_stats(),
        "recent_users": get_recent_users(8),
        "recent_downloads": get_recent_downloads(8),
        "recent_commands": get_recent_commands(8),
        "recent_ai": get_recent_ai(8),
        "active_cv_sessions": get_active_cv_sessions(8),
        "conversations": get_recent_conversations(12),
        "contacts": get_recent_contacts(12),
        "pending_download_requests": get_pending_download_requests(8),
        "db_ok": ping_database(),
    }
