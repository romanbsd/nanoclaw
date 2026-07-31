import { readFile } from 'node:fs/promises';

import type { RegisteredAgent } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';
import { validateXML, type XMLFileInfo } from 'xmllint-wasm';

import { buildManifestResult, buildSchemaResult } from './agent-api-disco.js';

const registered: RegisteredAgent = {
  manifest: {
    manifestSpecVersion: '0',
    agent: { jid: 'mike@agents.test', name: 'mike', version: '1.0.0' },
    tools: [],
  },
  manifestHash: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  canonicalManifest:
    '{"agent":{"jid":"mike@agents.test","name":"mike","version":"1.0.0"},"manifestSpecVersion":"0","tools":[]}',
  tools: [
    {
      name: 'localtime',
      inputSchema: { additionalProperties: false, properties: {}, type: 'object' },
      outputSchema: { type: 'object' },
      inputSchemaHash: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      outputSchemaHash: 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=',
    },
  ],
  tenantId: 'tenant-a',
  active: true,
  registeredAt: '2026-07-31T00:00:00.000Z',
};

const request = xml('iq', {
  type: 'get',
  id: 'contract',
  from: 'john@example.test/client',
  to: registered.manifest.agent.jid,
});

describe('production Agent API output against the normative XSD', () => {
  it('validates manifest and both schema response payloads', async () => {
    const payloads = [
      buildManifestResult(request, registered).getChild('manifest', 'urn:xmpp:agent-api:0')!,
      buildSchemaResult(request, registered, registered.tools[0]!, 'input').getChild('schema', 'urn:xmpp:agent-api:0')!,
      buildSchemaResult(request, registered, registered.tools[0]!, 'output').getChild(
        'schema',
        'urn:xmpp:agent-api:0',
      )!,
    ];
    const schema: XMLFileInfo = {
      fileName: 'agent-api.xsd',
      contents: await readFile(new URL('../../protocol/schema/agent-api.xsd', import.meta.url), 'utf8'),
    };
    const result = await validateXML({
      schema,
      xml: payloads.map((payload, index) => ({ fileName: `production-${index}.xml`, contents: payload.toString() })),
    });

    expect(result.errors, result.rawOutput).toEqual([]);
    expect(result.valid).toBe(true);
  });
});
