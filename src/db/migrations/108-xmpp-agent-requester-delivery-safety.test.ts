import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migration108 } from './108-xmpp-agent-requester-delivery-safety.js';

describe('migration108', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('adds and backfills a stable delivery identity without inventing provenance', () => {
    database = new Database(':memory:');
    database.exec(`
      CREATE TABLE xmpp_agent_task_deliveries (
        task_id TEXT PRIMARY KEY,
        channel_type TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        thread_id TEXT,
        instance TEXT NOT NULL,
        delivered_at TEXT
      );
      INSERT INTO xmpp_agent_task_deliveries
      VALUES ('task-1', 'xmpp', 'human@example.test/device', NULL, 'xmpp', NULL);
    `);

    migration108.up(database);
    expect(
      database
        .prepare('SELECT delivery_id, source_message_id FROM xmpp_agent_task_deliveries WHERE task_id = ?')
        .get('task-1'),
    ).toEqual({
      delivery_id: 'xmpp-requester-task-1',
      source_message_id: null,
    });
  });
});
