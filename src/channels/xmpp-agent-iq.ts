import {
  GatewayError,
  SchemaResourceLimitError,
  XmppAgentGatewayService,
  type GatewayAuthorization,
  type GatewayPrincipal,
} from '@agent-xmpp/core';
import {
  DISCO_INFO_NS,
  DISCO_ITEMS_NS,
  SEARCH_NS,
  VCARD_TEMP_NS,
  ProtocolError,
  buildAcceptedResult,
  buildAgentDirectory,
  buildAgentInfo,
  buildAgentVcard,
  buildDirectoryInfo,
  buildGatewayInfo,
  buildManifestRegistrationResult,
  buildManifestResult,
  buildToolInfo,
  buildToolItems,
  buildPingResponse,
  buildSchemaResult,
  buildSearchFields,
  buildSearchResults,
  buildTaskResultResponse,
  buildTaskStateResponse,
  buildToolCollectionInfo,
  hiddenObjectError,
  isPingRequest,
  isOpaqueId,
  toolFromNode,
  parseHash,
  parseManifestRegistration,
  parseTaskInvocation,
  protocolErrorIq,
  toolsNode,
  toolsVersionFromNode,
  type Element,
  xml,
} from '@agent-xmpp/gateway';
import {
  DEFAULT_PROTOCOL_NAMESPACES,
  JSON_MEDIA_TYPE,
  JsonResourceLimitError,
  bareJid,
  isApiVersion,
  isNormalizedEndpointJid,
  parseStrictJson,
  terminalTaskStates,
  type AgentXmppNamespaces,
} from '@agent-xmpp/protocol';

import { XmppAgentGatewayStore } from '../modules/xmpp-agent-gateway/store.js';

export interface XmppAgentIqOptions {
  componentJid: string;
  policy: GatewayAuthorization;
  store: XmppAgentGatewayStore;
  service: XmppAgentGatewayService;
  protocolNamespaces?: AgentXmppNamespaces;
}

interface IqRouteContext {
  stanza: Element;
  to: string;
  principal: GatewayPrincipal;
  options: XmppAgentIqOptions;
  store: XmppAgentGatewayStore;
  service: XmppAgentGatewayService;
  namespaces: AgentXmppNamespaces;
}

export function createXmppAgentIqHandler(options: XmppAgentIqOptions): (stanza: Element) => Promise<Element | null> {
  const namespaces = options.protocolNamespaces ?? DEFAULT_PROTOCOL_NAMESPACES;
  const { store, service } = options;
  return async (stanza) => {
    try {
      enforceIqRateLimit(stanza, options, service, namespaces);
      return await routeIq(stanza, options, store, service, namespaces);
    } catch (error) {
      return protocolErrorIq(stanza, mapError(error));
    }
  };
}

function enforceIqRateLimit(
  stanza: Element,
  options: XmppAgentIqOptions,
  service: XmppAgentGatewayService,
  namespaces: AgentXmppNamespaces,
): void {
  if (stanza.name !== 'iq' || !['get', 'set'].includes(String(stanza.attrs.type))) return;
  const principal = options.policy.principal(String(stanza.attrs.from ?? ''));
  if (stanza.getChild('register', namespaces.api)) {
    service.enforceRateLimit('registration', principal.bareJid);
    return;
  }
  if (stanza.getChild('schema-request', namespaces.api)) {
    service.enforceRateLimit('schema', principal.bareJid);
    return;
  }
  if (stanza.getChild('query', SEARCH_NS)) {
    service.enforceRateLimit('search', principal.bareJid);
    return;
  }
  if (
    stanza.getChild('query', DISCO_INFO_NS) ||
    stanza.getChild('query', DISCO_ITEMS_NS) ||
    stanza.getChild('manifest-request', namespaces.api)
  ) {
    service.enforceRateLimit('discovery', principal.bareJid);
  }
}

async function routeIq(
  stanza: Element,
  options: XmppAgentIqOptions,
  store: XmppAgentGatewayStore,
  service: XmppAgentGatewayService,
  namespaces: AgentXmppNamespaces,
): Promise<Element | null> {
  if (stanza.name !== 'iq' || !['get', 'set'].includes(String(stanza.attrs.type))) return null;
  const from = String(stanza.attrs.from ?? '');
  const to = bareJid(String(stanza.attrs.to ?? ''));
  const principal = options.policy.principal(from);

  if (isPingRequest(stanza) && (to === options.componentJid || store.getAgent(to))) return buildPingResponse(stanza);

  const registration = parseWire('Malformed manifest registration', () =>
    parseManifestRegistration(stanza, namespaces),
  );
  if (registration) {
    if (to !== options.componentJid) throw hiddenObjectError();
    const self = options.policy.maySelfRegister(principal, registration.agent.jid);
    if (!self && !options.policy.mayAdmin(principal)) throw new ProtocolError('forbidden', 'Registration denied');
    const registered = store.registerManifest(registration, principal.tenantId);
    return buildManifestRegistrationResult(stanza, registered, namespaces);
  }

  const context = { stanza, to, principal, options, store, service, namespaces };
  return to === options.componentJid ? routeGatewayIq(context) : routeEndpointIq(context);
}

async function routeGatewayIq(context: IqRouteContext): Promise<Element | null> {
  const { stanza, principal, options, store, namespaces } = context;
  const admin = await handleAdmin(stanza, principal, options.policy, store, namespaces);
  if (admin) return admin;
  const info = stanza.getChild('query', DISCO_INFO_NS);
  const items = stanza.getChild('query', DISCO_ITEMS_NS);
  const search = stanza.getChild('query', SEARCH_NS);
  if (info?.attrs.node === namespaces.directory) return buildDirectoryInfo(stanza, options.componentJid);
  if (info && !info.attrs.node) return buildGatewayInfo(stanza, options.componentJid, namespaces);
  const visible = store
    .listAgents(principal.tenantId)
    .filter((agent) => options.policy.maySee(principal, agent.tenantId));
  if (items && (!items.attrs.node || items.attrs.node === namespaces.directory)) {
    return buildAgentDirectory(stanza, options.componentJid, visible, namespaces);
  }
  if (search && stanza.attrs.type === 'get') return buildSearchFields(stanza, options.componentJid);
  if (search && stanza.attrs.type === 'set') return buildSearchResults(stanza, options.componentJid, visible);
  return null;
}

async function routeEndpointIq(context: IqRouteContext): Promise<Element | null> {
  const { stanza, to, principal, options, store, namespaces } = context;

  // XEP-0054 public profile — before ProtoXEP maySee (local clients must get FN/avatar).
  const vcard = stanza.getChild('vCard', VCARD_TEMP_NS);
  if (vcard) {
    if (stanza.attrs.type === 'set') {
      throw new ProtocolError('forbidden', 'Agent vCards are read-only');
    }
    const profile = store.getAgent(to);
    if (!profile || !options.policy.mayReadPublicProfile(principal, profile.tenantId)) {
      throw hiddenObjectError();
    }
    return buildAgentVcard(stanza, profile);
  }

  // Task authorization is independent of endpoint metadata visibility. Invocation
  // consults mayInvoke; accepted-task actions bind to the immediate caller bare JID.
  const taskResponse = await routeTaskIq(context);
  if (taskResponse) return taskResponse;

  const info = stanza.getChild('query', DISCO_INFO_NS);
  const items = stanza.getChild('query', DISCO_ITEMS_NS);
  const collectionVersion =
    toolsVersionFromNode(String(info?.attrs.node ?? items?.attrs.node ?? ''), namespaces) ?? undefined;
  const requestedVersion =
    stanza.getChild('manifest-request', namespaces.api)?.attrs.version ??
    stanza.getChild('schema-request', namespaces.api)?.attrs.version ??
    collectionVersion;
  const agent = store.getAgent(
    to,
    requestedVersion ? String(requestedVersion) : undefined,
    requestedVersion !== undefined,
  );
  if (!agent || !options.policy.maySee(principal, agent.tenantId)) throw hiddenObjectError();

  if (info && !info.attrs.node) return buildAgentInfo(stanza, agent, namespaces);
  if (info?.attrs.node === namespaces.endpoint) throw hiddenObjectError();
  if (info?.attrs.node === toolsNode(agent.manifest.agent.version, namespaces)) {
    return buildToolCollectionInfo(stanza, agent, namespaces);
  }
  if (items?.attrs.node === toolsNode(agent.manifest.agent.version, namespaces)) {
    return buildToolItems(stanza, agent, namespaces);
  }
  if (info?.attrs.node) {
    const selected = toolFromNode(String(info.attrs.node), namespaces);
    if (selected) {
      const pinned = store.getAgent(to, selected.version, true);
      const tool = pinned?.tools.find((candidate) => candidate.name === selected.name);
      if (!pinned || !tool || !options.policy.maySee(principal, pinned.tenantId)) throw hiddenObjectError();
      return buildToolInfo(stanza, pinned, tool, namespaces);
    }
  }

  const manifestRequest = stanza.getChild('manifest-request', namespaces.api);
  if (manifestRequest) return buildManifestResult(stanza, agent, namespaces);

  const schemaRequest = stanza.getChild('schema-request', namespaces.api);
  if (schemaRequest) {
    if (
      parseWire('Malformed schema request', () => parseHash(schemaRequest, 'manifest-hash')).value !==
      agent.manifestHash
    )
      throw new ProtocolError('conflict', 'Manifest hash conflict');
    const tool = agent.tools.find((candidate) => candidate.name === schemaRequest.attrs.tool);
    const direction = String(schemaRequest.attrs.direction);
    if (!tool || (direction !== 'input' && direction !== 'output')) throw hiddenObjectError();
    return buildSchemaResult(stanza, agent, tool, direction, namespaces);
  }

  return null;
}

async function routeTaskIq(context: IqRouteContext): Promise<Element | null> {
  const { stanza, to, principal, service, namespaces } = context;
  const invocation = parseWire('Malformed task invocation', () => parseTaskInvocation(stanza, namespaces));
  if (invocation) {
    const task = await service.acceptInvocation(invocation, principal);
    return buildAcceptedResult(
      stanza,
      {
        requestId: task.requestId,
        taskId: task.taskId,
        revision: 0,
        created: task.createdAt,
        retainUntil: task.retainUntil,
      },
      task.targetJid,
      namespaces,
    );
  }

  const stateRequest = stanza.getChild('task-state-request', namespaces.task);
  const resultRequest = stanza.getChild('task-result-request', namespaces.task);
  if (stateRequest || resultRequest) {
    const taskId = String((stateRequest ?? resultRequest)!.attrs['task-id'] ?? '');
    if (!isOpaqueId(taskId)) throw new ProtocolError('bad-request', 'Invalid task ID');
    const task = service.authorizedTask(taskId, principal, to);
    if (!task) throw hiddenObjectError();
    if (resultRequest && !terminalTaskStates.has(task.state)) {
      throw new ProtocolError('unexpected-request', 'Task is not terminal');
    }
    return resultRequest
      ? buildTaskResultResponse(stanza, task, namespaces)
      : buildTaskStateResponse(stanza, task, namespaces);
  }

  const cancel = stanza.getChild('cancel', namespaces.task);
  if (cancel) {
    const reason = cancel.getChild('reason');
    const accepted = await service.cancelFromWire(
      String(cancel.attrs['task-id'] ?? ''),
      Number(cancel.attrs['expected-revision']),
      reason ? reason.getText() : undefined,
      principal,
      to,
    );
    return simpleResult(stanza, to, 'cancel-accepted', namespaces.task, {
      'task-id': accepted.taskId,
      revision: String(accepted.revision),
    });
  }

  const provide = stanza.getChild('provide-input', namespaces.task);
  if (provide) {
    const input = provide.getChild('input');
    if (!input || input.attrs['media-type'] !== JSON_MEDIA_TYPE) {
      throw new ProtocolError('bad-request', 'JSON input is required');
    }
    const task = await service.provideInputFromWire(
      String(provide.attrs['task-id'] ?? ''),
      String(provide.attrs['request-id'] ?? ''),
      Number(provide.attrs['expected-revision']),
      parseWire('Malformed task input', () => parseStrictJson(input.getText())),
      principal,
      to,
    );
    return simpleResult(stanza, to, 'input-accepted', namespaces.task, {
      'task-id': task.taskId,
      revision: String(task.revision),
    });
  }
  return null;
}

async function handleAdmin(
  stanza: Element,
  principal: ReturnType<GatewayAuthorization['principal']>,
  policy: GatewayAuthorization,
  store: XmppAgentGatewayStore,
  namespaces: AgentXmppNamespaces,
): Promise<Element | null> {
  const activate = stanza.getChild('activate', namespaces.api);
  const deactivate = stanza.getChild('deactivate', namespaces.api);
  const registrationStatus = stanza.getChild('registration-status', namespaces.api);
  const removeVersion = stanza.getChild('remove-version', namespaces.api);
  const removeEndpoint = stanza.getChild('remove-endpoint', namespaces.api);
  if (!activate && !deactivate && !registrationStatus && !removeVersion && !removeEndpoint) return null;
  if (!policy.mayAdmin(principal)) throw new ProtocolError('forbidden', 'Administrative access denied');
  if (activate) {
    const jid = endpointJid(activate);
    const version = String(activate.attrs.version ?? '');
    if (!isApiVersion(version)) throw new ProtocolError('bad-request', 'Malformed activation request');
    const agent = store.activateManifest(
      jid,
      version,
      parseWire('Malformed activation request', () => parseHash(activate)).value,
    );
    return simpleResult(stanza, String(stanza.attrs.to), 'active', namespaces.api, {
      jid: agent.manifest.agent.jid,
      version: agent.manifest.agent.version,
    });
  }
  if (deactivate) {
    const jid = endpointJid(deactivate);
    store.deactivateEndpoint(jid);
    return simpleResult(stanza, String(stanza.attrs.to), 'deactivated', namespaces.api, { jid });
  }
  if (registrationStatus) {
    const jid = endpointJid(registrationStatus);
    const status = store.registrationStatus(jid);
    if (!status) throw hiddenObjectError();
    return xml(
      'iq',
      { type: 'result', id: stanza.attrs.id, from: stanza.attrs.to, to: stanza.attrs.from },
      xml(
        'registration',
        { xmlns: namespaces.api, jid },
        ...status.versions.map((version) =>
          xml(
            'version',
            {
              id: version.version,
              active: String(version.active),
              removable: String(version.removable),
            },
            xml('hash', { xmlns: namespaces.hashes, algo: 'sha-256' }, version.manifestHash),
          ),
        ),
      ),
    );
  }
  if (removeEndpoint) {
    const jid = endpointJid(removeEndpoint);
    store.removeEndpoint(jid);
    return simpleResult(stanza, String(stanza.attrs.to), 'removed', namespaces.api, { jid });
  }
  const jid = endpointJid(removeVersion!);
  const version = String(removeVersion!.attrs.version ?? '');
  if (!isApiVersion(version)) throw new ProtocolError('bad-request', 'Malformed remove-version request');
  store.removeVersion(jid, version);
  return simpleResult(stanza, String(stanza.attrs.to), 'removed', namespaces.api, { jid, version });
}

function endpointJid(element: Element): string {
  const jid = String(element.attrs.jid ?? '');
  if (!isNormalizedEndpointJid(jid)) throw new ProtocolError('bad-request', 'Malformed endpoint JID');
  return jid;
}

function simpleResult(
  request: Element,
  from: string,
  name: string,
  namespace: string,
  attrs: Record<string, string>,
): Element {
  return xml(
    'iq',
    { type: 'result', id: request.attrs.id, from, to: request.attrs.from },
    xml(name, { xmlns: namespace, ...attrs }),
  );
}

function mapError(error: unknown): ProtocolError {
  if (error instanceof ProtocolError) return error;
  if (error instanceof SchemaResourceLimitError) {
    return new ProtocolError('resource-constraint', 'Schema processing exceeded a configured resource limit');
  }
  if (error instanceof GatewayError) {
    switch (error.code) {
      case 'not-found':
        return hiddenObjectError();
      case 'conflict':
        return new ProtocolError('conflict', error.message);
      case 'invalid-arguments':
        return new ProtocolError('not-acceptable', error.message);
      case 'capacity':
        return new ProtocolError('resource-constraint', error.message);
      case 'forbidden':
        return new ProtocolError('forbidden', error.message);
      case 'gateway-error':
        return new ProtocolError('bad-request', error.message);
    }
  }
  return new ProtocolError('internal-server-error', 'Request processing failed');
}

function parseWire<T>(message: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    if (error instanceof JsonResourceLimitError) {
      throw new ProtocolError('resource-constraint', 'JSON payload exceeds a configured resource limit');
    }
    throw new ProtocolError('bad-request', message);
  }
}
