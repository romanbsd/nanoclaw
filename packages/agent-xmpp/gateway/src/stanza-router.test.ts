import { afterEach, describe, expect, it, vi } from 'vitest';
import { xml } from '@xmpp/xml';

import type { GatewayConfig } from './config.js';
import type { GatewayRuntimeMailbox } from './runtime-mailbox.js';
import { StanzaRouter } from './stanza-router.js';

const config: GatewayConfig = {
  gatewayId: 'test',
  componentJid: 'agents.example.test',
  agentDomain: 'agents.example.test',
  serverDomain: 'example.test',
  componentService: 'xmpp://localhost:5275',
  componentSecret: 'secret',
  defaultAgentJid: 'jane@agents.example.test',
  receiptTimeoutMs: 1_000,
  receiptMaxResends: 0,
  receiptSweepMs: 60_000,
  reconnectInitialMs: 100,
  reconnectMaxMs: 1_000,
  pingIntervalMs: 60_000,
  pingTimeoutMs: 1_000,
  pingFailureThreshold: 2,
};

const mailbox: GatewayRuntimeMailbox = {
  deliverInbound: async () => undefined,
  deliverFormResponse: async () => undefined,
  deliverTaskEvent: async () => undefined,
};

afterEach(() => vi.restoreAllMocks());

describe('StanzaRouter presence subscriptions', () => {
  it('persists server probes as durable routes and removes explicit unsubscriptions', async () => {
    const updates: Array<{ subscriberJid: string; subscribed: boolean }> = [];
    const router = new StanzaRouter(
      config,
      mailbox,
      async () => undefined,
      () => ({ jid: 'jane@agents.example.test', name: 'Jane' }),
      undefined,
      (_agent, subscriberJid, subscribed) => updates.push({ subscriberJid, subscribed }),
    );

    await router.handleIncoming(
      xml('presence', {
        type: 'probe',
        from: 'john@example.test/desktop',
        to: 'jane@agents.example.test',
      }),
    );
    await router.handleIncoming(
      xml('presence', {
        type: 'unsubscribe',
        from: 'john@example.test/mobile',
        to: 'jane@agents.example.test',
      }),
    );

    expect(updates).toEqual([
      { subscriberJid: 'john@example.test', subscribed: true },
      { subscriberJid: 'john@example.test', subscribed: false },
    ]);
  });
});

describe('StanzaRouter task lifecycle events', () => {
  it.each([
    [
      'malformed wire syntax',
      xml(
        'message',
        {
          from: 'remote@remote.test',
          to: config.defaultAgentJid,
          type: 'normal',
        },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': 'remote-task-abcdefghijkl',
            'event-id': 'remote-event-abcdefghijklm',
            revision: '0',
            type: 'progress',
          },
          '{"percent":50}',
        ),
      ),
      async () => undefined,
    ],
    [
      'a mailbox protocol rejection',
      xml(
        'message',
        {
          from: 'remote@remote.test',
          to: config.defaultAgentJid,
          type: 'normal',
        },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': 'remote-task-abcdefghijkl',
            'event-id': 'remote-event-abcdefghijklm',
            revision: '1',
            type: 'progress',
          },
          '{"percent":50}',
        ),
      ),
      async () => {
        throw new Error('conflicting task event revision');
      },
    ],
  ])('logs and drops %s without leaking it into ordinary messages', async (_label, stanza, deliverTaskEvent) => {
    const deliverInbound = vi.fn(async () => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const router = new StanzaRouter(
      config,
      {
        deliverInbound,
        deliverFormResponse: async () => undefined,
        deliverTaskEvent,
      },
      async () => undefined,
    );

    await expect(router.handleIncoming(stanza)).resolves.toBeUndefined();

    expect(deliverInbound).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('[xmpp-gateway] invalid task lifecycle event:', expect.any(String));
  });
});
