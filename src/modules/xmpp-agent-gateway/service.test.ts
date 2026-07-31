import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  XmppAgentGatewayService,
  closeSchemaWorkers,
  type AgentRuntime,
  type GatewayAuthorization,
  type GatewayPrincipal,
  type RequesterDeliveryExtension,
} from '@agent-xmpp/core';
import { AGENT_API_NS, JSON_MEDIA_TYPE, type AgentApiManifest, type AgentTaskRecord } from '@agent-xmpp/protocol';
import { buildAcceptedResult, parseTaskInvocation, xml } from '@agent-xmpp/gateway';

import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { XmppAgentGatewayStore } from './store.js';
import { XmppPeerTaskTransport } from './xmpp-peer-transport.js';

const manifest: AgentApiManifest = {
  manifestSpecVersion: '0',
  agent: { jid: 'remote@remote.test', name: 'remote', version: '1' },
  tools: [
    {
      name: 'echo',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      [AGENT_API_NS]: {},
    },
  ],
};

const principal: GatewayPrincipal = {
  bareJid: 'caller@agents.test',
  fullJid: 'caller@agents.test/device',
  tenantId: 'tenant-a',
  locality: 'local',
  known: true,
};

const policy: GatewayAuthorization = {
  principal: () => principal,
  maySee: (value, tenant) => value.known && value.tenantId === tenant,
  mayInvoke: (value, tenant) => value.known && value.tenantId === tenant,
  mayReadPublicProfile: (value, tenant) => value.locality === 'local' || (value.known && value.tenantId === tenant),
  maySelfRegister: () => false,
  mayAdmin: () => false,
  mayRunTool: () => true,
};

const runtime: AgentRuntime = {
  principal: () => principal,
  resolveLocalEndpoint: () => undefined,
  resolveTaskSession: vi.fn(),
  dispatch: vi.fn(),
  emit: vi.fn(),
  respond: vi.fn(),
};

beforeEach(() => {
  const db = initTestDb();
  runMigrations(db);
  vi.clearAllMocks();
});

afterEach(() => closeDb());
afterAll(async () => closeSchemaWorkers());

describe('remote ProtoXEP task service', () => {
  it('validates, durably admits, retries the identical IQ, and authenticates remote events', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const seen: string[] = [];
    let attempts = 0;
    let recoverTerminal = false;
    const remoteIq = vi.fn(async (request: ReturnType<typeof xml>) => {
      seen.push(request.toString());
      if (request.getChild('task-state-request', 'urn:xmpp:agent-task:0')) {
        return xml(
          'iq',
          { type: 'result', id: request.attrs.id, from: manifest.agent.jid, to: principal.bareJid },
          xml(
            'task-state',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'task-id': 'remote-task-abcdefghijkl',
              endpoint: manifest.agent.jid,
              state: recoverTerminal ? 'completed' : 'running',
              revision: recoverTerminal ? '5' : '3',
              'api-version': manifest.agent.version,
              created: '2026-07-28T00:00:00.000Z',
              updated: '2026-07-28T00:02:00.000Z',
              'retain-until': '2026-07-29T00:00:00.000Z',
              'result-available': String(recoverTerminal),
            },
            xml(
              'manifest-hash',
              {},
              xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, registered.manifestHash),
            ),
          ),
        );
      }
      if (request.getChild('task-result-request', 'urn:xmpp:agent-task:0')) {
        return xml(
          'iq',
          { type: 'result', id: request.attrs.id, from: manifest.agent.jid, to: principal.bareJid },
          xml(
            'task-result',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'task-id': 'remote-task-abcdefghijkl',
              state: 'completed',
              revision: '5',
              'media-type': JSON_MEDIA_TYPE,
            },
            JSON.stringify({
              result: {
                content: [{ type: 'text', text: 'recovered' }],
                structuredContent: { recovered: true },
                isError: false,
              },
              summary: 'Recovered completion',
            }),
          ),
        );
      }
      attempts++;
      if (attempts === 1) throw new Error('simulated timeout');
      const invocation = parseTaskInvocation(request)!;
      return buildAcceptedResult(
        request,
        {
          requestId: invocation.requestId,
          taskId: 'remote-task-abcdefghijkl',
          revision: 0,
          created: '2026-07-28T00:00:00.000Z',
          retainUntil: '2026-07-29T00:00:00.000Z',
        },
        manifest.agent.jid,
      );
    });
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      peerTransport: new XmppPeerTaskTransport(remoteIq),
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-abcdefghijklmnop',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    expect(service.authorizedTask(task.taskId, principal, manifest.agent.jid)).toMatchObject({
      taskId: task.taskId,
    });
    expect(service.authorizedTask(task.taskId, { ...principal, tenantId: 'tenant-b' }, manifest.agent.jid)).toBeNull();
    expect(
      service.authorizedTask(task.taskId, { ...principal, bareJid: 'other@example.org' }, manifest.agent.jid),
    ).toBeNull();
    expect(service.authorizedTask(task.taskId, principal, 'other@remote.test')).toBeNull();
    expect(store.dueDispatches()).toHaveLength(1);

    await service.dispatchOutbox();
    expect(remoteIq).toHaveBeenCalledTimes(1);
    getDb().prepare("UPDATE xmpp_agent_dispatch_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z'").run();
    await service.dispatchOutbox();
    expect(remoteIq).toHaveBeenCalledTimes(2);
    expect(seen[1]).toBe(seen[0]);
    expect(store.dueDispatches()).toHaveLength(0);
    expect(store.getTaskByWireId('remote-task-abcdefghijkl')?.taskId).toBe(task.taskId);

    await expect(
      service.acceptRemoteEvent({
        taskId: 'remote-task-abcdefghijkl',
        eventId: 'remote-event-1',
        revision: 1,
        type: 'status',
        from: 'attacker@remote.test',
        to: principal.fullJid,
        payload: { state: 'running', updatedAt: '2026-07-28T00:01:00.000Z' },
      }),
    ).rejects.toThrow('not found');
    const event = {
      taskId: 'remote-task-abcdefghijkl',
      eventId: 'remote-event-1',
      revision: 1,
      type: 'status' as const,
      from: `${manifest.agent.jid}/worker`,
      to: `${principal.bareJid}/other-resource`,
      payload: { state: 'running', updatedAt: '2026-07-28T00:01:00.000Z' },
    };
    await expect(service.acceptRemoteEvent({ ...event, from: 'attacker@remote.test/resource' })).rejects.toThrowError(
      'task event not found',
    );
    await service.acceptRemoteEvent(event);
    await service.acceptRemoteEvent(event);
    expect(store.listEvents(task.taskId)).toHaveLength(1);
    await expect(
      service.acceptRemoteEvent({
        ...event,
        eventId: 'remote-event-conflict',
        payload: { state: 'cancelling', updatedAt: '2026-07-28T00:01:00.000Z' },
      }),
    ).rejects.toThrowError('conflicting task event revision');
    expect(store.getTask(task.taskId)).toMatchObject({ state: 'running', revision: 1 });
    expect(store.listEvents(task.taskId)).toHaveLength(1);
    for (const [type, payload] of [
      ['status', { state: 'running' }],
      ['progress', { percent: Number.NaN }],
      ['input_required', { requestId: 'too-short' }],
      ['completed', { result: { structuredContent: { missing: 'content' } } }],
      ['failed', { error: { code: 'failed', message: '', retryable: false } }],
      ['cancelled', { unexpected: true }],
    ] as const) {
      await expect(
        service.acceptRemoteEvent({
          ...event,
          eventId: `remote-invalid-${type}-event`,
          revision: 2,
          type,
          payload,
        }),
      ).rejects.toThrowError('task event schema validation failed');
      expect(store.getTask(task.taskId)).toMatchObject({ state: 'running', revision: 1 });
      expect(store.listEvents(task.taskId)).toHaveLength(1);
    }
    await service.acceptRemoteEvent({
      taskId: 'remote-task-abcdefghijkl',
      eventId: 'remote-event-gap',
      revision: 3,
      type: 'progress',
      from: manifest.agent.jid,
      to: principal.fullJid,
      payload: { percent: 75 },
    });
    expect(store.getTask(task.taskId)).toMatchObject({ state: 'running', revision: 3 });
    expect(remoteIq.mock.calls.at(-1)?.[0].getChild('task-state-request', 'urn:xmpp:agent-task:0')).toBeDefined();

    recoverTerminal = true;
    await service.acceptRemoteEvent({
      taskId: 'remote-task-abcdefghijkl',
      eventId: 'remote-event-terminal-gap',
      revision: 5,
      type: 'progress',
      from: manifest.agent.jid,
      to: principal.fullJid,
      payload: { percent: 100 },
    });
    expect(store.getTask(task.taskId)).toMatchObject({
      state: 'completed',
      revision: 5,
      result: { structuredContent: { recovered: true } },
      summary: 'Recovered completion',
    });
    expect(runtime.emit).not.toHaveBeenCalled();
  });

  it('replays before capacity checks and conflicts on every changed fingerprint field', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      limits: { maxActiveTasksPerEndpoint: 1 },
    });
    const invocation = {
      requestId: 'request-replayabcdefgh',
      tool: 'echo',
      apiVersion: manifest.agent.version,
      manifestHash: registered.manifestHash,
      callerJid: principal.bareJid,
      notificationJid: principal.fullJid,
      toJid: manifest.agent.jid,
      arguments: { text: 'hello' },
    };

    const first = await service.acceptInvocation(invocation, principal);
    const replay = await service.acceptInvocation(
      { ...invocation, notificationJid: 'caller@agents.test/other-resource' },
      { ...principal, fullJid: 'caller@agents.test/other-resource' },
    );
    expect(replay.taskId).toBe(first.taskId);
    expect(store.dueDispatches()).toHaveLength(1);

    for (const changed of [
      { ...invocation, tool: 'other-tool' },
      { ...invocation, apiVersion: '2' },
      { ...invocation, manifestHash: 'different-manifest-hash' },
      { ...invocation, arguments: { text: 'changed' } },
      { ...invocation, deadline: '2099-01-01T00:00:00.000Z' },
    ]) {
      await expect(service.acceptInvocation(changed, principal)).rejects.toThrow('request replay conflict');
    }
    expect(store.dueDispatches()).toHaveLength(1);
  });

  it('retains admission through a deadline later than the normal replay window', async () => {
    const now = new Date('2026-07-29T10:00:00.000Z');
    const deadline = new Date(now.getTime() + 5_000).toISOString();
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      clock: { now: () => now },
      limits: { retentionMs: 1_000 },
    });

    const task = await service.acceptInvocation(
      {
        requestId: 'request-deadlineabcdef',
        tool: 'echo',
        apiVersion: manifest.agent.version,
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
        deadline,
      },
      principal,
    );

    expect(task.retainUntil).toBe(deadline);
    expect(
      (
        getDb().prepare('SELECT expires_at FROM xmpp_agent_invocation_replays WHERE task_id = ?').get(task.taskId) as {
          expires_at: string;
        }
      ).expires_at,
    ).toBe(deadline);
  });

  it('scopes the same request ID independently to caller and target bare JIDs', async () => {
    const store = new XmppAgentGatewayStore();
    const firstRegistration = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, firstRegistration.manifestHash);
    const otherManifest = {
      ...manifest,
      agent: { ...manifest.agent, jid: 'other@remote.test', name: 'other' },
    };
    const otherRegistration = store.registerManifest(otherManifest, 'tenant-a');
    store.activateManifest(otherManifest.agent.jid, otherManifest.agent.version, otherRegistration.manifestHash);
    const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: policy });
    const invocation = {
      requestId: 'request-scopedabcdefgh',
      tool: 'echo',
      apiVersion: manifest.agent.version,
      manifestHash: firstRegistration.manifestHash,
      callerJid: principal.bareJid,
      notificationJid: principal.fullJid,
      toJid: manifest.agent.jid,
      arguments: { text: 'hello' },
    };

    const first = await service.acceptInvocation(invocation, principal);
    const otherCaller = await service.acceptInvocation(invocation, {
      ...principal,
      bareJid: 'other-caller@agents.test',
      fullJid: 'other-caller@agents.test/device',
    });
    const otherTarget = await service.acceptInvocation(
      {
        ...invocation,
        toJid: otherManifest.agent.jid,
        manifestHash: otherRegistration.manifestHash,
      },
      principal,
    );

    expect(new Set([first.taskId, otherCaller.taskId, otherTarget.taskId]).size).toBe(3);
    expect(store.dueDispatches()).toHaveLength(3);
  });

  it('rejects invalid input before admission and fail-closes permission-bearing tools', async () => {
    const store = new XmppAgentGatewayStore();
    const constrained = {
      ...manifest,
      agent: { ...manifest.agent, version: '2' },
      tools: [
        {
          ...manifest.tools[0]!,
          [AGENT_API_NS]: { requiredPermissions: ['remote.write'] },
        },
      ],
    };
    const registered = store.registerManifest(constrained, 'tenant-a');
    store.activateManifest(constrained.agent.jid, constrained.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({ repository: store, runtime });
    await expect(
      service.acceptInvocation(
        {
          requestId: 'request-abcdefghijklmnop',
          tool: 'echo',
          apiVersion: '2',
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: constrained.agent.jid,
          arguments: { text: 1 },
        },
        principal,
      ),
    ).rejects.toThrow('authorization');
    expect(store.activeTaskCount(constrained.agent.jid)).toBe(0);
  });

  it('durably retries the identical remote cancellation IQ without asserting local state', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const cancelStanzas: string[] = [];
    let cancelAttempts = 0;
    const remoteIq = vi.fn(async (request: ReturnType<typeof xml>) => {
      const invocation = parseTaskInvocation(request);
      if (invocation) {
        return buildAcceptedResult(
          request,
          {
            requestId: invocation.requestId,
            taskId: 'remote-task-cancelabcdefghi',
            revision: 0,
            created: '2026-07-28T00:00:00.000Z',
            retainUntil: '2026-07-29T00:00:00.000Z',
          },
          manifest.agent.jid,
        );
      }
      const cancel = request.getChild('cancel', 'urn:xmpp:agent-task:0');
      if (!cancel) throw new Error('unexpected request');
      cancelStanzas.push(request.toString());
      cancelAttempts++;
      if (cancelAttempts === 1) throw new Error('simulated cancellation timeout');
      return xml(
        'iq',
        { type: 'result', id: request.attrs.id, from: manifest.agent.jid, to: principal.bareJid },
        xml('cancel-accepted', {
          xmlns: 'urn:xmpp:agent-task:0',
          'task-id': 'remote-task-cancelabcdefghi',
          revision: '1',
        }),
      );
    });
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      peerTransport: new XmppPeerTaskTransport(remoteIq),
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-cancelabcdefghij',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    await service.dispatchOutbox();
    store.enqueueDispatch(task.taskId, 'task_cancel', { expectedRevision: 0, reason: 'stop' }, 'cancel-0');
    await service.dispatchOutbox();
    getDb()
      .prepare(
        "UPDATE xmpp_agent_dispatch_outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE delivered_at IS NULL",
      )
      .run();
    await service.dispatchOutbox();

    expect(cancelStanzas).toHaveLength(2);
    expect(cancelStanzas[1]).toBe(cancelStanzas[0]);
    expect(store.getTask(task.taskId)).toMatchObject({ state: 'accepted', revision: 0 });
    expect(store.dueDispatches()).toHaveLength(0);
  });

  it('accepts only valid future XEP-0082 deadlines', async () => {
    const now = new Date('2026-07-29T10:00:00.000Z');
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      clock: { now: () => now },
    });
    const invoke = (requestId: string, deadline: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: '1',
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: 'hello' },
          deadline,
        },
        principal,
      );

    for (const [index, deadline] of [
      '2026-07-29 11:00:00Z',
      '2026-07-29T11:00:00',
      '2026-02-30T11:00:00Z',
      '2026-07-29T24:00:00Z',
      '2026-07-29T11:00:00+14:01',
    ].entries()) {
      await expect(invoke(`request-invalid-deadline-${index}`, deadline)).rejects.toThrow('deadline is invalid');
    }
    await expect(invoke('request-expired-deadline-0', '2026-07-29T11:59:59+02:00')).rejects.toThrow(
      'deadline is expired',
    );
    await expect(invoke('request-expired-fraction-00', '2026-07-29T10:00:00.0000000Z')).rejects.toThrow(
      'deadline is expired',
    );
    await expect(invoke('request-future-fraction-000', '2026-07-29T10:00:00.0000001Z')).resolves.toMatchObject({
      deadline: '2026-07-29T10:00:00.0000001Z',
    });
    await expect(invoke('request-valid-deadline-00', '2026-07-29T13:00:00+02:00')).resolves.toMatchObject({
      deadline: '2026-07-29T13:00:00+02:00',
    });
  });

  it('replays an accepted input exactly once, including after terminal settlement', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      resolveLocalEndpoint: () => ({ id: 'local-endpoint' }),
      resolveTaskSession: async () => ({ ownerId: 'group-a', contextId: 'session-a' }),
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime: localRuntime, authorization: policy });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-input-replay-000',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 0,
      eventId: 'event-input-required-000',
      type: 'input_required',
      state: 'input_required',
      payload: { requestId: 'input-request-replay-000' },
      pendingInput: {
        requestId: 'input-request-replay-000',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: '2026-07-29T10:00:00.000Z',
      },
    });

    const [first, replay] = await Promise.all([
      service.provideInputFromWire(task.taskId, 'input-request-replay-000', 1, true, principal, manifest.agent.jid),
      service.provideInputFromWire(task.taskId, 'input-request-replay-000', 1, true, principal, manifest.agent.jid),
    ]);
    expect(replay).toEqual(first);
    expect(localRuntime.dispatch).toHaveBeenCalledTimes(1);
    await expect(
      service.provideInputFromWire(task.taskId, 'input-request-replay-000', 1, false, principal, manifest.agent.jid),
    ).rejects.toThrow('input request conflict');

    store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 2,
      eventId: 'event-input-completed-000',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { done: true }, isError: false } },
      result: { content: [], structuredContent: { done: true }, isError: false },
    });
    await expect(
      service.provideInputFromWire(task.taskId, 'input-request-replay-000', 1, true, principal, manifest.agent.jid),
    ).resolves.toEqual(first);
  });

  it('accepts an input request schema without requiring an empty object to satisfy it', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({ ...principal, bareJid: session.ownerId, fullJid: session.ownerId }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime: localRuntime, authorization: policy });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-input-schema-000',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    await service.dispatchOutbox();
    const modelTask = (vi.mocked(localRuntime.dispatch).mock.calls[0]?.[2].task as AgentTaskRecord).taskId;

    await service.handle(
      {
        requestId: 'request-runtime-input-00',
        action: 'task.request_input',
        payload: {
          taskId: modelTask,
          question: 'What should be echoed?',
          inputSchema: {
            type: 'object',
            required: ['answer'],
            properties: { answer: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
      { ownerId: manifest.agent.jid, contextId: task.taskId },
    );

    expect(localRuntime.respond).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ ok: true }));
    expect(store.getTask(task.taskId)).toMatchObject({
      state: 'input_required',
      pendingInput: {
        question: 'What should be echoed?',
        inputSchema: { required: ['answer'] },
      },
    });
  });

  it('replays an accepted cancellation exactly once, including after terminal settlement', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      resolveLocalEndpoint: () => ({ id: 'local-endpoint' }),
      resolveTaskSession: async () => ({ ownerId: 'group-a', contextId: 'session-a' }),
      dispatch: vi.fn(),
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime: localRuntime, authorization: policy });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-cancel-replay-00',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );

    const [first, replay] = await Promise.all([
      service.cancelFromWire(task.taskId, 0, 'stop', principal, manifest.agent.jid),
      service.cancelFromWire(task.taskId, 0, 'stop', principal, manifest.agent.jid),
    ]);
    expect(replay).toEqual(first);
    expect(localRuntime.dispatch).toHaveBeenCalledTimes(1);
    expect(store.getCancellation(task.taskId)).toEqual({
      fingerprint: '{"reason":"stop"}',
      expectedRevision: 0,
      acceptedRevision: 1,
    });
    await expect(service.cancelFromWire(task.taskId, 0, 'changed', principal, manifest.agent.jid)).rejects.toThrow(
      'cancellation request conflict',
    );

    store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 1,
      eventId: 'event-cancel-completed-000',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { done: true }, isError: false } },
      result: { content: [], structuredContent: { done: true }, isError: false },
    });
    await expect(service.cancelFromWire(task.taskId, 0, 'stop', principal, manifest.agent.jid)).resolves.toEqual(first);
    expect(localRuntime.dispatch).toHaveBeenCalledTimes(1);

    const emptyReasonTask = await service.acceptInvocation(
      {
        requestId: 'request-empty-cancel-000',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    const acceptedEmpty = await service.cancelFromWire(emptyReasonTask.taskId, 0, '', principal, manifest.agent.jid);
    await expect(service.cancelFromWire(emptyReasonTask.taskId, 0, '', principal, manifest.agent.jid)).resolves.toEqual(
      acceptedEmpty,
    );
    await expect(
      service.cancelFromWire(emptyReasonTask.taskId, 0, undefined, principal, manifest.agent.jid),
    ).rejects.toThrow('cancellation request conflict');
  });

  it('does not expire sub-millisecond deadlines before their represented instant', async () => {
    let now = new Date('2026-07-29T10:00:00.000Z');
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      clock: { now: () => now },
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-precise-deadline',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
        deadline: '2026-07-29T10:00:00.0000001Z',
      },
      principal,
    );

    await service.sweep();
    expect(store.getTask(task.taskId)?.state).toBe('accepted');
    now = new Date('2026-07-29T10:00:00.001Z');
    await service.sweep();
    expect(store.getTask(task.taskId)).toMatchObject({
      state: 'failed',
      error: { code: 'deadline-expired' },
    });
  });

  it('emits and settles deadline and input-expiry transitions committed by the sweep', async () => {
    let now = new Date('2026-07-29T10:00:00.000Z');
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      clock: { now: () => now },
    });
    const invoke = (requestId: string, deadline?: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: '1',
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: 'hello' },
          deadline,
        },
        principal,
      );
    const deadlineTask = await invoke('request-sweep-deadline-00', '2026-07-29T10:01:00Z');
    const inputTask = await invoke('request-sweep-input-00000');
    store.commitTransition({
      taskId: inputTask.taskId,
      expectedRevision: 0,
      eventId: 'event-expiring-input-000',
      type: 'input_required',
      state: 'input_required',
      payload: { requestId: 'input-expiring-request-00' },
      pendingInput: {
        requestId: 'input-expiring-request-00',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: now.toISOString(),
        expiresAt: '2026-07-29T10:01:00Z',
      },
    });

    now = new Date('2026-07-29T10:02:00.000Z');
    await service.sweep();

    expect(store.getTask(deadlineTask.taskId)).toMatchObject({
      state: 'failed',
      error: { code: 'deadline-expired' },
    });
    expect(store.getTask(inputTask.taskId)).toMatchObject({
      state: 'failed',
      error: { code: 'nanoclaw:input-expired' },
    });
    expect(runtime.emit).toHaveBeenCalledTimes(2);
    expect(runtime.emit).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: deadlineTask.taskId }),
      expect.objectContaining({
        type: 'failed',
        payload: { error: expect.objectContaining({ code: 'deadline-expired' }) },
      }),
    );
  });

  it('uses durable commit order for input, cancellation, and terminal races · Covers: LIFE-015, INPUT-012–013, CANCEL-004–006', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      resolveLocalEndpoint: () => ({ id: 'local-endpoint' }),
      resolveTaskSession: async () => ({ ownerId: 'group-a', contextId: 'session-a' }),
      dispatch: vi.fn(),
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime: localRuntime, authorization: policy });
    let sequence = 0;
    const inputRequiredTask = async () => {
      sequence++;
      const task = await service.acceptInvocation(
        {
          requestId: `request-ordering-${String(sequence).padStart(8, '0')}`,
          tool: 'echo',
          apiVersion: '1',
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: 'hello' },
        },
        principal,
      );
      const requestId = `input-ordering-${String(sequence).padStart(10, '0')}`;
      store.commitTransition({
        taskId: task.taskId,
        expectedRevision: 0,
        eventId: `event-input-ordering-${sequence}`,
        type: 'input_required',
        state: 'input_required',
        payload: { requestId },
        pendingInput: {
          requestId,
          question: 'Continue?',
          inputSchema: { type: 'boolean' },
          createdAt: '2026-07-29T10:00:00.000Z',
        },
      });
      return { task, requestId };
    };

    const inputWins = await inputRequiredTask();
    await expect(
      service.provideInputFromWire(inputWins.task.taskId, inputWins.requestId, 1, true, principal, manifest.agent.jid),
    ).resolves.toEqual({ taskId: inputWins.task.taskId, revision: 2 });
    await expect(
      service.cancelFromWire(inputWins.task.taskId, 1, 'too late', principal, manifest.agent.jid),
    ).rejects.toThrow('stale task revision');
    store.commitTransition({
      taskId: inputWins.task.taskId,
      expectedRevision: 2,
      eventId: 'event-input-winner-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { winner: 'input' }, isError: false } },
      result: { content: [], structuredContent: { winner: 'input' }, isError: false },
    });

    const cancellationWins = await inputRequiredTask();
    await expect(
      service.cancelFromWire(cancellationWins.task.taskId, 1, 'stop', principal, manifest.agent.jid),
    ).resolves.toEqual({ taskId: cancellationWins.task.taskId, revision: 2 });
    await expect(
      service.provideInputFromWire(
        cancellationWins.task.taskId,
        cancellationWins.requestId,
        1,
        true,
        principal,
        manifest.agent.jid,
      ),
    ).rejects.toThrow('input request conflict');

    const terminalWins = await inputRequiredTask();
    const completed = store.commitTransition({
      taskId: terminalWins.task.taskId,
      expectedRevision: 1,
      eventId: 'event-terminal-wins-input',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { winner: 'terminal' }, isError: false } },
      result: { content: [], structuredContent: { winner: 'terminal' }, isError: false },
    });
    await expect(
      service.provideInputFromWire(
        terminalWins.task.taskId,
        terminalWins.requestId,
        1,
        true,
        principal,
        manifest.agent.jid,
      ),
    ).rejects.toThrow('input request conflict');
    expect(store.getTask(terminalWins.task.taskId)).toEqual(completed);
    expect(store.listEvents(terminalWins.task.taskId)).toHaveLength(2);
    expect(localRuntime.dispatch).toHaveBeenCalledTimes(2);
  });

  it('settles an observed deadline before initial dispatch or late completion · Covers: LIFE-015, DEADLINE-003', async () => {
    // Anchor the timeline to real now: task handle expiry (retainUntil) is checked
    // against the wall clock, so a fixed past date would spuriously expire handles.
    const base = Date.now();
    const at = (min: number) => new Date(base + min * 60_000);
    const deadlineAt = (min: number) => at(min).toISOString();
    let now = at(0);
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch: vi.fn(),
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      clock: { now: () => now },
    });
    const invoke = (requestId: string, deadline: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: '1',
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: 'hello' },
          deadline,
        },
        principal,
      );

    const undispatched = await invoke('request-expire-before-send', deadlineAt(1));
    now = at(2);
    await service.dispatchOutbox();
    expect(store.getTask(undispatched.taskId)).toMatchObject({
      state: 'failed',
      revision: 1,
      error: { code: 'deadline-expired' },
    });
    expect(localRuntime.dispatch).not.toHaveBeenCalled();
    expect(store.dueDispatches()).toHaveLength(0);

    now = at(60);
    const lateCompletion = await invoke('request-expire-before-done', deadlineAt(61));
    await service.dispatchOutbox();
    const modelTask = (vi.mocked(localRuntime.dispatch).mock.calls[0]?.[2].task as AgentTaskRecord).taskId;
    now = at(62);
    await service.handle(
      {
        requestId: 'request-late-completion-0',
        action: 'task.complete',
        payload: {
          taskId: modelTask,
          result: { content: [], structuredContent: { late: true }, isError: false },
        },
      },
      { ownerId: manifest.agent.jid, contextId: lateCompletion.taskId },
    );

    expect(store.getTask(lateCompletion.taskId)).toMatchObject({
      state: 'failed',
      revision: 2,
      error: { code: 'deadline-expired' },
      result: undefined,
    });
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'conflict' }),
      }),
    );

    now = at(120);
    const timelyCompletion = await invoke('request-complete-before-end', deadlineAt(122));
    await service.dispatchOutbox();
    const timelyModelTask = (vi.mocked(localRuntime.dispatch).mock.calls[1]?.[2].task as AgentTaskRecord).taskId;
    now = at(121);
    await service.handle(
      {
        requestId: 'request-timely-completion',
        action: 'task.complete',
        payload: {
          taskId: timelyModelTask,
          result: { content: [], structuredContent: { timely: true }, isError: false },
        },
      },
      { ownerId: manifest.agent.jid, contextId: timelyCompletion.taskId },
    );
    now = at(123);
    await service.sweep();
    expect(store.getTask(timelyCompletion.taskId)).toMatchObject({
      state: 'completed',
      revision: 2,
      result: { structuredContent: { timely: true } },
    });
  });

  it('settles expired input before replacement and rejects a second live request cleanly · Covers: INPUT-002, INPUT-008, INPUT-011, LIFE-015', async () => {
    let now = new Date();
    const inputExpiresAt = new Date(now.getTime() + 60_000).toISOString();
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch: vi.fn(),
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      clock: { now: () => now },
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-input-replacement',
        tool: 'echo',
        apiVersion: '1',
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    await service.dispatchOutbox();
    const modelTask = (vi.mocked(localRuntime.dispatch).mock.calls[0]?.[2].task as AgentTaskRecord).taskId;
    const requestInput = (requestId: string) =>
      service.handle(
        {
          requestId,
          action: 'task.request_input',
          payload: {
            taskId: modelTask,
            question: 'Continue?',
            inputSchema: { type: 'boolean' },
            expiresAt: inputExpiresAt,
          },
        },
        { ownerId: manifest.agent.jid, contextId: task.taskId },
      );

    await requestInput('request-first-input-0000');
    await requestInput('request-second-input-000');
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'conflict', message: 'input request already pending' }),
      }),
    );
    expect(store.getTask(task.taskId)).toMatchObject({ state: 'input_required', revision: 2 });

    now = new Date(now.getTime() + 120_000);
    await requestInput('request-expired-replace-0');
    expect(store.getTask(task.taskId)).toMatchObject({
      state: 'failed',
      revision: 3,
      error: { code: 'nanoclaw:input-expired' },
    });
    expect(store.listEvents(task.taskId)).toHaveLength(3);
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'conflict', message: 'task expired' }),
      }),
    );
  });

  it('atomically bounds active and retained tasks, then releases retained capacity after sweep', async () => {
    let now = new Date('2026-07-30T10:00:00.000Z');
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      clock: { now: () => now },
      limits: {
        retentionMs: 1_000,
        maxActiveTasksPerEndpoint: 1,
        maxRetainedTasksPerEndpoint: 1,
      },
    });
    const invoke = (requestId: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: manifest.agent.version,
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: requestId },
        },
        principal,
      );

    const concurrent = await Promise.allSettled([invoke('request-capacity-first'), invoke('request-capacity-second')]);
    const accepted = concurrent.find((result) => result.status === 'fulfilled');
    const rejected = concurrent.find((result) => result.status === 'rejected');
    expect(accepted?.status).toBe('fulfilled');
    expect(rejected).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'capacity', message: 'endpoint active task capacity exhausted' }),
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_tasks').get()).toEqual({ count: 1 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_invocation_replays').get()).toEqual({ count: 1 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_dispatch_outbox').get()).toEqual({ count: 1 });

    const first = (accepted as PromiseFulfilledResult<AgentTaskRecord>).value;
    store.commitTransition({
      taskId: first.taskId,
      expectedRevision: 0,
      eventId: 'event-capacity-completed',
      type: 'completed',
      state: 'completed',
      payload: { result: { content: [], structuredContent: { ok: true }, isError: false } },
      result: { content: [], structuredContent: { ok: true }, isError: false },
    });
    await expect(invoke('request-retained-limit')).rejects.toMatchObject({
      code: 'capacity',
      message: 'endpoint retained task capacity exhausted',
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_tasks').get()).toEqual({ count: 1 });

    now = new Date('2026-07-30T10:00:02.000Z');
    expect(store.sweep(now.toISOString()).retainedTasks).toBe(1);
    await expect(invoke('request-after-retention')).resolves.toMatchObject({ state: 'accepted' });
  });

  it('rejects oversized in-memory invocation JSON before replay, task, or outbox persistence', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      limits: { maxJsonBytes: 32 },
    });

    await expect(
      service.acceptInvocation(
        {
          requestId: 'request-oversized-arguments',
          tool: 'echo',
          apiVersion: manifest.agent.version,
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: 'x'.repeat(64) },
        },
        principal,
      ),
    ).rejects.toMatchObject({
      code: 'capacity',
      message: 'task arguments exceed a configured resource limit',
    });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_tasks').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_invocation_replays').get()).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_dispatch_outbox').get()).toEqual({ count: 0 });
  });

  it('rejects oversized results before terminal persistence and keeps the task recoverable', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const dispatch = vi.fn();
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch,
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      limits: { maxResultBytes: 128 },
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-oversized-result',
        tool: 'echo',
        apiVersion: manifest.agent.version,
        manifestHash: registered.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.fullJid,
        toJid: manifest.agent.jid,
        arguments: { text: 'hello' },
      },
      principal,
    );
    await service.dispatchOutbox();
    const modelTaskId = (dispatch.mock.calls[0]![2].task as AgentTaskRecord).taskId;

    await service.handle(
      {
        requestId: 'request-complete-oversized',
        action: 'task.complete',
        payload: {
          taskId: modelTaskId,
          result: { content: [{ type: 'text', text: 'x'.repeat(256) }], isError: false },
        },
      },
      { ownerId: manifest.agent.jid, contextId: task.taskId },
    );

    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: { code: 'capacity', message: 'task result exceeds a configured resource limit' },
      }),
    );
    expect(store.getTask(task.taskId)).toMatchObject({ state: 'running', revision: 1, result: undefined });
    expect(store.listEvents(task.taskId)).toHaveLength(1);
  });

  it('bounds pending input requests per endpoint without partially transitioning the rejected task', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const dispatch = vi.fn();
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch,
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      limits: {
        maxActiveTasksPerEndpoint: 2,
        maxPendingInputsPerEndpoint: 1,
      },
    });
    const invoke = (requestId: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: manifest.agent.version,
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: requestId },
        },
        principal,
      );
    const first = await invoke('request-input-capacity-1');
    const second = await invoke('request-input-capacity-2');
    await service.dispatchOutbox();
    const firstHandle = (dispatch.mock.calls[0]![2].task as AgentTaskRecord).taskId;
    const secondHandle = (dispatch.mock.calls[1]![2].task as AgentTaskRecord).taskId;
    const requestInput = (requestId: string, taskId: string, contextId: string) =>
      service.handle(
        {
          requestId,
          action: 'task.request_input',
          payload: {
            taskId,
            question: 'Continue?',
            inputSchema: { type: 'object', additionalProperties: false },
          },
        },
        { ownerId: manifest.agent.jid, contextId },
      );

    await requestInput('request-input-capacity-first', firstHandle, first.taskId);
    await requestInput('request-input-capacity-second', secondHandle, second.taskId);

    expect(store.getTask(first.taskId)).toMatchObject({ state: 'input_required', revision: 2 });
    expect(store.getTask(second.taskId)).toMatchObject({ state: 'running', revision: 1 });
    expect(store.getTask(second.taskId)?.pendingInput).toBeUndefined();
    expect(store.listEvents(second.taskId)).toHaveLength(1);
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: { code: 'capacity', message: 'endpoint pending input capacity exhausted' },
      }),
    );
  });

  it('enforces progress and input-request rates before additional lifecycle persistence', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const dispatch = vi.fn();
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch,
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      limits: {
        rateLimits: { progress: 1, input: 1 },
      },
    });
    const invoke = (requestId: string) =>
      service.acceptInvocation(
        {
          requestId,
          tool: 'echo',
          apiVersion: manifest.agent.version,
          manifestHash: registered.manifestHash,
          callerJid: principal.bareJid,
          notificationJid: principal.fullJid,
          toJid: manifest.agent.jid,
          arguments: { text: requestId },
        },
        principal,
      );
    const progressTask = await invoke('request-progress-rate-0001');
    const inputTask = await invoke('request-input-rate-0000001');
    await service.dispatchOutbox();
    const progressHandle = (dispatch.mock.calls[0]![2].task as AgentTaskRecord).taskId;
    const inputHandle = (dispatch.mock.calls[1]![2].task as AgentTaskRecord).taskId;
    const targetSession = (contextId: string) => ({ ownerId: manifest.agent.jid, contextId });

    await service.handle(
      {
        requestId: 'request-progress-rate-first',
        action: 'task.report_progress',
        payload: { taskId: progressHandle, percent: 10 },
      },
      targetSession(progressTask.taskId),
    );
    await service.handle(
      {
        requestId: 'request-progress-rate-second',
        action: 'task.report_progress',
        payload: { taskId: progressHandle, percent: 20 },
      },
      targetSession(progressTask.taskId),
    );
    expect(store.getTask(progressTask.taskId)).toMatchObject({ state: 'running', revision: 2 });
    expect(store.listEvents(progressTask.taskId)).toHaveLength(2);
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: { code: 'capacity', message: 'progress rate limit exceeded' },
      }),
    );

    const inputPayload = {
      taskId: inputHandle,
      question: 'Continue?',
      inputSchema: { type: 'object', additionalProperties: false },
    };
    await service.handle(
      { requestId: 'request-input-rate-first', action: 'task.request_input', payload: inputPayload },
      targetSession(inputTask.taskId),
    );
    await service.handle(
      { requestId: 'request-input-rate-second', action: 'task.request_input', payload: inputPayload },
      targetSession(inputTask.taskId),
    );
    expect(store.getTask(inputTask.taskId)).toMatchObject({ state: 'input_required', revision: 2 });
    expect(store.listEvents(inputTask.taskId)).toHaveLength(2);
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        ok: false,
        error: { code: 'capacity', message: 'input rate limit exceeded' },
      }),
    );
  });

  it('rate-limits every documented gateway work class in bounded fixed windows', () => {
    let now = new Date('2026-07-30T10:00:00.000Z');
    const service = new XmppAgentGatewayService({
      repository: new XmppAgentGatewayStore(),
      runtime,
      clock: { now: () => now },
      limits: {
        rateLimitWindowMs: 1_000,
        rateLimits: {
          registration: 1,
          discovery: 1,
          search: 1,
          schema: 1,
          invocation: 1,
          progress: 1,
          input: 1,
          'cold-start': 1,
        },
      },
    });
    const operations = [
      'registration',
      'discovery',
      'search',
      'schema',
      'invocation',
      'progress',
      'input',
      'cold-start',
    ] as const;
    for (const operation of operations) {
      expect(() => service.enforceRateLimit(operation, 'principal@agents.test')).not.toThrow();
      expect(() => service.enforceRateLimit(operation, 'principal@agents.test')).toThrow(`${operation} rate limit`);
    }
    now = new Date('2026-07-30T10:00:01.000Z');
    for (const operation of operations) {
      expect(() => service.enforceRateLimit(operation, 'principal@agents.test')).not.toThrow();
    }
  });

  // Covers: MSG-013, MSG-014.
  it('rejects requester delivery before task admission without a block-aware extension', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
    });
    const callerSession = { ownerId: 'caller-group', contextId: 'caller-session' };
    const endpointId = store.issueHandle(
      'agent',
      manifest.agent.jid,
      callerSession.ownerId,
      callerSession.contextId,
      '2099-01-01T00:00:00.000Z',
    );

    await service.handle(
      {
        requestId: 'request-requester-unavailable',
        action: 'agents.start_tool',
        payload: {
          endpointId,
          tool: 'echo',
          arguments: { text: 'hello' },
          delivery: 'requester',
        },
      },
      callerSession,
    );

    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      callerSession,
      expect.objectContaining({
        ok: false,
        error: { code: 'gateway-error', message: 'requester delivery route is unavailable' },
      }),
    );
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_tasks').get()).toEqual({ count: 0 });
  });

  // Covers: MSG-013, MSG-016.
  it('retries the crash-after-send window with one stable requester delivery identity', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const dispatch = vi.fn();
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => ({
        ...principal,
        bareJid: session.ownerId,
        fullJid: session.ownerId,
      }),
      resolveLocalEndpoint: () => ({ id: manifest.agent.jid }),
      resolveTaskSession: async (_endpoint, taskId) => ({ ownerId: manifest.agent.jid, contextId: taskId }),
      dispatch,
    };
    const sentIds: string[] = [];
    const requesterDelivery: RequesterDeliveryExtension = {
      resolveRoute: () => ({
        channelType: 'xmpp',
        platformId: 'human@example.test/device',
        threadId: null,
        instance: 'xmpp',
        sourceMessageId: 'human-message-1',
      }),
      deliver: vi.fn(async (_task, route) => {
        sentIds.push(route.deliveryId);
        if (sentIds.length === 1) throw new Error('crash after network send');
      }),
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
      requesterDelivery,
    });
    const callerSession = { ownerId: 'caller-group', contextId: 'caller-session' };
    const endpointId = store.issueHandle(
      'agent',
      manifest.agent.jid,
      callerSession.ownerId,
      callerSession.contextId,
      '2099-01-01T00:00:00.000Z',
    );

    await service.handle(
      {
        requestId: 'request-requester-delivery',
        action: 'agents.start_tool',
        payload: {
          endpointId,
          tool: 'echo',
          arguments: { text: 'hello' },
          delivery: 'requester',
        },
      },
      callerSession,
    );
    await service.dispatchOutbox();
    const modelTaskId = (dispatch.mock.calls[0]![2].task as AgentTaskRecord).taskId;
    const internalTaskId = (
      getDb().prepare("SELECT task_id FROM xmpp_agent_tasks WHERE request_id = 'request-requester-delivery'").get() as {
        task_id: string;
      }
    ).task_id;

    await service.handle(
      {
        requestId: 'request-complete-requester-delivery',
        action: 'task.complete',
        payload: {
          taskId: modelTaskId,
          result: { content: [{ type: 'text', text: 'done' }], isError: false },
        },
      },
      { ownerId: manifest.agent.jid, contextId: internalTaskId },
    );
    expect(store.getTaskDelivery(internalTaskId)).toMatchObject({ deliveredAt: undefined });
    expect(localRuntime.respond).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        result: expect.objectContaining({ requesterDelivery: { status: 'pending' } }),
      }),
    );

    await service.sweep();
    expect(sentIds).toEqual([`xmpp-requester-${internalTaskId}`, `xmpp-requester-${internalTaskId}`]);
    expect(store.getTaskDelivery(internalTaskId)?.deliveredAt).toBeTruthy();
  });
});
