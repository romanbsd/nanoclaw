import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

/** Retain accepted cancellation identity so a lost IQ result is safely replayable. */
export const migration107: Migration = {
  version: 107,
  name: 'xmpp-agent-cancellation-replays',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS xmpp_agent_cancellation_replays (
        task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        request_fingerprint TEXT NOT NULL,
        expected_revision INTEGER NOT NULL,
        accepted_revision INTEGER NOT NULL
      );
    `);
  },
};
