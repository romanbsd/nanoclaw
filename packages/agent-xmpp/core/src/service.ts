import { randomBytes } from 'node:crypto';

import {
  AGENT_TASK_NS,
  bareJid,
  compareXep0082DateTimeToDate,
  isXep0082DateTime,
  terminalTaskStates,
  xep0082DateTimeToEpochMillisecondsCeil,
  type AgentApiManifest,
  type AgentTaskEventType,
  type AgentTaskError,
  type AgentTaskRecord,
  type AgentTaskState,
  type McpToolResult,
} from '@agent-xmpp/protocol';
import { GatewayError, normalizeGatewayError } from './errors.js';
import {
  SchemaResourceLimitError,
  assertJsonValueBounded,
  canonicalJson,
  digestJson,
  preflightSchema,
  validateJsonBounded,
  validateTaskEventPayload,
} from './schema.js';
import {
  type AgentRuntime,
  type DispatchRow,
  type GatewayAuthorization,
  type GatewayClock,
  type GatewayEngineOptions,
  type GatewayIdGenerator,
  type GatewayLimits,
  type GatewayMailboxRequest,
  type GatewayMailboxResponse,
  type GatewayPrincipal,
  type GatewayRateLimitOperation,
  type GatewayRepository,
  type GatewaySession,
  type PeerTaskTransport,
  type RemoteTaskSnapshot,
  type RemoteTaskEvent,
  type RemoteTaskState,
  type RequesterDeliveryExtension,
  type RequesterDeliveryRoute,
  type RuntimeCommandKind,
  type RuntimeEndpoint,
  type StartAgentToolInput,
  type TaskInvocation,
  type TaskTransition,
} from './ports.js';

const DEFAULT_LIMITS: GatewayLimits = {
  retentionMs: 24 * 60 * 60 * 1_000,
  maxActiveTasksPerEndpoint: 100,
  maxRetainedTasksPerEndpoint: 1_000,
  maxPendingInputsPerEndpoint: 100,
  maxJsonBytes: 1_048_576,
  maxResultBytes: 1_048_576,
  rateLimitWindowMs: 60_000,
  maxRateLimitSubjects: 10_000,
  rateLimits: {
    registration: 10,
    discovery: 120,
    search: 60,
    schema: 120,
    invocation: 60,
    progress: 600,
    input: 60,
    'cold-start': 20,
  },
};
const DEFERRED = Symbol('deferred gateway response');
const EVENT_STATES: Partial<Record<AgentTaskEventType, AgentTaskState>> = {
  input_required: 'input_required',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};
type TaskTransitionContent = Omit<TaskTransition, 'taskId' | 'expectedRevision' | 'eventId'>;
interface RateBucket {
  count: number;
  windowStartedAt: number;
}

export class XmppAgentGatewayService {
  readonly store: GatewayRepository;
  private readonly runtime: AgentRuntime;
  private readonly policy?: GatewayAuthorization;
  private readonly peer?: PeerTaskTransport;
  private readonly requesterDelivery?: RequesterDeliveryExtension;
  private readonly clock: GatewayClock;
  private readonly ids: GatewayIdGenerator;
  private readonly limits: GatewayLimits;
  private readonly rateBuckets = new Map<string, RateBucket>();

  constructor(options: GatewayEngineOptions) {
    this.store = options.repository;
    this.runtime = options.runtime;
    this.policy = options.authorization;
    this.peer = options.peerTransport;
    this.requesterDelivery = options.requesterDelivery;
    this.clock = options.clock ?? { now: () => new Date() };
    this.ids = options.ids ?? {
      create: (prefix) => `${prefix}-${randomBytes(16).toString('base64url')}`,
    };
    this.limits = resolveLimits(options.limits);
  }

  enforceRateLimit(operation: GatewayRateLimitOperation, subject: string): void {
    const now = this.clock.now().getTime();
    const key = `${operation}\0${subject}`;
    let bucket = this.rateBuckets.get(key);
    if (!bucket || now - bucket.windowStartedAt >= this.limits.rateLimitWindowMs) {
      if (!bucket && this.rateBuckets.size >= this.limits.maxRateLimitSubjects) {
        for (const [candidate, current] of this.rateBuckets) {
          if (now - current.windowStartedAt >= this.limits.rateLimitWindowMs) this.rateBuckets.delete(candidate);
        }
        if (this.rateBuckets.size >= this.limits.maxRateLimitSubjects) {
          this.rateBuckets.delete(this.rateBuckets.keys().next().value as string);
        }
      }
      bucket = { count: 0, windowStartedAt: now };
      this.rateBuckets.set(key, bucket);
    }
    if (bucket.count >= this.limits.rateLimits[operation]) {
      throw new GatewayError('capacity', `${operation} rate limit exceeded`);
    }
    bucket.count++;
  }

  async handle(request: GatewayMailboxRequest, session: GatewaySession): Promise<void> {
    try {
      const result = await this.executeMailbox(request, session);
      if (result === DEFERRED) return;
      await this.respond(session, { requestId: request.requestId, ok: true, result });
    } catch (error) {
      const failure = normalizeGatewayError(error);
      await this.respond(session, {
        requestId: request.requestId,
        ok: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  }

  async acceptInvocation(
    input: TaskInvocation,
    principal: GatewayPrincipal,
    requesterDelivery?: RequesterDeliveryRoute,
  ): Promise<AgentTaskRecord> {
    this.enforceRateLimit('invocation', principal.bareJid);
    if (!isOpaqueId(input.requestId)) throw new GatewayError('invalid-arguments', 'invalid request ID');
    this.assertJsonWithinLimits(
      input.arguments,
      this.limits.maxJsonBytes,
      'task arguments',
      'task arguments exceed a configured resource limit',
    );
    const fingerprint = digestJson({
      caller: principal.bareJid,
      target: input.toJid,
      namespace: AGENT_TASK_NS,
      requestId: input.requestId,
      tool: input.tool,
      apiVersion: input.apiVersion,
      manifestHash: input.manifestHash,
      arguments: input.arguments,
      deadline: input.deadline ?? null,
    });
    const replay = this.store.getInvocationReplay(principal.bareJid, input.toJid, input.requestId);
    if (replay) {
      if (replay.fingerprint !== fingerprint) throw new GatewayError('conflict', 'request replay conflict');
      return replay.task;
    }
    const agent = this.store.getAgent(input.toJid, input.apiVersion, true);
    const mayInvoke = this.policy
      ? this.policy.mayInvoke(principal, agent?.tenantId ?? '')
      : principal.locality === 'local' && principal.known && agent !== null && principal.tenantId === agent.tenantId;
    if (!agent || !mayInvoke) throw new GatewayError('not-found', 'endpoint not found');
    if (!agent.active || agent.manifestHash !== input.manifestHash) {
      throw new GatewayError('conflict', 'manifest selection conflict');
    }
    const tool = agent.tools.find((item) => item.name === input.tool);
    if (!tool) throw new GatewayError('not-found', 'tool not found');
    const constrained = (tool.xmpp?.requiredPermissions?.length ?? 0) > 0 || tool.xmpp?.approvalRequired === true;
    if (this.policy ? !this.policy.mayRunTool(principal, tool) : constrained) {
      throw new GatewayError('forbidden', 'tool authorization is unavailable');
    }
    let deadlineRetainMilliseconds: number | undefined;
    if (input.deadline) {
      if (!isXep0082DateTime(input.deadline)) throw new GatewayError('invalid-arguments', 'deadline is invalid');
      const now = this.clock.now();
      if (compareXep0082DateTimeToDate(input.deadline, now) <= 0) {
        throw new GatewayError('invalid-arguments', 'deadline is expired');
      }
      const maximum = tool.xmpp?.maximumTimeoutSeconds;
      if (maximum && compareXep0082DateTimeToDate(input.deadline, new Date(now.getTime() + maximum * 1_000)) > 0) {
        throw new GatewayError('invalid-arguments', 'deadline exceeds the tool maximum');
      }
      deadlineRetainMilliseconds = xep0082DateTimeToEpochMillisecondsCeil(input.deadline);
    }
    const errors = await validateJsonBounded(tool.inputSchema, input.arguments);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `argument schema validation failed: ${errors.join('; ')}`);
    }
    this.enforceRateLimit('cold-start', input.toJid);
    const retainUntil = new Date(
      Math.max(this.clock.now().getTime() + this.limits.retentionMs, deadlineRetainMilliseconds ?? 0),
    ).toISOString();
    return this.store.admitTask({
      callerJid: principal.bareJid,
      notificationJid: principal.fullJid,
      targetJid: input.toJid,
      tenantId: principal.tenantId,
      requestId: input.requestId,
      fingerprint,
      tool: input.tool,
      apiVersion: input.apiVersion,
      manifestHash: input.manifestHash,
      arguments: input.arguments,
      deadline: input.deadline,
      retainUntil,
      capacity: {
        maxActiveTasksPerEndpoint: this.limits.maxActiveTasksPerEndpoint,
        maxRetainedTasksPerEndpoint: this.limits.maxRetainedTasksPerEndpoint,
        now: this.clock.now().toISOString(),
      },
      requesterDelivery,
      dispatch: {
        kind: 'task_invoke',
        payload: {
          arguments: input.arguments,
          operation: safeToolForModel(tool),
        },
      },
    }).task;
  }

  authorizedTask(taskId: string, principal: GatewayPrincipal, targetJid: string): AgentTaskRecord | null {
    const task = this.store.getTask(taskId);
    return task && task.targetJid === targetJid && this.hasTaskAccess(task, principal, 'caller') ? task : null;
  }

  async cancelFromWire(
    taskId: string,
    expectedRevision: number,
    reason: string | undefined,
    principal: GatewayPrincipal,
    targetJid: string,
  ): Promise<{ taskId: string; revision: number }> {
    const task = this.authorizedTask(taskId, principal, targetJid);
    if (!task) throw new GatewayError('not-found', 'task not found');
    const payload = compact({ reason });
    const fingerprint = canonicalJson(payload);
    const prior = this.store.getCancellation(taskId);
    if (prior) {
      if (prior.expectedRevision !== expectedRevision || prior.fingerprint !== fingerprint) {
        throw new GatewayError('conflict', 'cancellation request conflict');
      }
      return { taskId, revision: prior.acceptedRevision };
    }
    try {
      const updated = await this.transitionAndDeliver(task, expectedRevision, 'cancelling', 'task_cancel', payload, {
        fingerprint,
      });
      return { taskId: updated.taskId, revision: updated.revision };
    } catch (error) {
      const accepted = this.store.getCancellation(taskId);
      if (
        error instanceof GatewayError &&
        error.code === 'conflict' &&
        accepted?.expectedRevision === expectedRevision &&
        accepted.fingerprint === fingerprint
      ) {
        return { taskId, revision: accepted.acceptedRevision };
      }
      throw error;
    }
  }

  async provideInputFromWire(
    taskId: string,
    requestId: string,
    expectedRevision: number,
    input: unknown,
    principal: GatewayPrincipal,
    targetJid: string,
  ): Promise<{ taskId: string; revision: number }> {
    const task = this.authorizedTask(taskId, principal, targetJid);
    if (!task) {
      throw new GatewayError('not-found', 'input request not found');
    }
    this.assertJsonWithinLimits(input, this.limits.maxJsonBytes, 'task input');
    const prior = this.store.getInputRequest(taskId, requestId);
    if (prior?.acceptedRevision !== undefined) {
      if (prior.expectedRevision !== expectedRevision || canonicalJson(prior.input) !== canonicalJson(input)) {
        throw new GatewayError('conflict', 'input request conflict');
      }
      return { taskId, revision: prior.acceptedRevision };
    }
    if (task.pendingInput?.requestId !== requestId) {
      if (prior) throw new GatewayError('conflict', 'input request conflict');
      throw new GatewayError('not-found', 'input request not found');
    }
    if (
      task.pendingInput.expiresAt &&
      compareXep0082DateTimeToDate(task.pendingInput.expiresAt, this.clock.now()) <= 0
    ) {
      throw new GatewayError('conflict', 'input request conflict');
    }
    const errors = await validateJsonBounded(task.pendingInput.inputSchema, input);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `input schema validation failed: ${errors.join('; ')}`);
    }
    try {
      const updated = await this.transitionAndDeliver(task, expectedRevision, 'running', 'task_input', {
        requestId,
        input,
      });
      return { taskId: updated.taskId, revision: updated.revision };
    } catch (error) {
      const accepted = this.store.getInputRequest(taskId, requestId);
      if (
        error instanceof GatewayError &&
        error.code === 'conflict' &&
        accepted?.acceptedRevision !== undefined &&
        accepted.expectedRevision === expectedRevision &&
        canonicalJson(accepted.input) === canonicalJson(input)
      ) {
        return { taskId, revision: accepted.acceptedRevision };
      }
      throw error;
    }
  }

  async acceptRemoteEvent(event: RemoteTaskEvent): Promise<void> {
    const task = await this.admitRemoteEvent(event);
    if (!task) return;
    await this.validateRemoteEventPayload(task, event);
    await this.commitWireEvent(task, event);
  }

  private async admitRemoteEvent(event: RemoteTaskEvent): Promise<AgentTaskRecord | undefined> {
    let task = this.store.getTaskByWireId(event.taskId);
    if (!task || bareJid(event.from) !== task.targetJid || bareJid(event.to) !== task.callerJid) {
      throw new GatewayError('not-found', 'task event not found');
    }
    if (event.revision <= task.revision) {
      const existing = this.store.listEvents(task.taskId, event.revision - 1)[0];
      if (
        existing?.revision === event.revision &&
        existing.eventId === event.eventId &&
        existing.type === event.type &&
        canonicalJson(existing.payload) === canonicalJson(event.payload)
      )
        return;
      if (!existing && this.store.getRemoteTaskId(task.taskId)) return;
      throw new GatewayError('conflict', 'conflicting task event revision');
    }
    if (event.revision !== task.revision + 1) {
      task = await this.recoverRemoteTask(task);
      if (event.revision <= task.revision) return;
      if (event.revision !== task.revision + 1) {
        throw new GatewayError('conflict', 'task event revision gap');
      }
    }
    return task;
  }

  private async validateRemoteEventPayload(task: AgentTaskRecord, event: RemoteTaskEvent): Promise<void> {
    this.assertJsonWithinLimits(event.payload, this.limits.maxJsonBytes, 'task event');
    const completedResult = event.type === 'completed' ? normalizeResult(event.payload.result) : undefined;
    if (completedResult) this.assertResultWithinLimits(completedResult);
    const errors = await validateTaskEventPayload(event.type, event.payload);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `task event schema validation failed: ${errors.join('; ')}`);
    }
    if (completedResult) await this.validateRemoteResult(task, completedResult);
  }

  async dispatchOutbox(): Promise<void> {
    for (const row of this.store.dueDispatches()) {
      let task = this.store.getTask(row.taskId);
      if (!task) {
        this.store.acknowledgeDispatch(row.dispatchId);
        continue;
      }
      const expired = await this.settleTaskExpiry(task.taskId);
      task = this.store.getTask(row.taskId);
      if (expired || !task || terminalTaskStates.has(task.state)) {
        this.store.acknowledgeDispatch(row.dispatchId);
        continue;
      }
      try {
        const target = this.runtime.resolveLocalEndpoint(task.targetJid);
        if (target) await this.dispatchLocal(row, task, target);
        else await this.dispatchRemote(row, task);
        this.store.acknowledgeDispatch(row.dispatchId);
        if (target && task.state === 'accepted') await this.markRunning(task);
      } catch (error) {
        this.store.retryDispatch(row.dispatchId, row.attempts, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async dispatchRemote(row: DispatchRow, task: AgentTaskRecord): Promise<void> {
    if (!this.peer) throw new Error('remote task transport is unavailable');
    if (row.kind === 'task_invoke') {
      const accepted = await this.peer.invoke(task);
      if (accepted.requestId !== task.requestId) throw new Error('invalid remote task acceptance');
      this.store.setRemoteTaskId(task.taskId, accepted.taskId, accepted.retainUntil);
      return;
    }
    const remoteTaskId = this.store.getRemoteTaskId(task.taskId);
    if (!remoteTaskId) throw new Error('remote task has not been accepted');
    const expectedRevision = Number(row.payload.expectedRevision);
    const revision =
      row.kind === 'task_cancel'
        ? await this.peer.cancel(task, remoteTaskId, expectedRevision, optionalString(row.payload.reason))
        : await this.peer.provideInput(
            task,
            remoteTaskId,
            String(row.payload.requestId ?? ''),
            expectedRevision,
            row.payload.input,
          );
    if (revision !== expectedRevision + 1) {
      throw new Error('invalid remote task action acceptance');
    }
  }

  private async dispatchLocal(row: DispatchRow, task: AgentTaskRecord, target: RuntimeEndpoint): Promise<void> {
    await this.dispatchToLocalRuntime(task, target, row.kind, row.payload, row.stableMessageId);
  }

  private async dispatchToLocalRuntime(
    task: AgentTaskRecord,
    target: RuntimeEndpoint,
    kind: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableMessageId?: string,
  ): Promise<void> {
    const session = await this.runtime.resolveTaskSession(target, task.taskId);
    const taskHandle = this.store.issueHandle(
      'task',
      task.taskId,
      session.ownerId,
      session.contextId,
      task.retainUntil,
    );
    const modelTask = {
      ...task,
      taskId: taskHandle,
      callerJid: undefined,
      targetJid: undefined,
      tenantId: undefined,
    };
    await this.runtime.dispatch(task, kind, { ...payload, task: modelTask }, stableMessageId);
  }

  private async markRunning(task: AgentTaskRecord): Promise<void> {
    const payload = { state: 'running', updatedAt: this.clock.now().toISOString() };
    await assertEventPayload('status', payload);
    if (await this.settleTaskExpiry(task.taskId)) return;
    const running = this.commitTaskTransition(task, {
      type: 'status',
      state: 'running',
      payload,
    });
    await this.emitCommitted(running);
  }

  async sweep(): Promise<void> {
    const { settledTasks } = this.store.sweep(this.clock.now().toISOString());
    for (const task of settledTasks) {
      await this.emitCommitted(task);
      await this.deliverRequesterResult(task);
      await this.settleTaskWaiters(task);
    }
    for (const task of this.store.listPendingTaskDeliveries()) {
      await this.deliverRequesterResult(task);
    }
  }

  private async executeMailbox(
    request: GatewayMailboxRequest,
    session: GatewaySession,
  ): Promise<unknown | typeof DEFERRED> {
    const principal = this.sessionPrincipal(session);
    switch (request.action) {
      case 'agent_api.register':
        return this.registerFromMailbox(request.payload, principal);
      case 'agents.discover_endpoints':
        return this.discoverFromMailbox(request.payload, principal, session);
      case 'agents.describe_endpoint':
        return this.describeFromMailbox(request.payload, principal, session);
      case 'agents.list_tools':
        return this.listToolsFromMailbox(request.payload, principal, session);
      case 'agents.start_tool':
        return this.startLocalTask(
          request.payload as unknown as StartAgentToolInput,
          request.requestId,
          session,
          false,
        );
      case 'agents.call_tool':
        return this.startLocalTask(request.payload as unknown as StartAgentToolInput, request.requestId, session, true);
      case 'agents.get_task':
      case 'agents.get_result':
        return this.readTaskFromMailbox(request.payload, session);
      case 'agents.cancel_task':
        return this.cancelFromMailbox(request.payload, session);
      case 'agents.answer_input':
        return this.answerInputFromMailbox(request.payload, session);
      case 'task.report_progress':
        return this.runtimeProgress(request.payload, session);
      case 'task.request_input':
        return this.runtimeInput(request.payload, session);
      case 'task.complete':
        return this.runtimeComplete(request.payload, session);
      case 'task.fail':
        return this.runtimeFail(request.payload, session);
      case 'task.cancelled':
        return this.runtimeCancelled(request.payload, session);
    }
  }

  private registerFromMailbox(
    payload: Record<string, unknown>,
    principal: GatewayPrincipal,
  ): {
    version: string;
    manifestHash: string;
    active: boolean;
  } {
    const supplied = payload.manifest as AgentApiManifest;
    const manifest = { ...supplied, agent: { ...supplied.agent, jid: principal.bareJid } };
    const registered = this.store.registerManifest(manifest, principal.tenantId);
    return {
      version: registered.manifest.agent.version,
      manifestHash: registered.manifestHash,
      active: registered.active,
    };
  }

  private discoverFromMailbox(
    payload: Record<string, unknown>,
    principal: GatewayPrincipal,
    session: GatewaySession,
  ): { endpoints: Record<string, unknown>[] } {
    const retainUntil = new Date(this.clock.now().getTime() + this.limits.retentionMs).toISOString();
    return {
      endpoints: this.store
        .discover(principal.tenantId, String(payload.query ?? ''), Number(payload.limit ?? 10))
        .filter((endpoint) => endpoint.xmpp.jid !== principal.bareJid)
        .map((endpoint) => ({
          ...endpoint,
          endpointId: this.store.issueHandle(
            'agent',
            endpoint.xmpp.jid,
            session.ownerId,
            session.contextId,
            retainUntil,
          ),
          xmpp: undefined,
        })),
    };
  }

  private describeFromMailbox(
    payload: Record<string, unknown>,
    principal: GatewayPrincipal,
    session: GatewaySession,
  ): Record<string, unknown> {
    const agent = this.endpointFromMailbox(payload, principal, session);
    return {
      endpointId: String(payload.endpointId),
      manifestSpecVersion: agent.manifest.manifestSpecVersion,
      implementation: agent.manifest.implementation,
      mcpProtocolVersion: agent.manifest.mcpProtocolVersion,
      server: {
        name: agent.manifest.agent.name,
        title: agent.manifest.agent.title,
        description: agent.manifest.agent.description,
        version: agent.manifest.agent.version,
      },
    };
  }

  private listToolsFromMailbox(
    payload: Record<string, unknown>,
    principal: GatewayPrincipal,
    session: GatewaySession,
  ): Record<string, unknown> {
    const agent = this.endpointFromMailbox(payload, principal, session);
    return { tools: agent.tools.map(safeToolForModel) };
  }

  private endpointFromMailbox(payload: Record<string, unknown>, principal: GatewayPrincipal, session: GatewaySession) {
    const jid = this.resolveAgentHandle(String(payload.endpointId ?? ''), session);
    const agent = this.store.getAgent(jid, optionalString(payload.apiVersion));
    if (!agent || agent.tenantId !== principal.tenantId) {
      throw new GatewayError('not-found', 'endpoint not found');
    }
    return agent;
  }

  private readTaskFromMailbox(payload: Record<string, unknown>, session: GatewaySession): Record<string, unknown> {
    const taskHandle = String(payload.taskId ?? '');
    const task = this.resolveTaskHandle(taskHandle, session);
    return this.taskForModel(task, taskHandle);
  }

  private async cancelFromMailbox(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const { task, taskHandle } = this.callerTaskFromMailbox(payload, session);
    if (!this.runtime.resolveLocalEndpoint(task.targetJid) && !this.store.getRemoteTaskId(task.taskId)) {
      throw new Error('remote task has not been accepted');
    }
    return this.forwardCallerTaskAction(task, taskHandle, 'cancelling', 'task_cancel', {
      reason: optionalString(payload.reason),
    });
  }

  private async answerInputFromMailbox(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const { task, taskHandle } = this.callerTaskFromMailbox(payload, session);
    if (!task.pendingInput) throw new GatewayError('not-found', 'input request not found');
    const errors = await validateJsonBounded(task.pendingInput.inputSchema, payload.input);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `input schema validation failed: ${errors.join('; ')}`);
    }
    return this.forwardCallerTaskAction(task, taskHandle, 'running', 'task_input', {
      requestId: task.pendingInput.requestId,
      input: payload.input,
    });
  }

  private callerTaskFromMailbox(
    payload: Record<string, unknown>,
    session: GatewaySession,
  ): { task: AgentTaskRecord; taskHandle: string } {
    const taskHandle = String(payload.taskId ?? '');
    const task = this.resolveTaskHandle(taskHandle, session, 'caller');
    return { task, taskHandle };
  }

  private async forwardCallerTaskAction(
    task: AgentTaskRecord,
    taskHandle: string,
    state: Extract<AgentTaskState, 'cancelling' | 'running'>,
    kind: 'task_cancel' | 'task_input',
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.runtime.resolveLocalEndpoint(task.targetJid)) {
      this.store.enqueueDispatch(
        task.taskId,
        kind,
        { expectedRevision: task.revision, ...payload },
        kind === 'task_cancel' ? `cancel-${task.revision}` : `input-${task.revision}-${String(payload.requestId)}`,
      );
      return this.taskForModel(task, taskHandle);
    }
    const updated = await this.transitionAndDeliver(task, task.revision, state, kind, payload);
    return this.taskForModel(updated, taskHandle);
  }

  private async startLocalTask(
    input: StartAgentToolInput,
    requestId: string,
    session: GatewaySession,
    wait: boolean,
  ): Promise<Record<string, unknown> | typeof DEFERRED> {
    const principal = this.sessionPrincipal(session);
    const targetJid = this.resolveAgentHandle(input.endpointId, session);
    const agent = this.store.getAgent(targetJid, input.apiVersion);
    if (!agent || agent.tenantId !== principal.tenantId) throw new GatewayError('not-found', 'endpoint not found');
    const requesterRoute = input.delivery === 'requester' ? this.requesterDelivery?.resolveRoute(session) : undefined;
    if (input.delivery === 'requester' && !requesterRoute) {
      throw new GatewayError('gateway-error', 'requester delivery route is unavailable');
    }
    const task = await this.acceptInvocation(
      {
        requestId: toWireId(requestId),
        tool: input.tool,
        apiVersion: agent.manifest.agent.version,
        manifestHash: agent.manifestHash,
        callerJid: principal.bareJid,
        notificationJid: principal.bareJid,
        toJid: targetJid,
        arguments: input.arguments,
        deadline: input.timeoutSeconds
          ? new Date(this.clock.now().getTime() + Math.max(1, input.timeoutSeconds) * 1_000).toISOString()
          : undefined,
      },
      principal,
      requesterRoute,
    );
    const handle = this.store.issueHandle('task', task.taskId, session.ownerId, session.contextId, task.retainUntil);
    if (wait) {
      if (task.state === 'completed' || task.state === 'input_required' || task.state === 'cancelled') {
        return this.taskForModel(task, handle);
      }
      if (task.state === 'failed') {
        throw new GatewayError('gateway-error', task.error?.message ?? 'Task failed');
      }
      this.store.addTaskWaiter(task.taskId, requestId, session.ownerId, session.contextId);
      return DEFERRED;
    }
    return { taskId: handle, status: task.state, revision: task.revision };
  }

  private async runtimeProgress(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    this.enforceRateLimit('progress', task.targetJid);
    const eventPayload = compact({
      percent: optionalNumber(payload.percent),
      stage: optionalString(payload.stage),
      message: optionalString(payload.message),
    });
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'progress',
      payload: eventPayload,
    });
  }

  private async runtimeInput(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    this.enforceRateLimit('input', task.targetJid);
    const now = this.clock.now().toISOString();
    const expiresAt = optionalString(payload.expiresAt);
    const pending = {
      requestId: this.ids.create('input'),
      question: String(payload.question ?? ''),
      inputSchema: payload.inputSchema as Record<string, unknown>,
      createdAt: now,
      ...(expiresAt ? { expiresAt } : {}),
    };
    preflightSchema(pending.inputSchema, 'input request schema');
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'input_required',
      state: 'input_required',
      payload: pending,
      pendingInput: pending,
      pendingInputCapacity: {
        maxPendingInputsPerEndpoint: this.limits.maxPendingInputsPerEndpoint,
      },
    });
  }

  private async runtimeComplete(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const result = normalizeResult(payload.result);
    this.assertResultWithinLimits(result);
    const agent = this.store.getAgent(task.targetJid, task.apiVersion, true);
    const tool = agent?.tools.find((item) => item.name === task.tool);
    if (tool?.outputSchema && result.structuredContent !== undefined) {
      const errors = await validateJsonBounded(tool.outputSchema, result.structuredContent);
      if (errors.length) {
        throw new GatewayError('invalid-arguments', `output schema validation failed: ${errors.join('; ')}`);
      }
    }
    const eventPayload = compact({ result, summary: optionalString(payload.summary) });
    return this.commitRuntimeEvent(
      task,
      String(payload.taskId),
      {
        type: 'completed',
        state: 'completed',
        payload: eventPayload,
        result,
        summary: optionalString(payload.summary),
      },
      true,
    );
  }

  private async runtimeFail(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const error = normalizeError(payload.error ?? payload);
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'failed',
      state: 'failed',
      payload: { error },
      error,
    });
  }

  private async runtimeCancelled(payload: Record<string, unknown>, session: GatewaySession): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const eventPayload = compact({ reason: optionalString(payload.reason) });
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'cancelled',
      state: 'cancelled',
      payload: eventPayload,
    });
  }

  private async transitionAndDeliver(
    task: AgentTaskRecord,
    expectedRevision: number,
    state: Extract<AgentTaskState, 'cancelling' | 'running'>,
    kind: 'task_cancel' | 'task_input',
    payload: Record<string, unknown>,
    cancellationAcceptance?: { fingerprint: string },
  ): Promise<AgentTaskRecord> {
    const updatedAt = this.clock.now().toISOString();
    const eventPayload = { state, updatedAt };
    await assertEventPayload('status', eventPayload);
    if (await this.settleTaskExpiry(task.taskId)) {
      throw new GatewayError('conflict', 'task expired');
    }
    const updated = this.commitTaskTransition(
      task,
      {
        type: 'status',
        state,
        payload: eventPayload,
        pendingInput: state === 'running' ? null : undefined,
        inputAnswer:
          kind === 'task_input'
            ? {
                requestId: String(payload.requestId),
                input: payload.input,
                answeredAt: updatedAt,
              }
            : undefined,
        cancellationAcceptance,
      },
      { expectedRevision },
    );
    const target = this.runtime.resolveLocalEndpoint(updated.targetJid);
    if (!target) throw new Error('local task endpoint disappeared');
    await this.dispatchToLocalRuntime(updated, target, kind, payload);
    return updated;
  }

  private async commitRuntimeEvent(
    task: AgentTaskRecord,
    modelTaskId: string,
    transition: Omit<TaskTransition, 'taskId' | 'expectedRevision' | 'eventId'>,
    deliverRequester = false,
  ): Promise<unknown> {
    this.assertJsonWithinLimits(transition.payload, this.limits.maxJsonBytes, 'task event');
    await assertEventPayload(transition.type, transition.payload);
    if (await this.settleTaskExpiry(task.taskId)) {
      throw new GatewayError('conflict', 'task expired');
    }
    const current = this.store.getTask(task.taskId);
    if (!current) throw new GatewayError('not-found', 'task not found');
    if (transition.pendingInput && current.pendingInput) {
      throw new GatewayError('conflict', 'input request already pending');
    }
    const updated = this.commitTaskTransition(current, transition);
    await this.emitCommitted(updated);
    if (deliverRequester) await this.deliverRequesterResult(updated);
    await this.settleTaskWaiters(updated);
    return this.taskForModel(updated, modelTaskId);
  }

  private async commitWireEvent(task: AgentTaskRecord, event: RemoteTaskEvent): Promise<void> {
    const updated = this.commitTaskTransition(task, transitionFromWireEvent(event), { eventId: event.eventId });
    await this.settleTaskWaiters(updated);
  }

  private async settleTaskExpiry(taskId: string): Promise<AgentTaskRecord | null> {
    const settled = this.store.settleExpiredTask(taskId, this.clock.now().toISOString());
    if (!settled) return null;
    await this.emitCommitted(settled);
    await this.deliverRequesterResult(settled);
    await this.settleTaskWaiters(settled);
    return settled;
  }

  private commitTaskTransition(
    task: AgentTaskRecord,
    transition: TaskTransitionContent,
    identity: { expectedRevision?: number; eventId?: string } = {},
  ): AgentTaskRecord {
    return this.store.commitTransition({
      ...transition,
      taskId: task.taskId,
      expectedRevision: identity.expectedRevision ?? task.revision,
      eventId: identity.eventId ?? this.ids.create('evt'),
    });
  }

  private async recoverRemoteTask(task: AgentTaskRecord): Promise<AgentTaskRecord> {
    const remoteTaskId = this.store.getRemoteTaskId(task.taskId);
    if (!remoteTaskId) throw new Error('remote task has not been accepted');
    const snapshot = await this.recoverRemoteState(task, remoteTaskId);
    const terminal = await this.recoverRemoteTerminalResult(task, remoteTaskId, snapshot);
    const recovered = this.store.recoverRemoteSnapshot(task.taskId, task.revision, {
      state: snapshot.state,
      revision: snapshot.revision,
      updatedAt: snapshot.updated,
      retainUntil: snapshot.retainUntil,
      pendingInput: snapshot.pendingInput,
      ...terminal,
    });
    await this.settleTaskWaiters(recovered);
    return recovered;
  }

  private async recoverRemoteState(task: AgentTaskRecord, remoteTaskId: string): Promise<RemoteTaskState> {
    if (!this.peer) throw new Error('remote task recovery is unavailable');
    const snapshot = await this.peer.recoverState(task, remoteTaskId);
    if (
      snapshot.taskId !== remoteTaskId ||
      snapshot.endpoint !== task.targetJid ||
      snapshot.apiVersion !== task.apiVersion ||
      snapshot.manifestHash !== task.manifestHash
    ) {
      throw new Error('invalid remote task recovery response');
    }
    if (snapshot.pendingInput) {
      const pendingErrors = await validateTaskEventPayload('input_required', snapshot.pendingInput);
      if (pendingErrors.length) {
        throw new GatewayError('invalid-arguments', `task event schema validation failed: ${pendingErrors.join('; ')}`);
      }
    }
    return snapshot;
  }

  private async recoverRemoteTerminalResult(
    task: AgentTaskRecord,
    remoteTaskId: string,
    snapshot: RemoteTaskState,
  ): Promise<Pick<RemoteTaskSnapshot, 'result' | 'error' | 'summary'>> {
    if (!snapshot.resultAvailable || !terminalTaskStates.has(snapshot.state)) return {};
    if (!this.peer) throw new Error('remote task recovery is unavailable');
    const recovered = await this.peer.recoverResult(task, remoteTaskId);
    if (recovered.taskId !== remoteTaskId || recovered.revision !== snapshot.revision) {
      throw new Error('invalid remote task result recovery');
    }
    if (recovered.state !== snapshot.state) {
      throw new GatewayError('conflict', 'conflicting remote task result');
    }
    const type = recovered.state === 'completed' ? 'completed' : recovered.state === 'failed' ? 'failed' : 'cancelled';
    if (recovered.result) this.assertResultWithinLimits(recovered.result);
    const payload =
      type === 'completed'
        ? compact({ result: recovered.result, summary: recovered.summary })
        : type === 'failed'
          ? { error: recovered.error }
          : {};
    const errors = await validateTaskEventPayload(type, payload);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `task event schema validation failed: ${errors.join('; ')}`);
    }
    if (recovered.result) await this.validateRemoteResult(task, recovered.result);
    return { result: recovered.result, error: recovered.error, summary: recovered.summary };
  }

  private async validateRemoteResult(task: AgentTaskRecord, result: McpToolResult): Promise<void> {
    this.assertResultWithinLimits(result);
    const agent = this.store.getAgent(task.targetJid, task.apiVersion, true);
    const tool = agent?.tools.find((item) => item.name === task.tool);
    if (tool?.outputSchema && result.structuredContent !== undefined) {
      const errors = await validateJsonBounded(tool.outputSchema, result.structuredContent);
      if (errors.length) {
        throw new GatewayError('invalid-arguments', `output schema validation failed: ${errors.join('; ')}`);
      }
    }
  }

  private targetRuntimeTask(payload: Record<string, unknown>, session: GatewaySession): AgentTaskRecord {
    return this.resolveTaskHandle(String(payload.taskId ?? ''), session, 'target');
  }

  private assertResultWithinLimits(result: McpToolResult): void {
    this.assertJsonWithinLimits(
      result,
      this.limits.maxResultBytes,
      'task result',
      'task result exceeds a configured resource limit',
    );
  }

  private assertJsonWithinLimits(value: unknown, maxBytes: number, label: string, safeMessage?: string): void {
    try {
      assertJsonValueBounded(value, maxBytes, label);
    } catch (error) {
      if (error instanceof SchemaResourceLimitError) {
        throw new GatewayError('capacity', safeMessage ?? `${label} exceeds a configured resource limit`);
      }
      throw error;
    }
  }

  private async emitCommitted(task: AgentTaskRecord): Promise<void> {
    const event = this.store.listEvents(task.taskId, task.revision - 1)[0];
    if (!event || event.revision !== task.revision) throw new Error('committed task event is missing');
    await this.runtime.emit(task, event);
  }

  private resolveAgentHandle(handle: string, session: GatewaySession): string {
    const value = this.store.resolveHandle('agent', handle, session.ownerId, session.contextId);
    if (!value) throw new GatewayError('not-found', 'endpoint not found');
    return value;
  }

  private resolveTaskHandle(
    handle: string,
    session: GatewaySession,
    access: 'tenant' | 'caller' | 'target' = 'tenant',
  ): AgentTaskRecord {
    const taskId = this.store.resolveHandle('task', handle, session.ownerId, session.contextId);
    const task = taskId ? this.store.getTask(taskId) : null;
    const principal = this.sessionPrincipal(session);
    if (!task || !this.hasTaskAccess(task, principal, access)) {
      throw new GatewayError('not-found', 'task not found');
    }
    return task;
  }

  private hasTaskAccess(
    task: AgentTaskRecord,
    principal: GatewayPrincipal,
    access: 'tenant' | 'caller' | 'target',
  ): boolean {
    if (task.tenantId !== principal.tenantId) return false;
    if (access === 'caller') return task.callerJid === principal.bareJid;
    if (access === 'target') return task.targetJid === principal.bareJid;
    return true;
  }

  private sessionPrincipal(session: GatewaySession): GatewayPrincipal {
    return this.runtime.principal(session);
  }

  private async respond(session: GatewaySession, response: GatewayMailboxResponse): Promise<void> {
    await this.runtime.respond(session, response);
  }

  private async settleTaskWaiters(task: AgentTaskRecord): Promise<void> {
    if (task.state !== 'input_required' && !terminalTaskStates.has(task.state)) return;
    for (const waiter of this.store.listTaskWaiters(task.taskId)) {
      const session = { ownerId: waiter.ownerId, contextId: waiter.contextId };
      const handle = this.store.issueHandle('task', task.taskId, waiter.ownerId, waiter.contextId, task.retainUntil);
      const response: GatewayMailboxResponse =
        task.state === 'failed'
          ? {
              requestId: waiter.requestId,
              ok: false,
              error: {
                code: task.error?.code ?? 'gateway-error',
                message: task.error?.message ?? 'Task failed',
              },
            }
          : {
              requestId: waiter.requestId,
              ok: true,
              result: this.taskForModel(task, handle),
            };
      await this.respond(session, response);
      this.store.removeTaskWaiter(task.taskId, waiter.requestId);
    }
  }

  private async deliverRequesterResult(task: AgentTaskRecord): Promise<void> {
    const delivery = this.store.getTaskDelivery(task.taskId);
    if (!delivery || delivery.deliveredAt || !task.result) return;
    const text = resultText(task.result);
    if (!text) return;
    if (!this.requesterDelivery) return;
    try {
      await this.requesterDelivery.deliver(task, delivery, text);
      this.store.markTaskDelivered(task.taskId);
    } catch {
      // The task result is already committed. Leave delivery pending so sweep()
      // retries with the same stable message ID after a crash or transient error.
    }
  }

  private taskForModel(task: AgentTaskRecord, handle: string): Record<string, unknown> {
    return taskForModel(task, handle, this.store.getTaskDelivery(task.taskId));
  }
}

function safeToolForModel(tool: AgentTaskRecord extends never ? never : import('@agent-xmpp/protocol').RegisteredTool) {
  return compact({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    execution: tool.execution,
    _meta: tool._meta,
    xmpp: tool.xmpp,
  });
}

function taskForModel(
  task: AgentTaskRecord,
  handle: string,
  delivery?: import('./ports.js').AgentTaskDelivery,
): Record<string, unknown> {
  return compact({
    taskId: handle,
    status: task.state,
    revision: task.revision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    deadline: task.deadline,
    retainUntil: task.retainUntil,
    pendingInput: task.pendingInput,
    result: task.result,
    structuredContent: task.result?.structuredContent,
    error: task.error,
    summary: task.summary,
    requesterDelivery: delivery ? { status: delivery.deliveredAt ? 'sent' : 'pending' } : undefined,
  });
}

function transitionFromWireEvent(event: RemoteTaskEvent): TaskTransitionContent {
  return {
    type: event.type,
    state: event.type === 'status' ? (event.payload.state as AgentTaskState) : EVENT_STATES[event.type],
    payload: event.payload,
    result: event.type === 'completed' ? normalizeResult(event.payload.result) : undefined,
    error: event.type === 'failed' ? normalizeError(event.payload.error) : undefined,
    pendingInput:
      event.type === 'input_required'
        ? {
            requestId: String(event.payload.requestId),
            question: String(event.payload.question),
            inputSchema: event.payload.inputSchema as Record<string, unknown>,
            createdAt: String(event.payload.createdAt),
            expiresAt: optionalString(event.payload.expiresAt),
          }
        : undefined,
  };
}

function normalizeResult(value: unknown): McpToolResult {
  if (value && typeof value === 'object' && Array.isArray((value as McpToolResult).content)) {
    return value as McpToolResult;
  }
  const response =
    value && typeof value === 'object' && typeof (value as { response?: unknown }).response === 'string'
      ? String((value as { response: string }).response)
      : typeof value === 'string'
        ? value
        : JSON.stringify(value);
  return {
    content: [{ type: 'text', text: response }],
    structuredContent: value,
    isError: false,
  };
}

function normalizeError(value: unknown): AgentTaskError {
  const object = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    code: typeof object.code === 'string' ? object.code : 'internal-error',
    message: typeof object.message === 'string' ? object.message : 'Task failed',
    retryable: object.retryable === true,
    details:
      object.details && typeof object.details === 'object' ? (object.details as Record<string, unknown>) : undefined,
  };
}

function resultText(result: McpToolResult): string | undefined {
  const text = result.content.find((item) => item.type === 'text')?.text;
  return typeof text === 'string' ? text : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function isOpaqueId(value: string): boolean {
  return /^[A-Za-z0-9._~-]{22,128}$/.test(value);
}

function toWireId(requestId: string): string {
  if (/^[A-Za-z0-9._~-]{22,128}$/.test(requestId)) return requestId;
  return `req-${randomBytes(16).toString('base64url')}`;
}

async function assertEventPayload(
  type: 'status' | 'progress' | 'input_required' | 'completed' | 'failed' | 'cancelled',
  payload: unknown,
): Promise<void> {
  const errors = await validateTaskEventPayload(type, payload);
  if (errors.length) {
    throw new GatewayError('invalid-arguments', `task event schema validation failed: ${errors.join('; ')}`);
  }
}

function resolveLimits(supplied: GatewayEngineOptions['limits']): GatewayLimits {
  const limits: GatewayLimits = {
    ...DEFAULT_LIMITS,
    ...supplied,
    rateLimits: { ...DEFAULT_LIMITS.rateLimits, ...supplied?.rateLimits },
  };
  for (const [name, value] of Object.entries(limits).filter(([name]) => name !== 'rateLimits')) {
    if (!Number.isSafeInteger(value) || Number(value) <= 0) {
      throw new Error(`gateway limit ${name} must be a positive integer`);
    }
  }
  for (const [operation, value] of Object.entries(limits.rateLimits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`gateway ${operation} rate limit must be a positive integer`);
    }
  }
  return limits;
}
