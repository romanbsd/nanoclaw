import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGENT_API_NS, type RegisteredTool } from '@agent-xmpp/protocol';

import { closeDb, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { DefaultGatewayAuthorizationPolicy } from './policy.js';

const ordinaryTool: RegisteredTool = {
  name: 'read',
  inputSchema: { type: 'object' },
  inputSchemaHash: 'hash',
};
const privilegedTool: RegisteredTool = {
  ...ordinaryTool,
  name: 'write',
  [AGENT_API_NS]: { requiredPermissions: ['filesystem:write'] },
  xmpp: { requiredPermissions: ['filesystem:write'] },
};

beforeEach(() => {
  const db = initTestDb();
  runMigrations(db);
});

afterEach(() => closeDb());

describe('gateway authorization policy', () => {
  it('denies unknown local and federated principals by default', () => {
    const policy = new DefaultGatewayAuthorizationPolicy(new Set(['agents.test']));
    const local = policy.principal('unknown@agents.test/device');
    const remote = policy.principal('peer@remote.test/device');
    expect(local).toMatchObject({ locality: 'local', known: false });
    expect(remote).toMatchObject({ locality: 'federated', known: false });
    expect(policy.maySee(local, 'tenant-a')).toBe(false);
    expect(policy.mayInvoke(remote, 'tenant-a')).toBe(false);
  });

  it('grants federated visibility and invocation independently and binds a tenant', () => {
    getDb()
      .prepare(
        `INSERT INTO xmpp_agent_access_rules
          (subject_kind, subject, tenant_id, visibility, invocation, created_at)
         VALUES
           ('domain', 'remote.test', 'tenant-a', 1, 0, ?),
           ('domain', 'invoke.test', 'tenant-a', 0, 1, ?)`,
      )
      .run(new Date().toISOString(), new Date().toISOString());
    const policy = new DefaultGatewayAuthorizationPolicy(new Set(['agents.test']));
    const principal = policy.principal('peer@remote.test/device');
    const invocationOnly = policy.principal('peer@invoke.test/device');
    expect(principal).toMatchObject({ locality: 'federated', known: true, tenantId: 'tenant-a' });
    expect(policy.maySee(principal, 'tenant-a')).toBe(true);
    expect(policy.mayInvoke(principal, 'tenant-a')).toBe(false);
    expect(policy.maySee(principal, 'tenant-b')).toBe(false);
    expect(invocationOnly).toMatchObject({ locality: 'federated', known: true, tenantId: 'tenant-a' });
    expect(policy.maySee(invocationOnly, 'tenant-a')).toBe(false);
    expect(policy.mayInvoke(invocationOnly, 'tenant-a')).toBe(true);
    expect(policy.mayInvoke(invocationOnly, 'tenant-b')).toBe(false);
  });

  it('requires an exact local bare JID for self-registration', () => {
    getDb()
      .prepare(
        `INSERT INTO users (id, kind, display_name, created_at)
         VALUES ('xmpp:self@agents.test', 'human', 'Self', ?)`,
      )
      .run(new Date().toISOString());
    const policy = new DefaultGatewayAuthorizationPolicy(new Set(['agents.test']));
    const principal = policy.principal('self@agents.test/device');
    expect(policy.maySelfRegister(principal, 'self@agents.test')).toBe(true);
    expect(policy.maySelfRegister(principal, 'other@agents.test')).toBe(false);
  });

  it('fails closed for permission-bearing tools without a trusted policy', () => {
    const principal = {
      bareJid: 'self@agents.test',
      fullJid: 'self@agents.test/device',
      tenantId: 'tenant-a',
      locality: 'local' as const,
      known: true,
    };
    expect(new DefaultGatewayAuthorizationPolicy(new Set()).mayRunTool(principal, ordinaryTool)).toBe(true);
    expect(new DefaultGatewayAuthorizationPolicy(new Set()).mayRunTool(principal, privilegedTool)).toBe(false);
    expect(
      new DefaultGatewayAuthorizationPolicy(new Set(), { mayRun: () => true }).mayRunTool(principal, privilegedTool),
    ).toBe(true);
  });

  it('allows local principals to read public profiles without tenant match', () => {
    const policy = new DefaultGatewayAuthorizationPolicy(new Set(['example.org', 'demo-gateway.example.org']));
    const unknownLocal = policy.principal('john@example.org/solstice-flutter');
    expect(unknownLocal).toMatchObject({ locality: 'local', known: false });
    expect(policy.maySee(unknownLocal, 'demo-gateway.example.org')).toBe(false);
    expect(policy.mayReadPublicProfile(unknownLocal, 'demo-gateway.example.org')).toBe(true);

    const remote = policy.principal('peer@remote.test/device');
    expect(policy.mayReadPublicProfile(remote, 'demo-gateway.example.org')).toBe(false);
  });
});
