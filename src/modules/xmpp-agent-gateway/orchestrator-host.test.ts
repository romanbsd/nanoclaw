import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  closeDb,
  getAgentGroup,
  getAgentGroupByFolder,
  getContainerConfig,
  getDb,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  initTestDb,
  runMigrations,
} from '../../db/index.js';
import { getAgentGroupByXmppJid, getXmppAgentIdentity } from './identity.js';
import { NanoclawXmppAgentHost } from './orchestrator-host.js';
import { getOrchestratorAgentByGroupId } from './orchestrator-store.js';
import { XmppAgentGatewayStore } from './store.js';

function manifest(jid: string) {
  return {
    manifestSpecVersion: '0' as const,
    agent: { jid, name: 'agent', title: 'Agent', version: '1.0.0' },
    tools: [
      {
        name: 'conversation.respond',
        description: 'Respond.',
        inputSchema: { type: 'object' as const, properties: {} },
        'urn:xmpp:agent-api:0': {},
      },
    ],
  };
}

describe('NanoclawXmppAgentHost ProtoXEP provisioning', () => {
  const host = new NanoclawXmppAgentHost();

  beforeEach(() => runMigrations(initTestDb()));
  afterEach(() => closeDb());

  it('registers and explicitly activates the injected local JID', async () => {
    const result = await host.provisionAgent({
      name: 'Test Agent',
      agentId: 'test-agent',
      tenantId: 'example.org',
      displayName: 'Test Agent',
      jid: 'test-agent@example.org',
      provider: 'mock',
      model: 'mock',
      mockScenario: 'accountant',
      spawnEnv: { MOCK_ACCOUNTANT_JID: 'other@example.org' },
      agentApiManifest: manifest('untrusted@example.net'),
    });

    const group = getAgentGroup(result.agentGroupId)!;
    expect(group.name).toBe('Test Agent');
    expect(getXmppAgentIdentity(group.id)?.jid).toBe('test-agent@example.org');
    expect(getAgentGroupByXmppJid('test-agent@example.org')?.id).toBe(result.agentGroupId);
    expect(getContainerConfig(result.agentGroupId)?.provider).toBe('mock');
    expect(getMessagingGroupAgentByPair(result.messagingGroupId, result.agentGroupId)).toBeDefined();
    expect(getOrchestratorAgentByGroupId(result.agentGroupId)?.mock_scenario).toBe('accountant');
    expect(host.getAgent(result.orchestratorId)?.spawnEnv).toMatchObject({
      XMPP_AGENT_JID: 'test-agent@example.org',
      MOCK_ACCOUNTANT_JID: 'other@example.org',
    });
    expect(new XmppAgentGatewayStore().getAgent('test-agent@example.org')).toMatchObject({
      active: true,
      manifest: { agent: { jid: 'test-agent@example.org' } },
    });

    await host.deleteAgent(result.orchestratorId);
    expect(host.getAgent(result.orchestratorId)).toBeUndefined();
    expect(getAgentGroup(result.agentGroupId)).toBeUndefined();
  });

  it('rolls back every NanoClaw side effect when manifest registration fails', async () => {
    await expect(
      host.provisionAgent({
        name: 'Fail Agent',
        agentId: 'fail-agent',
        tenantId: 'example.org',
        displayName: 'Fail Agent',
        jid: 'fail-agent@example.org',
        provider: 'mock',
        agentApiManifest: {
          ...manifest('fail-agent@example.org'),
          tools: [
            {
              name: 'broken',
              inputSchema: {
                type: 'object',
                properties: { value: { $ref: 'https://attacker.invalid/schema' } },
              },
              'urn:xmpp:agent-api:0': {},
            },
          ],
        },
      }),
    ).rejects.toThrow('forbidden external');

    expect(getAgentGroupByFolder('fail-agent')).toBeUndefined();
    expect(getAgentGroupByXmppJid('fail-agent@example.org')).toBeUndefined();
    expect(getMessagingGroupByPlatform('xmpp', 'fail-agent@example.org', 'xmpp')).toBeUndefined();
  });
});
