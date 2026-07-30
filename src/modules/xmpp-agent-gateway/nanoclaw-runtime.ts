import type {
  AgentRuntime,
  AgentTaskDelivery,
  GatewayMailboxResponse,
  GatewayPrincipal,
  GatewaySession,
  RequesterDeliveryExtension,
  RequesterDeliveryRoute,
  RuntimeCommandKind,
  RuntimeEndpoint,
} from '@agent-xmpp/core';
import type { AgentTaskEvent, AgentTaskRecord } from '@agent-xmpp/protocol';

import { deliverAgentInbound } from '../../agent-inbound/index.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { readSessionRouting, resolveTaskSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { GatewayError } from '@agent-xmpp/core';
import { getAgentGroupByXmppJid, getXmppAgentIdentity } from './identity.js';
import { getOrchestratorAgentByGroupId } from './orchestrator-store.js';

/** NanoClaw's mailbox-backed implementation of the generic agent runtime port. */
export class NanoclawAgentRuntime implements AgentRuntime {
  principal(session: GatewaySession): GatewayPrincipal {
    const identity = getXmppAgentIdentity(session.ownerId);
    if (!identity) throw new GatewayError('forbidden', 'calling agent has no XMPP identity');
    return {
      bareJid: identity.jid,
      fullJid: identity.jid,
      tenantId: getOrchestratorAgentByGroupId(session.ownerId)?.tenant_id ?? 'default',
      locality: 'local',
      known: true,
    };
  }

  resolveLocalEndpoint(jid: string): RuntimeEndpoint | undefined {
    const group = getAgentGroupByXmppJid(jid);
    return group ? { id: group.id } : undefined;
  }

  async resolveTaskSession(endpoint: RuntimeEndpoint, taskId: string): Promise<GatewaySession> {
    const { session } = resolveTaskSession(endpoint.id, taskId);
    return { ownerId: session.agent_group_id, contextId: session.id };
  }

  async dispatch(
    task: AgentTaskRecord,
    event: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableMessageId?: string,
  ): Promise<void> {
    const target = getAgentGroupByXmppJid(task.targetJid);
    if (!target) {
      throw new Error('remote task commands require the IQ transport');
    }

    // Agent tasks are action-owned work, not channel conversations. Reuse the
    // task-session boundary so human chat and remote work never share provider state.
    const { session } = resolveTaskSession(target.id, task.taskId);
    const conversation = task.tool === 'conversation.respond';
    try {
      await deliverAgentInbound({
        session,
        wake: true,
        message: {
          id: stableMessageId ?? `${event}-${task.taskId}-${task.revision}`,
          kind: 'agent-task',
          timestamp: new Date().toISOString(),
          platformId: task.callerJid,
          channelType: 'xmpp',
          threadId: task.taskId,
          content: JSON.stringify({
            prompt:
              event === 'task_invoke'
                ? conversation
                  ? 'Respond naturally to the conversational request. The runtime owns correlation and delivery.'
                  : `Execute registered tool ${task.tool} with the arguments in Task data. ` +
                    `Return only to the calling agent: do not send a channel message or use a <message> block. ` +
                    'Finish with task.complete, task.fail, task.report_progress, or task.request_input. ' +
                    'Use the session-bound taskId from Task data exactly; never use the transport task ID from the thread or prompt.'
                : `Task ${task.taskId} received ${event}.`,
            task: payload.task ?? task,
            event,
            payload,
          }),
          trigger: 1,
        },
      });
    } catch (error) {
      // A crash after mailbox insertion but before outbox acknowledgement retries
      // the stable ID. The existing row proves delivery and must not execute twice.
      if (!(error instanceof Error) || !error.message.includes('UNIQUE constraint failed: messages_in.id')) throw error;
    }
  }

  async emit(task: AgentTaskRecord, event: AgentTaskEvent): Promise<void> {
    if (getAgentGroupByXmppJid(task.callerJid)) return;
    await this.deliverWire(task.notificationJid || task.callerJid, task.targetJid, task.taskId, 'agent-task-event', {
      agentTaskEvent: {
        taskId: task.taskId,
        eventId: event.eventId,
        revision: event.revision,
        type: event.type,
        from: task.targetJid,
        to: task.notificationJid || task.callerJid,
        payload: event.payload,
      },
    });
  }

  async respond(session: GatewaySession, response: GatewayMailboxResponse): Promise<void> {
    const requestId = response.requestId;
    try {
      await deliverAgentInbound({
        session: { id: session.contextId, agent_group_id: session.ownerId } as Session,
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

  private async deliverWire(
    to: string,
    from: string,
    taskId: string,
    kind: 'agent-task' | 'agent-task-event',
    body: unknown,
  ): Promise<void> {
    const adapter = getDeliveryAdapter();
    if (!adapter) throw new Error('XMPP delivery adapter is unavailable');
    await adapter.deliver({
      channelType: 'xmpp',
      platformId: to,
      threadId: taskId,
      kind,
      content: JSON.stringify(body),
      instance: 'xmpp',
      senderIdentity: from,
    });
  }
}

/** Optional NanoClaw human-channel extension; not part of ProtoXEP conformance. */
export interface RequesterDeliveryPolicy {
  hasConsent(task: AgentTaskRecord, route: RequesterDeliveryRoute): boolean;
  /**
   * Returns undefined when the authoritative blocking state is unavailable.
   * Unknown state fails closed: presence subscription state is not a block list.
   */
  isBlocked(task: AgentTaskRecord, route: RequesterDeliveryRoute): boolean | undefined;
}

export class NanoclawRequesterDelivery implements RequesterDeliveryExtension {
  constructor(private readonly policy: RequesterDeliveryPolicy) {}

  resolveRoute(session: GatewaySession): RequesterDeliveryRoute | undefined {
    const route = readSessionRouting(session.ownerId, session.contextId);
    return route?.channelType === 'xmpp' ? { ...route, instance: 'xmpp' } : undefined;
  }

  async deliver(task: AgentTaskRecord, route: AgentTaskDelivery, text: string): Promise<void> {
    if (
      route.channelType !== 'xmpp' ||
      route.instance !== 'xmpp' ||
      !route.sourceMessageId ||
      !this.policy.hasConsent(task, route) ||
      this.policy.isBlocked(task, route) !== false
    ) {
      throw new Error('requester delivery is not authorized');
    }
    const adapter = getDeliveryAdapter();
    if (!adapter) throw new Error('delivery adapter is unavailable');
    await adapter.deliver({
      channelType: route.channelType,
      platformId: route.platformId,
      threadId: route.threadId,
      kind: 'chat',
      content: JSON.stringify({ text }),
      instance: route.instance,
      senderIdentity: task.targetJid,
      messageId: route.deliveryId,
      inReplyTo: route.sourceMessageId,
    });
  }
}
