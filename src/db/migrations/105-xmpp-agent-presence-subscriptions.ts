import type Database from 'better-sqlite3';

import type { Migration } from './index.js';

/** Persist virtual-agent roster subscribers so presence survives host restarts. */
export const migration105: Migration = {
  version: 105,
  name: 'xmpp-agent-presence-subscriptions',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS xmpp_agent_presence_subscriptions (
        agent_jid TEXT NOT NULL REFERENCES xmpp_agent_endpoints(jid) ON DELETE CASCADE,
        subscriber_jid TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_jid, subscriber_jid)
      );
    `);
  },
};
