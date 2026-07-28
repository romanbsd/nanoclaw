import type { PeerTaskTransport, RemoteTaskAcceptance, RemoteTaskResult, RemoteTaskState } from '@agent-xmpp/core';
import {
  buildTaskCancellation,
  buildTaskInput,
  buildTaskInvocation,
  buildTaskResultRequest,
  buildTaskStateRequest,
  parseAcceptedResult,
  parseTaskActionResult,
  parseTaskResult,
  parseTaskStateResult,
  type Element,
} from '@agent-xmpp/gateway';
import type { AgentTaskRecord } from '@agent-xmpp/protocol';

export class XmppPeerTaskTransport implements PeerTaskTransport {
  constructor(private readonly requestIq: (stanza: Element) => Promise<Element>) {}

  async invoke(task: AgentTaskRecord): Promise<RemoteTaskAcceptance> {
    const accepted = parseAcceptedResult(await this.requestIq(buildTaskInvocation(task)));
    if (!accepted) throw new Error('invalid remote task acceptance');
    return accepted;
  }

  async cancel(
    task: AgentTaskRecord,
    remoteTaskId: string,
    expectedRevision: number,
    reason?: string,
  ): Promise<number> {
    const accepted = parseTaskActionResult(
      await this.requestIq(buildTaskCancellation(task, remoteTaskId, expectedRevision, reason)),
      'cancel-accepted',
    );
    if (!accepted || accepted.taskId !== remoteTaskId) throw new Error('invalid remote cancellation acceptance');
    return accepted.revision;
  }

  async provideInput(
    task: AgentTaskRecord,
    remoteTaskId: string,
    requestId: string,
    expectedRevision: number,
    input: unknown,
  ): Promise<number> {
    const accepted = parseTaskActionResult(
      await this.requestIq(buildTaskInput(task, remoteTaskId, requestId, expectedRevision, input)),
      'input-accepted',
    );
    if (!accepted || accepted.taskId !== remoteTaskId) throw new Error('invalid remote input acceptance');
    return accepted.revision;
  }

  async recoverState(task: AgentTaskRecord, remoteTaskId: string): Promise<RemoteTaskState> {
    const snapshot = parseTaskStateResult(await this.requestIq(buildTaskStateRequest(task, remoteTaskId)));
    if (!snapshot) throw new Error('invalid remote task state response');
    return snapshot;
  }

  async recoverResult(task: AgentTaskRecord, remoteTaskId: string): Promise<RemoteTaskResult> {
    const result = parseTaskResult(await this.requestIq(buildTaskResultRequest(task, remoteTaskId)));
    if (!result) throw new Error('invalid remote task result response');
    return result;
  }
}
