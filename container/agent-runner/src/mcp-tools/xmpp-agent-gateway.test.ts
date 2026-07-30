import { describe, expect, it } from 'bun:test';

import {
  McpToolCursorState,
  XMPP_MCP_BRIDGE_META_KEY,
  XMPP_MCP_TASK_SEMANTIC_LOSSES,
  mapXmppTaskToMcp,
  mcpTaskStateToXmpp,
  xmppTaskStateToMcp,
} from './mcp-bridge.js';
import {
  createRemoteAgentTools,
  projectCallToolResult,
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

  it('preserves opaque MCP schemas, annotations, results, and metadata verbatim', () => {
    const value = {
      xmpp: { jid: 'hidden@agents.test' },
      inputSchema: { type: 'object', properties: { jid: { const: 'schema-value' } } },
      annotations: { readOnlyHint: false, openWorldHint: false },
      execution: { taskSupport: 'required' },
      _meta: { jid: 'metadata-value', authorization: { role: 'owner' } },
      result: {
        content: [{ type: 'text', text: 'complete result', _meta: { jid: 'content-value' } }],
        structuredContent: { jid: 'result-value' },
        isError: false,
        _meta: { jid: 'result-metadata-value' },
      },
    };

    expect(sanitizeGatewayResult(value)).toEqual({
      inputSchema: value.inputSchema,
      annotations: value.annotations,
      execution: value.execution,
      _meta: value._meta,
      result: value.result,
    });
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
          manifestSpecVersion: '0',
          implementation: { name: 'weather-mcp', version: '4.2.0' },
          mcpProtocolVersion: '2025-11-25',
          server: { name: 'Mike', title: 'Mike', version: 'weather.v2' },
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
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              execution: { taskSupport: 'required' },
              _meta: {
                'example:opaque': { jid: 'metadata-is-not-a-wire-identity' },
                authorization: { deny: true },
                [XMPP_MCP_BRIDGE_META_KEY]: { producer: 'remote' },
              },
              xmpp: { supportsProgress: true, supportsCancellation: true, supportsInput: true },
            },
          ],
        },
      ],
      async (...args) => {
        calls.push(args);
        return {
          result: {
            content: [
              { type: 'text', text: 'Tokyo time' },
              { type: 'resource_link', uri: 'https://example.test/time' },
            ],
            structuredContent: { localTime: 'Tokyo time' },
            isError: false,
            _meta: { 'example:result': true },
          },
        };
      },
    );

    expect(localtime.tool).toMatchObject({
      name: 'agent.mike.localtime',
      inputSchema: { required: ['timezone'] },
      outputSchema: { required: ['localTime'] },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      execution: { taskSupport: 'required' },
    });
    expect(localtime.tool._meta?.['example:opaque']).toEqual({ jid: 'metadata-is-not-a-wire-identity' });
    expect(localtime.tool._meta?.authorization).toEqual({ deny: true });
    expect(localtime.tool._meta?.[XMPP_MCP_BRIDGE_META_KEY]).toEqual({
      producer: 'remote',
      xmppTool: { supportsProgress: true, supportsCancellation: true, supportsInput: true },
      endpointApiVersion: 'weather.v2',
      manifestSpecVersion: '0',
      implementation: { name: 'weather-mcp', version: '4.2.0' },
      mcpProtocolVersion: '2025-11-25',
      transparentMcpTasks: false,
      semanticLosses: [...XMPP_MCP_TASK_SEMANTIC_LOSSES],
    });
    const response = await localtime.handler({ timezone: 'Asia/Tokyo' });
    expect(calls).toEqual([['agent:mike', 'localtime', { timezone: 'Asia/Tokyo' }]]);
    expect(response.content).toEqual([
      { type: 'text', text: 'Tokyo time' },
      { type: 'resource_link', uri: 'https://example.test/time' },
    ]);
    expect(response.structuredContent).toEqual({ localTime: 'Tokyo time' });
    expect(response.isError).toBe(false);
    expect(response._meta).toEqual({ 'example:result': true });
  });

  it('keeps absent annotations distinct from explicit false annotations', () => {
    const [absent, explicit] = createRemoteAgentTools(
      [
        {
          endpointId: 'agent:one',
          server: { name: 'one' },
          tools: [{ name: 'absent', inputSchema: { type: 'object' } }],
        },
        {
          endpointId: 'agent:two',
          server: { name: 'two' },
          tools: [
            {
              name: 'explicit',
              inputSchema: { type: 'object' },
              annotations: { readOnlyHint: false },
            },
          ],
        },
      ],
      async () => ({ content: [] }),
    );

    expect(absent.tool.annotations).toBeUndefined();
    expect(explicit.tool.annotations).toEqual({ readOnlyHint: false });
  });

  it('preserves content-only, structured, and isError completed MCP results', () => {
    const contentOnly = { content: [{ type: 'text', text: 'plain' }] };
    const structured = {
      content: [{ type: 'text', text: 'structured' }],
      structuredContent: { answer: 42 },
      isError: true,
      _meta: { trace: 'opaque' },
    };

    expect(projectCallToolResult({ result: contentOnly })).toBe(contentOnly);
    expect(projectCallToolResult({ result: structured })).toBe(structured);
  });

  it('keeps MCP and XMPP paging tokens in separate state', () => {
    const cursors = new McpToolCursorState();
    const xmppRsmAfter = 'xmpp-rsm-after';

    cursors.set('agent:mike', 'mcp-tools-next');

    expect(cursors.get('agent:mike')).toBe('mcp-tools-next');
    expect(cursors.get('agent:mike')).not.toBe(xmppRsmAfter);
    cursors.set('agent:mike', undefined);
    expect(cursors.get('agent:mike')).toBeUndefined();
  });

  it('maps task identity, state, revision, and the earlier enforceable retention limit explicitly', () => {
    const mapped = mapXmppTaskToMcp({
      requestId: 'request-1',
      taskId: 'receiver-task-9',
      revision: 4,
      state: 'cancelling',
      createdAt: '2026-07-30T10:00:00.000Z',
      updatedAt: '2026-07-30T10:01:00.000Z',
      retainUntil: '2026-07-30T10:10:00.000Z',
      mcpTtl: 3_600_000,
    });

    expect(mapped).toMatchObject({
      requestId: 'request-1',
      revision: 4,
      retainUntil: '2026-07-30T10:10:00.000Z',
      transparentMcpTasks: false,
      task: {
        taskId: 'receiver-task-9',
        status: 'working',
        ttl: 600_000,
        createdAt: '2026-07-30T10:00:00.000Z',
        lastUpdatedAt: '2026-07-30T10:01:00.000Z',
      },
      semanticLosses: [...XMPP_MCP_TASK_SEMANTIC_LOSSES],
    });
  });

  it('does not invent XMPP state detail when reversing MCP working', () => {
    expect(['accepted', 'running', 'cancelling'].map(xmppTaskStateToMcp)).toEqual(['working', 'working', 'working']);
    expect(mcpTaskStateToXmpp('working')).toBe('running');
    expect(mcpTaskStateToXmpp('working', 'cancelling')).toBe('cancelling');
    expect(mcpTaskStateToXmpp('input_required')).toBe('input_required');
  });
});
