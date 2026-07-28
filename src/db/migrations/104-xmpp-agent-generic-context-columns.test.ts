import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migration104 } from './104-xmpp-agent-generic-context-columns.js';

describe('migration104', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('renames legacy NanoClaw context columns without losing rows', () => {
    database = new Database(':memory:');
    database.exec(`
      CREATE TABLE xmpp_agent_task_waiters (
        task_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, request_id)
      );
      CREATE TABLE xmpp_agent_handles (
        handle TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        object_id TEXT NOT NULL,
        agent_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (kind, object_id, agent_group_id, session_id)
      );
      INSERT INTO xmpp_agent_task_waiters
        VALUES ('task:1', 'request:1', 'owner:1', 'context:1', '2026-01-01T00:00:00.000Z');
      INSERT INTO xmpp_agent_handles
        VALUES (
          'agent:1', 'agent', 'agent@example.test', 'owner:1', 'context:1',
          '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        );
    `);

    migration104.up(database);

    expect(database.prepare('SELECT owner_id, context_id FROM xmpp_agent_task_waiters').get()).toEqual({
      owner_id: 'owner:1',
      context_id: 'context:1',
    });
    expect(database.prepare('SELECT owner_id, context_id FROM xmpp_agent_handles').get()).toEqual({
      owner_id: 'owner:1',
      context_id: 'context:1',
    });
  });

  it('is a no-op when the generic columns already exist', () => {
    database = new Database(':memory:');
    database.exec(`
      CREATE TABLE xmpp_agent_task_waiters (owner_id TEXT, context_id TEXT);
      CREATE TABLE xmpp_agent_handles (owner_id TEXT, context_id TEXT);
    `);

    expect(() => migration104.up(database!)).not.toThrow();
  });
});
