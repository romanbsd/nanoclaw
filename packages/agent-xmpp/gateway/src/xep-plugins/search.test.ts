import type { RegisteredAgent } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it, vi } from 'vitest';

import { DATA_FORMS_NS, SEARCH_NS } from '../agent-api-disco.js';
import { buildSearchFields, buildSearchResults } from './search.js';

function agent(jid: string, name: string, title = name): RegisteredAgent {
  return {
    manifest: {
      specVersion: 'urn:test:api',
      agent: { jid, name, title, version: '1.0.0' },
      capabilities: {},
      operations: [],
    },
    manifestDigest: `digest-${name}`,
    operations: [],
    tenantId: 'tenant-a',
    availability: 'available',
    registeredAt: '2026-07-27T00:00:00.000Z',
  };
}

const agents = [agent('jane@agents.test', 'jane', 'Jane Assistant'), agent('mike@agents.test', 'mike', 'Mike')];

function request(type: 'get' | 'set', child = xml('query', { xmlns: SEARCH_NS })) {
  return xml('iq', { type, id: 'search-1', from: 'user@test/desktop', to: 'agents.test', 'xml:lang': 'en' }, child);
}

describe('Jabber Search (XEP-0055)', () => {
  it('returns the supported legacy field and recommended data form', () => {
    const result = buildSearchFields(request('get'), 'agents.test');
    const query = result.getChild('query', SEARCH_NS)!;
    expect(result.attrs).toMatchObject({
      type: 'result',
      id: 'search-1',
      from: 'agents.test',
      to: 'user@test/desktop',
      'xml:lang': 'en',
    });
    expect(query.getChild('nick')).toBeDefined();
    const form = query.getChild('x', DATA_FORMS_NS)!;
    expect(form.attrs.type).toBe('form');
    expect(
      form
        .getChildren('field')
        .find((field) => field.attrs.var === 'FORM_TYPE')
        ?.getChildText('value'),
    ).toBe(SEARCH_NS);
    expect(form.getChildren('field').find((field) => field.attrs.var === 'nick')?.attrs.type).toBe('text-single');
  });

  it('returns matching legacy items and an empty query when none match', () => {
    const jane = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'JANE'))),
      'agents.test',
      agents,
    );
    expect(
      jane
        .getChild('query', SEARCH_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
    ).toEqual(['jane@agents.test']);

    const none = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'nobody'))),
      'agents.test',
      agents,
    );
    expect(none.getChild('query', SEARCH_NS)?.getChildren('item')).toEqual([]);
  });

  it('matches the JID localpart but not domain fragments', () => {
    const localpart = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'mik'))),
      'agents.test',
      agents,
    );
    expect(
      localpart
        .getChild('query', SEARCH_NS)
        ?.getChildren('item')
        .map((item) => item.attrs.jid),
    ).toEqual(['mike@agents.test']);

    const domain = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'agents.test'))),
      'agents.test',
      agents,
    );
    expect(domain.getChild('query', SEARCH_NS)?.getChildren('item')).toEqual([]);
  });

  it('does not execute cancelled data forms', () => {
    const cancelled = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('x', { xmlns: DATA_FORMS_NS, type: 'cancel' }))),
      'agents.test',
      agents,
    );
    expect(cancelled.getChild('query', SEARCH_NS)?.getChildren('item')).toEqual([]);
    expect(cancelled.getChild('query', SEARCH_NS)?.getChild('x', DATA_FORMS_NS)).toBeUndefined();
  });

  it('uses locale-independent case folding', () => {
    const localeLower = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function () {
      return this.toString().replaceAll('I', 'ı').toLowerCase();
    });
    try {
      const result = buildSearchResults(
        request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick', {}, 'MIKE'))),
        'agents.test',
        agents,
      );
      expect(
        result
          .getChild('query', SEARCH_NS)
          ?.getChildren('item')
          .map((item) => item.attrs.jid),
      ).toEqual(['mike@agents.test']);
    } finally {
      localeLower.mockRestore();
    }
  });

  it('caps unfiltered results at 50 agents', () => {
    const manyAgents = Array.from({ length: 60 }, (_, index) =>
      agent(`agent-${String(index).padStart(2, '0')}@agents.test`, `Agent ${index}`),
    );
    const result = buildSearchResults(
      request('set', xml('query', { xmlns: SEARCH_NS }, xml('nick'))),
      'agents.test',
      manyAgents,
    );
    expect(result.getChild('query', SEARCH_NS)?.getChildren('item')).toHaveLength(50);
  });

  it('accepts and returns XEP-0004 search forms', () => {
    const submit = xml(
      'query',
      { xmlns: SEARCH_NS },
      xml(
        'x',
        { xmlns: DATA_FORMS_NS, type: 'submit' },
        xml('field', { var: 'FORM_TYPE' }, xml('value', {}, SEARCH_NS)),
        xml('field', { var: 'nick' }, xml('value', {}, 'mike')),
      ),
    );
    const result = buildSearchResults(request('set', submit), 'agents.test', agents);
    const form = result.getChild('query', SEARCH_NS)?.getChild('x', DATA_FORMS_NS);
    expect(form?.attrs.type).toBe('result');
    expect(
      form
        ?.getChild('reported')
        ?.getChildren('field')
        .map((field) => field.attrs.var),
    ).toEqual(['jid', 'nick']);
    const values = form
      ?.getChildren('item')[0]
      ?.getChildren('field')
      .map((field) => field.getChildText('value'));
    expect(values).toEqual(['mike@agents.test', 'Mike']);
  });
});
