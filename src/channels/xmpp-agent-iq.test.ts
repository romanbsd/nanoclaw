import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  XmppAgentGatewayService,
  closeSchemaWorkers,
  type AgentRuntime,
  type GatewayAuthorization,
  type GatewayPrincipal,
} from '@agent-xmpp/core';
import { AGENT_API_NS, JSON_MEDIA_TYPE, type AgentApiManifest } from '@agent-xmpp/protocol';
import { buildHash, xml } from '@agent-xmpp/gateway';

import { closeDb, initTestDb, runMigrations } from '../db/index.js';
import { XmppAgentGatewayStore } from '../modules/xmpp-agent-gateway/store.js';
import { createXmppAgentIqHandler } from './xmpp-agent-iq.js';

const componentJid = 'gateway.agents.test';
const manifest: AgentApiManifest = {
  manifestSpecVersion: '0',
  agent: { jid: 'weather@agents.test', name: 'weather', version: '1.0.0' },
  tools: [
    {
      name: 'forecast/current',
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
        additionalProperties: false,
      },
      [AGENT_API_NS]: {},
    },
  ],
};

const local = (jid: string): GatewayPrincipal => ({
  bareJid: jid.split('/')[0]!,
  fullJid: jid,
  tenantId: 'tenant-a',
  locality: 'local',
  known: true,
});

const policy: GatewayAuthorization = {
  principal: local,
  maySee: (principal, tenantId) => principal.known && principal.tenantId === tenantId,
  mayInvoke: (principal, tenantId) => principal.known && principal.tenantId === tenantId,
  mayReadPublicProfile: (principal, tenantId) =>
    principal.locality === 'local' || (principal.known && principal.tenantId === tenantId),
  maySelfRegister: (principal, jid) => principal.locality === 'local' && principal.bareJid === jid,
  mayAdmin: (principal) => principal.bareJid === 'owner@agents.test',
  mayRunTool: () => true,
};

const runtime: AgentRuntime = {
  principal: (session) => local(`${session.ownerId}@agents.test`),
  resolveLocalEndpoint: () => undefined,
  resolveTaskSession: async () => {
    throw new Error('task sessions are not used by IQ handler tests');
  },
  dispatch: async () => undefined,
  emit: async () => undefined,
  respond: async () => undefined,
};

function iqHandler(store: XmppAgentGatewayStore) {
  const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: policy });
  return createXmppAgentIqHandler({ componentJid, policy, store, service });
}

beforeEach(() => runMigrations(initTestDb()));
afterEach(() => closeDb());
afterAll(async () => closeSchemaWorkers());

describe('ProtoXEP XMPP agent IQ handler', () => {
  it('answers a client root disco#info query with the required gateway identity and features', async () => {
    const response = await iqHandler(new XmppAgentGatewayStore())(
      xml(
        'iq',
        {
          to: componentJid,
          from: 'john@example.org/solstice-flutter',
          id: 'disco7',
          type: 'get',
        },
        xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }),
      ),
    );

    expect(response?.attrs).toMatchObject({
      to: 'john@example.org/solstice-flutter',
      from: componentJid,
      id: 'disco7',
      type: 'result',
    });
    const query = response?.getChild('query', 'http://jabber.org/protocol/disco#info');
    expect(query?.getChild('identity')?.attrs).toMatchObject({
      category: 'automation',
      type: 'agent-gateway',
    });
    expect(
      query?.getChildren('feature').map((feature: { attrs: Record<string, string> }) => feature.attrs.var),
    ).toContain('urn:xmpp:agent-directory:0');
  });

  it('self-registers immutably and requires explicit administrative activation', async () => {
    const store = new XmppAgentGatewayStore();
    const handle = iqHandler(store);
    const registration = xml(
      'iq',
      { type: 'set', id: 'register-1', from: `${manifest.agent.jid}/worker`, to: componentJid },
      xml(
        'register',
        { xmlns: 'urn:xmpp:agent-api:0' },
        xml('manifest', { 'media-type': JSON_MEDIA_TYPE }, JSON.stringify(manifest)),
      ),
    );
    const registered = await handle(registration);
    expect(registered?.getChild('registered', 'urn:xmpp:agent-api:0')).toBeDefined();
    expect(store.getAgent(manifest.agent.jid)).toBeNull();

    const inactive = store.getAgent(manifest.agent.jid, manifest.agent.version, true)!;
    const activation = xml(
      'iq',
      { type: 'set', id: 'activate-1', from: 'owner@agents.test/console', to: componentJid },
      xml(
        'activate',
        { xmlns: 'urn:xmpp:agent-api:0', jid: manifest.agent.jid, version: manifest.agent.version },
        buildHash(inactive.manifestHash),
      ),
    );
    const activated = await handle(activation);
    expect(activated?.getChild('active', 'urn:xmpp:agent-api:0')).toBeDefined();
    expect(store.getAgent(manifest.agent.jid)?.active).toBe(true);
  });

  it('discovers and invokes an active endpoint with exact ProtoXEP namespaces', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const handle = iqHandler(store);

    const directory = await handle(
      xml(
        'iq',
        { type: 'get', id: 'directory-1', from: 'caller@agents.test/device', to: componentJid },
        xml('query', { xmlns: 'http://jabber.org/protocol/disco#items', node: 'urn:xmpp:agent-directory:0' }),
      ),
    );
    expect(directory?.getChild('query', 'http://jabber.org/protocol/disco#items')?.getChildren('item')).toHaveLength(1);

    const schema = await handle(
      xml(
        'iq',
        { type: 'get', id: 'schema-1', from: 'caller@agents.test/device', to: manifest.agent.jid },
        xml(
          'schema-request',
          {
            xmlns: AGENT_API_NS,
            tool: 'forecast/current',
            version: manifest.agent.version,
            direction: 'input',
          },
          xml('manifest-hash', {}, buildHash(registered.manifestHash)),
        ),
      ),
    );
    expect(schema?.getChild('schema', AGENT_API_NS)?.getChildText('json')).toContain('"city"');

    const invocation = await handle(
      xml(
        'iq',
        { type: 'set', id: 'invoke-1', from: 'caller@agents.test/device', to: manifest.agent.jid },
        xml(
          'invoke',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'request-id': 'request-abcdefghijklmnop',
            tool: 'forecast/current',
            'api-version': manifest.agent.version,
          },
          xml('manifest-hash', {}, buildHash(registered.manifestHash)),
          xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, '{"city":"Riga"}'),
        ),
      ),
    );
    expect(invocation?.getChild('accepted', 'urn:xmpp:agent-task:0')).toMatchObject({
      attrs: { revision: '0', 'request-id': 'request-abcdefghijklmnop' },
    });
    expect(store.dueDispatches()).toHaveLength(1);
  });

  it('returns the original input-accepted revision for an identical replay without redispatch', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    let dispatches = 0;
    const localRuntime: AgentRuntime = {
      ...runtime,
      resolveLocalEndpoint: () => ({ id: 'local-endpoint' }),
      resolveTaskSession: async () => ({ ownerId: 'group-a', contextId: 'session-a' }),
      dispatch: async () => {
        dispatches++;
      },
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: policy,
    });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-input-wire-00000',
        tool: 'forecast/current',
        apiVersion: manifest.agent.version,
        manifestHash: registered.manifestHash,
        callerJid: 'caller@agents.test',
        notificationJid: 'caller@agents.test/device',
        toJid: manifest.agent.jid,
        arguments: { city: 'Riga' },
      },
      local('caller@agents.test/device'),
    );
    store.commitTransition({
      taskId: task.taskId,
      expectedRevision: 0,
      eventId: 'event-input-wire-00000',
      type: 'input_required',
      state: 'input_required',
      payload: { requestId: 'input-request-wire-0000' },
      pendingInput: {
        requestId: 'input-request-wire-0000',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: '2026-07-29T10:00:00.000Z',
      },
    });
    const handle = createXmppAgentIqHandler({ componentJid, policy, store, service });
    const provide = (id: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id, from: 'caller@agents.test/device', to: manifest.agent.jid },
          xml(
            'provide-input',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'task-id': task.taskId,
              'request-id': 'input-request-wire-0000',
              'expected-revision': '1',
            },
            xml('input', { 'media-type': JSON_MEDIA_TYPE }, 'true'),
          ),
        ),
      );

    const first = await provide('provide-input-first');
    const replay = await provide('provide-input-replay');
    expect(first?.getChild('input-accepted', 'urn:xmpp:agent-task:0')?.attrs.revision).toBe('2');
    expect(replay?.getChild('input-accepted', 'urn:xmpp:agent-task:0')?.attrs.revision).toBe('2');
    expect(dispatches).toBe(1);
  });

  it('maps semantic gateway failures without inspecting error messages', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const handle = iqHandler(store);
    const invoke = (tool: string, argumentsJson: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id: `invoke-${tool}`, from: 'caller@agents.test/device', to: manifest.agent.jid },
          xml(
            'invoke',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'request-id': 'request-abcdefghijklmnop',
              tool,
              'api-version': manifest.agent.version,
            },
            xml('manifest-hash', {}, buildHash(registered.manifestHash)),
            xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, argumentsJson),
          ),
        ),
      );

    const invalid = await invoke('forecast/current', '{}');
    expect(invalid?.getChild('error')?.getChild('not-acceptable', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();

    const hidden = await invoke('missing-tool', '{"city":"Riga"}');
    expect(hidden?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
  });

  it('makes unknown and unauthorized endpoint lookups observationally equivalent', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-b');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const handle = iqHandler(store);
    const lookup = (to: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id: `lookup-${to}`, from: 'caller@agents.test/device', to },
          xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }),
        ),
      );
    const [unauthorized, unknown] = await Promise.all([lookup(manifest.agent.jid), lookup('missing@agents.test')]);
    const condition = (response: Awaited<ReturnType<typeof lookup>>) =>
      response?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas');
    expect(condition(unauthorized)).toBeDefined();
    expect(condition(unknown)).toBeDefined();
    expect(unauthorized?.getChildText('text')).toBe(unknown?.getChildText('text'));
  });

  it('makes cross-tenant and unknown task recovery observationally equivalent', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const tenantPolicy: GatewayAuthorization = {
      ...policy,
      principal(jid) {
        const value = local(String(jid));
        return {
          ...value,
          tenantId: value.bareJid.startsWith('cross-tenant@') ? 'tenant-b' : 'tenant-a',
        };
      },
      maySee: () => true,
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: tenantPolicy });
    const task = await service.acceptInvocation(
      {
        requestId: 'request-task-recoveryab',
        tool: manifest.tools[0]!.name,
        apiVersion: manifest.agent.version,
        manifestHash: registered.manifestHash,
        callerJid: 'caller@agents.test',
        notificationJid: 'caller@agents.test/device',
        toJid: manifest.agent.jid,
        arguments: { city: 'Riga' },
      },
      tenantPolicy.principal('caller@agents.test/device'),
    );
    const handle = createXmppAgentIqHandler({ componentJid, policy: tenantPolicy, store, service });
    const recover = (taskId: string) =>
      handle(
        xml(
          'iq',
          {
            type: 'get',
            id: `recover-${taskId}`,
            from: 'cross-tenant@agents.test/device',
            to: manifest.agent.jid,
          },
          xml('task-state-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': taskId }),
        ),
      );

    const [crossTenant, unknown] = await Promise.all([recover(task.taskId), recover('unknown-task-abcdefghij')]);
    const error = (response: Awaited<ReturnType<typeof recover>>) => response?.getChild('error');
    expect(error(crossTenant)?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(error(crossTenant)?.toString()).toBe(error(unknown)?.toString());
  });

  it('serves XEP-0054 vCards to local callers without ProtoXEP maySee', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(
      {
        ...manifest,
        agent: {
          ...manifest.agent,
          title: 'Weather Bot',
          description: 'Forecasts',
          homepage: 'https://weather.test',
          avatarUrl: 'https://cdn.weather.test/icon.png',
        },
      },
      'tenant-a',
    );
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);

    const openPolicy: GatewayAuthorization = {
      ...policy,
      principal: (jid) => ({
        bareJid: jid.split('/')[0]!,
        fullJid: jid,
        tenantId: '',
        locality: 'local',
        known: false,
      }),
      maySee: () => false,
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: openPolicy });
    const handle = createXmppAgentIqHandler({ componentJid, policy: openPolicy, store, service });

    const result = await handle(
      xml(
        'iq',
        { type: 'get', id: 'vcard-1', from: 'john@example.org/solstice', to: manifest.agent.jid },
        xml('vCard', { xmlns: 'vcard-temp' }),
      ),
    );
    expect(result?.attrs.type).toBe('result');
    const card = result?.getChild('vCard', 'vcard-temp');
    expect(card?.getChildText('FN')).toBe('Weather Bot');
    expect(card?.getChildText('JABBERID')).toBe(manifest.agent.jid);
    expect(card?.getChildText('DESC')).toBe('Forecasts');
    expect(card?.getChildText('URL')).toBe('https://weather.test');
    expect(card?.getChild('PHOTO')?.getChildText('EXTVAL')).toBe('https://cdn.weather.test/icon.png');

    const setDenied = await handle(
      xml(
        'iq',
        { type: 'set', id: 'vcard-set', from: 'john@example.org/solstice', to: manifest.agent.jid },
        xml('vCard', { xmlns: 'vcard-temp' }, xml('FN', {}, 'Hacked')),
      ),
    );
    expect(setDenied?.getChild('error')?.getChild('forbidden', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();

    const federatedPolicy: GatewayAuthorization = {
      ...policy,
      principal: (jid) => ({
        bareJid: jid.split('/')[0]!,
        fullJid: jid,
        tenantId: '',
        locality: 'federated',
        known: false,
      }),
      maySee: () => false,
      mayReadPublicProfile: (principal, tenant) =>
        principal.locality === 'local' || (principal.known && principal.tenantId === tenant),
    };
    const federatedService = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: federatedPolicy,
    });
    const federatedHandle = createXmppAgentIqHandler({
      componentJid,
      policy: federatedPolicy,
      store,
      service: federatedService,
    });
    const hidden = await federatedHandle(
      xml(
        'iq',
        { type: 'get', id: 'vcard-fed', from: 'peer@remote.test/x', to: manifest.agent.jid },
        xml('vCard', { xmlns: 'vcard-temp' }),
      ),
    );
    expect(hidden?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
  });
});
