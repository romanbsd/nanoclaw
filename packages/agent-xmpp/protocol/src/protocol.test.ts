import { describe, expect, it } from 'vitest';
import type { InboundMessage } from './agent-message.js';
import { DEFAULT_PROTOCOL_NAMESPACES, JSON_MEDIA_TYPE, JSON_SCHEMA_MEDIA_TYPE } from './namespaces.js';
import { isApiVersion, isOpaqueIdentifier, isToolName, isXep0082DateTime, isXml10Text } from './identifiers.js';
import { bareJid, isNormalizedEndpointJid, normalizeEndpointJid, sameEndpointJid } from './jid.js';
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

  it('prepares, validates, and compares endpoint bare JIDs', () => {
    expect(isNormalizedEndpointJid('weather@agents.example')).toBe(true);
    expect(normalizeEndpointJid('WEATHER@AGENTS.EXAMPLE')).toBe('weather@agents.example');
    expect(normalizeEndpointJid('e\u0301@agents.example')).toBe('é@agents.example');
    expect(sameEndpointJid('É@AGENTS.EXAMPLE', 'e\u0301@agents.example')).toBe(true);

    for (const invalid of [
      'weather@agents.example/runtime',
      'weather@@agents.example',
      '@agents.example',
      'weather@',
      'weather name@agents.example',
      'weather@agents..example',
    ]) {
      expect(normalizeEndpointJid(invalid)).toBeNull();
      expect(isNormalizedEndpointJid(invalid)).toBe(false);
    }
  });

  it.each([
    ['UTC', '2026-07-29T12:34:56Z', true],
    ['fractional seconds', '2024-02-29T12:34:56.123456Z', true],
    ['maximum timezone offset', '2026-07-29T12:34:56+14:00', true],
    ['missing timezone', '2026-07-29T12:34:56', false],
    ['impossible calendar date', '2026-02-29T12:34:56Z', false],
    ['hour 24', '2026-07-29T24:00:00Z', false],
    ['offset beyond 14 hours', '2026-07-29T12:34:56+14:01', false],
    ['lowercase timezone', '2026-07-29T12:34:56z', false],
  ])('validates XEP-0082 date-time: %s', (_label, value, valid) => {
    expect(isXep0082DateTime(value)).toBe(valid);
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
