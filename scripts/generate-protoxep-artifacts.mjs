import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const sourcePath = resolve(root, 'docs/protoxep-xmpp-agent-gateway.xml');
const outputDir = resolve(root, 'packages/agent-xmpp/protocol/schema');
const check = process.argv.includes('--check');
const source = await readFile(sourcePath, 'utf8');

const manifestSchema = `${JSON.stringify(JSON.parse(extractCdata('Normative agent manifest JSON Schema')), null, 2)}\n`;
const eventSchema = `${JSON.stringify(
  JSON.parse(extractCdata('Normative task event payload JSON Schema')),
  null,
  2,
)}\n`;
const artifacts = new Map([
  [resolve(outputDir, 'manifest.schema.json'), manifestSchema],
  [resolve(outputDir, 'event.schema.json'), eventSchema],
  [resolve(outputDir, 'agent-api.xsd'), `${extractCdata('Schema for urn:xmpp:agent-api:0').trim()}\n`],
  [resolve(outputDir, 'agent-task.xsd'), `${extractCdata('Schema for urn:xmpp:agent-task:0').trim()}\n`],
  [resolve(root, 'src/modules/xmpp-agent-gateway/manifest.schema.json'), manifestSchema],
  [resolve(root, 'src/modules/xmpp-agent-gateway/event.schema.json'), eventSchema],
]);

const namespaces = [
  'urn:xmpp:agent-directory:0',
  'urn:xmpp:agent-api:0',
  'urn:xmpp:agent-tools:0',
  'urn:xmpp:agent-tool:0',
  'urn:xmpp:agent-endpoint:0',
  'urn:xmpp:agent-endpoint-info:0',
  'urn:xmpp:agent-tool-info:0',
  'urn:xmpp:agent-task:0',
];
for (const namespace of namespaces) {
  if (!source.includes(namespace)) throw new Error(`ProtoXEP does not define ${namespace}`);
}
if (source.includes('urn:solstice:')) throw new Error('ProtoXEP contains a private Solstice namespace');
artifacts.set(resolve(outputDir, 'namespaces.json'), `${JSON.stringify(namespaces, null, 2)}\n`);

const namespaceSource = await readFile(resolve(root, 'packages/agent-xmpp/protocol/src/namespaces.ts'), 'utf8');
for (const namespace of namespaces) {
  if (!namespaceSource.includes(`'${namespace}'`)) {
    throw new Error(`Protocol constants are missing ${namespace}`);
  }
}

const examples = [...source.matchAll(/<example\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/example>/g)].map(
  (match) => match[1],
);
if (examples.length === 0) throw new Error('ProtoXEP has no examples');
for (const required of ['urn:xmpp:agent-api:0', 'urn:xmpp:agent-task:0']) {
  if (!examples.some((example) => example.includes(required))) {
    throw new Error(`ProtoXEP examples do not exercise ${required}`);
  }
}

await mkdir(outputDir, { recursive: true });
for (const [path, content] of artifacts) {
  await mkdir(resolve(path, '..'), { recursive: true });
  if (check) {
    const existing = await readFile(path, 'utf8').catch(() => '');
    if (existing !== content) throw new Error(`${path.slice(root.length + 1)} is stale; run pnpm generate:protoxep`);
  } else {
    await writeFile(path, content, 'utf8');
  }
}

console.log(`${check ? 'Checked' : 'Generated'} ${artifacts.size} ProtoXEP contract artifacts`);

function extractCdata(caption) {
  const escaped = caption.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<code caption='${escaped}'><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/code>`).exec(source);
  if (!match) throw new Error(`Missing ProtoXEP artifact: ${caption}`);
  return match[1].trim();
}
