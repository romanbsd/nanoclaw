import type { Migration } from './index.js';

export const migration108: Migration = {
  version: 108,
  name: 'xmpp-agent-requester-delivery-safety',
  up: (db) => {
    const columns = db.pragma('table_info(xmpp_agent_task_deliveries)') as Array<{ name: string }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has('delivery_id')) {
      db.exec('ALTER TABLE xmpp_agent_task_deliveries ADD COLUMN delivery_id TEXT');
    }
    if (!names.has('source_message_id')) {
      db.exec('ALTER TABLE xmpp_agent_task_deliveries ADD COLUMN source_message_id TEXT');
    }
    db.exec(`
      UPDATE xmpp_agent_task_deliveries
      SET delivery_id = 'xmpp-requester-' || task_id
      WHERE delivery_id IS NULL
    `);
  },
};
