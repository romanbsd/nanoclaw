import { component } from '@xmpp/component';
import { xml, type Element } from '@xmpp/xml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GatewayConfig } from './config.js';
import { createComponentSession, IqResponseError } from './xmpp-component.js';

vi.mock('@xmpp/component', () => ({ component: vi.fn() }));

type StanzaHandler = (stanza: Element) => void;
type ErrorHandler = (error: Error) => void;
type OfflineHandler = () => void;
type MiddlewareHandler = (
  context: { stanza: Element },
  next: () => Promise<unknown>,
) => Promise<Element | true | unknown>;

interface MockComponentClient {
  handlers: {
    stanza?: StanzaHandler;
    error?: ErrorHandler;
    offline?: OfflineHandler;
    online?: OfflineHandler;
    disconnect?: OfflineHandler;
  };
  on: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  reconnect: { stop: ReturnType<typeof vi.fn> };
  middleware: { use: ReturnType<typeof vi.fn> };
  middlewareHandler?: MiddlewareHandler;
}

const config: GatewayConfig = {
  gatewayId: 'test-gateway',
  componentJid: 'gateway.agents.test',
  agentDomain: 'agents.test',
  serverDomain: 'test',
  componentService: 'xmpp://127.0.0.1:5275',
  componentSecret: 'secret',
  defaultAgentJid: 'assistant@agents.test',
  receiptTimeoutMs: 30_000,
  receiptMaxResends: 0,
  receiptSweepMs: 10_000,
  reconnectInitialMs: 1_000,
  reconnectMaxMs: 60_000,
  pingIntervalMs: 60_000,
  pingTimeoutMs: 10_000,
  pingFailureThreshold: 2,
};

function createMockClient(): MockComponentClient {
  const client: MockComponentClient = {
    handlers: {},
    on: vi.fn(),
    send: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    open: vi.fn(),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    reconnect: { stop: vi.fn() },
    middleware: { use: vi.fn() },
  };
  client.on.mockImplementation((event: keyof MockComponentClient['handlers'], handler: never) => {
    client.handlers[event] = handler;
    return client;
  });
  client.open.mockImplementation(async () => {
    client.handlers.online?.();
  });
  client.middleware.use.mockImplementation((handler: MiddlewareHandler) => {
    client.middlewareHandler = handler;
    return handler;
  });
  return client;
}

async function dispatchInboundIq(client: MockComponentClient, stanza: Element): Promise<void> {
  const reply = await client.middlewareHandler?.({ stanza }, async () => undefined);
  const payload = reply instanceof xml.Element ? [reply] : [];
  const type = reply instanceof xml.Element && reply.name === 'error' ? 'error' : 'result';
  await client.send(
    xml(
      'iq',
      { type, id: stanza.attrs.id, from: stanza.attrs.to, to: stanza.attrs.from },
      ...(type === 'error' ? stanza.getChildElements() : []),
      ...payload,
    ),
  );
}

async function createStartedSession(
  onIqGet?: Parameters<typeof createComponentSession>[1],
  sessionConfig: GatewayConfig = config,
) {
  const session = createComponentSession(sessionConfig, onIqGet);
  await session.start();
  return session;
}

describe('XmppComponentSession outbound IQ requests', () => {
  let client: MockComponentClient;

  beforeEach(() => {
    vi.mocked(component).mockReset();
    client = createMockClient();
    vi.mocked(component).mockReturnValue(client as unknown as ReturnType<typeof component>);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('assigns an id, correlates the result, and leaves unsolicited responses dispatchable', async () => {
    const session = await createStartedSession();
    const onStanza = vi.fn();
    session.onStanza(onStanza);
    const request = xml('iq', { type: 'get', to: 'upload.test' }, xml('query', { xmlns: 'test:query' }));

    const responsePromise = session.requestIq(request);
    const id = String(request.attrs.id);
    expect(id).not.toBe('');
    expect(client.send).toHaveBeenCalledWith(request);

    const unsolicited = xml('iq', { type: 'result', id: 'someone-elses-request' });
    client.handlers.stanza?.(unsolicited);
    expect(onStanza).toHaveBeenCalledWith(unsolicited);
    const unsolicitedError = xml('iq', { type: 'error', id: 'someone-elses-error' });
    client.handlers.stanza?.(unsolicitedError);
    expect(onStanza).toHaveBeenCalledWith(unsolicitedError);

    const response = xml('iq', { type: 'result', id, from: 'upload.test' });
    client.handlers.stanza?.(response);
    await expect(responsePromise).resolves.toBe(response);
    expect(onStanza).toHaveBeenCalledTimes(2);
  });

  it('does not correlate an IQ response from the wrong authenticated sender', async () => {
    const session = await createStartedSession();
    const onStanza = vi.fn();
    session.onStanza(onStanza);
    const request = xml('iq', {
      type: 'get',
      id: 'authenticated-response',
      from: 'caller@agents.test',
      to: 'target@remote.test',
    });
    const responsePromise = session.requestIq(request);
    const forged = xml('iq', {
      type: 'result',
      id: 'authenticated-response',
      from: 'attacker@remote.test',
      to: 'caller@agents.test',
    });
    client.handlers.stanza?.(forged);
    expect(onStanza).toHaveBeenCalledWith(forged);

    const authentic = xml('iq', {
      type: 'result',
      id: 'authenticated-response',
      from: 'target@remote.test/resource',
      to: 'caller@agents.test/device',
    });
    client.handlers.stanza?.(authentic);
    await expect(responsePromise).resolves.toBe(authentic);
  });

  it('rejects an IQ error with the response attached', async () => {
    const session = await createStartedSession();
    const request = xml('iq', { type: 'get', id: 'iq-error' });
    const responsePromise = session.requestIq(request);
    const response = xml(
      'iq',
      { type: 'error', id: 'iq-error' },
      xml('error', { type: 'cancel' }, xml('service-unavailable', { xmlns: 'urn:ietf:params:xml:ns:xmpp-stanzas' })),
    );

    client.handlers.stanza?.(response);

    const error = await responsePromise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(IqResponseError);
    expect((error as IqResponseError).response).toBe(response);
    expect((error as Error).message).toContain('service-unavailable');
  });

  it('registers before send so a synchronous response cannot be lost', async () => {
    const session = await createStartedSession();
    const request = xml('iq', { type: 'get', id: 'fast-response' });
    const response = xml('iq', { type: 'result', id: 'fast-response' });
    client.send.mockImplementationOnce(async () => {
      client.handlers.stanza?.(response);
    });

    await expect(session.requestIq(request)).resolves.toBe(response);
  });

  it('times out and permits the same id to be reused after cleanup', async () => {
    vi.useFakeTimers();
    const session = await createStartedSession();
    const first = session.requestIq(xml('iq', { type: 'get', id: 'reusable' }), { timeoutMs: 25 });
    const timedOut = expect(first).rejects.toThrow('timed out after 25ms');

    await vi.advanceTimersByTimeAsync(25);
    await timedOut;

    const second = session.requestIq(xml('iq', { type: 'get', id: 'reusable' }), { timeoutMs: 25 });
    const response = xml('iq', { type: 'result', id: 'reusable' });
    client.handlers.stanza?.(response);
    await expect(second).resolves.toBe(response);
  });

  it('removes pending state when the initial send fails', async () => {
    const session = await createStartedSession();
    client.send.mockRejectedValueOnce(new Error('socket closed'));
    await expect(session.requestIq(xml('iq', { type: 'set', id: 'send-failure' }))).rejects.toThrow('socket closed');

    const retry = session.requestIq(xml('iq', { type: 'set', id: 'send-failure' }));
    const response = xml('iq', { type: 'result', id: 'send-failure' });
    client.handlers.stanza?.(response);
    await expect(retry).resolves.toBe(response);
  });

  it('supports abort signals and does not send an already-aborted request', async () => {
    const session = await createStartedSession();
    const activeController = new AbortController();
    const active = session.requestIq(xml('iq', { type: 'get', id: 'active-abort' }), {
      signal: activeController.signal,
    });
    activeController.abort();
    await expect(active).rejects.toMatchObject({ name: 'AbortError' });

    const abortedController = new AbortController();
    abortedController.abort();
    const callsBefore = client.send.mock.calls.length;
    await expect(
      session.requestIq(xml('iq', { type: 'get', id: 'pre-aborted' }), { signal: abortedController.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.send).toHaveBeenCalledTimes(callsBefore);
  });

  it('rejects all pending requests when stopped or disconnected', async () => {
    const session = await createStartedSession();
    const stopped = session.requestIq(xml('iq', { type: 'get', id: 'stopped' }));
    await session.stop();
    await expect(stopped).rejects.toThrow('component stopped');
    await expect(session.requestIq(xml('iq', { type: 'get', id: 'after-stop' }))).rejects.toThrow(
      'component is offline',
    );

    await session.start();

    const offline = session.requestIq(xml('iq', { type: 'get', id: 'offline' }));
    client.handlers.offline?.();
    await expect(offline).rejects.toThrow('component went offline');
    await expect(session.requestIq(xml('iq', { type: 'get', id: 'after-offline' }))).rejects.toThrow(
      'component is offline',
    );
    await session.stop();
  });

  it('rejects invalid requests, duplicate ids, and requests beyond the pending cap', async () => {
    const session = await createStartedSession(undefined, { ...config, maxPendingIqRequests: 2 });
    await expect(session.requestIq(xml('message', { id: 'not-iq' }))).rejects.toThrow('must be an <iq');
    await expect(session.requestIq(xml('iq', { type: 'result', id: 'not-request' }))).rejects.toThrow('must be an <iq');
    await expect(session.requestIq(xml('iq', { type: 'get' }), { timeoutMs: 0 })).rejects.toThrow('positive integer');

    const pending = session.requestIq(xml('iq', { type: 'get', id: 'duplicate' }));
    await expect(session.requestIq(xml('iq', { type: 'get', id: 'duplicate' }))).rejects.toThrow('already pending');

    const capped = Array.from({ length: 1 }, (_, index) =>
      session.requestIq(xml('iq', { type: 'get', id: `capped-${index}` })),
    );
    await expect(session.requestIq(xml('iq', { type: 'get', id: 'over-cap' }))).rejects.toThrow(
      'Too many pending IQ requests',
    );

    client.handlers.offline?.();
    await Promise.allSettled([pending, ...capped]);
    await session.stop();
  });

  it('bounds concurrent inbound IQ work with a safe resource-constraint response', async () => {
    const releases: Array<(value: Element | null) => void> = [];
    const onIqGet = vi.fn(
      () =>
        new Promise<Element | null>((resolve) => {
          releases.push(resolve);
        }),
    );
    const session = await createStartedSession(onIqGet, { ...config, maxPendingIqRequests: 2 });
    for (let index = 0; index <= 2; index++) {
      const request = xml('iq', {
        type: 'get',
        id: `inbound-${index}`,
        from: 'caller@agents.test/device',
        to: config.componentJid,
      });
      void dispatchInboundIq(client, request);
    }

    expect(onIqGet).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      const constrained = client.send.mock.calls
        .map(([stanza]) => stanza as Element)
        .find((stanza) => stanza.attrs.id === 'inbound-2');
      expect(
        constrained?.getChild('error')?.getChild('resource-constraint', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
      ).toBeDefined();
      expect(constrained?.toString().length).toBeLessThan(1_024);
    });

    for (const release of releases) release(null);
    await vi.waitFor(() => expect(client.send).toHaveBeenCalledTimes(3));
    await session.stop();
  });

  it('uses the component IQ middleware as the single response owner', async () => {
    const responsePayload = xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' });
    const onIqGet = vi.fn(async (request: Element) =>
      xml(
        'iq',
        { type: 'result', id: request.attrs.id, from: request.attrs.to, to: request.attrs.from },
        responsePayload,
      ),
    );
    const session = await createStartedSession(onIqGet);
    const request = xml(
      'iq',
      {
        type: 'get',
        id: 'single-response',
        from: 'caller@agents.test/device',
        to: config.componentJid,
      },
      xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }),
    );

    // @xmpp/component emits both its middleware event and the raw stanza event.
    // The raw listener must not race the built-in IQ callee with another send.
    client.handlers.stanza?.(request);
    await dispatchInboundIq(client, request);

    expect(onIqGet).toHaveBeenCalledOnce();
    expect(client.send).toHaveBeenCalledOnce();
    const reply = client.send.mock.calls[0][0] as Element;
    expect(reply.attrs).toMatchObject({
      type: 'result',
      id: 'single-response',
      from: config.componentJid,
      to: 'caller@agents.test/device',
    });
    expect(reply.getChild('query', 'http://jabber.org/protocol/disco#info')).toBeDefined();
    await session.stop();
  });

  it('reports truthful state and reconnects with exponential backoff using a fresh client', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const first = createMockClient();
    const second = createMockClient();
    vi.mocked(component)
      .mockReturnValueOnce(first as unknown as ReturnType<typeof component>)
      .mockReturnValueOnce(second as unknown as ReturnType<typeof component>);
    const session = createComponentSession(config);
    const states: string[] = [];
    session.onStateChange((state) => states.push(state));

    expect(session.getState()).toBe('offline');
    await session.start();
    expect(session.getState()).toBe('online');
    expect(first.reconnect.stop).toHaveBeenCalledOnce();

    first.handlers.disconnect?.();
    expect(session.getState()).toBe('offline');
    await expect(session.send(xml('presence'))).rejects.toThrow('offline');

    await vi.advanceTimersByTimeAsync(config.reconnectInitialMs);
    expect(second.connect).toHaveBeenCalledOnce();
    expect(second.open).toHaveBeenCalledOnce();
    expect(session.getState()).toBe('online');
    expect(states).toEqual(['connecting', 'online', 'offline', 'connecting', 'online']);
    await session.stop();
  });

  it('handles a disconnect while opening without an unhandled rejection', async () => {
    const first = createMockClient();
    let resolveOpen!: () => void;
    first.open.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    vi.mocked(component).mockReturnValue(first as unknown as ReturnType<typeof component>);
    const unhandledRejection = vi.fn();
    process.on('unhandledRejection', unhandledRejection);
    const session = createComponentSession(config);

    try {
      const startPromise = session.start();
      await vi.waitFor(() => expect(first.open).toHaveBeenCalledOnce());

      first.handlers.disconnect?.();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(unhandledRejection).not.toHaveBeenCalled();
      resolveOpen();
      await startPromise;
    } finally {
      process.off('unhandledRejection', unhandledRejection);
      await session.stop();
    }
  });
});
