import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/** Restore durable synchronous-call waiters for databases that already ran migration 102. */
export const migration103: Migration = {
  version: 103,
  name: 'xmpp-agent-task-waiters',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS xmpp_agent_task_waiters (
        task_id TEXT NOT NULL REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id)
      );
    `);
  },
};
