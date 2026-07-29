import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';

import { ProtocolError, hiddenObjectError, protocolErrorIq, type StanzaErrorCondition } from './protocol-error.js';

const ERROR_NS = 'urn:ietf:params:xml:ns:xmpp-stanzas';
const request = xml(
  'iq',
  { type: 'get', id: 'iq-1', from: 'caller@test/device', to: 'agent@test' },
  xml('task-result-request', { xmlns: 'urn:xmpp:agent-task:0', 'task-id': 'task-abcdefghijkl' }),
);

describe('ProtoXEP stanza error mapping', () => {
  it.each([
    ['bad-request', 'modify'],
    ['not-acceptable', 'modify'],
    ['forbidden', 'auth'],
    ['resource-constraint', 'wait'],
    ['service-unavailable', 'wait'],
    ['item-not-found', 'cancel'],
    ['conflict', 'cancel'],
    ['unexpected-request', 'cancel'],
    ['internal-server-error', 'cancel'],
  ] satisfies Array<[StanzaErrorCondition, string]>)('maps %s to a safe %s stanza error', (condition, type) => {
    const result = protocolErrorIq(request, new ProtocolError(condition, `details for ${condition}`));
    expect(result.attrs).toMatchObject({
      type: 'error',
      id: 'iq-1',
      from: 'agent@test',
      to: 'caller@test/device',
    });
    expect(result.getChild('error')?.attrs.type).toBe(type);
    expect(result.getChild('error')?.getChild(condition, ERROR_NS)).toBeDefined();
    if (condition === 'bad-request' || condition === 'resource-constraint' || condition === 'internal-server-error') {
      expect(result.getChild('task-result-request', 'urn:xmpp:agent-task:0')).toBeUndefined();
    } else {
      expect(result.getChild('task-result-request', 'urn:xmpp:agent-task:0')).toBeDefined();
    }
  });

  it('makes hidden and unknown objects textually indistinguishable', () => {
    const hidden = protocolErrorIq(request, hiddenObjectError());
    const unknown = protocolErrorIq(request, new ProtocolError('item-not-found', 'secret tenant detail'));
    expect(hidden.toString()).toBe(unknown.toString());
    expect(hidden.toString()).not.toContain('tenant');
  });

  it('does not expose unexpected host exceptions', () => {
    const result = protocolErrorIq(request, new Error('database password leaked'));
    expect(result.toString()).toContain('Request processing failed');
    expect(result.toString()).not.toContain('password');
    expect(result.getChild('task-result-request', 'urn:xmpp:agent-task:0')).toBeUndefined();
  });

  it('does not reflect malformed attacker-controlled payloads', () => {
    const malformed = xml(
      'iq',
      { type: 'set', id: 'iq-malformed', from: 'caller@test/device', to: 'agent@test' },
      xml('invoke', { xmlns: 'urn:xmpp:agent-task:0' }, 'secret-attacker-payload'),
    );
    const result = protocolErrorIq(malformed, new ProtocolError('bad-request', 'Malformed task invocation'));
    expect(result.getChild('invoke', 'urn:xmpp:agent-task:0')).toBeUndefined();
    expect(result.toString()).not.toContain('secret-attacker-payload');
  });

  it('does not reflect payloads that exceeded a resource limit', () => {
    const oversized = xml(
      'iq',
      { type: 'set', id: 'iq-oversized', from: 'caller@test/device', to: 'agent@test' },
      xml('invoke', { xmlns: 'urn:xmpp:agent-task:0' }, 'oversized-attacker-payload'),
    );
    const result = protocolErrorIq(
      oversized,
      new ProtocolError('resource-constraint', 'JSON payload exceeds a configured resource limit'),
    );
    expect(result.getChild('invoke', 'urn:xmpp:agent-task:0')).toBeUndefined();
    expect(result.toString()).not.toContain('oversized-attacker-payload');
  });
});
