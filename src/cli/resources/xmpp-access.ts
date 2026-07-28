import { getDb } from '../../db/connection.js';
import { registerResource } from '../crud.js';

registerResource({
  name: 'xmpp-access',
  plural: 'xmpp-access',
  table: 'xmpp_agent_access_rules',
  description:
    'Operator-only federation allowlist. Visibility and invocation are independent and every peer is bound to one tenant.',
  idColumn: 'subject',
  columns: [],
  operations: {},
  customOperations: {
    list: {
      access: 'open',
      hostOnly: true,
      description: 'List federated XMPP access rules.',
      handler: async () =>
        getDb()
          .prepare(
            `SELECT subject_kind, subject, tenant_id, visibility, invocation, created_at
             FROM xmpp_agent_access_rules ORDER BY subject_kind, subject`,
          )
          .all(),
    },
    grant: {
      access: 'open',
      hostOnly: true,
      description:
        'Grant or update a federated peer. Use --kind jid|domain --subject VALUE --tenant ID and --visibility/--invocation booleans.',
      args: [
        { name: 'kind', type: 'string', description: 'Peer selector kind.', required: true, enum: ['jid', 'domain'] },
        { name: 'subject', type: 'string', description: 'Normalized bare JID or domain.', required: true },
        { name: 'tenant', type: 'string', description: 'Tenant bound to this peer.', required: true },
        { name: 'visibility', type: 'boolean', description: 'Allow discovery and retrieval.' },
        { name: 'invocation', type: 'boolean', description: 'Allow task invocation.' },
      ],
      handler: async (args) => {
        const kind = String(args.kind);
        const subject = String(args.subject).toLowerCase();
        const tenant = String(args.tenant);
        const visibility = args.visibility === true ? 1 : 0;
        const invocation = args.invocation === true ? 1 : 0;
        getDb()
          .prepare(
            `INSERT INTO xmpp_agent_access_rules
              (subject_kind, subject, tenant_id, visibility, invocation, created_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(subject_kind, subject) DO UPDATE SET
               tenant_id=excluded.tenant_id, visibility=excluded.visibility,
               invocation=excluded.invocation`,
          )
          .run(kind, subject, tenant, visibility, invocation, new Date().toISOString());
        return { subject_kind: kind, subject, tenant_id: tenant, visibility, invocation };
      },
    },
    revoke: {
      access: 'open',
      hostOnly: true,
      description: 'Revoke a federated peer rule with --kind jid|domain --subject VALUE.',
      args: [
        { name: 'kind', type: 'string', description: 'Peer selector kind.', required: true, enum: ['jid', 'domain'] },
        { name: 'subject', type: 'string', description: 'Normalized bare JID or domain.', required: true },
      ],
      handler: async (args) => {
        const kind = String(args.kind);
        const subject = String(args.subject).toLowerCase();
        const result = getDb()
          .prepare('DELETE FROM xmpp_agent_access_rules WHERE subject_kind = ? AND subject = ?')
          .run(kind, subject);
        if (result.changes !== 1) throw new Error('XMPP access rule not found');
        return { revoked: { subject_kind: kind, subject } };
      },
    },
  },
});
