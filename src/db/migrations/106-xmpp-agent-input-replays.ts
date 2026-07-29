import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

/**
 * Retain every interactive-input request for idempotent accepted-IQ replay.
 * The previous task_id primary key discarded older accepted answers when a
 * task asked a second question.
 */
export const migration106: Migration = {
  version: 106,
  name: 'xmpp-agent-input-replays',
  disableForeignKeys: true,
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE xmpp_agent_pending_inputs_new (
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

      INSERT INTO xmpp_agent_pending_inputs_new
        (task_id, request_id, question, schema_json, created_at, expires_at,
         answered_json, answered_at, expected_revision, accepted_revision)
      SELECT task_id, request_id, question, schema_json, created_at, expires_at,
             answered_json, answered_at, NULL, NULL
      FROM xmpp_agent_pending_inputs;

      DROP TABLE xmpp_agent_pending_inputs;
      ALTER TABLE xmpp_agent_pending_inputs_new RENAME TO xmpp_agent_pending_inputs;

      CREATE UNIQUE INDEX idx_xmpp_agent_one_pending_input
        ON xmpp_agent_pending_inputs(task_id) WHERE answered_at IS NULL;
    `);
  },
};
