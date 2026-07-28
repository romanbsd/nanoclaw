import { describe, expect, it } from 'vitest';

import { xml } from '@xmpp/xml';

import { DISCO_INFO_NS } from './agent-api-disco.js';
import { createEmbeddedIqHandler } from './embedded-gateway.js';

describe('embedded gateway IQ boundary', () => {
  it('owns root disco#info without requiring a host IQ handler', async () => {
    const handle = createEmbeddedIqHandler({
      componentJid: 'demo-gateway.example.org',
    });
    const response = await handle(
      xml(
        'iq',
        {
          to: 'demo-gateway.example.org',
          from: 'john@example.org/solstice-flutter',
          id: 'disco7',
          type: 'get',
        },
        xml('query', { xmlns: DISCO_INFO_NS }),
      ),
    );

    expect(response?.attrs).toMatchObject({
      to: 'john@example.org/solstice-flutter',
      from: 'demo-gateway.example.org',
      id: 'disco7',
      type: 'result',
    });
    expect(response?.getChild('query', DISCO_INFO_NS)?.getChild('identity')?.attrs).toMatchObject({
      category: 'automation',
      type: 'agent-gateway',
    });
  });
});
