import { bareJid, type RegisteredTool } from '@agent-xmpp/protocol';

import { getDb } from '../../db/connection.js';
import { isGlobalAdmin, isOwner } from '../permissions/db/user-roles.js';
import { getAgentGroupByXmppJid } from './identity.js';
import { getOrchestratorAgentByGroupId } from './orchestrator-store.js';

export interface GatewayPrincipal {
  bareJid: string;
  fullJid: string;
  tenantId: string;
  locality: 'local' | 'federated';
  known: boolean;
}

export interface GatewayAuthorizationPolicy {
  principal(authenticatedSender: string): GatewayPrincipal;
  maySee(principal: GatewayPrincipal, endpointTenant: string): boolean;
  mayInvoke(principal: GatewayPrincipal, endpointTenant: string): boolean;
  maySelfRegister(principal: GatewayPrincipal, endpointJid: string): boolean;
  mayAdmin(principal: GatewayPrincipal): boolean;
  mayRunTool(principal: GatewayPrincipal, tool: RegisteredTool): boolean;
}

export interface TrustedToolPolicy {
  mayRun(principal: GatewayPrincipal, tool: RegisteredTool): boolean;
}

export class DefaultGatewayAuthorizationPolicy implements GatewayAuthorizationPolicy {
  constructor(
    private readonly localDomains: ReadonlySet<string>,
    private readonly trustedToolPolicy?: TrustedToolPolicy,
  ) {}

  principal(authenticatedSender: string): GatewayPrincipal {
    const jid = bareJid(authenticatedSender);
    const domain = jid.includes('@') ? jid.slice(jid.lastIndexOf('@') + 1) : jid;
    const locality = this.localDomains.has(domain) ? 'local' : 'federated';
    const agentGroup = getAgentGroupByXmppJid(jid);
    if (locality === 'local' && agentGroup) {
      return {
        bareJid: jid,
        fullJid: authenticatedSender,
        tenantId: getOrchestratorAgentByGroupId(agentGroup.id)?.tenant_id ?? 'default',
        locality,
        known: true,
      };
    }
    const knownUser = locality === 'local' && !!getDb().prepare('SELECT 1 FROM users WHERE id = ?').get(`xmpp:${jid}`);
    if (knownUser) {
      return { bareJid: jid, fullJid: authenticatedSender, tenantId: 'default', locality, known: true };
    }
    const rule = locality === 'federated' ? this.accessRule(jid, domain) : undefined;
    return {
      bareJid: jid,
      fullJid: authenticatedSender,
      tenantId: rule?.tenant_id ?? '',
      locality,
      known: rule !== undefined,
    };
  }

  maySee(principal: GatewayPrincipal, endpointTenant: string): boolean {
    if (!principal.known || principal.tenantId !== endpointTenant) return false;
    if (principal.locality === 'local') return true;
    return this.accessRule(principal.bareJid, domainOf(principal.bareJid))?.visibility === 1;
  }

  mayInvoke(principal: GatewayPrincipal, endpointTenant: string): boolean {
    if (!principal.known || principal.tenantId !== endpointTenant) return false;
    if (principal.locality === 'local') return true;
    return this.accessRule(principal.bareJid, domainOf(principal.bareJid))?.invocation === 1;
  }

  maySelfRegister(principal: GatewayPrincipal, endpointJid: string): boolean {
    return principal.locality === 'local' && principal.known && principal.bareJid === endpointJid;
  }

  mayAdmin(principal: GatewayPrincipal): boolean {
    if (principal.locality !== 'local' || !principal.known) return false;
    const userId = `xmpp:${principal.bareJid}`;
    return isOwner(userId) || isGlobalAdmin(userId);
  }

  mayRunTool(principal: GatewayPrincipal, tool: RegisteredTool): boolean {
    const constrained = (tool.xmpp?.requiredPermissions?.length ?? 0) > 0 || tool.xmpp?.approvalRequired === true;
    if (!constrained) return true;
    return this.trustedToolPolicy?.mayRun(principal, tool) === true;
  }

  private accessRule(
    jid: string,
    domain: string,
  ): { tenant_id: string; visibility: number; invocation: number } | undefined {
    return getDb()
      .prepare(
        `SELECT tenant_id, visibility, invocation FROM xmpp_agent_access_rules
         WHERE (subject_kind = 'jid' AND subject = ?)
            OR (subject_kind = 'domain' AND subject = ?)
         ORDER BY CASE subject_kind WHEN 'jid' THEN 0 ELSE 1 END LIMIT 1`,
      )
      .get(jid, domain) as { tenant_id: string; visibility: number; invocation: number } | undefined;
  }
}

function domainOf(jid: string): string {
  return jid.includes('@') ? jid.slice(jid.lastIndexOf('@') + 1) : jid;
}
