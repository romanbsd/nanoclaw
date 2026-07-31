#!/usr/bin/env tsx
import assert from 'node:assert/strict';

import {
  AGENT_API_NS,
  AGENT_DIRECTORY_NS,
  AGENT_TASK_NS,
  AGENT_TOOL_NS,
  type AgentApiManifest,
  type AgentTaskRecord,
  type BridgeFormResponsePayload,
  type BridgeInboundPayload,
} from '@agent-xmpp/protocol';
import {
  EmbeddedXmppGateway,
  DISCO_INFO_NS,
  DISCO_ITEMS_NS,
  IqResponseError,
  PING_NS,
  SEARCH_NS,
  VCARD_TEMP_NS,
  buildTaskCancellation,
  buildTaskInput,
  buildTaskInvocation,
  buildTaskResultRequest,
  buildTaskStateRequest,
  virtualAgentPresenceJid,
  parseTaskResult,
  parseTaskActionResult,
  parseTaskStateResult,
  toolFromNode,
  parseTaskEvent,
  toolsNode,
  type ParsedTaskInvocation,
  type TaskWireEvent,
  type GatewayRuntimeMailbox,
} from '@agent-xmpp/gateway';
import { xml, type Element } from '@xmpp/xml';

import { closeDb, getDb, initTestDb, runMigrations } from '../../../src/db/index.js';
import { closeSchemaWorkers, type GatewayAuthorization, XmppAgentGatewayService } from '@agent-xmpp/core';
import { XmppAgentGatewayStore } from '../../../src/modules/xmpp-agent-gateway/store.js';
import { createXmppAgentIqHandler } from '../../../src/channels/xmpp-agent-iq.js';
import {
  runOpenfireBootstrap,
  startOpenfireOnly,
  startOpenfireService,
  stopOpenfireOnly,
  stopOpenfireService,
} from './e2e-stack.js';
import { IntegrationAgentRuntime } from './integration-agent-runtime.js';
import { XmppSession } from './xmpp-session.js';

const RECEIPTS_NS = 'urn:xmpp:receipts';
const STANZA_ERROR_NS = 'urn:ietf:params:xml:ns:xmpp-stanzas';

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
const color = (code: number, value: string): string => (USE_COLOR ? `\u001b[${code}m${value}\u001b[0m` : value);
const bold = (value: string): string => color(1, value);
const dim = (value: string): string => color(2, value);
const green = (value: string): string => color(32, value);
const red = (value: string): string => color(31, value);
const cyan = (value: string): string => color(36, value);

function formatDuration(durationMs: number): string {
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

class E2eReporter {
  private readonly startedAt = performance.now();
  private current: { label: string; startedAt: number } | null = null;
  private passed = 0;
  private terminal = false;

  constructor(private readonly title: string) {
    console.log(`\n${bold(cyan(`◆ ${title}`))}\n`);
  }

  start(label: string): void {
    assert.equal(this.current, null, 'the previous e2e check must finish before the next one starts');
    this.current = { label, startedAt: performance.now() };
    console.log(`${cyan('  ◇')} ${label}`);
  }

  startIfIdle(label: string): boolean {
    if (this.current) return false;
    this.start(label);
    return true;
  }

  pass(): void {
    assert.ok(this.current, 'an e2e check must be started before it can pass');
    const duration = formatDuration(performance.now() - this.current.startedAt);
    console.log(`${green('  ✓')} ${this.current.label} ${dim(`(${duration})`)}`);
    this.current = null;
    this.passed += 1;
  }

  finish(): void {
    assert.equal(this.current, null, 'all e2e checks must finish before the suite can pass');
    this.terminal = true;
    const duration = formatDuration(performance.now() - this.startedAt);
    console.log(`\n${green(bold('  PASS'))} ${this.passed} checks passed ${dim(`in ${duration}`)}\n`);
  }

  fail(error: unknown): void {
    if (this.terminal) return;
    this.terminal = true;
    if (this.current) console.error(`${red('  ✗')} ${this.current.label}`);
    const duration = formatDuration(performance.now() - this.startedAt);
    console.error(`\n${red(bold('  FAIL'))} ${this.passed} checks passed ${dim(`in ${duration}`)}`);
    console.error(dim('  ────────────────────────────────────────────────'));
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    console.error();
  }
}

const reporter = new E2eReporter('Embedded XMPP gateway · end-to-end');
process.once('uncaughtExceptionMonitor', (error) => reporter.fail(error));

class MailboxSpy implements GatewayRuntimeMailbox {
  readonly inbound: BridgeInboundPayload[] = [];
  readonly forms: BridgeFormResponsePayload[] = [];
  readonly taskInvocations: ParsedTaskInvocation[] = [];
  readonly taskEvents: TaskWireEvent[] = [];
  private waiters: Array<() => void> = [];

  async deliverInbound(payload: BridgeInboundPayload): Promise<void> {
    this.inbound.push(payload);
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  async deliverFormResponse(payload: BridgeFormResponsePayload): Promise<void> {
    this.forms.push(payload);
  }

  async deliverTaskInvocation(task: ParsedTaskInvocation): Promise<void> {
    this.taskInvocations.push(task);
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  async deliverTaskEvent(event: TaskWireEvent): Promise<void> {
    this.taskEvents.push(event);
    this.waiters.splice(0).forEach((resolve) => resolve());
  }

  async waitForInbound(count: number, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inbound.length < count) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timeout waiting for ${count} mailbox messages`);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${count} mailbox messages`)), remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitForTaskInvocation(timeoutMs = 15_000): Promise<ParsedTaskInvocation> {
    const deadline = Date.now() + timeoutMs;
    while (!this.taskInvocations[0]) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('timeout waiting for task invocation');
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for task invocation')), remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.taskInvocations[0];
  }
}

function manifest(jid: string, name: string): AgentApiManifest {
  return {
    manifestSpecVersion: '0',
    agent: { jid, name, title: name, description: `${name} integration agent`, version: '1.0.0' },
    tools: [
      {
        name: 'echo',
        title: 'Echo',
        description: 'Echo input',
        inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
        outputSchema: { type: 'object', required: ['echo'], properties: { echo: { type: 'string' } } },
        annotations: { readOnlyHint: true, idempotentHint: true },
        [AGENT_API_NS]: {
          supportsProgress: true,
          supportsCancellation: true,
          supportsInput: true,
        },
      },
    ],
  };
}

function lifecycleManifest(jid: string, version: string, generation: 'a' | 'b'): AgentApiManifest {
  const value = manifest(jid, 'lifecycle');
  value.agent.version = version;
  value.tools[0] = {
    ...value.tools[0],
    name: `echo-${generation}`,
    title: `Echo ${generation.toUpperCase()}`,
    inputSchema: {
      type: 'object',
      required: ['text', 'generation'],
      properties: {
        text: { type: 'string' },
        generation: { const: generation },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['echo', 'generation'],
      properties: {
        echo: { type: 'string' },
        generation: { const: generation },
      },
    },
  };
  return value;
}

function child(stanza: Element, name: string, xmlns: string): Element | undefined {
  return stanza.getChild(name, xmlns) ?? undefined;
}

async function exchangeIq(
  session: XmppSession,
  stanza: Element,
  type: 'result' | 'error' = 'result',
): Promise<Element> {
  const responses = session.collectStanzas(
    (candidate) => candidate.is('iq') && candidate.attrs.id === stanza.attrs.id,
    750,
  );
  await session.send(stanza);
  const received = await responses;
  const match = received.find((candidate) => candidate.attrs.type === type);
  assert.ok(match, received.map((candidate) => candidate.toString()).join('\n'));
  return match;
}

async function exchangeIqError(
  session: XmppSession,
  stanza: Element,
  condition: string,
  xmlns = STANZA_ERROR_NS,
): Promise<Element> {
  const responses = session.collectStanzas(
    (candidate) => candidate.is('iq') && candidate.attrs.id === stanza.attrs.id && candidate.attrs.type === 'error',
    750,
  );
  await session.send(stanza);
  const received = await responses;
  const match = received.find((candidate) => candidate.getChild('error')?.getChild(condition, xmlns));
  assert.ok(match, received.map((candidate) => candidate.toString()).join('\n'));
  return match;
}

async function waitForCondition(label: string, predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function main(): Promise<void> {
  reporter.start('Prepare the Openfire test stack');
  initTestDb();
  runMigrations(getDb());
  const config = await startOpenfireOnly();
  const componentJid = config.gatewayJid;
  const lifecycleJid = `lifecycle@${componentJid}`;
  let store = new XmppAgentGatewayStore();
  const registeredAgents = [
    store.registerManifest(manifest(`alpha@${componentJid}`, 'alpha'), 'integration-tenant'),
    store.registerManifest(manifest(`beta@${componentJid}`, 'beta'), 'integration-tenant'),
  ];
  const agents = registeredAgents.map((agent) =>
    store.activateManifest(agent.manifest.agent.jid, agent.manifest.agent.version, agent.manifestHash),
  );
  const mailbox = new MailboxSpy();
  const policy: GatewayAuthorization = {
    principal(sender) {
      const fullJid = String(sender);
      const bareJid = fullJid.split('/')[0]!;
      const integrationCaller = bareJid.startsWith('peer-agent@') || bareJid.startsWith('john@');
      return {
        bareJid,
        fullJid,
        tenantId: integrationCaller ? 'integration-tenant' : 'default',
        locality: 'local',
        known: true,
      };
    },
    maySee: (principal, tenant) => principal.tenantId === tenant,
    mayInvoke: (principal, tenant) => principal.tenantId === tenant,
    mayReadPublicProfile: (principal) => principal.locality === 'local',
    maySelfRegister: (principal, jid) => principal.bareJid === jid,
    mayAdmin: (principal) => principal.bareJid === `peer-agent@${config.xmppDomain}`,
    mayRunTool: () => true,
  };
  const runtime = new IntegrationAgentRuntime(
    [...agents.map((agent) => agent.manifest.agent.jid), lifecycleJid],
    'integration-tenant',
  );
  const createService = () =>
    new XmppAgentGatewayService({
      repository: store,
      runtime,
      authorization: policy,
    });
  let service = createService();
  const createIqHandler = () =>
    createXmppAgentIqHandler({
      componentJid,
      policy,
      store,
      service,
    });
  let iqHandler = createIqHandler();
  const gatewayConfig = {
    gatewayId: 'integration',
    componentJid,
    agentDomain: componentJid,
    serverDomain: config.xmppDomain,
    componentService: `xmpp://127.0.0.1:${config.componentPort}`,
    componentSecret: 'component-secret',
    defaultAgentJid: agents[0].manifest.agent.jid,
    receiptTimeoutMs: 250,
    receiptMaxResends: 1,
    receiptSweepMs: 50,
    reconnectInitialMs: 100,
    reconnectMaxMs: 1_000,
    pingIntervalMs: 1_000,
    pingTimeoutMs: 500,
    pingFailureThreshold: 2,
  };
  const resolveVirtualAgent = (jid: string) => {
    const agent = store.getAgent(jid);
    return agent
      ? { jid: agent.manifest.agent.jid, name: agent.manifest.agent.title ?? agent.manifest.agent.name }
      : null;
  };
  const createGateway = () =>
    new EmbeddedXmppGateway(gatewayConfig, mailbox, {
      onIqGet: iqHandler,
      resolveVirtualAgent,
      presenceStore: store,
    });
  let gateway = createGateway();
  const restartGatewayProcess = async (): Promise<void> => {
    await gateway.stop();
    store = new XmppAgentGatewayStore();
    service = createService();
    iqHandler = createIqHandler();
    gateway = createGateway();
    await gateway.start();
  };
  const user = new XmppSession({
    service: config.xmppService,
    domain: config.xmppDomain,
    username: 'john',
    password: 'secret',
    autoReceipts: true,
  });
  let userStarted = false;
  let peer: XmppSession | null = null;
  reporter.pass();

  try {
    reporter.start('Connect the gateway and XMPP peers');
    await gateway.start();
    await user.start();
    userStarted = true;

    process.env.XMPP_PINGER_USER = 'peer-agent';
    process.env.XMPP_PINGER_PASS = 'peer-secret';
    await runOpenfireBootstrap(config);
    peer = new XmppSession({
      service: config.xmppService,
      domain: config.xmppDomain,
      username: 'peer-agent',
      password: 'peer-secret',
      autoReceipts: true,
    });
    await peer.start();
    reporter.pass();

    reporter.start('Correlate outbound IQ results and errors');
    const peerJid = `peer-agent@${config.xmppDomain}`;
    const outboundPing = xml(
      'iq',
      { type: 'get', from: agents[0].manifest.agent.jid, to: peerJid },
      xml('ping', { xmlns: PING_NS }),
    );
    const outboundPingResult = await gateway.requestIq(outboundPing, { timeoutMs: 5_000 });
    assert.equal(outboundPingResult.attrs.type, 'result');
    assert.equal(outboundPingResult.attrs.id, outboundPing.attrs.id);
    assert.equal(String(outboundPingResult.attrs.from).split('/')[0], peerJid);
    assert.equal(mailbox.inbound.length, 0, 'correlated outbound IQ results must not enter the agent mailbox');

    const unsupportedIq = xml(
      'iq',
      { type: 'get', from: agents[0].manifest.agent.jid, to: peerJid },
      xml('query', { xmlns: 'urn:agent-xmpp:test:unsupported' }),
    );
    await assert.rejects(gateway.requestIq(unsupportedIq, { timeoutMs: 5_000 }), (error: unknown) => {
      assert.ok(error instanceof IqResponseError);
      assert.equal(error.response.attrs.id, unsupportedIq.attrs.id);
      assert.ok(error.response.getChild('error')?.getChild('service-unavailable', STANZA_ERROR_NS));
      return true;
    });
    assert.equal(mailbox.inbound.length, 0, 'correlated outbound IQ errors must not enter the agent mailbox');
    reporter.pass();

    reporter.start('Answer gateway and agent ping requests');
    for (const to of [componentJid, agents[0].manifest.agent.jid, agents[1].manifest.agent.jid]) {
      const id = `ping-${to}-${Date.now()}`;
      const response = user.waitForStanza(
        (stanza) => stanza.is('iq') && stanza.attrs.type === 'result' && stanza.attrs.id === id,
      );
      await user.send(xml('iq', { type: 'get', id, to }, xml('ping', { xmlns: PING_NS })));
      assert.equal((await response).attrs.from, to);
    }
    reporter.pass();

    reporter.start('Publish presence across client reconnects');
    // Normalize persisted roster state first. On a retained Openfire stack an
    // already-approved subscription may cause the server to suppress a second
    // subscribe stanza, which would make this check depend on test history.
    const unsubscribed = user.waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.from === agents[0].manifest.agent.jid &&
        stanza.attrs.type === 'unsubscribed',
    );
    await user.unsubscribe(agents[0].manifest.agent.jid);
    await unsubscribed;
    const subscribed = user.waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.from === agents[0].manifest.agent.jid &&
        stanza.attrs.type === 'subscribed',
    );
    const presence = user.waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.from === virtualAgentPresenceJid(agents[0].manifest.agent) &&
        !stanza.attrs.type,
    );
    await user.subscribe(agents[0].manifest.agent.jid);
    await subscribed;
    assert.equal((await presence).getChildText('show'), 'chat');

    const reconnectingUser = new XmppSession({
      service: config.xmppService,
      domain: config.xmppDomain,
      username: 'john',
      password: 'secret',
    });
    const presenceAfterReconnect = reconnectingUser.waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.from === virtualAgentPresenceJid(agents[0].manifest.agent) &&
        !stanza.attrs.type,
    );
    await reconnectingUser.start();
    assert.equal((await presenceAfterReconnect).getChildText('show'), 'chat');
    await reconnectingUser.stop();

    const presenceAfterGatewayRestart = user.waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.from === virtualAgentPresenceJid(agents[0].manifest.agent) &&
        !stanza.attrs.type,
    );
    await gateway.stop();
    gateway = createGateway();
    await gateway.start();
    assert.equal((await presenceAfterGatewayRestart).getChildText('show'), 'chat');
    reporter.pass();

    reporter.start('Serve agent vCards');
    const vcardId = `vcard-${Date.now()}`;
    const vcardResponses = user.collectStanzas((stanza) => stanza.is('iq') && stanza.attrs.id === vcardId, 500);
    await user.send(
      xml('iq', { type: 'get', id: vcardId, to: agents[0].manifest.agent.jid }, xml('vCard', { xmlns: VCARD_TEMP_NS })),
    );
    const cardStanza = (await vcardResponses).find((stanza) => stanza.attrs.type === 'result');
    assert.ok(cardStanza, 'gateway vCard result was not delivered');
    const card = child(cardStanza, 'vCard', VCARD_TEMP_NS);
    assert.equal(card?.getChildText('FN'), agents[0].manifest.agent.title);
    assert.equal(card?.getChildText('JABBERID'), agents[0].manifest.agent.jid);
    reporter.pass();

    reporter.start('Route human messages to the correct agent mailbox');
    await user.sendChat(agents[0].manifest.agent.jid, 'for alpha', 'alpha-message');
    await user.sendChat(agents[1].manifest.agent.jid, 'for beta', 'beta-message');
    await mailbox.waitForInbound(2);
    assert.deepEqual(
      mailbox.inbound.map((message) => [message.agentJid, message.envelope.message.body]),
      [
        [agents[0].manifest.agent.jid, 'for alpha'],
        [agents[1].manifest.agent.jid, 'for beta'],
      ],
    );
    assert.match(mailbox.inbound[0].replyTo ?? '', /^john@example\.org\/.+/);
    reporter.pass();

    reporter.start('Handle delivery receipts and gateway restarts');
    const receiptRequestId = `receipt-request-${Date.now()}`;
    const inboundReceipt = user.waitForStanza(
      (stanza) => stanza.is('message') && stanza.getChild('received', RECEIPTS_NS)?.attrs.id === receiptRequestId,
    );
    await user.send(
      xml(
        'message',
        { type: 'chat', to: agents[0].manifest.agent.jid, id: receiptRequestId },
        xml('body', {}, 'receipt-requested inbound'),
        xml('request', { xmlns: RECEIPTS_NS }),
      ),
    );
    await mailbox.waitForInbound(3);
    assert.equal((await inboundReceipt).attrs.from, agents[0].manifest.agent.jid);

    const resourceReplies = user.collectStanzas(
      (stanza) => stanza.is('message') && stanza.getChildText('body') === 'resource-specific reply',
      650,
    );
    await gateway.deliver({
      from: agents[0].manifest.agent.jid,
      to: mailbox.inbound[0].replyTo!,
      content: 'resource-specific reply',
    });
    const deliveredResourceReplies = await resourceReplies;
    assert.equal(deliveredResourceReplies.length, 1, 'a fast delivery receipt must prevent retries');
    assert.equal(deliveredResourceReplies[0].attrs.to, mailbox.inbound[0].replyTo);
    assert.ok(deliveredResourceReplies[0].getChild('request', RECEIPTS_NS));

    user.setAutoReceipts(false);
    const restartBody = `receipt restart ${Date.now()}`;
    const restartDeliveries = user.collectStanzas(
      (stanza) => stanza.is('message') && stanza.getChildText('body') === restartBody,
      650,
    );
    const firstRestartDelivery = user.waitForBody(restartBody);
    await gateway.deliver({
      from: agents[0].manifest.agent.jid,
      to: mailbox.inbound[0].replyTo!,
      content: restartBody,
    });
    await firstRestartDelivery;
    await gateway.stop();
    await gateway.start();
    assert.equal((await restartDeliveries).length, 1, 'gateway restart must clear prior-session receipt state');
    user.setAutoReceipts(true);
    reporter.pass();

    reporter.start('Route messages between agents');
    await gateway.deliver({
      from: agents[0].manifest.agent.jid,
      to: agents[1].manifest.agent.jid,
      content: 'alpha to beta',
    });
    await mailbox.waitForInbound(4);
    assert.equal(mailbox.inbound[3].agentJid, agents[1].manifest.agent.jid);
    assert.equal(mailbox.inbound[3].platformId, agents[0].manifest.agent.jid);
    assert.equal(mailbox.inbound[3].envelope.message.body, 'alpha to beta');
    reporter.pass();

    reporter.start(
      'Replay durable admission after a dropped acceptance · Covers: TASK-010, TASK-014, TASK-017, E2E-002',
    );
    const peerBareJid = `peer-agent@${config.xmppDomain}`;
    const invocationTask: AgentTaskRecord = {
      taskId: 'caller-mirror-abcdefghijkl',
      requestId: 'request-remote-abcdefgh',
      callerJid: peerBareJid,
      notificationJid: peerBareJid,
      targetJid: agents[1].manifest.agent.jid,
      tenantId: 'integration-tenant',
      tool: 'echo',
      apiVersion: agents[1].manifest.agent.version,
      manifestHash: agents[1].manifestHash,
      arguments: { text: 'remote task' },
      state: 'accepted',
      revision: 0,
      fingerprint: 'integration-fingerprint',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const invocation = buildTaskInvocation(invocationTask);
    const droppedAcceptance = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === invocation.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(invocation);
    const droppedTaskId = String(child(await droppedAcceptance, 'accepted', AGENT_TASK_NS)?.attrs['task-id']);
    await gateway.stop();
    await gateway.start();

    const replayAcceptance = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === invocation.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(invocation);
    const accepted = child(await replayAcceptance, 'accepted', AGENT_TASK_NS);
    assert.equal(accepted?.attrs['request-id'], invocationTask.requestId);
    assert.equal(accepted?.attrs.revision, '0');
    const acceptedTaskId = String(accepted?.attrs['task-id']);
    assert.equal(acceptedTaskId, droppedTaskId);
    await service.dispatchOutbox();
    assert.equal(runtime.dispatches.length, 1);
    assert.equal(runtime.dispatches[0]?.task.taskId, acceptedTaskId);
    assert.equal(runtime.dispatches[0]?.command, 'task_invoke');
    assert.deepEqual(runtime.dispatches[0]?.payload.arguments, invocationTask.arguments);
    assert.deepEqual(
      (runtime.dispatches[0]?.payload.operation as { outputSchema?: unknown }).outputSchema,
      agents[1].tools[0].outputSchema,
    );
    reporter.pass();

    reporter.start('Recover running state from another caller resource · Covers: REC-001, REC-005, REC-009, E2E-006');
    await peer.stop();
    peer = new XmppSession({
      service: config.xmppService,
      domain: config.xmppDomain,
      username: 'peer-agent',
      password: 'peer-secret',
      resource: `recovery-${Date.now()}`,
    });
    await peer.start();

    const stateRequest = buildTaskStateRequest(invocationTask, acceptedTaskId);
    const stateResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === stateRequest.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(stateRequest);
    const runningState = parseTaskStateResult(await stateResponse);
    assert.equal(runningState?.taskId, acceptedTaskId);
    assert.equal(runningState?.endpoint, agents[1].manifest.agent.jid);
    assert.equal(runningState?.apiVersion, agents[1].manifest.agent.version);
    assert.equal(runningState?.manifestHash, agents[1].manifestHash);
    assert.equal(runningState?.state, 'running');
    assert.equal(runningState?.resultAvailable, false);

    const earlyResultRequest = buildTaskResultRequest(invocationTask, acceptedTaskId);
    const earlyResultErrors = peer.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === earlyResultRequest.attrs.id && stanza.attrs.type === 'error',
      500,
    );
    await peer.send(earlyResultRequest);
    const earlyResultErrorStanza = (await earlyResultErrors).find((stanza) =>
      stanza.getChild('error')?.getChild('unexpected-request', STANZA_ERROR_NS),
    );
    assert.ok(
      earlyResultErrorStanza,
      'the component response must preserve unexpected-request alongside any Openfire fallback error',
    );

    for (const stanza of [
      xml(
        'iq',
        { type: 'set', id: `invalid-state-${Date.now()}`, to: agents[1].manifest.agent.jid },
        xml('task-state-request', { xmlns: AGENT_TASK_NS, 'task-id': acceptedTaskId }),
      ),
      xml(
        'iq',
        { type: 'set', id: `invalid-cancel-${Date.now()}`, to: agents[1].manifest.agent.jid },
        xml('cancel', {
          xmlns: AGENT_TASK_NS,
          'task-id': acceptedTaskId,
          'expected-revision': '1',
          extra: 'true',
        }),
      ),
      xml(
        'iq',
        { type: 'set', id: `invalid-input-shape-${Date.now()}`, to: agents[1].manifest.agent.jid },
        xml(
          'provide-input',
          {
            xmlns: AGENT_TASK_NS,
            'task-id': acceptedTaskId,
            'request-id': 'input-shape-abcdefghijkl',
            'expected-revision': '1',
          },
          xml('input', { 'media-type': 'application/json' }, '{}'),
          xml('input', { 'media-type': 'application/json' }, '{}'),
        ),
      ),
    ] as const) {
      await exchangeIqError(peer, stanza, 'bad-request');
    }
    reporter.pass();

    reporter.start(
      'Hide unauthorized task recovery like an unknown task · Covers: REC-003, ERR-003, ERR-008, ROUTE-009',
    );
    const unauthorizedRequest = buildTaskStateRequest(invocationTask, acceptedTaskId);
    unauthorizedRequest.attrs.id = `unauthorized-state-${Date.now()}`;
    unauthorizedRequest.attrs.from = `john@${config.xmppDomain}`;
    const unauthorizedResponses = user.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === unauthorizedRequest.attrs.id && stanza.attrs.type === 'error',
      500,
    );
    await user.send(unauthorizedRequest);
    const unauthorizedError = (await unauthorizedResponses)
      .map((stanza) => stanza.getChild('error'))
      .find((error) => error?.getChild('item-not-found', STANZA_ERROR_NS));

    const unknownRequest = buildTaskStateRequest(invocationTask, 'unknown-task-abcdefghijkl');
    unknownRequest.attrs.id = `unknown-state-${Date.now()}`;
    unknownRequest.attrs.from = `john@${config.xmppDomain}`;
    const unknownResponses = user.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === unknownRequest.attrs.id && stanza.attrs.type === 'error',
      500,
    );
    await user.send(unknownRequest);
    const unknownError = (await unknownResponses)
      .map((stanza) => stanza.getChild('error'))
      .find((error) => error?.getChild('item-not-found', STANZA_ERROR_NS));
    assert.ok(unauthorizedError?.getChild('item-not-found', STANZA_ERROR_NS));
    assert.equal(unauthorizedError?.toString(), unknownError?.toString());
    reporter.pass();

    reporter.start(
      'Recover a dropped terminal event and retained result · Covers: REC-007, REC-008, REC-010, REC-011, E2E-004',
    );
    const modelTask = runtime.dispatches[0]?.payload.task as AgentTaskRecord;
    await service.handle(
      {
        requestId: 'complete-remote-abcdefgh',
        action: 'task.complete',
        payload: {
          taskId: modelTask.taskId,
          result: {
            content: [{ type: 'text', text: 'remote task' }],
            structuredContent: { echo: 'remote task' },
            isError: false,
          },
        },
      },
      { ownerId: agents[1].manifest.agent.jid, contextId: acceptedTaskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true);
    assert.equal(runtime.events.at(-1)?.event.type, 'completed');

    const terminalStateRequest = buildTaskStateRequest(invocationTask, acceptedTaskId);
    terminalStateRequest.attrs.id = `terminal-state-${Date.now()}`;
    const terminalStateResponse = peer.waitForStanza(
      (stanza) =>
        stanza.is('iq') && stanza.attrs.id === terminalStateRequest.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(terminalStateRequest);
    const terminalState = parseTaskStateResult(await terminalStateResponse);
    assert.equal(terminalState?.state, 'completed');
    assert.equal(terminalState?.resultAvailable, true);

    const taskResultRequest = buildTaskResultRequest(invocationTask, acceptedTaskId);
    taskResultRequest.attrs.id = `terminal-result-${Date.now()}`;
    const taskResultResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === taskResultRequest.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(taskResultRequest);
    const taskResult = parseTaskResult(await taskResultResponse);
    assert.equal(taskResult?.state, 'completed');
    assert.deepEqual(taskResult?.result?.structuredContent, { echo: 'remote task' });
    assert.deepEqual(taskResult?.result, {
      content: [{ type: 'text', text: 'remote task' }],
      structuredContent: { echo: 'remote task' },
      isError: false,
    });
    reporter.pass();

    reporter.start('Deliver task lifecycle notifications');
    const deliveredTaskResult = peer.waitForStanza((stanza) => parseTaskEvent(stanza)?.taskId === acceptedTaskId);
    await gateway.deliverTaskEvent({
      taskId: acceptedTaskId,
      eventId: 'event-remote-abcdefghijkl',
      revision: taskResult!.revision,
      type: 'completed',
      from: agents[1].manifest.agent.jid,
      to: peerBareJid,
      payload: {
        result: {
          content: [{ type: 'text', text: 'remote task' }],
          structuredContent: { echo: 'remote task' },
          isError: false,
        },
      },
    });
    assert.deepEqual(
      (parseTaskEvent(await deliveredTaskResult)?.payload.result as { structuredContent: unknown }).structuredContent,
      { echo: 'remote task' },
    );
    reporter.pass();

    reporter.start(
      'Recover interactive input and preserve one terminal race winner · Covers: INPUT-001–013, CANCEL-002–006, E2E-007',
    );
    const interactiveInvocation: AgentTaskRecord = {
      ...invocationTask,
      taskId: 'caller-interactive-abcdefgh',
      requestId: 'request-interactive-abcdef',
      arguments: { text: 'interactive task' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const interactiveIq = buildTaskInvocation(interactiveInvocation);
    const interactiveAcceptance = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === interactiveIq.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(interactiveIq);
    const interactiveAccepted = child(await interactiveAcceptance, 'accepted', AGENT_TASK_NS);
    const interactiveTaskId = String(interactiveAccepted?.attrs['task-id']);
    const dispatchCountBeforeInteractive = runtime.dispatches.length;
    await service.dispatchOutbox();
    const interactiveDispatch = runtime.dispatches[dispatchCountBeforeInteractive];
    assert.equal(interactiveDispatch?.task.taskId, interactiveTaskId);
    const interactiveModelTask = interactiveDispatch?.payload.task as AgentTaskRecord;

    await service.handle(
      {
        requestId: 'runtime-input-abcdefghijkl',
        action: 'task.request_input',
        payload: {
          taskId: interactiveModelTask.taskId,
          question: 'What should be echoed?',
          inputSchema: {
            type: 'object',
            required: ['answer'],
            properties: { answer: { type: 'string' } },
            additionalProperties: false,
          },
        },
      },
      { ownerId: agents[1].manifest.agent.jid, contextId: interactiveTaskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true);

    // Deliberately do not deliver the input_required event. The full pending
    // request must still be recoverable from durable task state.
    const pendingStateRequest = buildTaskStateRequest(interactiveInvocation, interactiveTaskId);
    pendingStateRequest.attrs.id = `pending-state-${Date.now()}`;
    const pendingStateResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === pendingStateRequest.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(pendingStateRequest);
    const pendingState = parseTaskStateResult(await pendingStateResponse);
    assert.equal(pendingState?.state, 'input_required');
    assert.equal(pendingState?.revision, 2);
    assert.equal(pendingState?.pendingInput?.question, 'What should be echoed?');
    assert.deepEqual(pendingState?.pendingInput?.inputSchema, {
      type: 'object',
      required: ['answer'],
      properties: { answer: { type: 'string' } },
      additionalProperties: false,
    });
    const inputRequestId = String(pendingState?.pendingInput?.requestId);

    const invalidInput = buildTaskInput(interactiveInvocation, interactiveTaskId, inputRequestId, 2, { answer: 42 });
    invalidInput.attrs.id = `invalid-input-${Date.now()}`;
    const invalidInputResponses = peer.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === invalidInput.attrs.id && stanza.attrs.type === 'error',
      500,
    );
    await peer.send(invalidInput);
    assert.ok(
      (await invalidInputResponses).some((stanza) =>
        stanza.getChild('error')?.getChild('not-acceptable', STANZA_ERROR_NS),
      ),
      'schema-invalid input must return not-acceptable',
    );

    const staleInput = buildTaskInput(interactiveInvocation, interactiveTaskId, inputRequestId, 1, {
      answer: 'continue',
    });
    staleInput.attrs.id = `stale-input-${Date.now()}`;
    const staleInputResponses = peer.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === staleInput.attrs.id && stanza.attrs.type === 'error',
      500,
    );
    await peer.send(staleInput);
    assert.ok(
      (await staleInputResponses).some((stanza) => stanza.getChild('error')?.getChild('conflict', STANZA_ERROR_NS)),
      'stale input must return conflict',
    );

    const validInput = buildTaskInput(interactiveInvocation, interactiveTaskId, inputRequestId, 2, {
      answer: 'continue',
    });
    validInput.attrs.id = `valid-input-${Date.now()}`;
    const validInputResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === validInput.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(validInput);
    assert.deepEqual(parseTaskActionResult(await validInputResponse, 'input-accepted'), {
      taskId: interactiveTaskId,
      revision: 3,
    });
    const inputDispatchCount = runtime.dispatches.length;

    const replayedInput = buildTaskInput(interactiveInvocation, interactiveTaskId, inputRequestId, 2, {
      answer: 'continue',
    });
    replayedInput.attrs.id = `replayed-input-${Date.now()}`;
    const replayedInputResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === replayedInput.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(replayedInput);
    assert.deepEqual(parseTaskActionResult(await replayedInputResponse, 'input-accepted'), {
      taskId: interactiveTaskId,
      revision: 3,
    });
    assert.equal(runtime.dispatches.length, inputDispatchCount, 'accepted input replay must not dispatch twice');

    const cancellation = buildTaskCancellation(interactiveInvocation, interactiveTaskId, 3, 'caller stopped waiting');
    cancellation.attrs.id = `cancel-interactive-${Date.now()}`;
    const cancellationResponse = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === cancellation.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(cancellation);
    assert.deepEqual(parseTaskActionResult(await cancellationResponse, 'cancel-accepted'), {
      taskId: interactiveTaskId,
      revision: 4,
    });
    const cancellationDispatchCount = runtime.dispatches.length;

    // Race an identical lost-result retry against completion. Cancellation is
    // advisory: regardless of ordering, completion is the one terminal commit.
    const replayedCancellation = buildTaskCancellation(
      interactiveInvocation,
      interactiveTaskId,
      3,
      'caller stopped waiting',
    );
    replayedCancellation.attrs.id = `replayed-cancel-${Date.now()}`;
    const replayedCancellationResponse = peer.waitForStanza(
      (stanza) =>
        stanza.is('iq') && stanza.attrs.id === replayedCancellation.attrs.id && stanza.attrs.type === 'result',
    );
    const completion = service.handle(
      {
        requestId: 'complete-interactive-abcde',
        action: 'task.complete',
        payload: {
          taskId: interactiveModelTask.taskId,
          result: {
            content: [{ type: 'text', text: 'interactive task completed' }],
            structuredContent: { echo: 'interactive task completed' },
            isError: false,
          },
        },
      },
      { ownerId: agents[1].manifest.agent.jid, contextId: interactiveTaskId },
    );
    await peer.send(replayedCancellation);
    const [replayedCancellationStanza] = await Promise.all([replayedCancellationResponse, completion]);
    assert.deepEqual(parseTaskActionResult(replayedCancellationStanza, 'cancel-accepted'), {
      taskId: interactiveTaskId,
      revision: 4,
    });
    assert.equal(
      runtime.dispatches.length,
      cancellationDispatchCount,
      'accepted cancellation replay must not dispatch twice',
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true);

    await service.handle(
      {
        requestId: 'late-cancelled-abcdefgh',
        action: 'task.cancelled',
        payload: { taskId: interactiveModelTask.taskId, reason: 'too late' },
      },
      { ownerId: agents[1].manifest.agent.jid, contextId: interactiveTaskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, false);
    assert.equal(runtime.responses.at(-1)?.response.error?.code, 'conflict');

    const interactiveResultRequest = buildTaskResultRequest(interactiveInvocation, interactiveTaskId);
    interactiveResultRequest.attrs.id = `interactive-result-${Date.now()}`;
    const interactiveResultResponse = peer.waitForStanza(
      (stanza) =>
        stanza.is('iq') && stanza.attrs.id === interactiveResultRequest.attrs.id && stanza.attrs.type === 'result',
    );
    await peer.send(interactiveResultRequest);
    const interactiveResult = parseTaskResult(await interactiveResultResponse);
    assert.equal(interactiveResult?.state, 'completed');
    assert.equal(interactiveResult?.revision, 5);
    assert.deepEqual(interactiveResult?.result?.structuredContent, { echo: 'interactive task completed' });
    reporter.pass();

    reporter.start('Deliver agent replies to human users');
    const reply = user.waitForBody('alpha reply');
    await gateway.deliver({
      from: agents[0].manifest.agent.jid,
      to: mailbox.inbound[0].replyTo!,
      content: 'alpha reply',
    });
    assert.equal((await reply).attrs.from, agents[0].manifest.agent.jid);
    reporter.pass();

    reporter.start('Discover the gateway feature set');
    let serverItemJids: Array<string | undefined> = [];
    for (let attempt = 0; attempt < 12 && !serverItemJids.includes(componentJid); attempt += 1) {
      const serverItemsId = `server-items-${Date.now()}-${attempt}`;
      const serverItems = peer.waitForStanza(
        (stanza) => stanza.is('iq') && stanza.attrs.id === serverItemsId && stanza.attrs.type === 'result',
      );
      await peer.send(
        xml('iq', { type: 'get', id: serverItemsId, to: config.xmppDomain }, xml('query', { xmlns: DISCO_ITEMS_NS })),
      );
      serverItemJids =
        child(await serverItems, 'query', DISCO_ITEMS_NS)
          ?.getChildren('item')
          .map((item) => item.attrs.jid) ?? [];
      if (!serverItemJids.includes(componentJid)) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.ok(serverItemJids.includes(componentJid), `server disco items omitted ${componentJid}: ${serverItemJids}`);

    const directoryId = `directory-${Date.now()}`;
    const gatewayInfoId = `gateway-info-${Date.now()}`;
    const gatewayInfoReplies = peer.collectStanzas(
      (stanza) => stanza.is('iq') && stanza.attrs.id === gatewayInfoId,
      250,
    );
    await peer.send(
      xml('iq', { type: 'get', id: gatewayInfoId, to: componentJid }, xml('query', { xmlns: DISCO_INFO_NS })),
    );
    const gatewayInfoMatches = await gatewayInfoReplies;
    assert.equal(
      gatewayInfoMatches.length,
      1,
      `gateway disco#info produced competing replies: ${gatewayInfoMatches.map(String)}`,
    );
    const gatewayInfo = gatewayInfoMatches[0];
    assert.equal(gatewayInfo.attrs.type, 'result');
    const gatewayFeatures =
      child(gatewayInfo, 'query', DISCO_INFO_NS)
        ?.getChildren('feature')
        .map((feature) => feature.attrs.var) ?? [];
    assert.equal(AGENT_API_NS, 'urn:xmpp:agent-api:0');
    assert.ok(gatewayFeatures.includes(AGENT_DIRECTORY_NS));
    assert.ok(gatewayFeatures.includes(`${AGENT_API_NS}#admin`));
    assert.ok(gatewayFeatures.includes(SEARCH_NS));
    assert.ok(!gatewayFeatures.includes('urn:xmpp:chat-markers:0'), 'gateway must not advertise unsupported XEP-0333');
    reporter.pass();

    reporter.start('Search the agent directory');
    const directory = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === directoryId && stanza.attrs.type === 'result',
    );
    await peer.send(
      xml(
        'iq',
        { type: 'get', id: directoryId, to: componentJid },
        xml('query', { xmlns: DISCO_ITEMS_NS, node: AGENT_DIRECTORY_NS }),
      ),
    );
    const items = child(await directory, 'query', DISCO_ITEMS_NS)?.getChildren('item') ?? [];
    assert.deepEqual(
      items.map((item) => item.attrs.jid),
      agents.map((agent) => agent.manifest.agent.jid),
    );
    assert.ok(
      items.every((item) => item.attrs.node == null),
      'addressable agent items must not include a node',
    );

    const standardDirectoryId = `standard-directory-${Date.now()}`;
    const standardDirectory = user.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === standardDirectoryId && stanza.attrs.type === 'result',
    );
    await user.send(
      xml('iq', { type: 'get', id: standardDirectoryId, to: componentJid }, xml('query', { xmlns: DISCO_ITEMS_NS })),
    );
    assert.deepEqual(
      child(await standardDirectory, 'query', DISCO_ITEMS_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
      agents.map((agent) => agent.manifest.agent.jid),
    );

    const searchFieldsId = `search-fields-${Date.now()}`;
    const searchFields = user.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === searchFieldsId && stanza.attrs.type === 'result',
    );
    await user.send(
      xml('iq', { type: 'get', id: searchFieldsId, to: componentJid }, xml('query', { xmlns: SEARCH_NS })),
    );
    const searchFieldsQuery = child(await searchFields, 'query', SEARCH_NS);
    assert.ok(searchFieldsQuery?.getChild('nick'), 'XEP-0055 search form omitted the supported nick field');

    const searchId = `search-${Date.now()}`;
    const search = user.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === searchId && stanza.attrs.type === 'result',
    );
    await user.send(
      xml(
        'iq',
        { type: 'set', id: searchId, to: componentJid },
        xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'BETA')),
      ),
    );
    assert.deepEqual(
      child(await search, 'query', SEARCH_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
      [agents[1].manifest.agent.jid],
    );

    const peerSearchId = `peer-search-${Date.now()}`;
    const peerSearch = peer.waitForStanza(
      (stanza) => stanza.is('iq') && stanza.attrs.id === peerSearchId && stanza.attrs.type === 'result',
    );
    await peer.send(
      xml(
        'iq',
        { type: 'set', id: peerSearchId, to: componentJid },
        xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'BETA')),
      ),
    );
    assert.deepEqual(
      child(await peerSearch, 'query', SEARCH_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
      [agents[1].manifest.agent.jid],
    );
    reporter.pass();

    reporter.start('Discover endpoint tools and pinned schemas');
    const infoId = `info-${Date.now()}`;
    const infoResponses = peer.collectStanzas((stanza) => stanza.is('iq') && stanza.attrs.id === infoId, 500);
    await peer.send(
      xml('iq', { type: 'get', id: infoId, to: agents[1].manifest.agent.jid }, xml('query', { xmlns: DISCO_INFO_NS })),
    );
    const infoStanzas = await infoResponses;
    const info = infoStanzas.find((stanza) => stanza.attrs.type === 'result');
    assert.ok(
      info,
      `gateway endpoint disco result was not delivered: ${infoStanzas.map((stanza) => stanza.toString()).join('\n')}`,
    );
    const endpointQuery = child(info, 'query', DISCO_INFO_NS);
    assert.equal(endpointQuery?.getChild('identity')?.attrs.type, 'agent-endpoint');
    assert.ok(endpointQuery?.toString().includes('manifest_hash_value'));
    assert.ok(endpointQuery?.toString().includes(agents[1].manifestHash));

    const toolListId = `tools-${Date.now()}`;
    const toolListResponses = peer.collectStanzas((stanza) => stanza.is('iq') && stanza.attrs.id === toolListId, 500);
    await peer.send(
      xml(
        'iq',
        { type: 'get', id: toolListId, to: agents[1].manifest.agent.jid },
        xml('query', {
          xmlns: DISCO_ITEMS_NS,
          node: toolsNode(agents[1].manifest.agent.version),
        }),
      ),
    );
    const toolListStanzas = await toolListResponses;
    const toolList = toolListStanzas.find((stanza) => stanza.attrs.type === 'result');
    assert.ok(
      toolList,
      `gateway tool list result was not delivered: ${toolListStanzas.map((stanza) => stanza.toString()).join('\n')}`,
    );
    const toolItem = child(toolList, 'query', DISCO_ITEMS_NS)?.getChild('item');
    assert.deepEqual(toolFromNode(String(toolItem?.attrs.node)), {
      version: agents[1].manifest.agent.version,
      name: 'echo',
    });

    const toolInfoId = `tool-info-${Date.now()}`;
    const toolInfoResponses = peer.collectStanzas((stanza) => stanza.is('iq') && stanza.attrs.id === toolInfoId, 500);
    await peer.send(
      xml(
        'iq',
        { type: 'get', id: toolInfoId, to: agents[1].manifest.agent.jid },
        xml('query', { xmlns: DISCO_INFO_NS, node: toolItem?.attrs.node }),
      ),
    );
    const toolInfoStanzas = await toolInfoResponses;
    const toolInfo = toolInfoStanzas.find((stanza) => stanza.attrs.type === 'result');
    assert.ok(
      toolInfo,
      `gateway tool info result was not delivered: ${toolInfoStanzas.map((stanza) => stanza.toString()).join('\n')}`,
    );
    const toolXml = toolInfo.toString();
    assert.ok(toolXml.includes(AGENT_TOOL_NS));
    assert.ok(toolXml.includes(agents[1].tools[0].inputSchemaHash));
    assert.ok(toolXml.includes('idempotent'));

    for (const direction of ['input', 'output'] as const) {
      const schemaId = `schema-${direction}-${Date.now()}`;
      const schemaResponses = peer.collectStanzas((stanza) => stanza.is('iq') && stanza.attrs.id === schemaId, 500);
      await peer.send(
        xml(
          'iq',
          { type: 'get', id: schemaId, to: agents[1].manifest.agent.jid },
          xml(
            'schema-request',
            {
              xmlns: AGENT_API_NS,
              tool: 'echo',
              version: agents[1].manifest.agent.version,
              direction,
            },
            xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, agents[1].manifestHash),
          ),
        ),
      );
      const schemaStanzas = await schemaResponses;
      const schemaResult = schemaStanzas.find((stanza) => stanza.attrs.type === 'result');
      assert.ok(
        schemaResult,
        `gateway ${direction} schema result was not delivered: ${schemaStanzas
          .map((stanza) => stanza.toString())
          .join('\n')}`,
      );
      const schema = child(schemaResult, 'schema', AGENT_API_NS);
      assert.equal(
        schema?.getChild('schema-hash')?.getChildText('hash'),
        direction === 'input' ? agents[1].tools[0].inputSchemaHash : agents[1].tools[0].outputSchemaHash,
      );
      assert.equal(JSON.parse(schema?.getChildText('json') ?? '{}').type, 'object');
    }
    for (const [label, type, attrs] of [
      ['missing-version', 'get', { tool: 'echo', direction: 'input' }],
      ['wrong-iq-type', 'set', { tool: 'echo', version: agents[1].manifest.agent.version, direction: 'input' }],
      [
        'extra-attribute',
        'get',
        { tool: 'echo', version: agents[1].manifest.agent.version, direction: 'input', extra: 'true' },
      ],
    ] as const) {
      await exchangeIqError(
        peer,
        xml(
          'iq',
          { type, id: `schema-invalid-${label}-${Date.now()}`, to: agents[1].manifest.agent.jid },
          xml(
            'schema-request',
            { xmlns: AGENT_API_NS, ...attrs },
            xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, agents[1].manifestHash),
          ),
        ),
        'bad-request',
      );
    }
    reporter.pass();

    reporter.start(
      'Preserve immutable manifests, task pins, removals, and tombstones across process restarts · Covers: E2E-001, E2E-008, E2E-009',
    );
    const manifestA = lifecycleManifest(lifecycleJid, '1.0.0', 'a');
    const manifestB = lifecycleManifest(lifecycleJid, '2.0.0', 'b');
    const registerLifecycle = async (value: AgentApiManifest, id: string): Promise<Element> =>
      exchangeIq(
        peer,
        xml(
          'iq',
          { type: 'set', id, to: componentJid },
          xml(
            'register',
            { xmlns: AGENT_API_NS },
            xml('manifest', { 'media-type': 'application/json' }, JSON.stringify(value)),
          ),
        ),
      );
    const activateLifecycle = async (version: string, hash: string, id: string): Promise<void> => {
      const response = await exchangeIq(
        peer,
        xml(
          'iq',
          { type: 'set', id, to: componentJid },
          xml(
            'activate',
            { xmlns: AGENT_API_NS, jid: lifecycleJid, version },
            xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, hash),
          ),
        ),
      );
      assert.equal(child(response, 'active', AGENT_API_NS)?.attrs.version, version);
    };
    const requestManifest = async (version: string | undefined, id: string): Promise<Element> =>
      exchangeIq(
        peer,
        xml(
          'iq',
          { type: 'get', id, to: lifecycleJid },
          xml('manifest-request', {
            xmlns: AGENT_API_NS,
            ...(version ? { version } : {}),
          }),
        ),
      );
    const removeLifecycleVersion = (version: string, id: string) =>
      exchangeIq(
        peer,
        xml(
          'iq',
          { type: 'set', id, to: componentJid },
          xml('remove-version', { xmlns: AGENT_API_NS, jid: lifecycleJid, version }),
        ),
      );

    const registeredA = child(
      await registerLifecycle(manifestA, `lifecycle-register-a-${Date.now()}`),
      'registered',
      AGENT_API_NS,
    );
    const hashA = registeredA?.getChildText('hash');
    assert.match(String(hashA), /^[A-Za-z0-9+/]{43}=$/);
    await activateLifecycle(manifestA.agent.version, String(hashA), `lifecycle-activate-a-${Date.now()}`);

    const lifecycleInvocationTask: AgentTaskRecord = {
      taskId: 'caller-lifecycle-abcdefghijkl',
      requestId: 'request-lifecycle-abcdefgh',
      callerJid: `peer-agent@${config.xmppDomain}`,
      notificationJid: `peer-agent@${config.xmppDomain}`,
      targetJid: lifecycleJid,
      tenantId: 'integration-tenant',
      tool: manifestA.tools[0].name,
      apiVersion: manifestA.agent.version,
      manifestHash: String(hashA),
      arguments: { text: 'pinned lifecycle', generation: 'a' },
      state: 'accepted',
      revision: 0,
      fingerprint: 'lifecycle-fingerprint',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      retainUntil: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const lifecycleInvocation = buildTaskInvocation(lifecycleInvocationTask);
    const lifecycleAcceptedStanza = await exchangeIq(peer, lifecycleInvocation);
    const lifecycleAccepted = child(lifecycleAcceptedStanza, 'accepted', AGENT_TASK_NS);
    const lifecycleTaskId = String(lifecycleAccepted?.attrs['task-id']);
    const lifecycleRetainUntil = String(lifecycleAccepted?.attrs['retain-until']);
    assert.match(lifecycleTaskId, /^task-/);
    await service.dispatchOutbox();
    const lifecycleModelTask = runtime.dispatches.at(-1)?.payload.task as AgentTaskRecord;
    assert.equal(lifecycleModelTask.apiVersion, manifestA.agent.version);
    assert.equal(lifecycleModelTask.manifestHash, hashA);

    const registeredB = child(
      await registerLifecycle(manifestB, `lifecycle-register-b-${Date.now()}`),
      'registered',
      AGENT_API_NS,
    );
    const hashB = registeredB?.getChildText('hash');
    assert.match(String(hashB), /^[A-Za-z0-9+/]{43}=$/);
    assert.notEqual(hashB, hashA);
    await activateLifecycle(manifestB.agent.version, String(hashB), `lifecycle-activate-b-${Date.now()}`);

    await restartGatewayProcess();

    const activeManifest = child(
      await requestManifest(undefined, `lifecycle-manifest-active-${Date.now()}`),
      'manifest',
      AGENT_API_NS,
    );
    assert.equal(activeManifest?.attrs.version, manifestB.agent.version);
    assert.equal(activeManifest?.getChildText('hash'), hashB);
    assert.equal(JSON.parse(activeManifest?.getChildText('json') ?? '{}').tools[0].name, manifestB.tools[0].name);

    const pinnedManifest = child(
      await requestManifest(manifestA.agent.version, `lifecycle-manifest-a-${Date.now()}`),
      'manifest',
      AGENT_API_NS,
    );
    assert.equal(pinnedManifest?.attrs.version, manifestA.agent.version);
    assert.equal(pinnedManifest?.getChildText('hash'), hashA);
    assert.deepEqual(JSON.parse(pinnedManifest?.getChildText('json') ?? '{}'), manifestA);

    const pinnedSchemaResponse = await exchangeIq(
      peer,
      xml(
        'iq',
        { type: 'get', id: `lifecycle-schema-a-${Date.now()}`, to: lifecycleJid },
        xml(
          'schema-request',
          {
            xmlns: AGENT_API_NS,
            tool: manifestA.tools[0].name,
            version: manifestA.agent.version,
            direction: 'input',
          },
          xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, String(hashA)),
        ),
      ),
    );
    const pinnedSchema = child(pinnedSchemaResponse, 'schema', AGENT_API_NS);
    assert.deepEqual(JSON.parse(pinnedSchema?.getChildText('json') ?? '{}'), manifestA.tools[0].inputSchema);

    const lifecycleStateRequest = buildTaskStateRequest(lifecycleInvocationTask, lifecycleTaskId);
    lifecycleStateRequest.attrs.id = `lifecycle-state-running-${Date.now()}`;
    const runningLifecycleState = parseTaskStateResult(await exchangeIq(peer, lifecycleStateRequest));
    assert.equal(runningLifecycleState?.state, 'running');
    assert.equal(runningLifecycleState?.apiVersion, manifestA.agent.version);
    assert.equal(runningLifecycleState?.manifestHash, hashA);

    await service.handle(
      {
        requestId: 'complete-lifecycle-abcdefgh',
        action: 'task.complete',
        payload: {
          taskId: lifecycleModelTask.taskId,
          result: {
            content: [{ type: 'text', text: 'pinned lifecycle' }],
            structuredContent: { echo: 'pinned lifecycle', generation: 'a' },
            isError: false,
          },
        },
      },
      { ownerId: lifecycleJid, contextId: lifecycleTaskId },
    );
    assert.equal(runtime.responses.at(-1)?.response.ok, true);

    const terminalLifecycleStateRequest = buildTaskStateRequest(lifecycleInvocationTask, lifecycleTaskId);
    terminalLifecycleStateRequest.attrs.id = `lifecycle-state-terminal-${Date.now()}`;
    const terminalLifecycleState = parseTaskStateResult(await exchangeIq(peer, terminalLifecycleStateRequest));
    assert.equal(terminalLifecycleState?.state, 'completed');
    assert.equal(terminalLifecycleState?.apiVersion, manifestA.agent.version);
    assert.equal(terminalLifecycleState?.manifestHash, hashA);
    assert.equal(terminalLifecycleState?.resultAvailable, true);

    const lifecycleResultRequest = buildTaskResultRequest(lifecycleInvocationTask, lifecycleTaskId);
    lifecycleResultRequest.attrs.id = `lifecycle-result-${Date.now()}`;
    const lifecycleResult = parseTaskResult(await exchangeIq(peer, lifecycleResultRequest));
    assert.deepEqual(lifecycleResult?.result?.structuredContent, {
      echo: 'pinned lifecycle',
      generation: 'a',
    });

    await exchangeIqError(
      peer,
      xml(
        'iq',
        { type: 'set', id: `lifecycle-remove-retained-${Date.now()}`, to: componentJid },
        xml('remove-version', {
          xmlns: AGENT_API_NS,
          jid: lifecycleJid,
          version: manifestA.agent.version,
        }),
      ),
      'conflict',
    );

    store.sweep(new Date(Date.parse(lifecycleRetainUntil) + 1).toISOString());
    const removedA = child(
      await removeLifecycleVersion(manifestA.agent.version, `lifecycle-remove-expired-${Date.now()}`),
      'removed',
      AGENT_API_NS,
    );
    assert.equal(removedA?.attrs.version, manifestA.agent.version);

    await restartGatewayProcess();

    const changedManifestA = structuredClone(manifestA);
    changedManifestA.agent.description = 'changed tombstoned content';
    await exchangeIqError(
      peer,
      xml(
        'iq',
        { type: 'set', id: `lifecycle-register-changed-${Date.now()}`, to: componentJid },
        xml(
          'register',
          { xmlns: AGENT_API_NS },
          xml('manifest', { 'media-type': 'application/json' }, JSON.stringify(changedManifestA)),
        ),
      ),
      'conflict',
    );

    const restoredA = child(
      await registerLifecycle(manifestA, `lifecycle-restore-a-${Date.now()}`),
      'registered',
      AGENT_API_NS,
    );
    assert.equal(restoredA?.getChildText('hash'), hashA);

    const status = child(
      await exchangeIq(
        peer,
        xml(
          'iq',
          { type: 'get', id: `lifecycle-status-${Date.now()}`, to: componentJid },
          xml('registration-status', { xmlns: AGENT_API_NS, jid: lifecycleJid }),
        ),
      ),
      'registration',
      AGENT_API_NS,
    );
    const versions = new Map(
      status?.getChildren('version').map((version) => [
        String(version.attrs.id),
        {
          active: version.attrs.active,
          removable: version.attrs.removable,
          hash: version.getChildText('hash'),
        },
      ]),
    );
    assert.deepEqual(versions.get(manifestA.agent.version), {
      active: 'false',
      removable: 'true',
      hash: hashA,
    });
    assert.deepEqual(versions.get(manifestB.agent.version), {
      active: 'true',
      removable: 'false',
      hash: hashB,
    });
    reporter.pass();

    // Exercise the real transport boundary: Openfire closes the component
    // socket, then returns with the same persisted configuration. The gateway
    // must report offline, authenticate a fresh client, and complete an IQ.
    reporter.start('Reconnect after a real Openfire outage');
    await user.stop();
    userStarted = false;
    await peer.stop();
    peer = null;
    await stopOpenfireService();
    await waitForCondition('gateway to observe the Openfire outage', () => !gateway.isConnected());
    await startOpenfireService(config);
    await waitForCondition('gateway to reconnect to Openfire', () => gateway.isConnected());
    const reconnectPing = xml(
      'iq',
      { type: 'get', from: agents[0].manifest.agent.jid, to: config.xmppDomain },
      xml('ping', { xmlns: PING_NS }),
    );
    assert.equal((await gateway.requestIq(reconnectPing, { timeoutMs: 5_000 })).attrs.type, 'result');

    assert.equal(mailbox.inbound.length, 4, 'IQ ping and discovery must not wake agents');
    reporter.pass();
  } finally {
    const reportCleanup = reporter.startIfIdle('Clean up the integration stack');
    if (userStarted) await user.stop().catch(() => undefined);
    await peer?.stop().catch(() => undefined);
    await gateway.stop().catch(() => undefined);
    await stopOpenfireOnly();
    await closeSchemaWorkers();
    closeDb();
    if (reportCleanup) reporter.pass();
  }

  reporter.finish();
}

main().catch((error) => {
  reporter.fail(error);
  process.exitCode = 1;
});
