export const taskStates = [
  'accepted',
  'running',
  'input_required',
  'cancelling',
  'cancelled',
  'failed',
  'completed',
] as const;
export type AgentTaskState = (typeof taskStates)[number];

export const terminalTaskStates = new Set<AgentTaskState>(['cancelled', 'failed', 'completed']);

export interface AgentTaskError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface PendingTaskInput {
  requestId: string;
  question: string;
  inputSchema: Record<string, unknown>;
  createdAt: string;
  expiresAt?: string;
}

export interface AgentTaskRecord {
  taskId: string;
  requestId: string;
  callerJid: string;
  notificationJid: string;
  targetJid: string;
  tenantId: string;
  tool: string;
  apiVersion: string;
  manifestHash: string;
  arguments: unknown;
  state: AgentTaskState;
  revision: number;
  fingerprint: string;
  callerSessionId?: string;
  createdAt: string;
  updatedAt: string;
  deadline?: string;
  retainUntil: string;
  result?: McpToolResult;
  error?: AgentTaskError;
  summary?: string;
  pendingInput?: PendingTaskInput;
}

export const taskEventTypes = ['status', 'progress', 'input_required', 'completed', 'failed', 'cancelled'] as const;
export type AgentTaskEventType = (typeof taskEventTypes)[number];

export interface AgentTaskEvent {
  taskId: string;
  eventId: string;
  revision: number;
  type: AgentTaskEventType;
  payload: Record<string, unknown>;
  createdAt: string;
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
