import { randomBytes } from 'node:crypto';

import {
  AGENT_TASK_NS,
  bareJid,
  terminalTaskStates,
  type AgentApiManifest,
  type AgentTaskEventType,
  type AgentTaskError,
  type AgentTaskRecord,
  type AgentTaskState,
  type GatewayMailboxRequest,
  type GatewayMailboxResponse,
  type McpToolResult,
  type StartAgentToolInput,
} from '@agent-xmpp/protocol';
import {
  buildTaskCancellation,
  buildTaskInput,
  buildTaskInvocation,
  buildTaskResultRequest,
  buildTaskStateRequest,
  isOpaqueId,
  parseAcceptedResult,
  parseTaskActionResult,
  parseTaskResult,
  parseTaskStateResult,
  type Element,
  type ParsedTaskInvocation,
  type TaskStateSnapshot,
  type TaskWireEvent,
} from '@agent-xmpp/gateway';

import { deliverAgentInbound } from '../../agent-inbound/index.js';
import { readSessionRouting, type SessionRouting } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { GatewayError, normalizeGatewayError } from './errors.js';
import { getAgentGroupByXmppJid, getXmppAgentIdentity } from './identity.js';
import { getOrchestratorAgentByGroupId } from './orchestrator-store.js';
import type { GatewayAuthorizationPolicy, GatewayPrincipal } from './policy.js';
import { canonicalJson, digestJson, validateJsonBounded, validateTaskEventPayload } from './schema.js';
import {
  randomId,
  type DispatchRow,
  type RemoteTaskSnapshot,
  type TaskTransition,
  XmppAgentGatewayStore,
} from './store.js';
import { type AgentTaskTransport, XmppAgentTaskTransport } from './task-transport.js';

const RETENTION_MS = 24 * 60 * 60 * 1_000;
const MAX_ACTIVE_TASKS_PER_ENDPOINT = 100;
const DEFERRED = Symbol('deferred gateway response');
const EVENT_STATES: Partial<Record<AgentTaskEventType, AgentTaskState>> = {
  input_required: 'input_required',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
};
type TaskTransitionContent = Omit<TaskTransition, 'taskId' | 'expectedRevision' | 'eventId'>;

export class XmppAgentGatewayService {
  constructor(
    readonly store = new XmppAgentGatewayStore(),
    private readonly transport: AgentTaskTransport = new XmppAgentTaskTransport(),
    private readonly policy?: GatewayAuthorizationPolicy,
    private readonly resolveRequesterRoute: (
      agentGroupId: string,
      sessionId: string,
    ) => SessionRouting | undefined = readSessionRouting,
    private readonly remoteIq?: (stanza: Element) => Promise<Element>,
  ) {}

  async handle(request: GatewayMailboxRequest, session: Session): Promise<void> {
    try {
      const result = await this.executeMailbox(request, session);
      if (result === DEFERRED) return;
      await this.respond(session, request.requestId, { requestId: request.requestId, ok: true, result });
    } catch (error) {
      const failure = normalizeGatewayError(error);
      await this.respond(session, request.requestId, {
        requestId: request.requestId,
        ok: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  }

  async acceptInvocation(input: ParsedTaskInvocation, principal: GatewayPrincipal): Promise<AgentTaskRecord> {
    if (!isOpaqueId(input.requestId)) throw new GatewayError('invalid-arguments', 'invalid request ID');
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
    if (input.deadline) {
      const deadline = new Date(input.deadline).getTime();
      if (!Number.isFinite(deadline)) throw new GatewayError('invalid-arguments', 'deadline is invalid');
      if (deadline <= Date.now()) throw new GatewayError('invalid-arguments', 'deadline is expired');
      const maximum = tool.xmpp?.maximumTimeoutSeconds;
      if (maximum && deadline > Date.now() + maximum * 1_000) {
        throw new GatewayError('invalid-arguments', 'deadline exceeds the tool maximum');
      }
    }
    const errors = await validateJsonBounded(tool.inputSchema, input.arguments);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `argument schema validation failed: ${errors.join('; ')}`);
    }
    const active = this.activeTaskCount(input.toJid);
    if (active >= MAX_ACTIVE_TASKS_PER_ENDPOINT) {
      throw new GatewayError('capacity', 'endpoint task capacity exhausted');
    }
    const retainUntil = new Date(Date.now() + RETENTION_MS).toISOString();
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
      dispatch: { kind: 'task_invoke', payload: { arguments: input.arguments } },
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
  ): Promise<AgentTaskRecord> {
    const task = this.authorizedTask(taskId, principal, targetJid);
    if (!task) throw new GatewayError('not-found', 'task not found');
    return this.transitionAndDeliver(task, expectedRevision, 'cancelling', 'task_cancel', compact({ reason }));
  }

  async provideInputFromWire(
    taskId: string,
    requestId: string,
    expectedRevision: number,
    input: unknown,
    principal: GatewayPrincipal,
    targetJid: string,
  ): Promise<AgentTaskRecord> {
    const task = this.authorizedTask(taskId, principal, targetJid);
    if (!task || task.pendingInput?.requestId !== requestId) {
      throw new GatewayError('not-found', 'input request not found');
    }
    if (task.pendingInput.expiresAt && new Date(task.pendingInput.expiresAt).getTime() <= Date.now()) {
      throw new GatewayError('conflict', 'input request conflict');
    }
    const errors = await validateJsonBounded(task.pendingInput.inputSchema, input);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `input schema validation failed: ${errors.join('; ')}`);
    }
    return this.transitionAndDeliver(task, expectedRevision, 'running', 'task_input', { requestId, input });
  }

  async acceptRemoteEvent(event: TaskWireEvent): Promise<void> {
    const task = await this.admitRemoteEvent(event);
    if (!task) return;
    await this.validateRemoteEventPayload(task, event);
    await this.commitWireEvent(task, event);
  }

  private async admitRemoteEvent(event: TaskWireEvent): Promise<AgentTaskRecord | undefined> {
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

  private async validateRemoteEventPayload(task: AgentTaskRecord, event: TaskWireEvent): Promise<void> {
    const errors = await validateTaskEventPayload(event.type, event.payload);
    if (errors.length) {
      throw new GatewayError('invalid-arguments', `task event schema validation failed: ${errors.join('; ')}`);
    }
    if (event.type === 'completed') {
      await this.validateRemoteResult(task, normalizeResult(event.payload.result));
    }
  }

  async dispatchOutbox(): Promise<void> {
    for (const row of this.store.dueDispatches()) {
      const task = this.store.getTask(row.taskId);
      if (!task) {
        this.store.acknowledgeDispatch(row.dispatchId);
        continue;
      }
      try {
        const targetGroup = getAgentGroupId(task.targetJid);
        if (targetGroup) await this.dispatchLocal(row, task, targetGroup);
        else await this.dispatchRemote(row, task);
        this.store.acknowledgeDispatch(row.dispatchId);
        if (targetGroup && task.state === 'accepted') await this.markRunning(task);
      } catch (error) {
        this.store.retryDispatch(row.dispatchId, row.attempts, error instanceof Error ? error.message : String(error));
      }
    }
  }

  private async dispatchRemote(row: DispatchRow, task: AgentTaskRecord): Promise<void> {
    if (!this.remoteIq) throw new Error('remote IQ dispatch is unavailable');
    if (row.kind === 'task_invoke') {
      const response = await this.remoteIq(buildTaskInvocation(task));
      const accepted = parseAcceptedResult(response);
      if (!accepted || accepted.requestId !== task.requestId) throw new Error('invalid remote task acceptance');
      this.store.setRemoteTaskId(task.taskId, accepted.taskId, accepted.retainUntil);
      return;
    }
    const remoteTaskId = this.store.getRemoteTaskId(task.taskId);
    if (!remoteTaskId) throw new Error('remote task has not been accepted');
    const expectedRevision = Number(row.payload.expectedRevision);
    const response =
      row.kind === 'task_cancel'
        ? await this.remoteIq(
            buildTaskCancellation(task, remoteTaskId, expectedRevision, optionalString(row.payload.reason)),
          )
        : await this.remoteIq(
            buildTaskInput(
              task,
              remoteTaskId,
              String(row.payload.requestId ?? ''),
              expectedRevision,
              row.payload.input,
            ),
          );
    const accepted = parseTaskActionResult(response, row.kind === 'task_cancel' ? 'cancel-accepted' : 'input-accepted');
    if (!accepted || accepted.taskId !== remoteTaskId || accepted.revision !== expectedRevision + 1) {
      throw new Error('invalid remote task action acceptance');
    }
  }

  private async dispatchLocal(row: DispatchRow, task: AgentTaskRecord, targetGroup: string): Promise<void> {
    const { session } = await import('../../session-manager.js').then(({ resolveTaskSession }) =>
      resolveTaskSession(targetGroup, task.taskId),
    );
    const taskHandle = this.store.issueHandle('task', task.taskId, targetGroup, session.id, task.retainUntil);
    const modelTask = {
      ...task,
      taskId: taskHandle,
      callerJid: undefined,
      targetJid: undefined,
      tenantId: undefined,
    };
    await this.transport.deliver(task, row.kind, { ...row.payload, task: modelTask }, row.stableMessageId);
  }

  private async markRunning(task: AgentTaskRecord): Promise<void> {
    const payload = { state: 'running', updatedAt: new Date().toISOString() };
    await assertEventPayload('status', payload);
    const running = this.commitTaskTransition(task, {
      type: 'status',
      state: 'running',
      payload,
    });
    await this.emitCommitted(running);
  }

  sweep(): void {
    this.store.sweep();
  }

  private async executeMailbox(request: GatewayMailboxRequest, session: Session): Promise<unknown | typeof DEFERRED> {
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
    session: Session,
  ): { endpoints: Record<string, unknown>[] } {
    const retainUntil = new Date(Date.now() + RETENTION_MS).toISOString();
    return {
      endpoints: this.store
        .discover(principal.tenantId, String(payload.query ?? ''), Number(payload.limit ?? 10))
        .map((endpoint) => ({
          ...endpoint,
          endpointId: this.store.issueHandle(
            'agent',
            endpoint.xmpp.jid,
            session.agent_group_id,
            session.id,
            retainUntil,
          ),
          xmpp: undefined,
        })),
    };
  }

  private describeFromMailbox(
    payload: Record<string, unknown>,
    principal: GatewayPrincipal,
    session: Session,
  ): Record<string, unknown> {
    const agent = this.endpointFromMailbox(payload, principal, session);
    return {
      endpointId: String(payload.endpointId),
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
    session: Session,
  ): Record<string, unknown> {
    const agent = this.endpointFromMailbox(payload, principal, session);
    return { tools: agent.tools.map(safeToolForModel) };
  }

  private endpointFromMailbox(payload: Record<string, unknown>, principal: GatewayPrincipal, session: Session) {
    const jid = this.resolveAgentHandle(String(payload.endpointId ?? ''), session);
    const agent = this.store.getAgent(jid, optionalString(payload.apiVersion));
    if (!agent || agent.tenantId !== principal.tenantId) {
      throw new GatewayError('not-found', 'endpoint not found');
    }
    return agent;
  }

  private readTaskFromMailbox(payload: Record<string, unknown>, session: Session): Record<string, unknown> {
    const taskHandle = String(payload.taskId ?? '');
    const task = this.resolveTaskHandle(taskHandle, session);
    return taskForModel(task, taskHandle);
  }

  private async cancelFromMailbox(payload: Record<string, unknown>, session: Session): Promise<unknown> {
    const { task, taskHandle } = this.callerTaskFromMailbox(payload, session);
    if (!getAgentGroupId(task.targetJid) && !this.store.getRemoteTaskId(task.taskId)) {
      throw new Error('remote task has not been accepted');
    }
    return this.forwardCallerTaskAction(task, taskHandle, 'cancelling', 'task_cancel', {
      reason: optionalString(payload.reason),
    });
  }

  private async answerInputFromMailbox(payload: Record<string, unknown>, session: Session): Promise<unknown> {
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
    session: Session,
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
    if (!getAgentGroupId(task.targetJid)) {
      this.store.enqueueDispatch(
        task.taskId,
        kind,
        { expectedRevision: task.revision, ...payload },
        kind === 'task_cancel' ? `cancel-${task.revision}` : `input-${task.revision}-${String(payload.requestId)}`,
      );
      return taskForModel(task, taskHandle);
    }
    const updated = await this.transitionAndDeliver(task, task.revision, state, kind, payload);
    return taskForModel(updated, taskHandle);
  }

  private async startLocalTask(
    input: StartAgentToolInput,
    requestId: string,
    session: Session,
    wait: boolean,
  ): Promise<Record<string, unknown> | typeof DEFERRED> {
    const principal = this.sessionPrincipal(session);
    const targetJid = this.resolveAgentHandle(input.endpointId, session);
    const agent = this.store.getAgent(targetJid, input.apiVersion);
    if (!agent || agent.tenantId !== principal.tenantId) throw new GatewayError('not-found', 'endpoint not found');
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
          ? new Date(Date.now() + Math.max(1, input.timeoutSeconds) * 1_000).toISOString()
          : undefined,
      },
      principal,
    );
    if (input.delivery === 'requester') {
      const route = this.resolveRequesterRoute(session.agent_group_id, session.id);
      if (!route) throw new Error('requester delivery route is unavailable');
      this.store.setTaskDelivery(task.taskId, { ...route, instance: route.channelType });
    }
    const handle = this.store.issueHandle('task', task.taskId, session.agent_group_id, session.id, task.retainUntil);
    if (wait) {
      if (task.state === 'completed' || task.state === 'input_required' || task.state === 'cancelled') {
        return taskForModel(task, handle);
      }
      if (task.state === 'failed') {
        throw new GatewayError('gateway-error', task.error?.message ?? 'Task failed');
      }
      this.store.addTaskWaiter(task.taskId, requestId, session.agent_group_id, session.id);
      return DEFERRED;
    }
    return { taskId: handle, status: task.state, revision: task.revision };
  }

  private async runtimeProgress(payload: Record<string, unknown>, session: Session): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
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

  private async runtimeInput(payload: Record<string, unknown>, session: Session): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const now = new Date().toISOString();
    const pending = {
      requestId: randomId('input'),
      question: String(payload.question ?? ''),
      inputSchema: payload.inputSchema as Record<string, unknown>,
      createdAt: now,
      expiresAt: optionalString(payload.expiresAt),
    };
    await validateJsonBounded(pending.inputSchema, {});
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'input_required',
      state: 'input_required',
      payload: pending,
      pendingInput: pending,
    });
  }

  private async runtimeComplete(payload: Record<string, unknown>, session: Session): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const result = normalizeResult(payload.result);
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

  private async runtimeFail(payload: Record<string, unknown>, session: Session): Promise<unknown> {
    const task = this.targetRuntimeTask(payload, session);
    const error = normalizeError(payload.error ?? payload);
    return this.commitRuntimeEvent(task, String(payload.taskId), {
      type: 'failed',
      state: 'failed',
      payload: { error },
      error,
    });
  }

  private async runtimeCancelled(payload: Record<string, unknown>, session: Session): Promise<unknown> {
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
  ): Promise<AgentTaskRecord> {
    const eventPayload = { state, updatedAt: new Date().toISOString() };
    await assertEventPayload('status', eventPayload);
    const updated = this.commitTaskTransition(
      task,
      {
        type: 'status',
        state,
        payload: eventPayload,
        pendingInput: state === 'running' ? null : undefined,
      },
      { expectedRevision },
    );
    await this.transport.deliver(updated, kind, payload);
    return updated;
  }

  private async commitRuntimeEvent(
    task: AgentTaskRecord,
    modelTaskId: string,
    transition: Omit<TaskTransition, 'taskId' | 'expectedRevision' | 'eventId'>,
    deliverRequester = false,
  ): Promise<unknown> {
    await assertEventPayload(transition.type, transition.payload);
    const updated = this.commitTaskTransition(task, transition);
    await this.emitCommitted(updated);
    if (deliverRequester) await this.deliverRequesterResult(updated);
    await this.settleTaskWaiters(updated);
    return taskForModel(updated, modelTaskId);
  }

  private async commitWireEvent(task: AgentTaskRecord, event: TaskWireEvent): Promise<void> {
    const updated = this.commitTaskTransition(task, transitionFromWireEvent(event), { eventId: event.eventId });
    await this.settleTaskWaiters(updated);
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
      eventId: identity.eventId ?? randomId('evt'),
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

  private async recoverRemoteState(task: AgentTaskRecord, remoteTaskId: string): Promise<TaskStateSnapshot> {
    if (!this.remoteIq) throw new Error('remote IQ recovery is unavailable');
    const stateResponse = await this.remoteIq(buildTaskStateRequest(task, remoteTaskId));
    const snapshot = parseTaskStateResult(stateResponse);
    if (
      !snapshot ||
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
    snapshot: TaskStateSnapshot,
  ): Promise<Pick<RemoteTaskSnapshot, 'result' | 'error' | 'summary'>> {
    if (!snapshot.resultAvailable || !terminalTaskStates.has(snapshot.state)) return {};
    if (!this.remoteIq) throw new Error('remote IQ recovery is unavailable');
    const resultResponse = await this.remoteIq(buildTaskResultRequest(task, remoteTaskId));
    const recovered = parseTaskResult(resultResponse);
    if (!recovered || recovered.taskId !== remoteTaskId || recovered.revision !== snapshot.revision) {
      throw new Error('invalid remote task result recovery');
    }
    if (recovered.state !== snapshot.state) {
      throw new GatewayError('conflict', 'conflicting remote task result');
    }
    const type = recovered.state === 'completed' ? 'completed' : recovered.state === 'failed' ? 'failed' : 'cancelled';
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
    const agent = this.store.getAgent(task.targetJid, task.apiVersion, true);
    const tool = agent?.tools.find((item) => item.name === task.tool);
    if (tool?.outputSchema && result.structuredContent !== undefined) {
      const errors = await validateJsonBounded(tool.outputSchema, result.structuredContent);
      if (errors.length) {
        throw new GatewayError('invalid-arguments', `output schema validation failed: ${errors.join('; ')}`);
      }
    }
  }

  private targetRuntimeTask(payload: Record<string, unknown>, session: Session): AgentTaskRecord {
    return this.resolveTaskHandle(String(payload.taskId ?? ''), session, 'target');
  }

  private async emitCommitted(task: AgentTaskRecord): Promise<void> {
    const event = this.store.listEvents(task.taskId, task.revision - 1)[0];
    if (!event || event.revision !== task.revision) throw new Error('committed task event is missing');
    await this.transport.emit(task, event);
  }

  private resolveAgentHandle(handle: string, session: Session): string {
    const value = this.store.resolveHandle('agent', handle, session.agent_group_id, session.id);
    if (!value) throw new GatewayError('not-found', 'endpoint not found');
    return value;
  }

  private resolveTaskHandle(
    handle: string,
    session: Session,
    access: 'tenant' | 'caller' | 'target' = 'tenant',
  ): AgentTaskRecord {
    const taskId = this.store.resolveHandle('task', handle, session.agent_group_id, session.id);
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

  private sessionPrincipal(session: Session): GatewayPrincipal {
    const identity = getXmppAgentIdentity(session.agent_group_id);
    if (!identity) throw new GatewayError('forbidden', 'calling agent has no XMPP identity');
    return {
      bareJid: identity.jid,
      fullJid: identity.jid,
      tenantId: getOrchestratorAgentByGroupId(session.agent_group_id)?.tenant_id ?? 'default',
      locality: 'local',
      known: true,
    };
  }

  private activeTaskCount(targetJid: string): number {
    return this.store.activeTaskCount(targetJid);
  }

  private async respond(session: Session, requestId: string, response: GatewayMailboxResponse): Promise<void> {
    try {
      await deliverAgentInbound({
        session,
        wake: false,
        message: {
          id: `gateway-response-${requestId}`,
          kind: 'system',
          timestamp: new Date().toISOString(),
          platformId: null,
          channelType: null,
          threadId: null,
          content: JSON.stringify({ action: 'xmpp_agent_gateway_response', requestId, response }),
          trigger: 0,
        },
      });
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint failed: messages_in.id')) throw error;
    }
  }

  private async settleTaskWaiters(task: AgentTaskRecord): Promise<void> {
    if (task.state !== 'input_required' && !terminalTaskStates.has(task.state)) return;
    for (const waiter of this.store.listTaskWaiters(task.taskId)) {
      const session = { id: waiter.sessionId, agent_group_id: waiter.agentGroupId } as Session;
      const handle = this.store.issueHandle(
        'task',
        task.taskId,
        waiter.agentGroupId,
        waiter.sessionId,
        task.retainUntil,
      );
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
              result: taskForModel(task, handle),
            };
      await this.respond(session, waiter.requestId, response);
      this.store.removeTaskWaiter(task.taskId, waiter.requestId);
    }
  }

  private async deliverRequesterResult(task: AgentTaskRecord): Promise<void> {
    const delivery = this.store.getTaskDelivery(task.taskId);
    if (!delivery || delivery.deliveredAt || !task.result) return;
    const text = resultText(task.result);
    if (!text) return;
    await this.transport.deliverResultToRequester(task, delivery, text);
    this.store.markTaskDelivered(task.taskId);
  }
}

function getAgentGroupId(jid: string): string | undefined {
  return getAgentGroupByXmppJid(jid)?.id;
}

function safeToolForModel(tool: AgentTaskRecord extends never ? never : import('@agent-xmpp/protocol').RegisteredTool) {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  };
}

function taskForModel(task: AgentTaskRecord, handle: string): Record<string, unknown> {
  return compact({
    taskId: handle,
    status: task.state,
    revision: task.revision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    deadline: task.deadline,
    retainUntil: task.retainUntil,
    pendingInput: task.pendingInput,
    structuredContent: task.result?.structuredContent,
    error: task.error,
    summary: task.summary,
  });
}

function transitionFromWireEvent(event: TaskWireEvent): TaskTransitionContent {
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
