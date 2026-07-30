/** XMPP channel plugin backed directly by NanoClaw session mailboxes. */
import { XmppAgentGatewayService } from '@agent-xmpp/core';
import { EmbeddedXmppGateway, loadConfig, type GatewayRuntimeMailbox } from '@agent-xmpp/gateway';
import {
  agentMessageFromNanoclawContent,
  bareJid,
  isBridgeFormResponsePayload,
  isXmppAgentEnvelope,
  nanoclawInboundFromBridge,
  type BridgeFormResponsePayload,
  type BridgeInboundPayload,
} from '@agent-xmpp/protocol';

import { getAskQuestionRender } from '../db/sessions.js';
import { log } from '../log.js';
import '../modules/xmpp-agent-gateway/index.js';
import { getAgentGroupByXmppJid, getXmppAgentIdentity } from '../modules/xmpp-agent-gateway/identity.js';
import { NanoclawAgentRuntime } from '../modules/xmpp-agent-gateway/nanoclaw-runtime.js';
import { ensureXmppPeerDestination } from '../modules/xmpp-agent-gateway/peer-destination.js';
import { DefaultGatewayAuthorizationPolicy } from '../modules/xmpp-agent-gateway/policy.js';
import { XmppAgentGatewayStore } from '../modules/xmpp-agent-gateway/store.js';
import { XmppPeerTaskTransport } from '../modules/xmpp-agent-gateway/xmpp-peer-transport.js';
import { resolveAskQuestionSelection } from './ask-question.js';
import type { ChannelAdapter, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';
import { createXmppAgentIqHandler } from './xmpp-agent-iq.js';

export function isXmppComponentDeploymentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XMPP_COMPONENT_ENABLED === '1' && Boolean(env.XMPP_COMPONENT_JID) && Boolean(env.XMPP_COMPONENT_SECRET);
}

function createAdapter(): ChannelAdapter | null {
  if (!isXmppComponentDeploymentEnabled()) return null;

  let gateway: EmbeddedXmppGateway | null = null;
  let setup: ChannelSetup | null = null;
  let gatewaySweep: ReturnType<typeof setInterval> | null = null;
  const gatewayConfig = loadConfig();
  const store = new XmppAgentGatewayStore();
  const policy = new DefaultGatewayAuthorizationPolicy(
    new Set([gatewayConfig.agentDomain, gatewayConfig.serverDomain, gatewayConfig.componentJid]),
  );
  const runtime = new NanoclawAgentRuntime();
  const taskService = new XmppAgentGatewayService({
    repository: store,
    runtime,
    authorization: policy,
    peerTransport: new XmppPeerTaskTransport((stanza) => {
      if (!gateway) throw new Error('XMPP gateway is not connected');
      return gateway.requestIq(stanza);
    }),
  });

  const handleIq = createXmppAgentIqHandler({
    componentJid: gatewayConfig.componentJid,
    policy,
    store,
    service: taskService,
    protocolNamespaces: gatewayConfig.protocolNamespaces,
  });

  const mailbox: GatewayRuntimeMailbox = {
    async deliverInbound(payload: BridgeInboundPayload) {
      if (!setup) throw new Error('XMPP adapter is not initialized');
      const inbound = nanoclawInboundFromBridge(payload);
      const agentGroup = getAgentGroupByXmppJid(payload.agentJid);
      if (!agentGroup) {
        const content = JSON.stringify(inbound.content);
        const agentMessage = agentMessageFromNanoclawContent(content);
        const details = { recipientJid: payload.agentJid, from: payload.platformId };
        if (agentMessage && isXmppAgentEnvelope(agentMessage)) {
          log.warn('XMPP inbound for unknown agent JID', details);
        } else {
          log.debug('XMPP inbound for unknown agent JID from human sender', details);
        }
        return;
      }

      const bodyText = inbound.content.text;
      if (!bodyText.trim()) {
        log.debug('XMPP inbound empty body skipped', {
          recipientJid: payload.agentJid,
          from: payload.platformId,
        });
        return;
      }

      await ensureXmppPeerDestination(agentGroup.id, payload.platformId);
      await setup.onInboundEvent({
        channelType: 'xmpp',
        instance: 'xmpp',
        conversationPlatformId: payload.agentJid,
        platformId: payload.platformId,
        threadId: payload.threadId,
        replyTo: payload.replyTo
          ? { channelType: 'xmpp', instance: 'xmpp', platformId: payload.replyTo, threadId: payload.threadId }
          : undefined,
        message: {
          id: inbound.id,
          kind: inbound.kind,
          content: JSON.stringify(inbound.content),
          timestamp: inbound.timestamp,
          isMention: inbound.isMention ?? true,
          isGroup: inbound.isGroup,
        },
      });
    },

    async deliverFormResponse(payload: BridgeFormResponsePayload) {
      if (!setup || !gateway || !isBridgeFormResponsePayload(payload)) return;
      const render = getAskQuestionRender(payload.questionId);
      const selectedOption = resolveAskQuestionSelection(render, payload.selectedIndex);
      const selectedLabel = render?.options[payload.selectedIndex]?.selectedLabel ?? selectedOption;
      await gateway.deliver({
        from: payload.agentJid,
        to: payload.platformId,
        threadId: payload.threadId ?? undefined,
        content: `${render?.title ?? 'Question'}\n\n${selectedLabel}`,
      });
      setup.onAction(payload.questionId, selectedOption, payload.userId);
    },

    async deliverTaskEvent(event) {
      await taskService.acceptRemoteEvent(event);
    },
  };

  return {
    name: 'XMPP',
    channelType: 'xmpp',
    supportsThreads: true,

    async setup(channelSetup) {
      setup = channelSetup;
      gateway = new EmbeddedXmppGateway(gatewayConfig, mailbox, {
        onIqGet: handleIq,
        resolveVirtualAgent: (jid) => {
          const agent = store.getAgent(jid);
          if (!agent) return null;
          return {
            jid: agent.manifest.agent.jid,
            name: agent.manifest.agent.title ?? agent.manifest.agent.name,
          };
        },
        presenceStore: store,
      });
      await gateway.start();
      gatewaySweep = setInterval(() => {
        void taskService.sweep().catch((err) => log.error('XMPP task sweep failed', { err }));
        void taskService.dispatchOutbox();
        void gateway?.syncPresence();
      }, 5_000);
      gatewaySweep.unref?.();
      await taskService.dispatchOutbox();
      log.info('Embedded XMPP gateway started');
    },

    async teardown() {
      const running = gateway;
      gateway = null;
      setup = null;
      if (gatewaySweep) {
        clearInterval(gatewaySweep);
        gatewaySweep = null;
      }
      if (running) await running.stop();
    },

    isConnected() {
      return gateway?.isConnected() === true;
    },

    async setTyping(platformId, threadId, senderIdentity) {
      if (gateway && senderIdentity) await gateway.setTyping(senderIdentity, platformId, threadId, 'composing');
    },

    async clearTyping(platformId, threadId, senderIdentity) {
      if (gateway && senderIdentity) await gateway.setTyping(senderIdentity, platformId, threadId, 'inactive');
    },

    resolveSenderIdentity(agentGroupId) {
      return getXmppAgentIdentity(agentGroupId)?.jid;
    },

    async deliver(platformId, threadId, message: OutboundMessage, options) {
      if (!gateway) throw new Error('XMPP gateway is not connected');
      const from = options?.senderIdentity || process.env.XMPP_DEFAULT_AGENT_JID;
      if (!from) throw new Error('XMPP delivery requires an agent JID');
      const content =
        typeof message.content === 'string'
          ? message.content
          : ((message.content as { text?: string })?.text ?? message.content);
      if (content && typeof content === 'object' && 'agentTaskEvent' in content) {
        return gateway.deliverTaskEvent(
          (content as { agentTaskEvent: import('@agent-xmpp/gateway').TaskWireEvent }).agentTaskEvent,
        );
      }
      return gateway.deliver({
        id: options?.messageId,
        from,
        to: platformId,
        threadId: threadId ?? undefined,
        inReplyTo: options?.inReplyTo,
        content,
        files: message.files?.map((file) => ({
          filename: file.filename,
          dataBase64: file.data.toString('base64'),
          mediaType: 'application/octet-stream',
        })),
      });
    },

    async resolveChannelName(platformId) {
      return platformId.split('@')[0] || platformId;
    },
  };
}

registerChannelAdapter('xmpp', {
  factory: createAdapter,
  normalizePlatformId: bareJid,
});
