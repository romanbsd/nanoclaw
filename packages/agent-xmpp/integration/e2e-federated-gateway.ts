#!/usr/bin/env tsx
import assert from 'node:assert/strict';

import {
  AGENT_API_NS,
  AGENT_DIRECTORY_NS,
  AGENT_TASK_NS,
  JSON_MEDIA_TYPE,
  type AgentApiManifest,
  type BridgeFormResponsePayload,
  type BridgeInboundPayload,
} from '@agent-xmpp/protocol';
import {
  DISCO_ITEMS_NS,
  EmbeddedXmppGateway,
  buildHash,
  type GatewayRuntimeMailbox,
  type TaskWireEvent,
  xml,
} from '@agent-xmpp/gateway';
import type { Element } from '@xmpp/xml';

import { createXmppAgentIqHandler } from '../../../src/channels/xmpp-agent-iq.js';
import { closeDb, getDb, initTestDb, runMigrations } from '../../../src/db/index.js';
import { DefaultGatewayAuthorizationPolicy } from '../../../src/modules/xmpp-agent-gateway/policy.js';
import { closeSchemaWorkers, XmppAgentGatewayService } from '@agent-xmpp/core';
import { XmppAgentGatewayStore } from '../../../src/modules/xmpp-agent-gateway/store.js';
import { startFederatedOpenfire, stopFederatedOpenfire } from './e2e-stack.js';
import { IntegrationAgentRuntime } from './integration-agent-runtime.js';
import { XmppSession } from './xmpp-session.js';

const STANZA_ERROR_NS = 'urn:ietf:params:xml:ns:xmpp-stanzas';

const mailbox: GatewayRuntimeMailbox = {
  async deliverInbound(_payload: BridgeInboundPayload): Promise<void> {},
  async deliverFormResponse(_payload: BridgeFormResponsePayload): Promise<void> {},
  async deliverTaskEvent(_event: TaskWireEvent): Promise<void> {},
};

function manifest(jid: string): AgentApiManifest {
  return {
    manifestSpecVersion: '0',
    agent: { jid, name: 'federated-echo', version: '1.0.0' },
    tools: [
      {
        name: 'echo',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        [AGENT_API_NS]: {},
      },
    ],
  };
}

async function expectResponse(
  session: XmppSession,
  request: Element,
  predicate: (stanza: Element) => boolean,
): Promise<Element> {
  const response = session.waitForStanza(
    (stanza) => stanza.is('iq') && stanza.attrs.id === request.attrs.id && predicate(stanza),
    30_000,
  );
  await session.send(request);
  return response;
}

async function main(): Promise<void> {
  console.log('\n◆ Federated XMPP gateway · two-domain S2S\n');
  initTestDb();
  runMigrations(getDb());
  const stack = await startFederatedOpenfire();
  const componentJid = stack.primary.gatewayJid;
  const endpointJid = `echo@${componentJid}`;
  const store = new XmppAgentGatewayStore();
  const registered = store.registerManifest(manifest(endpointJid), 'tenant-a');
  store.activateManifest(endpointJid, registered.manifest.agent.version, registered.manifestHash);
  const policy = new DefaultGatewayAuthorizationPolicy(new Set([stack.primary.xmppDomain, componentJid]));
  const runtime = new IntegrationAgentRuntime([endpointJid]);
  const service = new XmppAgentGatewayService({
    repository: store,
    runtime,
    authorization: policy,
  });
  const gateway = new EmbeddedXmppGateway(
    {
      gatewayId: 'federated-integration',
      componentJid,
      agentDomain: componentJid,
      serverDomain: stack.primary.xmppDomain,
      componentService: `xmpp://127.0.0.1:${stack.primary.componentPort}`,
      componentSecret: 'component-secret',
      defaultAgentJid: endpointJid,
      receiptTimeoutMs: 500,
      receiptMaxResends: 1,
      receiptSweepMs: 100,
      reconnectInitialMs: 100,
      reconnectMaxMs: 1_000,
      pingIntervalMs: 1_000,
      pingTimeoutMs: 500,
      pingFailureThreshold: 2,
    },
    mailbox,
    {
      onIqGet: createXmppAgentIqHandler({ componentJid, policy, store, service }),
      resolveVirtualAgent: (jid) => (jid === endpointJid ? { jid, name: 'Federated Echo' } : null),
    },
  );
  const remote = new XmppSession({
    service: stack.remoteXmppService,
    domain: stack.remoteDomain,
    username: 'jane',
    password: 'secret',
  });
  let remoteStarted = false;

  try {
    await gateway.start();
    await remote.start();
    remoteStarted = true;
    console.log('  ✓ connected example.org and remote.test over live Openfire servers');

    const directoryRequest = (id: string) =>
      xml(
        'iq',
        { type: 'get', id, to: componentJid },
        xml('query', { xmlns: DISCO_ITEMS_NS, node: AGENT_DIRECTORY_NS }),
      );
    const hidden = await expectResponse(
      remote,
      directoryRequest('federated-hidden'),
      (stanza) => stanza.attrs.type === 'result',
    );
    assert.equal(hidden.attrs.from, componentJid);
    assert.equal(hidden.getChild('query', DISCO_ITEMS_NS)?.getChildren('item').length, 0);
    console.log('  ✓ denied federated visibility by default');

    getDb()
      .prepare(
        `INSERT INTO xmpp_agent_access_rules
           (subject_kind, subject, tenant_id, visibility, invocation, created_at)
         VALUES ('domain', ?, 'tenant-a', 1, 0, ?)`,
      )
      .run(stack.remoteDomain, new Date().toISOString());
    const visible = await expectResponse(
      remote,
      directoryRequest('federated-visible'),
      (stanza) => stanza.attrs.type === 'result',
    );
    assert.deepEqual(
      visible
        .getChild('query', DISCO_ITEMS_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
      [endpointJid],
    );
    console.log('  ✓ granted directory visibility without invocation');

    const invocationRequest = (id: string, requestId: string) =>
      xml(
        'iq',
        { type: 'set', id, to: endpointJid },
        xml(
          'invoke',
          {
            xmlns: AGENT_TASK_NS,
            'request-id': requestId,
            tool: 'echo',
            'api-version': registered.manifest.agent.version,
          },
          xml('manifest-hash', {}, buildHash(registered.manifestHash)),
          xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, '{"text":"federated"}'),
        ),
      );
    await expectResponse(
      remote,
      invocationRequest('federated-invoke-denied', 'request-federated-denied'),
      (stanza) => !!stanza.getChild('error')?.getChild('item-not-found', STANZA_ERROR_NS),
    );
    console.log('  ✓ kept invocation denied under a visibility-only grant');

    getDb()
      .prepare(
        `UPDATE xmpp_agent_access_rules SET visibility = 0, invocation = 1
         WHERE subject_kind = 'domain' AND subject = ?`,
      )
      .run(stack.remoteDomain);
    const invocationOnlyDirectory = await expectResponse(
      remote,
      directoryRequest('federated-invocation-only-hidden'),
      (stanza) => stanza.attrs.type === 'result',
    );
    assert.equal(invocationOnlyDirectory.getChild('query', DISCO_ITEMS_NS)?.getChildren('item').length, 0);
    console.log('  ✓ kept directory visibility denied under an invocation-only grant');

    const accepted = await expectResponse(
      remote,
      invocationRequest('federated-invoke-accepted', 'request-federated-allowed'),
      (stanza) => !!stanza.getChild('accepted', AGENT_TASK_NS),
    );
    assert.equal(accepted.getChild('accepted', AGENT_TASK_NS)?.attrs.revision, '0');
    assert.equal(store.dueDispatches().length, 1);
    console.log('  ✓ admitted invocation under an independent invocation-only grant');
    console.log('\n  PASS 6 federated checkpoints passed\n');
  } finally {
    if (remoteStarted) await remote.stop().catch(() => undefined);
    await gateway.stop().catch(() => undefined);
    await closeSchemaWorkers();
    closeDb();
    await stopFederatedOpenfire();
  }
}

main().catch((error) => {
  console.error('\n  FAIL federated XMPP gateway\n');
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
