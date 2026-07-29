import { describe, expect, it } from 'vitest';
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
