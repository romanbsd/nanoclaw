export const XMPP_MCP_BRIDGE_META_KEY = 'urn:xmpp:agent-api:0';

export const XMPP_MCP_TASK_SEMANTIC_LOSSES = [
  {
    code: 'task-creation-shape',
    description:
      'XMPP request ID, receiver-generated task ID, initial revision, and absolute retention require an explicit MCP task mapping.',
  },
  {
    code: 'nonterminal-state-detail',
    description: 'XMPP accepted, running, and cancelling all collapse to MCP working.',
  },
  {
    code: 'retention-earlier-limit',
    description: 'MCP TTL and XMPP absolute retention are limited to the earlier enforceable deadline.',
  },
  {
    code: 'result-requires-polling',
    description: 'The bridge must poll XMPP until terminal settlement before returning an MCP task result.',
  },
  {
    code: 'cancellation-terminal-race',
    description:
      'XMPP cancel acceptance is advisory; MCP cancellation succeeds only after XMPP reaches cancelled, losing the completion-or-failure race.',
  },
  {
    code: 'interactive-input-is-not-elicitation',
    description: 'XMPP input_required is a distinct interaction and is not a transparent MCP elicitation tunnel.',
  },
] as const;

export type XmppTaskState =
  | 'accepted'
  | 'running'
  | 'input_required'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type McpTaskState = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export function xmppTaskStateToMcp(state: XmppTaskState): McpTaskState {
  if (state === 'input_required' || state === 'completed' || state === 'failed' || state === 'cancelled') return state;
  return 'working';
}

export function mcpTaskStateToXmpp(
  state: McpTaskState,
  bridgeOwnedState?: Extract<XmppTaskState, 'accepted' | 'running' | 'cancelling'>,
): XmppTaskState {
  return state === 'working' ? (bridgeOwnedState ?? 'running') : state;
}

export interface XmppTaskBridgeInput {
  requestId: string;
  taskId: string;
  revision: number;
  state: XmppTaskState;
  createdAt: string;
  updatedAt: string;
  retainUntil: string;
  mcpTtl?: number;
}

export function mapXmppTaskToMcp(input: XmppTaskBridgeInput) {
  const createdAt = Date.parse(input.createdAt);
  const retainUntil = Date.parse(input.retainUntil);
  if (!Number.isFinite(createdAt) || !Number.isFinite(retainUntil) || retainUntil < createdAt) {
    throw new Error('invalid XMPP task retention interval');
  }
  const xmppTtl = retainUntil - createdAt;
  const ttl = input.mcpTtl === undefined ? xmppTtl : Math.min(Math.max(0, input.mcpTtl), xmppTtl);
  return {
    requestId: input.requestId,
    revision: input.revision,
    retainUntil: input.retainUntil,
    task: {
      taskId: input.taskId,
      status: xmppTaskStateToMcp(input.state),
      ttl,
      createdAt: input.createdAt,
      lastUpdatedAt: input.updatedAt,
    },
    semanticLosses: [...XMPP_MCP_TASK_SEMANTIC_LOSSES],
    transparentMcpTasks: false as const,
  };
}

/** MCP list cursors remain bridge-private and are never populated from XMPP RSM tokens. */
export class McpToolCursorState {
  readonly #cursors = new Map<string, string>();

  set(endpointId: string, mcpCursor: string | undefined): void {
    if (mcpCursor === undefined) this.#cursors.delete(endpointId);
    else this.#cursors.set(endpointId, mcpCursor);
  }

  get(endpointId: string): string | undefined {
    return this.#cursors.get(endpointId);
  }
}
