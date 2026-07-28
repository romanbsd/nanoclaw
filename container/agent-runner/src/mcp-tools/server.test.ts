import { describe, expect, it } from 'bun:test';

import type { McpToolDefinition } from './types.js';
import { toolsForSession } from './server.js';

function definition(name: string): McpToolDefinition {
  return {
    tool: { name, description: name, inputSchema: { type: 'object' } },
    async handler() {
      return { content: [] };
    },
  };
}

describe('MCP session tool surface', () => {
  const tools = [definition('agent.mike.localtime'), definition('task.complete')];

  it('hides provider lifecycle tools from consumer sessions', () => {
    expect(toolsForSession(tools, false).map(({ tool }) => tool.name)).toEqual(['agent.mike.localtime']);
  });

  it('keeps provider lifecycle tools in inbound task sessions', () => {
    expect(toolsForSession(tools, true).map(({ tool }) => tool.name)).toEqual([
      'agent.mike.localtime',
      'task.complete',
    ]);
  });
});
