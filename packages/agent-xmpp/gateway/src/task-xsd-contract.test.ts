import { readFile } from 'node:fs/promises';

import type { AgentTaskRecord } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';
import { validateXML, type XMLFileInfo } from 'xmllint-wasm';

import {
  buildAcceptedResult,
  buildTaskCancellation,
  buildTaskInput,
  buildTaskInvocation,
  buildTaskResultRequest,
  buildTaskResultResponse,
  buildTaskStateRequest,
  buildTaskStateResponse,
} from './task-stanza-codec.js';

const task: AgentTaskRecord = {
  taskId: 'task-abcdefghijklmnopqrstuv',
  requestId: 'req-abcdefghijklmnopqrstuv',
  callerJid: 'caller@agents.test',
  notificationJid: 'caller@agents.test/device',
  targetJid: 'target@agents.test',
  tenantId: 'tenant-a',
  tool: 'review',
  apiVersion: '1.0.0',
  manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  arguments: { branch: 'main' },
  state: 'completed',
  revision: 2,
  fingerprint: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
  createdAt: '2026-07-31T00:00:00.000Z',
  updatedAt: '2026-07-31T00:01:00.000Z',
  retainUntil: '2026-08-01T00:00:00.000Z',
  result: { content: [{ type: 'text', text: 'done' }] },
};

const request = xml('iq', {
  type: 'get',
  id: 'contract',
  from: task.callerJid,
  to: task.targetJid,
});

describe('production task stanzas against the normative XSD', () => {
  it('validates invocation, admission, recovery, cancellation, input, state, and result payloads', async () => {
    const payloads = [
      buildTaskInvocation(task).getChild('invoke', 'urn:xmpp:agent-task:0')!,
      buildAcceptedResult(
        request,
        {
          requestId: task.requestId,
          taskId: task.taskId,
          revision: 0,
          created: task.createdAt,
          retainUntil: task.retainUntil,
        },
        task.targetJid,
      ).getChild('accepted', 'urn:xmpp:agent-task:0')!,
      buildTaskStateRequest(task, task.taskId).getChild('task-state-request', 'urn:xmpp:agent-task:0')!,
      buildTaskResultRequest(task, task.taskId).getChild('task-result-request', 'urn:xmpp:agent-task:0')!,
      buildTaskCancellation(task, task.taskId, 2, 'stop').getChild('cancel', 'urn:xmpp:agent-task:0')!,
      buildTaskInput(task, task.taskId, 'input-abcdefghijklmnopq', 2, { answer: 42 }).getChild(
        'provide-input',
        'urn:xmpp:agent-task:0',
      )!,
      buildTaskStateResponse(request, task).getChild('task-state', 'urn:xmpp:agent-task:0')!,
      buildTaskResultResponse(request, task).getChild('task-result', 'urn:xmpp:agent-task:0')!,
    ];
    const schema: XMLFileInfo = {
      fileName: 'agent-task.xsd',
      contents: await readFile(new URL('../../protocol/schema/agent-task.xsd', import.meta.url), 'utf8'),
    };
    const result = await validateXML({
      schema,
      xml: payloads.map((payload, index) => ({ fileName: `production-${index}.xml`, contents: payload.toString() })),
    });

    expect(result.errors, result.rawOutput).toEqual([]);
    expect(result.valid).toBe(true);
  });
});
