use crate::models::{
    CallRecord, ChatMessage, ChatSummary, META_AI_BOT_JID, META_AI_JID, MessageReaction,
    SavedSticker, StatusItem,
    fallback_name_from_jid, format_phone_from_jid, hue_from_jid, is_channel_jid, is_fallback_name,
};
use crate::vault::{DbKey, apply_key};
use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

/// Strip any device suffix (`:12`) before `@` so JIDs match consistently across contacts and chats.
/// Status of the last message of a chat when this account sent it, for the ticks in the list.
const LAST_STATUS_SQL: &str = "(SELECT CASE WHEN m.from_me = 1 AND m.kind NOT IN ('system', 'call') AND m.revoked = 0
        THEN m.receipt_status END
    FROM messages m WHERE m.chat_jid = chats.jid ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1)";

/// The author's chat: under their number when it is known, or else as the status names them.
const STATUS_CHAT_SQL: &str = "COALESCE(
        (SELECT pn FROM lid_pn_map WHERE lid = s.author_jid AND pn != ''),
        (SELECT jid FROM contacts WHERE lid = s.author_jid AND jid LIKE '%@s.whatsapp.net' LIMIT 1),
        s.author_jid)";

fn chat_row_sql() -> String {
    format!(
        "SELECT jid, name, last_message, timestamp, unread, is_group, pinned, muted, archived, avatar_url, favorite, blocked, pinned_message_id, {LAST_STATUS_SQL} FROM chats WHERE jid = ?1"
    )
}

fn normalize_jid(jid: &str) -> String {
    let trimmed = jid.trim();
    if let Some((user, domain)) = trimmed.split_once('@') {
        let base_user = user.split(':').next().unwrap_or(user);
        format!("{base_user}@{domain}")
    } else {
        trimmed.to_string()
    }
}

fn normalize_lid_jid(raw: &str) -> Option<String> {
    let user = raw
        .trim()
        .split('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim();
    if user.is_empty() {
        None
    } else {
        Some(format!("{user}@lid"))
    }
}

fn normalize_pn_jid(raw: &str) -> Option<String> {
    let user = raw
        .trim()
        .split('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim();
    if user.is_empty() {
        None
    } else {
        Some(format!("{user}@s.whatsapp.net"))
    }
}

fn contact_source_rank(source: &str) -> u8 {
    match source {
        "book" => 3,
        "business" => 2,
        "username" => 1,
        _ => 0,
    }
}

fn normalize_at_username(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let handle = trimmed.trim_start_matches('@').trim();
    if handle.is_empty() {
        None
    } else {
        Some(format!("@{handle}"))
    }
}

/// WhatsApp shows a status for 24 hours.
pub const STATUS_TTL_SECS: i64 = 24 * 60 * 60;
/// An image status below this size is only the preview that travels with the message.
const STATUS_THUMB_LEN: i64 = 24_000;

pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The newest message of a chat, as needed to address it on the phone.
pub struct LastMessage {
    pub id: String,
    pub sender_jid: String,
    pub from_me: bool,
    pub timestamp: i64,
}

pub struct DataStore {
    conn: Mutex<Connection>,
    /// Read-only connection, so the UI never waits for a history import holding `conn`.
    /// `None` for in-memory databases, which cannot be shared between connections.
    reader: Option<Mutex<Connection>>,
    /// Mirror of `session_invalidated`, readable on the UI thread without a database lock.
    session_invalidated: AtomicBool,
    path: PathBuf,
}

impl DataStore {
    #[cfg(test)]
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_key(path, None)
    }

    pub fn open_with_key(path: impl AsRef<Path>, key: Option<&DbKey>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("failed to create directory {}", parent.display()))?;
        }
        let conn = Connection::open(&path)
            .with_context(|| format!("failed to open SQLite database {}", path.display()))?;
        apply_key(&conn, key)?;

        conn.execute_batch(
            r#"
            PRAGMA journal_mode = WAL;
            PRAGMA secure_delete = ON;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS chats (
                jid TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                last_message TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                unread INTEGER NOT NULL DEFAULT 0,
                is_group INTEGER NOT NULL DEFAULT 0,
                pinned INTEGER NOT NULL DEFAULT 0,
                muted INTEGER NOT NULL DEFAULT 0,
                archived INTEGER NOT NULL DEFAULT 0,
                avatar_url TEXT,
                anchor_msg_id TEXT,
                anchor_from_me INTEGER NOT NULL DEFAULT 0,
                anchor_ts INTEGER NOT NULL DEFAULT 0,
                favorite INTEGER NOT NULL DEFAULT 0,
                blocked INTEGER NOT NULL DEFAULT 0,
                pinned_message_id TEXT
            );

            CREATE TABLE IF NOT EXISTS contacts (
                jid TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                lid TEXT,
                avatar_url TEXT,
                source TEXT NOT NULL DEFAULT 'push',
                username TEXT
            );

            CREATE INDEX IF NOT EXISTS idx_contacts_lid
                ON contacts (lid);

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT NOT NULL,
                chat_jid TEXT NOT NULL,
                sender_jid TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                from_me INTEGER NOT NULL DEFAULT 0,
                timestamp INTEGER NOT NULL,
                kind TEXT NOT NULL,
                text TEXT,
                media_data_url TEXT,
                audio_data_url TEXT,
                mime TEXT,
                file_name TEXT,
                starred INTEGER NOT NULL DEFAULT 0,
                raw_proto BLOB,
                buttons_json TEXT,
                quoted_id TEXT,
                quoted_sender TEXT,
                quoted_text TEXT,
                receipt_status TEXT NOT NULL DEFAULT 'sent',
                edited INTEGER NOT NULL DEFAULT 0,
                revoked INTEGER NOT NULL DEFAULT 0,
                forwarded INTEGER NOT NULL DEFAULT 0,
                mentions_json TEXT,
                link_title TEXT,
                link_description TEXT,
                link_url TEXT,
                PRIMARY KEY (chat_jid, id)
            );

            CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
                ON messages (chat_jid, timestamp ASC);

            CREATE INDEX IF NOT EXISTS idx_messages_starred
                ON messages (starred, timestamp DESC);

            CREATE TABLE IF NOT EXISTS message_reactions (
                chat_jid TEXT NOT NULL,
                message_id TEXT NOT NULL,
                sender_jid TEXT NOT NULL,
                sender_name TEXT NOT NULL,
                from_me INTEGER NOT NULL DEFAULT 0,
                emoji TEXT NOT NULL,
                timestamp INTEGER NOT NULL,
                PRIMARY KEY (chat_jid, message_id, sender_jid)
            );

            CREATE INDEX IF NOT EXISTS idx_message_reactions_msg
                ON message_reactions (chat_jid, message_id);

            CREATE TABLE IF NOT EXISTS statuses (
                id TEXT PRIMARY KEY,
                author_jid TEXT NOT NULL,
                author_name TEXT NOT NULL,
                author_avatar_url TEXT,
                timestamp INTEGER NOT NULL,
                kind TEXT NOT NULL,
                text TEXT,
                media_data_url TEXT,
                background_hex TEXT,
                viewed INTEGER NOT NULL DEFAULT 0,
                raw_proto BLOB,
                muted INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_statuses_ts
                ON statuses (timestamp DESC);

            -- Statuses seen on any device, kept apart because the notice can arrive before
            -- (or while downloading) the status itself.
            CREATE TABLE IF NOT EXISTS status_views (
                id TEXT PRIMARY KEY,
                seen_at INTEGER NOT NULL
            );

            -- Statuses their author deleted: the notice can also arrive before the status.
            CREATE TABLE IF NOT EXISTS deleted_statuses (
                id TEXT NOT NULL,
                author_jid TEXT NOT NULL,
                deleted_at INTEGER NOT NULL,
                PRIMARY KEY (id, author_jid)
            );

            CREATE TABLE IF NOT EXISTS muted_status_authors (
                jid TEXT PRIMARY KEY
            );

            -- Newest change applied per synced setting, so replays never undo later ones.
            CREATE TABLE IF NOT EXISTS sync_marks (
                key TEXT PRIMARY KEY,
                ts INTEGER NOT NULL
            );

            -- Favorite stickers announced by the phone whose file is still to be downloaded.
            CREATE TABLE IF NOT EXISTS pending_stickers (
                id TEXT PRIMARY KEY,
                raw_proto BLOB NOT NULL,
                saved_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS saved_stickers (
                id TEXT PRIMARY KEY,
                media_data_url TEXT NOT NULL,
                audio_data_url TEXT,
                is_animated INTEGER NOT NULL DEFAULT 0,
                raw_proto BLOB,
                saved_at INTEGER NOT NULL
            );

            -- HD copy of a photo or video. The message keeps its normal file as a fallback.
            CREATE TABLE IF NOT EXISTS hd_media (
                parent_id TEXT PRIMARY KEY,
                child_id TEXT NOT NULL,
                raw_proto BLOB NOT NULL
            );

            CREATE TRIGGER IF NOT EXISTS hd_media_deleted AFTER DELETE ON messages
            BEGIN DELETE FROM hd_media WHERE parent_id = OLD.id
                AND NOT EXISTS (SELECT 1 FROM messages WHERE id = OLD.id); END;

            CREATE TRIGGER IF NOT EXISTS hd_media_revoked AFTER UPDATE OF revoked ON messages
            WHEN NEW.revoked = 1
            BEGIN DELETE FROM hd_media WHERE parent_id = NEW.id; END;

            CREATE TABLE IF NOT EXISTS link_previews (
                url TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                fetched_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS lid_pn_map (
                lid TEXT PRIMARY KEY,
                pn TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS calls (
                id TEXT PRIMARY KEY,
                peer_jid TEXT NOT NULL,
                peer_name TEXT NOT NULL,
                is_video INTEGER NOT NULL DEFAULT 0,
                is_outgoing INTEGER NOT NULL DEFAULT 0,
                outcome TEXT NOT NULL DEFAULT 'missed',
                timestamp INTEGER NOT NULL,
                duration_secs INTEGER NOT NULL DEFAULT 0
            );

            CREATE INDEX IF NOT EXISTS idx_calls_ts
                ON calls (timestamp DESC);
            "#,
        )
        .context("failed to initialize GlassApp SQLite schema")?;

        // Safe migrations for existing databases.
        let migrations = [
            ("ALTER TABLE chats ADD COLUMN avatar_url TEXT", "chats.avatar_url"),
            ("ALTER TABLE messages ADD COLUMN raw_proto BLOB", "messages.raw_proto"),
            (
                "ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
                "chats.archived",
            ),
            ("ALTER TABLE messages ADD COLUMN buttons_json TEXT", "messages.buttons_json"),
            ("ALTER TABLE messages ADD COLUMN quoted_id TEXT", "messages.quoted_id"),
            (
                "ALTER TABLE messages ADD COLUMN quoted_sender TEXT",
                "messages.quoted_sender",
            ),
            (
                "ALTER TABLE messages ADD COLUMN quoted_text TEXT",
                "messages.quoted_text",
            ),
            (
                "ALTER TABLE statuses ADD COLUMN author_avatar_url TEXT",
                "statuses.author_avatar_url",
            ),
            ("ALTER TABLE statuses ADD COLUMN raw_proto BLOB", "statuses.raw_proto"),
            (
                "ALTER TABLE statuses ADD COLUMN muted INTEGER NOT NULL DEFAULT 0",
                "statuses.muted",
            ),
            (
                "ALTER TABLE chats ADD COLUMN anchor_msg_id TEXT",
                "chats.anchor_msg_id",
            ),
            (
                "ALTER TABLE chats ADD COLUMN anchor_from_me INTEGER NOT NULL DEFAULT 0",
                "chats.anchor_from_me",
            ),
            (
                "ALTER TABLE chats ADD COLUMN anchor_ts INTEGER NOT NULL DEFAULT 0",
                "chats.anchor_ts",
            ),
            (
                "ALTER TABLE messages ADD COLUMN receipt_status TEXT NOT NULL DEFAULT 'sent'",
                "messages.receipt_status",
            ),
            (
                "ALTER TABLE messages ADD COLUMN edited INTEGER NOT NULL DEFAULT 0",
                "messages.edited",
            ),
            (
                "ALTER TABLE messages ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0",
                "messages.revoked",
            ),
            (
                "ALTER TABLE messages ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0",
                "messages.forwarded",
            ),
            (
                "ALTER TABLE messages ADD COLUMN mentions_json TEXT",
                "messages.mentions_json",
            ),
            (
                "ALTER TABLE contacts ADD COLUMN source TEXT NOT NULL DEFAULT 'push'",
                "contacts.source",
            ),
            (
                "ALTER TABLE contacts ADD COLUMN username TEXT",
                "contacts.username",
            ),
            (
                "ALTER TABLE chats ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0",
                "chats.favorite",
            ),
            (
                "ALTER TABLE chats ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0",
                "chats.blocked",
            ),
            (
                "ALTER TABLE chats ADD COLUMN pinned_message_id TEXT",
                "chats.pinned_message_id",
            ),
            (
                "ALTER TABLE chats ADD COLUMN last_read_ts INTEGER NOT NULL DEFAULT 0",
                "chats.last_read_ts",
            ),
            (
                "ALTER TABLE messages ADD COLUMN link_title TEXT",
                "messages.link_title",
            ),
            (
                "ALTER TABLE messages ADD COLUMN link_description TEXT",
                "messages.link_description",
            ),
            (
                "ALTER TABLE messages ADD COLUMN link_url TEXT",
                "messages.link_url",
            ),
        ];
        for (sql, label) in migrations {
            if let Err(e) = conn.execute(sql, []) {
                let msg = e.to_string().to_lowercase();
                if !msg.contains("duplicate column") {
                    return Err(e).with_context(|| format!("failed to migrate {label} column"));
                }
            }
        }

        conn.busy_timeout(Duration::from_secs(5))?;
        let reader = if path.as_os_str() == ":memory:" {
            None
        } else {
            let reader = Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .with_context(|| format!("failed to open SQLite reader {}", path.display()))?;
            apply_key(&reader, key)?;
            reader.busy_timeout(Duration::from_secs(5))?;
            Some(Mutex::new(reader))
        };

        let store = Self {
            conn: Mutex::new(conn),
            reader,
            session_invalidated: AtomicBool::new(true),
            path,
        };
        let pending = store.pending_logout()?.is_some();
        store.session_invalidated.store(pending, Ordering::SeqCst);
        Ok(store)
    }

    fn read_conn(&self) -> MutexGuard<'_, Connection> {
        self.reader.as_ref().unwrap_or(&self.conn).lock().expect("db mutex poisoned")
    }

    /// Whether commands must stay blocked because the session was revoked or logged out.
    pub fn is_session_invalidated(&self) -> bool {
        self.session_invalidated.load(Ordering::SeqCst)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get_meta(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row(
            "SELECT value FROM meta WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        // Block before writing: if the write fails, commands stay blocked.
        if key == "session_invalidated" && value != "0" {
            self.session_invalidated.store(true, Ordering::SeqCst);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        if key == "session_invalidated" {
            self.session_invalidated.store(value != "0", Ordering::SeqCst);
        }
        Ok(())
    }

    /// Return all normalized JIDs linked to `jid` in the `contacts` table (including `jid` itself).
    pub fn linked_jids(&self, jid: &str) -> Vec<String> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Vec::new();
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut set = HashSet::new();
        set.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut set);
        set.into_iter().collect()
    }

    fn collect_linked_jids_conn(conn: &Connection, jid: &str, out: &mut HashSet<String>) {
        if let Ok(mut stmt) =
            conn.prepare("SELECT jid, lid FROM contacts WHERE jid = ?1 OR lid = ?1")
        {
            if let Ok(rows) = stmt.query_map(params![jid], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            }) {
                for row in rows.flatten() {
                    if !row.0.is_empty() {
                        out.insert(row.0);
                    }
                    if let Some(l) = row.1 {
                        if !l.is_empty() {
                            out.insert(l);
                        }
                    }
                }
            }
        }
    }

    /// Reconcile `(lid, phone_number)` pairs from WhatsApp's session DB into `contacts` and `chats`.
    /// Links `pn_jid` <-> `lid_jid` without overwriting real contact names, and upgrades fallback
    /// names on `@lid` chats to either a known contact name or `+{phone_number}`.
    pub fn reconcile_lid_pn_mappings(
        &self,
        mappings: &[(String, String)],
    ) -> Result<Vec<ChatSummary>> {
        if mappings.is_empty() {
            return Ok(Vec::new());
        }

        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut updated_jids: HashSet<String> = HashSet::new();

        for (raw_lid, raw_pn) in mappings {
            let lid_user = raw_lid
                .trim()
                .split('@')
                .next()
                .unwrap_or("")
                .split(':')
                .next()
                .unwrap_or("")
                .trim();
            let pn_user = raw_pn
                .trim()
                .split('@')
                .next()
                .unwrap_or("")
                .split(':')
                .next()
                .unwrap_or("")
                .trim();
            if lid_user.is_empty() || pn_user.is_empty() {
                continue;
            }

            let lid_jid = format!("{lid_user}@lid");
            let pn_jid = format!("{pn_user}@s.whatsapp.net");

            tx.execute(
                "INSERT INTO lid_pn_map (lid, pn) VALUES (?1, ?2) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn",
                params![&lid_jid, &pn_jid],
            )?;

            // Find any existing real name known for either pn_jid or lid_jid.
            let known_name = Self::resolve_name_conn(&tx, &pn_jid)
                .filter(|n| !is_fallback_name(n, &pn_jid) && !is_fallback_name(n, &lid_jid))
                .or_else(|| {
                    Self::resolve_name_conn(&tx, &lid_jid)
                        .filter(|n| !is_fallback_name(n, &pn_jid) && !is_fallback_name(n, &lid_jid))
                });

            let insert_name = known_name.as_deref().unwrap_or("");
            tx.execute(
                r#"
                INSERT INTO contacts (jid, name, lid, avatar_url)
                VALUES (?1, ?2, ?3, NULL)
                ON CONFLICT(jid) DO UPDATE SET
                    name = CASE
                        WHEN contacts.name = '' AND excluded.name != '' THEN excluded.name
                        ELSE contacts.name
                    END,
                    lid = COALESCE(excluded.lid, contacts.lid)
                "#,
                params![&pn_jid, insert_name, &lid_jid],
            )?;

            // Upgrade fallback name on the @lid chat row if present.
            let lid_chat_name: Option<String> = tx
                .query_row(
                    "SELECT name FROM chats WHERE jid = ?1",
                    params![&lid_jid],
                    |row| row.get(0),
                )
                .optional()?;

            if let Some(cur_name) = lid_chat_name {
                if is_fallback_name(&cur_name, &lid_jid) {
                    let best_name = Self::resolve_chat_title_conn(&tx, &pn_jid);
                    if cur_name != best_name {
                        tx.execute(
                            "UPDATE chats SET name = ?1 WHERE jid = ?2",
                            params![&best_name, &lid_jid],
                        )?;
                        updated_jids.insert(lid_jid.clone());
                    }
                }
            }

            // Also upgrade fallback name on the @s.whatsapp.net chat row if an authoritative title exists.
            let pn_chat_name: Option<String> = tx
                .query_row(
                    "SELECT name FROM chats WHERE jid = ?1",
                    params![&pn_jid],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(cur_name) = pn_chat_name {
                if is_fallback_name(&cur_name, &pn_jid) {
                    let best_name = Self::resolve_chat_title_conn(&tx, &pn_jid);
                    if cur_name != best_name {
                        tx.execute(
                            "UPDATE chats SET name = ?1 WHERE jid = ?2",
                            params![&best_name, &pn_jid],
                        )?;
                        updated_jids.insert(pn_jid.clone());
                    }
                }
            }
        }

        let mut updated_chats = Vec::with_capacity(updated_jids.len());
        for jid in updated_jids {
            if let Some(summary) = Self::get_chat_conn(&tx, &jid)? {
                updated_chats.push(summary);
            }
        }

        tx.commit()?;
        Ok(updated_chats)
    }

    /// Persist a canonical LID -> PN mapping into `lid_pn_map`.
    pub fn upsert_lid_pn_mapping(&self, lid: &str, pn: &str) -> Result<()> {
        let (Some(lid_jid), Some(pn_jid)) = (normalize_lid_jid(lid), normalize_pn_jid(pn)) else {
            return Ok(());
        };
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO lid_pn_map (lid, pn) VALUES (?1, ?2) ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn",
            params![&lid_jid, &pn_jid],
        )?;
        Ok(())
    }

    /// Resolve a JID to its canonical `@s.whatsapp.net` PN JID if `jid` ends with `@lid`
    /// and a mapping exists in `lid_pn_map` (or `contacts`). Otherwise returns `jid` normalized.
    pub fn resolve_canonical_jid(&self, jid: &str) -> String {
        let norm = normalize_jid(jid);
        if norm == META_AI_BOT_JID {
            return META_AI_JID.to_string();
        }
        if !norm.ends_with("@lid") {
            return norm;
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mapped: Option<String> = conn
            .query_row(
                "SELECT pn FROM lid_pn_map WHERE lid = ?1",
                params![&norm],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten()
            .filter(|s: &String| !s.is_empty())
            .or_else(|| {
                conn.query_row(
                    "SELECT jid FROM contacts WHERE lid = ?1 AND jid LIKE '%@s.whatsapp.net' LIMIT 1",
                    params![&norm],
                    |row| row.get(0),
                )
                .optional()
                .ok()
                .flatten()
                .filter(|s: &String| !s.is_empty())
            });
        mapped.unwrap_or(norm)
    }

    /// Merge duplicate `@lid` chat rows into their canonical `@s.whatsapp.net` PN chat rows
    /// whenever both exist in `chats`, AND migrate standalone `@lid` chat rows whose canonical PN
    /// is known in `lid_pn_map` so no `@lid` row can later collide with a PN row.
    /// Returns the total number of merged or migrated chats.
    pub fn merge_duplicate_lid_chats(&self) -> Result<usize> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;

        #[allow(clippy::type_complexity)]
        let duplicates: Vec<(
            String,
            String,
            String,
            String,
            i64,
            i64,
            i64,
            i64,
            i64,
            Option<String>,
            String,
            String,
            i64,
        )> = {
            let mut stmt = tx.prepare(
                r#"
                SELECT c_lid.jid, m.pn, c_lid.name, c_lid.last_message, c_lid.timestamp,
                       c_lid.unread, c_lid.pinned, c_lid.muted, c_lid.archived, c_lid.avatar_url,
                       c_pn.name, c_pn.last_message, c_pn.timestamp
                FROM chats c_lid
                JOIN lid_pn_map m ON m.lid = c_lid.jid
                JOIN chats c_pn ON c_pn.jid = m.pn
                WHERE c_lid.jid LIKE '%@lid'
                "#,
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                    row.get(12)?,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            out
        };

        let mut merged = 0usize;
        for (
            lid_jid,
            pn_jid,
            lid_name,
            lid_last_msg,
            lid_ts,
            lid_unread,
            lid_pinned,
            lid_muted,
            lid_archived,
            lid_avatar,
            pn_name,
            pn_last_msg,
            pn_ts,
        ) in duplicates
        {
            // Move messages from duplicate LID chat into canonical PN chat.
            tx.execute(
                "UPDATE OR IGNORE messages SET chat_jid = ?1 WHERE chat_jid = ?2",
                params![&pn_jid, &lid_jid],
            )?;
            tx.execute("DELETE FROM messages WHERE chat_jid = ?1", params![&lid_jid])?;
            tx.execute(
                "UPDATE OR IGNORE message_reactions SET chat_jid = ?1 WHERE chat_jid = ?2",
                params![&pn_jid, &lid_jid],
            )?;
            tx.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1",
                params![&lid_jid],
            )?;

            // Update PN chat's last_message / timestamp if the LID chat had newer activity.
            let new_last_msg = if (lid_ts > pn_ts && !lid_last_msg.is_empty())
                || (pn_last_msg.is_empty() && !lid_last_msg.is_empty())
            {
                &lid_last_msg
            } else {
                &pn_last_msg
            };
            let new_ts = pn_ts.max(lid_ts);
            let new_name = if is_fallback_name(&pn_name, &pn_jid)
                && !is_fallback_name(&lid_name, &lid_jid)
            {
                &lid_name
            } else {
                &pn_name
            };

            tx.execute(
                r#"
                UPDATE chats
                SET name = ?1,
                    last_message = ?2,
                    timestamp = ?3,
                    unread = unread + ?4,
                    pinned = pinned OR ?5,
                    muted = muted OR ?6,
                    archived = archived OR ?7,
                    avatar_url = COALESCE(avatar_url, ?8)
                WHERE jid = ?9
                "#,
                params![
                    new_name,
                    new_last_msg,
                    new_ts,
                    lid_unread.max(0),
                    lid_pinned,
                    lid_muted,
                    lid_archived,
                    lid_avatar,
                    &pn_jid,
                ],
            )?;

            tx.execute("DELETE FROM chats WHERE jid = ?1", params![&lid_jid])?;
            merged += 1;
        }

        // Step 2: Migrate standalone `@lid` chats whose canonical PN is in `lid_pn_map`
        // (and not yet present in `chats`) so their JID and messages become canonical PN rows.
        let standalone: Vec<(
            String,
            String,
            String,
            String,
            i64,
            i64,
            i64,
            i64,
            i64,
            Option<String>,
        )> = {
            let mut stmt = tx.prepare(
                r#"
                SELECT c_lid.jid, m.pn, c_lid.name, c_lid.last_message, c_lid.timestamp,
                       c_lid.unread, c_lid.pinned, c_lid.muted, c_lid.archived, c_lid.avatar_url
                FROM chats c_lid
                JOIN lid_pn_map m ON m.lid = c_lid.jid
                LEFT JOIN chats c_pn ON c_pn.jid = m.pn
                WHERE c_lid.jid LIKE '%@lid' AND c_pn.jid IS NULL
                "#,
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                ))
            })?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            out
        };

        for (
            lid_jid,
            pn_jid,
            lid_name,
            lid_last_msg,
            lid_ts,
            lid_unread,
            lid_pinned,
            lid_muted,
            lid_archived,
            lid_avatar,
        ) in standalone
        {
            if pn_jid.is_empty() || pn_jid == lid_jid {
                continue;
            }
            // Guard against two different LIDs mapping to the same PN in one pass.
            let pn_exists: Option<(String, String, i64)> = tx
                .query_row(
                    "SELECT name, last_message, timestamp FROM chats WHERE jid = ?1",
                    params![&pn_jid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;

            if let Some((pn_name, pn_last_msg, pn_ts)) = pn_exists {
                tx.execute(
                    "UPDATE OR IGNORE messages SET chat_jid = ?1 WHERE chat_jid = ?2",
                    params![&pn_jid, &lid_jid],
                )?;
                tx.execute("DELETE FROM messages WHERE chat_jid = ?1", params![&lid_jid])?;
                tx.execute(
                    "UPDATE OR IGNORE message_reactions SET chat_jid = ?1 WHERE chat_jid = ?2",
                    params![&pn_jid, &lid_jid],
                )?;
                tx.execute(
                    "DELETE FROM message_reactions WHERE chat_jid = ?1",
                    params![&lid_jid],
                )?;

                let new_last_msg = if (lid_ts > pn_ts && !lid_last_msg.is_empty())
                    || (pn_last_msg.is_empty() && !lid_last_msg.is_empty())
                {
                    &lid_last_msg
                } else {
                    &pn_last_msg
                };
                let new_ts = pn_ts.max(lid_ts);
                let new_name = if is_fallback_name(&pn_name, &pn_jid)
                    && !is_fallback_name(&lid_name, &lid_jid)
                {
                    &lid_name
                } else {
                    &pn_name
                };

                tx.execute(
                    r#"
                    UPDATE chats
                    SET name = ?1,
                        last_message = ?2,
                        timestamp = ?3,
                        unread = unread + ?4,
                        pinned = pinned OR ?5,
                        muted = muted OR ?6,
                        archived = archived OR ?7,
                        avatar_url = COALESCE(avatar_url, ?8)
                    WHERE jid = ?9
                    "#,
                    params![
                        new_name,
                        new_last_msg,
                        new_ts,
                        lid_unread.max(0),
                        lid_pinned,
                        lid_muted,
                        lid_archived,
                        lid_avatar,
                        &pn_jid,
                    ],
                )?;
                tx.execute("DELETE FROM chats WHERE jid = ?1", params![&lid_jid])?;
            } else {
                let best_name = if is_fallback_name(&lid_name, &lid_jid) {
                    Self::resolve_chat_title_conn(&tx, &pn_jid)
                } else {
                    lid_name
                };
                let best_avatar = lid_avatar.or_else(|| Self::resolve_avatar_conn(&tx, &pn_jid));

                tx.execute(
                    "UPDATE chats SET jid = ?1, name = ?2, avatar_url = COALESCE(avatar_url, ?3) WHERE jid = ?4",
                    params![&pn_jid, &best_name, best_avatar, &lid_jid],
                )?;
                tx.execute(
                    "UPDATE OR IGNORE messages SET chat_jid = ?1 WHERE chat_jid = ?2",
                    params![&pn_jid, &lid_jid],
                )?;
                tx.execute("DELETE FROM messages WHERE chat_jid = ?1", params![&lid_jid])?;
                tx.execute(
                    "UPDATE OR IGNORE message_reactions SET chat_jid = ?1 WHERE chat_jid = ?2",
                    params![&pn_jid, &lid_jid],
                )?;
                tx.execute(
                    "DELETE FROM message_reactions WHERE chat_jid = ?1",
                    params![&lid_jid],
                )?;
            }
            merged += 1;
        }

        tx.commit()?;
        Ok(merged)
    }

    fn resolve_name_conn(conn: &Connection, jid: &str) -> Option<String> {
        Self::resolve_ranked_name_conn(conn, jid).map(|(_, n)| n)
    }

    /// Best known name for a JID together with its source rank (see `contact_source_rank`).
    fn resolve_ranked_name_conn(conn: &Connection, jid: &str) -> Option<(u8, String)> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return None;
        }

        let mut candidates = HashSet::new();
        candidates.insert(norm.clone());
        Self::collect_linked_jids_conn(conn, &norm, &mut candidates);
        if norm.ends_with("@lid") {
            if let Ok(Some(pn)) = conn
                .query_row(
                    "SELECT pn FROM lid_pn_map WHERE lid = ?1",
                    params![&norm],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            {
                if !pn.is_empty() {
                    candidates.insert(pn.clone());
                    Self::collect_linked_jids_conn(conn, &pn, &mut candidates);
                }
            }
        }

        let mut best: Option<(u8, String)> = None;
        for cand in candidates {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT name, source, username FROM contacts WHERE jid = ?1 OR lid = ?1",
            ) {
                if let Ok(rows) = stmt.query_map(params![&cand], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                }) {
                    for (name, source_opt, username_opt) in rows.flatten() {
                        let source = source_opt.as_deref().unwrap_or("push");
                        let trimmed = name.trim();
                        if !trimmed.is_empty() {
                            let rank = contact_source_rank(source);
                            if best.as_ref().is_none_or(|(r, _)| rank > *r) {
                                best = Some((rank, trimmed.to_string()));
                            }
                        }
                        if let Some(at_user) =
                            username_opt.as_deref().and_then(normalize_at_username)
                        {
                            let rank = contact_source_rank("username");
                            if best.as_ref().is_none_or(|(r, _)| rank > *r) {
                                best = Some((rank, at_user));
                            }
                        }
                    }
                }
            }
        }

        best
    }

    /// Resolve the authoritative 1-to-1 chat title following WhatsApp Web's exact priority:
    /// 1. Saved Phonebook Name (`source = 'book'`)
    /// 2. Verified Business Name (`source = 'business'`)
    /// 3. WhatsApp `@username` (`username` column or `source = 'username'`)
    /// 4. Formatted phone number (`format_phone_from_jid`), NEVER a stranger's `push_name`!
    fn resolve_chat_title_conn(conn: &Connection, jid: &str) -> String {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return String::new();
        }
        if norm.ends_with("@g.us") || is_channel_jid(&norm) {
            if let Ok(Some(existing)) = conn
                .query_row(
                    "SELECT name FROM chats WHERE jid = ?1",
                    params![&norm],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            {
                if !is_fallback_name(&existing, &norm) {
                    return existing;
                }
            }
            return fallback_name_from_jid(&norm);
        }

        let canonical = if norm.ends_with("@lid") {
            conn.query_row(
                "SELECT pn FROM lid_pn_map WHERE lid = ?1",
                params![&norm],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| norm.clone())
        } else {
            norm.clone()
        };

        let mut candidates = HashSet::new();
        candidates.insert(norm.clone());
        candidates.insert(canonical.clone());
        Self::collect_linked_jids_conn(conn, &norm, &mut candidates);
        Self::collect_linked_jids_conn(conn, &canonical, &mut candidates);

        let mut book_name: Option<String> = None;
        let mut business_name: Option<String> = None;
        let mut username_name: Option<String> = None;

        for cand in &candidates {
            if let Ok(mut stmt) = conn.prepare(
                "SELECT name, source, username FROM contacts WHERE jid = ?1 OR lid = ?1",
            ) {
                if let Ok(rows) = stmt.query_map(params![cand], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                }) {
                    for (name, source_opt, username_opt) in rows.flatten() {
                        let source = source_opt.as_deref().unwrap_or("push");
                        let trimmed = name.trim();
                        if !trimmed.is_empty()
                            && !is_fallback_name(trimmed, &canonical)
                            && !is_fallback_name(trimmed, &norm)
                        {
                            match source {
                                "book" if book_name.is_none() => {
                                    book_name = Some(trimmed.to_string());
                                }
                                "business" if business_name.is_none() => {
                                    business_name = Some(trimmed.to_string());
                                }
                                "username" if username_name.is_none() => {
                                    username_name = normalize_at_username(trimmed);
                                }
                                _ => {}
                            }
                        }
                        if username_name.is_none() {
                            if let Some(at_user) =
                                username_opt.as_deref().and_then(normalize_at_username)
                            {
                                username_name = Some(at_user);
                            }
                        }
                    }
                }
            }
        }

        book_name
            .or(business_name)
            .or(username_name)
            .unwrap_or_else(|| format_phone_from_jid(&canonical))
    }

    pub fn resolve_chat_title(&self, jid: &str) -> String {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Self::resolve_chat_title_conn(&conn, jid)
    }

    pub fn resolve_username(&self, jid: &str) -> Option<String> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return None;
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut candidates = HashSet::new();
        candidates.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut candidates);
        for cand in candidates {
            if let Ok(Some(Some(u))) = conn
                .query_row(
                    "SELECT username FROM contacts WHERE (jid = ?1 OR lid = ?1) AND username IS NOT NULL AND username != '' LIMIT 1",
                    params![&cand],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
            {
                if let Some(at_user) = normalize_at_username(&u) {
                    return Some(at_user);
                }
            }
        }
        None
    }

    /// Return all 1-to-1 direct chat JIDs that do NOT have a saved phonebook contact (`source = 'book'`).
    pub fn list_unsaved_direct_chats(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT jid FROM chats
            WHERE is_group = 0
              AND jid NOT LIKE '%@g.us'
              AND jid NOT LIKE '%@newsletter'
              AND jid NOT LIKE '%@broadcast'
            "#,
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            let jid = row?;
            let mut candidates = HashSet::new();
            candidates.insert(jid.clone());
            Self::collect_linked_jids_conn(&conn, &jid, &mut candidates);
            let mut is_book = false;
            for cand in &candidates {
                let count: i64 = conn
                    .query_row(
                        "SELECT COUNT(1) FROM contacts WHERE (jid = ?1 OR lid = ?1) AND source = 'book' AND name != ''",
                        params![cand],
                        |r| r.get(0),
                    )
                    .unwrap_or(0);
                if count > 0 {
                    is_book = true;
                    break;
                }
            }
            if !is_book {
                out.push(jid);
            }
        }
        Ok(out)
    }

    /// Re-evaluate every 1-to-1 chat's display name using strict priority:
    /// `book` -> `business` -> `@username` -> `format_phone_from_jid`, plus self-chat label.
    /// Returns the number of chat rows whose title changed.
    pub fn normalize_unsaved_chat_names(
        &self,
        self_jids: &[String],
        self_label: Option<&str>,
    ) -> Result<usize> {
        let self_set: HashSet<String> = self_jids
            .iter()
            .map(|j| normalize_jid(j))
            .filter(|j| !j.is_empty())
            .collect();

        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let direct_chats: Vec<(String, String)> = {
            let mut stmt = tx.prepare(
                r#"
                SELECT jid, name FROM chats
                WHERE is_group = 0
                  AND jid NOT LIKE '%@g.us'
                  AND jid NOT LIKE '%@newsletter'
                  AND jid NOT LIKE '%@broadcast'
                "#,
            )?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            let mut list = Vec::new();
            for r in rows {
                list.push(r?);
            }
            list
        };

        let mut changed = 0usize;
        for (jid, cur_name) in direct_chats {
            let norm = normalize_jid(&jid);
            let target_name = if self_set.contains(&norm) {
                if let Some(lbl) = self_label.map(str::trim).filter(|s| !s.is_empty()) {
                    lbl.to_string()
                } else {
                    cur_name.clone()
                }
            } else {
                Self::resolve_chat_title_conn(&tx, &norm)
            };

            if !target_name.is_empty() && cur_name != target_name {
                tx.execute(
                    "UPDATE chats SET name = ?1 WHERE jid = ?2",
                    params![&target_name, &jid],
                )?;
                changed += 1;
            }
        }

        tx.commit()?;
        Ok(changed)
    }

    fn resolve_avatar_conn(conn: &Connection, jid: &str) -> Option<String> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return None;
        }
        conn.query_row(
            "SELECT avatar_url FROM contacts WHERE (jid = ?1 OR lid = ?1) AND avatar_url IS NOT NULL AND avatar_url != '' LIMIT 1",
            params![&norm],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn resolve_name(&self, jid: &str) -> Option<String> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Self::resolve_name_conn(&conn, jid)
    }

    /// Like `resolve_name`, but only returns a name the user can trust: address book, verified
    /// business or `@username`. Push names chosen by unknown senders are ignored.
    pub fn resolve_saved_name(&self, jid: &str) -> Option<String> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Self::resolve_ranked_name_conn(&conn, jid)
            .filter(|(rank, _)| *rank > 0)
            .map(|(_, n)| n)
    }

    pub fn resolve_avatar(&self, jid: &str) -> Option<String> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return None;
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row(
            "SELECT avatar_url FROM chats WHERE jid = ?1 AND avatar_url IS NOT NULL AND avatar_url != '' LIMIT 1",
            params![&norm],
            |row| row.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .or_else(|| Self::resolve_avatar_conn(&conn, &norm))
    }

    /// Upsert a contact entry and propagate authoritative name/avatar updates to matching chats.
    /// `source` must be one of `"book"` | `"business"` | `"username"` | `"push"`.
    /// Priority for 1-to-1 `chats.name`: `book` > `business` > `username`.
    /// `"push"` NEVER updates `chats.name`!
    pub fn upsert_contact(
        &self,
        jid: &str,
        name: Option<&str>,
        lid: Option<&str>,
        avatar_url: Option<&str>,
        source: &str,
        username: Option<&str>,
    ) -> Result<Vec<ChatSummary>> {
        let norm_jid = normalize_jid(jid);
        if norm_jid.is_empty() {
            return Ok(Vec::new());
        }
        let clean_source = match source {
            "book" | "business" | "username" => source,
            _ => "push",
        };
        let clean_name = name.map(str::trim).filter(|s| !s.is_empty());
        let clean_lid = lid.map(normalize_jid).filter(|s| !s.is_empty());
        let clean_avatar = avatar_url.map(str::trim).filter(|s| !s.is_empty());
        let clean_username = username.and_then(normalize_at_username);

        let conn = self.conn.lock().expect("db mutex poisoned");

        let existing_row: Option<(String, String, Option<String>)> = conn
            .query_row(
                "SELECT name, source, username FROM contacts WHERE jid = ?1",
                params![&norm_jid],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?
                            .unwrap_or_else(|| "push".to_string()),
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?;

        let incoming_rank = contact_source_rank(clean_source);
        let (final_name, final_source) = match existing_row {
            Some((cur_name, cur_source, _)) => {
                let cur_rank = contact_source_rank(&cur_source);
                if let Some(n) = clean_name {
                    if cur_name.trim().is_empty() || incoming_rank >= cur_rank {
                        (n.to_string(), clean_source.to_string())
                    } else {
                        (cur_name, cur_source)
                    }
                } else {
                    (cur_name, cur_source)
                }
            }
            None => (
                clean_name.unwrap_or("").to_string(),
                if clean_name.is_some() {
                    clean_source.to_string()
                } else {
                    "push".to_string()
                },
            ),
        };

        conn.execute(
            r#"
            INSERT INTO contacts (jid, name, lid, avatar_url, source, username)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(jid) DO UPDATE SET
                name = ?2,
                lid = COALESCE(excluded.lid, contacts.lid),
                avatar_url = COALESCE(excluded.avatar_url, contacts.avatar_url),
                source = ?5,
                username = COALESCE(excluded.username, contacts.username)
            "#,
            params![
                &norm_jid,
                &final_name,
                clean_lid.as_deref(),
                clean_avatar,
                &final_source,
                clean_username.as_deref(),
            ],
        )?;

        // Gather all candidate chat JIDs linked to this contact
        let mut candidate_jids: HashSet<String> = HashSet::new();
        candidate_jids.insert(norm_jid.clone());
        Self::collect_linked_jids_conn(&conn, &norm_jid, &mut candidate_jids);
        if let Some(ref l) = clean_lid {
            candidate_jids.insert(l.clone());
            Self::collect_linked_jids_conn(&conn, l, &mut candidate_jids);
        }

        // Only update chats.name when source is authoritative (book/business/username) or username was provided.
        // NEVER update chats.name when source == "push" and no username was provided!
        let allow_chat_name_update =
            matches!(clean_source, "book" | "business" | "username") || clean_username.is_some();

        let mut updated_chats = Vec::new();
        for target_jid in candidate_jids {
            let existing: Option<(String, Option<String>, i64)> = conn
                .query_row(
                    "SELECT name, avatar_url, is_group FROM chats WHERE jid = ?1",
                    params![&target_jid],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()?;

            let Some((cur_name, cur_avatar, is_group_i64)) = existing else {
                continue;
            };

            let mut changed = false;

            if allow_chat_name_update && is_group_i64 == 0 && !is_channel_jid(&target_jid) {
                let best_title = Self::resolve_chat_title_conn(&conn, &target_jid);
                if !best_title.is_empty()
                    && !is_fallback_name(&best_title, &target_jid)
                    && !is_fallback_name(&best_title, &norm_jid)
                    && cur_name != best_title
                {
                    conn.execute(
                        "UPDATE chats SET name = ?1 WHERE jid = ?2",
                        params![&best_title, &target_jid],
                    )?;
                    changed = true;
                }
            }

            if let Some(new_avatar) = clean_avatar {
                if cur_avatar.as_deref() != Some(new_avatar) {
                    conn.execute(
                        "UPDATE chats SET avatar_url = ?1 WHERE jid = ?2",
                        params![new_avatar, &target_jid],
                    )?;
                    changed = true;
                }
            }

            if changed {
                if let Some(summary) = Self::get_chat_conn(&conn, &target_jid)? {
                    updated_chats.push(summary);
                }
            }
        }

        Ok(updated_chats)
    }

    /// Force-update a chat's display name (used for authoritative phone-book contacts & group subjects).
    pub fn set_chat_name(&self, jid: &str, name: &str) -> Result<Option<ChatSummary>> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let norm = normalize_jid(jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let rows = conn.execute(
            "UPDATE chats SET name = ?1 WHERE jid = ?2 AND name != ?1",
            params![trimmed, &norm],
        )?;
        if rows > 0 {
            Self::get_chat_conn(&conn, &norm)
        } else {
            Ok(None)
        }
    }

    /// Update a chat's pinned state across `jid` and any linked JIDs (`@lid` / `@s.whatsapp.net`).
    pub fn set_chat_pinned(&self, jid: &str, pinned: bool) -> Result<Vec<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let val = if pinned { 1i64 } else { 0i64 };
        let mut updated = Vec::new();
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET pinned = ?1 WHERE jid = ?2",
                params![val, &target],
            )?;
            if rows > 0 {
                if let Some(summary) = Self::get_chat_conn(&conn, &target)? {
                    updated.push(summary);
                }
            }
        }
        Ok(updated)
    }

    /// Update a chat's archived state across `jid` and any linked JIDs (`@lid` / `@s.whatsapp.net`).
    pub fn set_chat_archived(&self, jid: &str, archived: bool) -> Result<Vec<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let val = if archived { 1i64 } else { 0i64 };
        let mut updated = Vec::new();
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET archived = ?1 WHERE jid = ?2",
                params![val, &target],
            )?;
            if rows > 0 {
                if let Some(summary) = Self::get_chat_conn(&conn, &target)? {
                    updated.push(summary);
                }
            }
        }
        Ok(updated)
    }

    /// Update a chat's muted state across `jid` and any linked JIDs (`@lid` / `@s.whatsapp.net`).
    pub fn set_chat_muted(&self, jid: &str, muted: bool) -> Result<Vec<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let val = if muted { 1i64 } else { 0i64 };
        let mut updated = Vec::new();
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET muted = ?1 WHERE jid = ?2",
                params![val, &target],
            )?;
            if rows > 0 {
                if let Some(summary) = Self::get_chat_conn(&conn, &target)? {
                    updated.push(summary);
                }
            }
        }
        Ok(updated)
    }

    /// Update a chat's favorite state across `jid` and any linked JIDs (`@lid` / `@s.whatsapp.net`).
    pub fn set_chat_favorite(&self, jid: &str, favorite: bool) -> Result<Vec<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let val = if favorite { 1i64 } else { 0i64 };
        let mut updated = Vec::new();
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET favorite = ?1 WHERE jid = ?2",
                params![val, &target],
            )?;
            if rows > 0 {
                if let Some(summary) = Self::get_chat_conn(&conn, &target)? {
                    updated.push(summary);
                }
            }
        }
        Ok(updated)
    }

    /// Update a chat's blocked state across `jid` and any linked JIDs (`@lid` / `@s.whatsapp.net`).
    pub fn set_chat_blocked(&self, jid: &str, blocked: bool) -> Result<Vec<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let val = if blocked { 1i64 } else { 0i64 };
        let mut updated = Vec::new();
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET blocked = ?1 WHERE jid = ?2",
                params![val, &target],
            )?;
            if rows > 0 {
                if let Some(summary) = Self::get_chat_conn(&conn, &target)? {
                    updated.push(summary);
                }
            }
        }
        Ok(updated)
    }

    /// Pin or unpin a message inside a chat.
    pub fn set_chat_pinned_message(
        &self,
        jid: &str,
        message_id: Option<&str>,
    ) -> Result<Option<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(None);
        }
        let clean_msg_id = message_id.map(str::trim).filter(|s| !s.is_empty());
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);

        let mut hit_jid: Option<String> = None;
        for target in targets {
            let rows = conn.execute(
                "UPDATE chats SET pinned_message_id = ?1 WHERE jid = ?2",
                params![clean_msg_id, &target],
            )?;
            if rows > 0 && (hit_jid.is_none() || target == norm) {
                hit_jid = Some(target);
            }
        }
        if let Some(target) = hit_jid {
            Self::get_chat_conn(&conn, &target)
        } else {
            Ok(None)
        }
    }

    /// Delete all messages and reactions for a chat and reset its preview, unread count, and pinned message.
    pub fn clear_chat_messages(&self, jid: &str) -> Result<Option<ChatSummary>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(None);
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&tx, &norm, &mut targets);

        let mut hit_jid: Option<String> = None;
        for target in &targets {
            tx.execute("DELETE FROM messages WHERE chat_jid = ?1", params![target])?;
            tx.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1",
                params![target],
            )?;
            let rows = tx.execute(
                "UPDATE chats SET last_message = '', unread = 0, pinned_message_id = NULL WHERE jid = ?1",
                params![target],
            )?;
            if rows > 0 && (hit_jid.is_none() || *target == norm) {
                hit_jid = Some(target.clone());
            }
        }

        let summary = if let Some(target) = hit_jid {
            Self::get_chat_conn(&tx, &target)?
        } else {
            None
        };
        tx.commit()?;
        Ok(summary)
    }

    /// Permanently delete a chat, its messages, and its reactions from the local database.
    pub fn delete_chat(&self, jid: &str) -> Result<()> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut targets = HashSet::new();
        targets.insert(norm.clone());
        Self::collect_linked_jids_conn(&tx, &norm, &mut targets);

        for target in &targets {
            tx.execute("DELETE FROM messages WHERE chat_jid = ?1", params![target])?;
            tx.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1",
                params![target],
            )?;
            tx.execute("DELETE FROM chats WHERE jid = ?1", params![target])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Return an existing direct chat for `jid` (resolved to its canonical PN if possible),
    /// or create a clean new chat row so the user can message a group member privately.
    pub fn ensure_direct_chat(
        &self,
        jid: &str,
        display_name: Option<&str>,
    ) -> Result<ChatSummary> {
        let canonical = self.resolve_canonical_jid(jid);
        if canonical.is_empty() {
            anyhow::bail!("Invalid JID for direct chat");
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        if let Some(existing) = Self::get_chat_conn(&conn, &canonical)? {
            return Ok(existing);
        }

        let resolved_title = Self::resolve_chat_title_conn(&conn, &canonical);
        let name = if is_fallback_name(&resolved_title, &canonical) {
            display_name
                .map(str::trim)
                .filter(|s| !s.is_empty() && !is_fallback_name(s, &canonical))
                .map(ToOwned::to_owned)
                .unwrap_or(resolved_title)
        } else {
            resolved_title
        };
        let avatar_url = Self::resolve_avatar_conn(&conn, &canonical);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0);
        let is_group = canonical.ends_with("@g.us");

        conn.execute(
            r#"
            INSERT INTO chats (
                jid, name, last_message, timestamp, unread, is_group,
                pinned, muted, archived, avatar_url, favorite, blocked, pinned_message_id
            )
            VALUES (?1, ?2, '', ?3, 0, ?4, 0, 0, 0, ?5, 0, 0, NULL)
            ON CONFLICT(jid) DO NOTHING
            "#,
            params![
                &canonical,
                &name,
                now,
                if is_group { 1i64 } else { 0i64 },
                avatar_url,
            ],
        )?;

        Self::get_chat_conn(&conn, &canonical)?
            .ok_or_else(|| anyhow::anyhow!("Failed to create direct chat for {canonical}"))
    }

    /// Persist a profile picture URL on both `chats` and `contacts`.
    pub fn set_chat_avatar(&self, jid: &str, url: &str) -> Result<Option<ChatSummary>> {
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let norm = normalize_jid(jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "UPDATE chats SET avatar_url = ?1 WHERE jid = ?2",
            params![trimmed, &norm],
        )?;
        conn.execute(
            "UPDATE contacts SET avatar_url = ?1 WHERE jid = ?2 OR lid = ?2",
            params![trimmed, &norm],
        )?;
        Self::get_chat_conn(&conn, &norm)
    }

    fn get_chat_conn(conn: &Connection, jid: &str) -> Result<Option<ChatSummary>> {
        let chat = conn
            .query_row(
                &chat_row_sql(),
                params![jid],
                Self::map_chat_row,
            )
            .optional()?;
        Ok(chat)
    }

    fn choose_chat_name(conn: &Connection, jid: &str, incoming_name: &str) -> String {
        let existing_name: Option<String> = conn
            .query_row(
                "SELECT name FROM chats WHERE jid = ?1",
                params![jid],
                |row| row.get(0),
            )
            .optional()
            .ok()
            .flatten();

        // If incoming is a real (non-fallback) name, prefer it.
        if !is_fallback_name(incoming_name, jid) {
            return incoming_name.to_string();
        }
        // Otherwise keep existing non-fallback name if present.
        if let Some(ref cur) = existing_name {
            if !is_fallback_name(cur, jid) {
                return cur.clone();
            }
        }
        // Otherwise check authoritative chat title (never raw push_name for 1-to-1).
        let resolved = Self::resolve_chat_title_conn(conn, jid);
        if !is_fallback_name(&resolved, jid) {
            return resolved;
        }
        incoming_name.to_string()
    }

    pub fn upsert_chat(&self, chat: &ChatSummary, reset_unread: bool) -> Result<ChatSummary> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let chosen_name = Self::choose_chat_name(&conn, &chat.jid, &chat.name);
        let avatar_url = chat
            .avatar_url
            .clone()
            .or_else(|| Self::resolve_avatar_conn(&conn, &chat.jid));

        conn.execute(
            r#"
            INSERT INTO chats (jid, name, last_message, timestamp, unread, is_group, pinned, muted, archived, avatar_url, favorite, blocked, pinned_message_id)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?12, ?13, ?14)
            ON CONFLICT(jid) DO UPDATE SET
                name = excluded.name,
                last_message = CASE
                    WHEN excluded.timestamp >= chats.timestamp AND excluded.last_message != '' THEN excluded.last_message
                    WHEN chats.last_message = '' THEN excluded.last_message
                    ELSE chats.last_message
                END,
                timestamp = MAX(chats.timestamp, excluded.timestamp),
                unread = CASE
                    WHEN ?11 = 1 THEN 0
                    WHEN excluded.unread > 0 AND excluded.timestamp > chats.last_read_ts
                        THEN chats.unread + excluded.unread
                    ELSE chats.unread
                END,
                last_read_ts = CASE
                    WHEN ?11 = 1 THEN MAX(chats.last_read_ts, excluded.timestamp)
                    ELSE chats.last_read_ts
                END,
                is_group = excluded.is_group OR chats.is_group,
                pinned = excluded.pinned OR chats.pinned,
                muted = excluded.muted OR chats.muted,
                archived = excluded.archived OR chats.archived,
                avatar_url = COALESCE(excluded.avatar_url, chats.avatar_url),
                favorite = excluded.favorite OR chats.favorite,
                blocked = excluded.blocked OR chats.blocked,
                pinned_message_id = COALESCE(excluded.pinned_message_id, chats.pinned_message_id)
            "#,
            params![
                chat.jid,
                chosen_name,
                chat.last_message,
                chat.timestamp,
                if reset_unread { 0i64 } else { chat.unread as i64 },
                if chat.is_group { 1i64 } else { 0i64 },
                if chat.pinned { 1i64 } else { 0i64 },
                if chat.muted { 1i64 } else { 0i64 },
                if chat.archived { 1i64 } else { 0i64 },
                avatar_url,
                if reset_unread { 1i64 } else { 0i64 },
                if chat.favorite { 1i64 } else { 0i64 },
                if chat.blocked { 1i64 } else { 0i64 },
                chat.pinned_message_id,
            ],
        )?;

        let updated = conn.query_row(
            &chat_row_sql(),
            params![chat.jid],
            Self::map_chat_row,
        )?;

        Ok(updated)
    }

    /// Upsert chat from HistorySync where unread count is authoritative rather than incremental.
    /// `unread_known` is false for on-demand history answers, which carry no unread count:
    /// they must not reset the counter.
    pub fn upsert_chat_history(&self, chat: &ChatSummary, unread_known: bool) -> Result<ChatSummary> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let chosen_name = Self::choose_chat_name(&conn, &chat.jid, &chat.name);
        let avatar_url = chat
            .avatar_url
            .clone()
            .or_else(|| Self::resolve_avatar_conn(&conn, &chat.jid));

        conn.execute(
            r#"
            INSERT INTO chats (jid, name, last_message, timestamp, unread, is_group, pinned, muted, archived, avatar_url, favorite, blocked, pinned_message_id)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
            ON CONFLICT(jid) DO UPDATE SET
                name = excluded.name,
                last_message = CASE
                    WHEN excluded.timestamp >= chats.timestamp AND excluded.last_message != '' THEN excluded.last_message
                    WHEN chats.last_message = '' THEN excluded.last_message
                    ELSE chats.last_message
                END,
                timestamp = MAX(chats.timestamp, excluded.timestamp),
                unread = CASE
                    WHEN ?14 = 1 AND excluded.timestamp >= chats.timestamp THEN excluded.unread
                    ELSE chats.unread
                END,
                last_read_ts = CASE
                    WHEN ?14 = 1 AND excluded.timestamp >= chats.timestamp AND excluded.unread = 0
                        THEN MAX(chats.last_read_ts, excluded.timestamp)
                    ELSE chats.last_read_ts
                END,
                is_group = excluded.is_group OR chats.is_group,
                pinned = excluded.pinned OR chats.pinned,
                muted = excluded.muted OR chats.muted,
                archived = excluded.archived OR chats.archived,
                avatar_url = COALESCE(excluded.avatar_url, chats.avatar_url),
                favorite = excluded.favorite OR chats.favorite,
                blocked = excluded.blocked OR chats.blocked,
                pinned_message_id = COALESCE(excluded.pinned_message_id, chats.pinned_message_id)
            "#,
            params![
                chat.jid,
                chosen_name,
                chat.last_message,
                chat.timestamp,
                chat.unread as i64,
                if chat.is_group { 1i64 } else { 0i64 },
                if chat.pinned { 1i64 } else { 0i64 },
                if chat.muted { 1i64 } else { 0i64 },
                if chat.archived { 1i64 } else { 0i64 },
                avatar_url,
                if chat.favorite { 1i64 } else { 0i64 },
                if chat.blocked { 1i64 } else { 0i64 },
                chat.pinned_message_id,
                if unread_known { 1i64 } else { 0i64 },
            ],
        )?;

        let updated = conn.query_row(
            &chat_row_sql(),
            params![chat.jid],
            Self::map_chat_row,
        )?;

        Ok(updated)
    }

    pub fn list_chats(&self) -> Result<Vec<ChatSummary>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(&format!(
            r#"
            SELECT jid,
                   -- 0@s.whatsapp.net is WhatsApp's own service account (security notices).
                   CASE WHEN jid = '0@s.whatsapp.net' THEN 'WhatsApp' ELSE name END,
                   last_message, timestamp, unread, is_group, pinned, muted, archived, avatar_url, favorite, blocked, pinned_message_id,
                   {LAST_STATUS_SQL}
            FROM chats
            WHERE jid != 'status@broadcast'
            ORDER BY pinned DESC, timestamp DESC
            "#
        ))?;
        let rows = stmt.query_map([], Self::map_chat_row)?;

        let mut chats = Vec::new();
        for row in rows {
            chats.push(row?);
        }
        Ok(chats)
    }

    pub fn upsert_message(&self, msg: &ChatMessage) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let buttons_json = msg
            .buttons
            .as_ref()
            .filter(|b| !b.is_empty())
            .and_then(|b| serde_json::to_string(b).ok());
        let mentions_json = msg
            .mentions
            .as_ref()
            .filter(|m| !m.is_empty())
            .and_then(|m| serde_json::to_string(m).ok());
        let receipt_status = match msg.receipt_status.as_str() {
            _ if msg.from_me && Self::is_self_chat_conn(&conn, &msg.chat_jid) => "read",
            "read" => "read",
            "delivered" => "delivered",
            _ => "sent",
        };
        conn.execute(
            r#"
            INSERT INTO messages (
                id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                quoted_id, quoted_sender, quoted_text, receipt_status,
                edited, revoked, forwarded, mentions_json,
                link_title, link_description, link_url
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25)
            ON CONFLICT(chat_jid, id) DO UPDATE SET
                sender_name = CASE
                    WHEN excluded.sender_name != '' THEN excluded.sender_name
                    ELSE messages.sender_name
                END,
                kind = excluded.kind,
                text = CASE
                    WHEN messages.revoked = 1 OR excluded.revoked = 1 THEN NULL
                    ELSE COALESCE(excluded.text, messages.text)
                END,
                media_data_url = CASE
                    WHEN messages.revoked = 1 OR excluded.revoked = 1 THEN NULL
                    WHEN messages.media_data_url IS NOT NULL AND excluded.media_data_url IS NOT NULL
                         AND LENGTH(messages.media_data_url) > LENGTH(excluded.media_data_url)
                    THEN messages.media_data_url
                    ELSE COALESCE(excluded.media_data_url, messages.media_data_url)
                END,
                audio_data_url = CASE
                    WHEN messages.revoked = 1 OR excluded.revoked = 1 THEN NULL
                    ELSE COALESCE(excluded.audio_data_url, messages.audio_data_url)
                END,
                mime = COALESCE(excluded.mime, messages.mime),
                file_name = COALESCE(excluded.file_name, messages.file_name),
                starred = messages.starred OR excluded.starred,
                buttons_json = COALESCE(excluded.buttons_json, messages.buttons_json),
                quoted_id = COALESCE(excluded.quoted_id, messages.quoted_id),
                quoted_sender = COALESCE(excluded.quoted_sender, messages.quoted_sender),
                quoted_text = COALESCE(excluded.quoted_text, messages.quoted_text),
                receipt_status = CASE
                    WHEN messages.receipt_status = 'read' OR excluded.receipt_status = 'read' THEN 'read'
                    WHEN messages.receipt_status = 'delivered' OR excluded.receipt_status = 'delivered' THEN 'delivered'
                    ELSE 'sent'
                END,
                edited = messages.edited OR excluded.edited,
                revoked = messages.revoked OR excluded.revoked,
                forwarded = messages.forwarded OR excluded.forwarded,
                mentions_json = COALESCE(excluded.mentions_json, messages.mentions_json),
                link_title = COALESCE(excluded.link_title, messages.link_title),
                link_description = COALESCE(excluded.link_description, messages.link_description),
                link_url = COALESCE(excluded.link_url, messages.link_url)
            "#,
            params![
                msg.id,
                msg.chat_jid,
                msg.sender_jid,
                msg.sender_name,
                if msg.from_me { 1i64 } else { 0i64 },
                msg.timestamp,
                msg.kind,
                msg.text,
                msg.media_data_url,
                msg.audio_data_url,
                msg.mime,
                msg.file_name,
                if msg.starred { 1i64 } else { 0i64 },
                buttons_json,
                msg.quoted_id,
                msg.quoted_sender,
                msg.quoted_text,
                receipt_status,
                if msg.edited { 1i64 } else { 0i64 },
                if msg.revoked { 1i64 } else { 0i64 },
                if msg.forwarded { 1i64 } else { 0i64 },
                mentions_json,
                msg.link_title,
                msg.link_description,
                msg.link_url,
            ],
        )?;
        Ok(())
    }

    /// Upgrade receipt status for one or more messages in a chat.
    /// Strictly monotonic: `"sent" -> "delivered" -> "read"`, never downgrading.
    /// Apply a delivery or read receipt. Messages are found by id in any chat (a receipt may
    /// name the chat by its LID or PN form). In one-to-one chats the receipt also covers every
    /// earlier message this account sent, as WhatsApp does: the contact opened the chat.
    /// Returns, per chat, the newest timestamp the receipt reached.
    pub fn update_messages_receipt_status(
        &self,
        _chat_jid: &str,
        message_ids: &[String],
        status: &str,
    ) -> Result<Vec<(String, i64)>> {
        if message_ids.is_empty() || !matches!(status, "delivered" | "read") {
            return Ok(Vec::new());
        }
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut reach: HashMap<String, i64> = HashMap::new();
        {
            let mut find = tx.prepare(
                "SELECT chat_jid, timestamp FROM messages WHERE id = ?1 AND from_me = 1",
            )?;
            for msg_id in message_ids {
                let clean_id = msg_id.trim();
                if clean_id.is_empty() {
                    continue;
                }
                let rows = find.query_map(params![clean_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })?;
                for row in rows.flatten() {
                    let e = reach.entry(row.0).or_insert(row.1);
                    *e = (*e).max(row.1);
                }
            }
        }
        for (chat, ts) in &reach {
            let one_to_one = !chat.ends_with("@g.us") && !chat.ends_with("@newsletter");
            let sql = match (status, one_to_one) {
                ("read", true) => "UPDATE messages SET receipt_status = 'read' WHERE chat_jid = ?1 AND from_me = 1 AND timestamp <= ?2 AND receipt_status != 'read'",
                (_, true) => "UPDATE messages SET receipt_status = 'delivered' WHERE chat_jid = ?1 AND from_me = 1 AND timestamp <= ?2 AND receipt_status = 'sent'",
                _ => continue,
            };
            tx.execute(sql, params![chat, ts])?;
        }
        for msg_id in message_ids {
            let clean_id = msg_id.trim();
            let sql = if status == "read" {
                "UPDATE messages SET receipt_status = 'read' WHERE id = ?1 AND from_me = 1 AND receipt_status != 'read'"
            } else {
                "UPDATE messages SET receipt_status = 'delivered' WHERE id = ?1 AND from_me = 1 AND receipt_status = 'sent'"
            };
            tx.execute(sql, params![clean_id])?;
        }
        tx.commit()?;
        Ok(reach.into_iter().collect())
    }

    /// One-time repair: in one-to-one chats, everything this account sent before its newest
    /// read (or delivered) message has been read (or delivered) too.
    pub fn repair_receipt_statuses(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut n = conn.execute(
            r#"
            UPDATE messages SET receipt_status = 'read'
            WHERE from_me = 1 AND receipt_status != 'read'
              AND chat_jid NOT LIKE '%@g.us' AND chat_jid NOT LIKE '%@newsletter'
              AND timestamp <= (SELECT MAX(m2.timestamp) FROM messages m2
                                WHERE m2.chat_jid = messages.chat_jid AND m2.from_me = 1
                                  AND m2.receipt_status = 'read')
            "#,
            [],
        )?;
        n += conn.execute(
            r#"
            UPDATE messages SET receipt_status = 'delivered'
            WHERE from_me = 1 AND receipt_status = 'sent'
              AND chat_jid NOT LIKE '%@g.us' AND chat_jid NOT LIKE '%@newsletter'
              AND timestamp <= (SELECT MAX(m2.timestamp) FROM messages m2
                                WHERE m2.chat_jid = messages.chat_jid AND m2.from_me = 1
                                  AND m2.receipt_status IN ('read', 'delivered'))
            "#,
            [],
        )?;
        Ok(n)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_reaction(
        &self,
        chat_jid: &str,
        message_id: &str,
        sender_jid: &str,
        sender_name: &str,
        from_me: bool,
        emoji: &str,
        ts: i64,
    ) -> Result<()> {
        let norm_chat = normalize_jid(chat_jid);
        let clean_msg_id = message_id.trim();
        let norm_sender = if sender_jid.trim() == "me" {
            "me".to_string()
        } else {
            normalize_jid(sender_jid)
        };
        if norm_chat.is_empty() || clean_msg_id.is_empty() || norm_sender.is_empty() {
            return Ok(());
        }
        let clean_emoji = emoji.trim();
        let conn = self.conn.lock().expect("db mutex poisoned");
        if clean_emoji.is_empty() {
            conn.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1 AND message_id = ?2 AND sender_jid = ?3",
                params![&norm_chat, clean_msg_id, &norm_sender],
            )?;
        } else {
            conn.execute(
                r#"
                INSERT INTO message_reactions (
                    chat_jid, message_id, sender_jid, sender_name, from_me, emoji, timestamp
                )
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT(chat_jid, message_id, sender_jid) DO UPDATE SET
                    sender_name = CASE
                        WHEN excluded.sender_name != '' THEN excluded.sender_name
                        ELSE message_reactions.sender_name
                    END,
                    from_me = excluded.from_me,
                    emoji = excluded.emoji,
                    timestamp = excluded.timestamp
                "#,
                params![
                    &norm_chat,
                    clean_msg_id,
                    &norm_sender,
                    sender_name,
                    if from_me { 1i64 } else { 0i64 },
                    clean_emoji,
                    ts,
                ],
            )?;
        }
        Ok(())
    }

    fn get_reactions_for_messages_conn(
        conn: &Connection,
        chat_jid: &str,
        msg_ids: &[String],
    ) -> Result<HashMap<String, Vec<MessageReaction>>> {
        let mut map: HashMap<String, Vec<MessageReaction>> = HashMap::new();
        if msg_ids.is_empty() {
            return Ok(map);
        }
        let norm_chat = normalize_jid(chat_jid);
        let mut stmt = conn.prepare(
            r#"
            SELECT message_id, emoji, sender_jid, sender_name, from_me
            FROM message_reactions
            WHERE chat_jid = ?1
            ORDER BY timestamp ASC
            "#,
        )?;
        let id_set: HashSet<&str> = msg_ids.iter().map(String::as_str).collect();
        let rows = stmt.query_map(params![&norm_chat], |row| {
            Ok((
                row.get::<_, String>(0)?,
                MessageReaction {
                    emoji: row.get(1)?,
                    sender_jid: row.get(2)?,
                    sender_name: row.get(3)?,
                    from_me: row.get::<_, i64>(4)? != 0,
                },
            ))
        })?;
        for row in rows {
            let (mid, reaction) = row?;
            if id_set.contains(mid.as_str()) {
                map.entry(mid).or_default().push(reaction);
            }
        }
        Ok(map)
    }

    pub fn get_reactions_for_messages(
        &self,
        chat_jid: &str,
        msg_ids: &[String],
    ) -> Result<HashMap<String, Vec<MessageReaction>>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Self::get_reactions_for_messages_conn(&conn, chat_jid, msg_ids)
    }

    fn attach_reactions_conn(conn: &Connection, chat_jid: &str, messages: &mut [ChatMessage]) {
        if messages.is_empty() {
            return;
        }
        let ids: Vec<String> = messages.iter().map(|m| m.id.clone()).collect();
        if let Ok(mut map) = Self::get_reactions_for_messages_conn(conn, chat_jid, &ids) {
            for msg in messages.iter_mut() {
                if let Some(rx) = map.remove(&msg.id) {
                    msg.reactions = rx;
                }
            }
        }
    }

    fn attach_reactions_single_conn(conn: &Connection, msg: &mut ChatMessage) {
        let ids = [msg.id.clone()];
        if let Ok(mut map) = Self::get_reactions_for_messages_conn(conn, &msg.chat_jid, &ids) {
            if let Some(rx) = map.remove(&msg.id) {
                msg.reactions = rx;
            }
        }
    }

    pub fn mark_message_revoked(
        &self,
        chat_jid: &str,
        message_id: &str,
    ) -> Result<Option<ChatMessage>> {
        let norm = normalize_jid(chat_jid);
        let clean_id = message_id.trim();
        if clean_id.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        if !norm.is_empty() {
            targets.insert(norm.clone());
            Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        }
        let mut matched_chat: Option<String> = None;
        for target in &targets {
            let rows = conn.execute(
                r#"
                UPDATE messages
                SET revoked = 1,
                    text = NULL,
                    media_data_url = NULL,
                    audio_data_url = NULL,
                    raw_proto = NULL
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![target, clean_id],
            )?;
            if rows > 0 && matched_chat.is_none() {
                matched_chat = Some(target.clone());
            }
        }
        let Some(hit_chat) = matched_chat else {
            return Ok(None);
        };
        let mut updated = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![&hit_chat, clean_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = updated {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(updated)
    }

    pub fn apply_message_edit(
        &self,
        chat_jid: &str,
        message_id: &str,
        new_text: &str,
    ) -> Result<Option<ChatMessage>> {
        let norm = normalize_jid(chat_jid);
        let clean_id = message_id.trim();
        if clean_id.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        if !norm.is_empty() {
            targets.insert(norm.clone());
            Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        }
        let mut matched_chat: Option<String> = None;
        for target in &targets {
            let rows = conn.execute(
                "UPDATE messages SET text = ?1, edited = 1 WHERE chat_jid = ?2 AND id = ?3",
                params![new_text, target, clean_id],
            )?;
            if rows > 0 && matched_chat.is_none() {
                matched_chat = Some(target.clone());
            }
        }
        let Some(hit_chat) = matched_chat else {
            return Ok(None);
        };
        let mut updated = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![&hit_chat, clean_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = updated {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(updated)
    }

    pub fn delete_message_local(&self, chat_jid: &str, message_id: &str) -> Result<()> {
        let norm = normalize_jid(chat_jid);
        let clean_id = message_id.trim();
        if clean_id.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::new();
        if !norm.is_empty() {
            targets.insert(norm.clone());
            Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        }
        for target in &targets {
            conn.execute(
                "DELETE FROM messages WHERE chat_jid = ?1 AND id = ?2",
                params![target, clean_id],
            )?;
            conn.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1 AND message_id = ?2",
                params![target, clean_id],
            )?;
        }
        Ok(())
    }

    pub fn get_recent_incoming_message_ids(
        &self,
        chat_jid: &str,
        limit: usize,
    ) -> Result<Vec<(String, String)>> {
        let norm = normalize_jid(chat_jid);
        let limit = limit.clamp(1, 50) as i64;
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT id, sender_jid
            FROM messages
            WHERE chat_jid = ?1 AND from_me = 0
            ORDER BY timestamp DESC, rowid DESC
            LIMIT ?2
            "#,
        )?;
        let rows = stmt.query_map(params![&norm, limit], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_message_by_id(&self, message_id: &str) -> Result<Option<ChatMessage>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut msg = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE id = ?1
                LIMIT 1
                "#,
                params![message_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = msg {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(msg)
    }

    pub fn get_message_by_chat_and_id(
        &self,
        chat_jid: &str,
        message_id: &str,
    ) -> Result<Option<ChatMessage>> {
        let norm = normalize_jid(chat_jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut msg = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                LIMIT 1
                "#,
                params![&norm, message_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = msg {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(msg)
    }

    /// The chat with yourself has nobody else to read it: WhatsApp shows it as read.
    fn is_self_chat_conn(conn: &Connection, chat_jid: &str) -> bool {
        chat_jid.strip_suffix("@s.whatsapp.net").is_some_and(|user| {
            conn.query_row(
                "SELECT 1 FROM meta WHERE key = 'account_user' AND value = ?1",
                params![user],
                |_| Ok(()),
            )
            .is_ok()
        })
    }

    pub fn mark_self_chat_read(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Ok(conn.execute(
            "UPDATE messages SET receipt_status = 'read'
             WHERE chat_jid = (SELECT value || '@s.whatsapp.net' FROM meta WHERE key = 'account_user')
               AND from_me = 1 AND receipt_status != 'read'",
            [],
        )?)
    }

    pub fn save_hd_copy(&self, parent_id: &str, child_id: &str, raw: &[u8]) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT OR REPLACE INTO hd_media (parent_id, child_id, raw_proto) VALUES (?1, ?2, ?3)",
            params![parent_id, child_id, raw],
        )?;
        Ok(())
    }

    pub fn hd_copy(&self, parent_id: &str) -> Option<Vec<u8>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row("SELECT raw_proto FROM hd_media WHERE parent_id = ?1", params![parent_id], |row| row.get(0))
            .optional()
            .ok()
            .flatten()
    }

    /// Chat, id and raw message of every stored photo and video.
    pub fn media_raw_messages(&self) -> Result<Vec<(String, String, Vec<u8>)>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            "SELECT chat_jid, id, raw_proto FROM messages
             WHERE kind IN ('image', 'video', 'gif') AND raw_proto IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Joins copies stored as separate messages (chat, id, parent id, HD message) with the
    /// message they belong to. A copy whose message is not here stays as it is.
    pub fn merge_companions(&self, copies: &[(String, String, String, Option<Vec<u8>>)]) -> Result<usize> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut merged = 0;
        for (chat, id, parent, hd) in copies {
            let parent_here = tx
                .query_row(
                    "SELECT 1 FROM messages WHERE chat_jid = ?1 AND id = ?2",
                    params![chat, parent],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !parent_here || id == parent {
                continue;
            }
            if let Some(raw) = hd {
                tx.execute(
                    "INSERT OR REPLACE INTO hd_media (parent_id, child_id, raw_proto) VALUES (?1, ?2, ?3)",
                    params![parent, id, raw],
                )?;
                tx.execute(
                    "UPDATE messages SET media_data_url = c.media_data_url
                     FROM (SELECT kind, media_data_url FROM messages WHERE chat_jid = ?1 AND id = ?3) AS c
                     WHERE messages.chat_jid = ?1 AND messages.id = ?2 AND messages.revoked = 0
                       AND messages.kind = c.kind AND c.media_data_url IS NOT NULL
                       AND LENGTH(c.media_data_url) > LENGTH(COALESCE(messages.media_data_url, ''))",
                    params![chat, parent, id],
                )?;
            }
            tx.execute(
                "UPDATE messages SET starred = 1 WHERE chat_jid = ?1 AND id = ?2
                   AND EXISTS (SELECT 1 FROM messages WHERE chat_jid = ?1 AND id = ?3 AND starred = 1)",
                params![chat, parent, id],
            )?;
            tx.execute(
                "UPDATE OR IGNORE message_reactions SET message_id = ?2 WHERE chat_jid = ?1 AND message_id = ?3",
                params![chat, parent, id],
            )?;
            tx.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1 AND message_id = ?2",
                params![chat, id],
            )?;
            tx.execute(
                "UPDATE messages SET quoted_id = ?2 WHERE chat_jid = ?1 AND quoted_id = ?3",
                params![chat, parent, id],
            )?;
            merged += tx.execute("DELETE FROM messages WHERE chat_jid = ?1 AND id = ?2", params![chat, id])?;
        }
        tx.commit()?;
        Ok(merged)
    }

    /// Whether this id was stored in any form: message, status, call or HD copy.
    pub fn knows_message(&self, id: &str) -> bool {
        let conn = self.read_conn();
        conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM messages WHERE id = ?1)
                 OR EXISTS (SELECT 1 FROM statuses WHERE id = ?1)
                 OR EXISTS (SELECT 1 FROM calls WHERE id = ?1)
                 OR EXISTS (SELECT 1 FROM hd_media WHERE child_id = ?1)",
            params![id],
            |row| row.get(0),
        )
        .unwrap_or(true)
    }

    /// Id, direction and time of the first message of a chat after `ts`.
    pub fn first_message_after(&self, chat_jid: &str, ts: i64) -> Option<(String, bool, i64)> {
        let conn = self.read_conn();
        conn.query_row(
            "SELECT id, from_me, timestamp FROM messages
             WHERE chat_jid = ?1 AND timestamp > ?2 AND kind != 'system'
             ORDER BY timestamp ASC LIMIT 1",
            params![chat_jid, ts],
            |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0, row.get(2)?)),
        )
        .optional()
        .ok()
        .flatten()
    }

    pub fn link_preview(&self, url: &str) -> Option<(String, i64)> {
        let conn = self.read_conn();
        conn.query_row("SELECT data, fetched_at FROM link_previews WHERE url = ?1", params![url], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()
        .ok()
        .flatten()
    }

    pub fn save_link_preview(&self, url: &str, data: &str) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT OR REPLACE INTO link_previews (url, data, fetched_at) VALUES (?1, ?2, ?3)",
            params![url, data, now_secs()],
        )?;
        Ok(())
    }

    pub fn save_message_raw(&self, chat_jid: &str, message_id: &str, raw: &[u8]) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "UPDATE messages SET raw_proto = ?1 WHERE chat_jid = ?2 AND id = ?3",
            params![raw, chat_jid, message_id],
        )?;
        Ok(())
    }

    pub fn get_message_raw(&self, chat_jid: &str, message_id: &str) -> Result<Option<Vec<u8>>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let raw: Option<Option<Vec<u8>>> = conn
            .query_row(
                "SELECT raw_proto FROM messages WHERE chat_jid = ?1 AND id = ?2",
                params![chat_jid, message_id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw.flatten().filter(|b| !b.is_empty()))
    }

    pub fn update_message_media(
        &self,
        chat_jid: &str,
        message_id: &str,
        media_data_url: Option<&str>,
        audio_data_url: Option<&str>,
    ) -> Result<Option<ChatMessage>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            r#"
            UPDATE messages
            SET media_data_url = COALESCE(?1, media_data_url),
                audio_data_url = COALESCE(?2, audio_data_url)
            WHERE chat_jid = ?3 AND id = ?4
            "#,
            params![media_data_url, audio_data_url, chat_jid, message_id],
        )?;
        let mut updated = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![chat_jid, message_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = updated {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(updated)
    }

    pub fn list_video_raw_messages(&self) -> Result<Vec<(String, String, Vec<u8>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT chat_jid, id, raw_proto
            FROM messages
            WHERE kind = 'video' AND raw_proto IS NOT NULL
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn update_message_kind(
        &self,
        chat_jid: &str,
        message_id: &str,
        kind: &str,
    ) -> Result<Option<ChatMessage>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "UPDATE messages SET kind = ?1 WHERE chat_jid = ?2 AND id = ?3",
            params![kind, chat_jid, message_id],
        )?;
        let mut updated = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![chat_jid, message_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = updated {
            Self::attach_reactions_single_conn(&conn, m);
        }
        Ok(updated)
    }

    pub fn list_raw_messages_for_backfill(&self) -> Result<Vec<(String, String, String, Vec<u8>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT chat_jid, id, kind, raw_proto
            FROM messages
            WHERE raw_proto IS NOT NULL
              AND ((kind IN ('video', 'image') AND media_data_url IS NULL) OR kind = 'unsupported')
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_media_missing_thumb(&self) -> Result<Vec<(String, String, String, Vec<u8>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT chat_jid, id, kind, raw_proto
            FROM messages
            WHERE kind IN ('video', 'image')
              AND raw_proto IS NOT NULL
              AND (media_data_url IS NULL OR media_data_url = '')
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_unsupported_raw_messages(&self) -> Result<Vec<(String, String, Vec<u8>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT chat_jid, id, raw_proto
            FROM messages
            WHERE kind = 'unsupported' AND raw_proto IS NOT NULL
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_chat_timestamp(&self, chat_jid: &str) -> Result<Option<i64>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let ts = conn
            .query_row(
                "SELECT timestamp FROM chats WHERE jid = ?1",
                params![chat_jid],
                |row| row.get::<_, i64>(0),
            )
            .optional()?;
        Ok(ts)
    }

    pub fn list_chats_with_unsupported_missing_proto(
        &self,
        limit: usize,
    ) -> Result<Vec<(String, String, bool, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let limit = limit.clamp(1, 100) as i64;
        let mut stmt = conn.prepare(
            r#"
            SELECT chat_jid, id, from_me, timestamp
            FROM (
                SELECT chat_jid, id, from_me, timestamp,
                       ROW_NUMBER() OVER (PARTITION BY chat_jid ORDER BY timestamp DESC, rowid DESC) AS rn
                FROM messages
                WHERE kind = 'unsupported' AND raw_proto IS NULL
            )
            WHERE rn = 1
            ORDER BY timestamp DESC
            LIMIT ?1
            "#,
        )?;
        let rows = stmt.query_map(params![limit], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
                row.get::<_, i64>(3)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_anchor_message_for_chat(
        &self,
        chat_jid: &str,
    ) -> Result<Option<(String, bool, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let anchor = conn
            .query_row(
                r#"
                SELECT id, from_me, timestamp
                FROM messages
                WHERE chat_jid = ?1
                  AND kind != 'system'
                ORDER BY timestamp ASC, rowid ASC
                LIMIT 1
                "#,
                params![chat_jid],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        Ok(anchor)
    }

    pub fn set_chat_anchor(
        &self,
        jid: &str,
        msg_id: &str,
        from_me: bool,
        ts: i64,
    ) -> Result<()> {
        let norm = normalize_jid(jid);
        let clean_id = msg_id.trim();
        if norm.is_empty() || clean_id.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            r#"
            UPDATE chats
            SET anchor_msg_id = ?1,
                anchor_from_me = ?2,
                anchor_ts = ?3
            WHERE jid = ?4
              AND (
                  anchor_msg_id IS NULL
                  OR anchor_msg_id = ''
                  OR anchor_ts <= 0
                  OR (?3 > 0 AND ?3 < anchor_ts)
              )
            "#,
            params![clean_id, if from_me { 1i64 } else { 0i64 }, ts, &norm],
        )?;
        Ok(())
    }

    pub fn get_chat_anchor(&self, jid: &str) -> Result<Option<(String, bool, i64)>> {
        let norm = normalize_jid(jid);
        if norm.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let row = conn
            .query_row(
                r#"
                SELECT anchor_msg_id, anchor_from_me, anchor_ts
                FROM chats
                WHERE jid = ?1
                  AND anchor_msg_id IS NOT NULL
                  AND anchor_msg_id != ''
                "#,
                params![&norm],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)? != 0,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        Ok(row)
    }

    /// Delete sandwiched `unsupported` album container stubs that sit within 10s of an image/video
    /// from the same sender in the same chat.
    pub fn cleanup_album_stubs(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let deleted = conn.execute(
            r#"
            DELETE FROM messages
            WHERE kind = 'unsupported'
              AND (text IS NULL OR text = '')
              AND EXISTS (
                  SELECT 1
                  FROM messages m2
                  WHERE m2.chat_jid = messages.chat_jid
                    AND m2.sender_jid = messages.sender_jid
                    AND m2.kind IN ('image', 'video')
                    AND ABS(m2.timestamp - messages.timestamp) <= 10
              )
            "#,
            [],
        )?;
        Ok(deleted)
    }

    pub fn update_message_text_kind(
        &self,
        chat_jid: &str,
        message_id: &str,
        kind: &str,
        text: Option<&str>,
        media_data_url: Option<&str>,
        mime: Option<&str>,
        buttons: Option<&[String]>,
    ) -> Result<(Option<ChatMessage>, Option<ChatSummary>)> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let buttons_json = buttons
            .filter(|b| !b.is_empty())
            .and_then(|b| serde_json::to_string(b).ok());
        conn.execute(
            r#"
            UPDATE messages
            SET kind = ?1,
                text = COALESCE(?2, text),
                media_data_url = COALESCE(?3, media_data_url),
                mime = COALESCE(?4, mime),
                buttons_json = COALESCE(?5, buttons_json)
            WHERE chat_jid = ?6 AND id = ?7
            "#,
            params![kind, text, media_data_url, mime, buttons_json, chat_jid, message_id],
        )?;
        let mut updated_msg = conn
            .query_row(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM messages
                WHERE chat_jid = ?1 AND id = ?2
                "#,
                params![chat_jid, message_id],
                Self::map_message_row,
            )
            .optional()?;
        if let Some(ref mut m) = updated_msg {
            Self::attach_reactions_single_conn(&conn, m);
        }

        let preview: String = if kind == "poll" {
            match text.map(str::trim).filter(|s| !s.is_empty()) {
                Some(q) => format!("📊 {q}"),
                None => "📊 Encuesta".to_string(),
            }
        } else {
            text.filter(|s| !s.is_empty())
                .unwrap_or(match kind {
                    "image" => "Foto",
                    "video" => "Video",
                    "gif" => "GIF",
                    "audio" => "Nota de voz",
                    "sticker" => "Sticker",
                    "audio_sticker" => "Sticker con sonido",
                    "document" => "Documento",
                    _ => "Mensaje",
                })
                .to_string()
        };
        let chat_rows = conn.execute(
            "UPDATE chats SET last_message = ?1 WHERE jid = ?2 AND last_message IN ('Message', 'Mensaje')",
            params![&preview, chat_jid],
        )?;
        let updated_chat = if chat_rows > 0 {
            Self::get_chat_conn(&conn, chat_jid)?
        } else {
            None
        };

        Ok((updated_msg, updated_chat))
    }

    pub fn search_messages(&self, query: &str, limit: usize) -> Result<Vec<ChatMessage>> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let limit = limit.clamp(1, 500) as i64;
        let mut stmt = conn.prepare(
            r#"
            SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                   kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                   quoted_id, quoted_sender, quoted_text, receipt_status,
                   edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
            FROM messages
            WHERE revoked = 0 AND (
                text LIKE '%' || ?1 || '%' ESCAPE '\'
                OR file_name LIKE '%' || ?1 || '%' ESCAPE '\'
                OR sender_name LIKE '%' || ?1 || '%' ESCAPE '\'
            )
            ORDER BY timestamp DESC, rowid DESC
            LIMIT ?2
            "#,
        )?;
        // Treat `%` and `_` typed by the user as literal characters, not wildcards.
        let pattern = trimmed
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let rows = stmt.query_map(params![pattern, limit], Self::map_message_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_messages(
        &self,
        chat_jid: &str,
        limit: usize,
        before_timestamp: Option<i64>,
        before_id: Option<&str>,
    ) -> Result<Vec<ChatMessage>> {
        let conn = self.read_conn();
        let limit = limit.clamp(1, 500) as i64;
        let mut messages = Vec::new();
        if let Some(ts) = before_timestamp {
            let mut stmt = conn.prepare(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM (
                    SELECT rowid AS _rid, * FROM messages
                    WHERE chat_jid = ?1 AND timestamp <= ?2
                      AND (timestamp < ?2 OR rowid < (
                        SELECT rowid FROM messages WHERE chat_jid = ?1 AND id = ?4 AND timestamp = ?2
                      ))
                    ORDER BY timestamp DESC, rowid DESC
                    LIMIT ?3
                )
                ORDER BY timestamp ASC, _rid ASC
                "#,
            )?;
            let rows = stmt.query_map(params![chat_jid, ts, limit, before_id], Self::map_message_row)?;
            for row in rows {
                messages.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                r#"
                SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                       kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                       quoted_id, quoted_sender, quoted_text, receipt_status,
                       edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
                FROM (
                    SELECT rowid AS _rid, * FROM messages
                    WHERE chat_jid = ?1
                    ORDER BY timestamp DESC, rowid DESC
                    LIMIT ?2
                )
                ORDER BY timestamp ASC, _rid ASC
                "#,
            )?;
            let rows = stmt.query_map(params![chat_jid, limit], Self::map_message_row)?;
            for row in rows {
                messages.push(row?);
            }
        }
        Self::attach_reactions_conn(&conn, chat_jid, &mut messages);
        Ok(messages)
    }

    /// Return up to 1000 media, document, or link messages for a chat, newest first.
    /// GIFs (`kind = 'gif'`) are intentionally excluded from the Multimedia gallery.
    pub fn get_chat_media_index(&self, chat_jid: &str) -> Result<Vec<ChatMessage>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                   kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                   quoted_id, quoted_sender, quoted_text, receipt_status,
                   edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
            FROM messages
            WHERE chat_jid = ?1
              AND revoked = 0
              AND (
                  kind IN ('image', 'video', 'document')
                  OR (text IS NOT NULL AND (text LIKE '%http://%' OR text LIKE '%https://%'))
              )
            ORDER BY timestamp DESC, rowid DESC
            LIMIT 1000
            "#,
        )?;
        let rows = stmt.query_map(params![chat_jid], Self::map_message_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn mark_chat_read(&self, chat_jid: &str) -> Result<Option<ChatSummary>> {
        let norm = normalize_jid(chat_jid);
        if norm.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let rows = conn.execute(
            "UPDATE chats SET unread = 0, last_read_ts = MAX(last_read_ts, timestamp) WHERE jid = ?1",
            params![&norm],
        )?;
        if rows > 0 {
            Self::get_chat_conn(&conn, &norm)
        } else {
            Ok(None)
        }
    }

    /// Mark a chat as read up to `read_ts` (Unix seconds), e.g. when another device of the
    /// account read it. Messages newer than that point stay unread.
    pub fn mark_chat_read_until(&self, chat_jid: &str, read_ts: i64) -> Result<Option<ChatSummary>> {
        let norm = normalize_jid(chat_jid);
        if norm.is_empty() || read_ts <= 0 {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let rows = conn.execute(
            r#"
            UPDATE chats SET
                last_read_ts = MAX(last_read_ts, ?2),
                unread = CASE
                    WHEN timestamp <= ?2 THEN 0
                    ELSE MIN(unread, (
                        SELECT COUNT(*) FROM messages m
                        WHERE m.chat_jid = chats.jid AND m.from_me = 0
                          AND m.kind != 'system' AND m.timestamp > ?2
                    ))
                END
            WHERE jid = ?1
            "#,
            params![&norm, read_ts],
        )?;
        if rows > 0 {
            Self::get_chat_conn(&conn, &norm)
        } else {
            Ok(None)
        }
    }

    /// Chats (and the newest timestamp) that contain any of the given message ids.
    pub fn chats_for_message_ids(&self, ids: &[String]) -> Vec<(String, i64)> {
        if ids.is_empty() {
            return Vec::new();
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut found: HashMap<String, i64> = HashMap::new();
        if let Ok(mut stmt) = conn.prepare("SELECT chat_jid, timestamp FROM messages WHERE id = ?1") {
            for id in ids {
                if let Ok(rows) =
                    stmt.query_map(params![id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))
                {
                    for (chat, ts) in rows.flatten() {
                        let entry = found.entry(chat).or_insert(ts);
                        *entry = (*entry).max(ts);
                    }
                }
            }
        }
        found.into_iter().collect()
    }

    pub fn message_count(&self, chat_jid: &str) -> Result<i64> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Ok(conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE chat_jid = ?1",
            params![chat_jid],
            |row| row.get(0),
        )?)
    }

    pub fn message_exists(&self, chat_jid: &str, message_id: &str) -> bool {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row(
            "SELECT 1 FROM messages WHERE chat_jid = ?1 AND id = ?2 LIMIT 1",
            params![chat_jid, message_id],
            |_| Ok(()),
        )
        .optional()
        .ok()
        .flatten()
        .is_some()
    }

    /// One-time repair of unread counters inflated by re-delivered messages: a chat can never
    /// have more unread messages than it received after the user's own last message.
    pub fn repair_inflated_unread_counts(&self) -> Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let changed = conn.execute(
            r#"
            UPDATE chats SET unread = (
                SELECT COUNT(*) FROM messages m
                WHERE m.chat_jid = chats.jid AND m.from_me = 0 AND m.kind != 'system'
                  AND m.timestamp > COALESCE((
                      SELECT MAX(timestamp) FROM messages me
                      WHERE me.chat_jid = chats.jid AND me.from_me = 1
                  ), 0)
            )
            WHERE unread > 0
              AND EXISTS (SELECT 1 FROM messages x WHERE x.chat_jid = chats.jid)
              AND unread > (
                SELECT COUNT(*) FROM messages m
                WHERE m.chat_jid = chats.jid AND m.from_me = 0 AND m.kind != 'system'
                  AND m.timestamp > COALESCE((
                      SELECT MAX(timestamp) FROM messages me
                      WHERE me.chat_jid = chats.jid AND me.from_me = 1
                  ), 0)
              )
            "#,
            [],
        )?;
        Ok(changed)
    }

    pub fn mark_chat_unread(&self, chat_jid: &str) -> Result<Option<ChatSummary>> {
        let norm = normalize_jid(chat_jid);
        if norm.is_empty() {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let rows = conn.execute(
            "UPDATE chats SET unread = MAX(unread, 1) WHERE jid = ?1",
            params![&norm],
        )?;
        if rows > 0 {
            Self::get_chat_conn(&conn, &norm)
        } else {
            Ok(None)
        }
    }

    pub fn list_starred(&self) -> Result<Vec<ChatMessage>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            r#"
            SELECT id, chat_jid, sender_jid, sender_name, from_me, timestamp,
                   kind, text, media_data_url, audio_data_url, mime, file_name, starred, buttons_json,
                   quoted_id, quoted_sender, quoted_text, receipt_status,
                   edited, revoked, forwarded, mentions_json, link_title, link_description, link_url
            FROM messages
            WHERE starred = 1
            ORDER BY timestamp DESC
            LIMIT 200
            "#,
        )?;
        let rows = stmt.query_map([], Self::map_message_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn save_sticker(&self, sticker: &SavedSticker, raw_proto: Option<&[u8]>) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            r#"
            INSERT INTO saved_stickers (id, media_data_url, audio_data_url, is_animated, raw_proto, saved_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6)
            ON CONFLICT(id) DO UPDATE SET
                media_data_url = excluded.media_data_url,
                audio_data_url = COALESCE(excluded.audio_data_url, saved_stickers.audio_data_url),
                is_animated = excluded.is_animated,
                raw_proto = COALESCE(excluded.raw_proto, saved_stickers.raw_proto),
                saved_at = excluded.saved_at
            "#,
            params![
                sticker.id,
                sticker.media_data_url,
                sticker.audio_data_url,
                if sticker.is_animated { 1i64 } else { 0i64 },
                raw_proto,
                sticker.saved_at,
            ],
        )?;
        Ok(())
    }

    /// Fill "Recientes" with the stickers this account sent most recently (one per image),
    /// the same way WhatsApp keeps a recent-stickers row.
    pub fn seed_saved_stickers_from_messages(&self, limit: usize) -> Result<usize> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let limit = limit.clamp(1, 100) as i64;
        let inserted = conn.execute(
            r#"
            INSERT OR IGNORE INTO saved_stickers (id, media_data_url, audio_data_url, is_animated, raw_proto, saved_at)
            SELECT 'rec:' || id, media_data_url, audio_data_url, 0, raw_proto, ts
            FROM (
                SELECT id, media_data_url, audio_data_url, raw_proto, MAX(timestamp) AS ts
                FROM messages
                WHERE kind IN ('sticker', 'audio_sticker')
                  AND from_me = 1
                  AND media_data_url IS NOT NULL
                  AND media_data_url LIKE 'data:image/%'
                GROUP BY media_data_url
                ORDER BY ts DESC
                LIMIT ?1
            )
            "#,
            params![limit],
        )?;
        Ok(inserted)
    }

    /// Raw protos of the stickers this account sent, newest first.
    pub fn recent_sent_sticker_protos(&self, limit: usize) -> Result<Vec<Vec<u8>>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT raw_proto FROM messages
            WHERE kind IN ('sticker', 'audio_sticker') AND from_me = 1 AND raw_proto IS NOT NULL
            ORDER BY timestamp DESC
            LIMIT ?1
            "#,
        )?;
        let rows = stmt.query_map(params![limit as i64], |row| row.get::<_, Vec<u8>>(0))?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn list_saved_stickers(&self) -> Result<Vec<SavedSticker>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT id, media_data_url, audio_data_url, is_animated, saved_at
            FROM saved_stickers
            ORDER BY saved_at DESC
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(SavedSticker {
                id: row.get(0)?,
                media_data_url: row.get(1)?,
                audio_data_url: row.get(2)?,
                has_audio: false,
                is_animated: row.get::<_, i64>(3)? != 0,
                saved_at: row.get(4)?,
            })
        })?;
        let mut out: Vec<SavedSticker> = rows.collect::<rusqlite::Result<_>>()?;
        // The phone shares favorites without their sound: take it from the chats where the
        // same sticker was received.
        let mut sounds: HashMap<String, Option<String>> = HashMap::new();
        let mut stmt = conn.prepare(
            "SELECT media_data_url, audio_data_url FROM messages
             WHERE kind = 'audio_sticker' AND media_data_url IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        for (image, audio) in rows.flatten() {
            let known = sounds.entry(image).or_default();
            if known.is_none() {
                *known = audio;
            }
        }
        for sticker in &mut out {
            let sound = sounds.get(&sticker.media_data_url);
            if sticker.audio_data_url.is_none() {
                sticker.audio_data_url = sound.cloned().flatten();
            }
            sticker.has_audio = sticker.audio_data_url.is_some() || sound.is_some();
        }
        Ok(out)
    }

    pub fn get_saved_sticker(&self, id: &str) -> Result<Option<(SavedSticker, Option<Vec<u8>>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let row = conn
            .query_row(
                r#"
                SELECT id, media_data_url, audio_data_url, is_animated, saved_at, raw_proto
                FROM saved_stickers
                WHERE id = ?1
                "#,
                params![id],
                |row| {
                    let sticker = SavedSticker {
                        id: row.get(0)?,
                        media_data_url: row.get(1)?,
                        audio_data_url: row.get(2)?,
                        has_audio: row.get::<_, Option<String>>(2)?.is_some(),
                        is_animated: row.get::<_, i64>(3)? != 0,
                        saved_at: row.get(4)?,
                    };
                    let raw: Option<Vec<u8>> = row.get(5)?;
                    Ok((sticker, raw.filter(|b| !b.is_empty())))
                },
            )
            .optional()?;
        Ok(row)
    }

    pub fn delete_saved_sticker(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("DELETE FROM saved_stickers WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Store a status. Returns what was stored (with the state learned from other devices),
    /// or `None` when it is already older than 24 hours.
    pub fn upsert_status(
        &self,
        item: &StatusItem,
        raw_proto: Option<&[u8]>,
    ) -> Result<Option<StatusItem>> {
        if item.timestamp <= now_secs() - STATUS_TTL_SECS {
            return Ok(None);
        }
        let conn = self.conn.lock().expect("db mutex poisoned");
        let deleted: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM deleted_statuses WHERE id = ?1 AND author_jid = ?2)",
            params![item.id, normalize_jid(&item.author_jid)],
            |row| row.get(0),
        )?;
        if deleted {
            return Ok(None);
        }
        let avatar = item
            .author_avatar_url
            .clone()
            .or_else(|| Self::resolve_avatar_conn(&conn, &item.author_jid));
        conn.execute(
            r#"
            INSERT INTO statuses (
                id, author_jid, author_name, author_avatar_url, timestamp, kind, text, media_data_url, background_hex, viewed, raw_proto, muted
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9,
                    ?10 OR EXISTS(SELECT 1 FROM status_views WHERE id = ?1), ?11, ?12)
            ON CONFLICT(id) DO UPDATE SET
                author_name = CASE
                    WHEN excluded.author_name != '' THEN excluded.author_name
                    ELSE statuses.author_name
                END,
                author_avatar_url = COALESCE(excluded.author_avatar_url, statuses.author_avatar_url),
                text = COALESCE(excluded.text, statuses.text),
                media_data_url = CASE
                    WHEN statuses.media_data_url IS NOT NULL AND excluded.media_data_url IS NOT NULL
                         AND LENGTH(statuses.media_data_url) > LENGTH(excluded.media_data_url)
                    THEN statuses.media_data_url
                    ELSE COALESCE(excluded.media_data_url, statuses.media_data_url)
                END,
                background_hex = COALESCE(excluded.background_hex, statuses.background_hex),
                viewed = statuses.viewed OR excluded.viewed,
                raw_proto = COALESCE(excluded.raw_proto, statuses.raw_proto)
            "#,
            params![
                item.id,
                item.author_jid,
                item.author_name,
                avatar,
                item.timestamp,
                item.kind,
                item.text,
                item.media_data_url,
                item.background_hex,
                if item.viewed { 1i64 } else { 0i64 },
                raw_proto,
                Self::is_status_author_muted_conn(&conn, &item.author_jid),
            ],
        )?;
        Ok(Self::status_row_conn(&conn, &item.id, true)?)
    }

    /// Removes a status its author deleted, and keeps it out if it arrives later. Returns
    /// whether it was there. Nobody can delete the status of someone else.
    pub fn delete_status(&self, id: &str, author_jid: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let norm = normalize_jid(author_jid);
        let mut authors = HashSet::from([norm.clone()]);
        Self::collect_linked_jids_conn(&conn, &norm, &mut authors);
        let mut removed = 0;
        for author in &authors {
            conn.execute(
                "INSERT OR REPLACE INTO deleted_statuses (id, author_jid, deleted_at) VALUES (?1, ?2, ?3)",
                params![id, author, now_secs()],
            )?;
            removed += conn.execute(
                "DELETE FROM statuses WHERE id = ?1 AND author_jid = ?2",
                params![id, author],
            )?;
        }
        Ok(removed > 0)
    }

    fn is_status_author_muted_conn(conn: &Connection, author_jid: &str) -> bool {
        let norm = normalize_jid(author_jid);
        let mut targets = HashSet::from([norm.clone()]);
        Self::collect_linked_jids_conn(conn, &norm, &mut targets);
        targets.iter().any(|jid| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM muted_status_authors WHERE jid = ?1)",
                params![jid],
                |row| row.get(0),
            )
            .unwrap_or(false)
        })
    }

    fn status_row_conn(
        conn: &Connection,
        id: &str,
        omit_video: bool,
    ) -> rusqlite::Result<Option<StatusItem>> {
        conn.query_row(
            &format!(r#"
            SELECT s.id, s.author_jid, s.author_name,
                   COALESCE(s.author_avatar_url, c.avatar_url),
                   s.timestamp, s.kind, s.text,
                   CASE WHEN ?2 AND s.kind = 'video' AND substr(s.media_data_url, 1, 11) = 'data:video/'
                        THEN NULL ELSE s.media_data_url END,
                   s.background_hex, s.viewed,
                   (s.raw_proto IS NOT NULL
                    OR (s.kind = 'video' AND substr(COALESCE(s.media_data_url, ''), 1, 11) = 'data:video/')) AS has_hd_media,
                   CASE WHEN s.muted = 1 OR COALESCE(c.muted, 0) = 1 THEN 1 ELSE 0 END AS muted,
                   {STATUS_CHAT_SQL}
            FROM statuses s
            LEFT JOIN chats c ON c.jid = s.author_jid
            WHERE s.id = ?1
            "#),
            params![id, omit_video],
            Self::map_status_row,
        )
        .optional()
    }

    /// Delete statuses older than 24 hours, and the notes about having seen them.
    pub fn purge_expired_statuses(&self) -> Result<usize> {
        let limit = now_secs() - STATUS_TTL_SECS;
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("DELETE FROM status_views WHERE seen_at <= ?1", params![limit - STATUS_TTL_SECS])?;
        conn.execute("DELETE FROM deleted_statuses WHERE deleted_at <= ?1", params![limit - STATUS_TTL_SECS])?;
        Ok(conn.execute("DELETE FROM statuses WHERE timestamp <= ?1", params![limit])?)
    }

    /// Unseen, unmuted statuses whose photo or video is still to be downloaded, newest first.
    pub fn statuses_to_preload(&self, limit: usize) -> Result<Vec<String>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            r#"
            SELECT s.id FROM statuses s
            LEFT JOIN chats c ON c.jid = s.author_jid
            WHERE s.viewed = 0 AND s.muted = 0 AND COALESCE(c.muted, 0) = 0
              AND s.timestamp > ?1 AND s.raw_proto IS NOT NULL
              AND ((s.kind = 'video' AND COALESCE(substr(s.media_data_url, 1, 11), '') != 'data:video/')
                OR (s.kind = 'image' AND COALESCE(LENGTH(s.media_data_url), 0) < ?2))
            ORDER BY s.timestamp DESC
            LIMIT ?3
            "#,
        )?;
        let rows = stmt.query_map(
            params![now_secs() - STATUS_TTL_SECS, STATUS_THUMB_LEN, limit as i64],
            |row| row.get(0),
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Downloaded photos and videos are left out (100+ MB in all): the viewer asks for each one
    /// when it is opened, see `get_cached_status_media`.
    pub fn list_statuses(&self) -> Result<Vec<StatusItem>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            &format!(r#"
            SELECT s.id, s.author_jid, s.author_name,
                   COALESCE(s.author_avatar_url, c.avatar_url),
                   s.timestamp, s.kind, s.text,
                   CASE WHEN substr(COALESCE(s.media_data_url, ''), 1, 11) = 'data:video/'
                          OR (s.kind = 'image' AND length(COALESCE(s.media_data_url, '')) >= ?2)
                        THEN NULL ELSE s.media_data_url END,
                   s.background_hex, s.viewed,
                   (s.raw_proto IS NOT NULL
                    OR substr(COALESCE(s.media_data_url, ''), 1, 11) = 'data:video/'
                          OR (s.kind = 'image' AND length(COALESCE(s.media_data_url, '')) >= ?2)) AS has_hd_media,
                   CASE WHEN s.muted = 1 OR COALESCE(c.muted, 0) = 1 THEN 1 ELSE 0 END AS muted,
                   {STATUS_CHAT_SQL}
            FROM statuses s
            LEFT JOIN chats c ON c.jid = s.author_jid
            WHERE s.timestamp > ?1
            ORDER BY s.timestamp DESC
            LIMIT 200
            "#),
        )?;
        let rows = stmt.query_map(params![now_secs() - STATUS_TTL_SECS, STATUS_THUMB_LEN], Self::map_status_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// A status whose full photo or video is already stored locally.
    pub fn get_cached_status_media(&self, status_id: &str) -> Result<Option<StatusItem>> {
        let conn = self.read_conn();
        Ok(Self::status_row_conn(&conn, status_id, false)?.filter(|s| {
            let media = s.media_data_url.as_deref().unwrap_or_default();
            match s.kind.as_str() {
                "video" => media.starts_with("data:video/"),
                "image" => media.len() as i64 >= STATUS_THUMB_LEN,
                _ => false,
            }
        }))
    }

    pub fn set_status_author_muted(&self, author_jid: &str, muted: bool) -> Result<()> {
        let norm = normalize_jid(author_jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let val = if muted { 1i64 } else { 0i64 };
        let mut targets = HashSet::new();
        if !author_jid.trim().is_empty() {
            targets.insert(author_jid.trim().to_string());
        }
        if !norm.is_empty() {
            targets.insert(norm.clone());
            Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        }
        for target in targets {
            conn.execute(
                "UPDATE statuses SET muted = ?1 WHERE author_jid = ?2",
                params![val, &target],
            )?;
            conn.execute(
                if muted {
                    "INSERT OR IGNORE INTO muted_status_authors (jid) VALUES (?1)"
                } else {
                    "DELETE FROM muted_status_authors WHERE jid = ?1"
                },
                params![&target],
            )?;
        }
        Ok(())
    }

    pub fn get_oldest_status_without_raw_proto(&self) -> Result<Option<(String, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let row = conn
            .query_row(
                r#"
                SELECT id, timestamp
                FROM statuses
                WHERE kind IN ('image', 'video') AND raw_proto IS NULL
                ORDER BY timestamp ASC
                LIMIT 1
                "#,
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;
        Ok(row)
    }

    pub fn get_newest_status_without_raw_proto(&self) -> Result<Option<(String, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let row = conn
            .query_row(
                r#"
                SELECT id, timestamp
                FROM statuses
                WHERE kind IN ('image', 'video') AND raw_proto IS NULL
                ORDER BY timestamp DESC
                LIMIT 1
                "#,
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )
            .optional()?;
        Ok(row)
    }

    pub fn list_statuses_without_raw_proto(
        &self,
        limit: usize,
    ) -> Result<Vec<(String, String, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let limit = limit.clamp(1, 50) as i64;
        let mut stmt = conn.prepare(
            r#"
            SELECT id, author_jid, timestamp
            FROM statuses
            WHERE raw_proto IS NULL
              AND author_jid != ''
              AND author_jid != 'unknown'
            ORDER BY timestamp DESC
            LIMIT ?1
            "#,
        )?;
        let rows = stmt.query_map(params![limit], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_status_authors_missing_avatar(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT author_jid
            FROM statuses
            WHERE author_avatar_url IS NULL
              AND author_jid != ''
              AND author_jid != 'unknown'
            "#,
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn set_status_author_avatar(&self, author_jid: &str, url: &str) -> Result<()> {
        let trimmed = url.trim();
        if trimmed.is_empty() {
            return Ok(());
        }
        let norm = normalize_jid(author_jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "UPDATE statuses SET author_avatar_url = ?1 WHERE author_jid = ?2 OR author_jid = ?3",
            params![trimmed, author_jid, &norm],
        )?;
        conn.execute(
            "UPDATE chats SET avatar_url = ?1 WHERE jid = ?2",
            params![trimmed, &norm],
        )?;
        conn.execute(
            "UPDATE contacts SET avatar_url = ?1 WHERE jid = ?2 OR lid = ?2",
            params![trimmed, &norm],
        )?;
        Ok(())
    }

    pub fn get_status_raw_proto(&self, status_id: &str) -> Result<Option<(String, Vec<u8>)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let row: Option<(String, Option<Vec<u8>>)> = conn
            .query_row(
                "SELECT kind, raw_proto FROM statuses WHERE id = ?1",
                params![status_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        Ok(row.and_then(|(kind, raw)| raw.filter(|b| !b.is_empty()).map(|b| (kind, b))))
    }

    pub fn update_status_media(
        &self,
        status_id: &str,
        media_data_url: &str,
    ) -> Result<Option<StatusItem>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "UPDATE statuses SET media_data_url = ?1 WHERE id = ?2",
            params![media_data_url, status_id],
        )?;
        let updated = conn
            .query_row(
                &format!(r#"
                SELECT s.id, s.author_jid, s.author_name,
                       COALESCE(s.author_avatar_url, c.avatar_url),
                       s.timestamp, s.kind, s.text, s.media_data_url, s.background_hex, s.viewed,
                       (s.raw_proto IS NOT NULL) AS has_hd_media,
                       CASE WHEN s.muted = 1 OR COALESCE(c.muted, 0) = 1 THEN 1 ELSE 0 END AS muted,
                   {STATUS_CHAT_SQL}
                FROM statuses s
                LEFT JOIN chats c ON c.jid = s.author_jid
                WHERE s.id = ?1
                "#),
                params![status_id],
                Self::map_status_row,
            )
            .optional()?;
        Ok(updated)
    }

    /// Remember that a status was seen, even when the status itself has not arrived yet.
    /// Returns whether a stored status changed.
    pub fn mark_status_viewed(&self, status_id: &str) -> Result<bool> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT OR IGNORE INTO status_views (id, seen_at) VALUES (?1, ?2)",
            params![status_id, now_secs()],
        )?;
        Ok(conn.execute(
            "UPDATE statuses SET viewed = 1 WHERE id = ?1 AND viewed = 0",
            params![status_id],
        )? > 0)
    }

    /// Marks the statuses among these messages as seen, and returns which ones are statuses.
    pub fn mark_known_statuses_viewed(&self, ids: &[String]) -> Result<Vec<String>> {
        let mut seen = Vec::new();
        for id in ids {
            let known: bool = self.read_conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM statuses WHERE id = ?1)",
                params![id],
                |row| row.get(0),
            )?;
            if known {
                self.mark_status_viewed(id)?;
                seen.push(id.clone());
            }
        }
        Ok(seen)
    }

    pub fn status_author(&self, status_id: &str) -> Result<Option<String>> {
        let conn = self.read_conn();
        Ok(conn
            .query_row("SELECT author_jid FROM statuses WHERE id = ?1", params![status_id], |row| row.get(0))
            .optional()?)
    }

    pub fn get_chat(&self, jid: &str) -> Result<Option<ChatSummary>> {
        Self::get_chat_conn(&self.read_conn(), jid)
    }

    /// Record a synced change. `false` means a newer one was already applied.
    pub fn claim_sync(&self, key: &str, ts_ms: i64) -> bool {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO sync_marks (key, ts) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET ts = excluded.ts WHERE excluded.ts >= sync_marks.ts",
            params![key, ts_ms],
        )
        .map_or(true, |rows| rows > 0)
    }

    pub fn sync_mark(&self, key: &str) -> Option<i64> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.query_row("SELECT ts FROM sync_marks WHERE key = ?1", params![key], |row| row.get(0))
            .optional()
            .ok()
            .flatten()
    }

    pub fn last_message(&self, chat_jid: &str) -> Result<Option<LastMessage>> {
        let norm = normalize_jid(chat_jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::from([norm.clone()]);
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        let mut newest: Option<LastMessage> = None;
        for target in &targets {
            let row = conn
                .query_row(
                    "SELECT id, sender_jid, from_me, timestamp FROM messages
                     WHERE chat_jid = ?1 AND kind != 'system' ORDER BY timestamp DESC LIMIT 1",
                    params![target],
                    |row| {
                        Ok(LastMessage {
                            id: row.get(0)?,
                            sender_jid: row.get(1)?,
                            from_me: row.get::<_, i64>(2)? != 0,
                            timestamp: row.get(3)?,
                        })
                    },
                )
                .optional()?;
            if let Some(row) = row {
                if newest.as_ref().is_none_or(|n| row.timestamp > n.timestamp) {
                    newest = Some(row);
                }
            }
        }
        Ok(newest)
    }

    /// Make `flag` true for exactly the given chats. Returns the chats that changed.
    fn replace_chat_flag(&self, flag: &'static str, jids: &[String]) -> Result<Vec<ChatSummary>> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let mut wanted = HashSet::new();
        for jid in jids {
            let norm = normalize_jid(jid);
            Self::collect_linked_jids_conn(&conn, &norm, &mut wanted);
            wanted.insert(norm);
        }
        let tx = conn.transaction()?;
        let current: Vec<(String, bool)> = {
            let mut stmt = tx.prepare(&format!("SELECT jid, {flag} != 0 FROM chats"))?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let mut updated = Vec::new();
        for (jid, on) in current {
            let want = wanted.contains(&jid);
            if want == on {
                continue;
            }
            tx.execute(&format!("UPDATE chats SET {flag} = ?1 WHERE jid = ?2"), params![want, &jid])?;
            updated.extend(Self::get_chat_conn(&tx, &jid)?);
        }
        tx.commit()?;
        Ok(updated)
    }

    pub fn replace_favorite_chats(&self, jids: &[String]) -> Result<Vec<ChatSummary>> {
        self.replace_chat_flag("favorite", jids)
    }

    pub fn replace_blocked_chats(&self, jids: &[String]) -> Result<Vec<ChatSummary>> {
        self.replace_chat_flag("blocked", jids)
    }

    /// Returns whether a stored message changed.
    pub fn set_message_starred(&self, chat_jid: &str, message_id: &str, starred: bool) -> Result<bool> {
        let norm = normalize_jid(chat_jid);
        let conn = self.conn.lock().expect("db mutex poisoned");
        let mut targets = HashSet::from([norm.clone()]);
        Self::collect_linked_jids_conn(&conn, &norm, &mut targets);
        let mut changed = false;
        for target in &targets {
            changed |= conn.execute(
                "UPDATE messages SET starred = ?1 WHERE chat_jid = ?2 AND id = ?3 AND starred != ?1",
                params![starred, target, message_id],
            )? > 0;
        }
        Ok(changed)
    }

    /// Apply a "clear chat" made on the phone: only messages up to `until` go away.
    /// With `remove_chat`, the chat goes too unless newer messages keep it alive.
    pub fn clear_chat_until(
        &self,
        jid: &str,
        until: i64,
        keep_starred: bool,
        remove_chat: bool,
    ) -> Result<()> {
        let norm = normalize_jid(jid);
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        let mut targets = HashSet::from([norm.clone()]);
        Self::collect_linked_jids_conn(&tx, &norm, &mut targets);
        for target in &targets {
            tx.execute(
                "DELETE FROM message_reactions WHERE chat_jid = ?1 AND message_id IN (
                     SELECT id FROM messages WHERE chat_jid = ?1 AND timestamp <= ?2
                       AND NOT (?3 AND starred = 1))",
                params![target, until, keep_starred],
            )?;
            tx.execute(
                "DELETE FROM messages WHERE chat_jid = ?1 AND timestamp <= ?2
                   AND NOT (?3 AND starred = 1)",
                params![target, until, keep_starred],
            )?;
            let left: i64 = tx.query_row(
                "SELECT COUNT(*) FROM messages WHERE chat_jid = ?1",
                params![target],
                |row| row.get(0),
            )?;
            if left == 0 && remove_chat {
                tx.execute("DELETE FROM chats WHERE jid = ?1", params![target])?;
            } else if left == 0 {
                tx.execute(
                    "UPDATE chats SET last_message = '', unread = 0, pinned_message_id = NULL WHERE jid = ?1",
                    params![target],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Put a sticker this account just sent first in "Recientes".
    pub fn note_recent_sticker(&self, sticker: &SavedSticker, raw_proto: &[u8]) -> Result<()> {
        self.save_sticker(sticker, Some(raw_proto))?;
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "DELETE FROM saved_stickers WHERE id LIKE 'rec:%' AND id != ?1 AND media_data_url = ?2",
            params![sticker.id, sticker.media_data_url],
        )?;
        conn.execute(
            "DELETE FROM saved_stickers WHERE id LIKE 'rec:%' AND id NOT IN (
                 SELECT id FROM saved_stickers WHERE id LIKE 'rec:%' ORDER BY saved_at DESC LIMIT 40)",
            [],
        )?;
        Ok(())
    }

    pub fn add_pending_sticker(&self, id: &str, raw_proto: &[u8], saved_at: i64) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute(
            "INSERT INTO pending_stickers (id, raw_proto, saved_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET raw_proto = excluded.raw_proto, attempts = 0",
            params![id, raw_proto, saved_at],
        )?;
        Ok(())
    }

    pub fn remove_pending_sticker(&self, id: &str) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("DELETE FROM pending_stickers WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Stickers to try again, giving up on each after a few connections.
    /// Messages of any chat with this sticker, the ones whose file is stored first.
    pub fn sticker_messages(&self, file_sha256: &[u8]) -> Result<Vec<(Option<String>, Vec<u8>)>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            "SELECT CASE WHEN media_data_url LIKE 'data:image/webp;%' THEN media_data_url END, raw_proto
             FROM messages
             WHERE kind = 'sticker' AND raw_proto IS NOT NULL AND instr(raw_proto, ?1) > 0
             ORDER BY 1 IS NULL, timestamp DESC
             LIMIT 4",
        )?;
        let rows = stmt.query_map(params![file_sha256], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn take_pending_stickers(&self) -> Result<Vec<(String, Vec<u8>, i64)>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        conn.execute("UPDATE pending_stickers SET attempts = attempts + 1", [])?;
        conn.execute("DELETE FROM pending_stickers WHERE attempts > 6", [])?;
        let mut stmt = conn.prepare("SELECT id, raw_proto, saved_at FROM pending_stickers")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    pub fn upsert_call(&self, call: &CallRecord) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        let norm_peer = normalize_jid(&call.peer_jid);
        let peer_name = if call.peer_name.trim().is_empty() {
            Self::resolve_name_conn(&conn, &norm_peer)
                .unwrap_or_else(|| fallback_name_from_jid(&norm_peer))
        } else {
            call.peer_name.clone()
        };
        conn.execute(
            r#"
            INSERT INTO calls (id, peer_jid, peer_name, is_video, is_outgoing, outcome, timestamp, duration_secs)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
            ON CONFLICT(id) DO UPDATE SET
                peer_name = CASE
                    WHEN excluded.peer_name != '' THEN excluded.peer_name
                    ELSE calls.peer_name
                END,
                is_video = excluded.is_video OR calls.is_video,
                is_outgoing = excluded.is_outgoing,
                outcome = CASE
                    WHEN calls.outcome IN ('answered', 'rejected') AND excluded.outcome = 'missed' THEN calls.outcome
                    ELSE excluded.outcome
                END,
                timestamp = CASE
                    WHEN excluded.timestamp > 0 THEN excluded.timestamp
                    ELSE calls.timestamp
                END,
                duration_secs = MAX(calls.duration_secs, excluded.duration_secs)
            "#,
            params![
                call.id,
                norm_peer,
                peer_name,
                if call.is_video { 1i64 } else { 0i64 },
                if call.is_outgoing { 1i64 } else { 0i64 },
                call.outcome,
                call.timestamp,
                call.duration_secs.max(0),
            ],
        )?;
        Ok(())
    }

    /// The peer and whether it was a video call, when nobody answered this incoming call.
    pub fn missed_call(&self, call_id: &str) -> Option<(String, bool, i64)> {
        self.read_conn()
            .query_row(
                "SELECT peer_jid, is_video, timestamp FROM calls
                 WHERE id = ?1 AND outcome = 'missed' AND is_outgoing = 0",
                params![call_id],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)? != 0, row.get(2)?)),
            )
            .optional()
            .ok()
            .flatten()
    }

    /// A call that was answered or rejected stays so when its end is announced.
    pub fn update_call_outcome(
        &self,
        call_id: &str,
        outcome: &str,
        duration_secs: Option<i64>,
    ) -> Result<()> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        if let Some(dur) = duration_secs {
            conn.execute(
                "UPDATE calls SET duration_secs = MAX(duration_secs, ?2),
                 outcome = CASE WHEN ?1 = 'missed' AND outcome IN ('answered', 'rejected') THEN outcome ELSE ?1 END
                 WHERE id = ?3",
                params![outcome, dur.max(0), call_id],
            )?;
        } else {
            conn.execute(
                "UPDATE calls SET
                 outcome = CASE WHEN ?1 = 'missed' AND outcome IN ('answered', 'rejected') THEN outcome ELSE ?1 END
                 WHERE id = ?2",
                params![outcome, call_id],
            )?;
        }
        Ok(())
    }

    pub fn list_calls(&self) -> Result<Vec<CallRecord>> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare(
            r#"
            SELECT ca.id, ca.peer_jid, ca.peer_name,
                   COALESCE(ch.avatar_url, co.avatar_url),
                   ca.is_video, ca.is_outgoing, ca.outcome, ca.timestamp, ca.duration_secs
            FROM calls ca
            LEFT JOIN chats ch ON ch.jid = ca.peer_jid
            LEFT JOIN contacts co ON co.jid = ca.peer_jid
            ORDER BY ca.timestamp DESC
            LIMIT 200
            "#,
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(CallRecord {
                id: row.get(0)?,
                peer_jid: row.get(1)?,
                peer_name: row.get(2)?,
                peer_avatar_url: row.get(3)?,
                is_video: row.get::<_, i64>(4)? != 0,
                is_outgoing: row.get::<_, i64>(5)? != 0,
                outcome: row.get(6)?,
                timestamp: row.get(7)?,
                duration_secs: row.get(8)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    fn purge(tx: &rusqlite::Transaction<'_>) -> Result<()> {
        tx.execute_batch(
            "DELETE FROM message_reactions;
             DELETE FROM messages;
             DELETE FROM chats;
             DELETE FROM contacts;
             DELETE FROM statuses;
             DELETE FROM saved_stickers;
             DELETE FROM status_views;
             DELETE FROM muted_status_authors;
             DELETE FROM sync_marks;
             DELETE FROM pending_stickers;
             DELETE FROM hd_media;
             DELETE FROM link_previews;
             DELETE FROM lid_pn_map;
             DELETE FROM calls;
             DELETE FROM meta;",
        )?;
        Ok(())
    }

    // Pairing is not authorization to read the previous workspace.
    pub fn bind_account(&self, user: &str) -> Result<()> {
        anyhow::ensure!(!user.is_empty() && user.bytes().all(|c| c.is_ascii_digit()),
            "No se pudo verificar la identidad de la cuenta.");
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let owner: Option<String> = tx.query_row(
            "SELECT value FROM meta WHERE key = 'account_user'", [], |row| row.get(0),
        ).optional()?;
        let switching = owner.is_some();
        match owner.as_deref() {
            Some(previous) if previous == user => return Ok(()),
            Some(_) => Self::purge(&tx)?,
            None => {
                let occupied: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM chats UNION ALL SELECT 1 FROM messages
                     UNION ALL SELECT 1 FROM contacts UNION ALL SELECT 1 FROM calls
                     UNION ALL SELECT 1 FROM statuses UNION ALL SELECT 1 FROM saved_stickers
                     UNION ALL SELECT 1 FROM lid_pn_map UNION ALL SELECT 1 FROM message_reactions)",
                    [], |row| row.get(0),
                )?;
                anyhow::ensure!(!occupied, "Historial sin propietario verificable. Conserva la base anterior por separado antes de continuar.");
            }
        }
        tx.execute("INSERT INTO meta(key, value) VALUES ('account_user', ?1)", [user])?;
        tx.commit()?;
        if switching {
            self.session_invalidated.store(false, Ordering::SeqCst);
        }
        Ok(())
    }

    pub fn pending_logout(&self) -> Result<Option<String>> {
        let conn = self.conn.lock().expect("db mutex poisoned");
        Ok(conn.query_row("SELECT value FROM meta WHERE key = 'session_invalidated'",
            [], |row| row.get(0)).optional()?.filter(|v: &String| v != "0"))
    }

    pub fn finish_logout(&self, erase: bool) -> Result<()> {
        let mut conn = self.conn.lock().expect("db mutex poisoned");
        let tx = conn.transaction()?;
        if erase {
            Self::purge(&tx)?;
        } else {
            tx.execute("DELETE FROM meta WHERE key = 'session_invalidated'", [])?;
        }
        tx.commit()?;
        self.session_invalidated.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn map_chat_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatSummary> {
        let jid: String = row.get(0)?;
        let avatar_hue = hue_from_jid(&jid);
        let is_channel = is_channel_jid(&jid);
        Ok(ChatSummary {
            jid,
            name: row.get(1)?,
            last_message: row.get(2)?,
            timestamp: row.get(3)?,
            unread: row.get::<_, i64>(4)?.max(0) as u32,
            is_group: row.get::<_, i64>(5)? != 0,
            is_channel,
            pinned: row.get::<_, i64>(6)? != 0,
            muted: row.get::<_, i64>(7)? != 0,
            archived: row.get::<_, i64>(8)? != 0,
            avatar_hue,
            avatar_url: row.get(9)?,
            favorite: row.get::<_, i64>(10)? != 0,
            blocked: row.get::<_, i64>(11)? != 0,
            pinned_message_id: row.get(12)?,
            last_status: row.get(13)?,
        })
    }

    fn map_message_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessage> {
        let buttons_raw: Option<String> = row.get(13)?;
        let buttons = buttons_raw
            .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
            .filter(|v| !v.is_empty());
        let mentions_raw: Option<String> = row.get(21)?;
        let mentions = mentions_raw
            .and_then(|s| serde_json::from_str::<HashMap<String, String>>(&s).ok())
            .filter(|m| !m.is_empty());
        Ok(ChatMessage {
            id: row.get(0)?,
            chat_jid: row.get(1)?,
            sender_jid: row.get(2)?,
            sender_name: row.get(3)?,
            from_me: row.get::<_, i64>(4)? != 0,
            timestamp: row.get(5)?,
            kind: row.get(6)?,
            text: row.get(7)?,
            media_data_url: row.get(8)?,
            audio_data_url: row.get(9)?,
            mime: row.get(10)?,
            file_name: row.get(11)?,
            starred: row.get::<_, i64>(12)? != 0,
            buttons,
            quoted_id: row.get(14)?,
            quoted_sender: row.get(15)?,
            quoted_text: row.get(16)?,
            receipt_status: row
                .get::<_, Option<String>>(17)?
                .unwrap_or_else(|| "sent".to_string()),
            edited: row.get::<_, i64>(18)? != 0,
            revoked: row.get::<_, i64>(19)? != 0,
            forwarded: row.get::<_, i64>(20)? != 0,
            reactions: Vec::new(),
            mentions,
            link_title: row.get(22)?,
            link_description: row.get(23)?,
            link_url: row.get(24)?,
        })
    }

    fn map_status_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StatusItem> {
        Ok(StatusItem {
            id: row.get(0)?,
            author_jid: row.get(1)?,
            author_name: row.get(2)?,
            author_avatar_url: row.get(3)?,
            timestamp: row.get(4)?,
            kind: row.get(5)?,
            text: row.get(6)?,
            media_data_url: row.get(7)?,
            background_hex: row.get(8)?,
            viewed: row.get::<_, i64>(9)? != 0,
            has_hd_media: row.get::<_, i64>(10)? != 0,
            muted: row.get::<_, i64>(11)? != 0,
            chat_jid: row.get(12)?,
        })
    }
}

#[cfg(test)]
mod account_tests {
    use super::*;

    fn fixture() -> DataStore {
        let db = DataStore::open(":memory:").unwrap();
        db.bind_account("123").unwrap();
        db.ensure_direct_chat("456@s.whatsapp.net", Some("Test")).unwrap();
        db
    }

    #[test]
    fn same_owner_keeps_history_and_new_owner_cannot_read_it() {
        let db = fixture();
        db.bind_account("123").unwrap();
        assert_eq!(db.list_chats().unwrap().len(), 1);
        db.bind_account("789").unwrap();
        assert!(db.list_chats().unwrap().is_empty());
        assert_eq!(db.get_meta("account_user").as_deref(), Some("789"));
    }

    #[test]
    fn failed_switch_rolls_back_data_and_owner() {
        let db = fixture();
        db.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER fail BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT,'test'); END;"
        ).unwrap();
        assert!(db.bind_account("789").is_err());
        assert_eq!(db.get_meta("account_user").as_deref(), Some("123"));
        assert_eq!(db.list_chats().unwrap().len(), 1);
    }

    #[test]
    fn unowned_history_cannot_be_claimed() {
        let db = fixture();
        db.conn.lock().unwrap().execute("DELETE FROM meta", []).unwrap();
        assert!(db.bind_account("789").is_err());
        assert!(db.bind_account("").is_err());
        assert_eq!(db.list_chats().unwrap().len(), 1);
    }

    #[test]
    fn logout_modes_are_distinct() {
        let db = fixture();
        for erase in [false, true] {
            db.set_meta("session_invalidated", "1").unwrap();
            db.finish_logout(erase).unwrap();
            assert_eq!(db.list_chats().unwrap().is_empty(), erase);
            assert!(db.pending_logout().unwrap().is_none());
        }
    }
    const CHAT: &str = "456@s.whatsapp.net";

    fn message(id: &str, text: &str) -> ChatMessage {
        serde_json::from_value(serde_json::json!({
            "id":id, "chat_jid":CHAT, "sender_jid":"123@s.whatsapp.net",
            "sender_name":"Test", "from_me":true, "timestamp":1000, "kind":"text",
            "text":text, "starred":false, "receipt_status":"sent", "edited":false,
            "revoked":false, "forwarded":false, "reactions":[]
        })).unwrap()
    }

    #[test]
    fn pagination_keeps_messages_sharing_one_second() {
        let db = fixture();
        for id in ["a", "b", "c"] {
            db.upsert_message(&message(id, "test")).unwrap();
        }
        let page = db.get_messages(CHAT, 2, None, None).unwrap();
        assert_eq!(page[0].id, "b");
        let previous = db.get_messages(CHAT, 2, Some(page[0].timestamp), Some(&page[0].id)).unwrap();
        assert_eq!(previous.len(), 1);
        assert_eq!(previous[0].id, "a");
    }

    #[test]
    fn replay_preserves_star_receipt_and_literal_search() {
        let db = fixture();
        let msg = message("a", "100%_real");
        db.upsert_message(&msg).unwrap();
        db.upsert_message(&message("b", "100x real")).unwrap();
        assert!(db.set_message_starred(CHAT, "a", true).unwrap());
        db.update_messages_receipt_status(CHAT, &["a".into()], "read").unwrap();
        db.upsert_message(&msg).unwrap();
        assert_eq!(db.get_messages(CHAT, 10, None, None).unwrap().len(), 2);
        assert_eq!(db.list_starred().unwrap().len(), 1);
        let found = db.search_messages("%_", 10).unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].receipt_status, "read");
    }

    #[test]
    fn a_deleted_status_goes_and_does_not_come_back() {
        let db = fixture();
        let status = |id: &str, author: &str| StatusItem {
            chat_jid: None,
            id: id.into(), author_jid: author.into(), author_name: "Test".into(),
            author_avatar_url: None, timestamp: now_secs(), kind: "text".into(),
            text: Some("Hola".into()), media_data_url: None, background_hex: None,
            viewed: false, has_hd_media: false, muted: false,
        };
        let (author, other) = ("1@s.whatsapp.net", "2@s.whatsapp.net");
        assert!(db.upsert_status(&status("a", author), None).unwrap().is_some());
        assert!(!db.delete_status("a", other).unwrap());
        assert!(db.delete_status("a", author).unwrap());
        assert!(db.upsert_status(&status("a", author), None).unwrap().is_none());
        // Announced as deleted before it arrived.
        assert!(!db.delete_status("b", author).unwrap());
        assert!(db.upsert_status(&status("b", author), None).unwrap().is_none());
    }

    #[test]
    fn only_an_unanswered_incoming_call_is_missed() {
        let db = fixture();
        let call = |id: &str, is_outgoing: bool| CallRecord {
            id: id.into(), peer_jid: CHAT.into(), peer_name: "Test".into(), peer_avatar_url: None,
            is_video: true, is_outgoing, outcome: "missed".into(), timestamp: 10, duration_secs: 0,
        };
        for id in ["missed", "rejected", "answered"] {
            db.upsert_call(&call(id, false)).unwrap();
        }
        db.upsert_call(&call("mine", true)).unwrap();
        for id in ["rejected", "answered"] {
            db.update_call_outcome(id, id, None).unwrap();
            db.update_call_outcome(id, "missed", Some(0)).unwrap();
            assert!(db.missed_call(id).is_none());
        }
        assert!(db.missed_call("mine").is_none());
        assert_eq!(db.missed_call("missed"), Some((CHAT.to_string(), true, 10)));
    }

    #[test]
    fn global_search_includes_document_names_and_senders_but_not_revoked_rows() {
        let db = fixture();
        let mut doc = message("doc", "A caption");
        doc.kind = "document".into();
        doc.file_name = Some("budget_100%.pdf".into());
        doc.sender_name = "Taylor".into();
        db.upsert_message(&doc).unwrap();
        db.upsert_message(&message("other", "budgetX100abc.pdf")).unwrap();
        for term in ["  budget_100%  ", "tAyLoR"] {
            let matches = db.search_messages(term, 10).unwrap();
            assert_eq!(matches.len(), 1);
            assert_eq!(matches[0].id, "doc");
        }
        doc.revoked = true;
        db.upsert_message(&doc).unwrap();
        for term in ["budget_100%", "Taylor", "caption"] {
            assert!(db.search_messages(term, 10).unwrap().is_empty());
        }
    }

    #[test]
    fn reactions_and_call_history_are_account_scoped() {
        let db = fixture();
        db.upsert_message(&message("a", "text")).unwrap();
        db.upsert_reaction(CHAT, "a", CHAT, "Test", false, "👍", 1001).unwrap();
        assert_eq!(db.get_messages(CHAT, 1, None, None).unwrap()[0].reactions.len(), 1);
        db.upsert_call(&CallRecord {
            id: "call".into(), peer_jid: CHAT.into(), peer_name: "Test".into(),
            peer_avatar_url: None, is_video: false, is_outgoing: false,
            outcome: "answered".into(), timestamp: 1000, duration_secs: 5,
        }).unwrap();
        db.update_call_outcome("call", "answered", Some(2)).unwrap();
        assert_eq!(db.list_calls().unwrap()[0].duration_secs, 5);
        db.bind_account("999").unwrap();
        assert!(db.list_calls().unwrap().is_empty());
        assert!(db.get_messages(CHAT, 1, None, None).unwrap().is_empty());
    }

    struct TempDb(PathBuf);
    impl TempDb {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("glassapp-test-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn open(&self) -> DataStore {
            DataStore::open(self.0.join("data.db")).unwrap()
        }
    }
    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn reads_do_not_wait_for_a_running_write() {
        let dir = TempDb::new("reader");
        let db = dir.open();
        db.bind_account("123").unwrap();
        db.ensure_direct_chat(CHAT, Some("Test")).unwrap();
        db.upsert_message(&message("a", "text")).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let mut writer = db.conn.lock().unwrap();
            let write = writer.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).unwrap();
            write.execute("UPDATE messages SET text = 'changed'", []).unwrap();
            let reader = &db;
            scope.spawn(move || {
                let messages = reader.get_messages(CHAT, 10, None, None).unwrap();
                let _ = tx.send((messages[0].text.clone(), reader.list_chats().unwrap().len(),
                    reader.is_session_invalidated()));
            });
            let got = rx.recv_timeout(Duration::from_secs(3));
            drop(write);
            drop(writer);
            assert_eq!(got.expect("read waited for the writer"), (Some("text".into()), 1, false));
        });
        // A new owner never sees the previous account through the read connection.
        db.bind_account("999").unwrap();
        assert!(db.get_messages(CHAT, 10, None, None).unwrap().is_empty());
        assert!(db.list_chats().unwrap().is_empty());
    }

    #[test]
    fn invalidated_flag_follows_the_database() {
        let dir = TempDb::new("flag");
        let db = dir.open();
        db.bind_account("123").unwrap();
        assert!(!db.is_session_invalidated());
        for erase in [false, true] {
            db.set_meta("session_invalidated", "1").unwrap();
            assert!(db.is_session_invalidated());
            assert!(dir.open().is_session_invalidated());
            db.finish_logout(erase).unwrap();
            assert!(!db.is_session_invalidated());
        }
        db.bind_account("123").unwrap();
        assert!(!dir.open().is_session_invalidated());
    }

    #[test]
    fn status_list_omits_stored_videos_but_can_load_them() {
        let db = fixture();
        let item = |id: &str, kind: &str, media: &str| StatusItem {
            chat_jid: None,
            id: id.into(), author_jid: CHAT.into(), author_name: "Test".into(),
            author_avatar_url: None, timestamp: now_secs(), kind: kind.into(), text: None,
            media_data_url: Some(media.into()), background_hex: None, viewed: false,
            has_hd_media: false, muted: false,
        };
        db.upsert_status(&item("v", "video", "data:video/mp4;base64,AA"), None).unwrap();
        db.upsert_status(&item("t", "video", "data:image/jpeg;base64,AA"), None).unwrap();
        db.upsert_status(&item("i", "image", "data:image/jpeg;base64,AA"), None).unwrap();
        let list = db.list_statuses().unwrap();
        let get = |id: &str| list.iter().find(|s| s.id == id).unwrap();
        assert!(get("v").media_data_url.is_none() && get("v").has_hd_media);
        assert!(get("t").media_data_url.is_some());
        assert!(get("i").media_data_url.is_some());
        let video = db.get_cached_status_media("v").unwrap().unwrap();
        assert_eq!(video.media_data_url.as_deref(), Some("data:video/mp4;base64,AA"));
        assert!(db.get_cached_status_media("t").unwrap().is_none());
        let photo = format!("data:image/jpeg;base64,{}", "A".repeat(30_000));
        db.upsert_status(&item("full", "image", &photo), None).unwrap();
        let list = db.list_statuses().unwrap();
        let full = list.iter().find(|s| s.id == "full").unwrap();
        assert!(full.media_data_url.is_none() && full.has_hd_media);
        let stored = db.get_cached_status_media("full").unwrap().unwrap();
        assert_eq!(stored.media_data_url, Some(photo));
    }

    fn status(id: &str, timestamp: i64) -> StatusItem {
        StatusItem {
            chat_jid: None,
            id: id.into(), author_jid: CHAT.into(), author_name: "Test".into(),
            author_avatar_url: None, timestamp, kind: "text".into(), text: Some("Hola".into()),
            media_data_url: None, background_hex: None, viewed: false,
            has_hd_media: false, muted: false,
        }
    }

    #[test]
    fn statuses_disappear_after_24_hours() {
        let db = fixture();
        assert!(db.upsert_status(&status("old", now_secs() - STATUS_TTL_SECS - 1), None).unwrap().is_none());
        db.upsert_status(&status("live", now_secs() - STATUS_TTL_SECS + 60), None).unwrap().unwrap();
        db.upsert_status(&status("aged", now_secs()), None).unwrap().unwrap();
        db.conn.lock().unwrap()
            .execute("UPDATE statuses SET timestamp = timestamp - 90000 WHERE id = 'aged'", []).unwrap();
        let ids = |db: &DataStore| db.list_statuses().unwrap().into_iter().map(|s| s.id).collect::<Vec<_>>();
        assert_eq!(ids(&db), ["live"]);
        assert_eq!(db.purge_expired_statuses().unwrap(), 1);
        assert_eq!(ids(&db), ["live"]);
    }

    #[test]
    fn a_status_seen_on_the_phone_before_it_arrives_is_stored_as_seen() {
        let db = fixture();
        assert!(!db.mark_status_viewed("s").unwrap());
        assert!(db.upsert_status(&status("s", now_secs()), None).unwrap().unwrap().viewed);
        db.upsert_status(&status("t", now_secs()), None).unwrap();
        assert!(db.mark_status_viewed("t").unwrap());
        // A second delivery does not make it unseen again.
        assert!(db.upsert_status(&status("t", now_secs()), None).unwrap().unwrap().viewed);
    }

    #[test]
    fn muted_authors_stay_muted_for_new_statuses() {
        let db = fixture();
        db.set_status_author_muted(CHAT, true).unwrap();
        assert!(db.upsert_status(&status("a", now_secs()), None).unwrap().unwrap().muted);
        db.set_status_author_muted(CHAT, false).unwrap();
        assert!(!db.upsert_status(&status("b", now_secs()), None).unwrap().unwrap().muted);
    }

    #[test]
    fn older_synced_changes_do_not_override_newer_ones() {
        let db = fixture();
        assert!(db.claim_sync("pin:x", 20));
        assert!(!db.claim_sync("pin:x", 10));
        assert!(db.claim_sync("pin:x", 20) && db.claim_sync("pin:x", 30));
        assert_eq!(db.sync_mark("pin:x"), Some(30));
    }

    #[test]
    fn the_phone_lists_replace_favorites_and_blocked() {
        let db = fixture();
        assert_eq!(db.replace_blocked_chats(&[CHAT.into()]).unwrap().len(), 1);
        assert!(db.list_chats().unwrap()[0].blocked);
        assert!(db.replace_blocked_chats(&[CHAT.into()]).unwrap().is_empty());
        assert!(!db.replace_blocked_chats(&[]).unwrap()[0].blocked);
        assert!(db.replace_favorite_chats(&[CHAT.into()]).unwrap()[0].favorite);
    }

    #[test]
    fn hd_copies_join_their_photo_only_when_it_is_here() {
        let db = DataStore::open(":memory:").unwrap();
        let mut photo = message("photo", "");
        photo.kind = "image".into();
        photo.media_data_url = Some("data:image/jpeg;base64,AA".into());
        let mut copy = photo.clone();
        copy.id = "copy".into();
        copy.starred = true;
        copy.media_data_url = Some("data:image/jpeg;base64,AAAAAAAA".into());
        let mut orphan = photo.clone();
        orphan.id = "orphan".into();
        let mut reply = message("reply", "hola");
        reply.quoted_id = Some("copy".into());
        for m in [&photo, &copy, &orphan, &reply] {
            db.upsert_message(m).unwrap();
        }
        let chat = photo.chat_jid.clone();
        let merged = db
            .merge_companions(&[
                (chat.clone(), "copy".into(), "photo".into(), Some(vec![1, 2])),
                (chat.clone(), "orphan".into(), "absent".into(), Some(vec![3])),
            ])
            .unwrap();
        assert_eq!(merged, 1);
        assert!(!db.message_exists(&chat, "copy") && db.message_exists(&chat, "orphan"));
        let kept = db.get_message_by_id("photo").unwrap().unwrap();
        assert!(kept.starred);
        assert_eq!(kept.media_data_url, copy.media_data_url);
        assert_eq!(db.get_message_by_id("reply").unwrap().unwrap().quoted_id.as_deref(), Some("photo"));
        assert_eq!(db.hd_copy("photo"), Some(vec![1, 2]));
        assert!(db.knows_message("copy") && !db.knows_message("other"));
        db.conn.lock().unwrap().execute("DELETE FROM messages WHERE id = 'photo'", []).unwrap();
        assert_eq!(db.hd_copy("photo"), None);
    }

    #[test]
    fn messages_to_yourself_are_read() {
        let db = DataStore::open(":memory:").unwrap();
        db.set_meta("account_user", "100").unwrap();
        for (id, chat) in [("mine", "100@s.whatsapp.net"), ("theirs", "200@s.whatsapp.net")] {
            let mut m = message(id, "hola");
            m.chat_jid = chat.into();
            m.from_me = true;
            m.receipt_status = "sent".into();
            db.upsert_message(&m).unwrap();
        }
        let status = |id: &str| db.get_message_by_id(id).unwrap().unwrap().receipt_status;
        assert_eq!((status("mine").as_str(), status("theirs").as_str()), ("read", "sent"));
        db.conn.lock().unwrap().execute("UPDATE messages SET receipt_status = 'sent'", []).unwrap();
        assert_eq!(db.mark_self_chat_read().unwrap(), 1);
        assert_eq!(status("mine"), "read");
    }

    #[test]
    fn favorite_stickers_take_their_sound_from_the_chats() {
        let db = DataStore::open(":memory:").unwrap();
        for (id, image) in [("fav:a", "data:image/webp;base64,AA"), ("fav:b", "data:image/webp;base64,BB")] {
            db.save_sticker(&SavedSticker {
                id: id.into(), media_data_url: image.into(), audio_data_url: None,
                has_audio: false, is_animated: false, saved_at: 1,
            }, None).unwrap();
        }
        let mut m = message("s", "");
        m.kind = "audio_sticker".into();
        m.media_data_url = Some("data:image/webp;base64,AA".into());
        m.audio_data_url = Some("data:audio/ogg;base64,CC".into());
        db.upsert_message(&m).unwrap();
        let list = db.list_saved_stickers().unwrap();
        let find = |id: &str| list.iter().find(|s| s.id == id).unwrap();
        assert!(find("fav:a").has_audio && find("fav:a").audio_data_url.is_some());
        assert!(!find("fav:b").has_audio);
    }

    #[test]
    fn the_list_knows_how_far_my_last_message_got() {
        let db = fixture();
        let last = || db.get_chat(CHAT).unwrap().unwrap().last_status;
        assert_eq!(last(), None);
        db.upsert_message(&message("mine", "Hola")).unwrap();
        assert_eq!(last().as_deref(), Some("sent"));
        db.update_messages_receipt_status(CHAT, &["mine".to_string()], "read").unwrap();
        assert_eq!(last().as_deref(), Some("read"));
        assert_eq!(db.list_chats().unwrap()[0].last_status.as_deref(), Some("read"));
        let mut answer = message("theirs", "Hola");
        answer.from_me = false;
        answer.timestamp = 1001;
        db.upsert_message(&answer).unwrap();
        assert_eq!(last(), None);
    }

    #[test]
    fn a_status_finds_the_chat_of_its_author() {
        let db = fixture();
        let now = now_secs();
        let mut item = status("s", now);
        item.author_jid = "99@lid".into();
        assert_eq!(db.upsert_status(&item, None).unwrap().unwrap().chat_jid.as_deref(), Some("99@lid"));
        db.conn.lock().unwrap()
            .execute("INSERT INTO lid_pn_map (lid, pn) VALUES ('99@lid', '456@s.whatsapp.net')", []).unwrap();
        assert_eq!(db.list_statuses().unwrap()[0].chat_jid.as_deref(), Some("456@s.whatsapp.net"));
        assert_eq!(db.status_author("s").unwrap().as_deref(), Some("99@lid"));
        // Seen on the phone, in a notice that also names an ordinary message.
        let seen = db.mark_known_statuses_viewed(&["other".into(), "s".into()]).unwrap();
        assert_eq!(seen, ["s"]);
        assert!(db.list_statuses().unwrap()[0].viewed);
    }
}
