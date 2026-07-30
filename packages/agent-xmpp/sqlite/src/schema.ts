import type Database from 'better-sqlite3';

/**
 * Non-destructive schema bootstrap for hosts that use the standalone SQLite
 * adapter. NanoClaw's one-time clean-reset migration executes the same DDL
 * after removing its predecessor tables.
 */
export const GATEWAY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS xmpp_agent_endpoints (
    jid TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    active_version TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_manifests (
    jid TEXT NOT NULL REFERENCES xmpp_agent_endpoints(jid) ON DELETE RESTRICT,
    version TEXT NOT NULL,
    canonical_json TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    removed_at TEXT,
    PRIMARY KEY (jid, version),
    UNIQUE (jid, manifest_hash)
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_tasks (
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
  CREATE INDEX IF NOT EXISTS idx_xmpp_agent_tasks_target
    ON xmpp_agent_tasks(target_jid, state, created_at);
  CREATE INDEX IF NOT EXISTS idx_xmpp_agent_tasks_retention
    ON xmpp_agent_tasks(retain_until);

  CREATE TABLE IF NOT EXISTS xmpp_agent_task_waiters (
    task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    context_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (task_id, request_id)
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_invocation_replays (
    caller_jid TEXT NOT NULL,
    target_jid TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_fingerprint TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (caller_jid, target_jid, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_xmpp_agent_replays_expiry
    ON xmpp_agent_invocation_replays(expires_at);

  CREATE TABLE IF NOT EXISTS xmpp_agent_pending_inputs (
    task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
    request_id TEXT NOT NULL,
    question TEXT NOT NULL,
    schema_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    answered_json TEXT,
    answered_at TEXT,
    expected_revision INTEGER,
    accepted_revision INTEGER,
    PRIMARY KEY (task_id, request_id),
    UNIQUE (request_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_xmpp_agent_one_pending_input
    ON xmpp_agent_pending_inputs(task_id) WHERE answered_at IS NULL;

  CREATE TABLE IF NOT EXISTS xmpp_agent_cancellation_replays (
    task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
    request_fingerprint TEXT NOT NULL,
    expected_revision INTEGER NOT NULL,
    accepted_revision INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_task_events (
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

  CREATE TABLE IF NOT EXISTS xmpp_agent_dispatch_outbox (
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
  CREATE INDEX IF NOT EXISTS idx_xmpp_agent_dispatch_due
    ON xmpp_agent_dispatch_outbox(delivered_at, next_attempt_at);

  CREATE TABLE IF NOT EXISTS xmpp_agent_handles (
    handle TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'task')),
    object_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    context_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (kind, object_id, owner_id, context_id)
  );
  CREATE INDEX IF NOT EXISTS idx_xmpp_agent_handles_expiry
    ON xmpp_agent_handles(expires_at);

  CREATE TABLE IF NOT EXISTS xmpp_agent_access_rules (
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('jid', 'domain')),
    subject TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    visibility INTEGER NOT NULL DEFAULT 0 CHECK (visibility IN (0, 1)),
    invocation INTEGER NOT NULL DEFAULT 0 CHECK (invocation IN (0, 1)),
    created_at TEXT NOT NULL,
    PRIMARY KEY (subject_kind, subject)
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_presence_subscriptions (
    agent_jid TEXT NOT NULL REFERENCES xmpp_agent_endpoints(jid) ON DELETE CASCADE,
    subscriber_jid TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (agent_jid, subscriber_jid)
  );

  CREATE TABLE IF NOT EXISTS xmpp_agent_task_deliveries (
    task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
    channel_type TEXT NOT NULL,
    platform_id TEXT NOT NULL,
    thread_id TEXT,
    instance TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    delivered_at TEXT
  );
`;

export function initializeGatewaySchema(database: Database.Database): void {
  database.exec(GATEWAY_SCHEMA_SQL);
}
