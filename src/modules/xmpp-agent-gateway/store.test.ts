import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { digestJson } from '@agent-xmpp/core';
import { AGENT_API_NS, type AgentApiManifest } from '@agent-xmpp/protocol';

import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { XmppAgentGatewayStore } from './store.js';

const manifest: AgentApiManifest = {
  manifestSpecVersion: '0',
  agent: { jid: 'mike@agents.test', name: 'mike', title: 'Mike', version: '1' },
  tools: [
    {
      name: 'review/自由',
      description: 'Review a branch',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { branch: { type: 'string' } },
        required: ['branch'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      annotations: { openWorldHint: false },
      [AGENT_API_NS]: { supportsProgress: true },
    },
  ],
};

const manifestV2: AgentApiManifest = {
  ...manifest,
  agent: { ...manifest.agent, title: 'Mike v2', version: '2' },
  tools: [
    {
      ...manifest.tools[0]!,
      description: 'Review a branch with the v2 contract',
      inputSchema: {
        ...manifest.tools[0]!.inputSchema,
        properties: {
          branch: { type: 'string' },
          thorough: { type: 'boolean' },
        },
      },
    },
  ],
};

function registerAndActivate(store: XmppAgentGatewayStore) {
  const registered = store.registerManifest(manifest, 'tenant-a');
  return store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
}

function admit(
  store: XmppAgentGatewayStore,
  retainUntil = '2099-01-01T00:00:00.000Z',
  requestId = 'request-abcdefghijklmnop',
) {
  const registered = store.getAgent(manifest.agent.jid)!;
  return store.admitTask({
    callerJid: 'jane@agents.test',
    notificationJid: 'jane@agents.test/device',
    targetJid: manifest.agent.jid,
    tenantId: 'tenant-a',
    requestId,
    fingerprint: digestJson({ stable: true }),
    tool: manifest.tools[0]!.name,
    apiVersion: manifest.agent.version,
    manifestHash: registered.manifestHash,
    arguments: { branch: 'main' },
    retainUntil,
    dispatch: { kind: 'task_invoke', payload: { arguments: { branch: 'main' } } },
  });
}

beforeEach(() => {
  const db = initTestDb();
  runMigrations(db);
});

afterEach(() => closeDb());

describe('ProtoXEP manifest persistence', () => {
  it('registers immutably without activation and activates only an exact hash', () => {
    const store = new XmppAgentGatewayStore();
    const first = store.registerManifest(manifest, 'tenant-a');
    expect(first.active).toBe(false);
    expect(store.getAgent(manifest.agent.jid)).toBeNull();
    expect(store.registerManifest(manifest, 'tenant-a').manifestHash).toBe(first.manifestHash);
    expect(() =>
      store.registerManifest(
        { ...manifest, agent: { ...manifest.agent, title: 'Changed without a new version' } },
        'tenant-a',
      ),
    ).toThrow('version conflict');
    expect(() => store.activateManifest(manifest.agent.jid, manifest.agent.version, 'bad-hash')).toThrow(
      'hash conflict',
    );
    expect(store.activateManifest(manifest.agent.jid, manifest.agent.version, first.manifestHash).active).toBe(true);
  });

  it('retains tombstones and protects versions referenced by retained tasks', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    admit(store);
    store.deactivateEndpoint(manifest.agent.jid);
    expect(() => store.removeVersion(manifest.agent.jid, manifest.agent.version)).toThrow('retained by a task');
  });

  it('pins old manifests across activation and protects live tasks after retain-until', () => {
    const store = new XmppAgentGatewayStore();
    const v1 = registerAndActivate(store);
    const admitted = admit(store, '2000-01-01T00:00:00.000Z');
    const v2 = store.registerManifest(manifestV2, 'tenant-a');

    store.activateManifest(manifest.agent.jid, manifestV2.agent.version, v2.manifestHash);

    expect(store.getAgent(manifest.agent.jid)).toMatchObject({
      manifestHash: v2.manifestHash,
      manifest: { agent: { version: '2' } },
    });
    expect(store.getAgent(manifest.agent.jid, manifest.agent.version, true)).toMatchObject({
      manifestHash: v1.manifestHash,
      manifest: { agent: { version: '1' } },
      tools: [{ name: manifest.tools[0]!.name, inputSchema: manifest.tools[0]!.inputSchema }],
    });
    expect(store.getTask(admitted.task.taskId)).toMatchObject({
      apiVersion: '1',
      manifestHash: v1.manifestHash,
    });
    expect(store.registrationStatus(manifest.agent.jid)?.versions).toEqual([
      expect.objectContaining({ version: '1', active: false, removable: false }),
      expect.objectContaining({ version: '2', active: true, removable: false }),
    ]);
    expect(() => store.removeVersion(manifest.agent.jid, '1')).toThrow('retained by a task');

    store.commitTransition({
      taskId: admitted.task.taskId,
      expectedRevision: 0,
      eventId: 'event-old-version-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { version: 1 }, isError: false } },
      result: { content: [], structuredContent: { version: 1 }, isError: false },
    });
    expect(store.registrationStatus(manifest.agent.jid)?.versions[0]).toMatchObject({
      version: '1',
      removable: true,
    });
  });

  it('persists activation and permanent version tombstones across restart', () => {
    const firstStore = new XmppAgentGatewayStore();
    const v1 = firstStore.registerManifest(manifest, 'tenant-a');
    const v2 = firstStore.registerManifest(manifestV2, 'tenant-a');
    firstStore.activateManifest(manifest.agent.jid, '2', v2.manifestHash);
    firstStore.removeVersion(manifest.agent.jid, '1');

    const restartedStore = new XmppAgentGatewayStore();
    expect(restartedStore.getAgent(manifest.agent.jid)).toMatchObject({
      manifestHash: v2.manifestHash,
      manifest: { agent: { version: '2' } },
    });
    expect(restartedStore.registrationStatus(manifest.agent.jid)).toMatchObject({
      activeVersion: '2',
      versions: [
        { version: '1', manifestHash: v1.manifestHash, active: false, removed: true, removable: false },
        { version: '2', manifestHash: v2.manifestHash, active: true, removed: false, removable: false },
      ],
    });
    expect(() =>
      restartedStore.registerManifest(
        { ...manifest, agent: { ...manifest.agent, title: 'Changed after removal' } },
        'tenant-a',
      ),
    ).toThrow('version conflict');
    expect(restartedStore.registerManifest(manifest, 'tenant-a')).toMatchObject({
      manifestHash: v1.manifestHash,
      active: false,
    });
    expect(restartedStore.getAgent(manifest.agent.jid, '1', true)?.canonicalManifest).toBe(v1.canonicalManifest);
  });

  it('blocks endpoint removal for any live pinned version and removes all versions after settlement', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const admitted = admit(store, '2000-01-01T00:00:00.000Z');
    const v2 = store.registerManifest(manifestV2, 'tenant-a');
    store.activateManifest(manifest.agent.jid, '2', v2.manifestHash);

    expect(() => store.removeEndpoint(manifest.agent.jid)).toThrow('retained by a task');
    store.commitTransition({
      taskId: admitted.task.taskId,
      expectedRevision: 0,
      eventId: 'event-endpoint-removal-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: {}, isError: false } },
      result: { content: [], structuredContent: {}, isError: false },
    });
    store.removeEndpoint(manifest.agent.jid);

    expect(store.getAgent(manifest.agent.jid)).toBeNull();
    expect(store.registrationStatus(manifest.agent.jid)).toMatchObject({
      activeVersion: undefined,
      versions: [
        { version: '1', active: false, removed: true, removable: false },
        { version: '2', active: false, removed: true, removable: false },
      ],
    });
  });
});

describe('ProtoXEP task state and replay invariants', () => {
  it('permits all and only the normative state transitions', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const states = ['accepted', 'running', 'input_required', 'cancelling', 'cancelled', 'failed', 'completed'] as const;
    const allowed = {
      accepted: new Set(['running', 'input_required', 'cancelling', 'cancelled', 'failed', 'completed']),
      running: new Set(['input_required', 'cancelling', 'cancelled', 'failed', 'completed']),
      input_required: new Set(['running', 'cancelling', 'cancelled', 'failed', 'completed']),
      cancelling: new Set(['cancelled', 'failed', 'completed']),
      cancelled: new Set<string>(),
      failed: new Set<string>(),
      completed: new Set<string>(),
    };
    let sequence = 0;

    for (const source of states) {
      for (const destination of states) {
        if (source === destination) continue;
        sequence++;
        const task = admit(
          store,
          '2099-01-01T00:00:00.000Z',
          `request-transition-${String(sequence).padStart(4, '0')}`,
        ).task;
        getDb().prepare('UPDATE xmpp_agent_tasks SET state = ? WHERE task_id = ?').run(source, task.taskId);
        const transition = () =>
          store.commitTransition({
            taskId: task.taskId,
            expectedRevision: 0,
            eventId: `event-transition-${sequence}`,
            type:
              destination === 'completed' || destination === 'failed' || destination === 'cancelled'
                ? destination
                : destination === 'input_required'
                  ? 'input_required'
                  : 'status',
            state: destination,
            payload: {},
          });

        if (allowed[source].has(destination)) {
          expect(transition().state).toBe(destination);
        } else {
          expect(transition).toThrow('transition');
        }
      }
    }
  });

  it('allows exactly one immutable terminal winner for completion, failure, and cancellation races', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const races = [
      ['completed', 'failed'],
      ['failed', 'cancelled'],
      ['cancelled', 'completed'],
    ] as const;

    for (const [winner, loser] of races) {
      const task = admit(store, '2099-01-01T00:00:00.000Z', `request-race-${winner}-${loser}`).task;
      const settled = store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 0,
        eventId: `event-${winner}-${task.taskId}`,
        type: winner,
        state: winner,
        payload: { winner },
        ...(winner === 'completed' ? { result: { content: [], structuredContent: { winner }, isError: false } } : {}),
        ...(winner === 'failed' ? { error: { code: 'winner', message: 'winner', retryable: false } } : {}),
      });
      expect(() =>
        store.commitTransition({
          taskId: task.taskId,
          expectedRevision: 0,
          eventId: `event-${loser}-${task.taskId}`,
          type: loser,
          state: loser,
          payload: { loser },
        }),
      ).toThrow();
      expect(store.getTask(task.taskId)).toEqual(settled);
      expect(store.listEvents(task.taskId)).toHaveLength(1);
    }
  });

  it('atomically admits a task with one durable dispatch and replays only an identical request', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const first = admit(store);
    expect(first.replay).toBe(false);
    expect(first.task.revision).toBe(0);
    expect(store.dueDispatches()).toHaveLength(1);
    expect(admit(store)).toMatchObject({ replay: true, task: { taskId: first.task.taskId } });
    expect(store.dueDispatches()).toHaveLength(1);
    expect(() =>
      store.admitTask({
        callerJid: first.task.callerJid,
        notificationJid: first.task.notificationJid,
        targetJid: first.task.targetJid,
        tenantId: first.task.tenantId,
        requestId: first.task.requestId,
        fingerprint: digestJson({ stable: false }),
        tool: first.task.tool,
        apiVersion: first.task.apiVersion,
        manifestHash: first.task.manifestHash,
        arguments: first.task.arguments,
        retainUntil: first.task.retainUntil,
        dispatch: { kind: 'task_invoke', payload: {} },
      }),
    ).toThrow('replay conflict');
  });

  it('preserves one admitted task and dispatch across a repository restart', () => {
    const firstStore = new XmppAgentGatewayStore();
    registerAndActivate(firstStore);
    const first = admit(firstStore);

    const restartedStore = new XmppAgentGatewayStore();
    expect(admit(restartedStore)).toMatchObject({ replay: true, task: { taskId: first.task.taskId } });
    expect(restartedStore.dueDispatches()).toHaveLength(1);
  });

  it('retains replay identity for a live task and forgets it only after terminal retention', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const first = admit(store, '2000-01-01T00:00:00.000Z');

    store.sweep();
    expect(store.getTask(first.task.taskId)?.state).toBe('accepted');
    expect(admit(store, '2000-01-01T00:00:00.000Z')).toMatchObject({
      replay: true,
      task: { taskId: first.task.taskId },
    });

    store.commitTransition({
      taskId: first.task.taskId,
      expectedRevision: 0,
      eventId: 'evt-completed-expired',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: {}, isError: false } },
      result: { content: [], structuredContent: {}, isError: false },
    });
    store.sweep();
    expect(store.getTask(first.task.taskId)).toBeNull();

    const repeated = admit(store, '2099-01-01T00:00:00.000Z');
    expect(repeated.replay).toBe(false);
    expect(repeated.task.taskId).not.toBe(first.task.taskId);
  });

  it('increments exactly once, persists one event, rejects stale/conflicting replays, and freezes terminals', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const task = admit(store).task;
    const running = store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 0,
      eventId: 'evt-running',
      type: 'status',
      state: 'running',
      payload: { state: 'running' },
    });
    expect(running.revision).toBe(1);
    expect(store.listEvents(task.taskId)).toHaveLength(1);
    expect(
      store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 0,
        eventId: 'evt-running',
        type: 'status',
        state: 'running',
        payload: { state: 'running' },
      }).revision,
    ).toBe(1);
    expect(() =>
      store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 0,
        eventId: 'evt-running',
        type: 'status',
        state: 'cancelling',
        payload: { state: 'running' },
      }),
    ).toThrow('conflicting event replay');
    expect(() =>
      store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 0,
        eventId: 'evt-stale',
        type: 'progress',
        payload: { percent: 50 },
      }),
    ).toThrow('stale task revision');
    const completed = store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 1,
      eventId: 'evt-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [] } },
      result: { content: [], isError: true },
    });
    expect(completed).toMatchObject({ state: 'completed', revision: 2, result: { isError: true } });
    expect(() =>
      store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 2,
        eventId: 'evt-after-terminal',
        type: 'progress',
        payload: {},
      }),
    ).toThrow('terminal task is immutable');
  });

  it('isolates opaque handles by agent group and session', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const task = admit(store).task;
    const handle = store.issueHandle('task', task.taskId, 'group-a', 'session-a', task.retainUntil);
    expect(handle).toMatch(/^task:[A-Za-z0-9_-]{22}$/);
    expect(store.resolveHandle('task', handle, 'group-a', 'session-a')).toBe(task.taskId);
    expect(store.resolveHandle('task', handle, 'group-a', 'session-b')).toBeNull();
    expect(store.resolveHandle('task', handle, 'group-b', 'session-a')).toBeNull();
  });

  it('fails expired input and garbage-collects retained terminal tasks', () => {
    const store = new XmppAgentGatewayStore();
    registerAndActivate(store);
    const task = admit(store, '2026-01-02T00:00:00.000Z').task;
    store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 0,
      eventId: 'evt-input',
      type: 'input_required',
      state: 'input_required',
      payload: { requestId: 'input-1' },
      pendingInput: {
        requestId: 'input-1',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:01:00.000Z',
      },
    });
    const swept = store.sweep('2026-01-01T00:02:00.000Z');
    expect(swept.expiredInputs).toBe(1);
    expect(store.getTask(task.taskId)).toMatchObject({
      state: 'failed',
      error: { code: 'nanoclaw:input-expired' },
    });
    expect(store.sweep('2026-01-03T00:00:00.000Z').retainedTasks).toBe(1);
    expect(store.getTask(task.taskId)).toBeNull();
  });

  it('migration 102 removes the private tables while preserving XMPP identities', () => {
    const tables = getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'xmpp_agent_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toContain('xmpp_agent_manifests');
    expect(tables.map((row) => row.name)).not.toContain('xmpp_agent_apis');
    expect(
      getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'xmpp_agent_identities'").get(),
    ).toBeDefined();
  });
});
