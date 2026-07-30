import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { SqliteGatewayRepository } from './repository.js';
import { initializeGatewaySchema } from './schema.js';

describe('SqliteGatewayRepository input transitions', () => {
  let database: Database.Database | undefined;

  afterEach(() => database?.close());

  it('atomically records an input answer and retains it through completion', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    initializeGatewaySchema(database);
    const now = new Date().toISOString();
    database
      .prepare(
        `INSERT INTO xmpp_agent_endpoints (jid, tenant_id, active_version, created_at, updated_at)
         VALUES ('jane@example.test', 'default', '1.0.0', ?, ?)`,
      )
      .run(now, now);
    database
      .prepare(
        `INSERT INTO xmpp_agent_manifests
          (jid, version, canonical_json, manifest_hash, registered_at, removed_at)
         VALUES ('jane@example.test', '1.0.0', '{}', 'hash', ?, NULL)`,
      )
      .run(now);
    database
      .prepare(
        `INSERT INTO xmpp_agent_tasks
          (task_id, request_id, caller_jid, notification_jid, target_jid, tenant_id,
           tool_name, api_version, manifest_hash, arguments_json, request_fingerprint,
           state, revision, retain_until, created_at, updated_at)
         VALUES ('task-1', 'request-1', 'john@example.test', 'john@example.test/device',
           'jane@example.test', 'default', 'choose_break', '1.0.0', 'hash', '{}',
           'fingerprint', 'running', 0, ?, ?, ?)`,
      )
      .run(new Date(Date.now() + 86_400_000).toISOString(), now, now);

    const repository = new SqliteGatewayRepository(() => database!);
    repository.commitTransition({
      taskId: 'task-1',
      expectedRevision: 0,
      eventId: 'event-input',
      type: 'input_required',
      state: 'input_required',
      payload: { question: 'Choose', inputSchema: { type: 'string' } },
      pendingInput: {
        requestId: 'input-1',
        question: 'Choose',
        inputSchema: { type: 'string' },
        createdAt: now,
      },
    });
    repository.commitTransition({
      taskId: 'task-1',
      expectedRevision: 1,
      eventId: 'event-answer',
      type: 'status',
      state: 'running',
      payload: { state: 'running', updatedAt: now },
      pendingInput: null,
      inputAnswer: { requestId: 'input-1', input: 'walk', answeredAt: now },
    });
    repository.commitTransition({
      taskId: 'task-1',
      expectedRevision: 2,
      eventId: 'event-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { choice: 'walk' } },
    });

    expect(
      database
        .prepare(
          `SELECT request_id, answered_json, answered_at, expected_revision, accepted_revision
           FROM xmpp_agent_pending_inputs WHERE task_id = 'task-1'`,
        )
        .get(),
    ).toEqual({
      request_id: 'input-1',
      answered_json: '"walk"',
      answered_at: now,
      expected_revision: 1,
      accepted_revision: 2,
    });
    expect(repository.getInputRequest('task-1', 'input-1')).toEqual({
      requestId: 'input-1',
      input: 'walk',
      expectedRevision: 1,
      acceptedRevision: 2,
    });

    database
      .prepare("UPDATE xmpp_agent_tasks SET retain_until = '2026-07-29T10:00:00.0000001Z' WHERE task_id = 'task-1'")
      .run();
    expect(repository.sweep('2026-07-29T10:00:00.0000000Z').retainedTasks).toBe(0);
    expect(repository.getTask('task-1')).not.toBeNull();
    expect(repository.sweep('2026-07-29T10:00:00.001Z').retainedTasks).toBe(1);
    expect(repository.getTask('task-1')).toBeNull();
  });

  it('persists virtual-agent presence subscriptions across repository instances', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    initializeGatewaySchema(database);
    const now = new Date().toISOString();
    database
      .prepare(
        `INSERT INTO xmpp_agent_endpoints (jid, tenant_id, active_version, created_at, updated_at)
         VALUES ('jane@example.test', 'default', NULL, ?, ?)`,
      )
      .run(now, now);

    new SqliteGatewayRepository(() => database!).setPresenceSubscription(
      'jane@example.test',
      'john@example.test',
      true,
    );
    const reopened = new SqliteGatewayRepository(() => database!);
    const inserted = database
      .prepare(
        `SELECT created_at, updated_at
         FROM xmpp_agent_presence_subscriptions
         WHERE agent_jid = ? AND subscriber_jid = ?`,
      )
      .get('jane@example.test', 'john@example.test');
    reopened.setPresenceSubscription('jane@example.test', 'john@example.test', true);
    expect(reopened.listPresenceSubscriptions()).toEqual([
      { agentJid: 'jane@example.test', subscriberJid: 'john@example.test' },
    ]);
    expect(
      database
        .prepare(
          `SELECT created_at, updated_at
           FROM xmpp_agent_presence_subscriptions
           WHERE agent_jid = ? AND subscriber_jid = ?`,
        )
        .get('jane@example.test', 'john@example.test'),
    ).toEqual(inserted);

    reopened.setPresenceSubscription('jane@example.test', 'john@example.test', false);
    expect(reopened.listPresenceSubscriptions()).toEqual([]);
  });

  // Covers: MSG-012, MSG-013, PRIV-006, PRIV-007.
  it('keeps the first authenticated requester route immutable and lists pending terminal delivery', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    initializeGatewaySchema(database);
    const now = new Date().toISOString();
    database.exec(`
      INSERT INTO xmpp_agent_endpoints (jid, tenant_id, active_version, created_at, updated_at)
      VALUES ('jane@example.test', 'default', NULL, '${now}', '${now}');
      INSERT INTO xmpp_agent_manifests
        (jid, version, canonical_json, manifest_hash, registered_at, removed_at)
      VALUES ('jane@example.test', '1', '{}', 'hash', '${now}', NULL);
      INSERT INTO xmpp_agent_tasks
        (task_id, request_id, caller_jid, notification_jid, target_jid, tenant_id,
         tool_name, api_version, manifest_hash, arguments_json, request_fingerprint,
         state, revision, result_json, retain_until, created_at, updated_at)
      VALUES ('task-delivery', 'request-delivery', 'john@example.test',
        'john@example.test/device', 'jane@example.test', 'default', 'echo', '1',
        'hash', '{}', 'fingerprint', 'completed', 1,
        '{"content":[{"type":"text","text":"done"}],"isError":false}',
        '2099-01-01T00:00:00.000Z', '${now}', '${now}');
    `);
    const repository = new SqliteGatewayRepository(() => database!);
    repository.setTaskDelivery('task-delivery', {
      channelType: 'xmpp',
      platformId: 'john@example.test/device',
      threadId: null,
      instance: 'xmpp',
      deliveryId: 'delivery-original',
      sourceMessageId: 'source-original',
    });
    repository.setTaskDelivery('task-delivery', {
      channelType: 'xmpp',
      platformId: 'attacker@example.test/device',
      threadId: 'replaced',
      instance: 'xmpp',
      deliveryId: 'delivery-replaced',
      sourceMessageId: 'source-replaced',
    });

    expect(repository.getTaskDelivery('task-delivery')).toEqual({
      channelType: 'xmpp',
      platformId: 'john@example.test/device',
      threadId: null,
      instance: 'xmpp',
      deliveryId: 'delivery-original',
      sourceMessageId: 'source-original',
    });
    expect(repository.listPendingTaskDeliveries()).toHaveLength(1);
    repository.markTaskDelivered('task-delivery');
    expect(repository.listPendingTaskDeliveries()).toEqual([]);
    database
      .prepare('UPDATE xmpp_agent_tasks SET retain_until = ? WHERE task_id = ?')
      .run('2026-07-30T00:00:00.000Z', 'task-delivery');
    expect(repository.sweep('2026-07-30T00:00:00.001Z').retainedTasks).toBe(1);
    expect(repository.getTaskDelivery('task-delivery')).toBeUndefined();
  });

  it('keeps manifest, endpoint, implementation, and MCP protocol versions distinct in bridge discovery', () => {
    database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    initializeGatewaySchema(database);
    const repository = new SqliteGatewayRepository(() => database!);
    const registered = repository.registerManifest(
      {
        manifestSpecVersion: '0',
        agent: {
          jid: 'weather@example.test',
          name: 'weather',
          title: 'Weather',
          version: 'weather.v3',
        },
        implementation: { name: 'weather-mcp', version: '4.2.0' },
        mcpProtocolVersion: '2025-11-25',
        tools: [
          {
            name: 'forecast',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: false },
            execution: { taskSupport: 'required' },
            _meta: { 'example:opaque': true },
          },
        ],
      },
      'default',
    );
    repository.activateManifest('weather@example.test', 'weather.v3', registered.manifestHash);

    expect(repository.discover('default', 'weather')).toMatchObject([
      {
        endpointId: 'weather@example.test',
        manifestSpecVersion: '0',
        implementation: { name: 'weather-mcp', version: '4.2.0' },
        mcpProtocolVersion: '2025-11-25',
        server: { name: 'weather', version: 'weather.v3' },
        tools: [
          {
            name: 'forecast',
            annotations: { readOnlyHint: false },
            execution: { taskSupport: 'required' },
            _meta: { 'example:opaque': true },
          },
        ],
      },
    ]);
  });
});
