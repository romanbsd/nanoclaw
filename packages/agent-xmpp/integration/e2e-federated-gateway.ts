#!/usr/bin/env tsx
import assert from 'node:assert/strict';

import {
  AGENT_API_NS,
  AGENT_DIRECTORY_NS,
  AGENT_TASK_NS,
  AGENT_TOOL_NS,
  JSON_MEDIA_TYPE,
  type AgentApiManifest,
  type AgentTaskRecord,
  type BridgeFormResponsePayload,
  type BridgeInboundPayload,
} from '@agent-xmpp/protocol';
import {
  DISCO_INFO_NS,
  DISCO_ITEMS_NS,
  EmbeddedXmppGateway,
  buildHash,
  buildTaskCancellation,
  buildTaskInput,
  buildTaskResultRequest,
  buildTaskStateRequest,
  parseTaskActionResult,
  parseTaskEvent,
  parseTaskResult,
  parseTaskStateResult,
  toolsNode,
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
        outputSchema: {
          type: 'object',
          properties: { echo: { type: 'string' } },
          required: ['echo'],
          additionalProperties: false,
        },
        [AGENT_API_NS]: {
          supportsProgress: true,
          supportsCancellation: true,
          supportsInput: true,
        },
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
  const runtime = new IntegrationAgentRuntime([endpointJid], 'tenant-a');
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
    resource: 'laptop',
  });
  let remoteStarted = false;
  let recovery: XmppSession | null = null;
  let mallory: XmppSession | null = null;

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

    const endpointInfo = await expectResponse(
      remote,
      xml(
        'iq',
        { type: 'get', id: 'federated-endpoint-info', to: endpointJid },
        xml('query', { xmlns: DISCO_INFO_NS }),
      ),
      (stanza) => stanza.attrs.type === 'result',
    );
    assert.equal(endpointInfo.getChild('query', DISCO_INFO_NS)?.getChild('identity')?.attrs.type, 'agent-endpoint');
    assert.ok(endpointInfo.toString().includes(registered.manifestHash));

    const manifestResponse = await expectResponse(
      remote,
      xml(
        'iq',
        { type: 'get', id: 'federated-manifest', to: endpointJid },
        xml('manifest-request', { xmlns: AGENT_API_NS, version: registered.manifest.agent.version }),
      ),
      (stanza) => stanza.attrs.type === 'result',
    );
    const wireManifest = manifestResponse.getChild('manifest', AGENT_API_NS);
    assert.equal(wireManifest?.attrs.version, registered.manifest.agent.version);
    assert.equal(wireManifest?.getChildText('hash'), registered.manifestHash);
    assert.deepEqual(JSON.parse(wireManifest?.getChildText('json') ?? '{}'), manifest(endpointJid));

    const toolsResponse = await expectResponse(
      remote,
      xml(
        'iq',
        { type: 'get', id: 'federated-tools', to: endpointJid },
        xml('query', { xmlns: DISCO_ITEMS_NS, node: toolsNode(registered.manifest.agent.version) }),
      ),
      (stanza) => stanza.attrs.type === 'result',
    );
    const toolNode = toolsResponse.getChild('query', DISCO_ITEMS_NS)?.getChild('item')?.attrs.node;
    assert.ok(toolNode);
    const toolInfo = await expectResponse(
      remote,
      xml(
        'iq',
        { type: 'get', id: 'federated-tool-info', to: endpointJid },
        xml('query', { xmlns: DISCO_INFO_NS, node: toolNode }),
      ),
      (stanza) => stanza.attrs.type === 'result',
    );
    assert.ok(toolInfo.toString().includes(AGENT_TOOL_NS));
    assert.ok(toolInfo.toString().includes(registered.tools[0].inputSchemaHash));
    assert.ok(toolInfo.toString().includes(registered.tools[0].outputSchemaHash!));

    const schemaRequest = (id: string, direction: 'input' | 'output') =>
      xml(
        'iq',
        { type: 'get', id, to: endpointJid },
        xml(
          'schema-request',
          {
            xmlns: AGENT_API_NS,
            version: registered.manifest.agent.version,
            tool: 'echo',
            direction,
          },
          buildHash(registered.manifestHash),
        ),
      );
    for (const direction of ['input', 'output'] as const) {
      const schemaResponse = await expectResponse(
        remote,
        schemaRequest(`federated-schema-${direction}`, direction),
        (stanza) => stanza.attrs.type === 'result',
      );
      const schema = schemaResponse.getChild('schema', AGENT_API_NS);
      assert.equal(
        schema?.getChild('schema-hash')?.getChildText('hash'),
        direction === 'input' ? registered.tools[0].inputSchemaHash : registered.tools[0].outputSchemaHash,
      );
      assert.equal(JSON.parse(schema?.getChildText('json') ?? '{}').type, 'object');
    }
    for (const [id, type, attrs] of [
      ['federated-schema-missing-version', 'get', { tool: 'echo', direction: 'input' }],
      [
        'federated-schema-wrong-type',
        'set',
        { version: registered.manifest.agent.version, tool: 'echo', direction: 'input' },
      ],
    ] as const) {
      const response = await expectResponse(
        remote,
        xml(
          'iq',
          { type, id, to: endpointJid },
          xml('schema-request', { xmlns: AGENT_API_NS, ...attrs }, buildHash(registered.manifestHash)),
        ),
        (stanza) =>
          stanza.attrs.type === 'error' &&
          Boolean(stanza.getChild('error')?.getChild('bad-request', 'urn:ietf:params:xml:ns:xmpp-stanzas')),
      );
      assert.equal(response.attrs.type, 'error');
    }
    console.log('  ✓ retrieved endpoint, immutable manifest, tool information, and pinned schemas over S2S');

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
    await expectResponse(
      remote,
      schemaRequest('federated-invocation-only-schema-hidden', 'input'),
      (stanza) => !!stanza.getChild('error')?.getChild('item-not-found', STANZA_ERROR_NS),
    );
    console.log('  ✓ kept directory and schema metadata hidden under an invocation-only grant');

    const accepted = await expectResponse(
      remote,
      invocationRequest('federated-invoke-accepted', 'request-federated-allowed'),
      (stanza) => !!stanza.getChild('accepted', AGENT_TASK_NS),
    );
    const acceptedElement = accepted.getChild('accepted', AGENT_TASK_NS);
    assert.equal(acceptedElement?.attrs.revision, '0');
    const taskId = String(acceptedElement?.attrs['task-id']);
    assert.match(taskId, /^task-/);
    assert.equal(store.dueDispatches().length, 1);
    console.log('  ✓ admitted invocation under an independent invocation-only grant');

    const janeBareJid = `jane@${stack.remoteDomain}`;
    const invocationTask: AgentTaskRecord = {
      taskId: 'caller-federated-abcdefghijkl',
      requestId: 'request-federated-allowed',
      callerJid: janeBareJid,
      notificationJid: `${janeBareJid}/laptop`,
      targetJid: endpointJid,
      tenantId: 'tenant-a',
      tool: 'echo',
      apiVersion: registered.manifest.agent.version,
      manifestHash: registered.manifestHash,
      arguments: { text: 'federated' },
      state: 'accepted',
      revision: 0,
      fingerprint: 'federated-integration-fingerprint',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      retainUntil: String(acceptedElement?.attrs['retain-until']),
    };
    await service.dispatchOutbox();
    const modelTask = runtime.dispatches.at(-1)?.payload.task as AgentTaskRecord;
    assert.equal(modelTask.apiVersion, registered.manifest.agent.version);
    const runningEvent = runtime.events.at(-1)?.event;
    assert.equal(runningEvent?.revision, 1);
    assert.equal(runningEvent?.type, 'status');
    const runningNotification = remote.waitForStanza((stanza) => {
      const event = parseTaskEvent(stanza);
      return event?.taskId === taskId && event.revision === 1;
    });
    await gateway.deliverTaskEvent({
      ...runningEvent!,
      from: endpointJid,
      to: janeBareJid,
    });
    const parsedRunning = parseTaskEvent(await runningNotification);
    assert.equal(parsedRunning?.type, 'status');
    assert.equal(parsedRunning?.payload.state, 'running');
    console.log('  ✓ delivered a revisioned running notification across the federated route');

    await service.handle(
      {
        requestId: 'federated-input-request-abcdef',
        action: 'task.request_input',
        payload: {
          taskId: modelTask.taskId,
          question: 'What should be echoed?',
          inputSchema: {
            type: 'object',
            properties: { answer: { type: 'string' } },
            required: ['answer'],
            additionalProperties: false,
          },
        },
      },
      { ownerId: endpointJid, contextId: taskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true, JSON.stringify(runtime.responses.at(-1)?.response));

    // Deliberately drop the input_required event, disconnect the invoking
    // resource, and recover the complete pending request from another resource.
    await remote.stop();
    remoteStarted = false;
    recovery = new XmppSession({
      service: stack.remoteXmppService,
      domain: stack.remoteDomain,
      username: 'jane',
      password: 'secret',
      resource: 'phone',
    });
    await recovery.start();

    getDb()
      .prepare(
        `UPDATE xmpp_agent_access_rules SET visibility = 1, invocation = 0
         WHERE subject_kind = 'domain' AND subject = ?`,
      )
      .run(stack.remoteDomain);
    await expectResponse(
      recovery,
      invocationRequest('federated-revoked-invoke', 'request-federated-revoked'),
      (stanza) => !!stanza.getChild('error')?.getChild('item-not-found', STANZA_ERROR_NS),
    );

    const pendingStateRequest = buildTaskStateRequest(invocationTask, taskId);
    pendingStateRequest.attrs.id = 'federated-pending-state';
    const pendingState = parseTaskStateResult(
      await expectResponse(recovery, pendingStateRequest, (stanza) => stanza.attrs.type === 'result'),
    );
    assert.equal(pendingState?.state, 'input_required');
    assert.equal(pendingState?.revision, 2);
    assert.equal(pendingState?.pendingInput?.question, 'What should be echoed?');
    const inputRequestId = String(pendingState?.pendingInput?.requestId);
    console.log('  ✓ recovered a deliberately lost input event from another resource of the caller bare JID');

    mallory = new XmppSession({
      service: stack.remoteXmppService,
      domain: stack.remoteDomain,
      username: 'mallory',
      password: 'secret',
      resource: 'observer',
    });
    await mallory.start();
    const malloryTask = {
      ...invocationTask,
      callerJid: `mallory@${stack.remoteDomain}`,
      notificationJid: `mallory@${stack.remoteDomain}/observer`,
    };
    const unauthorizedState = buildTaskStateRequest(malloryTask, taskId);
    unauthorizedState.attrs.id = 'federated-visibility-only-task-hidden';
    await expectResponse(
      mallory,
      unauthorizedState,
      (stanza) => !!stanza.getChild('error')?.getChild('item-not-found', STANZA_ERROR_NS),
    );
    console.log('  ✓ denied a visibility-only principal control of another caller’s retained task');

    const input = buildTaskInput(invocationTask, taskId, inputRequestId, 2, { answer: 'continue' });
    input.attrs.id = 'federated-input';
    assert.deepEqual(
      parseTaskActionResult(
        await expectResponse(recovery, input, (stanza) => stanza.attrs.type === 'result'),
        'input-accepted',
      ),
      { taskId, revision: 3 },
    );

    const cancellation = buildTaskCancellation(invocationTask, taskId, 3, 'caller no longer needs the result');
    cancellation.attrs.id = 'federated-cancel';
    assert.deepEqual(
      parseTaskActionResult(
        await expectResponse(recovery, cancellation, (stanza) => stanza.attrs.type === 'result'),
        'cancel-accepted',
      ),
      { taskId, revision: 4 },
    );
    console.log('  ✓ retained input and cancellation control for the admitted caller after invocation revocation');

    await service.handle(
      {
        requestId: 'federated-complete-abcdefgh',
        action: 'task.complete',
        payload: {
          taskId: modelTask.taskId,
          result: {
            content: [{ type: 'text', text: 'federated' }],
            structuredContent: { echo: 'federated' },
            isError: false,
          },
        },
      },
      { ownerId: endpointJid, contextId: taskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true);
    const completedEvent = runtime.events.at(-1)?.event;
    assert.equal(completedEvent?.type, 'completed');
    assert.equal(completedEvent?.revision, 5);
    const completedNotification = recovery.waitForStanza((stanza) => {
      const event = parseTaskEvent(stanza);
      return event?.taskId === taskId && event.revision === 5;
    });
    await gateway.deliverTaskEvent({
      ...completedEvent!,
      from: endpointJid,
      to: janeBareJid,
    });
    const parsedCompleted = parseTaskEvent(await completedNotification);
    assert.deepEqual((parsedCompleted?.payload.result as { structuredContent?: unknown }).structuredContent, {
      echo: 'federated',
    });
    console.log('  ✓ delivered the revisioned completed event after advisory cancellation');

    const terminalStateRequest = buildTaskStateRequest(invocationTask, taskId);
    terminalStateRequest.attrs.id = 'federated-terminal-state';
    const terminalState = parseTaskStateResult(
      await expectResponse(recovery, terminalStateRequest, (stanza) => stanza.attrs.type === 'result'),
    );
    assert.equal(terminalState?.state, 'completed');
    assert.equal(terminalState?.revision, 5);
    assert.equal(terminalState?.apiVersion, registered.manifest.agent.version);
    assert.equal(terminalState?.manifestHash, registered.manifestHash);
    assert.equal(terminalState?.resultAvailable, true);

    const resultRequest = buildTaskResultRequest(invocationTask, taskId);
    resultRequest.attrs.id = 'federated-result';
    const result = parseTaskResult(
      await expectResponse(recovery, resultRequest, (stanza) => stanza.attrs.type === 'result'),
    );
    assert.equal(result?.state, 'completed');
    assert.equal(result?.revision, 5);
    assert.deepEqual(result?.result?.structuredContent, { echo: 'federated' });
    console.log('  ✓ recovered pinned terminal state and retained result after notification loss and revocation');

    console.log('\n  PASS 13 federated integration checkpoints passed\n');
  } finally {
    if (remoteStarted) await remote.stop().catch(() => undefined);
    await recovery?.stop().catch(() => undefined);
    await mallory?.stop().catch(() => undefined);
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
