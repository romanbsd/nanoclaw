import { RSM_NS } from '@agent-xmpp/protocol';
import { xml } from '@xmpp/xml';
import { describe, expect, it } from 'vitest';

import { buildRsm, pageRsm, parseRsm } from './rsm-codec.js';

function request(...children: ReturnType<typeof xml>[]) {
  return xml('query', {}, xml('set', { xmlns: RSM_NS }, ...children));
}

describe('XEP-0059 result set management', () => {
  it('parses zero, forward, backward, and server-capped requests', () => {
    expect(parseRsm(request(xml('max', {}, '0')))).toEqual({ max: 0, after: undefined, before: undefined });
    expect(parseRsm(request(xml('max', {}, '500')), 25, 50).max).toBe(50);
    expect(parseRsm(request(xml('max', {}, 'nope')), 25, 50).max).toBe(25);
    expect(parseRsm(request(xml('max', {}, '2'), xml('after', {}, 'b')))).toMatchObject({
      max: 2,
      after: 'b',
    });
    expect(parseRsm(request(xml('max', {}, '2'), xml('before')))).toMatchObject({
      max: 2,
      before: '',
    });
  });

  it.each([
    ['max=0', { max: 0 }, [], undefined, undefined],
    ['one item', { max: 1 }, ['a'], 'a', 'a'],
    ['exact page', { max: 4 }, ['a', 'b', 'c', 'd'], 'a', 'd'],
    ['forward page', { max: 2, after: 'b' }, ['c', 'd'], 'c', 'd'],
    ['empty forward page', { max: 2, after: 'd' }, [], undefined, undefined],
    ['backward page', { max: 2, before: 'c' }, ['a', 'b'], 'a', 'b'],
    ['last page', { max: 2, before: '' }, ['c', 'd'], 'c', 'd'],
    ['empty backward page', { max: 2, before: 'a' }, [], undefined, undefined],
  ] as const)('pages a stable ordered collection: %s', (_label, rsm, expected, first, last) => {
    const page = pageRsm(['d', 'b', 'a', 'c'], (item) => item, {
      after: undefined,
      before: undefined,
      ...rsm,
    });
    expect(page).toEqual({ items: expected, first, last, count: 4 });
  });

  it('separates the octetwise order key from the stable item ID', () => {
    const items = [
      { name: '工具', id: Buffer.from('工具').toString('base64url') },
      { name: 'é', id: Buffer.from('é').toString('base64url') },
    ];
    expect(items.map((item) => item.id).sort()).toEqual([items[0]!.id, items[1]!.id]);

    const page = pageRsm(
      items,
      (item) => item.id,
      { max: 10 },
      (item) => item.name,
    );
    expect(page.items.map((item) => item.name)).toEqual(['é', '工具']);
    expect(page.first).toBe(items[1]!.id);
    expect(page.last).toBe(items[0]!.id);
  });

  it('builds correct first, last, and count metadata for populated and empty pages', () => {
    const populated = buildRsm({ items: ['b'], first: 'b', last: 'b', count: 4 });
    expect(populated.getChildText('first')).toBe('b');
    expect(populated.getChildText('last')).toBe('b');
    expect(populated.getChildText('count')).toBe('4');

    const empty = buildRsm({ items: [], count: 0 });
    expect(empty.getChild('first')).toBeUndefined();
    expect(empty.getChild('last')).toBeUndefined();
    expect(empty.getChildText('count')).toBe('0');
  });
});
