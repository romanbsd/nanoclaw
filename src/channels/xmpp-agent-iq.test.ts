import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  XmppAgentGatewayService,
  closeSchemaWorkers,
  type AgentRuntime,
  type GatewayAuthorization,
  type GatewayPrincipal,
} from '@agent-xmpp/core';
import { AGENT_API_NS, JSON_MEDIA_TYPE, RSM_NS, type AgentApiManifest } from '@agent-xmpp/protocol';
import { buildHash, toolFromNode, toolsNode, xml, type Element } from '@agent-xmpp/gateway';

import { closeDb, getDb, initTestDb, runMigrations } from '../db/index.js';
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

  it('implements the complete administrative provisioning IQ lifecycle with schema-valid status', async () => {
    const store = new XmppAgentGatewayStore();
    const handle = iqHandler(store);
    const manifestV2: AgentApiManifest = {
      ...manifest,
      agent: { ...manifest.agent, version: '2.0.0' },
    };
    const register = (value: AgentApiManifest, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id, from: 'owner@agents.test/console', to: componentJid },
          xml(
            'register',
            { xmlns: AGENT_API_NS },
            xml('manifest', { 'media-type': JSON_MEDIA_TYPE }, JSON.stringify(value)),
          ),
        ),
      );

    const registeredV1 = await register(manifest, 'admin-register-v1');
    const registeredV2 = await register(manifestV2, 'admin-register-v2');
    const hashV1 = registeredV1?.getChild('registered', AGENT_API_NS)?.getChildText('hash');
    const hashV2 = registeredV2?.getChild('registered', AGENT_API_NS)?.getChildText('hash');
    expect(hashV1).toBe(store.getAgent(manifest.agent.jid, '1.0.0', true)?.manifestHash);
    expect(hashV2).toBe(store.getAgent(manifest.agent.jid, '2.0.0', true)?.manifestHash);

    const hashConflict = await handle(
      xml(
        'iq',
        { type: 'set', id: 'admin-activate-conflict', from: 'owner@agents.test/console', to: componentJid },
        xml(
          'activate',
          { xmlns: AGENT_API_NS, jid: manifest.agent.jid, version: manifestV2.agent.version },
          buildHash('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
        ),
      ),
    );
    expect(hashConflict?.getChild('error')?.getChild('conflict', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(store.getAgent(manifest.agent.jid)).toBeNull();

    const activated = await handle(
      xml(
        'iq',
        { type: 'set', id: 'admin-activate', from: 'owner@agents.test/console', to: componentJid },
        xml(
          'activate',
          { xmlns: AGENT_API_NS, jid: manifest.agent.jid, version: manifestV2.agent.version },
          buildHash(hashV2!),
        ),
      ),
    );
    expect(activated?.getChild('active', AGENT_API_NS)?.attrs).toMatchObject({
      jid: manifest.agent.jid,
      version: manifestV2.agent.version,
    });

    const status = await handle(
      xml(
        'iq',
        { type: 'get', id: 'admin-status', from: 'owner@agents.test/console', to: componentJid },
        xml('registration-status', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
      ),
    );
    const registration = status?.getChild('registration', AGENT_API_NS);
    expect(registration?.attrs).toEqual({ xmlns: AGENT_API_NS, jid: manifest.agent.jid });
    const versions = registration?.getChildren('version') ?? [];
    expect(versions.map((version: Element) => version.attrs)).toEqual([
      { id: '1.0.0', active: 'false', removable: 'true' },
      { id: '2.0.0', active: 'true', removable: 'false' },
    ]);
    expect(versions.map((version: Element) => version.getChildText('hash'))).toEqual([hashV1, hashV2]);

    const deactivated = await handle(
      xml(
        'iq',
        { type: 'set', id: 'admin-deactivate', from: 'owner@agents.test/console', to: componentJid },
        xml('deactivate', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
      ),
    );
    expect(deactivated?.getChild('deactivated', AGENT_API_NS)?.attrs.jid).toBe(manifest.agent.jid);
    expect(store.getAgent(manifest.agent.jid)).toBeNull();
    expect(store.getAgent(manifest.agent.jid, manifestV2.agent.version, true)).not.toBeNull();

    const removedVersion = await handle(
      xml(
        'iq',
        { type: 'set', id: 'admin-remove-version', from: 'owner@agents.test/console', to: componentJid },
        xml('remove-version', {
          xmlns: AGENT_API_NS,
          jid: manifest.agent.jid,
          version: manifest.agent.version,
        }),
      ),
    );
    expect(removedVersion?.getChild('removed', AGENT_API_NS)?.attrs).toMatchObject({
      jid: manifest.agent.jid,
      version: manifest.agent.version,
    });

    const removedEndpoint = await handle(
      xml(
        'iq',
        { type: 'set', id: 'admin-remove-endpoint', from: 'owner@agents.test/console', to: componentJid },
        xml('remove-endpoint', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
      ),
    );
    expect(removedEndpoint?.getChild('removed', AGENT_API_NS)?.attrs).toMatchObject({ jid: manifest.agent.jid });
    expect(store.getAgent(manifest.agent.jid, manifestV2.agent.version, true)).toBeNull();
  });

  it('denies every administrative operation to non-administrators without changing registration state', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    const handle = iqHandler(store);
    const operations = [
      xml(
        'register',
        { xmlns: AGENT_API_NS },
        xml(
          'manifest',
          { 'media-type': JSON_MEDIA_TYPE },
          JSON.stringify({ ...manifest, agent: { ...manifest.agent, version: '2.0.0' } }),
        ),
      ),
      xml(
        'activate',
        { xmlns: AGENT_API_NS, jid: manifest.agent.jid, version: manifest.agent.version },
        buildHash(registered.manifestHash),
      ),
      xml('deactivate', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
      xml('registration-status', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
      xml('remove-version', { xmlns: AGENT_API_NS, jid: manifest.agent.jid, version: manifest.agent.version }),
      xml('remove-endpoint', { xmlns: AGENT_API_NS, jid: manifest.agent.jid }),
    ];

    for (const [index, operation] of operations.entries()) {
      const response = await handle(
        xml(
          'iq',
          {
            type: operation.name === 'registration-status' ? 'get' : 'set',
            id: `admin-denied-${index}`,
            from: 'intruder@agents.test/device',
            to: componentJid,
          },
          operation,
        ),
      );
      expect(response?.getChild('error')?.getChild('forbidden', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    }

    expect(store.registrationStatus(manifest.agent.jid)).toMatchObject({
      activeVersion: undefined,
      versions: [{ version: manifest.agent.version, manifestHash: registered.manifestHash, removed: false }],
    });
  });

  it('accepts registration only at the gateway and never grants registration authority through federation', async () => {
    const store = new XmppAgentGatewayStore();
    const federatedPolicy: GatewayAuthorization = {
      ...policy,
      principal(jid) {
        return { ...local(jid), locality: 'federated' };
      },
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: federatedPolicy });
    const handle = createXmppAgentIqHandler({
      componentJid,
      policy: federatedPolicy,
      store,
      service,
    });
    const registration = (to: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id, from: `${manifest.agent.jid}/worker`, to },
          xml(
            'register',
            { xmlns: AGENT_API_NS },
            xml('manifest', { 'media-type': JSON_MEDIA_TYPE }, JSON.stringify(manifest)),
          ),
        ),
      );

    const federated = await registration(componentJid, 'federated-register');
    expect(federated?.getChild('error')?.getChild('forbidden', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();

    const wrongTarget = await registration(manifest.agent.jid, 'misaddressed-register');
    expect(
      wrongTarget?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();
    expect(store.registrationStatus(manifest.agent.jid)).toBeNull();
  });

  it('returns a bounded resource-constraint error without reflecting an oversized JSON payload', async () => {
    const response = await iqHandler(new XmppAgentGatewayStore())(
      xml(
        'iq',
        { type: 'set', id: 'register-large', from: `${manifest.agent.jid}/worker`, to: componentJid },
        xml(
          'register',
          { xmlns: 'urn:xmpp:agent-api:0' },
          xml('manifest', { 'media-type': JSON_MEDIA_TYPE }, `"${'x'.repeat(1_048_576)}"`),
        ),
      ),
    );

    expect(response?.attrs.type).toBe('error');
    expect(
      response?.getChild('error')?.getChild('resource-constraint', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();
    expect(response?.getChild('register', 'urn:xmpp:agent-api:0')).toBeUndefined();
    expect(response?.toString().length).toBeLessThan(1_024);
  });

  it('enforces integrated registration, discovery, search, schema, and invocation rate limits safely', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
      limits: {
        rateLimits: {
          registration: 1,
          discovery: 1,
          search: 1,
          schema: 1,
          invocation: 1,
        },
      },
    });
    const handle = createXmppAgentIqHandler({ componentJid, policy, store, service });
    const requests = [
      () =>
        xml(
          'iq',
          { type: 'set', from: `${manifest.agent.jid}/worker`, to: componentJid },
          xml(
            'register',
            { xmlns: AGENT_API_NS },
            xml('manifest', { 'media-type': JSON_MEDIA_TYPE }, JSON.stringify(manifest)),
          ),
        ),
      () =>
        xml(
          'iq',
          { type: 'get', from: 'caller@agents.test/device', to: componentJid },
          xml('query', { xmlns: 'http://jabber.org/protocol/disco#items' }),
        ),
      () =>
        xml(
          'iq',
          { type: 'get', from: 'caller@agents.test/device', to: componentJid },
          xml('query', { xmlns: 'jabber:iq:search' }),
        ),
      () =>
        xml(
          'iq',
          { type: 'get', from: 'caller@agents.test/device', to: manifest.agent.jid },
          xml(
            'schema-request',
            {
              xmlns: AGENT_API_NS,
              tool: manifest.tools[0]!.name,
              version: manifest.agent.version,
              direction: 'input',
            },
            buildHash(registered.manifestHash),
          ),
        ),
      (sequence = 0) =>
        xml(
          'iq',
          { type: 'set', from: 'caller@agents.test/device', to: manifest.agent.jid },
          xml(
            'invoke',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'request-id': `request-rate-limit-${sequence.toString().padStart(4, '0')}`,
              tool: manifest.tools[0]!.name,
              'api-version': manifest.agent.version,
            },
            xml('manifest-hash', {}, buildHash(registered.manifestHash)),
            xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, '{"city":"Riga"}'),
          ),
        ),
    ];

    for (const [index, request] of requests.entries()) {
      const first = request(0);
      first.attrs.id = `rate-first-${index}`;
      expect((await handle(first))?.attrs.type).toBe('result');
      const second = request(1);
      second.attrs.id = `rate-second-${index}`;
      const constrained = await handle(second);
      expect(
        constrained?.getChild('error')?.getChild('resource-constraint', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
      ).toBeDefined();
      expect(constrained?.toString().length).toBeLessThan(1_024);
    }
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM xmpp_agent_tasks').get()).toEqual({ count: 1 });
  });

  it.each([
    ['activate', 'set', { jid: 'weather@agents.test/runtime', version: '1.0.0' }],
    ['deactivate', 'set', { jid: 'Weather@agents.test' }],
    ['registration-status', 'get', { jid: 'weather@@agents.test' }],
    ['remove-version', 'set', { jid: 'weather name@agents.test', version: '1.0.0' }],
    ['remove-endpoint', 'set', { jid: 'weather@agents..test' }],
  ])('rejects an invalid endpoint JID in %s before storage access', async (operation, type, attrs) => {
    const store = new XmppAgentGatewayStore();
    const response = await iqHandler(store)(
      xml(
        'iq',
        { type, id: `invalid-${operation}`, from: 'owner@agents.test/console', to: componentJid },
        xml(operation, { xmlns: AGENT_API_NS, ...attrs }),
      ),
    );

    expect(response?.attrs.type).toBe('error');
    expect(response?.getChild('error')?.getChild('bad-request', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(store.registrationStatus(manifest.agent.jid)).toBeNull();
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
          buildHash(registered.manifestHash),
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

  it.each([
    ['missing required version', 'get', { tool: 'forecast/current', direction: 'input' }, 'one-hash'],
    [
      'wrong IQ type',
      'set',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'input' },
      'one-hash',
    ],
    [
      'undeclared attribute',
      'get',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'input', extra: 'true' },
      'one-hash',
    ],
    [
      'invalid direction',
      'get',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'sideways' },
      'one-hash',
    ],
    [
      'duplicate hash child',
      'get',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'input' },
      'two-hashes',
    ],
    [
      'unexpected child',
      'get',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'input' },
      'extra-child',
    ],
    [
      'unexpected text',
      'get',
      { tool: 'forecast/current', version: manifest.agent.version, direction: 'input' },
      'extra-text',
    ],
  ])('rejects a schema request with %s', async (_label, type, attrs, children) => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const hash = () => buildHash(registered.manifestHash);
    const payloadChildren =
      children === 'two-hashes'
        ? [hash(), hash()]
        : children === 'extra-child'
          ? [hash(), xml('extra')]
          : children === 'extra-text'
            ? [hash(), 'unexpected']
            : [hash()];

    const response = await iqHandler(store)(
      xml(
        'iq',
        { type, id: `invalid-schema-${children}`, from: 'caller@agents.test/device', to: manifest.agent.jid },
        xml('schema-request', { xmlns: AGENT_API_NS, ...attrs }, ...payloadChildren),
      ),
    );

    expect(response?.attrs.type).toBe('error');
    expect(response?.getChild('error')?.getChild('bad-request', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
  });

  it.each([
    ['wrong IQ type', 'set', {}],
    ['undeclared attribute', 'get', { extra: 'true' }],
    ['invalid version', 'get', { version: 'bad version' }],
  ])('rejects a manifest request with %s', async (_label, type, attrs) => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);

    const response = await iqHandler(store)(
      xml(
        'iq',
        { type, id: 'invalid-manifest-request', from: 'caller@agents.test/device', to: manifest.agent.jid },
        xml('manifest-request', { xmlns: AGENT_API_NS, ...attrs }),
      ),
    );

    expect(response?.attrs.type).toBe('error');
    expect(response?.getChild('error')?.getChild('bad-request', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
  });

  it('keeps version-pinned tool collections immutable after the active manifest changes', async () => {
    const store = new XmppAgentGatewayStore();
    const v1 = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, v1.manifestHash);
    const manifestV2: AgentApiManifest = {
      ...manifest,
      agent: { ...manifest.agent, version: '2.0.0' },
      tools: [{ ...manifest.tools[0]!, name: 'forecast/future' }],
    };
    const v2 = store.registerManifest(manifestV2, 'tenant-a');
    const handle = iqHandler(store);
    const listTools = async (version: string, id: string) => {
      const response = await handle(
        xml(
          'iq',
          { type: 'get', id, from: 'caller@agents.test/device', to: manifest.agent.jid },
          xml('query', { xmlns: 'http://jabber.org/protocol/disco#items', node: toolsNode(version) }),
        ),
      );
      const query = response?.getChild('query', 'http://jabber.org/protocol/disco#items');
      return {
        node: query?.attrs.node,
        names: query?.getChildren('item').map((item: Element) => toolFromNode(String(item.attrs.node))?.name),
      };
    };

    expect(await listTools('1.0.0', 'tools-v1-before')).toEqual({
      node: toolsNode('1.0.0'),
      names: ['forecast/current'],
    });

    store.activateManifest(manifest.agent.jid, manifestV2.agent.version, v2.manifestHash);

    expect(await listTools('1.0.0', 'tools-v1-after')).toEqual({
      node: toolsNode('1.0.0'),
      names: ['forecast/current'],
    });
    expect(await listTools('2.0.0', 'tools-v2-after')).toEqual({
      node: toolsNode('2.0.0'),
      names: ['forecast/future'],
    });
  });

  it('rejects malformed invocation structure before admission without reflecting its payload', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const handle = iqHandler(store);
    const malformed = xml(
      'iq',
      { type: 'set', id: 'invoke-malformed', from: 'caller@agents.test/device', to: manifest.agent.jid },
      xml(
        'invoke',
        {
          xmlns: 'urn:xmpp:agent-task:0',
          'request-id': 'request-abcdefghijklmnop',
          tool: 'forecast/current',
          'api-version': manifest.agent.version,
        },
        xml('manifest-hash', {}, buildHash(registered.manifestHash)),
        xml('arguments', { xmlns: 'urn:wrong', 'media-type': JSON_MEDIA_TYPE }, '{"secret":"do-not-reflect"}'),
      ),
    );

    const response = await handle(malformed);

    expect(response?.attrs.type).toBe('error');
    expect(response?.getChild('error')?.getChild('bad-request', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(response?.getChild('invoke', 'urn:xmpp:agent-task:0')).toBeUndefined();
    expect(response?.toString()).not.toContain('do-not-reflect');
    expect(store.dueDispatches()).toHaveLength(0);
  });

  it('keeps federated visibility and invocation grants independent in both directions', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const matrixPolicy: GatewayAuthorization = {
      ...policy,
      principal(jid) {
        const bareJid = jid.split('/')[0]!;
        return {
          bareJid,
          fullJid: jid,
          tenantId: 'tenant-a',
          locality: 'federated',
          known: true,
        };
      },
      maySee: (principal, tenantId) => principal.bareJid === 'visible@remote.test' && principal.tenantId === tenantId,
      mayInvoke: (principal, tenantId) => principal.bareJid === 'invoke@remote.test' && principal.tenantId === tenantId,
    };
    const service = new XmppAgentGatewayService({ repository: store, runtime, authorization: matrixPolicy });
    const handle = createXmppAgentIqHandler({ componentJid, policy: matrixPolicy, store, service });
    const directory = (from: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id, from, to: componentJid },
          xml('query', {
            xmlns: 'http://jabber.org/protocol/disco#items',
            node: 'urn:xmpp:agent-directory:0',
          }),
        ),
      );
    const endpointInfo = (from: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id, from, to: manifest.agent.jid },
          xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }),
        ),
      );
    const search = (from: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id, from, to: componentJid },
          xml('query', { xmlns: 'jabber:iq:search' }, xml('nick', {}, 'weather')),
        ),
      );
    const manifestLookup = (from: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id, from, to: manifest.agent.jid },
          xml('manifest-request', { xmlns: AGENT_API_NS, version: manifest.agent.version }),
        ),
      );
    const schemaLookup = (from: string, id: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id, from, to: manifest.agent.jid },
          xml(
            'schema-request',
            {
              xmlns: AGENT_API_NS,
              tool: manifest.tools[0]!.name,
              version: manifest.agent.version,
              direction: 'input',
            },
            buildHash(registered.manifestHash),
          ),
        ),
      );
    const invoke = (from: string, id: string, requestId: string) =>
      handle(
        xml(
          'iq',
          { type: 'set', id, from, to: manifest.agent.jid },
          xml(
            'invoke',
            {
              xmlns: 'urn:xmpp:agent-task:0',
              'request-id': requestId,
              tool: manifest.tools[0]!.name,
              'api-version': manifest.agent.version,
            },
            xml('manifest-hash', {}, buildHash(registered.manifestHash)),
            xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, '{"city":"Riga"}'),
          ),
        ),
      );

    const [
      visibleDirectory,
      invokeOnlyDirectory,
      visibleSearch,
      invokeOnlySearch,
      visibleInfo,
      invokeOnlyInfo,
      visibleManifest,
      invokeOnlyManifest,
      visibleSchema,
      invokeOnlySchema,
    ] = await Promise.all([
      directory('visible@remote.test/device', 'directory-visible'),
      directory('invoke@remote.test/device', 'directory-invoke'),
      search('visible@remote.test/device', 'search-visible'),
      search('invoke@remote.test/device', 'search-invoke'),
      endpointInfo('visible@remote.test/device', 'info-visible'),
      endpointInfo('invoke@remote.test/device', 'info-invoke'),
      manifestLookup('visible@remote.test/device', 'manifest-visible'),
      manifestLookup('invoke@remote.test/device', 'manifest-invoke'),
      schemaLookup('visible@remote.test/device', 'schema-visible'),
      schemaLookup('invoke@remote.test/device', 'schema-invoke'),
    ]);
    expect(
      visibleDirectory?.getChild('query', 'http://jabber.org/protocol/disco#items')?.getChildren('item'),
    ).toHaveLength(1);
    expect(
      invokeOnlyDirectory?.getChild('query', 'http://jabber.org/protocol/disco#items')?.getChildren('item'),
    ).toHaveLength(0);
    expect(visibleSearch?.getChild('query', 'jabber:iq:search')?.getChildren('item')).toHaveLength(1);
    expect(invokeOnlySearch?.getChild('query', 'jabber:iq:search')?.getChildren('item')).toHaveLength(0);
    expect(
      visibleDirectory
        ?.getChild('query', 'http://jabber.org/protocol/disco#items')
        ?.getChild('set', RSM_NS)
        ?.getChildText('count'),
    ).toBe('1');
    expect(
      invokeOnlyDirectory
        ?.getChild('query', 'http://jabber.org/protocol/disco#items')
        ?.getChild('set', RSM_NS)
        ?.getChildText('count'),
    ).toBe('0');
    expect(visibleSearch?.getChild('query', 'jabber:iq:search')?.getChild('set', RSM_NS)?.getChildText('count')).toBe(
      '1',
    );
    expect(
      invokeOnlySearch?.getChild('query', 'jabber:iq:search')?.getChild('set', RSM_NS)?.getChildText('count'),
    ).toBe('0');
    expect(visibleInfo?.attrs.type).toBe('result');
    expect(
      invokeOnlyInfo?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();
    expect(visibleManifest?.getChild('manifest', AGENT_API_NS)).toBeDefined();
    expect(
      invokeOnlyManifest?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();
    expect(visibleSchema?.getChild('schema', AGENT_API_NS)).toBeDefined();
    expect(
      invokeOnlySchema?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();

    const visibilityOnly = await invoke(
      'visible@remote.test/device',
      'invoke-visible-only',
      'request-visible-only-0000',
    );
    const invocationOnly = await invoke(
      'invoke@remote.test/device',
      'invoke-invocation-only',
      'request-invocation-only-0',
    );
    expect(
      visibilityOnly?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas'),
    ).toBeDefined();
    expect(invocationOnly?.getChild('accepted', 'urn:xmpp:agent-task:0')).toBeDefined();
  });

  it('authorizes every task operation by caller bare JID, not resource, tenant membership, or admin status', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const matrixPrincipal = (jid: string): GatewayPrincipal => {
      const bareJid = jid.split('/')[0]!;
      const tenantId = bareJid === 'cross-tenant@agents.test' ? 'tenant-b' : 'tenant-a';
      const federated = bareJid.endsWith('@remote.test');
      return {
        bareJid,
        fullJid: jid,
        tenantId: bareJid === 'unknown@remote.test' ? '' : tenantId,
        locality: federated ? 'federated' : 'local',
        known: bareJid !== 'unknown@remote.test',
      };
    };
    const matrixPolicy: GatewayAuthorization = {
      ...policy,
      principal: matrixPrincipal,
      maySee: () => false,
      mayInvoke: (principal, tenantId) => principal.bareJid === 'caller@agents.test' && principal.tenantId === tenantId,
      mayAdmin: (principal) => principal.bareJid === 'admin@agents.test',
    };
    const localRuntime: AgentRuntime = {
      ...runtime,
      principal: (session) => matrixPrincipal(`${session.ownerId}@agents.test/${session.contextId}`),
      resolveLocalEndpoint: (jid) => (jid === manifest.agent.jid ? { id: 'local-weather' } : undefined),
      resolveTaskSession: async () => ({ ownerId: 'weather', contextId: 'task' }),
    };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime: localRuntime,
      authorization: matrixPolicy,
    });
    const handle = createXmppAgentIqHandler({ componentJid, policy: matrixPolicy, store, service });
    let taskSequence = 0;
    const createTask = () => {
      taskSequence++;
      return service.acceptInvocation(
        {
          requestId: `request-auth-matrix-${String(taskSequence).padStart(3, '0')}`,
          tool: manifest.tools[0]!.name,
          apiVersion: manifest.agent.version,
          manifestHash: registered.manifestHash,
          callerJid: 'claimed@attacker.test',
          notificationJid: 'claimed@attacker.test/device',
          toJid: manifest.agent.jid,
          arguments: { city: 'Riga' },
        },
        matrixPrincipal('caller@agents.test/original'),
      );
    };
    const taskRequest = (
      from: string,
      to: string,
      id: string,
      child: ReturnType<typeof xml>,
      type: 'get' | 'set' = 'get',
    ) => handle(xml('iq', { type, id, from, to }, child));
    const hidden = (response: Awaited<ReturnType<typeof taskRequest>>) =>
      response?.getChild('error')?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas');
    const unauthorized = [
      'same-tenant@agents.test/device',
      'cross-tenant@agents.test/device',
      'visible@remote.test/device',
      'invoke@remote.test/device',
      'admin@agents.test/console',
      'unknown@remote.test/device',
    ];

    const stateTask = await createTask();
    expect(stateTask.callerJid).toBe('caller@agents.test');
    expect(stateTask.notificationJid).toBe('caller@agents.test/original');
    for (const [index, from] of unauthorized.entries()) {
      const response = await taskRequest(
        from,
        manifest.agent.jid,
        `state-denied-${index}`,
        xml('task-state-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': stateTask.taskId }),
      );
      expect(hidden(response)).toBeDefined();
    }
    const wrongTarget = await taskRequest(
      'caller@agents.test/other',
      'other@agents.test',
      'state-wrong-target',
      xml('task-state-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': stateTask.taskId }),
    );
    expect(hidden(wrongTarget)).toBeDefined();
    const recovered = await taskRequest(
      'caller@agents.test/other',
      manifest.agent.jid,
      'state-other-resource',
      xml('task-state-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': stateTask.taskId }),
    );
    expect(recovered?.getChild('task-state', 'urn:xmpp:agent-task:0')?.attrs.state).toBe('accepted');

    const resultTask = await createTask();
    const result = { content: [{ type: 'text', text: 'done' }] };
    store.commitTransition({
      taskId: resultTask.taskId,
      expectedRevision: 0,
      eventId: 'event-auth-result-000000',
      type: 'completed',
      state: 'completed',
      payload: { result },
      result,
    });
    const deniedResult = await taskRequest(
      'same-tenant@agents.test/device',
      manifest.agent.jid,
      'result-denied',
      xml('task-result-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': resultTask.taskId }),
    );
    expect(hidden(deniedResult)).toBeDefined();
    const recoveredResult = await taskRequest(
      'caller@agents.test/other',
      manifest.agent.jid,
      'result-other-resource',
      xml('task-result-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': resultTask.taskId }),
    );
    expect(recoveredResult?.getChild('task-result', 'urn:xmpp:agent-task:0')?.attrs.state).toBe('completed');

    const cancellationTask = await createTask();
    const cancel = (from: string, id: string) =>
      taskRequest(
        from,
        manifest.agent.jid,
        id,
        xml('cancel', {
          xmlns: 'urn:xmpp:agent-task:0',
          'task-id': cancellationTask.taskId,
          'expected-revision': '0',
        }),
        'set',
      );
    expect(hidden(await cancel('same-tenant@agents.test/device', 'cancel-denied'))).toBeDefined();
    expect(store.getTask(cancellationTask.taskId)?.revision).toBe(0);
    expect(
      (await cancel('caller@agents.test/other', 'cancel-other-resource'))?.getChild(
        'cancel-accepted',
        'urn:xmpp:agent-task:0',
      )?.attrs.revision,
    ).toBe('1');

    const emptyReasonTask = await createTask();
    await taskRequest(
      'caller@agents.test/other',
      manifest.agent.jid,
      'cancel-empty-reason',
      xml(
        'cancel',
        {
          xmlns: 'urn:xmpp:agent-task:0',
          'task-id': emptyReasonTask.taskId,
          'expected-revision': '0',
        },
        xml('reason', {}, ''),
      ),
      'set',
    );
    expect(store.getCancellation(emptyReasonTask.taskId)?.fingerprint).toBe('{"reason":""}');

    const inputTask = await createTask();
    store.commitTransition({
      taskId: inputTask.taskId,
      expectedRevision: 0,
      eventId: 'event-auth-input-0000000',
      type: 'input_required',
      state: 'input_required',
      payload: { requestId: 'input-auth-matrix-00000' },
      pendingInput: {
        requestId: 'input-auth-matrix-00000',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: '2026-07-29T10:00:00.000Z',
      },
    });
    const provide = (from: string, id: string) =>
      taskRequest(
        from,
        manifest.agent.jid,
        id,
        xml(
          'provide-input',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': inputTask.taskId,
            'request-id': 'input-auth-matrix-00000',
            'expected-revision': '1',
          },
          xml('input', { 'media-type': JSON_MEDIA_TYPE }, 'true'),
        ),
        'set',
      );
    expect(hidden(await provide('admin@agents.test/console', 'input-denied'))).toBeDefined();
    expect(store.getTask(inputTask.taskId)?.revision).toBe(1);
    expect(
      (await provide('caller@agents.test/other', 'input-other-resource'))?.getChild(
        'input-accepted',
        'urn:xmpp:agent-task:0',
      )?.attrs.revision,
    ).toBe('2');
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

  // Covers: PRIV-009, SEC-009.
  it('applies the same discovery rate-limit class to hidden and nonexistent endpoints', async () => {
    const store = new XmppAgentGatewayStore();
    const registered = store.registerManifest(manifest, 'tenant-a');
    store.activateManifest(manifest.agent.jid, manifest.agent.version, registered.manifestHash);
    const hiddenPolicy: GatewayAuthorization = { ...policy, maySee: () => false };
    const service = new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: hiddenPolicy,
    });
    const enforceRateLimit = vi.spyOn(service, 'enforceRateLimit');
    const handle = createXmppAgentIqHandler({
      componentJid,
      policy: hiddenPolicy,
      store,
      service,
    });
    const query = (to: string) =>
      handle(
        xml(
          'iq',
          { type: 'get', id: 'privacy-probe', from: 'caller@agents.test/device', to },
          xml('query', { xmlns: 'http://jabber.org/protocol/disco#info' }),
        ),
      );

    const [hidden, nonexistent] = await Promise.all([query(manifest.agent.jid), query('missing@agents.test')]);
    const error = (response: Awaited<ReturnType<typeof query>>) => response?.getChild('error');

    expect(error(hidden)?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(error(nonexistent)?.getChild('item-not-found', 'urn:ietf:params:xml:ns:xmpp-stanzas')).toBeDefined();
    expect(error(hidden)?.toString()).toBe(error(nonexistent)?.toString());
    expect(enforceRateLimit.mock.calls).toEqual([
      ['discovery', 'caller@agents.test'],
      ['discovery', 'caller@agents.test'],
    ]);
  });
});
