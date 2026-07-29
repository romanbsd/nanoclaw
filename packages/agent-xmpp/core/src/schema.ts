import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import {
  type AgentApiManifest,
  type JsonSchema,
  type RegisteredTool,
  assertUnicodeScalarString,
  isApiVersion,
  isToolName,
  parseStrictJson,
  XMPP_TOOL_EXTENSION_KEY,
} from '@agent-xmpp/protocol';
import EVENT_SCHEMA_DOCUMENT from './event.schema.json' with { type: 'json' };
import MANIFEST_SCHEMA_DOCUMENT from './manifest.schema.json' with { type: 'json' };

export const MANIFEST_MAX_BYTES = 1_048_576;
export const SCHEMA_MAX_BYTES = 262_144;

const MANIFEST_SCHEMA = MANIFEST_SCHEMA_DOCUMENT as JsonSchema;
const EVENT_SCHEMA = EVENT_SCHEMA_DOCUMENT as JsonSchema;

const ajv = new Ajv2020({
  strict: true,
  allErrors: true,
  validateSchema: true,
  unicodeRegExp: true,
  ownProperties: true,
});
ajv.addFormat('uri', {
  type: 'string',
  validate(value: string): boolean {
    try {
      return new URL(value).protocol.length > 1;
    } catch {
      return false;
    }
  },
});
ajv.addFormat('date-time', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
const manifestValidator = ajv.compile(MANIFEST_SCHEMA);
const validatorCache = new Map<string, ValidateFunction>();
const SCHEMA_WORKER_COUNT = 2;
const DEFAULT_SCHEMA_TIMEOUT_MS = 500;

interface WorkerRequest {
  id: number;
  schemaHash: string;
  schema: JsonSchema;
  value: unknown;
}

interface WorkerResponse {
  id: number;
  errors?: string[];
  failure?: string;
}

interface PendingValidation {
  request: WorkerRequest;
  timeoutMs: number;
  resolve: (errors: string[]) => void;
  reject: (error: Error) => void;
}

interface SchemaWorkerSlot {
  worker: Worker;
  pending?: PendingValidation;
  timer?: ReturnType<typeof setTimeout>;
}

let nextValidationId = 1;
const validationQueue: PendingValidation[] = [];
const schemaWorkers: SchemaWorkerSlot[] = [];

/** RFC 8785 JSON Canonicalization Scheme serialization. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    assertUnicodeScalarString(value);
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite JSON number');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${canonicalJson(key)}:${canonicalJson(object[key])}`)
      .join(',')}}`;
  }
  throw new Error(`unsupported JSON value: ${typeof value}`);
}

/** XEP-0300 SHA-256 value: standard padded Base64, without an algorithm prefix. */
export function digestJson(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('base64');
}

export function parseManifestJson(text: string): AgentApiManifest {
  return validateManifest(parseStrictJson(text, { maxBytes: MANIFEST_MAX_BYTES }));
}

export function validateManifest(value: unknown): AgentApiManifest {
  const canonical = canonicalJson(value);
  if (Buffer.byteLength(canonical, 'utf8') > MANIFEST_MAX_BYTES) throw new Error('manifest exceeds 1 MiB');
  if (!manifestValidator(value)) throw new Error(`invalid manifest: ${formatErrors(manifestValidator.errors)}`);
  const manifest = value as AgentApiManifest;
  if (!manifest.agent.jid.includes('@') || manifest.agent.jid.includes('/')) {
    throw new Error('agent.jid must be a bare JID');
  }
  if (!isApiVersion(manifest.agent.version)) throw new Error('agent.version must be a valid API version');
  const names = new Set<string>();
  for (const tool of manifest.tools) {
    assertUnicodeScalarString(tool.name);
    if (!isToolName(tool.name)) throw new Error('invalid XML tool name');
    if (names.has(tool.name)) throw new Error(`duplicate tool: ${tool.name}`);
    names.add(tool.name);
    preflightSchema(tool.inputSchema, `tool ${tool.name} inputSchema`);
    if (tool.outputSchema) preflightSchema(tool.outputSchema, `tool ${tool.name} outputSchema`);
    const extension = tool[XMPP_TOOL_EXTENSION_KEY] as Record<string, unknown> | undefined;
    const defaultTimeout = extension?.defaultTimeoutSeconds;
    const maximumTimeout = extension?.maximumTimeoutSeconds;
    if (typeof defaultTimeout === 'number' && typeof maximumTimeout === 'number' && defaultTimeout > maximumTimeout) {
      throw new Error(`tool ${tool.name} default timeout exceeds maximum timeout`);
    }
  }
  return manifest;
}

export function registeredTools(manifest: AgentApiManifest): RegisteredTool[] {
  return manifest.tools.map((tool) => ({
    ...tool,
    inputSchemaHash: digestJson(tool.inputSchema),
    outputSchemaHash: tool.outputSchema ? digestJson(tool.outputSchema) : undefined,
    xmpp: tool[XMPP_TOOL_EXTENSION_KEY] as RegisteredTool['xmpp'],
  }));
}

export function validateJson(schema: JsonSchema, value: unknown): string[] {
  preflightSchema(schema, 'schema');
  const hash = digestJson(schema);
  let validate = validatorCache.get(hash);
  if (!validate) {
    const compiled = ajv.compile(schema);
    validatorCache.set(hash, compiled);
    validate = compiled;
  }
  return validate(value) ? [] : (validate.errors ?? []).map(formatError);
}

/**
 * Evaluate caller-controlled schemas away from the host event loop. Workers are
 * bounded and replaced after a timeout; each worker caches validators by the
 * canonical schema hash.
 */
export function validateJsonBounded(
  schema: JsonSchema,
  value: unknown,
  timeoutMs = DEFAULT_SCHEMA_TIMEOUT_MS,
): Promise<string[]> {
  preflightSchema(schema, 'schema');
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new Error('schema timeout must be a positive integer'));
  }
  return new Promise<string[]>((resolve, reject) => {
    validationQueue.push({
      request: { id: nextValidationId++, schemaHash: digestJson(schema), schema, value },
      timeoutMs,
      resolve,
      reject,
    });
    ensureSchemaWorkers();
    dispatchValidationQueue();
  });
}

export function validateTaskEventPayload(
  type: 'status' | 'progress' | 'input_required' | 'completed' | 'failed' | 'cancelled',
  payload: unknown,
): Promise<string[]> {
  const schema: JsonSchema = { ...EVENT_SCHEMA, $ref: `#/$defs/${type}` };
  delete schema.$id;
  return validateJsonBounded(schema, payload);
}

export async function closeSchemaWorkers(): Promise<void> {
  const workers = schemaWorkers.splice(0);
  for (const slot of workers) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.pending?.reject(new Error('schema validator worker closed'));
    await slot.worker.terminate();
  }
  while (validationQueue.length) validationQueue.shift()!.reject(new Error('schema validator worker closed'));
}

function ensureSchemaWorkers(): void {
  while (schemaWorkers.length < SCHEMA_WORKER_COUNT) schemaWorkers.push(createSchemaWorker());
}

function createSchemaWorker(): SchemaWorkerSlot {
  const sourceMode = import.meta.url.endsWith('.ts');
  const worker = new Worker(new URL(sourceMode ? './schema-worker.ts' : './schema-worker.js', import.meta.url), {
    execArgv: sourceMode ? ['--import', 'tsx'] : undefined,
  });
  worker.unref();
  const slot: SchemaWorkerSlot = { worker };
  worker.on('message', (response: WorkerResponse) => settleWorker(slot, response));
  worker.on('error', (error) => replaceWorker(slot, error));
  worker.on('exit', (code) => {
    if (schemaWorkers.includes(slot) && code !== 0) {
      replaceWorker(slot, new Error(`schema validator worker exited with code ${code}`));
    }
  });
  return slot;
}

function dispatchValidationQueue(): void {
  for (const slot of schemaWorkers) {
    if (slot.pending) continue;
    const pending = validationQueue.shift();
    if (!pending) return;
    slot.pending = pending;
    slot.timer = setTimeout(() => {
      replaceWorker(slot, new Error(`schema validation timed out after ${pending.timeoutMs}ms`));
    }, pending.timeoutMs);
    slot.timer.unref?.();
    slot.worker.postMessage(pending.request);
  }
}

function settleWorker(slot: SchemaWorkerSlot, response: WorkerResponse): void {
  const pending = slot.pending;
  if (!pending || pending.request.id !== response.id) return;
  if (slot.timer) clearTimeout(slot.timer);
  slot.timer = undefined;
  slot.pending = undefined;
  if (response.failure) pending.reject(new Error(`schema validation failed: ${response.failure}`));
  else pending.resolve(response.errors ?? []);
  dispatchValidationQueue();
}

function replaceWorker(slot: SchemaWorkerSlot, error: Error): void {
  const index = schemaWorkers.indexOf(slot);
  if (index < 0) return;
  if (slot.timer) clearTimeout(slot.timer);
  slot.pending?.reject(error);
  slot.pending = undefined;
  void slot.worker.terminate();
  schemaWorkers[index] = createSchemaWorker();
  dispatchValidationQueue();
}

export function preflightSchema(schema: JsonSchema, label: string): void {
  const encoded = canonicalJson(schema);
  if (Buffer.byteLength(encoded, 'utf8') > SCHEMA_MAX_BYTES) throw new Error(`${label} exceeds 256 KiB`);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const object = value as Record<string, unknown>;
    for (const keyword of ['$ref', '$dynamicRef'] as const) {
      const reference = object[keyword];
      if (typeof reference === 'string' && !reference.startsWith('#')) {
        throw new Error(`${label} contains forbidden external ${keyword}`);
      }
    }
    if (object.$vocabulary && typeof object.$vocabulary === 'object') {
      for (const [vocabulary, required] of Object.entries(object.$vocabulary as Record<string, unknown>)) {
        if (required === true && !vocabulary.startsWith('https://json-schema.org/draft/2020-12/vocab/')) {
          throw new Error(`${label} requires unsupported vocabulary ${vocabulary}`);
        }
      }
    }
    Object.values(object).forEach(visit);
  };
  visit(schema);
  if (!ajv.validateSchema(schema)) throw new Error(`${label} is not a valid JSON Schema: ${formatErrors(ajv.errors)}`);
}

function formatError(error: ErrorObject): string {
  return `${error.instancePath || '$'} ${error.message ?? error.keyword}`;
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  return (errors ?? []).map(formatError).join('; ') || 'schema validation failed';
}
