import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/** Move XMPP-owned identity out of the core agent_groups entity and make
 * dynamic-address inboxes an explicit, transport-neutral messaging-group mode. */
export const migration101: Migration = {
  version: 101,
  name: 'xmpp-identities-and-reply-mode',
  disableForeignKeys: true,
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE xmpp_agent_identities (
        agent_group_id TEXT PRIMARY KEY REFERENCES agent_groups(id) ON DELETE CASCADE,
        jid            TEXT NOT NULL UNIQUE,
        created_at     TEXT NOT NULL
      );

      INSERT INTO xmpp_agent_identities (agent_group_id, jid, created_at)
      SELECT id, xmpp_jid, created_at
        FROM agent_groups
       WHERE xmpp_jid IS NOT NULL;

      ALTER TABLE messaging_groups
        ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'fixed'
        CHECK (reply_mode IN ('fixed', 'latest-sender'));

      UPDATE messaging_groups
         SET reply_mode = 'latest-sender'
       WHERE channel_type = 'xmpp'
         AND platform_id IN (SELECT jid FROM xmpp_agent_identities);

      CREATE TABLE agent_groups_new (
        id             TEXT PRIMARY KEY,
        name           TEXT NOT NULL,
        folder         TEXT NOT NULL UNIQUE,
        agent_provider TEXT,
        created_at     TEXT NOT NULL
      );
      INSERT INTO agent_groups_new (id, name, folder, agent_provider, created_at)
      SELECT id, name, folder, agent_provider, created_at FROM agent_groups;
      DROP TABLE agent_groups;
      ALTER TABLE agent_groups_new RENAME TO agent_groups;
    `);
  },
};
