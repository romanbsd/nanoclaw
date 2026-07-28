import type { AgentTaskEvent, AgentTaskRecord } from '@agent-xmpp/protocol';
import type { TaskWireEvent } from '@agent-xmpp/gateway';

import { deliverAgentInbound } from '../../agent-inbound/index.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { resolveTaskSession } from '../../session-manager.js';
import { getAgentGroupByXmppJid } from './identity.js';

export type TaskMailboxEvent = 'task_invoke' | 'task_cancel' | 'task_input';

export interface RequesterDeliveryRoute {
  channelType: string;
  platformId: string;
  threadId: string | null;
  instance: string;
}

export interface AgentTaskTransport {
  deliver(
    task: AgentTaskRecord,
    event: TaskMailboxEvent,
    payload: Record<string, unknown>,
    stableMessageId?: string,
  ): Promise<void>;
  deliverResultToRequester(task: AgentTaskRecord, route: RequesterDeliveryRoute, text: string): Promise<void>;
  emit(task: AgentTaskRecord, event: AgentTaskEvent): Promise<void>;
}

/** NanoClaw mailbox transport with XMPP wire fallback for remote agents. */
export class XmppAgentTaskTransport implements AgentTaskTransport {
  async deliver(
    task: AgentTaskRecord,
    event: TaskMailboxEvent,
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
                    `Finish with task.complete, task.fail, task.report_progress, or task.request_input using taskId ${task.taskId}.`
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

  async deliverResultToRequester(task: AgentTaskRecord, route: RequesterDeliveryRoute, text: string): Promise<void> {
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
    });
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
