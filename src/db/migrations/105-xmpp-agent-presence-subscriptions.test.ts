import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migration105 } from './105-xmpp-agent-presence-subscriptions.js';

describe('migration105', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('adds durable virtual-agent presence subscriptions', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    database.exec(`
      CREATE TABLE xmpp_agent_endpoints (
        jid TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        active_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO xmpp_agent_endpoints
        VALUES ('jane@example.test', 'default', NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);

    migration105.up(database);
    database
      .prepare(
        `INSERT INTO xmpp_agent_presence_subscriptions
           (agent_jid, subscriber_jid, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run('jane@example.test', 'john@example.test', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    expect(database.prepare('SELECT agent_jid, subscriber_jid FROM xmpp_agent_presence_subscriptions').get()).toEqual({
      agent_jid: 'jane@example.test',
      subscriber_jid: 'john@example.test',
    });
    expect(() => migration105.up(database!)).not.toThrow();
  });
});
