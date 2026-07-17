import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type {
  McpServerSpec,
  NanoclawAgentHost,
  NanoclawAgentProvision,
  NanoclawAgentProvisionResult,
  NanoclawAgentRecord,
} from '@agent-xmpp/orchestrator';

import { GROUPS_DIR } from '../../config.js';
import { getDb, hasTable } from '../../db/connection.js';
import {
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  createOrchestratorAgent,
  deleteAgentGroup,
  deleteContainerConfig,
  deleteMessagingGroup,
  deleteMessagingGroupAgent,
  deleteOrchestratorAgent,
  deleteSession,
  ensureContainerConfig,
  getAgentGroup,
  getAgentGroupByFolder,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
  getMessagingGroupsByAgentGroup,
  getOrchestratorAgent,
  getSessionsByAgentGroup,
  listOrchestratorAgents,
  updateContainerConfigJson,
  updateContainerConfigScalars,
} from '../../db/index.js';
import { initGroupFilesystem } from '../../group-init.js';
import { deleteAllDestinationsTouching, normalizeName } from '../agent-to-agent/db/agent-destinations.js';
import { sessionDir } from '../../session-manager.js';
import type { AgentGroup, OrchestratorAgent } from '../../types.js';
import { createXmppAgentIdentity, getXmppAgentIdentity } from './identity.js';
import { XmppAgentGatewayStore } from './store.js';

function generateId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

function buildMcpServers(
  specs: McpServerSpec[] | undefined,
): Record<string, { command: string; args?: string[]; env?: Record<string, string> }> {
  return Object.fromEntries((specs ?? []).map(({ name, command, args, env }) => [name, { command, args, env }]));
}

function parseSpawnEnv(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, string>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- tolerate legacy malformed rows on reads
  } catch {
    return {};
  }
}

function removeDirectory(directory: string, description: string): void {
  try {
    if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, force: true });
    // eslint-disable-next-line no-catch-all/no-catch-all -- filesystem cleanup is best-effort
  } catch (err) {
    console.warn(
      `[orchestrator-host] ${description} cleanup failed for ${directory}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

function toRecord(row: OrchestratorAgent): NanoclawAgentRecord {
  const group = getAgentGroup(row.agent_group_id);
  return {
    orchestratorId: row.id,
    agentGroupId: row.agent_group_id,
    name: group?.name ?? null,
    folder: group?.folder ?? null,
    jid: getXmppAgentIdentity(row.agent_group_id)?.jid ?? null,
    tenantId: row.tenant_id,
    mockScenario: row.mock_scenario,
    spawnEnv: parseSpawnEnv(row.spawn_env),
    createdAt: row.created_at,
  };
}

export class NanoclawXmppAgentHost implements NanoclawAgentHost {
  getAgent(orchestratorId: string): NanoclawAgentRecord | undefined {
    const row = getOrchestratorAgent(orchestratorId);
    return row ? toRecord(row) : undefined;
  }

  listAgents(): NanoclawAgentRecord[] {
    return listOrchestratorAgents().map(toRecord);
  }

  async provisionAgent(request: NanoclawAgentProvision): Promise<NanoclawAgentProvisionResult> {
    const folder = this.resolveFolder(request.agentId);
    const now = new Date().toISOString();
    const agentGroupId = generateId('ag');
    const orchestratorId = generateId('orch');
    const provider = request.provider || 'mock';
    const model = request.model || (provider === 'mock' ? 'mock' : undefined);
    const rollback: Array<() => void | Promise<void>> = [];

    try {
      const agentGroup: AgentGroup = {
        id: agentGroupId,
        name: request.name,
        folder,
        agent_provider: null,
        created_at: now,
      };
      createAgentGroup(agentGroup);
      rollback.push(() => deleteAgentGroup(agentGroupId));
      createXmppAgentIdentity({ agent_group_id: agentGroupId, jid: request.jid, created_at: now });

      initGroupFilesystem(agentGroup, {
        instructions: request.personality?.instructions,
        provider,
      });
      rollback.push(() => removeDirectory(path.join(GROUPS_DIR, folder), 'agent group folder'));

      ensureContainerConfig(agentGroupId);
      rollback.push(() => deleteContainerConfig(agentGroupId));
      updateContainerConfigScalars(agentGroupId, {
        provider,
        model,
        assistant_name: request.personality?.assistantName || request.displayName,
      });
      updateContainerConfigJson(agentGroupId, 'skills', request.skills ?? []);
      updateContainerConfigJson(agentGroupId, 'mcp_servers', buildMcpServers(request.mcpServers));

      const existingGroup = getMessagingGroupByPlatform('xmpp', request.jid, 'xmpp');
      const messagingGroupId = existingGroup?.id ?? generateId('mg');
      if (!existingGroup) {
        createMessagingGroup({
          id: messagingGroupId,
          channel_type: 'xmpp',
          platform_id: request.jid,
          instance: 'xmpp',
          name: request.displayName,
          is_group: 0,
          unknown_sender_policy: 'public',
          reply_mode: 'latest-sender',
          created_at: now,
        });
        rollback.push(() => deleteMessagingGroup(messagingGroupId));
      }

      if (!getMessagingGroupAgentByPair(messagingGroupId, agentGroupId)) {
        const wiringId = generateId('mga');
        createMessagingGroupAgent(
          {
            id: wiringId,
            messaging_group_id: messagingGroupId,
            agent_group_id: agentGroupId,
            engage_mode: 'pattern',
            engage_pattern: '.',
            sender_scope: 'all',
            ignored_message_policy: 'drop',
            session_mode: 'shared',
            priority: 0,
            created_at: now,
          },
          { createDestination: false },
        );
        rollback.push(() => deleteMessagingGroupAgent(wiringId));
      }

      const spawnEnv = {
        XMPP_AGENT_JID: request.jid,
        XMPP_TENANT_ID: request.tenantId,
        ...(request.mockScenario ? { MOCK_SCENARIO: request.mockScenario } : {}),
        ...request.spawnEnv,
      };
      createOrchestratorAgent({
        id: orchestratorId,
        agent_group_id: agentGroupId,
        tenant_id: request.tenantId,
        mock_scenario: request.mockScenario ?? null,
        spawn_env: JSON.stringify(spawnEnv),
        created_at: now,
      });
      rollback.push(() => deleteOrchestratorAgent(orchestratorId));

      rollback.push(() => this.deleteManifest(request.jid));
      new XmppAgentGatewayStore().registerManifest(request.agentApiManifest, request.tenantId);

      return { orchestratorId, agentGroupId, folder, messagingGroupId };
    } catch (err) {
      for (const undo of rollback.reverse()) {
        try {
          await undo();
          // eslint-disable-next-line no-catch-all/no-catch-all -- compensating cleanup is best-effort
        } catch (cleanupErr) {
          console.warn(
            '[orchestrator-host] rollback step failed:',
            cleanupErr instanceof Error ? cleanupErr.message : cleanupErr,
          );
        }
      }
      throw err;
    }
  }

  async deleteAgent(orchestratorId: string): Promise<void> {
    const record = getOrchestratorAgent(orchestratorId);
    if (!record) throw new Error(`Orchestrator agent not found: ${orchestratorId}`);

    const group = getAgentGroup(record.agent_group_id);
    if (!group) {
      deleteOrchestratorAgent(orchestratorId);
      return;
    }
    const jid = getXmppAgentIdentity(group.id)?.jid;

    for (const session of getSessionsByAgentGroup(group.id)) {
      deleteSession(session.id);
      removeDirectory(sessionDir(group.id, session.id), 'session directory');
    }
    for (const messagingGroup of getMessagingGroupsByAgentGroup(group.id)) {
      const wiring = getMessagingGroupAgentByPair(messagingGroup.id, group.id);
      if (wiring) deleteMessagingGroupAgent(wiring.id);
      deleteMessagingGroup(messagingGroup.id);
    }
    if (hasTable(getDb(), 'agent_destinations')) {
      deleteAllDestinationsTouching(group.id);
    }
    if (jid) this.deleteManifest(jid);
    deleteContainerConfig(group.id);
    deleteAgentGroup(group.id);
    deleteOrchestratorAgent(orchestratorId);
    removeDirectory(path.join(GROUPS_DIR, group.folder), 'agent group folder');
  }

  private resolveFolder(agentId: string): string {
    const base = normalizeName(agentId) || 'agent';
    let folder = base;
    let suffix = 2;
    while (getAgentGroupByFolder(folder)) folder = `${base}-${suffix++}`;
    return folder;
  }

  private deleteManifest(jid: string): void {
    if (hasTable(getDb(), 'xmpp_agent_apis')) {
      getDb().prepare('DELETE FROM xmpp_agent_apis WHERE jid = ?').run(jid);
    }
  }
}
