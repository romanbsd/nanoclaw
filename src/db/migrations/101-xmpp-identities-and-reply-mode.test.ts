import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration101 } from './101-xmpp-identities-and-reply-mode.js';

describe('xmpp identities and reply mode migration', () => {
  it('backfills identities, marks inboxes dynamic, and removes the core JID column', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE agent_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL UNIQUE,
        agent_provider TEXT, created_at TEXT NOT NULL, xmpp_jid TEXT
      );
      CREATE TABLE messaging_groups (
        id TEXT PRIMARY KEY, channel_type TEXT NOT NULL, platform_id TEXT NOT NULL,
        instance TEXT NOT NULL, name TEXT, is_group INTEGER DEFAULT 0,
        unknown_sender_policy TEXT NOT NULL DEFAULT 'strict', created_at TEXT NOT NULL,
        denied_at TEXT, UNIQUE(channel_type, platform_id, instance)
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL REFERENCES agent_groups(id)
      );
      INSERT INTO agent_groups VALUES ('ag-1', 'A', 'a', NULL, '2026-01-01T00:00:00.000Z', 'a@example.org');
      INSERT INTO messaging_groups VALUES (
        'mg-1', 'xmpp', 'a@example.org', 'xmpp', 'A', 0, 'public', '2026-01-01T00:00:00.000Z', NULL
      );
      INSERT INTO sessions VALUES ('s-1', 'ag-1');
    `);

    migration101.up(db);
    db.pragma('foreign_keys = ON');

    expect(db.prepare('SELECT jid FROM xmpp_agent_identities').pluck().get()).toBe('a@example.org');
    expect(db.prepare('SELECT reply_mode FROM messaging_groups').pluck().get()).toBe('latest-sender');
    const columns = db.prepare("PRAGMA table_info('agent_groups')").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain('xmpp_jid');
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });
});
