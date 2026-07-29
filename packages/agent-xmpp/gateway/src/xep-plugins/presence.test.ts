import { describe, expect, it } from 'vitest';
import { xml } from '@xmpp/xml';

import { buildUnavailablePresence, handleVirtualAgentPresence, virtualAgentPresenceJid } from './presence.js';

const agent = { jid: 'jane@agents.test', name: 'Jane' };

describe('virtual-agent presence', () => {
  it('answers a probe with available presence', () => {
    const result = handleVirtualAgentPresence(
      xml('presence', { type: 'probe', from: 'john@example.test/desktop', to: agent.jid }),
      agent,
    );
    const [response] = result.responses;
    expect(result.subscriptionChange).toEqual({
      subscriberJid: 'john@example.test',
      subscribed: true,
    });
    expect(response.attrs.from).toBe(virtualAgentPresenceJid(agent));
    expect(response.attrs.to).toBe('john@example.test/desktop');
    expect(response.attrs.type).toBeUndefined();
    expect(response.getChildText('show')).toBe('chat');
  });

  it('accepts a subscription before publishing presence', () => {
    const result = handleVirtualAgentPresence(
      xml('presence', { type: 'subscribe', from: 'john@example.test/desktop', to: agent.jid }),
      agent,
    );
    const { responses } = result;
    expect(result.subscriptionChange).toEqual({
      subscriberJid: 'john@example.test',
      subscribed: true,
    });
    expect(responses.map((response) => response.attrs.type)).toEqual(['subscribed', undefined]);
    expect(responses.map((response) => response.attrs.from)).toEqual([agent.jid, virtualAgentPresenceJid(agent)]);
  });

  it('publishes unavailable presence before a planned component shutdown', () => {
    const response = buildUnavailablePresence(agent, 'john@example.test/desktop');
    expect(response.attrs).toMatchObject({
      from: virtualAgentPresenceJid(agent),
      to: 'john@example.test/desktop',
      type: 'unavailable',
    });
  });
});
