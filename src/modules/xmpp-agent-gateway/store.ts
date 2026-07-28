import { SqliteGatewayRepository } from '@agent-xmpp/sqlite';

import { getDb } from '../../db/connection.js';

/** NanoClaw central-DB binding for the reusable SQLite gateway repository. */
export class XmppAgentGatewayStore extends SqliteGatewayRepository {
  constructor() {
    super(getDb);
  }
}
