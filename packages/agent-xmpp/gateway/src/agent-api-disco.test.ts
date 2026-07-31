import { RSM_NS, type RegisteredAgent } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';

import {
  DATA_FORMS_NS,
  DISCO_INFO_NS,
  DISCO_ITEMS_NS,
  buildAgentDirectory,
  buildAgentInfo,
  buildDirectoryInfo,
  buildManifestResult,
  buildToolCollectionInfo,
  buildToolInfo,
  buildToolItems,
  buildSchemaResult,
  parseManifestRequest,
  parseSchemaRequest,
  toolFromNode,
  toolNode,
  toolsNode,
  toolsVersionFromNode,
} from './agent-api-disco.js';
import { buildHash } from './hash-codec.js';

const registered: RegisteredAgent = {
  manifest: {
    manifestSpecVersion: '0',
    agent: { jid: 'mike@agents.test', name: 'mike', title: 'Mike', version: '1.2.3' },
    tools: [],
  },
  manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  canonicalManifest:
    '{"agent":{"jid":"mike@agents.test","name":"mike","title":"Mike","version":"1.2.3"},"manifestSpecVersion":"0","tools":[]}',
  tools: [
    {
      name: 'files/read 自由',
      title: 'Read',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object' },
      inputSchemaHash: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      outputSchemaHash: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      xmpp: { supportsProgress: true, supportsCancellation: true, supportsInput: true },
    },
  ],
  tenantId: 'tenant-a',
  active: true,
  registeredAt: '2026-07-28T00:00:00.000Z',
};

function request(namespace: string, node?: string) {
  return xml(
    'iq',
    { type: 'get', id: 'iq-1', from: 'jane@agents.test/device', to: registered.manifest.agent.jid },
    xml('query', { xmlns: namespace, ...(node ? { node } : {}) }),
  );
}

describe('ProtoXEP discovery codecs', () => {
  it('parses the exact manifest and schema retrieval request contracts', () => {
    expect(
      parseManifestRequest(
        xml('iq', { type: 'get' }, xml('manifest-request', { xmlns: 'urn:xmpp:agent-api:0', version: '1.2.3' })),
      ),
    ).toEqual({ version: '1.2.3' });
    expect(
      parseManifestRequest(xml('iq', { type: 'get' }, xml('manifest-request', { xmlns: 'urn:xmpp:agent-api:0' }))),
    ).toEqual({});
    expect(
      parseSchemaRequest(
        xml(
          'iq',
          { type: 'get' },
          xml(
            'schema-request',
            { xmlns: 'urn:xmpp:agent-api:0', tool: 'files/read', version: '1.2.3', direction: 'input' },
            buildHash(registered.manifestHash),
          ),
        ),
      ),
    ).toEqual({
      tool: 'files/read',
      version: '1.2.3',
      direction: 'input',
      manifestHash: registered.manifestHash,
    });
  });

  it.each([
    ['missing version', 'get', { tool: 'files/read', direction: 'input' }, [buildHash(registered.manifestHash)]],
    [
      'wrong IQ type',
      'set',
      { tool: 'files/read', version: '1.2.3', direction: 'input' },
      [buildHash(registered.manifestHash)],
    ],
    [
      'extra attribute',
      'get',
      { tool: 'files/read', version: '1.2.3', direction: 'input', extra: 'true' },
      [buildHash(registered.manifestHash)],
    ],
    [
      'duplicate hash',
      'get',
      { tool: 'files/read', version: '1.2.3', direction: 'input' },
      [buildHash(registered.manifestHash), buildHash(registered.manifestHash)],
    ],
    [
      'unexpected text',
      'get',
      { tool: 'files/read', version: '1.2.3', direction: 'input' },
      [buildHash(registered.manifestHash), 'unexpected'],
    ],
  ])('rejects a schema request with %s', (_label, type, attrs, children) => {
    expect(() =>
      parseSchemaRequest(
        xml('iq', { type }, xml('schema-request', { xmlns: 'urn:xmpp:agent-api:0', ...attrs }, ...children)),
      ),
    ).toThrow();
  });

  it('uses version-pinned nodes and unrestricted unpadded base64url tool names', () => {
    const node = toolNode(registered.manifest.agent.version, registered.tools[0]!.name);
    expect(node).toMatch(/^urn:xmpp:agent-tool:0#1\.2\.3#[A-Za-z0-9_-]+$/);
    expect(node).not.toContain('=');
    expect(toolFromNode(node)).toEqual({ version: '1.2.3', name: registered.tools[0]!.name });
    expect(toolFromNode(`${node}=`)).toBeNull();
    expect(toolsVersionFromNode(toolsNode('1.2.3'))).toBe('1.2.3');
    expect(toolsVersionFromNode('urn:xmpp:agent-tools:0#bad version')).toBeNull();
  });

  it.each([
    ['one-character version', 'v', true],
    ['64-character version', 'v'.repeat(64), true],
    ['empty version', '', false],
    ['65-character version', 'v'.repeat(65), false],
    ['whitespace version', 'v 1', false],
    ['reserved separator in version', 'v#1', false],
  ])('validates the %s in collection and tool nodes', (_label, version, valid) => {
    if (valid) {
      expect(toolsNode(version)).toBe(`urn:xmpp:agent-tools:0#${version}`);
      expect(toolFromNode(toolNode(version, '工具'))).toEqual({ version, name: '工具' });
    } else {
      expect(() => toolsNode(version)).toThrow('invalid API version');
      expect(() => toolNode(version, 'read')).toThrow('invalid API version');
      const encoded = Buffer.from('read').toString('base64url');
      expect(toolFromNode(`urn:xmpp:agent-tool:0#${version}#${encoded}`)).toBeNull();
    }
  });

  it.each([
    ['padded base64url', 'cmVhZA='],
    ['malformed base64url', 'cmVhZA!'],
    ['noncanonical base64url', 'AB'],
    ['invalid UTF-8', '_w'],
    ['empty decoding', ''],
    ['XML-illegal decoded name', Buffer.from('bad\u0000name').toString('base64url')],
  ])('rejects %s tool nodes', (_label, encoded) => {
    expect(toolFromNode(`urn:xmpp:agent-tool:0#v1#${encoded}`)).toBeNull();
  });

  it('compares tool names by exact Unicode code points', () => {
    const composed = 'é';
    const decomposed = 'e\u0301';
    const composedNode = toolNode('v1', composed);
    const decomposedNode = toolNode('v1', decomposed);
    expect(composedNode).not.toBe(decomposedNode);
    expect(toolFromNode(composedNode)?.name).toBe(composed);
    expect(toolFromNode(decomposedNode)?.name).toBe(decomposed);
  });

  it('advertises endpoint/task features and preserves every MCP annotation including open_world=false', () => {
    const endpoint = buildAgentInfo(request(DISCO_INFO_NS), registered).getChild('query', DISCO_INFO_NS)!;
    const features = endpoint.getChildren('feature').map((feature) => feature.attrs.var);
    expect(features).toEqual(
      expect.arrayContaining([
        'urn:xmpp:agent-endpoint:0',
        'urn:xmpp:agent-api:0#manifest',
        'urn:xmpp:agent-api:0#schema',
        'urn:xmpp:agent-task:0',
        'urn:xmpp:agent-task:0#progress',
        'urn:xmpp:agent-task:0#cancel',
        'urn:xmpp:agent-task:0#input',
      ]),
    );
    const info = buildToolInfo(
      request(DISCO_INFO_NS, toolNode('1.2.3', registered.tools[0]!.name)),
      registered,
      registered.tools[0]!,
    );
    const fields = info.getChild('query', DISCO_INFO_NS)!.getChild('x', DATA_FORMS_NS)!.getChildren('field');
    const values = Object.fromEntries(fields.map((field) => [field.attrs.var, field.getChildText('value')]));
    expect(values).toMatchObject({
      FORM_TYPE: 'urn:xmpp:agent-tool-info:0',
      name: 'files/read 自由',
      api_version: '1.2.3',
      input_schema_hash_algo: 'sha-256',
      input_schema_hash_value: registered.tools[0]!.inputSchemaHash,
      output_schema_hash_algo: 'sha-256',
      output_schema_hash_value: registered.tools[0]!.outputSchemaHash,
      read_only: '1',
      destructive: '0',
      idempotent: '1',
      open_world: '0',
    });

    const withoutHints = buildToolInfo(
      request(DISCO_INFO_NS, toolNode('1.2.3', registered.tools[0]!.name)),
      registered,
      { ...registered.tools[0]!, title: undefined, annotations: undefined },
    );
    const absentFields = withoutHints
      .getChild('query', DISCO_INFO_NS)!
      .getChild('x', DATA_FORMS_NS)!
      .getChildren('field')
      .map((field) => field.attrs.var);
    expect(absentFields).not.toEqual(
      expect.arrayContaining(['title', 'read_only', 'destructive', 'idempotent', 'open_world']),
    );
  });

  it('describes the directory and pinned tool collection with exact identities and features', () => {
    const directory = buildDirectoryInfo(request(DISCO_INFO_NS, 'urn:xmpp:agent-directory:0'), 'agents.test').getChild(
      'query',
      DISCO_INFO_NS,
    )!;
    expect(directory.attrs.node).toBe('urn:xmpp:agent-directory:0');
    expect(directory.getChild('identity')?.attrs).toMatchObject({
      category: 'automation',
      type: 'agent-directory',
    });
    expect(directory.getChildren('feature').map((feature) => feature.attrs.var)).toEqual([
      DISCO_INFO_NS,
      DISCO_ITEMS_NS,
    ]);

    const collection = buildToolCollectionInfo(request(DISCO_INFO_NS, toolsNode('1.2.3')), registered).getChild(
      'query',
      DISCO_INFO_NS,
    )!;
    expect(collection.attrs.node).toBe(toolsNode('1.2.3'));
    expect(collection.getChild('identity')?.attrs).toMatchObject({
      category: 'automation',
      type: 'agent-tool-collection',
    });
    expect(collection.getChildren('feature').map((feature) => feature.attrs.var)).toEqual([
      DISCO_INFO_NS,
      DISCO_ITEMS_NS,
    ]);
  });

  it('returns canonical manifest and schema bytes with XEP-0300 hashes', () => {
    const manifest = buildManifestResult(request('urn:xmpp:agent-api:0'), registered).getChild(
      'manifest',
      'urn:xmpp:agent-api:0',
    )!;
    expect(manifest.attrs['media-type']).toBe('application/json');
    expect(manifest.getChildText('json')).toBe(registered.canonicalManifest);
    expect(manifest.getChild('hash', 'urn:xmpp:hashes:2')?.attrs.algo).toBe('sha-256');

    const schema = buildSchemaResult(
      request('urn:xmpp:agent-api:0'),
      registered,
      registered.tools[0]!,
      'input',
    ).getChild('schema', 'urn:xmpp:agent-api:0')!;
    expect(schema.attrs['media-type']).toBe('application/schema+json');
    expect(schema.getChildText('json')).toBe('{"type":"object"}');
    expect(schema.getChild('schema-hash')?.getChildText('hash')).toBe(registered.tools[0]!.inputSchemaHash);
  });

  it('applies the complete RSM contract to node-less and directory-node listings', () => {
    const agents = ['zoe', 'anna', 'mike'].map((name) => ({
      ...registered,
      manifest: {
        ...registered.manifest,
        agent: { ...registered.manifest.agent, jid: `${name}@agents.test`, name, title: `${name} title` },
      },
    }));
    const list = (node: string | undefined, ...rsm: ReturnType<typeof xml>[]) =>
      buildAgentDirectory(
        xml(
          'iq',
          { type: 'get', id: 'directory', from: 'jane@test', to: 'agents.test' },
          xml('query', { xmlns: DISCO_ITEMS_NS, ...(node ? { node } : {}) }, xml('set', { xmlns: RSM_NS }, ...rsm)),
        ),
        'agents.test',
        agents,
      ).getChild('query', DISCO_ITEMS_NS)!;

    const first = list(undefined, xml('max', {}, '2'));
    expect(first.attrs.node).toBeUndefined();
    expect(first.getChildren('item').map((item) => item.attrs)).toEqual([
      { jid: 'anna@agents.test', name: 'anna title' },
      { jid: 'mike@agents.test', name: 'mike title' },
    ]);
    expect(first.getChild('set', RSM_NS)?.getChildText('count')).toBe('3');
    expect(first.getChild('set', RSM_NS)?.getChildText('first')).toBe('anna@agents.test');
    expect(first.getChild('set', RSM_NS)?.getChildText('last')).toBe('mike@agents.test');

    const forward = list('urn:xmpp:agent-directory:0', xml('max', {}, '2'), xml('after', {}, 'mike@agents.test'));
    expect(forward.getChildren('item').map((item) => item.attrs.jid)).toEqual(['zoe@agents.test']);

    const backward = list('urn:xmpp:agent-directory:0', xml('max', {}, '2'), xml('before'));
    expect(backward.getChildren('item').map((item) => item.attrs.jid)).toEqual(['mike@agents.test', 'zoe@agents.test']);

    const countOnly = list('urn:xmpp:agent-directory:0', xml('max', {}, '0'));
    expect(countOnly.getChildren('item')).toEqual([]);
    expect(countOnly.getChild('set', RSM_NS)?.getChildText('count')).toBe('3');
  });

  it('orders tools by exact UTF-8 names while using complete encoded nodes as RSM IDs', () => {
    const tools = ['工具', 'é', 'alpha'].map((name) => ({
      ...registered.tools[0]!,
      name,
      title: undefined,
    }));
    const agent = { ...registered, tools };
    const toolsRequest = xml(
      'iq',
      { type: 'get', id: 'tools', from: 'jane@test', to: registered.manifest.agent.jid },
      xml(
        'query',
        { xmlns: DISCO_ITEMS_NS, node: toolsNode('1.2.3') },
        xml('set', { xmlns: RSM_NS }, xml('max', {}, '2')),
      ),
    );
    const first = buildToolItems(toolsRequest, agent).getChild('query', DISCO_ITEMS_NS)!;
    const items = first.getChildren('item');
    expect(items.map((item) => toolFromNode(String(item.attrs.node))?.name)).toEqual(['alpha', 'é']);
    expect(items.every((item) => item.attrs.jid === registered.manifest.agent.jid)).toBe(true);
    expect(first.getChild('set', RSM_NS)?.getChildText('first')).toBe(toolNode('1.2.3', 'alpha'));
    expect(first.getChild('set', RSM_NS)?.getChildText('last')).toBe(toolNode('1.2.3', 'é'));
    expect(first.getChild('set', RSM_NS)?.getChildText('count')).toBe('3');

    const lastRequest = xml(
      'iq',
      { type: 'get', id: 'tools-last', from: 'jane@test', to: registered.manifest.agent.jid },
      xml(
        'query',
        { xmlns: DISCO_ITEMS_NS, node: toolsNode('1.2.3') },
        xml('set', { xmlns: RSM_NS }, xml('max', {}, '2'), xml('after', {}, toolNode('1.2.3', 'é'))),
      ),
    );
    expect(
      buildToolItems(lastRequest, agent)
        .getChild('query', DISCO_ITEMS_NS)!
        .getChildren('item')
        .map((item) => toolFromNode(String(item.attrs.node))?.name),
    ).toEqual(['工具']);
  });
});
