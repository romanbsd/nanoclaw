import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { closeSessionDb, getInboundDb, initTestSessionDb } from './db/connection.js';
import { buildSystemPromptAddendum } from './destinations.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  delete process.env.NANOCLAW_SYSTEM_PROMPT_ADDENDUM;
  delete process.env.NANOCLAW_MCP_TOOL_ALLOWLIST;
  closeSessionDb();
});

function seedDestination(name: string, displayName: string, channelType: string, platformId: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (?, ?, 'channel', ?, ?, NULL)`,
    )
    .run(name, displayName, channelType, platformId);
}

describe('buildSystemPromptAddendum — transport-neutral delivery guidance', () => {
  it('lists logical destinations without exposing their channel protocol', () => {
    seedDestination('john', 'John', 'xmpp', 'john@example.org');
    seedDestination('family', 'Family', 'whatsapp', 'group-1@g.us');

    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('`john`');
    expect(prompt).toContain('`family`');
    expect(prompt.toLowerCase()).not.toContain('xmpp');
    expect(prompt.toLowerCase()).not.toContain('whatsapp');
    expect(prompt).not.toContain('john@example.org');
  });

  it('states that plain final text is routed by the runtime', () => {
    seedDestination('casa', 'Casa', 'whatsapp', 'group-1@g.us');

    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('plain final response automatically replies');
    expect(prompt).toContain('transport selection, addressing, and reply correlation are handled outside the model');
    expect(prompt).toContain('`casa`');
  });

  it('handles the no-destination case without crashing', () => {
    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('no configured human destinations');
    expect(prompt).toContain('plain final response automatically replies');
  });

  it('reserves explicit destination selection for deliberate sends', () => {
    process.env.NANOCLAW_MCP_TOOL_ALLOWLIST = 'send_message';
    seedDestination('casa', 'Casa', 'whatsapp', 'group-1@g.us');

    const prompt = buildSystemPromptAddendum('Casa');

    expect(prompt).toContain('Use `send_message');
    expect(prompt).toContain('deliberate send to another named destination');
    expect(prompt).not.toContain('<message to="name">');
    expect(prompt).toContain('`casa`');
  });

  it('gives task sessions only explicit-tool delivery instructions', () => {
    seedDestination('casa', 'Casa', 'whatsapp', 'group-1@g.us');

    const prompt = buildSystemPromptAddendum('Casa', { kind: 'task', taskId: 'daily-briefing-a25c' });

    expect(prompt).toContain('isolated task run');
    expect(prompt).toContain('send_message({ to: "name"');
    expect(prompt).toContain('tasks/daily-briefing-a25c.md');
    expect(prompt).toContain('Only notify someone when the task asks');
    expect(prompt).not.toContain('<message to=');
    expect(prompt).not.toContain('default to addressing');
  });

  it('describes the current remote-agent API without retired XMPP tools', () => {
    process.env.NANOCLAW_SYSTEM_PROMPT_ADDENDUM =
      'Use agents.discover_endpoints, agents.call_tool, and conversation.respond.';

    const prompt = buildSystemPromptAddendum('Mike');

    expect(prompt).toContain('agents.discover_endpoints');
    expect(prompt).toContain('agents.call_tool');
    expect(prompt).toContain('conversation.respond');
    expect(prompt).not.toContain('xmpp.send_message');
  });
});
