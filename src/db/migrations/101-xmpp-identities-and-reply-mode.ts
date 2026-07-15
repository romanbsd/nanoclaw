import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/** Make dynamic-address inboxes an explicit, transport-neutral messaging-group mode. */
export const migration101: Migration = {
  version: 101,
  name: 'xmpp-identities-and-reply-mode',
  up(db: Database.Database) {
    db.exec(`
      ALTER TABLE messaging_groups
        ADD COLUMN reply_mode TEXT NOT NULL DEFAULT 'fixed'
        CHECK (reply_mode IN ('fixed', 'latest-sender'));
    `);
  },
};
