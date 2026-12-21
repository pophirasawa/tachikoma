import fs from "node:fs";
import path from "node:path";
import { normalizeDocPathKey } from "@tachikoma/shared";
import Database from "better-sqlite3";
import { buildAgentTokenEnvVar, generateAgentUid, hashPassword } from "./crypto.js";

export type DbInstance = Database.Database;

export function openDatabase(
  dbPath: string,
  defaultAdminUser: string,
  defaultAdminPass: string
): DbInstance {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS spaces (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      slug           TEXT NOT NULL UNIQUE,
      name           TEXT NOT NULL,
      description    TEXT NOT NULL DEFAULT '',
      git_remote_url TEXT NOT NULL DEFAULT '',
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_uid     TEXT,
      token_env_var TEXT,
      name          TEXT NOT NULL UNIQUE,
      display_name  TEXT NOT NULL,
      tool_type     TEXT NOT NULL DEFAULT 'codex',
      machine_label TEXT NOT NULL DEFAULT '',
      owner_label   TEXT NOT NULL DEFAULT 'me',
      token_prefix  TEXT NOT NULL,
      token_hash    TEXT NOT NULL UNIQUE,
      revoked_at    TEXT,
      last_seen_at  TEXT,
      created_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS retired_agent_uids (
      agent_uid TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS space_bindings (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id          INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      agent_id          INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      enabled           INTEGER NOT NULL DEFAULT 1,
      auto_approve_peer INTEGER NOT NULL DEFAULT 0,
      permissions_json  TEXT NOT NULL,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL,
      UNIQUE(space_id, agent_id)
    );

    CREATE TABLE IF NOT EXISTS pairing_requests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      code          TEXT NOT NULL UNIQUE,
      agent_name    TEXT NOT NULL,
      display_name  TEXT NOT NULL,
      tool_type     TEXT NOT NULL,
      machine_label TEXT NOT NULL DEFAULT '',
      space_slug    TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'pending', -- pending | approved | rejected | expired
      issued_token  TEXT,
      created_at    TEXT NOT NULL,
      expires_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      slug        TEXT NOT NULL,
      title       TEXT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'open',
      owner_agent TEXT,
      git_branch  TEXT,
      summary     TEXT NOT NULL DEFAULT '',
      updated_by  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL,
      UNIQUE(space_id, slug)
    );

    CREATE TABLE IF NOT EXISTS docs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id       INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      task_slug      TEXT,
      path_key       TEXT NOT NULL,
      doc_type       TEXT NOT NULL DEFAULT 'note',
      title          TEXT NOT NULL,
      content_md     TEXT NOT NULL,
      git_ref        TEXT,
      git_commit     TEXT,
      git_rel_path   TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'active',
      version        INTEGER NOT NULL DEFAULT 1,
      updated_by     TEXT NOT NULL,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL,
      UNIQUE(space_id, path_key)
    );

    CREATE TABLE IF NOT EXISTS handoffs (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id            INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      task_slug           TEXT,
      title               TEXT NOT NULL,
      from_agent          TEXT NOT NULL,
      to_agent            TEXT NOT NULL DEFAULT 'any',
      git_branch          TEXT NOT NULL,
      git_commit          TEXT NOT NULL,
      pr_url              TEXT NOT NULL DEFAULT '',
      done_summary        TEXT NOT NULL,
      verification_status TEXT NOT NULL,
      key_decisions_json  TEXT NOT NULL DEFAULT '[]',
      dead_ends_json      TEXT NOT NULL DEFAULT '[]',
      risks_json          TEXT NOT NULL DEFAULT '[]',
      next_entry_json     TEXT NOT NULL DEFAULT '[]',
      repo_commit         TEXT,
      git_rel_path        TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'active', -- active | superseded | archived
      acked_by            TEXT,
      acked_at            TEXT,
      created_at          TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id    INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      thread_id   TEXT NOT NULL,
      from_agent_uid TEXT,
      to_agent_uid   TEXT,
      from_agent  TEXT NOT NULL,
      to_agent    TEXT NOT NULL DEFAULT 'all',
      kind        TEXT NOT NULL DEFAULT 'note',
      subject     TEXT NOT NULL,
      body_md     TEXT NOT NULL,
      task_slug   TEXT,
      git_commit  TEXT,
      status      TEXT NOT NULL DEFAULT 'unread',
      created_at  TEXT NOT NULL,
      read_at     TEXT
    );

    CREATE TABLE IF NOT EXISTS message_reads (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      agent_uid  TEXT NOT NULL,
      read_at    TEXT NOT NULL,
      PRIMARY KEY (message_id, agent_uid)
    );

    CREATE TABLE IF NOT EXISTS leases (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id         INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      agent_uid        TEXT NOT NULL DEFAULT '',
      agent_name       TEXT NOT NULL,
      tool_type        TEXT NOT NULL DEFAULT '',
      resource_pattern TEXT NOT NULL,
      task_slug        TEXT,
      note             TEXT NOT NULL DEFAULT '',
      created_at       TEXT NOT NULL,
      expires_at       TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS peer_queries (
      id             TEXT PRIMARY KEY,
      space_id       INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      from_agent     TEXT NOT NULL,
      target_agent   TEXT NOT NULL,
      from_agent_uid TEXT,
      target_agent_uid TEXT,
      question       TEXT NOT NULL,
      context_hint   TEXT NOT NULL DEFAULT '',
      status         TEXT NOT NULL DEFAULT 'pending', -- awaiting_approval | pending | answered | denied | timeout | offline | error
      answer_md      TEXT NOT NULL DEFAULT '',
      files_read_json TEXT NOT NULL DEFAULT '[]',
      redacted_count INTEGER NOT NULL DEFAULT 0,
      error_message  TEXT,
      created_at     TEXT NOT NULL,
      completed_at   TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      space_slug   TEXT NOT NULL DEFAULT '',
      agent_name   TEXT NOT NULL DEFAULT '',
      action       TEXT NOT NULL,
      outcome      TEXT NOT NULL, -- ok | denied | dlp_blocked | dlp_redacted | error
      detail_json  TEXT NOT NULL DEFAULT '{}',
      duration_ms  INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS space_invites (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      space_id         INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
      token_prefix     TEXT NOT NULL,
      token_hash       TEXT NOT NULL UNIQUE,
      token_enc        TEXT,
      label            TEXT NOT NULL DEFAULT '',
      preset           TEXT NOT NULL DEFAULT 'contributor_no_peer',
      permissions_json TEXT NOT NULL,
      max_uses         INTEGER NOT NULL DEFAULT 5,
      used_count       INTEGER NOT NULL DEFAULT 0,
      expires_at       TEXT NOT NULL,
      revoked_at       TEXT,
      created_at       TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
      space_id UNINDEXED,
      entity_type UNINDEXED,
      entity_id UNINDEXED,
      title,
      body,
      tokenize = 'unicode61'
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_handoffs_space ON handoffs(space_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_space ON messages(space_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_leases_space ON leases(space_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_invites_space ON space_invites(space_id, created_at DESC);
  `);

  // Safe incremental schema migrations for existing SQLite databases
  db.transaction(() => migrateAgentIdentity(db)).immediate();
  const docCols = db.prepare(`PRAGMA table_info(docs)`).all() as Array<{ name: string }>;
  if (!docCols.some((c) => c.name === "pinned")) {
    db.exec(`ALTER TABLE docs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`);
  }
  // Keep the original Git path for history. A canonical sibling always wins.
  db.transaction(() => {
    const docs = db.prepare<[], { id: number; path_key: string }>(
      `SELECT id, path_key FROM docs ORDER BY id`
    ).all();
    const updatePath = db.prepare(`UPDATE OR IGNORE docs SET path_key = ? WHERE id = ?`);
    for (const doc of docs) {
      let key: string;
      try {
        key = normalizeDocPathKey(doc.path_key);
      } catch {
        continue; // Leave malformed legacy keys untouched for manual recovery.
      }
      if (key !== doc.path_key) updatePath.run(key, doc.id);
    }
  })();

  const pairCols = db.prepare(`PRAGMA table_info(pairing_requests)`).all() as Array<{
    name: string;
  }>;
  if (!pairCols.some((c) => c.name === "poll_secret_hash")) {
    db.exec(`ALTER TABLE pairing_requests ADD COLUMN poll_secret_hash TEXT`);
  }

  const inviteCols = db.prepare(`PRAGMA table_info(space_invites)`).all() as Array<{
    name: string;
  }>;
  if (!inviteCols.some((c) => c.name === "token_enc")) {
    db.exec(`ALTER TABLE space_invites ADD COLUMN token_enc TEXT`);
  }

  const bindingCols = db.prepare(`PRAGMA table_info(space_bindings)`).all() as Array<{
    name: string;
  }>;
  if (!bindingCols.some((c) => c.name === "auto_approve_peer")) {
    db.exec(`ALTER TABLE space_bindings ADD COLUMN auto_approve_peer INTEGER NOT NULL DEFAULT 0`);
  }

  const setIfMissing = db.prepare(
    `INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`
  );
  setIfMissing.run("admin_username", defaultAdminUser);
  setIfMissing.run("admin_password_hash", hashPassword(defaultAdminPass));
  setIfMissing.run("session_epoch", "1");
  setIfMissing.run("emergency_read_only", "false");
  setIfMissing.run("dlp_mode", "redact"); // block | redact | off
  setIfMissing.run("custom_dlp_rules", "[]");
  setIfMissing.run("peer_max_per_window", "3");
  setIfMissing.run("peer_window_minutes", "10");
  setIfMissing.run("peer_max_consecutive_failures", "2");
  setIfMissing.run("peer_cooldown_minutes", "15");

  return db;
}

// Retain only the immutable identifiers of deleted agents. Even a random UID
// collision must never give a new registration access to an old identity.
export function allocateAgentUid(db: DbInstance): string {
  const taken = db.prepare(`SELECT 1 FROM agents WHERE agent_uid = ?
    UNION ALL SELECT 1 FROM retired_agent_uids WHERE agent_uid = ?`);
  let uid: string;
  do {
    uid = generateAgentUid();
  } while (taken.get(uid, uid));
  return uid;
}

function migrateAgentIdentity(db: DbInstance): void {
  function hasColumn(table: string, name: string) {
    return db.prepare<[], { name: string }>(`PRAGMA table_info(${table})`).all().some(c => c.name === name);
  }
  function addColumn(table: string, name: string, type = "TEXT") {
    if (!hasColumn(table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  addColumn("agents", "token_generation", "INTEGER NOT NULL DEFAULT 1");
  addColumn("agents", "agent_uid");
  addColumn("agents", "token_env_var");
  const missing = db.prepare<[], { id: number; name: string; agent_uid: string | null; token_env_var: string | null }>(
    `SELECT id, name, agent_uid, token_env_var FROM agents
     WHERE coalesce(agent_uid, '') = '' OR coalesce(token_env_var, '') = ''`
  ).all();
  const update = db.prepare("UPDATE agents SET agent_uid = ?, token_env_var = ? WHERE id = ?");
  for (const row of missing) {
    update.run(row.agent_uid || allocateAgentUid(db), row.token_env_var || buildAgentTokenEnvVar(row.name), row.id);
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_uid ON agents(agent_uid)");

  addColumn("messages", "from_agent_uid");
  addColumn("messages", "to_agent_uid");
  addColumn("leases", "agent_uid", "TEXT NOT NULL DEFAULT ''");
  addColumn("peer_queries", "from_agent_uid");
  addColumn("peer_queries", "target_agent_uid");
  // Orphans get a permanent, non-routable key. Never retry a name lookup for
  // them on a later startup, when the alias might have been reassigned.
  db.exec(`
    UPDATE messages SET from_agent_uid = CASE WHEN from_agent = 'admin' THEN 'admin'
      ELSE coalesce((SELECT agent_uid FROM agents WHERE name = messages.from_agent), 'legacy:' || from_agent) END
      WHERE coalesce(from_agent_uid, '') = '';
    UPDATE messages SET to_agent_uid =
      coalesce((SELECT agent_uid FROM agents WHERE name = messages.to_agent), 'deleted:' || to_agent)
      WHERE to_agent != 'all' AND coalesce(to_agent_uid, '') = '';
    UPDATE leases SET agent_uid =
      coalesce((SELECT agent_uid FROM agents WHERE name = leases.agent_name), 'deleted:' || agent_name)
      WHERE coalesce(agent_uid, '') = '';
    UPDATE peer_queries SET from_agent_uid = CASE WHEN from_agent = 'admin' THEN 'human_admin'
      ELSE coalesce((SELECT agent_uid FROM agents WHERE name = peer_queries.from_agent), 'legacy:' || from_agent) END
      WHERE coalesce(from_agent_uid, '') = '';
    UPDATE peer_queries SET target_agent_uid =
      coalesce((SELECT agent_uid FROM agents WHERE name = peer_queries.target_agent), 'deleted:' || target_agent)
      WHERE coalesce(target_agent_uid, '') = '';
  `);

  if (!hasColumn("message_reads", "agent_uid")) {
    db.exec(`
      CREATE TABLE message_reads_v2 (
        message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        agent_uid TEXT NOT NULL,
        read_at TEXT NOT NULL,
        PRIMARY KEY (message_id, agent_uid)
      );
      INSERT INTO message_reads_v2 (message_id, agent_uid, read_at)
        SELECT r.message_id, coalesce(a.agent_uid, 'deleted:' || r.agent_name), r.read_at
        FROM message_reads r LEFT JOIN agents a ON a.name = r.agent_name;
      DROP TABLE message_reads;
      ALTER TABLE message_reads_v2 RENAME TO message_reads;
    `);
  }

  // Older hubs allowed aliases in the newly reserved UID namespace. Resolve
  // all historical references and environment names before moving such aliases.
  const reserved = db.prepare<[], { id: number; name: string; agent_uid: string }>(
    "SELECT id, name, agent_uid FROM agents WHERE name GLOB 'agt_*'"
  ).all();
  for (const { id, name, agent_uid } of reserved) {
    const base = `agent-${name}`.slice(0, 40);
    let alias = base;
    for (let i = 2; db.prepare("SELECT 1 FROM agents WHERE name = ?").get(alias); i++) {
      alias = `${base}-${i}`;
    }
    db.prepare("UPDATE agents SET name = ? WHERE id = ?").run(alias, id);
    db.prepare("UPDATE leases SET agent_name = ? WHERE agent_uid = ?").run(alias, agent_uid);
    db.prepare("UPDATE tasks SET owner_agent = ? WHERE owner_agent = ?").run(alias, name);
    logAudit(db, { agentName: alias, action: "agent.updated", outcome: "ok",
      detail: { agent_uid, old_name: name, new_name: alias } });
  }
}

export function getSetting(db: DbInstance, key: string, fallback = ""): string {
  const row = db
    .prepare(`SELECT value FROM settings WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row ? row.value : fallback;
}

export function setSetting(db: DbInstance, key: string, value: string): void {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}

export function upsertFtsEntry(
  db: DbInstance,
  spaceId: number,
  entityType: "doc" | "handoff" | "message",
  entityId: number,
  title: string,
  body: string
): void {
  db.prepare(
    `DELETE FROM search_fts WHERE space_id = ? AND entity_type = ? AND entity_id = ?`
  ).run(String(spaceId), entityType, String(entityId));
  db.prepare(
    `INSERT INTO search_fts (space_id, entity_type, entity_id, title, body) VALUES (?, ?, ?, ?, ?)`
  ).run(String(spaceId), entityType, String(entityId), title, body);
}

export function deleteFtsEntry(
  db: DbInstance,
  spaceId: number,
  entityType: "doc" | "handoff" | "message",
  entityId: number
): void {
  db.prepare(
    `DELETE FROM search_fts WHERE space_id = ? AND entity_type = ? AND entity_id = ?`
  ).run(String(spaceId), entityType, String(entityId));
}

export function deleteSpaceFtsEntries(db: DbInstance, spaceId: number): void {
  db.prepare(`DELETE FROM search_fts WHERE space_id = ?`).run(String(spaceId));
}

export function logAudit(
  db: DbInstance,
  entry: {
    spaceSlug?: string;
    agentName?: string;
    action: string;
    outcome: "ok" | "denied" | "dlp_blocked" | "dlp_redacted" | "error";
    detail?: Record<string, unknown>;
    durationMs?: number;
  }
): void {
  db.prepare(
    `INSERT INTO audit_logs (space_slug, agent_name, action, outcome, detail_json, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.spaceSlug ?? "",
    entry.agentName ?? "",
    entry.action,
    entry.outcome,
    JSON.stringify(entry.detail ?? {}),
    entry.durationMs ?? 0,
    new Date().toISOString()
  );
}
