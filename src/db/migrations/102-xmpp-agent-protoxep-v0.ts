import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * ProtoXEP v0 is intentionally not wire- or storage-compatible with the
 * predecessor profile. Stable agent-group XMPP identities live in the
 * orchestrator tables and are deliberately not touched here.
 */
export const migration102: Migration = {
  version: 102,
  name: 'xmpp-agent-protoxep-v0-clean-reset',
  disableForeignKeys: true,
  up(db: Database.Database) {
    db.exec(`
      DROP TABLE IF EXISTS xmpp_agent_task_deliveries;
      DROP TABLE IF EXISTS xmpp_agent_task_waiters;
      DROP TABLE IF EXISTS xmpp_agent_task_events;
      DROP TABLE IF EXISTS xmpp_agent_tasks;
      DROP TABLE IF EXISTS xmpp_agent_apis;

      CREATE TABLE xmpp_agent_endpoints (
        jid TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        active_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE xmpp_agent_manifests (
        jid TEXT NOT NULL REFERENCES xmpp_agent_endpoints(jid) ON DELETE RESTRICT,
        version TEXT NOT NULL,
        canonical_json TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        removed_at TEXT,
        PRIMARY KEY (jid, version),
        UNIQUE (jid, manifest_hash)
      );

      CREATE TABLE xmpp_agent_tasks (
        task_id TEXT PRIMARY KEY,
        remote_task_id TEXT UNIQUE,
        request_id TEXT NOT NULL,
        caller_jid TEXT NOT NULL,
        notification_jid TEXT NOT NULL,
        target_jid TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        api_version TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        arguments_json TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'accepted', 'running', 'input_required', 'cancelling',
          'cancelled', 'failed', 'completed'
        )),
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        caller_session_id TEXT,
        result_json TEXT,
        error_json TEXT,
        summary TEXT,
        deadline TEXT,
        retain_until TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (target_jid, api_version)
          REFERENCES xmpp_agent_manifests(jid, version) ON DELETE RESTRICT
      );
      CREATE INDEX idx_xmpp_agent_tasks_target
        ON xmpp_agent_tasks(target_jid, state, created_at);
      CREATE INDEX idx_xmpp_agent_tasks_retention
        ON xmpp_agent_tasks(retain_until);

      CREATE TABLE xmpp_agent_task_waiters (
        task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id)
      );

      CREATE TABLE xmpp_agent_invocation_replays (
        caller_jid TEXT NOT NULL,
        target_jid TEXT NOT NULL,
        request_id TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (caller_jid, target_jid, request_id)
      );
      CREATE INDEX idx_xmpp_agent_replays_expiry
        ON xmpp_agent_invocation_replays(expires_at);

      CREATE TABLE xmpp_agent_pending_inputs (
        task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        question TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        answered_json TEXT,
        answered_at TEXT
      );

      CREATE TABLE xmpp_agent_task_events (
        task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN (
          'accepted', 'running', 'input_required', 'cancelling',
          'cancelled', 'failed', 'completed'
        )),
        canonical_payload TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, revision)
      );

      CREATE TABLE xmpp_agent_dispatch_outbox (
        dispatch_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        stable_message_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        delivered_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_xmpp_agent_dispatch_due
        ON xmpp_agent_dispatch_outbox(delivered_at, next_attempt_at);

      CREATE TABLE xmpp_agent_handles (
        handle TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'task')),
        object_id TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (kind, object_id, agent_group_id, session_id)
      );
      CREATE INDEX idx_xmpp_agent_handles_expiry ON xmpp_agent_handles(expires_at);

      CREATE TABLE xmpp_agent_access_rules (
        subject_kind TEXT NOT NULL CHECK (subject_kind IN ('jid', 'domain')),
        subject TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        visibility INTEGER NOT NULL DEFAULT 0 CHECK (visibility IN (0, 1)),
        invocation INTEGER NOT NULL DEFAULT 0 CHECK (invocation IN (0, 1)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (subject_kind, subject)
      );

      CREATE TABLE xmpp_agent_task_deliveries (
        task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        channel_type TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        thread_id TEXT,
        instance TEXT NOT NULL,
        delivered_at TEXT
      );
    `);
  },
};
