import type Database from 'better-sqlite3';
import { GATEWAY_SCHEMA_SQL } from '@agent-xmpp/sqlite';
import type { Migration } from './index.js';

/**
 * ProtoXEP v0 is intentionally not wire- or storage-compatible with the
 * predecessor profile. Stable agent-group XMPP identities live in the
 * orchestrator tables and are deliberately not touched here.
 */
export const migration102: Migration = {
  version: 102,
  name: 'xmpp-agent-protoxep-v0-clean-reset',
  disableForeignKeys: true,
  up(db: Database.Database) {
    db.exec(`
      DROP TABLE IF EXISTS xmpp_agent_task_deliveries;
      DROP TABLE IF EXISTS xmpp_agent_task_waiters;
      DROP TABLE IF EXISTS xmpp_agent_task_events;
      DROP TABLE IF EXISTS xmpp_agent_tasks;
      DROP TABLE IF EXISTS xmpp_agent_apis;
    `);
    db.exec(GATEWAY_SCHEMA_SQL);
  },
};
