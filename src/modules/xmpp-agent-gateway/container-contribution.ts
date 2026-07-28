import type { ContainerContribution } from '../../container-contribution.js';
import { log } from '../../log.js';
import { getXmppAgentIdentity } from './identity.js';
import { getOrchestratorAgentByGroupId, parseOrchestratorSpawnEnv } from './orchestrator-store.js';

export const XMPP_AGENT_PROMPT_ADDENDUM =
  '**Destinations name human chat peers only.** The framework projects every authorized remote agent manifest into ordinary typed MCP tools named `agent.<agent>.<tool>`. Call the matching projected tool directly; do not use `ncl`, discover transport endpoints, or construct transport identities. For `conversation.respond`, put the request for the other agent in `message` and present its returned response naturally. The runtime owns discovery, authorization, durable task admission, transport, and addressing. Do not discuss routing or intermediaries, and do not stop after merely saying you will look it up.';

export function getXmppContainerContribution(agentGroupId: string): ContainerContribution | undefined {
  const identity = getXmppAgentIdentity(agentGroupId);
  const orchestratorAgent = getOrchestratorAgentByGroupId(agentGroupId);
  if (!orchestratorAgent) {
    return identity ? { env: { NANOCLAW_AGENT_GATEWAY: '1' }, promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : undefined;
  }

  const spawnEnv = parseOrchestratorSpawnEnv(orchestratorAgent.spawn_env);
  if (!spawnEnv) {
    log.warn('Ignoring malformed orchestrator spawn_env', { agentGroupId });
    return identity ? { env: { NANOCLAW_AGENT_GATEWAY: '1' }, promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : undefined;
  }

  const blockedHosts =
    spawnEnv.BLOCKED_HOSTS?.split(',')
      .map((host) => host.trim())
      .filter(Boolean) ?? [];
  const env = Object.fromEntries(
    Object.entries(spawnEnv).filter(
      ([key]) => key !== 'BLOCKED_HOSTS' && key !== 'XMPP_AGENT_JID' && key !== 'XMPP_TENANT_ID',
    ),
  );
  env.NANOCLAW_AGENT_GATEWAY = '1';
  return {
    env,
    blockedHosts,
    ...(identity ? { promptAddendum: XMPP_AGENT_PROMPT_ADDENDUM } : {}),
  };
}
