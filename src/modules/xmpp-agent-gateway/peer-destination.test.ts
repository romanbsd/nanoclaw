import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDb, createAgentGroup, createMessagingGroup, getDb, initTestDb, runMigrations } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { writeDestinations } from '../agent-to-agent/write-destinations.js';
import { initSessionFolder, openInboundDb } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { createXmppAgentIdentity } from './identity.js';
import { ensureXmppPeerDestination } from './peer-destination.js';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-xmpp-peer' };
});

const TEST_DIR = '/tmp/nanoclaw-test-xmpp-peer';

describe('ensureXmppPeerDestination', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    initTestDb();
    runMigrations(getDb());
  });

  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('registers a human peer JID as a named destination and filters the self-inbox row', async () => {
    createAgentGroup({
      id: 'ag-spark',
      name: 'Spark',
      folder: 'spark',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    createXmppAgentIdentity({
      agent_group_id: 'ag-spark',
      jid: 'spark@example.org',
      created_at: new Date().toISOString(),
    });
    createMessagingGroup({
      id: 'mg-inbox',
      channel_type: 'xmpp',
      platform_id: 'spark@example.org',
      instance: 'xmpp',
      name: 'Spark',
      is_group: 0,
      unknown_sender_policy: 'public',
      reply_mode: 'latest-sender',
      created_at: new Date().toISOString(),
    });
    getDb()
      .prepare(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
         VALUES ('ag-spark', 'spark', 'channel', 'mg-inbox', strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
      )
      .run();

    const session: Session = {
      id: 'sess-spark',
      agent_group_id: 'ag-spark',
      messaging_group_id: 'mg-inbox',
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'idle',
      last_active: null,
      created_at: new Date().toISOString(),
    };
    createSession(session);
    initSessionFolder('ag-spark', 'sess-spark');

    await ensureXmppPeerDestination('ag-spark', 'john@example.org');
    writeDestinations('ag-spark', 'sess-spark');

    const db = openInboundDb('ag-spark', 'sess-spark');
    try {
      expect(db.prepare('SELECT name, platform_id FROM destinations ORDER BY name').all()).toEqual([
        { name: 'john', platform_id: 'john@example.org' },
      ]);
    } finally {
      db.close();
    }
  });
});
