import type {
  AgentRuntime,
  AgentTaskEvent,
  AgentTaskRecord,
  GatewayMailboxResponse,
  GatewayPrincipal,
  GatewaySession,
  RuntimeCommandKind,
  RuntimeEndpoint,
} from '@agent-xmpp/core';

export interface CapturedRuntimeDispatch {
  task: AgentTaskRecord;
  command: RuntimeCommandKind;
  payload: Record<string, unknown>;
  stableMessageId?: string;
}

/**
 * Minimal host-runtime adapter for live protocol integration tests.
 *
 * The Openfire suites exercise the generic gateway service directly, without
 * depending on NanoClaw's session databases or container runtime.
 */
export class IntegrationAgentRuntime implements AgentRuntime {
  readonly dispatches: CapturedRuntimeDispatch[] = [];
  readonly events: Array<{ task: AgentTaskRecord; event: AgentTaskEvent }> = [];
  readonly responses: Array<{ session: GatewaySession; response: GatewayMailboxResponse }> = [];

  private readonly endpoints: ReadonlySet<string>;

  constructor(
    endpointJids: Iterable<string>,
    private readonly tenantId?: string,
  ) {
    this.endpoints = new Set(endpointJids);
  }

  principal(session: GatewaySession): GatewayPrincipal {
    return {
      bareJid: session.ownerId,
      fullJid: session.ownerId,
      tenantId: this.tenantId ?? session.ownerId,
      locality: 'local',
      known: true,
    };
  }

  resolveLocalEndpoint(jid: string): RuntimeEndpoint | undefined {
    return this.endpoints.has(jid) ? { id: jid } : undefined;
  }

  async resolveTaskSession(endpoint: RuntimeEndpoint, taskId: string): Promise<GatewaySession> {
    return { ownerId: endpoint.id, contextId: taskId };
  }

  async dispatch(
    task: AgentTaskRecord,
    command: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableMessageId?: string,
  ): Promise<void> {
    this.dispatches.push({ task, command, payload, stableMessageId });
  }

  async emit(task: AgentTaskRecord, event: AgentTaskEvent): Promise<void> {
    this.events.push({ task, event });
  }

  async respond(session: GatewaySession, response: GatewayMailboxResponse): Promise<void> {
    this.responses.push({ session, response });
  }
}
