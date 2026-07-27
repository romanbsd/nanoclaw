import { DEFAULT_PROTOCOL_NAMESPACES } from '@agent-xmpp/protocol';
import { DISCO_ITEMS_NS, SEARCH_NS, type Element } from '@agent-xmpp/gateway';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb, runMigrations } from '../db/index.js';
import { XmppAgentGatewayStore } from '../modules/xmpp-agent-gateway/store.js';
import { createXmppAgentIqHandler } from './xmpp-agent-iq.js';

const componentJid = 'gateway.example.org';
const agentJid = `alpha@${componentJid}`;

function element(name: string, attrs: Record<string, string> = {}, ...children: Array<Element | string>): Element {
  const value = {
    name,
    attrs,
    children,
    getChild(childName: string, xmlns?: string) {
      return children.find(
        (child): child is Element =>
          typeof child !== 'string' && child.name === childName && (!xmlns || child.attrs.xmlns === xmlns),
      );
    },
    getChildren(childName: string) {
      return children.filter((child): child is Element => typeof child !== 'string' && child.name === childName);
    },
    getChildText(childName: string) {
      return this.getChild(childName)?.getText();
    },
    getText() {
      return children.filter((child): child is string => typeof child === 'string').join('');
    },
    is(childName: string) {
      return name === childName;
    },
  };
  return value as Element;
}

function request(from: string, type: 'get' | 'set', payload: Element): Element {
  return element('iq', { from, to: componentJid, type, id: `iq-${Date.now()}` }, payload);
}

function itemJids(result: Element | null, namespace: string): string[] {
  return (
    result
      ?.getChild('query', namespace)
      ?.getChildren('item')
      .map((item: Element) => String(item.attrs.jid)) ?? []
  );
}

describe('XMPP agent IQ tenant visibility', () => {
  beforeEach(() => {
    initTestDb();
    runMigrations(getDb());
  });

  afterEach(() => closeDb());

  it('applies the same tenant policy to custom directory, node-less directory, and search', () => {
    const store = new XmppAgentGatewayStore();
    store.registerManifest(
      {
        specVersion: DEFAULT_PROTOCOL_NAMESPACES.api,
        agent: { jid: agentJid, name: 'alpha', title: 'Alpha', version: '1.0.0' },
        capabilities: {},
        operations: [],
      },
      'integration-tenant',
    );
    const handle = createXmppAgentIqHandler({
      componentJid,
      tenantForSender: (sender) => (sender.startsWith('peer@') ? 'integration-tenant' : 'default'),
      store,
    });

    const visibleDirectory = handle(
      request(
        'peer@example.org/desktop',
        'get',
        element('query', { xmlns: DISCO_ITEMS_NS, node: DEFAULT_PROTOCOL_NAMESPACES.directory }),
      ),
    );
    expect(itemJids(visibleDirectory, DISCO_ITEMS_NS)).toEqual([agentJid]);

    const hiddenDirectory = handle(
      request('john@example.org/desktop', 'get', element('query', { xmlns: DISCO_ITEMS_NS })),
    );
    expect(itemJids(hiddenDirectory, DISCO_ITEMS_NS)).toEqual([]);

    const hiddenSearch = handle(
      request('john@example.org/desktop', 'set', element('query', { xmlns: SEARCH_NS }, element('nick', {}, 'alpha'))),
    );
    expect(itemJids(hiddenSearch, SEARCH_NS)).toEqual([]);

    const visibleSearch = handle(
      request('peer@example.org/desktop', 'set', element('query', { xmlns: SEARCH_NS }, element('nick', {}, 'alpha'))),
    );
    expect(itemJids(visibleSearch, SEARCH_NS)).toEqual([agentJid]);
  });
});
