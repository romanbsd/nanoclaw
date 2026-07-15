import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { migration099 } from './099-agent-xmpp-orchestrator.js';
import { migration101 } from './101-xmpp-identities-and-reply-mode.js';

describe('xmpp identities and reply mode migration', () => {
  it('keeps XMPP identity out of agent_groups and adds generic reply mode', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE agent_groups (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT NOT NULL UNIQUE,
        agent_provider TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE messaging_groups (
        id TEXT PRIMARY KEY, channel_type TEXT NOT NULL, platform_id TEXT NOT NULL,
        instance TEXT NOT NULL, name TEXT, is_group INTEGER DEFAULT 0,
        unknown_sender_policy TEXT NOT NULL DEFAULT 'strict', created_at TEXT NOT NULL,
        denied_at TEXT, UNIQUE(channel_type, platform_id, instance)
      );
      INSERT INTO agent_groups VALUES ('ag-1', 'A', 'a', NULL, '2026-01-01T00:00:00.000Z');
    `);

    migration099.up(db);
    migration101.up(db);

    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'xmpp_agent_identities'").pluck().get()).toBe(
      'xmpp_agent_identities',
    );
    expect(db.prepare("PRAGMA table_info('messaging_groups')").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'reply_mode', dflt_value: "'fixed'" })]),
    );
    const columns = db.prepare("PRAGMA table_info('agent_groups')").all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).not.toContain('xmpp_jid');
    db.close();
  });
});
