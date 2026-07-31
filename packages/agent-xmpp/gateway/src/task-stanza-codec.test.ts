import { describe, expect, it } from 'vitest';

import {
  buildAcceptedResult,
  buildTaskCancellation,
  buildTaskEvent,
  buildTaskInput,
  buildTaskInvocation,
  buildTaskResultRequest,
  buildTaskStateRequest,
  parseAcceptedResult,
  parseTaskActionResult,
  parseTaskCancellation,
  parseTaskEvent,
  parseTaskInput,
  parseTaskInvocation,
  parseTaskRecoveryRequest,
  parseTaskResult,
  parseTaskStateResult,
} from './task-stanza-codec.js';
import type { AgentTaskRecord } from '@agent-xmpp/protocol';
import { Parser, xml, type Element } from '@xmpp/xml';

const TASK_NS = 'urn:xmpp:agent-task:0';
const HASH_VALUE = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

function invocation(
  attributes: Record<string, string> = {},
  children?: ReturnType<typeof xml>[],
  extraPayloads: ReturnType<typeof xml>[] = [],
) {
  const invokeChildren = children ?? [
    xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
    xml('arguments', { 'media-type': 'application/json' }, '{"ok":true}'),
  ];
  return xml(
    'iq',
    { type: 'set', from: 'caller@agents.test/device', to: 'target@agents.test' },
    xml(
      'invoke',
      {
        xmlns: TASK_NS,
        'request-id': 'r'.repeat(22),
        tool: 'review',
        'api-version': 'v1',
        ...attributes,
      },
      ...invokeChildren,
    ),
    ...extraPayloads,
  );
}

function parseStreamElements(source: string): Element[] {
  const parser = new Parser();
  const elements: Element[] = [];
  parser.on('element', (element) => elements.push(element));
  parser.write(source);
  return elements;
}

const task: AgentTaskRecord = {
  taskId: 'task-abcdefghijklmnopqrstuv',
  requestId: 'req-abcdefghijklmnopqrstuv',
  callerJid: 'caller@agents.test',
  notificationJid: 'caller@agents.test/device',
  targetJid: 'target@agents.test',
  tenantId: 'acme',
  tool: 'review',
  apiVersion: '1.0.0',
  manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  arguments: { branch: 'main' },
  state: 'accepted',
  revision: 0,
  fingerprint: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
  createdAt: '2026-07-13T00:00:00.000Z',
  updatedAt: '2026-07-13T00:00:00.000Z',
  deadline: '2026-07-13T00:10:00.000Z',
  retainUntil: '2026-07-14T00:00:00.000Z',
};

describe('agent task stanza codec', () => {
  const taskId = 'task-abcdefghijklmnopqrstuv';
  const requestId = 'req-abcdefghijklmnopqrstuv';

  it('strictly parses task recovery requests', () => {
    expect(
      parseTaskRecoveryRequest(
        xml('iq', { type: 'get' }, xml('task-state-request', { xmlns: TASK_NS, 'task-id': taskId })),
      ),
    ).toEqual({ kind: 'state', taskId });
    expect(
      parseTaskRecoveryRequest(
        xml('iq', { type: 'get' }, xml('task-result-request', { xmlns: TASK_NS, 'task-id': taskId })),
      ),
    ).toEqual({ kind: 'result', taskId });

    for (const malformed of [
      xml('iq', { type: 'set' }, xml('task-state-request', { xmlns: TASK_NS, 'task-id': taskId })),
      xml('iq', { type: 'get' }, xml('task-state-request', { xmlns: TASK_NS, 'task-id': taskId, extra: 'x' })),
      xml('iq', { type: 'get' }, xml('task-state-request', { xmlns: TASK_NS, 'task-id': taskId }, 'text')),
      xml(
        'iq',
        { type: 'get' },
        xml('task-state-request', { xmlns: TASK_NS, 'task-id': taskId }),
        xml('extra', { xmlns: TASK_NS }),
      ),
    ]) {
      expect(() => parseTaskRecoveryRequest(malformed)).toThrow();
    }
  });

  it('strictly parses task cancellation requests', () => {
    expect(
      parseTaskCancellation(
        xml(
          'iq',
          { type: 'set' },
          xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '2' }, xml('reason', {}, 'stop')),
        ),
      ),
    ).toEqual({ taskId, expectedRevision: 2, reason: 'stop' });

    for (const malformed of [
      xml('iq', { type: 'get' }, xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '2' })),
      xml('iq', { type: 'set' }, xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '-1' })),
      xml('iq', { type: 'set' }, xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '1.5' })),
      xml('iq', { type: 'set' }, xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '1e2' })),
      xml('iq', { type: 'set' }, xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': ' 2' })),
      xml(
        'iq',
        { type: 'set' },
        xml('cancel', { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '2', extra: 'x' }),
      ),
      xml(
        'iq',
        { type: 'set' },
        xml(
          'cancel',
          { xmlns: TASK_NS, 'task-id': taskId, 'expected-revision': '2' },
          xml('reason', {}, 'one'),
          xml('reason', {}, 'two'),
        ),
      ),
    ]) {
      expect(() => parseTaskCancellation(malformed)).toThrow();
    }
  });

  it('strictly parses task input requests', () => {
    expect(
      parseTaskInput(
        xml(
          'iq',
          { type: 'set' },
          xml(
            'provide-input',
            { xmlns: TASK_NS, 'task-id': taskId, 'request-id': requestId, 'expected-revision': '3' },
            xml('input', { 'media-type': 'application/json' }, '{"answer":42}'),
          ),
        ),
      ),
    ).toEqual({ taskId, requestId, expectedRevision: 3, input: { answer: 42 } });

    for (const malformed of [
      xml(
        'iq',
        { type: 'get' },
        xml(
          'provide-input',
          { xmlns: TASK_NS, 'task-id': taskId, 'request-id': requestId, 'expected-revision': '3' },
          xml('input', { 'media-type': 'application/json' }, '{}'),
        ),
      ),
      xml(
        'iq',
        { type: 'set' },
        xml(
          'provide-input',
          { xmlns: TASK_NS, 'task-id': taskId, 'request-id': requestId, 'expected-revision': 'NaN' },
          xml('input', { 'media-type': 'application/json' }, '{}'),
        ),
      ),
      xml(
        'iq',
        { type: 'set' },
        xml(
          'provide-input',
          { xmlns: TASK_NS, 'task-id': taskId, 'request-id': requestId, 'expected-revision': '3' },
          xml('input', { 'media-type': 'text/json' }, '{}'),
        ),
      ),
      xml(
        'iq',
        { type: 'set' },
        xml(
          'provide-input',
          { xmlns: TASK_NS, 'task-id': taskId, 'request-id': requestId, 'expected-revision': '3' },
          xml('input', { 'media-type': 'application/json' }, '{}'),
          xml('input', { 'media-type': 'application/json' }, '{}'),
        ),
      ),
    ]) {
      expect(() => parseTaskInput(malformed)).toThrow();
    }
  });

  // Covers: SEC-007.
  it('does not resolve or expand XML entities in protocol payloads', () => {
    expect(() => parseStreamElements('<message><body>&xxe;</body></message>')).toThrow('Illegal XML entity');
    const withExternalEntity =
      '<!DOCTYPE message [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><message><body>&xxe;</body></message>';
    expect(parseStreamElements(withExternalEntity)).toEqual([]);
  });

  it('round-trips the durable invocation contract', () => {
    const stanza = buildTaskInvocation(task);
    expect(parseTaskInvocation(stanza)).toEqual({
      requestId: 'req-abcdefghijklmnopqrstuv',
      tool: 'review',
      apiVersion: '1.0.0',
      manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      callerJid: 'caller@agents.test',
      notificationJid: 'caller@agents.test',
      toJid: 'target@agents.test',
      arguments: { branch: 'main' },
      deadline: '2026-07-13T00:10:00.000Z',
    });
  });

  it.each([
    ['minimum request ID', 'r'.repeat(22), true],
    ['maximum request ID', 'r'.repeat(128), true],
    ['21-character request ID', 'r'.repeat(21), false],
    ['129-character request ID', 'r'.repeat(129), false],
    ['request ID with a forbidden character', `${'r'.repeat(21)}/`, false],
  ])('validates the %s boundary', (_label, requestId, valid) => {
    const parse = () => parseTaskInvocation(invocation({ 'request-id': requestId }));
    if (valid) expect(parse()).toMatchObject({ requestId });
    else expect(parse).toThrow();
  });

  it.each([
    ['one-character API version', 'v', true],
    ['64-character API version', 'v'.repeat(64), true],
    ['empty API version', '', false],
    ['65-character API version', 'v'.repeat(65), false],
    ['space in API version', 'v 1', false],
    ['slash in API version', 'v/1', false],
    ['colon in API version', 'v:1', false],
  ])('validates %s', (_label, apiVersion, valid) => {
    const parse = () => parseTaskInvocation(invocation({ 'api-version': apiVersion }));
    if (valid) expect(parse()).toMatchObject({ apiVersion });
    else expect(parse).toThrow();
  });

  it('accepts Unicode tool names but rejects empty or XML-illegal names', () => {
    expect(parseTaskInvocation(invocation({ tool: '工具/é' }))).toMatchObject({ tool: '工具/é' });
    expect(() => parseTaskInvocation(invocation({ tool: '' }))).toThrow();
    expect(() => parseTaskInvocation(invocation({ tool: `bad\u0000name` }))).toThrow();
  });

  it.each([
    ['missing manifest hash', [xml('arguments', { 'media-type': 'application/json' }, '{}')], []],
    [
      'missing arguments',
      [xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE))],
      [],
    ],
    [
      'reordered children',
      [
        xml('arguments', { 'media-type': 'application/json' }, '{}'),
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
      ],
      [],
    ],
    [
      'duplicated manifest hash',
      [
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
        xml('arguments', { 'media-type': 'application/json' }, '{}'),
      ],
      [],
    ],
    [
      'duplicated arguments',
      [
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
        xml('arguments', { 'media-type': 'application/json' }, '{}'),
        xml('arguments', { 'media-type': 'application/json' }, '{}'),
      ],
      [],
    ],
    [
      'wrong-namespace arguments',
      [
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
        xml('arguments', { xmlns: 'urn:wrong', 'media-type': 'application/json' }, '{}'),
      ],
      [],
    ],
    [
      'duplicated inner hash',
      [
        xml(
          'manifest-hash',
          {},
          xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE),
          xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE),
        ),
        xml('arguments', { 'media-type': 'application/json' }, '{}'),
      ],
      [],
    ],
    [
      'nested element in JSON arguments',
      [
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
        xml('arguments', { 'media-type': 'application/json' }, xml('json', {}, '{}')),
      ],
      [],
    ],
    ['extra IQ payload', undefined, [xml('extra', { xmlns: TASK_NS })]],
  ])('rejects invocation with %s', (_label, children, extraPayloads) => {
    expect(() => parseTaskInvocation(invocation({}, children, extraPayloads))).toThrow();
  });

  it('rejects duplicate invoke payloads, unsupported attributes, and a non-fixed media type', () => {
    expect(() => parseTaskInvocation(invocation({}, undefined, [invocation().getChild('invoke', TASK_NS)!]))).toThrow();
    expect(() => parseTaskInvocation(invocation({ unexpected: 'value' }))).toThrow();
    const wrongMedia = invocation();
    wrongMedia.getChild('invoke', TASK_NS)!.getChild('arguments')!.attrs['media-type'] = 'text/json';
    expect(() => parseTaskInvocation(wrongMedia)).toThrow();
  });

  it('requires a normalized bare endpoint target and a valid XEP-0082 deadline', () => {
    const resourceTarget = invocation();
    resourceTarget.attrs.to = 'target@agents.test/runtime';
    expect(() => parseTaskInvocation(resourceTarget)).toThrow();

    const impossibleDeadline = invocation({}, [
      xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
      xml('arguments', { 'media-type': 'application/json' }, '{}'),
      xml('deadline', {}, '2026-02-29T10:00:00Z'),
    ]);
    expect(() => parseTaskInvocation(impossibleDeadline)).toThrow();

    const offsetDeadline = invocation({}, [
      xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, HASH_VALUE)),
      xml('arguments', { 'media-type': 'application/json' }, '{}'),
      xml('deadline', {}, '2026-07-29T10:00:00+03:00'),
    ]);
    expect(parseTaskInvocation(offsetDeadline)?.deadline).toBe('2026-07-29T10:00:00+03:00');
  });

  it('concatenates adjacent JSON text and XML CDATA boundaries without changing string content', () => {
    const adjacent = invocation();
    const argumentsElement = adjacent.getChild('invoke', TASK_NS)!.getChild('arguments')!;
    argumentsElement.children = ['{"message":"a', ' b ', 'c"}'];
    expect(parseTaskInvocation(adjacent)?.arguments).toEqual({ message: 'a b c' });

    const [fromCdata] = parseStreamElements(
      `<stream><iq type="set" from="caller@agents.test/device" to="target@agents.test"><invoke xmlns="${TASK_NS}" request-id="${'r'.repeat(22)}" tool="review" api-version="v1"><manifest-hash><hash xmlns="urn:xmpp:hashes:2" algo="sha-256">${HASH_VALUE}</hash></manifest-hash><arguments media-type="application/json"><![CDATA[{"message":"a]]><![CDATA[ b c"}]]></arguments></invoke></iq></stream>`,
    );
    expect(parseTaskInvocation(fromCdata!)?.arguments).toEqual({ message: 'a b c' });
  });

  it('decodes predefined XML entities but never emits an XXE-bearing stanza', () => {
    const [withEntity] = parseStreamElements(
      `<stream><iq type="set" from="caller@agents.test/device" to="target@agents.test"><invoke xmlns="${TASK_NS}" request-id="${'r'.repeat(22)}" tool="review" api-version="v1"><manifest-hash><hash xmlns="urn:xmpp:hashes:2" algo="sha-256">${HASH_VALUE}</hash></manifest-hash><arguments media-type="application/json">{"operator":"&amp;"}</arguments></invoke></iq></stream>`,
    );
    expect(parseTaskInvocation(withEntity!)?.arguments).toEqual({ operator: '&' });

    const unsafe = parseStreamElements(
      '<stream><!DOCTYPE x [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><message><event>&xxe;</event></message></stream>',
    );
    expect(unsafe).toEqual([]);
  });

  it('does NOT request a delivery receipt (side-effecting; no blind resend)', () => {
    // Task invocations rely on their own lifecycle-event acks + idempotency, not XEP-0184,
    // so a lost receipt can never trigger a duplicate (re-executing) invocation.
    const stanza = buildTaskInvocation(task);
    expect(stanza.getChild('request', 'urn:xmpp:receipts')).toBeUndefined();
  });

  it('round-trips task lifecycle events', () => {
    const event = {
      taskId: task.taskId,
      eventId: 'event-abcdefghijklmnopqrstuv',
      revision: 1,
      type: 'completed' as const,
      from: 'target@agents.test',
      to: 'caller@agents.test',
      payload: { result: { summary: 'ok' } },
    };
    expect(parseTaskEvent(buildTaskEvent(event))).toEqual(event);
  });

  it('uses the fixed ProtoXEP task namespace', () => {
    const event = {
      taskId: task.taskId,
      eventId: 'event-abcdefghijklmnopqrstuv',
      revision: 1,
      type: 'completed' as const,
      from: 'target@agents.test',
      to: 'caller@agents.test',
      payload: { result: { summary: 'ok' } },
    };
    const stanza = buildTaskEvent(event);
    expect(stanza.getChild('event', 'urn:xmpp:agent-task:0')).toBeDefined();
    expect(parseTaskEvent(stanza)).toEqual(event);
  });

  it.each([
    [
      'a non-normal message type',
      xml(
        'message',
        { type: 'chat' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'progress',
          },
          '{"percent":50}',
        ),
      ),
      'invalid task event message type',
    ],
    [
      'multiple lifecycle events',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'progress',
          },
          '{"percent":25}',
        ),
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-bcdefghijklmnopqrstuvw',
            revision: '2',
            type: 'progress',
          },
          '{"percent":50}',
        ),
      ),
      'exactly one event',
    ],
    [
      'revision zero',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '0',
            type: 'progress',
          },
          '{"percent":50}',
        ),
      ),
      'invalid task event revision',
    ],
    [
      'an unknown event type',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'mystery',
          },
          '{}',
        ),
      ),
      'unknown task event type',
    ],
    [
      'invalid JSON',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'progress',
          },
          '{"percent":',
        ),
      ),
      'JSON',
    ],
    [
      'an unexpected event attribute',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'progress',
            unexpected: 'value',
          },
          '{"percent":50}',
        ),
      ),
      'unsupported attribute',
    ],
    [
      'nested XML in an event payload',
      xml(
        'message',
        { type: 'normal' },
        xml(
          'event',
          {
            xmlns: 'urn:xmpp:agent-task:0',
            'task-id': task.taskId,
            'event-id': 'event-abcdefghijklmnopqrstuv',
            revision: '1',
            type: 'progress',
          },
          xml('json', {}, '{"percent":50}'),
        ),
      ),
      'character data only',
    ],
  ])('rejects %s', (_label, stanza, message) => {
    expect(() => parseTaskEvent(stanza)).toThrow(message);
  });

  it('round-trips durable revision-zero acceptance', () => {
    const request = buildTaskInvocation(task);
    const accepted = {
      requestId: task.requestId,
      taskId: task.taskId,
      revision: 0 as const,
      created: task.createdAt,
      retainUntil: task.retainUntil,
    };
    const stanza = buildAcceptedResult(request, accepted, task.targetJid);
    expect(parseAcceptedResult(stanza)).toEqual(accepted);
    stanza.getChild('accepted', TASK_NS)!.attrs.created = '2026-02-29T10:00:00Z';
    expect(() => parseAcceptedResult(stanza)).toThrow();
  });

  it('builds cancellation, input, and recovery IQs with the remote task identifier', () => {
    const remoteTaskId = 'task-remoteabcdefghijklmnop';
    const cancellation = buildTaskCancellation(task, remoteTaskId, 3, 'stop').getChild(
      'cancel',
      'urn:xmpp:agent-task:0',
    )!;
    expect(cancellation.attrs).toMatchObject({ 'task-id': remoteTaskId, 'expected-revision': '3' });
    expect(cancellation.getChildText('reason')).toBe('stop');
    expect(
      buildTaskCancellation(task, remoteTaskId, 3, '').getChild('cancel', 'urn:xmpp:agent-task:0')?.getChild('reason'),
    ).toBeDefined();
    expect(
      buildTaskCancellation(task, remoteTaskId, 3).getChild('cancel', 'urn:xmpp:agent-task:0')?.getChild('reason'),
    ).toBeUndefined();
    expect(
      buildTaskInput(task, remoteTaskId, 'input-abcdefghijklmnopq', 4, { answer: 42 })
        .getChild('provide-input', 'urn:xmpp:agent-task:0')
        ?.getChildText('input'),
    ).toBe('{"answer":42}');
    expect(buildTaskStateRequest(task, remoteTaskId).attrs.type).toBe('get');
    expect(buildTaskResultRequest(task, remoteTaskId).attrs.type).toBe('get');
  });

  it('parses authenticated action acknowledgements and recovery snapshots', () => {
    const remoteTaskId = 'task-remoteabcdefghijklmnop';
    const action = xml(
      'iq',
      { type: 'result' },
      xml('cancel-accepted', {
        xmlns: 'urn:xmpp:agent-task:0',
        'task-id': remoteTaskId,
        revision: '4',
      }),
    );
    expect(parseTaskActionResult(action, 'cancel-accepted')).toEqual({ taskId: remoteTaskId, revision: 4 });

    const state = xml(
      'iq',
      { type: 'result' },
      xml(
        'task-state',
        {
          xmlns: 'urn:xmpp:agent-task:0',
          'task-id': remoteTaskId,
          endpoint: task.targetJid,
          state: 'completed',
          revision: '5',
          'api-version': task.apiVersion,
          created: task.createdAt,
          updated: task.updatedAt,
          'retain-until': task.retainUntil,
          'result-available': 'true',
        },
        xml('manifest-hash', {}, xml('hash', { xmlns: 'urn:xmpp:hashes:2', algo: 'sha-256' }, task.manifestHash)),
      ),
    );
    expect(parseTaskStateResult(state)).toMatchObject({
      taskId: remoteTaskId,
      endpoint: task.targetJid,
      state: 'completed',
      revision: 5,
      resultAvailable: true,
    });
    state.getChild('task-state', TASK_NS)!.attrs.endpoint = `${task.targetJid}/runtime`;
    expect(() => parseTaskStateResult(state)).toThrow();
    state.getChild('task-state', TASK_NS)!.attrs.endpoint = task.targetJid;
    state.getChild('task-state', TASK_NS)!.attrs.updated = '2026-07-29T24:00:00Z';
    expect(() => parseTaskStateResult(state)).toThrow();

    const result = xml(
      'iq',
      { type: 'result' },
      xml(
        'task-result',
        {
          xmlns: 'urn:xmpp:agent-task:0',
          'task-id': remoteTaskId,
          state: 'completed',
          revision: '5',
          'media-type': 'application/json',
        },
        JSON.stringify({ result: { content: [{ type: 'text', text: 'done' }], isError: false } }),
      ),
    );
    expect(parseTaskResult(result)).toMatchObject({ taskId: remoteTaskId, state: 'completed', revision: 5 });
  });
});
