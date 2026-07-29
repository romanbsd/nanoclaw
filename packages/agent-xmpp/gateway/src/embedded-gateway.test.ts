import { describe, expect, it, vi } from 'vitest';

import { xml, type Element } from '@xmpp/xml';

import { DISCO_INFO_NS } from './agent-api-disco.js';
import type { GatewayConfig } from './config.js';
import {
  createEmbeddedIqHandler,
  EmbeddedXmppGateway,
  type PresenceSubscriptionStore,
  type XmppComponentSessionFactory,
} from './embedded-gateway.js';
import type { GatewayRuntimeMailbox } from './runtime-mailbox.js';
import type { XmppComponentSession } from './xmpp-component.js';

const gatewayConfig: GatewayConfig = {
  gatewayId: 'test',
  componentJid: 'demo-gateway.example.org',
  agentDomain: 'demo-gateway.example.org',
  serverDomain: 'example.org',
  componentService: 'xmpp://localhost:5275',
  componentSecret: 'secret',
  defaultAgentJid: 'assistant@demo-gateway.example.org',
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

function fakeSession(sent: Element[]): XmppComponentSession {
  let state: ReturnType<XmppComponentSession['getState']> = 'offline';
  const stateHandlers: Array<(value: typeof state) => void> = [];
  return {
    send: async (stanza) => {
      sent.push(stanza);
    },
    requestIq: async () => xml('iq', { type: 'result' }),
    start: async () => {
      state = 'online';
      for (const handler of stateHandlers) handler(state);
    },
    stop: async () => {
      state = 'offline';
    },
    forceReconnect: async () => undefined,
    getState: () => state,
    getLastActivityAt: () => Date.now(),
    onStateChange: (handler) => stateHandlers.push(handler),
    onStanza: () => undefined,
  };
}

describe('embedded gateway IQ boundary', () => {
  it('owns root disco#info without requiring a host IQ handler', async () => {
    const handle = createEmbeddedIqHandler({
      componentJid: 'demo-gateway.example.org',
    });
    const response = await handle(
      xml(
        'iq',
        {
          to: 'demo-gateway.example.org',
          from: 'john@example.org/solstice-flutter',
          id: 'disco7',
          type: 'get',
        },
        xml('query', { xmlns: DISCO_INFO_NS }),
      ),
    );

    expect(response?.attrs).toMatchObject({
      to: 'john@example.org/solstice-flutter',
      from: 'demo-gateway.example.org',
      id: 'disco7',
      type: 'result',
    });
    expect(response?.getChild('query', DISCO_INFO_NS)?.getChild('identity')?.attrs).toMatchObject({
      category: 'automation',
      type: 'agent-gateway',
    });
  });

  it('re-publishes durable presence across host restarts and endpoint lifecycle changes', async () => {
    const subscriptions: PresenceSubscriptionStore = {
      listPresenceSubscriptions: () => [
        { agentJid: 'jane@demo-gateway.example.org', subscriberJid: 'john@example.org' },
      ],
      setPresenceSubscription: () => undefined,
    };
    let active = true;
    const resolve = (jid: string) =>
      active && jid === 'jane@demo-gateway.example.org' ? { jid: 'jane@demo-gateway.example.org', name: 'Jane' } : null;

    const firstSent: Element[] = [];
    const firstFactory: XmppComponentSessionFactory = () => fakeSession(firstSent);
    const first = new EmbeddedXmppGateway(gatewayConfig, mailbox, {
      resolveVirtualAgent: resolve,
      presenceStore: subscriptions,
      componentSessionFactory: firstFactory,
    });
    await first.start();
    await first.syncPresence();
    expect(firstSent[0]?.attrs).toMatchObject({
      from: 'jane@demo-gateway.example.org/gateway',
      to: 'john@example.org',
    });
    await first.stop();

    const restartedSent: Element[] = [];
    const restartedFactory: XmppComponentSessionFactory = () => fakeSession(restartedSent);
    const restarted = new EmbeddedXmppGateway(gatewayConfig, mailbox, {
      resolveVirtualAgent: resolve,
      presenceStore: subscriptions,
      componentSessionFactory: restartedFactory,
    });
    await restarted.start();
    await restarted.syncPresence();
    expect(restartedSent[0]?.attrs).toMatchObject({
      from: 'jane@demo-gateway.example.org/gateway',
      to: 'john@example.org',
    });

    active = false;
    await restarted.syncPresence();
    expect(restartedSent.at(-1)?.attrs).toMatchObject({
      type: 'unavailable',
      from: 'jane@demo-gateway.example.org/gateway',
      to: 'john@example.org',
    });

    active = true;
    await restarted.syncPresence();
    expect(restartedSent.at(-1)?.attrs).toMatchObject({
      from: 'jane@demo-gateway.example.org/gateway',
      to: 'john@example.org',
    });
    expect(restartedSent.at(-1)?.attrs.type).toBeUndefined();
    await restarted.stop();
  });

  it('retries presence that failed before it was published', async () => {
    const subscriptions: PresenceSubscriptionStore = {
      listPresenceSubscriptions: () => [
        { agentJid: 'jane@demo-gateway.example.org', subscriberJid: 'john@example.org' },
      ],
      setPresenceSubscription: () => undefined,
    };
    const sent: Element[] = [];
    let attempts = 0;
    const componentSessionFactory: XmppComponentSessionFactory = () => {
      const session = fakeSession(sent);
      const send = session.send;
      session.send = async (stanza) => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary send failure');
        await send(stanza);
      };
      return session;
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gateway = new EmbeddedXmppGateway(gatewayConfig, mailbox, {
      resolveVirtualAgent: () => ({ jid: 'jane@demo-gateway.example.org', name: 'Jane' }),
      presenceStore: subscriptions,
      componentSessionFactory,
    });

    try {
      await gateway.start();
      await gateway.syncPresence();
      expect(attempts).toBe(2);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.attrs.from).toBe('jane@demo-gateway.example.org/gateway');
    } finally {
      await gateway.stop();
      error.mockRestore();
    }
  });
});
