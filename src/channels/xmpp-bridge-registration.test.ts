import { afterEach, describe, expect, it } from 'vitest';

import { resolveContainerContributions } from '../container-contribution.js';
import { closeDb, createAgentGroup, getDb, initTestDb, runMigrations } from '../db/index.js';
import { createXmppAgentIdentity } from '../modules/xmpp-agent-gateway/identity.js';
import { createOrchestratorAgent } from '../modules/xmpp-agent-gateway/orchestrator-store.js';
import { getRegisteredChannelNames } from './channel-registry.js';
import { isXmppComponentDeploymentEnabled } from './xmpp-bridge.js';

// Import real barrel so registration side effects run.
import './index.js';

describe('xmpp bridge registration', () => {
  afterEach(() => closeDb());

  it('registers xmpp in channel registry', () => {
    expect(getRegisteredChannelNames()).toContain('xmpp');
  });

  it('keeps XEP-0114 deployment disabled by default', () => {
    const credentials = {
      XMPP_COMPONENT_JID: 'gateway.agents.example',
      XMPP_COMPONENT_SECRET: 'component-secret',
    };

    expect(isXmppComponentDeploymentEnabled(credentials)).toBe(false);
    expect(isXmppComponentDeploymentEnabled({ ...credentials, XMPP_COMPONENT_ENABLED: '0' })).toBe(false);
    expect(isXmppComponentDeploymentEnabled({ ...credentials, XMPP_COMPONENT_ENABLED: 'true' })).toBe(false);
    expect(isXmppComponentDeploymentEnabled({ ...credentials, XMPP_COMPONENT_ENABLED: '1' })).toBe(true);
  });

  it('requires credentials even when XEP-0114 deployment is explicitly enabled', () => {
    expect(isXmppComponentDeploymentEnabled({ XMPP_COMPONENT_ENABLED: '1' })).toBe(false);
    expect(
      isXmppComponentDeploymentEnabled({
        XMPP_COMPONENT_ENABLED: '1',
        XMPP_COMPONENT_JID: 'gateway.agents.example',
      }),
    ).toBe(false);
  });

  it('contributes remote-agent guidance without coupling the runner to XMPP', () => {
    initTestDb();
    runMigrations(getDb());
    createAgentGroup({
      id: 'ag-xmpp',
      name: 'XMPP Agent',
      folder: 'xmpp-agent',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    createXmppAgentIdentity({
      agent_group_id: 'ag-xmpp',
      jid: 'agent@example.org',
      created_at: new Date().toISOString(),
    });

    const contribution = resolveContainerContributions({ agentGroupId: 'ag-xmpp' }).find((candidate) =>
      candidate.promptAddendum?.includes('agent.<agent>.<tool>'),
    );
    expect(contribution?.promptAddendum).toContain('agent.<agent>.<tool>');
    expect(contribution?.promptAddendum).toContain('conversation.respond');
    expect(contribution?.promptAddendum).toContain('Call the matching projected tool directly');
    expect(contribution?.promptAddendum).not.toContain('JID');
    expect(contribution?.promptAddendum).not.toContain('XMPP');
    expect(contribution?.env).toEqual({ NANOCLAW_AGENT_GATEWAY: '1' });
  });

  it('centralizes orchestrator spawn env and blocked-host contributions', () => {
    initTestDb();
    runMigrations(getDb());
    createAgentGroup({
      id: 'ag-orchestrated',
      name: 'Orchestrated Agent',
      folder: 'orchestrated-agent',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    createXmppAgentIdentity({
      agent_group_id: 'ag-orchestrated',
      jid: 'orchestrated@example.org',
      created_at: new Date().toISOString(),
    });
    createOrchestratorAgent({
      id: 'orch-1',
      agent_group_id: 'ag-orchestrated',
      tenant_id: 'example.org',
      mock_scenario: null,
      spawn_env: JSON.stringify({ XMPP_AGENT_JID: 'orchestrated@example.org', BLOCKED_HOSTS: 'one.test, two.test' }),
      created_at: new Date().toISOString(),
    });

    expect(resolveContainerContributions({ agentGroupId: 'ag-orchestrated' })).toContainEqual(
      expect.objectContaining({
        env: { NANOCLAW_AGENT_GATEWAY: '1' },
        blockedHosts: ['one.test', 'two.test'],
      }),
    );
  });
});
