import type {
  AgentApiManifest,
  AgentTaskError,
  AgentTaskEvent,
  AgentTaskEventType,
  AgentTaskRecord,
  AgentTaskState,
  McpToolResult,
  PendingTaskInput,
  RegisteredAgent,
  RegisteredTool,
  VirtualMcpEndpoint,
} from '@agent-xmpp/protocol';

export const GATEWAY_ACTIONS = [
  'agent_api.register',
  'agents.discover_endpoints',
  'agents.describe_endpoint',
  'agents.list_tools',
  'agents.start_tool',
  'agents.call_tool',
  'agents.get_task',
  'agents.get_result',
  'agents.cancel_task',
  'agents.answer_input',
  'task.report_progress',
  'task.request_input',
  'task.complete',
  'task.fail',
  'task.cancelled',
] as const;

export type GatewayAction = (typeof GATEWAY_ACTIONS)[number];

export interface GatewayMailboxRequest {
  requestId: string;
  action: GatewayAction;
  payload: Record<string, unknown>;
}

export interface GatewayMailboxResponse {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface StartAgentToolInput {
  endpointId: string;
  tool: string;
  arguments: Record<string, unknown>;
  delivery?: 'caller' | 'requester';
  apiVersion?: string;
  timeoutSeconds?: number;
  idempotencyKey?: string;
}

export interface GatewayPrincipal {
  bareJid: string;
  fullJid: string;
  tenantId: string;
  locality: 'local' | 'federated';
  known: boolean;
}

export interface GatewayAuthorization {
  principal(authenticatedSender: string): GatewayPrincipal;
  maySee(principal: GatewayPrincipal, endpointTenant: string): boolean;
  mayInvoke(principal: GatewayPrincipal, endpointTenant: string): boolean;
  /** XEP-0054 public profile — local senders may read; federated uses maySee. */
  mayReadPublicProfile(principal: GatewayPrincipal, endpointTenant: string): boolean;
  maySelfRegister(principal: GatewayPrincipal, endpointJid: string): boolean;
  mayAdmin(principal: GatewayPrincipal): boolean;
  mayRunTool(principal: GatewayPrincipal, tool: RegisteredTool): boolean;
}

export interface GatewaySession {
  ownerId: string;
  contextId: string;
}

export type RuntimeCommandKind = 'task_invoke' | 'task_cancel' | 'task_input';

export interface RuntimeEndpoint {
  id: string;
}

export interface AgentRuntime {
  principal(session: GatewaySession): GatewayPrincipal;
  resolveLocalEndpoint(jid: string): RuntimeEndpoint | undefined;
  resolveTaskSession(endpoint: RuntimeEndpoint, taskId: string): Promise<GatewaySession>;
  dispatch(
    task: AgentTaskRecord,
    command: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableMessageId?: string,
  ): Promise<void>;
  emit(task: AgentTaskRecord, event: AgentTaskEvent): Promise<void>;
  respond(session: GatewaySession, response: GatewayMailboxResponse): Promise<void>;
}

export interface RequesterDeliveryRoute {
  channelType: string;
  platformId: string;
  threadId: string | null;
  instance: string;
  sourceMessageId: string;
}

export interface RequesterDeliveryExtension {
  resolveRoute(session: GatewaySession): RequesterDeliveryRoute | undefined;
  deliver(task: AgentTaskRecord, route: AgentTaskDelivery, text: string): Promise<void>;
}

export interface TaskInvocation {
  requestId: string;
  tool: string;
  apiVersion: string;
  manifestHash: string;
  callerJid: string;
  notificationJid: string;
  toJid: string;
  arguments: unknown;
  deadline?: string;
}

export interface RemoteTaskEvent {
  taskId: string;
  eventId: string;
  revision: number;
  type: AgentTaskEventType;
  from: string;
  to: string;
  payload: Record<string, unknown>;
}

export interface RemoteTaskAcceptance {
  requestId: string;
  taskId: string;
  revision: 0;
  created: string;
  retainUntil: string;
}

export interface RemoteTaskState {
  taskId: string;
  endpoint: string;
  state: AgentTaskState;
  revision: number;
  apiVersion: string;
  manifestHash: string;
  created: string;
  updated: string;
  retainUntil: string;
  deadline?: string;
  resultAvailable: boolean;
  pendingInput?: PendingTaskInput;
}

export interface RemoteTaskResult {
  taskId: string;
  state: Extract<AgentTaskState, 'cancelled' | 'failed' | 'completed'>;
  revision: number;
  result?: McpToolResult;
  error?: AgentTaskError;
  summary?: string;
}

export interface PeerTaskTransport {
  invoke(task: AgentTaskRecord): Promise<RemoteTaskAcceptance>;
  cancel(task: AgentTaskRecord, remoteTaskId: string, expectedRevision: number, reason?: string): Promise<number>;
  provideInput(
    task: AgentTaskRecord,
    remoteTaskId: string,
    requestId: string,
    expectedRevision: number,
    input: unknown,
  ): Promise<number>;
  recoverState(task: AgentTaskRecord, remoteTaskId: string): Promise<RemoteTaskState>;
  recoverResult(task: AgentTaskRecord, remoteTaskId: string): Promise<RemoteTaskResult>;
}

export interface AgentTaskDelivery {
  channelType: string;
  platformId: string;
  threadId: string | null;
  instance: string;
  deliveryId: string;
  sourceMessageId: string;
  deliveredAt?: string;
}

export interface AgentTaskWaiter {
  requestId: string;
  ownerId: string;
  contextId: string;
}

export interface TaskAdmission {
  callerJid: string;
  notificationJid: string;
  targetJid: string;
  tenantId: string;
  requestId: string;
  fingerprint: string;
  tool: string;
  apiVersion: string;
  manifestHash: string;
  arguments: unknown;
  callerSessionId?: string;
  deadline?: string;
  retainUntil: string;
  capacity?: {
    maxActiveTasksPerEndpoint: number;
    maxRetainedTasksPerEndpoint: number;
    now: string;
  };
  requesterDelivery?: RequesterDeliveryRoute;
  dispatch: {
    kind: string;
    payload: Record<string, unknown>;
  };
}

export interface AdmissionResult {
  task: AgentTaskRecord;
  replay: boolean;
}

export interface InvocationReplay {
  fingerprint: string;
  task: AgentTaskRecord;
}

export interface InputRequestRecord {
  requestId: string;
  input?: unknown;
  expectedRevision?: number;
  acceptedRevision?: number;
}

export interface CancellationRecord {
  fingerprint: string;
  expectedRevision: number;
  acceptedRevision: number;
}

export interface SweepResult {
  expiredTasks: number;
  expiredInputs: number;
  retainedTasks: number;
  deletedRows: number;
  settledTasks: AgentTaskRecord[];
}

export interface DispatchRow {
  dispatchId: string;
  taskId: string;
  stableMessageId: string;
  kind: RuntimeCommandKind;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface TaskTransition {
  taskId: string;
  expectedRevision: number;
  eventId: string;
  type: AgentTaskEventType;
  state?: AgentTaskState;
  payload: Record<string, unknown>;
  result?: McpToolResult;
  error?: AgentTaskError;
  summary?: string;
  pendingInput?: PendingTaskInput | null;
  pendingInputCapacity?: {
    maxPendingInputsPerEndpoint: number;
  };
  inputAnswer?: {
    requestId: string;
    input: unknown;
    answeredAt: string;
  };
  cancellationAcceptance?: {
    fingerprint: string;
  };
}

export interface RemoteTaskSnapshot {
  state: AgentTaskState;
  revision: number;
  updatedAt: string;
  retainUntil: string;
  pendingInput?: PendingTaskInput;
  result?: McpToolResult;
  error?: AgentTaskError;
  summary?: string;
}

export interface RegistrationVersion {
  version: string;
  manifestHash: string;
  active: boolean;
  removed: boolean;
  removable: boolean;
}

export interface GatewayRepository {
  registerManifest(value: unknown, tenantId: string): RegisteredAgent;
  activateManifest(jid: string, version: string, hash: string): RegisteredAgent;
  deactivateEndpoint(jid: string): void;
  registrationStatus(jid: string): {
    jid: string;
    activeVersion?: string;
    versions: RegistrationVersion[];
  } | null;
  removeVersion(jid: string, version: string): void;
  removeEndpoint(jid: string): void;
  getAgent(jid: string, version?: string, includeInactive?: boolean): RegisteredAgent | null;
  listAgents(tenantId: string): RegisteredAgent[];
  discover(tenantId: string, query: string, limit?: number): VirtualMcpEndpoint[];
  getInvocationReplay(callerJid: string, targetJid: string, requestId: string): InvocationReplay | null;
  admitTask(admission: TaskAdmission): AdmissionResult;
  getTask(taskId: string): AgentTaskRecord | null;
  getTaskByWireId(taskId: string): AgentTaskRecord | null;
  setRemoteTaskId(taskId: string, remoteTaskId: string, retainUntil: string): AgentTaskRecord;
  getRemoteTaskId(taskId: string): string | null;
  recoverRemoteSnapshot(taskId: string, expectedRevision: number, snapshot: RemoteTaskSnapshot): AgentTaskRecord;
  activeTaskCount(targetJid: string): number;
  commitTransition(transition: TaskTransition): AgentTaskRecord;
  getInputRequest(taskId: string, requestId: string): InputRequestRecord | null;
  getCancellation(taskId: string): CancellationRecord | null;
  listEvents(taskId: string, afterRevision?: number): AgentTaskEvent[];
  dueDispatches(now?: string, limit?: number): DispatchRow[];
  enqueueDispatch(
    taskId: string,
    kind: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableSuffix: string,
  ): void;
  acknowledgeDispatch(dispatchId: string): void;
  retryDispatch(dispatchId: string, attempts: number, error: string): void;
  issueHandle(kind: 'agent' | 'task', objectId: string, ownerId: string, contextId: string, expiresAt: string): string;
  resolveHandle(kind: 'agent' | 'task', handle: string, ownerId: string, contextId: string): string | null;
  addTaskWaiter(taskId: string, requestId: string, ownerId: string, contextId: string): void;
  listTaskWaiters(taskId: string): AgentTaskWaiter[];
  removeTaskWaiter(taskId: string, requestId: string): void;
  setTaskDelivery(taskId: string, delivery: Omit<AgentTaskDelivery, 'deliveredAt'>): void;
  getTaskDelivery(taskId: string): AgentTaskDelivery | undefined;
  listPendingTaskDeliveries(limit?: number): AgentTaskRecord[];
  markTaskDelivered(taskId: string): void;
  settleExpiredTask(taskId: string, now: string): AgentTaskRecord | null;
  sweep(now?: string): SweepResult;
}

export interface GatewayClock {
  now(): Date;
}

export interface GatewayIdGenerator {
  create(prefix: 'task' | 'evt' | 'input' | 'dispatch' | 'agent' | 'req'): string;
}

export interface GatewayLimits {
  retentionMs: number;
  maxActiveTasksPerEndpoint: number;
  maxRetainedTasksPerEndpoint: number;
  maxPendingInputsPerEndpoint: number;
  maxJsonBytes: number;
  maxResultBytes: number;
  rateLimitWindowMs: number;
  maxRateLimitSubjects: number;
  rateLimits: GatewayRateLimits;
}

export type GatewayRateLimitOperation =
  | 'registration'
  | 'discovery'
  | 'search'
  | 'schema'
  | 'invocation'
  | 'progress'
  | 'input'
  | 'cold-start';

export type GatewayRateLimits = Record<GatewayRateLimitOperation, number>;

export interface GatewayEngineOptions {
  repository: GatewayRepository;
  runtime: AgentRuntime;
  authorization?: GatewayAuthorization;
  peerTransport?: PeerTaskTransport;
  requesterDelivery?: RequesterDeliveryExtension;
  clock?: GatewayClock;
  ids?: GatewayIdGenerator;
  limits?: Partial<Omit<GatewayLimits, 'rateLimits'>> & {
    rateLimits?: Partial<GatewayRateLimits>;
  };
}

export type ManifestRegistration = AgentApiManifest;
