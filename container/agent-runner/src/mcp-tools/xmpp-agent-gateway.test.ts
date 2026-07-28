import { describe, expect, it } from 'bun:test';

import {
  createRemoteAgentTools,
  resolveGatewayPayload,
  sanitizeGatewayResult,
  xmppAgentGatewayTools,
} from './xmpp-agent-gateway.js';

describe('transport-neutral agent endpoint boundary', () => {
  it('replaces wire endpoint details with an opaque logical ID', () => {
    const publicResult = sanitizeGatewayResult({
      endpoints: [
        {
          endpointId: 'xmpp+mcp://mike@agents.test',
          transport: { kind: 'xmpp-gateway', gateway: 'agents.test' },
          xmpp: { jid: 'mike@agents.test' },
          server: { name: 'Mike', title: 'Research assistant' },
        },
      ],
    }) as { endpoints: Array<Record<string, unknown>> };

    expect(publicResult.endpoints[0].endpointId).toMatch(/^agent:[a-f0-9]{24}$/);
    expect(publicResult.endpoints[0].server).toEqual({ name: 'Mike', title: 'Research assistant' });
    expect(JSON.stringify(publicResult)).not.toContain('xmpp');
    expect(JSON.stringify(publicResult)).not.toContain('mike@agents.test');
  });

  it('resolves an opaque endpoint only inside the transport adapter', () => {
    const publicResult = sanitizeGatewayResult({
      endpointId: 'xmpp+mcp://jane@agents.test',
    }) as { endpointId: string };

    expect(resolveGatewayPayload({ endpointId: publicResult.endpointId, tool: 'conversation.respond' })).toEqual({
      endpointId: 'xmpp+mcp://jane@agents.test',
      tool: 'conversation.respond',
    });
  });

  it('removes transport identities from nested task records', () => {
    const publicResult = sanitizeGatewayResult({
      task: {
        callerJid: 'jane@agents.test',
        targetJid: 'mike@agents.test',
        tenantId: 'agents.test',
        status: 'running',
      },
    });

    expect(publicResult).toEqual({ task: { status: 'running' } });
  });

  it('requires task completion results to be structured objects', () => {
    const complete = xmppAgentGatewayTools.find(({ tool }) => tool.name === 'task.complete');

    expect(complete?.tool.inputSchema.properties?.result).toMatchObject({
      type: 'object',
    });
  });

  it('projects authorized endpoint manifests as ordinary typed MCP tools', async () => {
    const calls: unknown[] = [];
    const [localtime] = createRemoteAgentTools(
      [
        {
          endpointId: 'agent:mike',
          server: { name: 'Mike', title: 'Mike' },
          tools: [
            {
              name: 'localtime',
              description: 'Get local time',
              inputSchema: {
                type: 'object',
                properties: { timezone: { type: 'string' } },
                required: ['timezone'],
              },
              outputSchema: {
                type: 'object',
                properties: { localTime: { type: 'string' } },
                required: ['localTime'],
              },
            },
          ],
        },
      ],
      async (...args) => {
        calls.push(args);
        return { structuredContent: { localTime: 'Tokyo time' } };
      },
    );

    expect(localtime.tool).toMatchObject({
      name: 'agent.mike.localtime',
      inputSchema: { required: ['timezone'] },
      outputSchema: { required: ['localTime'] },
    });
    const response = await localtime.handler({ timezone: 'Asia/Tokyo' });
    expect(calls).toEqual([['agent:mike', 'localtime', { timezone: 'Asia/Tokyo' }]]);
    expect(response.structuredContent).toEqual({ localTime: 'Tokyo time' });
  });
});
