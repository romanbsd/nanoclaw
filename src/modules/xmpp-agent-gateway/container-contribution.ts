import type { ContainerContribution } from '../../container-contribution.js';
import { log } from '../../log.js';
import { getXmppAgentIdentity } from './identity.js';
import { getOrchestratorAgentByGroupId, parseOrchestratorSpawnEnv } from './orchestrator-store.js';

export const XMPP_AGENT_PROMPT_ADDENDUM =
  "**Destinations name human chat peers only.** Other NanoClaw agents are remote tool endpoints. Use `agents.discover_endpoints` with the agent name, then `agents.call_tool` with the returned opaque endpoint ID and its `conversation.respond` operation when you need that agent's answer in this turn. The runtime owns transport and addressing. Return the remote result to the requesting human; do not stop after merely saying you will look it up.";

export function getXmppContainerContribution(agentGroupId: string): ContainerContribution | undefined {
  const identity = getXmppAgentIdentity(agentGroupId);
  const orchestratorAgent = getOrchestratorAgentByGroupId(agentGroupId);
  if (!orchestratorAgent) {
    return identity ? { promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : undefined;
  }

  const spawnEnv = parseOrchestratorSpawnEnv(orchestratorAgent.spawn_env);
  if (!spawnEnv) {
    log.warn('Ignoring malformed orchestrator spawn_env', { agentGroupId });
    return identity ? { promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : undefined;
  }

  const blockedHosts =
    spawnEnv.BLOCKED_HOSTS?.split(',')
      .map((host) => host.trim())
      .filter(Boolean) ?? [];
  const env = Object.fromEntries(
    Object.entries(spawnEnv).filter(([key]) => key !== 'BLOCKED_HOSTS' && key !== 'XMPP_AGENT_JID'),
  );
  return {
    env,
    blockedHosts,
    ...(identity ? { promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : {}),
  };
}
