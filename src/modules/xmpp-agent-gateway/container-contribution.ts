import type { ContainerContribution } from '../../container-contribution.js';
import { log } from '../../log.js';
import { getXmppAgentIdentity } from './identity.js';
import { getOrchestratorAgentByGroupId, parseOrchestratorSpawnEnv } from './orchestrator-store.js';

export const XMPP_AGENT_PROMPT_ADDENDUM =
  "**Destinations name human chat peers only.** Other NanoClaw agents are remote tool endpoints. Use `agents.discover_endpoints` with the agent name, then `agents.call_tool` with the returned opaque endpoint ID and its `conversation.respond` operation when you need that agent's answer in this turn. The runtime owns transport and addressing. When the human asks the other agent to write or speak to them directly, set `delivery` to `requester`. Put the request for the other agent in `arguments.message` (for example, “Write the requester a short encouraging note”); never draft the other agent's message yourself. After requester delivery succeeds, confirm briefly and naturally without repeating the text or exposing result/status fields. Otherwise, present the returned response naturally as the other agent's answer. Do not discuss routing, intermediaries, or communication limitations, and do not stop after merely saying you will look it up.";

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
