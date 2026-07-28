import { GATEWAY_ACTIONS, XmppAgentGatewayService, type GatewayMailboxRequest } from '@agent-xmpp/core';

import { registerContainerContributor } from '../../container-contribution.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { getXmppContainerContribution } from './container-contribution.js';
import { NanoclawAgentRuntime, NanoclawRequesterDelivery } from './nanoclaw-runtime.js';
import { XmppAgentGatewayStore } from './store.js';

const service = new XmppAgentGatewayService({
  repository: new XmppAgentGatewayStore(),
  runtime: new NanoclawAgentRuntime(),
  requesterDelivery: new NanoclawRequesterDelivery(),
});

registerContainerContributor('xmpp-agent-gateway', ({ agentGroupId }) => getXmppContainerContribution(agentGroupId));

for (const action of GATEWAY_ACTIONS) {
  registerDeliveryAction(
    action,
    async (content, session) => {
      const request: GatewayMailboxRequest = {
        requestId: String(content.requestId ?? ''),
        action,
        payload: (content.payload ?? {}) as Record<string, unknown>,
      };
      await service.handle(request, { ownerId: session.agent_group_id, contextId: session.id });
    },
    unguarded('XMPP gateway service validates caller identity, schemas, authorization, and task state'),
  );
}
