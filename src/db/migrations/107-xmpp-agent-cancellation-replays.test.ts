import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migration107 } from './107-xmpp-agent-cancellation-replays.js';

describe('migration107', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('adds task-scoped durable cancellation replay identity with cascading retention', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    database.exec(`
      CREATE TABLE xmpp_agent_tasks (task_id TEXT PRIMARY KEY);
      INSERT INTO xmpp_agent_tasks VALUES ('task-1');
    `);

    migration107.up(database);
    database
      .prepare(
        `INSERT INTO xmpp_agent_cancellation_replays
           (task_id, request_fingerprint, expected_revision, accepted_revision)
         VALUES (?, ?, ?, ?)`,
      )
      .run('task-1', '{"reason":"stop"}', 3, 4);

    expect(database.prepare('SELECT * FROM xmpp_agent_cancellation_replays').get()).toEqual({
      task_id: 'task-1',
      request_fingerprint: '{"reason":"stop"}',
      expected_revision: 3,
      accepted_revision: 4,
    });
    database.prepare("DELETE FROM xmpp_agent_tasks WHERE task_id = 'task-1'").run();
    expect(database.prepare('SELECT * FROM xmpp_agent_cancellation_replays').all()).toEqual([]);
  });
});
