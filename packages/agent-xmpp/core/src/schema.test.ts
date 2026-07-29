import { afterAll, describe, expect, it } from 'vitest';

import {
  canonicalJson,
  closeSchemaWorkers,
  digestJson,
  parseManifestJson,
  preflightSchema,
  validateJson,
  validateJsonBounded,
  validateTaskEventPayload,
} from './schema.js';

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
});
