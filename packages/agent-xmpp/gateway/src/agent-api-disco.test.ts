import type { RegisteredAgent } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';

import {
  DATA_FORMS_NS,
  DISCO_INFO_NS,
  DISCO_ITEMS_NS,
  buildAgentDirectory,
  buildAgentInfo,
  buildManifestResult,
  buildToolInfo,
  buildToolItems,
  buildSchemaResult,
  toolFromNode,
  toolNode,
  toolsNode,
} from './agent-api-disco.js';
import { parseRsm } from './rsm-codec.js';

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
  it('uses version-pinned nodes and unrestricted unpadded base64url tool names', () => {
    const node = toolNode(registered.manifest.agent.version, registered.tools[0]!.name);
    expect(node).toMatch(/^urn:xmpp:agent-tool:0#1\.2\.3#[A-Za-z0-9_-]+$/);
    expect(node).not.toContain('=');
    expect(toolFromNode(node)).toEqual({ version: '1.2.3', name: registered.tools[0]!.name });
    expect(toolFromNode(`${node}=`)).toBeNull();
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
      read_only: '1',
      destructive: '0',
      idempotent: '1',
      open_world: '0',
    });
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

  it('applies RSM paging to directory and tool listings in stable order', () => {
    const directoryRequest = xml(
      'iq',
      { type: 'get', id: 'directory', from: 'jane@test', to: 'agents.test' },
      xml(
        'query',
        { xmlns: DISCO_ITEMS_NS, node: 'urn:xmpp:agent-directory:0' },
        xml('set', { xmlns: 'http://jabber.org/protocol/rsm' }, xml('max', {}, '1')),
      ),
    );
    const second = {
      ...registered,
      manifest: {
        ...registered.manifest,
        agent: { ...registered.manifest.agent, jid: 'zoe@agents.test', name: 'zoe' },
      },
    };
    const result = buildAgentDirectory(directoryRequest, 'agents.test', [second, registered]);
    expect(
      result
        .getChild('query', DISCO_ITEMS_NS)!
        .getChildren('item')
        .map((item) => item.attrs.jid),
    ).toEqual(['mike@agents.test']);
    expect(parseRsm(result.getChild('query', DISCO_ITEMS_NS)!)).toMatchObject({});

    const toolsRequest = request(DISCO_ITEMS_NS, toolsNode('1.2.3'));
    expect(
      buildToolItems(toolsRequest, registered).getChild('query', DISCO_ITEMS_NS)!.getChild('item')?.attrs.node,
    ).toBe(toolNode('1.2.3', registered.tools[0]!.name));
  });
});
