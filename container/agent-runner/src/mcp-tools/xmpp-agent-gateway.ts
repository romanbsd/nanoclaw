import { createHash, randomUUID } from 'crypto';

import { findSystemResponse, markCompleted } from '../db/messages-in.js';
import { writeMessageOut } from '../db/messages-out.js';
import { requestThroughMailbox } from '../mailbox-request.js';
import { XMPP_MCP_BRIDGE_META_KEY, XMPP_MCP_TASK_SEMANTIC_LOSSES } from './mcp-bridge.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const REMOTE_TOOL_TIMEOUT_MS = 10 * 60_000;
const endpointIds = new Map<string, string>();
const TRANSPORT_FIELDS = new Set(['xmpp', 'transport', 'jid', 'callerJid', 'targetJid', 'tenantId']);
const OPAQUE_MCP_FIELDS = new Set([
  'inputSchema',
  'outputSchema',
  'annotations',
  'execution',
  '_meta',
  'content',
  'structuredContent',
  'result',
]);

type RemoteTool = McpToolDefinition['tool'] & {
  xmpp?: Record<string, unknown>;
};

interface RemoteEndpoint {
  endpointId: string;
  manifestSpecVersion?: string;
  implementation?: { name: string; version: string };
  mcpProtocolVersion?: string;
  server: {
    name: string;
    title?: string;
    description?: string;
    version?: string;
  };
  tools: RemoteTool[];
}

type RemoteToolInvoker = (endpointId: string, tool: string, args: Record<string, unknown>) => Promise<unknown>;

function publicEndpointId(internalId: string): string {
  const id = `agent:${createHash('sha256').update(internalId).digest('hex').slice(0, 24)}`;
  endpointIds.set(id, internalId);
  return id;
}

export function sanitizeGatewayResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeGatewayResult);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !TRANSPORT_FIELDS.has(key))
      .map(([key, item]) => [
        key,
        key === 'endpointId' && typeof item === 'string'
          ? publicEndpointId(item)
          : OPAQUE_MCP_FIELDS.has(key)
            ? item
            : sanitizeGatewayResult(item),
      ]),
  );
}

export function resolveGatewayPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (typeof payload.endpointId !== 'string') return payload;
  const internalId = endpointIds.get(payload.endpointId);
  if (!internalId) throw new Error('unknown endpoint ID; discover the agent endpoint again');
  return { ...payload, endpointId: internalId };
}

// Keep the agent-runner package independent of the host workspace packages.
// This is the mailbox response shape written into inbound.db by the host.
interface GatewayMailboxResponse {
  requestId: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

async function request(action: string, payload: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const gatewayPayload = resolveGatewayPayload(payload);
  const requestId = `gateway-${randomUUID()}`;
  return requestThroughMailbox({
    send: () => {
      writeMessageOut({
        id: requestId,
        kind: 'system',
        platform_id: null,
        channel_type: null,
        thread_id: null,
        content: JSON.stringify({ action, requestId, payload: gatewayPayload }),
      });
    },
    findResponse: () => findSystemResponse(requestId),
    retryReadError: (error) =>
      error instanceof Error && /database (?:disk image is malformed|is locked|is busy)/i.test(error.message),
    complete: (responseId) => markCompleted([responseId]),
    parse: (content) => {
      const parsed = JSON.parse(content) as { response: GatewayMailboxResponse };
      if (!parsed.response.ok) throw new Error(parsed.response.error?.message ?? 'Gateway request failed');
      return parsed.response.result;
    },
    timeoutMs,
    timeoutMessage: `${action} timed out after ${Math.round(timeoutMs / 1000)}s`,
  });
}

function result(value: unknown) {
  const publicValue = sanitizeGatewayResult(value);
  const structuredContent =
    publicValue && typeof publicValue === 'object' ? (publicValue as Record<string, unknown>) : undefined;
  return { content: [{ type: 'text' as const, text: JSON.stringify(publicValue, null, 2) }], structuredContent };
}

function errorResult(error: unknown) {
  return {
    content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
    isError: true,
  };
}

function isCallToolResult(value: unknown): value is Awaited<ReturnType<McpToolDefinition['handler']>> {
  return Boolean(value && typeof value === 'object' && Array.isArray((value as { content?: unknown }).content));
}

export function projectCallToolResult(value: unknown): Awaited<ReturnType<McpToolDefinition['handler']>> {
  const taskResult =
    value && typeof value === 'object' && 'result' in value ? (value as { result?: unknown }).result : undefined;
  if (isCallToolResult(taskResult)) return taskResult;
  if (isCallToolResult(value)) return value;

  if (
    value &&
    typeof value === 'object' &&
    'structuredContent' in value &&
    (value as { structuredContent?: unknown }).structuredContent !== undefined
  ) {
    return result((value as { structuredContent: unknown }).structuredContent);
  }
  return result(value);
}

function bridgeMeta(endpoint: RemoteEndpoint, remoteTool: RemoteTool): Record<string, unknown> {
  const existing =
    remoteTool._meta?.[XMPP_MCP_BRIDGE_META_KEY] && typeof remoteTool._meta[XMPP_MCP_BRIDGE_META_KEY] === 'object'
      ? (remoteTool._meta[XMPP_MCP_BRIDGE_META_KEY] as Record<string, unknown>)
      : {};
  return {
    ...remoteTool._meta,
    [XMPP_MCP_BRIDGE_META_KEY]: {
      ...existing,
      xmppTool: remoteTool.xmpp,
      endpointApiVersion: endpoint.server.version,
      manifestSpecVersion: endpoint.manifestSpecVersion,
      implementation: endpoint.implementation,
      mcpProtocolVersion: endpoint.mcpProtocolVersion,
      transparentMcpTasks: false,
      semanticLosses: [...XMPP_MCP_TASK_SEMANTIC_LOSSES],
    },
  };
}

function tool(
  name: string,
  description: string,
  inputSchema: McpToolDefinition['tool']['inputSchema'],
  action = name,
  timeout?: (args: Record<string, unknown>) => number,
): McpToolDefinition {
  return {
    tool: { name, description, inputSchema },
    async handler(args) {
      try {
        return result(await request(action, args, timeout?.(args) ?? DEFAULT_TIMEOUT_MS));
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}

function toolNamePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

export function createRemoteAgentTools(endpoints: RemoteEndpoint[], invoke: RemoteToolInvoker): McpToolDefinition[] {
  const usedNames = new Set<string>();
  const definitions: McpToolDefinition[] = [];
  for (const endpoint of endpoints) {
    for (const remoteTool of endpoint.tools) {
      const baseName = `agent.${toolNamePart(endpoint.server.name) || 'remote'}.${toolNamePart(remoteTool.name) || 'tool'}`;
      let name = baseName;
      let suffix = 2;
      while (usedNames.has(name)) name = `${baseName}.${suffix++}`;
      usedNames.add(name);
      definitions.push({
        tool: {
          name,
          title: remoteTool.title ?? `${endpoint.server.title ?? endpoint.server.name}: ${remoteTool.name}`,
          description: `[${endpoint.server.title ?? endpoint.server.name}] ${remoteTool.description ?? remoteTool.name}`,
          inputSchema: remoteTool.inputSchema,
          outputSchema: remoteTool.outputSchema,
          annotations: remoteTool.annotations,
          execution: remoteTool.execution,
          _meta: bridgeMeta(endpoint, remoteTool),
        },
        async handler(args) {
          try {
            const invoked = await invoke(endpoint.endpointId, remoteTool.name, args);
            return projectCallToolResult(invoked);
          } catch (error) {
            return errorResult(error);
          }
        },
      });
    }
  }
  return definitions;
}

export async function registerRemoteAgentTools(): Promise<number> {
  if (process.env.NANOCLAW_AGENT_GATEWAY !== '1') return 0;
  const discovered = sanitizeGatewayResult(await request('agents.discover_endpoints', { query: '', limit: 50 })) as {
    endpoints?: RemoteEndpoint[];
  };
  const definitions = createRemoteAgentTools(discovered.endpoints ?? [], (endpointId, remoteTool, args) =>
    request('agents.call_tool', { endpointId, tool: remoteTool, arguments: args }, REMOTE_TOOL_TIMEOUT_MS),
  );
  registerTools(definitions);
  return definitions.length;
}

const endpointId = { type: 'string' as const, description: 'Opaque agent endpoint ID returned by discovery' };
const taskId = { type: 'string' as const };
const startToolInputSchema = {
  type: 'object' as const,
  properties: {
    endpointId,
    tool: { type: 'string' as const },
    arguments: { type: 'object' as const },
    delivery: {
      type: 'string' as const,
      enum: ['caller', 'requester'],
      description:
        "Use 'requester' when the remote agent should send its conversational response directly to the person who asked; otherwise omit it.",
    },
    apiVersion: { type: 'string' as const },
    timeoutSeconds: { type: 'integer' as const, minimum: 1 },
    idempotencyKey: { type: 'string' as const },
    parentTaskId: { type: 'string' as const },
  },
  required: ['endpointId', 'tool', 'arguments'],
  additionalProperties: false,
};

export const xmppAgentGatewayTools: McpToolDefinition[] = [
  tool('agent_api.register', 'Register this agent MCP-compatible API manifest.', {
    type: 'object',
    properties: { manifest: { type: 'object' } },
    required: ['manifest'],
    additionalProperties: false,
  }),
  tool('agents.discover_endpoints', 'Find authorized virtual MCP endpoints and their tools.', {
    type: 'object',
    properties: { query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
    required: ['query'],
    additionalProperties: false,
  }),
  tool('agents.describe_endpoint', 'Describe one virtual MCP endpoint.', {
    type: 'object',
    properties: { endpointId, apiVersion: { type: 'string' } },
    required: ['endpointId'],
    additionalProperties: false,
  }),
  tool('agents.list_tools', 'List tools exposed by one virtual MCP endpoint.', {
    type: 'object',
    properties: { endpointId, apiVersion: { type: 'string' } },
    required: ['endpointId'],
    additionalProperties: false,
  }),
  tool('agents.start_tool', 'Start a durable remote-agent operation and return its task handle.', startToolInputSchema),
  tool(
    'agents.call_tool',
    'Invoke a durable remote-agent operation and wait for its structured result.',
    startToolInputSchema,
    'agents.call_tool',
    (args) => ((args.timeoutSeconds as number | undefined) ?? 600) * 1000,
  ),
  tool('agents.get_task', 'Get durable task state.', {
    type: 'object',
    properties: { taskId },
    required: ['taskId'],
    additionalProperties: false,
  }),
  tool('agents.get_result', 'Get a durable task result.', {
    type: 'object',
    properties: { taskId },
    required: ['taskId'],
    additionalProperties: false,
  }),
  tool('agents.cancel_task', 'Request cooperative cancellation of a durable task.', {
    type: 'object',
    properties: { taskId, reason: { type: 'string' } },
    required: ['taskId'],
    additionalProperties: false,
  }),
  tool('agents.answer_input', 'Answer a clarification requested by a remote task.', {
    type: 'object',
    properties: { taskId, requestId: { type: 'string' }, input: {} },
    required: ['taskId', 'requestId', 'input'],
    additionalProperties: false,
  }),
  tool('task.report_progress', 'Report progress for the current inbound agent task.', {
    type: 'object',
    properties: {
      taskId,
      percent: { type: 'number', minimum: 0, maximum: 100 },
      stage: { type: 'string' },
      message: { type: 'string' },
    },
    required: ['taskId'],
    additionalProperties: false,
  }),
  tool('task.request_input', 'Pause the current task and request structured caller input.', {
    type: 'object',
    properties: {
      taskId,
      requestId: { type: 'string' },
      question: { type: 'string' },
      inputSchema: { type: 'object' },
    },
    required: ['taskId', 'question', 'inputSchema'],
    additionalProperties: false,
  }),
  tool('task.complete', 'Complete the current task with a result matching its pinned output schema.', {
    type: 'object',
    properties: {
      taskId,
      result: {
        type: 'object',
        description: 'Structured JSON object. Pass the object itself, never a JSON-encoded string.',
      },
      summary: { type: 'string' },
    },
    required: ['taskId', 'result'],
    additionalProperties: false,
  }),
  tool('task.fail', 'Fail the current task with a structured error.', {
    type: 'object',
    properties: { taskId, code: { type: 'string' }, message: { type: 'string' }, retryable: { type: 'boolean' } },
    required: ['taskId', 'code', 'message'],
    additionalProperties: false,
  }),
  tool('task.cancelled', 'Confirm that cooperative cancellation of the current task has completed.', {
    type: 'object',
    properties: { taskId },
    required: ['taskId'],
    additionalProperties: false,
  }),
];

registerTools(xmppAgentGatewayTools);
