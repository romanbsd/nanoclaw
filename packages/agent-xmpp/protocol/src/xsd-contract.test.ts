import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';
import { validateXML, type XMLFileInfo } from 'xmllint-wasm';

const API_NAMESPACE = 'urn:xmpp:agent-api:0';
const TASK_NAMESPACE = 'urn:xmpp:agent-task:0';
const ID = 'abcdefghijklmnopqrstuv';
const HASH = "<hash xmlns='urn:xmpp:hashes:2' algo='sha-256'>YWJj</hash>";

const apiSchema = await schemaFile('agent-api.xsd');
const taskSchema = await schemaFile('agent-task.xsd');

describe('normative Agent API XML Schema artifact', () => {
  it('accepts a fixture for every declared top-level element', async () => {
    const fixtures = [
      api('register', "<manifest media-type='application/json'>{}</manifest>"),
      api('registered', HASH, "jid='agent@example.test' version='v1'"),
      api('activate', HASH, "jid='agent@example.test' version='v1'"),
      api('active', '', "jid='agent@example.test' version='v1'"),
      api('deactivate', '', "jid='agent@example.test'"),
      api('deactivated', '', "jid='agent@example.test'"),
      api('registration-status', '', "jid='agent@example.test'"),
      api('remove-endpoint', '', "jid='agent@example.test'"),
      api('remove-version', '', "jid='agent@example.test' version='v1'"),
      api('removed', '', "jid='agent@example.test' version='v1'"),
      api(
        'registration',
        `<version id='v1' active='true' removable='false'>${HASH}</version>`,
        "jid='agent@example.test'",
      ),
      api('manifest-request', '', "version='v1'"),
      api('manifest', `${HASH}<json>{}</json>`, "version='v1' media-type='application/json'"),
      api('schema-request', HASH, "tool='weather' version='v1' direction='input'"),
      api(
        'schema',
        `<manifest-hash>${HASH}</manifest-hash><schema-hash>${HASH}</schema-hash><json>{}</json>`,
        "tool='weather' version='v1' direction='output' media-type='application/schema+json'",
      ),
    ];
    await expectValid(apiSchema, fixtures);
  });

  it.each([
    ['missing required endpoint JID', api('active', '', "version='v1'")],
    ['invalid version grammar', api('remove-version', '', "jid='agent@example.test' version='v/1'")],
    ['wrong fixed media type', api('register', "<manifest media-type='text/plain'>{}</manifest>")],
    [
      'wrong schema response child order',
      api(
        'schema',
        `<json>{}</json><manifest-hash>${HASH}</manifest-hash><schema-hash>${HASH}</schema-hash>`,
        "tool='weather' version='v1' direction='input' media-type='application/schema+json'",
      ),
    ],
    ['unexpected attribute', api('manifest-request', '', "version='v1' extra='true'")],
  ])('rejects %s', async (_label, fixture) => {
    await expectInvalid(apiSchema, fixture);
  });
});

describe('normative Agent Task XML Schema artifact', () => {
  it('accepts a fixture for every declared top-level element', async () => {
    const fixtures = [
      task(
        'invoke',
        `<manifest-hash>${HASH}</manifest-hash><arguments media-type='application/json'>{}</arguments><deadline>2026-07-30T12:00:00Z</deadline>`,
        `request-id='${ID}' tool='weather' api-version='v1'`,
      ),
      task(
        'accepted',
        '',
        `request-id='${ID}' task-id='${ID}' revision='0' created='2026-07-30T12:00:00Z' retain-until='2026-07-31T12:00:00Z'`,
      ),
      task(
        'provide-input',
        "<input media-type='application/json'>true</input>",
        `task-id='${ID}' request-id='${ID}' expected-revision='1'`,
      ),
      task('input-accepted', '', `task-id='${ID}' revision='2'`),
      task('cancel', '<reason>operator request</reason>', `task-id='${ID}' expected-revision='2'`),
      task('cancel-accepted', '', `task-id='${ID}' revision='3'`),
      task('event', '{"percent":50}', `task-id='${ID}' event-id='${ID}' revision='2' type='progress'`),
      task('task-state-request', '', `task-id='${ID}'`),
      task(
        'task-state',
        `<manifest-hash>${HASH}</manifest-hash><pending-input media-type='application/json'>{}</pending-input>`,
        `task-id='${ID}' endpoint='agent@example.test' state='input_required' revision='2' api-version='v1' created='2026-07-30T12:00:00Z' updated='2026-07-30T12:01:00Z' retain-until='2026-07-31T12:00:00Z' result-available='false'`,
      ),
      task('task-result-request', '', `task-id='${ID}'`),
      task(
        'task-result',
        '{"content":[]}',
        `task-id='${ID}' state='completed' revision='3' media-type='application/json'`,
      ),
    ];
    await expectValid(taskSchema, fixtures);
  });

  it.each([
    ['short identifier', task('task-state-request', '', "task-id='short'")],
    [
      'wrong invocation child order',
      task(
        'invoke',
        `<arguments media-type='application/json'>{}</arguments><manifest-hash>${HASH}</manifest-hash>`,
        `request-id='${ID}' tool='weather' api-version='v1'`,
      ),
    ],
    [
      'wrong fixed media type',
      task(
        'provide-input',
        "<input media-type='text/plain'>true</input>",
        `task-id='${ID}' request-id='${ID}' expected-revision='1'`,
      ),
    ],
    [
      'unknown lifecycle event type',
      task('event', '{}', `task-id='${ID}' event-id='${ID}' revision='2' type='unknown'`),
    ],
    ['negative revision', task('input-accepted', '', `task-id='${ID}' revision='-1'`)],
    [
      'non-terminal result state',
      task('task-result', '{}', `task-id='${ID}' state='running' revision='3' media-type='application/json'`),
    ],
  ])('rejects %s', async (_label, fixture) => {
    await expectInvalid(taskSchema, fixture);
  });
});

function api(name: string, content: string, attributes = ''): string {
  return element(API_NAMESPACE, name, content, attributes);
}

function task(name: string, content: string, attributes = ''): string {
  return element(TASK_NAMESPACE, name, content, attributes);
}

function element(namespace: string, name: string, content: string, attributes: string): string {
  return `<${name} xmlns='${namespace}'${attributes ? ` ${attributes}` : ''}>${content}</${name}>`;
}

async function schemaFile(name: string): Promise<XMLFileInfo> {
  return {
    fileName: name,
    contents: await readFile(new URL(`../schema/${name}`, import.meta.url), 'utf8'),
  };
}

async function expectValid(schema: XMLFileInfo, fixtures: string[]): Promise<void> {
  const result = await validateXML({
    schema,
    xml: fixtures.map((contents, index) => ({ fileName: `valid-${index}.xml`, contents })),
  });
  expect(result.errors, result.rawOutput).toEqual([]);
  expect(result.valid).toBe(true);
}

async function expectInvalid(schema: XMLFileInfo, contents: string): Promise<void> {
  const result = await validateXML({
    schema,
    xml: { fileName: 'invalid.xml', contents },
  });
  expect(result.valid).toBe(false);
  expect(result.errors.length).toBeGreaterThan(0);
}
