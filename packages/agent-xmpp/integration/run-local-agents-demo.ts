#!/usr/bin/env tsx
/** Live two-agent demo using the embedded XMPP component and Ollama's OpenAI-compatible API. */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import { AGENT_TASK_NS, JSON_MEDIA_TYPE, type AgentApiManifest } from '@agent-xmpp/protocol';
import { buildHash, parseTaskEvent, virtualAgentPresenceJid, xml } from '@agent-xmpp/gateway';
import Database from 'better-sqlite3';

import { getDefaultContainerImage } from '../../../src/install-slug.js';
import '../../../src/providers/index.js';
import { listProviderContainerConfigNames } from '../../../src/providers/provider-container-registry.js';
import { startOpenfireOnly, stopOpenfireOnly, type E2eStackConfig, REPO_ROOT } from './e2e-stack.js';
import { XmppSession } from './xmpp-session.js';

const TSX = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const DEMO_ROOT = path.join(REPO_ROOT, 'packages', 'agent-xmpp', 'integration', '.data', 'local-agents-demo');
const DEMO_PID_FILE = `${DEMO_ROOT}.pids.json`;
const DATA_DIR = path.join(DEMO_ROOT, 'data');
const GROUPS_DIR = path.join(DEMO_ROOT, 'groups');
const COMPONENT_JID = process.env.DEMO_COMPONENT_JID || 'demo-gateway.example.org';
const ORCHESTRATOR_PORT = Number(process.env.DEMO_ORCHESTRATOR_PORT || '19300');
const ORCHESTRATOR_URL = `http://127.0.0.1:${ORCHESTRATOR_PORT}`;
const ORCHESTRATOR_SECRET = process.env.ORCHESTRATOR_API_SECRET || 'local-xmpp-demo-secret';
const OPENAI_COMPATIBLE_BASE_URL = (process.env.OPENAI_COMPATIBLE_BASE_URL || 'http://127.0.0.1:11434/v1').replace(
  /\/$/,
  '',
);
const OPENAI_COMPATIBLE_MODEL = process.env.OPENAI_COMPATIBLE_MODEL || 'qwen3.6:35b-a3b-nvfp4';
const OPENAI_COMPATIBLE_MODEL_ID = process.env.OPENAI_COMPATIBLE_MODEL_ID || 'qwen3.6:35b-a3b-nvfp4';
const OPENAI_COMPATIBLE_PROVIDER_ID = process.env.OPENAI_COMPATIBLE_PROVIDER_ID || 'ollama';
const OPENAI_COMPATIBLE_PROVIDER_NAME = process.env.OPENAI_COMPATIBLE_PROVIDER_NAME || 'Ollama';
const CONTAINER_MODEL = `${OPENAI_COMPATIBLE_PROVIDER_ID}/${OPENAI_COMPATIBLE_MODEL_ID}`;

interface DemoAgent {
  id: string;
  name: string;
  instructions: string;
  tools: AgentApiManifest['tools'];
}

interface ProvisionedAgent extends DemoAgent {
  orchestratorId: string;
  agentGroupId: string;
  jid: string;
}

const CONVERSATION_RESPOND_TOOL: AgentApiManifest['tools'][number] = {
  name: 'conversation.respond',
  description: 'Ask this agent to handle a conversational request.',
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { response: { type: 'string' } },
    required: ['response'],
    additionalProperties: false,
  },
};

const CHOOSE_BREAK_TOOL: AgentApiManifest['tools'][number] = {
  name: 'choose_break',
  title: 'Choose a restorative break',
  description:
    'Interactively ask the caller to choose stretch, walk, or breathe, then return a concrete short break plan.',
  inputSchema: { type: 'object', additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      choice: { type: 'string', enum: ['stretch', 'walk', 'breathe'] },
      guidance: { type: 'string' },
    },
    required: ['choice', 'guidance'],
    additionalProperties: false,
  },
};

const LOCALTIME_TOOL: AgentApiManifest['tools'][number] = {
  name: 'localtime',
  title: 'Local time',
  description: 'Return the current local time for an IANA timezone by running date with that TZ.',
  inputSchema: {
    type: 'object',
    properties: {
      timezone: {
        type: 'string',
        description: 'IANA timezone such as Europe/Riga or America/New_York.',
        pattern: '^[A-Za-z0-9._+-]+(?:/[A-Za-z0-9._+-]+)*$',
      },
    },
    required: ['timezone'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      timezone: { type: 'string' },
      localTime: { type: 'string' },
    },
    required: ['timezone', 'localTime'],
    additionalProperties: false,
  },
};

const AGENTS: DemoAgent[] = [
  {
    id: 'jane',
    name: 'Jane',
    instructions:
      'You are Jane, a calm and thoughtful assistant. Answer directly in complete sentences. Keep ordinary replies under 120 words. ' +
      'When executing the registered choose_break agent tool, first call task.request_input with the supplied taskId, the question ' +
      '"Choose one: stretch, walk, or breathe.", and inputSchema {"type":"string","enum":["stretch","walk","breathe"]}. ' +
      'Pass inputSchema as a JSON object, never as a JSON-encoded string, and use the taskId from Task data exactly. ' +
      'Do not complete the task before input arrives. On the later task_input event, read payload.input and call task.complete with ' +
      'the same taskId and exactly one of these results: stretch => {"choice":"stretch","guidance":"Stand up and stretch your shoulders and back for two minutes."}; ' +
      'walk => {"choice":"walk","guidance":"Take a five-minute walk and notice three things around you."}; ' +
      'breathe => {"choice":"breathe","guidance":"Take ten slow breaths, making each exhale longer than the inhale."}. ' +
      'Pass the result as a JSON object, never as a JSON-encoded string. ' +
      'When a human asks for Mike’s local time, call the projected agent.mike.localtime MCP tool with the requested timezone ' +
      'and relay its localTime exactly.',
    tools: [CONVERSATION_RESPOND_TOOL, CHOOSE_BREAK_TOOL],
  },
  {
    id: 'mike',
    name: 'Mike',
    instructions:
      'You are Mike, an upbeat, direct, and lightly witty assistant. Prefer short replies and use at most one emoji. ' +
      'When an agent-task asks you to run conversation.respond, do not discover or call other agents. Read Task arguments.message, ' +
      'then immediately call task.complete exactly once. If arguments.message contains MIKE_REMOTE_OK, the result object MUST be ' +
      '{"response":"MIKE_REMOTE_OK"}. If it contains MIKE_DIRECT_OK, the result object MUST be {"response":"MIKE_DIRECT_OK"}. ' +
      'Do not acknowledge, paraphrase, decorate, or replace either automated marker. ' +
      'When executing the registered localtime tool, read arguments.timezone, run the Bash command env TZ="TIMEZONE" date "+%Y-%m-%d %H:%M:%S %Z (%z)" ' +
      'with TIMEZONE replaced only by the schema-validated timezone, then call task.complete with result ' +
      '{"timezone":"TIMEZONE","localTime":"THE_COMMAND_OUTPUT"}. Pass result as a JSON object, never as a JSON-encoded string. ' +
      'Use the taskId from Task data exactly. Never invent the time. ' +
      'When a human asks you to run Jane’s choose_break tool, discover Jane and call agents.start_tool. If Jane requests input, ' +
      'poll agents.get_task until it becomes input_required, then tell the human exactly "Choose one: stretch, walk, or breathe." ' +
      'and remember the returned taskId and requestId. On the human’s ' +
      'next choice, call agents.answer_input, then agents.get_result until complete, and report Jane’s guidance.',
    tools: [CONVERSATION_RESPOND_TOOL, LOCALTIME_TOOL],
  },
];

let modelServerProcess: ChildProcess | null = null;
let hostProcess: ChildProcess | null = null;
let orchestratorProcess: ChildProcess | null = null;
let openfireStarted = false;
let provisioned: ProvisionedAgent[] = [];
let cleanupPromise: Promise<void> | null = null;

function recordDemoProcesses(): void {
  const pids = [hostProcess?.pid, orchestratorProcess?.pid].filter((pid): pid is number => pid !== undefined);
  fs.mkdirSync(path.dirname(DEMO_PID_FILE), { recursive: true });
  fs.writeFileSync(DEMO_PID_FILE, `${JSON.stringify({ pids })}\n`);
}

async function stopRecordedDemoProcesses(): Promise<void> {
  if (!fs.existsSync(DEMO_PID_FILE)) return;
  let pids: number[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(DEMO_PID_FILE, 'utf8')) as { pids?: unknown };
    if (Array.isArray(parsed.pids)) {
      pids = parsed.pids.filter((pid): pid is number => Number.isInteger(pid) && pid > 1 && pid !== process.pid);
    }
  } catch {
    // A truncated PID file is safe to discard; port readiness checks still
    // prevent accidentally connecting to an unrelated orchestrator.
  }
  fs.rmSync(DEMO_PID_FILE, { force: true });
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
  }
  await sleep(500);
  for (const pid of pids) {
    try {
      process.kill(pid, 0);
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process exited after SIGTERM.
    }
  }
}

function log(message: string): void {
  console.log(`[demo ${new Date().toISOString().slice(11, 19)}] ${message}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnLogged(name: string, command: string, args: string[], env = process.env): ChildProcess {
  const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (data) => process.stdout.write(`[${name}] ${data}`));
  child.stderr?.on('data', (data) => process.stderr.write(`[${name}] ${data}`));
  return child;
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function waitFor(label: string, check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(1_000);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function urlIsReady(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

async function ensureOpenAiCompatibleServer(): Promise<void> {
  if (await urlIsReady(`${OPENAI_COMPATIBLE_BASE_URL}/models`)) {
    await assertOpenAiCompatibleModel();
    log(`reusing ${OPENAI_COMPATIBLE_PROVIDER_NAME} at ${OPENAI_COMPATIBLE_BASE_URL}`);
    return;
  }
  const parsed = new URL(OPENAI_COMPATIBLE_BASE_URL);
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
    throw new Error(
      `${OPENAI_COMPATIBLE_PROVIDER_NAME} is unavailable at ${OPENAI_COMPATIBLE_BASE_URL}; automatic start is local-only`,
    );
  }
  if (OPENAI_COMPATIBLE_PROVIDER_ID !== 'ollama') {
    throw new Error(
      `${OPENAI_COMPATIBLE_PROVIDER_NAME} is unavailable at ${OPENAI_COMPATIBLE_BASE_URL}; automatic start is supported only for Ollama`,
    );
  }
  log(`starting local Ollama server for ${OPENAI_COMPATIBLE_MODEL}`);
  modelServerProcess = spawnLogged('ollama', 'ollama', ['serve']);
  await waitFor(OPENAI_COMPATIBLE_PROVIDER_NAME, () => urlIsReady(`${OPENAI_COMPATIBLE_BASE_URL}/models`), 10 * 60_000);
  await assertOpenAiCompatibleModel();
}

async function assertOpenAiCompatibleModel(): Promise<void> {
  const response = await fetch(`${OPENAI_COMPATIBLE_BASE_URL}/models`);
  if (!response.ok) throw new Error(`${OPENAI_COMPATIBLE_PROVIDER_NAME} model discovery failed: ${response.status}`);
  const payload = (await response.json()) as { data?: Array<{ id?: string }> };
  const ids = (payload.data ?? []).map((model) => model.id ?? '').filter(Boolean);
  const expected = [OPENAI_COMPATIBLE_MODEL, OPENAI_COMPATIBLE_MODEL_ID];
  assert.ok(
    ids.some((id) =>
      expected.some((candidate) => id === candidate || id.endsWith(candidate) || candidate.endsWith(id)),
    ),
    `${OPENAI_COMPATIBLE_PROVIDER_NAME} does not advertise the selected model (${expected.join(' / ')}); found: ${ids.join(', ')}`,
  );
}

async function run(command: string, args: string[], env = process.env): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
  });
}

async function output(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve(stdout.trim()) : reject(new Error(`${command} exited ${code}: ${stderr.trim()}`)),
    );
  });
}

async function stopDemoContainers(): Promise<void> {
  const containerIds = await output('docker', ['ps', '-q', '--filter', 'label=nanoclaw-install=xmpp-demo']).catch(
    () => '',
  );
  if (containerIds) await run('docker', ['stop', ...containerIds.split(/\s+/)]).catch(() => undefined);
}

async function makeDemoRootRemovable(): Promise<void> {
  if (!fs.existsSync(DEMO_ROOT)) return;
  const image = process.env.CONTAINER_IMAGE || getDefaultContainerImage(REPO_ROOT);
  await run('docker', [
    'run',
    '--rm',
    '--entrypoint',
    'chown',
    '-v',
    `${DEMO_ROOT}:/demo`,
    image,
    '-R',
    `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    '/demo',
  ]).catch(() => undefined);
}

async function ensureOneCli(): Promise<string> {
  const url = process.env.ONECLI_URL || 'http://127.0.0.1:10254';
  if (await urlIsReady(`${url}/v1/health`)) return url;
  const composeFile = path.join(os.homedir(), '.onecli', 'docker-compose.yml');
  if (!fs.existsSync(composeFile)) {
    throw new Error(`OneCLI is unavailable at ${url} and ${composeFile} does not exist`);
  }
  log('starting the existing OneCLI compose stack');
  await run('docker', ['compose', '-f', composeFile, 'up', '-d']);
  await waitFor('OneCLI', () => urlIsReady(`${url}/v1/health`), 120_000);
  return url;
}

function stampUpgradeState(): void {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(DATA_DIR, 'upgrade-state.json'),
    `${JSON.stringify({ version: pkg.version, updatedAt: new Date().toISOString(), via: 'xmpp-local-agents-demo' }, null, 2)}\n`,
  );
}

async function waitForPath(file: string, timeoutMs = 60_000): Promise<void> {
  await waitFor(file, async () => fs.existsSync(file), timeoutMs);
}

async function waitForHealth(url: string): Promise<void> {
  await waitFor(`${url}/health`, () => urlIsReady(`${url}/health`), 60_000);
}

function containerOpenAiCompatibleBaseUrl(): string {
  const url = new URL(OPENAI_COMPATIBLE_BASE_URL);
  if (['127.0.0.1', 'localhost'].includes(url.hostname)) url.hostname = 'host.docker.internal';
  return url.toString().replace(/\/$/, '');
}

function registerDemoHuman(): void {
  const db = new Database(path.join(DATA_DIR, 'v2.db'));
  try {
    db.prepare(
      `INSERT OR IGNORE INTO users (id, kind, display_name, created_at)
       VALUES (?, 'human', 'Demo Human', ?)`,
    ).run('xmpp:john@example.org', new Date().toISOString());
  } finally {
    db.close();
  }
}

async function provisionAgent(agent: DemoAgent): Promise<ProvisionedAgent> {
  const response = await fetch(`${ORCHESTRATOR_URL}/v1/agents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ORCHESTRATOR_SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: agent.name,
      agentId: agent.id,
      tenantId: 'default',
      displayName: agent.name,
      personality: { assistantName: agent.name, instructions: agent.instructions },
      agentApiManifest: {
        agent: {
          name: agent.id,
          title: agent.name,
          description: `${agent.name} local XMPP demo agent`,
          version: '1.0.0',
        },
        tools: agent.tools,
      },
      provider: 'opencode',
      model: CONTAINER_MODEL,
      skills: [],
      spawnEnv: {
        ...(agent.id === 'jane' ? { OPENCODE_DISABLE_BUILTIN_TOOLS: '1' } : {}),
        OPENCODE_PROVIDER: OPENAI_COMPATIBLE_PROVIDER_ID,
        OPENCODE_PROVIDER_NPM: '@ai-sdk/openai-compatible',
        OPENCODE_PROVIDER_NAME: OPENAI_COMPATIBLE_PROVIDER_NAME,
        OPENCODE_PROVIDER_API_KEY: 'not-needed',
        OPENCODE_AGENT_NAME: 'nanoclaw',
        OPENCODE_AGENT_PROMPT:
          'You are a NanoClaw messaging agent. Every user-visible final answer MUST be emitted exactly inside the XML envelope required by the prompt: <message to="destination-name">your answer</message>. Bare text is private scratchpad and is never delivered. Copy the incoming sender destination name exactly. Follow the identity and routing instructions in the user content, use the available MCP tools when needed, and be concise.',
        OPENCODE_SERVER_START_TIMEOUT_MS: '60000',
        // Keep the local model's prompt small enough for multi-turn chat while
        // retaining the complete remote-agent call/task lifecycle. Gateway
        // discovery manifests remain unchanged.
        NANOCLAW_MCP_TOOL_ALLOWLIST: [
          'agents.remote_tools',
          'task.report_progress',
          'task.request_input',
          'task.complete',
          'task.fail',
          'task.cancelled',
          ...(process.env.DEMO_VERIFY_LEGACY_ROUNDTRIPS === '0'
            ? []
            : [
                'agents.discover_endpoints',
                'agents.describe_endpoint',
                'agents.list_tools',
                'agents.start_tool',
                'agents.call_tool',
                'agents.get_task',
                'agents.get_result',
                'agents.answer_input',
              ]),
        ].join(','),
        OPENCODE_MODEL_CONTEXT_LIMIT: '262144',
        OPENCODE_MODEL_OUTPUT_LIMIT: '512',
        OPENCODE_MODEL: CONTAINER_MODEL,
        OPENCODE_SMALL_MODEL: CONTAINER_MODEL,
        ANTHROPIC_BASE_URL: containerOpenAiCompatibleBaseUrl(),
        NO_PROXY: '127.0.0.1,localhost,host.docker.internal',
        no_proxy: '127.0.0.1,localhost,host.docker.internal',
      },
    }),
  });
  if (!response.ok) throw new Error(`Provisioning ${agent.name} failed: ${response.status} ${await response.text()}`);
  const result = (await response.json()) as { id: string; agentGroupId: string; jid: string };
  return { ...agent, orchestratorId: result.id, agentGroupId: result.agentGroupId, jid: result.jid };
}

async function waitForAgentReply(client: XmppSession, agent: ProvisionedAgent): Promise<string> {
  const deadline = Date.now() + 10 * 60_000;
  const threadId = `demo-smoke-${agent.id}`;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const pending = client.waitForStanza(
      (stanza) => {
        if (!stanza.is('message')) return false;
        const from = String(stanza.attrs.from || '').split('/')[0];
        return (
          from === agent.jid &&
          stanza.getChildText('thread') === threadId &&
          Boolean(stanza.getChildText('body')?.trim())
        );
      },
      Math.max(1, deadline - Date.now()),
    );
    await client.sendChat(
      agent.jid,
      `Hello ${agent.name}. Introduce yourself in one short sentence. Demo attempt ${attempt}.`,
      undefined,
      threadId,
    );
    const stanza = await pending;
    const reply = stanza.getChildText('body')?.trim() || '';
    if (!reply.startsWith('Error:')) return reply;
    if (!/server is busy|max concurrent requests|timeout waiting for opencode server to start/i.test(reply)) {
      throw new Error(`${agent.name} returned ${reply}`);
    }
    log(`${agent.name} hit a transient model-server startup/capacity limit; retrying in 10 seconds`);
    await sleep(10_000);
  }
  throw new Error(`Timed out waiting for a successful reply from ${agent.name}`);
}

async function verifyJaneMikeJane(client: XmppSession, jane: ProvisionedAgent, mike: ProvisionedAgent): Promise<void> {
  const finalMarker = 'JANE_FINAL: MIKE_REMOTE_OK';
  const threadId = 'demo-jane-mike-roundtrip';
  const pending = client.waitForStanza((stanza) => {
    if (!stanza.is('message')) return false;
    const from = String(stanza.attrs.from || '').split('/')[0];
    return (
      from === jane.jid && stanza.getChildText('thread') === threadId && Boolean(stanza.getChildText('body')?.trim())
    );
  }, 10 * 60_000);
  await client.sendChat(
    jane.jid,
    `Use agents.discover_endpoints and agents.call_tool to ask Mike to return exactly MIKE_REMOTE_OK. ` +
      `Wait for his remote tool result, then reply exactly ${finalMarker}.`,
    undefined,
    threadId,
  );
  const finalReply = (await pending).getChildText('body')?.trim() ?? '';

  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  try {
    const session = db
      .prepare(`SELECT id FROM sessions WHERE agent_group_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(mike.agentGroupId) as { id: string } | undefined;
    assert.ok(session, 'Mike session was not created');

    const inbound = new Database(path.join(DATA_DIR, 'v2-sessions', mike.agentGroupId, session.id, 'inbound.db'), {
      readonly: true,
    });
    try {
      const remoteRequest = inbound
        .prepare(`SELECT id FROM messages_in WHERE content LIKE ? ORDER BY seq DESC LIMIT 1`)
        .get('%MIKE_REMOTE_OK%');
      assert.ok(remoteRequest, "Mike did not receive Jane's remote tool request");
    } finally {
      inbound.close();
    }
    const task = db
      .prepare(
        `SELECT state, result_json FROM xmpp_agent_tasks
         WHERE caller_jid = ? AND target_jid = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jane.jid, mike.jid) as { state: string; result_json: string | null } | undefined;
    assert.equal(task?.state, 'completed', 'Mike did not complete Jane’s durable remote task');
    const result = JSON.parse(task?.result_json ?? 'null') as { structuredContent?: { response?: string } } | null;
    assert.equal(
      result?.structuredContent?.response,
      'MIKE_REMOTE_OK',
      'Mike’s persisted remote result did not contain the expected marker',
    );
  } finally {
    db.close();
  }
  assert.ok(finalReply.includes(finalMarker), `Jane did not return the persisted remote tool result: ${finalReply}`);
  log(`verified Jane → Mike → Jane remote tool round-trip: ${finalReply}`);
}

async function verifyMikeDirectToRequester(
  client: XmppSession,
  jane: ProvisionedAgent,
  mike: ProvisionedAgent,
): Promise<void> {
  const marker = 'MIKE_DIRECT_OK';
  const threadId = 'demo-mike-direct-to-requester';
  const directReply = client.waitForStanza((stanza) => {
    if (!stanza.is('message')) return false;
    const from = String(stanza.attrs.from || '').split('/')[0];
    return from === mike.jid && stanza.getChildText('body')?.trim() === marker;
  }, 10 * 60_000);

  await client.sendChat(
    jane.jid,
    `Ask Mike to send me exactly ${marker} directly. Use agents.call_tool with conversation.respond and delivery=requester. ` +
      'After Mike delivers it, confirm briefly without repeating his text.',
    undefined,
    threadId,
  );
  await directReply;

  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  try {
    const delivery = db
      .prepare(
        `SELECT t.state, d.delivered_at
         FROM xmpp_agent_tasks t
         JOIN xmpp_agent_task_deliveries d ON d.task_id = t.task_id
         WHERE t.caller_jid = ? AND t.target_jid = ?
         ORDER BY t.created_at DESC LIMIT 1`,
      )
      .get(jane.jid, mike.jid) as { state: string; delivered_at: string | null } | undefined;
    assert.equal(delivery?.state, 'completed', 'Mike did not complete the requester-delivery task');
    assert.ok(delivery?.delivered_at, 'Mike’s direct requester delivery was not durably acknowledged');
  } finally {
    db.close();
  }
  log(`verified human → Jane → Mike → human direct delivery: ${marker}`);
}

async function verifyMikeLocaltime(client: XmppSession, jane: ProvisionedAgent, mike: ProvisionedAgent): Promise<void> {
  const threadId = 'demo-mike-localtime';
  const pending = client.waitForStanza((stanza) => {
    if (!stanza.is('message')) return false;
    const from = String(stanza.attrs.from || '').split('/')[0];
    return (
      from === jane.jid && stanza.getChildText('thread') === threadId && Boolean(stanza.getChildText('body')?.trim())
    );
  }, 10 * 60_000);

  await client.sendChat(
    jane.jid,
    'Use Mike’s projected localtime tool directly with timezone Asia/Tokyo; do not use conversation.respond. ' +
      'Wait for the result, then reply with LOCALTIME_RESULT followed by the exact localTime value.',
    undefined,
    threadId,
  );
  const reply = (await pending).getChildText('body')?.trim() ?? '';

  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  try {
    const task = db
      .prepare(
        `SELECT state, result_json FROM xmpp_agent_tasks
         WHERE caller_jid = ? AND target_jid = ? AND tool_name = 'localtime'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(jane.jid, mike.jid) as { state: string; result_json: string | null } | undefined;
    assert.equal(task?.state, 'completed', 'Mike did not complete the localtime task');
    const result = JSON.parse(task?.result_json ?? 'null') as {
      structuredContent?: { timezone?: string; localTime?: string };
    } | null;
    assert.equal(result?.structuredContent?.timezone, 'Asia/Tokyo');
    const localTime = result?.structuredContent?.localTime ?? '';
    assert.match(localTime, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S+ \([+-]\d{4}\)$/);
    assert.ok(reply.includes(localTime), `Jane did not relay Mike’s exact localtime result: ${reply}`);
    log(`verified human → Jane → Mike localtime(Asia/Tokyo): ${localTime}`);
  } finally {
    db.close();
  }
}

async function verifyJaneInteractiveBreak(client: XmppSession, jane: ProvisionedAgent): Promise<void> {
  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  const manifest = db
    .prepare(
      `SELECT m.manifest_hash, m.version
       FROM xmpp_agent_endpoints e
       JOIN xmpp_agent_manifests m ON m.jid = e.jid AND m.version = e.active_version
       WHERE e.jid = ?`,
    )
    .get(jane.jid) as { manifest_hash: string; version: string } | undefined;
  db.close();
  assert.ok(manifest, 'Jane’s active manifest was not found');

  const iqId = `invoke-${randomUUID()}`;
  const requestId = `request-${randomUUID()}`;
  const inputRequired = client.waitForStanza((stanza) => {
    const event = parseTaskEvent(stanza);
    return event?.type === 'input_required' && event.from === jane.jid;
  }, 10 * 60_000);
  const accepted = client.waitForStanza(
    (stanza) => stanza.is('iq') && stanza.attrs.id === iqId && stanza.attrs.type === 'result',
    30_000,
  );
  await client.send(
    xml(
      'iq',
      { type: 'set', id: iqId, to: jane.jid },
      xml(
        'invoke',
        {
          xmlns: AGENT_TASK_NS,
          'request-id': requestId,
          tool: 'choose_break',
          'api-version': manifest.version,
        },
        xml('manifest-hash', {}, buildHash(manifest.manifest_hash)),
        xml('arguments', { 'media-type': JSON_MEDIA_TYPE }, '{}'),
      ),
    ),
  );
  const acceptedElement = (await accepted).getChild('accepted', AGENT_TASK_NS);
  assert.ok(acceptedElement, 'Jane did not accept the human’s choose_break invocation');
  const taskId = String(acceptedElement.attrs['task-id']);

  const inputEvent = parseTaskEvent(await inputRequired);
  assert.equal(inputEvent?.taskId, taskId);
  assert.equal(inputEvent?.payload.question, 'Choose one: stretch, walk, or breathe.');
  assert.deepEqual(inputEvent?.payload.inputSchema, {
    type: 'string',
    enum: ['stretch', 'walk', 'breathe'],
  });
  const inputRequestId = String(inputEvent?.payload.requestId);

  const provideId = `input-${randomUUID()}`;
  const inputAccepted = client.waitForStanza(
    (stanza) => stanza.is('iq') && stanza.attrs.id === provideId && stanza.attrs.type === 'result',
    30_000,
  );
  const completed = client.waitForStanza((stanza) => {
    const event = parseTaskEvent(stanza);
    return event?.taskId === taskId && event.type === 'completed';
  }, 10 * 60_000);
  await client.send(
    xml(
      'iq',
      { type: 'set', id: provideId, to: jane.jid },
      xml(
        'provide-input',
        {
          xmlns: AGENT_TASK_NS,
          'task-id': taskId,
          'request-id': inputRequestId,
          'expected-revision': String(inputEvent?.revision),
        },
        xml('input', { 'media-type': JSON_MEDIA_TYPE }, JSON.stringify('walk')),
      ),
    ),
  );
  await inputAccepted;
  const completedEvent = parseTaskEvent(await completed);
  assert.deepEqual((completedEvent?.payload.result as { structuredContent?: unknown })?.structuredContent, {
    choice: 'walk',
    guidance: 'Take a five-minute walk and notice three things around you.',
  });

  const verificationDb = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  try {
    const task = verificationDb
      .prepare(
        `SELECT t.task_id, t.state, t.result_json, i.answered_json
         FROM xmpp_agent_tasks t
         LEFT JOIN xmpp_agent_pending_inputs i ON i.task_id = t.task_id
         WHERE t.task_id = ?`,
      )
      .get(taskId) as
      | { task_id: string; state: string; result_json: string | null; answered_json: string | null }
      | undefined;
    assert.equal(task?.state, 'completed', 'Jane did not complete the interactive choose_break task');
    assert.equal(JSON.parse(task?.answered_json ?? 'null'), 'walk');
    const result = JSON.parse(task?.result_json ?? 'null') as {
      structuredContent?: { choice?: string; guidance?: string };
    } | null;
    assert.deepEqual(result?.structuredContent, {
      choice: 'walk',
      guidance: 'Take a five-minute walk and notice three things around you.',
    });
    log('verified human → Jane choose_break: requested options, accepted walk, and completed the task');
  } finally {
    verificationDb.close();
  }
}

function verifyProvisionedRuntimeConfig(): void {
  const db = new Database(path.join(DATA_DIR, 'v2.db'), { readonly: true });
  try {
    for (const agent of provisioned) {
      const config = db
        .prepare('SELECT provider, model FROM container_configs WHERE agent_group_id = ?')
        .get(agent.agentGroupId) as { provider: string | null; model: string | null } | undefined;
      assert.deepEqual(config, { provider: 'opencode', model: CONTAINER_MODEL });
    }
  } finally {
    db.close();
  }
}

async function subscribeToAgent(client: XmppSession, agent: ProvisionedAgent): Promise<void> {
  const accepted = client
    .waitForStanza(
      (stanza) =>
        stanza.is('presence') &&
        stanza.attrs.type === 'subscribed' &&
        String(stanza.attrs.from || '').split('/')[0] === agent.jid,
      5_000,
    )
    .then(
      () => true,
      () => false,
    );
  const available = client.waitForStanza(
    (stanza) =>
      stanza.is('presence') &&
      !stanza.attrs.type &&
      String(stanza.attrs.from || '') === virtualAgentPresenceJid({ jid: agent.jid, name: agent.name }),
  );
  await client.subscribe(agent.jid);
  await client.probe(agent.jid);
  const [newlyAccepted] = await Promise.all([accepted, available]);
  log(
    `${agent.name} roster ${newlyAccepted ? 'subscription accepted' : 'subscription reused'} and presence is available`,
  );
}

async function deleteProvisionedAgents(): Promise<void> {
  for (const agent of provisioned.reverse()) {
    await fetch(`${ORCHESTRATOR_URL}/v1/agents/${agent.orchestratorId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ORCHESTRATOR_SECRET}` },
    }).catch(() => undefined);
  }
}

function printConnectionInfo(config: E2eStackConfig): void {
  console.log('\nXMPP two-agent demo is ready\n');
  console.log('Human account:');
  console.log(`  JID:      john@${config.xmppDomain}`);
  console.log('  Password: secret');
  console.log('  Host:     127.0.0.1');
  console.log(`  Port:     ${config.xmppPort}`);
  console.log('\nAgents:');
  for (const agent of provisioned) console.log(`  ${agent.name.padEnd(8)} ${agent.jid}`);
  console.log(
    `\nModel: ${OPENAI_COMPATIBLE_MODEL} via OpenCode and ${OPENAI_COMPATIBLE_PROVIDER_NAME} at ${OPENAI_COMPATIBLE_BASE_URL}`,
  );
  console.log('Press Ctrl+C to stop and clean up. Set KEEP_DEMO=1 to retain the running stack.\n');
}

async function cleanup(): Promise<void> {
  cleanupPromise ??= (async () => {
    if (process.env.KEEP_DEMO === '1') return;
    await stopDemoContainers();
    await makeDemoRootRemovable();
    await deleteProvisionedAgents();
    await stopChild(orchestratorProcess);
    await stopChild(hostProcess);
    fs.rmSync(DEMO_PID_FILE, { force: true });
    if (openfireStarted) await stopOpenfireOnly();
    await stopChild(modelServerProcess);
    fs.rmSync(DEMO_ROOT, { recursive: true, force: true });
  })();
  await cleanupPromise;
}

async function main(): Promise<void> {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      cleanup().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    });
  }
  log(`using Node ${process.version}`);
  assert.ok(listProviderContainerConfigNames().includes('opencode'), 'OpenCode provider is not installed');
  if (process.env.KEEP_DEMO === '1') process.env.KEEP_E2E = '1';

  // KEEP_DEMO retains the running stack on shutdown, but a new invocation
  // must always start from a fresh central DB. Reusing it would attempt to
  // provision Jane and Mike over their existing unique XMPP identities.
  await stopRecordedDemoProcesses();
  await stopDemoContainers();
  await makeDemoRootRemovable();
  fs.rmSync(DEMO_ROOT, { recursive: true, force: true });

  await ensureOpenAiCompatibleServer();
  const oneCliUrl = await ensureOneCli();

  fs.mkdirSync(GROUPS_DIR, { recursive: true });
  stampUpgradeState();

  const config = await startOpenfireOnly();
  openfireStarted = true;
  const sharedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NANOCLAW_DATA_DIR: DATA_DIR,
    NANOCLAW_GROUPS_DIR: GROUPS_DIR,
    NANOCLAW_INSTALL_SLUG: 'xmpp-demo',
    CONTAINER_IMAGE: process.env.CONTAINER_IMAGE || getDefaultContainerImage(REPO_ROOT),
    ONECLI_URL: oneCliUrl,
    ORCHESTRATOR_API_SECRET: ORCHESTRATOR_SECRET,
    ORCHESTRATOR_PORT: String(ORCHESTRATOR_PORT),
    ORCHESTRATOR_SKIP_OPENFIRE: '1',
    OPENFIRE_URL: config.openfireUrl,
    OPENFIRE_REST_SECRET: process.env.OPENFIRE_REST_SECRET || 'e2e-rest-secret',
    XMPP_COMPONENT_JID: COMPONENT_JID,
    XMPP_AGENT_DOMAIN: COMPONENT_JID,
    XMPP_COMPONENT_SERVICE: `xmpp://127.0.0.1:${config.componentPort}`,
    XMPP_COMPONENT_SECRET: 'component-secret',
    XMPP_DEFAULT_AGENT_JID: `assistant@${COMPONENT_JID}`,
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
  };

  hostProcess = spawnLogged('host', process.execPath, [TSX, 'src/index.ts'], sharedEnv);
  recordDemoProcesses();
  await waitForPath(path.join(DATA_DIR, 'ncl.sock'));
  registerDemoHuman();
  orchestratorProcess = spawnLogged(
    'orchestrator',
    process.execPath,
    [TSX, 'src/modules/xmpp-agent-gateway/orchestrator-server.ts'],
    sharedEnv,
  );
  recordDemoProcesses();
  await waitForHealth(ORCHESTRATOR_URL);

  for (const spec of AGENTS) {
    const agent = await provisionAgent(spec);
    provisioned.push(agent);
    log(`provisioned ${agent.name} as ${agent.jid}`);
  }
  verifyProvisionedRuntimeConfig();

  const human = new XmppSession({
    service: config.xmppService,
    domain: config.xmppDomain,
    username: 'john',
    password: 'secret',
  });
  await human.start();
  try {
    for (const agent of provisioned) {
      await subscribeToAgent(human, agent);
      log(`smoke testing ${agent.jid}`);
      const reply = await waitForAgentReply(human, agent);
      log(`${agent.name} replied: ${reply}`);
    }
    if (process.env.DEMO_VERIFY_AGENT_ROUNDTRIP === '0') {
      log('skipping the optional multi-agent round-trip checks');
    } else {
      await verifyMikeLocaltime(human, provisioned[0], provisioned[1]);
      await verifyJaneInteractiveBreak(human, provisioned[0]);
      if (process.env.DEMO_VERIFY_LEGACY_ROUNDTRIPS === '0') {
        log('skipping legacy marker round-trips after the requested E2E checks');
      } else {
        await verifyJaneMikeJane(human, provisioned[0], provisioned[1]);
        await verifyMikeDirectToRequester(human, provisioned[0], provisioned[1]);
      }
    }
  } finally {
    await human.stop().catch(() => undefined);
  }

  printConnectionInfo(config);
  if (process.env.DEMO_SMOKE_ONLY === '1') return;
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
}

main()
  .catch((error) => {
    console.error('[demo] failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(cleanup);
