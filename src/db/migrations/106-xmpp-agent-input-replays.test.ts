import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { migration106 } from './106-xmpp-agent-input-replays.js';

describe('migration106', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('preserves prior input rows and permits durable history per task', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    database.exec(`
      CREATE TABLE xmpp_agent_tasks (task_id TEXT PRIMARY KEY);
      INSERT INTO xmpp_agent_tasks VALUES ('task-1');
      CREATE TABLE xmpp_agent_pending_inputs (
        task_id TEXT PRIMARY KEY REFERENCES xmpp_agent_tasks(task_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,
        question TEXT NOT NULL,
        schema_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        answered_json TEXT,
        answered_at TEXT
      );
      INSERT INTO xmpp_agent_pending_inputs
        VALUES ('task-1', 'input-1', 'First?', '{}', '2026-01-01T00:00:00.000Z',
                NULL, '"yes"', '2026-01-01T00:01:00.000Z');
    `);

    migration106.up(database);
    database
      .prepare(
        `INSERT INTO xmpp_agent_pending_inputs
          (task_id, request_id, question, schema_json, created_at)
         VALUES ('task-1', 'input-2', 'Second?', '{}', '2026-01-01T00:02:00.000Z')`,
      )
      .run();

    expect(
      database
        .prepare(
          `SELECT request_id, answered_json, expected_revision, accepted_revision
           FROM xmpp_agent_pending_inputs ORDER BY request_id`,
        )
        .all(),
    ).toEqual([
      {
        request_id: 'input-1',
        answered_json: '"yes"',
        expected_revision: null,
        accepted_revision: null,
      },
      {
        request_id: 'input-2',
        answered_json: null,
        expected_revision: null,
        accepted_revision: null,
      },
    ]);
  });
});
