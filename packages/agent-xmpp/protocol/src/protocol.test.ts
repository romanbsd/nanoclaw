import { describe, expect, it } from 'vitest';
import type { InboundMessage } from './agent-message.js';
import { DEFAULT_PROTOCOL_NAMESPACES, JSON_MEDIA_TYPE, JSON_SCHEMA_MEDIA_TYPE } from './namespaces.js';
import { isApiVersion, isOpaqueIdentifier, isToolName, isXml10Text } from './identifiers.js';
import { bareJid } from './jid.js';
import { parseStrictJson } from './strict-json.js';

describe('ProtoXEP protocol contract', () => {
  it('normalizes resource-qualified JIDs at the shared protocol boundary', () => {
    expect(bareJid('agent@example.org/worker')).toBe('agent@example.org');
    expect(bareJid('agent@example.org')).toBe('agent@example.org');
  });

  it('uses the fixed ProtoXEP v0 namespaces and standard JSON media types', () => {
    expect(DEFAULT_PROTOCOL_NAMESPACES.directory).toBe('urn:xmpp:agent-directory:0');
    expect(DEFAULT_PROTOCOL_NAMESPACES.api).toBe('urn:xmpp:agent-api:0');
    expect(DEFAULT_PROTOCOL_NAMESPACES.tools).toBe('urn:xmpp:agent-tools:0');
    expect(DEFAULT_PROTOCOL_NAMESPACES.tool).toBe('urn:xmpp:agent-tool:0');
    expect(DEFAULT_PROTOCOL_NAMESPACES.endpoint).toBe('urn:xmpp:agent-endpoint:0');
    expect(DEFAULT_PROTOCOL_NAMESPACES.task).toBe('urn:xmpp:agent-task:0');
    expect(JSON_MEDIA_TYPE).toBe('application/json');
    expect(JSON_SCHEMA_MEDIA_TYPE).toBe('application/schema+json');
  });

  it('strictly parses JSON before canonicalization', () => {
    expect(parseStrictJson('{"ok":[true,null,1]}')).toEqual({ ok: [true, null, 1] });
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow('duplicate');
    expect(() => parseStrictJson('"\\ud800"')).toThrow('surrogate');
    expect(() => parseStrictJson('9007199254740993')).toThrow('lossless');
    expect(() => parseStrictJson('{} trailing')).toThrow('trailing');
  });

  it('shares the normative identifier and XML-character boundaries', () => {
    expect(isApiVersion('v')).toBe(true);
    expect(isApiVersion('v'.repeat(64))).toBe(true);
    expect(isApiVersion('')).toBe(false);
    expect(isApiVersion('v'.repeat(65))).toBe(false);
    expect(isApiVersion('v/1')).toBe(false);

    expect(isOpaqueIdentifier('i'.repeat(22))).toBe(true);
    expect(isOpaqueIdentifier('i'.repeat(128))).toBe(true);
    expect(isOpaqueIdentifier('i'.repeat(21))).toBe(false);
    expect(isOpaqueIdentifier('i'.repeat(129))).toBe(false);
    expect(isOpaqueIdentifier(`${'i'.repeat(21)}:`)).toBe(false);

    expect(isToolName('工具/e\u0301')).toBe(true);
    expect(isToolName('')).toBe(false);
    expect(isXml10Text('tab\tline\n')).toBe(true);
    expect(isXml10Text('\u0000')).toBe(false);
    expect(isXml10Text('\ufffe')).toBe(false);
  });
});

describe('protocol examples', () => {
  it('matches human text message shape from API Surface §6.1', () => {
    const msg: InboundMessage = {
      type: 'inbound.message',
      message: {
        id: 'msg_01JZ9X2P3ABCD',
        from: 'roman@example.com',
        to: 'planner@agents.example',
        threadId: 'thread_01JZ9X',
        kind: 'text',
        contentType: 'text/plain',
        body: 'Ask the researcher agent to summarize XEP-0432.',
      },
      delivery: {
        receivedAt: '2026-07-03T20:10:00Z',
        gatewayId: 'gw-1',
        deliveryId: 'del_01JZ9X2P3',
      },
      xmpp: {
        stanzaType: 'chat',
        stableId: 'msg_01JZ9X2P3ABCD',
      },
    };
    expect(msg.message.kind).toBe('text');
    expect(msg.message.body).toContain('XEP-0432');
  });
});
