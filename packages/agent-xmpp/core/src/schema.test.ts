import { afterAll, describe, expect, it } from 'vitest';

import {
  SCHEMA_MAX_DEPTH,
  SCHEMA_MAX_NODES,
  SCHEMA_MAX_PATTERN_BYTES,
  assertJsonValueBounded,
  canonicalJson,
  closeSchemaWorkers,
  digestJson,
  parseManifestJson,
  preflightSchema,
  registeredTools,
  validateManifest,
  validateJson,
  validateJsonBounded,
  validateTaskEventPayload,
} from './schema.js';

function manifestFixture(): Record<string, unknown> {
  return {
    manifestSpecVersion: '0',
    agent: {
      jid: 'agent@test',
      name: 'agent',
      title: 'Agent',
      description: 'Description',
      version: '1',
      vendor: 'Vendor',
    },
    implementation: { name: 'implementation', version: '1' },
    mcpProtocolVersion: '2025-11-25',
    tools: [{ name: 'tool', inputSchema: {} }],
  };
}

function deletePath(value: Record<string, unknown>, path: string[]): void {
  const parent = path.slice(0, -1).reduce<Record<string, unknown>>((current, member) => {
    const next = current[member];
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error(`invalid fixture path: ${path}`);
    return next as Record<string, unknown>;
  }, value);
  delete parent[path.at(-1)!];
}

afterAll(async () => {
  await closeSchemaWorkers();
});

describe('ProtoXEP JSON contract', () => {
  it('canonicalizes RFC 8785 ordering, escaping, numbers, and negative zero', () => {
    expect(
      canonicalJson({
        literals: [null, true, false],
        // eslint-disable-next-line no-loss-of-precision -- exact RFC 8785 canonicalization vector
        numbers: [333333333.33333329, 1e30, 4.5, 0.002, 1e-27, -0],
        string: '€$\u000f\nA\'B"\\\\/',
      }),
    ).toBe(
      '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27,0],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\/"}',
    );
    expect(digestJson({ a: 1 })).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it('rejects duplicate keys and malformed Unicode before manifest validation', () => {
    expect(() =>
      parseManifestJson(
        '{"manifestSpecVersion":"0","agent":{"jid":"a@test","name":"a","version":"1"},"tools":[],"tools":[]}',
      ),
    ).toThrow('duplicate');
    expect(() =>
      parseManifestJson(
        '{"manifestSpecVersion":"0","agent":{"jid":"a@test","name":"\\ud800","version":"1"},"tools":[]}',
      ),
    ).toThrow('surrogate');
  });

  it('keeps public profile URIs aligned with the normative HTTPS-only manifest schema', () => {
    expect(() =>
      parseManifestJson(
        '{"manifestSpecVersion":"0","agent":{"jid":"a@test","name":"a","version":"1","homepage":"http://example.test"},"tools":[]}',
      ),
    ).toThrow('pattern');
    expect(() =>
      parseManifestJson(
        '{"manifestSpecVersion":"0","agent":{"jid":"a@test","name":"a","version":"1","avatarUrl":"https://example.test/avatar.png"},"tools":[]}',
      ),
    ).not.toThrow();
    for (const uri of [
      'HTTPS://example.test/profile',
      'https://user@example.test/profile',
      'https://user:secret@example.test/profile',
    ]) {
      expect(() =>
        parseManifestJson(
          JSON.stringify({
            manifestSpecVersion: '0',
            agent: { jid: 'a@test', name: 'a', version: '1', homepage: uri },
            tools: [],
          }),
        ),
      ).toThrow();
    }
  });

  it.each([
    ['manifestSpecVersion', ['manifestSpecVersion']],
    ['agent', ['agent']],
    ['tools', ['tools']],
    ['agent.jid', ['agent', 'jid']],
    ['agent.name', ['agent', 'name']],
    ['agent.version', ['agent', 'version']],
    ['implementation.name', ['implementation', 'name']],
    ['implementation.version', ['implementation', 'version']],
    ['tools[].name', ['tools', '0', 'name']],
    ['tools[].inputSchema', ['tools', '0', 'inputSchema']],
  ])('rejects a manifest missing required member %s', (_label, path) => {
    const value = manifestFixture();
    if (path[0] === 'tools' && path.length > 1) {
      const tools = value.tools as Array<Record<string, unknown>>;
      delete tools[0]![path.at(-1)!];
    } else {
      deletePath(value, path);
    }
    expect(() => validateManifest(value)).toThrow();
  });

  it.each([
    [
      'agent.name',
      128,
      (text) => ({ ...manifestFixture(), agent: { ...(manifestFixture().agent as object), name: text } }),
    ],
    [
      'agent.title',
      256,
      (text) => ({ ...manifestFixture(), agent: { ...(manifestFixture().agent as object), title: text } }),
    ],
    [
      'agent.description',
      4096,
      (text) => ({ ...manifestFixture(), agent: { ...(manifestFixture().agent as object), description: text } }),
    ],
    [
      'agent.vendor',
      256,
      (text) => ({ ...manifestFixture(), agent: { ...(manifestFixture().agent as object), vendor: text } }),
    ],
    ['implementation.name', 128, (text) => ({ ...manifestFixture(), implementation: { name: text, version: '1' } })],
    [
      'implementation.version',
      128,
      (text) => ({ ...manifestFixture(), implementation: { name: 'implementation', version: text } }),
    ],
    ['tool.title', 256, (text) => ({ ...manifestFixture(), tools: [{ name: 'tool', title: text, inputSchema: {} }] })],
    [
      'tool.description',
      8192,
      (text) => ({ ...manifestFixture(), tools: [{ name: 'tool', description: text, inputSchema: {} }] }),
    ],
    [
      'requiredPermissions[]',
      256,
      (text) => ({
        ...manifestFixture(),
        tools: [
          {
            name: 'tool',
            inputSchema: {},
            'urn:xmpp:agent-api:0': { requiredPermissions: [text] },
          },
        ],
      }),
    ],
    [
      'tags[]',
      128,
      (text) => ({
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { tags: [text] } }],
      }),
    ],
  ] satisfies Array<[string, number, (text: string) => unknown]>)(
    'accepts the %s maximum and rejects maximum + 1',
    (_label, maximum, create) => {
      expect(() => validateManifest(create('x'.repeat(maximum)))).not.toThrow();
      expect(() => validateManifest(create('x'.repeat(maximum + 1)))).toThrow();
    },
  );

  it('enforces public URI, tool-count, endpoint-JID, and API-version maxima at their boundaries', () => {
    const uriPrefix = 'https://example.test/';
    for (const member of ['homepage', 'avatarUrl']) {
      const atLimit = {
        ...manifestFixture(),
        agent: {
          ...(manifestFixture().agent as object),
          [member]: `${uriPrefix}${'x'.repeat(2048 - uriPrefix.length)}`,
        },
      };
      expect(() => validateManifest(atLimit)).not.toThrow();
      const overLimit = structuredClone(atLimit);
      (overLimit.agent as Record<string, string>)[member] += 'x';
      expect(() => validateManifest(overLimit)).toThrow();
    }

    const atToolLimit = {
      ...manifestFixture(),
      tools: Array.from({ length: 4096 }, (_, index) => ({ name: `tool-${index}`, inputSchema: {} })),
    };
    expect(() => validateManifest(atToolLimit)).not.toThrow();
    expect(() =>
      validateManifest({
        ...atToolLimit,
        tools: [...atToolLimit.tools, { name: 'tool-over-limit', inputSchema: {} }],
      }),
    ).toThrow();

    expect(() =>
      validateManifest({
        ...manifestFixture(),
        agent: { ...(manifestFixture().agent as object), jid: `${'a'.repeat(3068)}@x.y` },
      }),
    ).toThrow();
    expect(() =>
      validateManifest({
        ...manifestFixture(),
        agent: { ...(manifestFixture().agent as object), version: 'v'.repeat(64) },
      }),
    ).not.toThrow();
    expect(() =>
      validateManifest({
        ...manifestFixture(),
        agent: { ...(manifestFixture().agent as object), version: 'v'.repeat(65) },
      }),
    ).toThrow();
  });

  it('rejects invalid manifest constants, patterns, and minimum values', () => {
    for (const invalid of [
      { ...manifestFixture(), manifestSpecVersion: '1' },
      { ...manifestFixture(), agent: { ...(manifestFixture().agent as object), name: '' } },
      { ...manifestFixture(), implementation: { name: '', version: '1' } },
      { ...manifestFixture(), implementation: { name: 'implementation', version: '' } },
      { ...manifestFixture(), mcpProtocolVersion: '2025-1-1' },
      { ...manifestFixture(), tools: [{ name: '', inputSchema: {} }] },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { requiredPermissions: [''] } }],
      },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { tags: [''] } }],
      },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { defaultTimeoutSeconds: 0 } }],
      },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { maximumTimeoutSeconds: 1.5 } }],
      },
    ]) {
      expect(() => validateManifest(invalid)).toThrow();
    }
  });

  it('enforces tool extension placement, URI-valued names, uniqueness, and XMPP extension constraints', () => {
    expect(() =>
      validateManifest({
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'https://example.test/tool-extension': { custom: true } }],
      }),
    ).not.toThrow();

    for (const invalid of [
      { ...manifestFixture(), 'https://example.test/top-level': {} },
      {
        ...manifestFixture(),
        agent: { ...(manifestFixture().agent as object), 'https://example.test/agent-extension': {} },
      },
      {
        ...manifestFixture(),
        implementation: {
          ...(manifestFixture().implementation as object),
          'https://example.test/implementation-extension': {},
        },
      },
      { ...manifestFixture(), tools: [{ name: 'tool', inputSchema: {}, custom: true }] },
      { ...manifestFixture(), tools: [{ name: 'tool', inputSchema: {}, 'HTTPS://example.test/extension': {} }] },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { unknown: true } }],
      },
      {
        ...manifestFixture(),
        tools: [
          { name: 'duplicate', inputSchema: {} },
          { name: 'duplicate', inputSchema: {} },
        ],
      },
      {
        ...manifestFixture(),
        tools: [
          {
            name: 'tool',
            inputSchema: {},
            'urn:xmpp:agent-api:0': { requiredPermissions: ['same', 'same'] },
          },
        ],
      },
      {
        ...manifestFixture(),
        tools: [{ name: 'tool', inputSchema: {}, 'urn:xmpp:agent-api:0': { tags: ['same', 'same'] } }],
      },
      {
        ...manifestFixture(),
        tools: [
          {
            name: 'tool',
            inputSchema: {},
            'urn:xmpp:agent-api:0': { defaultTimeoutSeconds: 2, maximumTimeoutSeconds: 1 },
          },
        ],
      },
    ]) {
      expect(() => validateManifest(invalid)).toThrow();
    }
  });

  it('rejects HTTPS values that URL parsing would normalize instead of accepting as RFC 3986 text', () => {
    for (const homepage of [
      'https://example.test/a b',
      'https://example.test/a\\b',
      'https://example.test/%',
      'https://example.test/%zz',
      'https://example.test/\n',
      'https://éxample.test/profile',
      'https://example.test:',
      'https://example.test/#fragment',
    ]) {
      expect(() =>
        validateManifest({
          ...manifestFixture(),
          agent: { ...(manifestFixture().agent as object), homepage },
        }),
      ).toThrow();
    }
    expect(() =>
      validateManifest({
        ...manifestFixture(),
        agent: {
          ...(manifestFixture().agent as object),
          homepage: 'https://example.test/a%20b?language=en',
          avatarUrl: 'https://[2001:db8::1]/avatar.png',
        },
      }),
    ).not.toThrow();
  });

  it('preserves annotation absence and explicit false hints without inventing defaults', () => {
    const absent = validateManifest(manifestFixture());
    expect(Object.hasOwn(absent.tools[0]!, 'annotations')).toBe(false);
    expect(Object.hasOwn(registeredTools(absent)[0]!, 'annotations')).toBe(false);

    const explicit = validateManifest({
      ...manifestFixture(),
      tools: [{ name: 'tool', inputSchema: {}, annotations: { readOnlyHint: false, destructiveHint: false } }],
    });
    expect(registeredTools(explicit)[0]?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });

  it.each([
    ['one-character API version', 'v', true],
    ['64-character API version', 'v'.repeat(64), true],
    ['empty API version', '', false],
    ['65-character API version', 'v'.repeat(65), false],
    ['forbidden API-version character', 'v/1', false],
  ])('validates %s before registration digesting', (_label, version, valid) => {
    const encoded = JSON.stringify({
      manifestSpecVersion: '0',
      agent: { jid: 'a@test', name: 'a', version },
      tools: [],
    });
    if (valid) expect(() => parseManifestJson(encoded)).not.toThrow();
    else expect(() => parseManifestJson(encoded)).toThrow();
  });

  it('rejects XML-illegal tool names before registration digesting', () => {
    const encoded = JSON.stringify({
      manifestSpecVersion: '0',
      agent: { jid: 'a@test', name: 'a', version: 'v1' },
      tools: [{ name: 'bad\u0000name', inputSchema: { type: 'object' } }],
    });
    expect(() => parseManifestJson(encoded)).toThrow('invalid XML tool name');
  });

  it.each([
    'Agent@test',
    'agent@TEST',
    'agent@test/runtime',
    'agent name@test',
    'agent@@test',
    'agent@test..invalid',
    'henry\u2163@test',
    '♚@test',
    'a·b@test',
    'agent@a·b.test',
    'agent@[not-ipv6]',
  ])('rejects non-normalized endpoint JID %s before registration digesting', (jid) => {
    expect(() =>
      parseManifestJson(
        JSON.stringify({
          manifestSpecVersion: '0',
          agent: { jid, name: 'a', version: 'v1' },
          tools: [],
        }),
      ),
    ).toThrow('normalized endpoint bare JID');
  });

  it('accepts a normalized internationalized endpoint JID', () => {
    const manifest = parseManifestJson(
      JSON.stringify({
        manifestSpecVersion: '0',
        agent: { jid: 'π@bücher.example', name: 'a', version: 'v1' },
        tools: [],
      }),
    );
    expect(manifest.agent.jid).toBe('π@bücher.example');
  });

  it('evaluates 2020-12 unevaluated properties and local dynamic references', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: {
        node: {
          $dynamicAnchor: 'node',
          type: 'object',
          properties: { value: { type: 'number' }, child: { $dynamicRef: '#node' } },
          required: ['value'],
          unevaluatedProperties: false,
        },
      },
      $ref: '#/$defs/node',
    };
    expect(validateJson(schema, { value: 1, child: { value: 2 } })).toEqual([]);
    expect(validateJson(schema, { value: 1, extra: true })[0]).toContain('unevaluated');
  });

  it('rejects external references and unsupported required vocabularies', () => {
    expect(() => preflightSchema({ $ref: 'https://attacker.invalid/schema' }, 'schema')).toThrow('forbidden external');
    expect(() =>
      preflightSchema(
        {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          $vocabulary: { 'https://example.test/custom': true },
        },
        'schema',
      ),
    ).toThrow('unsupported vocabulary');
  });

  it('evaluates untrusted schemas in a bounded worker and caches by hash', async () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { count: { type: 'integer' } },
      required: ['count'],
      additionalProperties: false,
    };
    await expect(validateJsonBounded(schema, { count: 1 }, 2_000)).resolves.toEqual([]);
    await expect(validateJsonBounded(schema, { count: 'one' }, 2_000)).resolves.toEqual(['/count must be integer']);
  });

  it('rejects pathological schema structure and regular expressions during preflight', () => {
    let deepSchema: Record<string, unknown> = {};
    for (let depth = 0; depth <= SCHEMA_MAX_DEPTH; depth++) deepSchema = { annotation: deepSchema };
    expect(() => preflightSchema(deepSchema, 'schema')).toThrow(`depth ${SCHEMA_MAX_DEPTH}`);

    expect(() =>
      preflightSchema({ annotation: Array.from({ length: SCHEMA_MAX_NODES }, () => null) }, 'schema'),
    ).toThrow(`${SCHEMA_MAX_NODES} nodes`);
    expect(() =>
      preflightSchema({ type: 'string', pattern: 'x'.repeat(SCHEMA_MAX_PATTERN_BYTES + 1) }, 'schema'),
    ).toThrow('pattern exceeding');
    expect(() => preflightSchema({ type: 'string', pattern: '[' }, 'schema')).toThrow('invalid ECMA-262 pattern');
  });

  it('bounds in-memory JSON values before schema workers or persistence', () => {
    expect(() => assertJsonValueBounded({ result: 'ok' }, 15, 'result')).not.toThrow();
    expect(() => assertJsonValueBounded({ result: 'too large' }, 15, 'result')).toThrow('exceeds 15 bytes');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => assertJsonValueBounded(cyclic, 1_024, 'result')).toThrow('cyclic');
  });

  it('terminates pathological regex evaluation and replaces the worker', async () => {
    await expect(validateJsonBounded({ type: 'string' }, 'warm', 2_000)).resolves.toEqual([]);
    await expect(validateJsonBounded({ type: 'string', pattern: '^(a+)+$' }, `${'a'.repeat(32)}!`, 50)).rejects.toThrow(
      'timed out',
    );
    await expect(validateJsonBounded({ type: 'integer' }, 1, 2_000)).resolves.toEqual([]);
  });

  it('compiles distinct task event payload schemas without reusing the artifact id', async () => {
    await expect(
      validateTaskEventPayload('status', {
        state: 'running',
        updatedAt: '2026-07-28T10:00:00.000Z',
      }),
    ).resolves.toEqual([]);
    await expect(
      validateTaskEventPayload('completed', {
        result: { content: [], structuredContent: { recovered: true } },
      }),
    ).resolves.toEqual([]);
  });

  it('binds every lifecycle event type to only its normative payload shape', async () => {
    const payloads = {
      status: { state: 'running', updatedAt: '2026-07-29T10:00:00Z' },
      progress: { percent: 50 },
      input_required: {
        requestId: 'input-abcdefghijklmnop',
        question: 'Continue?',
        inputSchema: { type: 'boolean' },
        createdAt: '2026-07-29T10:00:00Z',
      },
      completed: { result: { content: [] } },
      failed: { error: { code: 'tool_error', message: 'failed', retryable: false } },
      cancelled: { reason: 'caller request' },
    } as const;
    const types = Object.keys(payloads) as Array<keyof typeof payloads>;

    for (const type of types) {
      await expect(validateTaskEventPayload(type, payloads[type])).resolves.toEqual([]);
      for (const otherType of types) {
        if (otherType === type) continue;
        const errors = await validateTaskEventPayload(type, payloads[otherType]);
        expect(errors, `${type} must reject ${otherType} payload`).not.toEqual([]);
      }
    }
  });

  it.each([
    ['missing timezone', '2026-07-29T10:00:00'],
    ['impossible date', '2026-02-29T10:00:00Z'],
    ['invalid hour', '2026-07-29T24:00:00Z'],
    ['invalid offset', '2026-07-29T10:00:00+14:01'],
  ])('rejects lifecycle XEP-0082 timestamp with %s', async (_label, updatedAt) => {
    await expect(validateTaskEventPayload('status', { state: 'running', updatedAt })).resolves.not.toEqual([]);
  });

  it('rejects lifecycle casing drift and unknown top-level members', async () => {
    await expect(
      validateTaskEventPayload('status', {
        state: 'running',
        updated_at: '2026-07-29T10:00:00Z',
      }),
    ).resolves.not.toEqual([]);
    await expect(
      validateTaskEventPayload('progress', {
        percent: 50,
        unexpected: true,
      }),
    ).resolves.not.toEqual([]);
  });
});
