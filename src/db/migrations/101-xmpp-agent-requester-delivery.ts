import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

export const migration101: Migration = {
  version: 101,
  name: 'xmpp-agent-requester-delivery',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS xmpp_agent_task_deliveries (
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
