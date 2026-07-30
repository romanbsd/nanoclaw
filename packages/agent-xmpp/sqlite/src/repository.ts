import { randomBytes } from 'node:crypto';

import type Database from 'better-sqlite3';
import {
  GatewayError,
  canonicalJson,
  digestJson,
  registeredTools,
  validateManifest,
  type AdmissionResult,
  type AgentTaskDelivery,
  type AgentTaskWaiter,
  type CancellationRecord,
  type DispatchRow,
  type GatewayRepository,
  type InputRequestRecord,
  type InvocationReplay,
  type RegistrationVersion,
  type RemoteTaskSnapshot,
  type RequesterDeliveryRoute,
  type RuntimeCommandKind,
  type SweepResult,
  type TaskAdmission,
  type TaskTransition,
} from '@agent-xmpp/core';
import {
  AGENT_ENDPOINT_NS,
  AGENT_TASK_NS,
  AGENT_TOOLS_NS,
  compareXep0082DateTimes,
  terminalTaskStates,
  type AgentApiManifest,
  type AgentTaskError,
  type AgentTaskEvent,
  type AgentTaskEventType,
  type AgentTaskRecord,
  type AgentTaskState,
  type McpToolResult,
  type PendingTaskInput,
  type RegisteredAgent,
  type VirtualMcpEndpoint,
} from '@agent-xmpp/protocol';

interface ManifestRow {
  jid: string;
  version: string;
  tenant_id: string;
  active_version: string | null;
  canonical_json: string;
  manifest_hash: string;
  registered_at: string;
  removed_at: string | null;
}

interface TaskRow {
  task_id: string;
  remote_task_id: string | null;
  request_id: string;
  caller_jid: string;
  notification_jid: string;
  target_jid: string;
  tenant_id: string;
  tool_name: string;
  api_version: string;
  manifest_hash: string;
  arguments_json: string;
  request_fingerprint: string;
  state: AgentTaskState;
  revision: number;
  caller_session_id: string | null;
  result_json: string | null;
  error_json: string | null;
  summary: string | null;
  deadline: string | null;
  retain_until: string;
  created_at: string;
  updated_at: string;
}

const TRANSITIONS: Readonly<Record<AgentTaskState, ReadonlySet<AgentTaskState>>> = {
  accepted: new Set(['running', 'input_required', 'cancelling', 'cancelled', 'failed', 'completed']),
  running: new Set(['input_required', 'cancelling', 'cancelled', 'failed', 'completed']),
  input_required: new Set(['running', 'cancelling', 'cancelled', 'failed', 'completed']),
  cancelling: new Set(['cancelled', 'failed', 'completed']),
  cancelled: new Set(),
  failed: new Set(),
  completed: new Set(),
};

function manifestRetainedByTask(db: Database.Database, jid: string, version: string, now: string): boolean {
  const tasks = db
    .prepare(
      `SELECT state, retain_until
       FROM xmpp_agent_tasks
       WHERE target_jid = ? AND api_version = ?`,
    )
    .all(jid, version) as Array<{ state: AgentTaskState; retain_until: string }>;
  return tasks.some(
    (task) => !terminalTaskStates.has(task.state) || compareXep0082DateTimes(task.retain_until, now) > 0,
  );
}

export class SqliteGatewayRepository implements GatewayRepository {
  constructor(private readonly database: () => Database.Database) {}

  registerManifest(value: unknown, tenantId: string): RegisteredAgent {
    const manifest = validateManifest(value);
    const canonicalManifest = canonicalJson(manifest);
    const manifestHash = digestJson(manifest);
    const now = new Date().toISOString();
    const db = this.database();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO xmpp_agent_endpoints (jid, tenant_id, active_version, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?)
         ON CONFLICT(jid) DO NOTHING`,
      ).run(manifest.agent.jid, tenantId, now, now);
      const endpoint = db
        .prepare('SELECT tenant_id FROM xmpp_agent_endpoints WHERE jid = ?')
        .get(manifest.agent.jid) as { tenant_id: string } | undefined;
      if (!endpoint || endpoint.tenant_id !== tenantId) {
        throw new GatewayError('conflict', 'endpoint tenant conflict');
      }
      const existing = db
        .prepare('SELECT manifest_hash FROM xmpp_agent_manifests WHERE jid = ? AND version = ?')
        .get(manifest.agent.jid, manifest.agent.version) as { manifest_hash: string } | undefined;
      if (existing) {
        if (existing.manifest_hash !== manifestHash) {
          throw new GatewayError('conflict', 'manifest version conflict');
        }
        db.prepare(
          'UPDATE xmpp_agent_manifests SET removed_at = NULL WHERE jid = ? AND version = ? AND manifest_hash = ?',
        ).run(manifest.agent.jid, manifest.agent.version, manifestHash);
        return;
      }
      db.prepare(
        `INSERT INTO xmpp_agent_manifests
           (jid, version, canonical_json, manifest_hash, registered_at, removed_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      ).run(manifest.agent.jid, manifest.agent.version, canonicalManifest, manifestHash, now);
    })();
    return this.getAgent(manifest.agent.jid, manifest.agent.version, true)!;
  }

  activateManifest(jid: string, version: string, hash: string): RegisteredAgent {
    const db = this.database();
    const changed = db
      .prepare(
        `UPDATE xmpp_agent_endpoints SET active_version = ?, updated_at = ?
         WHERE jid = ? AND EXISTS (
           SELECT 1 FROM xmpp_agent_manifests
           WHERE jid = ? AND version = ? AND manifest_hash = ? AND removed_at IS NULL
         )`,
      )
      .run(version, new Date().toISOString(), jid, jid, version, hash);
    if (changed.changes !== 1) throw new GatewayError('conflict', 'manifest not found or hash conflict');
    return this.getAgent(jid)!;
  }

  deactivateEndpoint(jid: string): void {
    const changed = this.database()
      .prepare('UPDATE xmpp_agent_endpoints SET active_version = NULL, updated_at = ? WHERE jid = ?')
      .run(new Date().toISOString(), jid);
    if (changed.changes !== 1) throw new GatewayError('not-found', 'endpoint not found');
  }

  registrationStatus(jid: string): { jid: string; activeVersion?: string; versions: RegistrationVersion[] } | null {
    const db = this.database();
    const endpoint = db.prepare('SELECT active_version FROM xmpp_agent_endpoints WHERE jid = ?').get(jid) as
      | { active_version: string | null }
      | undefined;
    if (!endpoint) return null;
    const now = new Date().toISOString();
    const rows = db
      .prepare(
        `SELECT m.version, m.manifest_hash, m.removed_at
         FROM xmpp_agent_manifests m WHERE m.jid = ? ORDER BY m.registered_at, m.version`,
      )
      .all(jid) as Array<{
      version: string;
      manifest_hash: string;
      removed_at: string | null;
    }>;
    return {
      jid,
      activeVersion: endpoint.active_version ?? undefined,
      versions: rows.map((row) => {
        const retained = manifestRetainedByTask(db, jid, row.version, now);
        return {
          version: row.version,
          manifestHash: row.manifest_hash,
          active: endpoint.active_version === row.version,
          removed: row.removed_at !== null,
          removable: endpoint.active_version !== row.version && !retained && row.removed_at === null,
        };
      }),
    };
  }

  removeVersion(jid: string, version: string): void {
    const db = this.database();
    db.transaction(() => {
      const endpoint = db.prepare('SELECT active_version FROM xmpp_agent_endpoints WHERE jid = ?').get(jid) as
        | { active_version: string | null }
        | undefined;
      if (!endpoint) throw new GatewayError('not-found', 'endpoint not found');
      if (endpoint.active_version === version) {
        throw new GatewayError('conflict', 'active manifest cannot be removed');
      }
      if (manifestRetainedByTask(db, jid, version, new Date().toISOString())) {
        throw new GatewayError('conflict', 'manifest is retained by a task');
      }
      const changed = db
        .prepare('UPDATE xmpp_agent_manifests SET removed_at = ? WHERE jid = ? AND version = ? AND removed_at IS NULL')
        .run(new Date().toISOString(), jid, version);
      if (changed.changes !== 1) throw new GatewayError('not-found', 'manifest not found');
    })();
  }

  removeEndpoint(jid: string): void {
    const db = this.database();
    db.transaction(() => {
      const status = this.registrationStatus(jid);
      if (!status) throw new GatewayError('not-found', 'endpoint not found');
      const now = new Date().toISOString();
      if (
        status.versions.some((version) => !version.removed && manifestRetainedByTask(db, jid, version.version, now))
      ) {
        throw new GatewayError('conflict', 'manifest is retained by a task');
      }
      db.prepare('UPDATE xmpp_agent_endpoints SET active_version = NULL, updated_at = ? WHERE jid = ?').run(now, jid);
      db.prepare('UPDATE xmpp_agent_manifests SET removed_at = COALESCE(removed_at, ?) WHERE jid = ?').run(now, jid);
    })();
  }

  getAgent(jid: string, version?: string, includeInactive = false): RegisteredAgent | null {
    const row = version
      ? (this.database()
          .prepare(
            `SELECT m.*, e.tenant_id, e.active_version
             FROM xmpp_agent_manifests m JOIN xmpp_agent_endpoints e ON e.jid = m.jid
             WHERE m.jid = ? AND m.version = ? AND m.removed_at IS NULL`,
          )
          .get(jid, version) as ManifestRow | undefined)
      : (this.database()
          .prepare(
            `SELECT m.*, e.tenant_id, e.active_version
             FROM xmpp_agent_endpoints e JOIN xmpp_agent_manifests m
               ON m.jid = e.jid AND m.version = e.active_version
             WHERE e.jid = ? AND m.removed_at IS NULL`,
          )
          .get(jid) as ManifestRow | undefined);
    if (!row || (!includeInactive && version !== undefined && row.active_version !== version)) return null;
    return fromManifestRow(row);
  }

  listAgents(tenantId: string): RegisteredAgent[] {
    const rows = this.database()
      .prepare(
        `SELECT m.*, e.tenant_id, e.active_version
         FROM xmpp_agent_endpoints e JOIN xmpp_agent_manifests m
           ON m.jid = e.jid AND m.version = e.active_version
         WHERE e.tenant_id = ? AND m.removed_at IS NULL ORDER BY e.jid`,
      )
      .all(tenantId) as ManifestRow[];
    return rows.map(fromManifestRow);
  }

  listPresenceSubscriptions(): Array<{ agentJid: string; subscriberJid: string }> {
    return (
      this.database()
        .prepare(
          `SELECT agent_jid, subscriber_jid
           FROM xmpp_agent_presence_subscriptions
           ORDER BY agent_jid, subscriber_jid`,
        )
        .all() as Array<{ agent_jid: string; subscriber_jid: string }>
    ).map((row) => ({ agentJid: row.agent_jid, subscriberJid: row.subscriber_jid }));
  }

  setPresenceSubscription(agentJid: string, subscriberJid: string, subscribed: boolean): void {
    const db = this.database();
    if (!subscribed) {
      db.prepare(
        `DELETE FROM xmpp_agent_presence_subscriptions
         WHERE agent_jid = ? AND subscriber_jid = ?`,
      ).run(agentJid, subscriberJid);
      return;
    }
    const now = new Date().toISOString();
    db.prepare(
      `INSERT OR IGNORE INTO xmpp_agent_presence_subscriptions
         (agent_jid, subscriber_jid, created_at, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(agentJid, subscriberJid, now, now);
  }

  discover(tenantId: string, query: string, limit = 10): VirtualMcpEndpoint[] {
    const normalized = query.trim().toLocaleLowerCase();
    return this.listAgents(tenantId)
      .filter((agent) => {
        if (!normalized) return true;
        const identity = agent.manifest.agent;
        return [identity.jid.split('@')[0], identity.name, identity.title ?? ''].some((value) =>
          value.toLocaleLowerCase().includes(normalized),
        );
      })
      .slice(0, Math.max(0, Math.min(limit, 100)))
      .map(endpointDescriptor);
  }

  admitTask(admission: TaskAdmission): AdmissionResult {
    const db = this.database();
    return db.transaction(() => {
      const replay = this.getInvocationReplay(admission.callerJid, admission.targetJid, admission.requestId);
      if (replay) {
        if (replay.fingerprint !== admission.fingerprint) {
          throw new GatewayError('conflict', 'request replay conflict');
        }
        const existingDelivery = this.getTaskDelivery(replay.task.taskId);
        if (!sameRequesterDeliveryRoute(existingDelivery, admission.requesterDelivery)) {
          throw new GatewayError('conflict', 'request replay conflict');
        }
        return { task: replay.task, replay: true };
      }
      if (admission.capacity) {
        const active = db
          .prepare(
            `SELECT COUNT(*) AS count FROM xmpp_agent_tasks
             WHERE target_jid = ? AND state NOT IN ('cancelled','failed','completed')`,
          )
          .get(admission.targetJid) as { count: number };
        if (active.count >= admission.capacity.maxActiveTasksPerEndpoint) {
          throw new GatewayError('capacity', 'endpoint active task capacity exhausted');
        }
        const retained = db
          .prepare(
            `SELECT COUNT(*) AS count FROM xmpp_agent_tasks
             WHERE target_jid = ? AND state IN ('cancelled','failed','completed')
               AND datetime(retain_until) > datetime(?)`,
          )
          .get(admission.targetJid, admission.capacity.now) as { count: number };
        if (retained.count >= admission.capacity.maxRetainedTasksPerEndpoint) {
          throw new GatewayError('capacity', 'endpoint retained task capacity exhausted');
        }
      }
      const now = new Date().toISOString();
      const taskId = randomId('task');
      db.prepare(
        `INSERT INTO xmpp_agent_tasks (
          task_id, request_id, caller_jid, notification_jid, target_jid, tenant_id,
          tool_name, api_version, manifest_hash, arguments_json, request_fingerprint,
          state, revision, caller_session_id, deadline, retain_until, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', 0, ?, ?, ?, ?, ?)`,
      ).run(
        taskId,
        admission.requestId,
        admission.callerJid,
        admission.notificationJid,
        admission.targetJid,
        admission.tenantId,
        admission.tool,
        admission.apiVersion,
        admission.manifestHash,
        canonicalJson(admission.arguments),
        admission.fingerprint,
        admission.callerSessionId ?? null,
        admission.deadline ?? null,
        admission.retainUntil,
        now,
        now,
      );
      db.prepare(
        `INSERT INTO xmpp_agent_invocation_replays
          (caller_jid, target_jid, request_id, request_fingerprint, task_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        admission.callerJid,
        admission.targetJid,
        admission.requestId,
        admission.fingerprint,
        taskId,
        admission.retainUntil,
      );
      if (admission.requesterDelivery) {
        db.prepare(
          `INSERT INTO xmpp_agent_task_deliveries
            (task_id, channel_type, platform_id, thread_id, instance,
             delivery_id, source_message_id, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        ).run(
          taskId,
          admission.requesterDelivery.channelType,
          admission.requesterDelivery.platformId,
          admission.requesterDelivery.threadId,
          admission.requesterDelivery.instance,
          `xmpp-requester-${taskId}`,
          admission.requesterDelivery.sourceMessageId,
        );
      }
      db.prepare(
        `INSERT INTO xmpp_agent_dispatch_outbox
          (dispatch_id, task_id, stable_message_id, kind, payload_json, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        randomId('dispatch'),
        taskId,
        `xmpp-task-${taskId}`,
        admission.dispatch.kind,
        canonicalJson(admission.dispatch.payload),
        now,
        now,
      );
      return { task: this.getTask(taskId)!, replay: false };
    })();
  }

  getInvocationReplay(callerJid: string, targetJid: string, requestId: string): InvocationReplay | null {
    const replay = this.database()
      .prepare(
        `SELECT r.request_fingerprint, t.* FROM xmpp_agent_invocation_replays r
         JOIN xmpp_agent_tasks t ON t.task_id = r.task_id
         WHERE r.caller_jid = ? AND r.target_jid = ? AND r.request_id = ?`,
      )
      .get(callerJid, targetJid, requestId) as (TaskRow & { request_fingerprint: string }) | undefined;
    return replay
      ? { fingerprint: replay.request_fingerprint, task: this.withPendingInput(fromTaskRow(replay)) }
      : null;
  }

  getTask(taskId: string): AgentTaskRecord | null {
    const row = this.database().prepare('SELECT * FROM xmpp_agent_tasks WHERE task_id = ?').get(taskId) as
      | TaskRow
      | undefined;
    return row ? this.withPendingInput(fromTaskRow(row)) : null;
  }

  getTaskByWireId(taskId: string): AgentTaskRecord | null {
    const row = this.database()
      .prepare('SELECT * FROM xmpp_agent_tasks WHERE task_id = ? OR remote_task_id = ?')
      .get(taskId, taskId) as TaskRow | undefined;
    return row ? this.withPendingInput(fromTaskRow(row)) : null;
  }

  setRemoteTaskId(taskId: string, remoteTaskId: string, retainUntil: string): AgentTaskRecord {
    const changed = this.database()
      .prepare(
        `UPDATE xmpp_agent_tasks SET remote_task_id = ?, retain_until = ?, updated_at = ?
         WHERE task_id = ? AND (remote_task_id IS NULL OR remote_task_id = ?)`,
      )
      .run(remoteTaskId, retainUntil, new Date().toISOString(), taskId, remoteTaskId);
    if (changed.changes !== 1) throw new GatewayError('conflict', 'remote task acceptance conflict');
    return this.getTask(taskId)!;
  }

  getRemoteTaskId(taskId: string): string | null {
    const row = this.database().prepare('SELECT remote_task_id FROM xmpp_agent_tasks WHERE task_id = ?').get(taskId) as
      | { remote_task_id: string | null }
      | undefined;
    return row?.remote_task_id ?? null;
  }

  recoverRemoteSnapshot(taskId: string, expectedRevision: number, snapshot: RemoteTaskSnapshot): AgentTaskRecord {
    const db = this.database();
    return db.transaction(() => {
      const current = this.getTask(taskId);
      if (!current) throw new GatewayError('not-found', 'task not found');
      if (current.revision !== expectedRevision) return current;
      if (snapshot.revision < current.revision) return current;
      if (snapshot.revision === current.revision) {
        if (snapshot.state !== current.state) {
          throw new GatewayError('conflict', 'conflicting task recovery snapshot');
        }
        return current;
      }
      if (terminalTaskStates.has(current.state)) {
        throw new GatewayError('conflict', 'terminal task is immutable');
      }
      const changed = db
        .prepare(
          `UPDATE xmpp_agent_tasks SET state = ?, revision = ?, result_json = ?,
             error_json = ?, summary = ?, retain_until = ?, updated_at = ?
           WHERE task_id = ? AND revision = ?`,
        )
        .run(
          snapshot.state,
          snapshot.revision,
          snapshot.result === undefined ? null : canonicalJson(snapshot.result),
          snapshot.error === undefined ? null : canonicalJson(snapshot.error),
          snapshot.summary ?? null,
          snapshot.retainUntil,
          snapshot.updatedAt,
          taskId,
          expectedRevision,
        );
      if (changed.changes !== 1) throw new GatewayError('conflict', 'stale task recovery snapshot');
      db.prepare('DELETE FROM xmpp_agent_pending_inputs WHERE task_id = ?').run(taskId);
      if (snapshot.pendingInput) {
        this.insertPendingInput(taskId, snapshot.pendingInput);
      }
      return this.getTask(taskId)!;
    })();
  }

  activeTaskCount(targetJid: string): number {
    return (
      this.database()
        .prepare(
          `SELECT COUNT(*) AS count FROM xmpp_agent_tasks
           WHERE target_jid = ? AND state NOT IN ('cancelled','failed','completed')`,
        )
        .get(targetJid) as { count: number }
    ).count;
  }

  commitTransition(transition: TaskTransition): AgentTaskRecord {
    const db = this.database();
    return db.transaction(() => {
      const existing = db.prepare('SELECT * FROM xmpp_agent_task_events WHERE event_id = ?').get(transition.eventId) as
        | { task_id: string; revision: number; type: string; state: AgentTaskState; canonical_payload: string }
        | undefined;
      const payload = canonicalJson(transition.payload);
      const current = this.getTask(transition.taskId);
      if (!current) throw new GatewayError('not-found', 'task not found');
      const nextState = transition.state ?? current.state;
      if (existing) {
        if (
          existing.task_id !== transition.taskId ||
          existing.revision !== transition.expectedRevision + 1 ||
          existing.type !== transition.type ||
          existing.state !== nextState ||
          existing.canonical_payload !== payload
        ) {
          throw new GatewayError('conflict', 'conflicting event replay');
        }
        return this.getTask(transition.taskId)!;
      }
      if (current.revision !== transition.expectedRevision) {
        throw new GatewayError('conflict', 'stale task revision');
      }
      if (nextState !== current.state && !TRANSITIONS[current.state].has(nextState)) {
        throw new GatewayError('conflict', `invalid task transition ${current.state} -> ${nextState}`);
      }
      if (terminalTaskStates.has(current.state)) {
        throw new GatewayError('conflict', 'terminal task is immutable');
      }
      if (transition.pendingInput && transition.pendingInputCapacity) {
        const pending = db
          .prepare(
            `SELECT COUNT(*) AS count
             FROM xmpp_agent_pending_inputs p
             JOIN xmpp_agent_tasks t ON t.task_id = p.task_id
             WHERE t.target_jid = ? AND p.answered_at IS NULL AND p.task_id <> ?`,
          )
          .get(current.targetJid, current.taskId) as { count: number };
        if (pending.count >= transition.pendingInputCapacity.maxPendingInputsPerEndpoint) {
          throw new GatewayError('capacity', 'endpoint pending input capacity exhausted');
        }
      }
      const revision = current.revision + 1;
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE xmpp_agent_tasks SET state = ?, revision = ?,
           result_json = COALESCE(?, result_json), error_json = COALESCE(?, error_json),
           summary = COALESCE(?, summary), updated_at = ? WHERE task_id = ? AND revision = ?`,
      ).run(
        nextState,
        revision,
        transition.result === undefined ? null : canonicalJson(transition.result),
        transition.error === undefined ? null : canonicalJson(transition.error),
        transition.summary ?? null,
        now,
        transition.taskId,
        transition.expectedRevision,
      );
      db.prepare(
        `INSERT INTO xmpp_agent_task_events
          (task_id, revision, event_id, type, state, canonical_payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(transition.taskId, revision, transition.eventId, transition.type, nextState, payload, now);
      if (transition.inputAnswer) {
        const answered = db
          .prepare(
            `UPDATE xmpp_agent_pending_inputs
             SET answered_json = ?, answered_at = ?,
                 expected_revision = ?, accepted_revision = ?
             WHERE task_id = ? AND request_id = ? AND answered_at IS NULL`,
          )
          .run(
            canonicalJson(transition.inputAnswer.input),
            transition.inputAnswer.answeredAt,
            transition.expectedRevision,
            revision,
            transition.taskId,
            transition.inputAnswer.requestId,
          );
        if (answered.changes !== 1) throw new GatewayError('conflict', 'input request conflict');
      }
      if (transition.cancellationAcceptance) {
        db.prepare(
          `INSERT INTO xmpp_agent_cancellation_replays
             (task_id, request_fingerprint, expected_revision, accepted_revision)
           VALUES (?, ?, ?, ?)`,
        ).run(transition.taskId, transition.cancellationAcceptance.fingerprint, transition.expectedRevision, revision);
      }
      if (transition.pendingInput) {
        this.insertPendingInput(transition.taskId, transition.pendingInput);
      }
      return this.getTask(transition.taskId)!;
    })();
  }

  getInputRequest(taskId: string, requestId: string): InputRequestRecord | null {
    const row = this.database()
      .prepare(
        `SELECT request_id, answered_json, expected_revision, accepted_revision
         FROM xmpp_agent_pending_inputs
         WHERE task_id = ? AND request_id = ?`,
      )
      .get(taskId, requestId) as
      | {
          request_id: string;
          answered_json: string | null;
          expected_revision: number | null;
          accepted_revision: number | null;
        }
      | undefined;
    if (!row) return null;
    return {
      requestId: row.request_id,
      ...(row.answered_json === null ? {} : { input: JSON.parse(row.answered_json) as unknown }),
      ...(row.expected_revision === null ? {} : { expectedRevision: row.expected_revision }),
      ...(row.accepted_revision === null ? {} : { acceptedRevision: row.accepted_revision }),
    };
  }

  getCancellation(taskId: string): CancellationRecord | null {
    const row = this.database()
      .prepare(
        `SELECT request_fingerprint, expected_revision, accepted_revision
         FROM xmpp_agent_cancellation_replays
         WHERE task_id = ?`,
      )
      .get(taskId) as
      | {
          request_fingerprint: string;
          expected_revision: number;
          accepted_revision: number;
        }
      | undefined;
    return row
      ? {
          fingerprint: row.request_fingerprint,
          expectedRevision: row.expected_revision,
          acceptedRevision: row.accepted_revision,
        }
      : null;
  }

  listEvents(taskId: string, afterRevision = 0): AgentTaskEvent[] {
    return (
      this.database()
        .prepare(
          `SELECT task_id, revision, event_id, type, canonical_payload, created_at
           FROM xmpp_agent_task_events WHERE task_id = ? AND revision > ? ORDER BY revision`,
        )
        .all(taskId, afterRevision) as Array<{
        task_id: string;
        revision: number;
        event_id: string;
        type: AgentTaskEventType;
        canonical_payload: string;
        created_at: string;
      }>
    ).map((row) => ({
      taskId: row.task_id,
      revision: row.revision,
      eventId: row.event_id,
      type: row.type,
      payload: JSON.parse(row.canonical_payload) as Record<string, unknown>,
      createdAt: row.created_at,
    }));
  }

  dueDispatches(now = new Date().toISOString(), limit = 100): DispatchRow[] {
    return (
      this.database()
        .prepare(
          `SELECT dispatch_id, task_id, stable_message_id, kind, payload_json, attempts
           FROM xmpp_agent_dispatch_outbox
           WHERE delivered_at IS NULL AND datetime(next_attempt_at) <= datetime(?)
           ORDER BY created_at LIMIT ?`,
        )
        .all(now, limit) as Array<{
        dispatch_id: string;
        task_id: string;
        stable_message_id: string;
        kind: RuntimeCommandKind;
        payload_json: string;
        attempts: number;
      }>
    ).map((row) => ({
      dispatchId: row.dispatch_id,
      taskId: row.task_id,
      stableMessageId: row.stable_message_id,
      kind: row.kind,
      payload: JSON.parse(row.payload_json) as Record<string, unknown>,
      attempts: row.attempts,
    }));
  }

  enqueueDispatch(
    taskId: string,
    kind: RuntimeCommandKind,
    payload: Record<string, unknown>,
    stableSuffix: string,
  ): void {
    const now = new Date().toISOString();
    this.database()
      .prepare(
        `INSERT INTO xmpp_agent_dispatch_outbox
          (dispatch_id, task_id, stable_message_id, kind, payload_json, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(stable_message_id) DO NOTHING`,
      )
      .run(randomId('dispatch'), taskId, `xmpp-task-${taskId}-${stableSuffix}`, kind, canonicalJson(payload), now, now);
  }

  acknowledgeDispatch(dispatchId: string): void {
    this.database()
      .prepare('UPDATE xmpp_agent_dispatch_outbox SET delivered_at = ? WHERE dispatch_id = ?')
      .run(new Date().toISOString(), dispatchId);
  }

  retryDispatch(dispatchId: string, attempts: number, error: string): void {
    const delayMs = Math.min(60_000, 1_000 * 2 ** Math.min(attempts, 6));
    this.database()
      .prepare(
        `UPDATE xmpp_agent_dispatch_outbox SET attempts = ?, next_attempt_at = ?,
           last_error = ? WHERE dispatch_id = ?`,
      )
      .run(attempts + 1, new Date(Date.now() + delayMs).toISOString(), error.slice(0, 1024), dispatchId);
  }

  issueHandle(kind: 'agent' | 'task', objectId: string, ownerId: string, contextId: string, expiresAt: string): string {
    const db = this.database();
    const existing = db
      .prepare(
        `SELECT handle FROM xmpp_agent_handles
         WHERE kind = ? AND object_id = ? AND owner_id = ? AND context_id = ?
           AND datetime(expires_at) > datetime(?)`,
      )
      .get(kind, objectId, ownerId, contextId, new Date().toISOString()) as { handle: string } | undefined;
    if (existing) return existing.handle;
    const handle = `${kind}:${randomBytes(16).toString('base64url')}`;
    db.prepare(
      `INSERT INTO xmpp_agent_handles
        (handle, kind, object_id, owner_id, context_id, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(handle, kind, objectId, ownerId, contextId, expiresAt, new Date().toISOString());
    return handle;
  }

  resolveHandle(kind: 'agent' | 'task', handle: string, ownerId: string, contextId: string): string | null {
    const row = this.database()
      .prepare(
        `SELECT object_id FROM xmpp_agent_handles
         WHERE handle = ? AND kind = ? AND owner_id = ? AND context_id = ?
           AND datetime(expires_at) > datetime(?)`,
      )
      .get(handle, kind, ownerId, contextId, new Date().toISOString()) as { object_id: string } | undefined;
    return row?.object_id ?? null;
  }

  addTaskWaiter(taskId: string, requestId: string, ownerId: string, contextId: string): void {
    this.database()
      .prepare(
        `INSERT OR IGNORE INTO xmpp_agent_task_waiters
         (task_id, request_id, owner_id, context_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(taskId, requestId, ownerId, contextId, new Date().toISOString());
  }

  listTaskWaiters(taskId: string): AgentTaskWaiter[] {
    const rows = this.database()
      .prepare(
        `SELECT request_id, owner_id, context_id
         FROM xmpp_agent_task_waiters WHERE task_id = ? ORDER BY created_at`,
      )
      .all(taskId) as Array<{ request_id: string; owner_id: string; context_id: string }>;
    return rows.map((row) => ({
      requestId: row.request_id,
      ownerId: row.owner_id,
      contextId: row.context_id,
    }));
  }

  removeTaskWaiter(taskId: string, requestId: string): void {
    this.database()
      .prepare('DELETE FROM xmpp_agent_task_waiters WHERE task_id = ? AND request_id = ?')
      .run(taskId, requestId);
  }

  setTaskDelivery(taskId: string, delivery: Omit<AgentTaskDelivery, 'deliveredAt'>): void {
    this.database()
      .prepare(
        `INSERT INTO xmpp_agent_task_deliveries
           (task_id, channel_type, platform_id, thread_id, instance, delivery_id, source_message_id, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(task_id) DO NOTHING`,
      )
      .run(
        taskId,
        delivery.channelType,
        delivery.platformId,
        delivery.threadId,
        delivery.instance,
        delivery.deliveryId,
        delivery.sourceMessageId,
      );
  }

  getTaskDelivery(taskId: string): AgentTaskDelivery | undefined {
    const row = this.database()
      .prepare(
        `SELECT channel_type, platform_id, thread_id, instance, delivery_id, source_message_id, delivered_at
         FROM xmpp_agent_task_deliveries WHERE task_id = ?`,
      )
      .get(taskId) as
      | {
          channel_type: string;
          platform_id: string;
          thread_id: string | null;
          instance: string;
          delivery_id: string;
          source_message_id: string;
          delivered_at: string | null;
        }
      | undefined;
    return row
      ? {
          channelType: row.channel_type,
          platformId: row.platform_id,
          threadId: row.thread_id,
          instance: row.instance,
          deliveryId: row.delivery_id,
          sourceMessageId: row.source_message_id,
          deliveredAt: row.delivered_at ?? undefined,
        }
      : undefined;
  }

  listPendingTaskDeliveries(limit = 100): AgentTaskRecord[] {
    const rows = this.database()
      .prepare(
        `SELECT t.task_id FROM xmpp_agent_tasks t
         JOIN xmpp_agent_task_deliveries d ON d.task_id = t.task_id
         WHERE d.delivered_at IS NULL AND t.state = 'completed' AND t.result_json IS NOT NULL
         ORDER BY t.updated_at, t.task_id LIMIT ?`,
      )
      .all(limit) as Array<{ task_id: string }>;
    return rows.flatMap((row) => {
      const task = this.getTask(row.task_id);
      return task ? [task] : [];
    });
  }

  markTaskDelivered(taskId: string): void {
    this.database()
      .prepare('UPDATE xmpp_agent_task_deliveries SET delivered_at = ? WHERE task_id = ?')
      .run(new Date().toISOString(), taskId);
  }

  settleExpiredTask(taskId: string, now: string): AgentTaskRecord | null {
    const db = this.database();
    return db.transaction(() => this.settleExpiredTaskInCurrentTransaction(taskId, now))();
  }

  sweep(now = new Date().toISOString()): SweepResult {
    const db = this.database();
    return db.transaction(() => {
      const settledTasks: AgentTaskRecord[] = [];
      const candidates = db
        .prepare(
          `SELECT DISTINCT t.task_id
           FROM xmpp_agent_tasks t
           LEFT JOIN xmpp_agent_pending_inputs p
             ON p.task_id = t.task_id AND p.answered_at IS NULL
           WHERE t.state NOT IN ('cancelled','failed','completed')
             AND (
               t.deadline IS NOT NULL
               OR
               (t.state = 'input_required' AND p.expires_at IS NOT NULL)
             )`,
        )
        .all() as Array<{ task_id: string }>;
      let expiredTasks = 0;
      let expiredInputs = 0;
      for (const candidate of candidates) {
        const settled = this.settleExpiredTaskInCurrentTransaction(candidate.task_id, now);
        if (!settled) continue;
        settledTasks.push(settled);
        if (settled.error?.code === 'deadline-expired') expiredTasks++;
        else if (settled.error?.code === 'nanoclaw:input-expired') expiredInputs++;
      }
      const handles = db.prepare('DELETE FROM xmpp_agent_handles WHERE datetime(expires_at) <= datetime(?)').run(now);
      const replayCandidates = db
        .prepare(
          `SELECT r.task_id, r.expires_at, t.retain_until
           FROM xmpp_agent_invocation_replays r
           JOIN xmpp_agent_tasks t ON t.task_id = r.task_id
           WHERE t.state IN ('cancelled','failed','completed')`,
        )
        .all() as Array<{ task_id: string; expires_at: string; retain_until: string }>;
      let deletedReplays = 0;
      for (const replay of replayCandidates) {
        if (
          compareXep0082DateTimes(replay.expires_at, now) <= 0 &&
          compareXep0082DateTimes(replay.retain_until, now) <= 0
        ) {
          deletedReplays += db
            .prepare('DELETE FROM xmpp_agent_invocation_replays WHERE task_id = ?')
            .run(replay.task_id).changes;
        }
      }
      const retainedCandidates = db
        .prepare(
          `SELECT task_id, retain_until FROM xmpp_agent_tasks
           WHERE state IN ('cancelled','failed','completed')`,
        )
        .all() as Array<{ task_id: string; retain_until: string }>;
      let retainedTasks = 0;
      for (const retained of retainedCandidates) {
        if (compareXep0082DateTimes(retained.retain_until, now) <= 0) {
          retainedTasks += db.prepare('DELETE FROM xmpp_agent_tasks WHERE task_id = ?').run(retained.task_id).changes;
        }
      }
      return {
        expiredTasks,
        expiredInputs,
        retainedTasks,
        deletedRows: handles.changes + deletedReplays,
        settledTasks,
      };
    })();
  }

  private settleExpiredTaskInCurrentTransaction(taskId: string, now: string): AgentTaskRecord | null {
    const task = this.getTask(taskId);
    if (!task || terminalTaskStates.has(task.state)) return null;
    if (task.deadline && compareXep0082DateTimes(task.deadline, now) <= 0) {
      const error = { code: 'deadline-expired', message: 'Task deadline expired', retryable: false };
      return this.commitTransition({
        taskId,
        expectedRevision: task.revision,
        eventId: randomId('evt'),
        type: 'failed',
        state: 'failed',
        payload: { error },
        error,
        pendingInput: null,
      });
    }
    if (task.state !== 'input_required') return null;
    if (!task.pendingInput?.expiresAt || compareXep0082DateTimes(task.pendingInput.expiresAt, now) > 0) return null;
    const error = {
      code: 'nanoclaw:input-expired',
      message: 'Task input request expired',
      retryable: false,
    };
    return this.commitTransition({
      taskId,
      expectedRevision: task.revision,
      eventId: randomId('evt'),
      type: 'failed',
      state: 'failed',
      payload: { error },
      error,
      pendingInput: null,
    });
  }

  private withPendingInput(task: AgentTaskRecord): AgentTaskRecord {
    if (task.state !== 'input_required') return task;
    const row = this.database()
      .prepare(
        `SELECT request_id, question, schema_json, created_at, expires_at
         FROM xmpp_agent_pending_inputs WHERE task_id = ? AND answered_at IS NULL`,
      )
      .get(task.taskId) as
      | {
          request_id: string;
          question: string;
          schema_json: string;
          created_at: string;
          expires_at: string | null;
        }
      | undefined;
    if (!row) return task;
    return {
      ...task,
      pendingInput: {
        requestId: row.request_id,
        question: row.question,
        inputSchema: JSON.parse(row.schema_json) as Record<string, unknown>,
        createdAt: row.created_at,
        expiresAt: row.expires_at ?? undefined,
      },
    };
  }

  private insertPendingInput(taskId: string, pending: PendingTaskInput): void {
    this.database()
      .prepare(
        `INSERT INTO xmpp_agent_pending_inputs
          (task_id, request_id, question, schema_json, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        pending.requestId,
        pending.question,
        canonicalJson(pending.inputSchema),
        pending.createdAt,
        pending.expiresAt ?? null,
      );
  }
}

function fromManifestRow(row: ManifestRow): RegisteredAgent {
  const manifest = JSON.parse(row.canonical_json) as AgentApiManifest;
  return {
    manifest,
    manifestHash: row.manifest_hash,
    canonicalManifest: row.canonical_json,
    tools: registeredTools(manifest),
    tenantId: row.tenant_id,
    active: row.active_version === row.version,
    registeredAt: row.registered_at,
  };
}

function fromTaskRow(row: TaskRow): AgentTaskRecord {
  return {
    taskId: row.task_id,
    requestId: row.request_id,
    callerJid: row.caller_jid,
    notificationJid: row.notification_jid,
    targetJid: row.target_jid,
    tenantId: row.tenant_id,
    tool: row.tool_name,
    apiVersion: row.api_version,
    manifestHash: row.manifest_hash,
    arguments: JSON.parse(row.arguments_json),
    state: row.state,
    revision: row.revision,
    fingerprint: row.request_fingerprint,
    callerSessionId: row.caller_session_id ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadline: row.deadline ?? undefined,
    retainUntil: row.retain_until,
    result: row.result_json ? (JSON.parse(row.result_json) as McpToolResult) : undefined,
    error: row.error_json ? (JSON.parse(row.error_json) as AgentTaskError) : undefined,
    summary: row.summary ?? undefined,
  };
}

function endpointDescriptor(agent: RegisteredAgent): VirtualMcpEndpoint {
  const identity = agent.manifest.agent;
  return {
    endpointId: identity.jid,
    manifestSpecVersion: agent.manifest.manifestSpecVersion,
    implementation: agent.manifest.implementation,
    mcpProtocolVersion: agent.manifest.mcpProtocolVersion,
    server: {
      name: identity.name,
      title: identity.title,
      description: identity.description,
      version: identity.version,
    },
    xmpp: {
      jid: identity.jid,
      toolsNode: `${AGENT_TOOLS_NS}#${identity.version}`,
      features: [AGENT_ENDPOINT_NS, AGENT_TASK_NS],
    },
    authorization: { visible: true, invocable: true },
    tools: agent.tools,
  };
}

export function randomId(prefix: 'task' | 'evt' | 'input' | 'dispatch' | 'agent'): string {
  return `${prefix}-${randomBytes(16).toString('base64url')}`;
}

function sameRequesterDeliveryRoute(
  existing: AgentTaskDelivery | undefined,
  requested: RequesterDeliveryRoute | undefined,
): boolean {
  if (!existing || !requested) return existing === undefined && requested === undefined;
  return (
    existing.channelType === requested.channelType &&
    existing.platformId === requested.platformId &&
    existing.threadId === requested.threadId &&
    existing.instance === requested.instance &&
    existing.sourceMessageId === requested.sourceMessageId
  );
}
