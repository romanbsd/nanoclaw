import path from 'node:path';

import { startOrchestratorServer } from '@agent-xmpp/orchestrator';
import { DEFAULT_PROTOCOL_NAMESPACES } from '@agent-xmpp/protocol';

import { DATA_DIR } from '../../config.js';
import { getDb, initDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { NanoclawXmppAgentHost } from './orchestrator-host.js';

async function main(): Promise<void> {
  initDb(path.join(DATA_DIR, 'v2.db'));
  runMigrations(getDb());

  await startOrchestratorServer({
    nanoclawHost: new NanoclawXmppAgentHost(),
    baseDomain: process.env.XMPP_AGENT_DOMAIN,
    protocolNamespaces: DEFAULT_PROTOCOL_NAMESPACES,
  });
  console.log('[orchestrator] listening');
}

main().catch((err) => {
  console.error('[orchestrator] fatal:', err);
  process.exit(1);
});
