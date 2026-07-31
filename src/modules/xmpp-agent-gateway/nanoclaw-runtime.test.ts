import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTaskEvent, AgentTaskRecord } from '@agent-xmpp/protocol';

import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { openInboundDb } from '../../session-manager.js';
import { createXmppAgentIdentity } from './identity.js';
import { NanoclawAgentRuntime, NanoclawRequesterDelivery } from './nanoclaw-runtime.js';

const TEST_DIR = '/tmp/nanoclaw-test-xmpp-task-transport';
const wakeContainer = vi.hoisted(() => vi.fn().mockResolvedValue(true));
const deliver = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const getDeliveryAdapter = vi.hoisted(() => vi.fn(() => ({ deliver })));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-xmpp-task-transport' };
});

vi.mock('../../container-runner.js', () => ({
  wakeContainer,
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../delivery.js', () => ({ getDeliveryAdapter }));

function task(overrides: Partial<AgentTaskRecord> = {}): AgentTaskRecord {
  const now = new Date().toISOString();
  return {
    taskId: 'task-abcdefghijklmnopqrstuv',
    requestId: 'request-abcdefghijklmnop',
    callerJid: 'jane@agents.test',
    notificationJid: 'jane@agents.test/device',
    targetJid: 'mike@agents.test',
    tenantId: 'acme',
    tool: 'echo',
    apiVersion: '1.0.0',
    manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    arguments: { marker: 'MIKE_REMOTE_OK' },
    state: 'accepted',
    revision: 0,
    fingerprint: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
    createdAt: now,
    updatedAt: now,
    retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
    ...overrides,
  };
}

function installLocalAgent(id: string, jid: string): void {
  createAgentGroup({
    id,
    name: id,
    folder: id,
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  createXmppAgentIdentity({ agent_group_id: id, jid, created_at: new Date().toISOString() });
}

beforeEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  runMigrations(initTestDb());
  wakeContainer.mockClear();
  deliver.mockClear();
});

afterEach(() => {
  closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('ProtoXEP task mailbox transport', () => {
  it('delivers once into the dedicated local task session using a stable message ID', async () => {
    installLocalAgent('ag-mike', 'mike@agents.test');
    const runtime = new NanoclawAgentRuntime();
    const record = task();
    const modelTaskId = 'task:model-facing-handle';
    const payload = { arguments: record.arguments, task: { ...record, taskId: modelTaskId } };
    await runtime.dispatch(record, 'task_invoke', payload, 'stable-invoke-1');
    await runtime.dispatch(record, 'task_invoke', payload, 'stable-invoke-1');

    const session = getDb().prepare('SELECT id, thread_id FROM sessions WHERE agent_group_id = ?').get('ag-mike') as {
      id: string;
      thread_id: string;
    };
    expect(session.thread_id).toBe(`system:tasks:${record.taskId}`);
    const inbound = openInboundDb('ag-mike', session.id);
    try {
      const rows = inbound
        .prepare('SELECT id, kind, platform_id, channel_type, thread_id, content FROM messages_in')
        .all() as Array<Record<string, string>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'stable-invoke-1',
        kind: 'agent-task',
        platform_id: record.callerJid,
        channel_type: 'xmpp',
        thread_id: record.taskId,
      });
      const content = JSON.parse(rows[0]!.content) as { prompt: string; task: AgentTaskRecord; event: string };
      expect(content).toMatchObject({
        task: { taskId: modelTaskId, tool: 'echo' },
        event: 'task_invoke',
      });
      expect(content.prompt).toContain('session-bound taskId from Task data');
      expect(content.prompt).not.toContain(record.taskId);
    } finally {
      inbound.close();
    }
    expect(wakeContainer).toHaveBeenCalledOnce();
  });

  it('keeps remote commands on the IQ path and emits revisioned remote events', async () => {
    const runtime = new NanoclawAgentRuntime();
    const record = task({ targetJid: 'remote@example.net' });
    await expect(runtime.dispatch(record, 'task_cancel', { reason: 'stop' })).rejects.toThrow('IQ transport');

    const event: AgentTaskEvent = {
      taskId: record.taskId,
      eventId: 'event-abcdefghijklmnopqrstuv',
      revision: 1,
      type: 'completed',
      payload: { result: { content: [{ type: 'text', text: 'done' }], isError: false } },
      createdAt: new Date().toISOString(),
    };
    await runtime.emit(record, event);
    expect(deliver).toHaveBeenCalledWith(
      'xmpp',
      record.notificationJid,
      expect.anything(),
      'agent-task-event',
      expect.any(String),
      undefined,
      'xmpp',
      expect.objectContaining({ senderIdentity: record.targetJid }),
    );
    expect(JSON.parse(deliver.mock.calls[0]![4])).toMatchObject({
      agentTaskEvent: { eventId: event.eventId, revision: 1, type: 'completed' },
    });
  });

  // Covers: MSG-012, MSG-013, MSG-015, PRIV-006.
  it('keeps requester delivery as an explicit human-message extension', async () => {
    const record = task({ tool: 'conversation.respond' });
    const requesterDelivery = new NanoclawRequesterDelivery({
      hasConsent: () => true,
      isBlocked: () => false,
    });
    await requesterDelivery.deliver(
      record,
      {
        channelType: 'xmpp',
        platformId: 'john@agents.test/client',
        threadId: null,
        instance: 'xmpp',
        deliveryId: 'requester-delivery-1',
        sourceMessageId: 'human-message-1',
      },
      'A note written by Mike.',
    );
    expect(deliver).toHaveBeenCalledWith(
      'xmpp',
      'john@agents.test/client',
      null,
      'chat',
      JSON.stringify({ text: 'A note written by Mike.' }),
      undefined,
      'xmpp',
      {
        senderIdentity: record.targetJid,
        messageId: 'requester-delivery-1',
        inReplyTo: 'human-message-1',
      },
    );
  });

  // Covers: MSG-013.
  it('fails closed when requester consent is absent', async () => {
    const requesterDelivery = new NanoclawRequesterDelivery({
      hasConsent: () => false,
      isBlocked: () => false,
    });
    await expect(
      requesterDelivery.deliver(
        task(),
        {
          channelType: 'xmpp',
          platformId: 'john@agents.test/client',
          threadId: null,
          instance: 'xmpp',
          deliveryId: 'requester-delivery-2',
          sourceMessageId: 'human-message-2',
        },
        'private result',
      ),
    ).rejects.toThrow('not authorized');
    expect(deliver).not.toHaveBeenCalled();
  });

  // Covers: MSG-014. Unknown authoritative block state must fail closed.
  it.each([
    ['blocked', true],
    ['blocking state is unavailable', undefined],
  ])('fails closed when the requester is %s', async (_case, blocked) => {
    const requesterDelivery = new NanoclawRequesterDelivery({
      hasConsent: () => true,
      isBlocked: () => blocked,
    });
    await expect(
      requesterDelivery.deliver(
        task(),
        {
          channelType: 'xmpp',
          platformId: 'john@agents.test/client',
          threadId: null,
          instance: 'xmpp',
          deliveryId: 'requester-delivery-3',
          sourceMessageId: 'human-message-3',
        },
        'private result',
      ),
    ).rejects.toThrow('not authorized');
    expect(deliver).not.toHaveBeenCalled();
  });
});
