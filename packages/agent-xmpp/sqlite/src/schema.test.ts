import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { initializeGatewaySchema } from './schema.js';

describe('initializeGatewaySchema', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('creates the complete gateway schema and is idempotent', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');

    initializeGatewaySchema(database);
    initializeGatewaySchema(database);

    const tables = database
      .prepare(
        `SELECT name
         FROM sqlite_master
         WHERE type = 'table' AND name LIKE 'xmpp_agent_%'
         ORDER BY name`,
      )
      .all()
      .map((row) => (row as { name: string }).name);

    expect(tables).toEqual([
      'xmpp_agent_access_rules',
      'xmpp_agent_cancellation_replays',
      'xmpp_agent_dispatch_outbox',
      'xmpp_agent_endpoints',
      'xmpp_agent_handles',
      'xmpp_agent_invocation_replays',
      'xmpp_agent_manifests',
      'xmpp_agent_pending_inputs',
      'xmpp_agent_presence_subscriptions',
      'xmpp_agent_task_deliveries',
      'xmpp_agent_task_events',
      'xmpp_agent_task_waiters',
      'xmpp_agent_tasks',
    ]);
    expect(
      (database.pragma('table_info(xmpp_agent_handles)') as Array<{ name: string }>).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(['owner_id', 'context_id']));
    expect(
      (database.pragma('table_info(xmpp_agent_task_waiters)') as Array<{ name: string }>).map(({ name }) => name),
    ).toEqual(expect.arrayContaining(['owner_id', 'context_id']));
  });
});
