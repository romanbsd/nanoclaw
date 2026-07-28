import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some((item) => item.name === column);
}

/** Rename NanoClaw-specific storage labels to the generic core port vocabulary. */
export const migration104: Migration = {
  version: 104,
  name: 'xmpp-agent-generic-context-columns',
  up(db: Database.Database) {
    if (hasColumn(db, 'xmpp_agent_task_waiters', 'agent_group_id')) {
      db.exec(`
        ALTER TABLE xmpp_agent_task_waiters RENAME COLUMN agent_group_id TO owner_id;
        ALTER TABLE xmpp_agent_task_waiters RENAME COLUMN session_id TO context_id;
      `);
    }
    if (hasColumn(db, 'xmpp_agent_handles', 'agent_group_id')) {
      db.exec(`
        ALTER TABLE xmpp_agent_handles RENAME COLUMN agent_group_id TO owner_id;
        ALTER TABLE xmpp_agent_handles RENAME COLUMN session_id TO context_id;
      `);
    }
  },
};
