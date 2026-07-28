/**
 * MCP tools barrel — imports each tool module for its side-effect
 * `registerTools([...])` call, then starts the MCP server.
 *
 * Adding a new tool module: create the file, call `registerTools([...])`
 * at module scope, and append the import here. No central list.
 */
import './core.js';
import './interactive.js';
import './agents.js';
import './self-mod.js';
import './xmpp-agent-gateway.js';
import { isAgentTaskSession } from '../db/session-routing.js';
import { startMcpServer } from './server.js';
import { registerRemoteAgentTools } from './xmpp-agent-gateway.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

async function main(): Promise<void> {
  if (!isAgentTaskSession()) {
    try {
      const count = await registerRemoteAgentTools();
      if (count > 0) log(`Projected ${count} authorized remote agent tools`);
    } catch (err) {
      log(`Remote agent tool projection unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  await startMcpServer();
}

main().catch((err) => {
  log(`MCP server error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
