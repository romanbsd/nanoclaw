# XMPP Agent Gateway Implementation Validation Plan

Source of truth: `docs/protoxep-xmpp-agent-gateway.xml`, revision 0.0.5.

This document enumerates the tests needed to validate an implementation of the
proposed XMPP Agent Gateway protocol. It is a coverage plan, not a record of
current coverage. Every applicable test should eventually link to an automated
test, interoperability scenario, or documented operational verification.

## How to use this plan

For each implementation under test, record:

- the claimed conformance profiles;
- the gateway JID and endpoint JIDs;
- whether the deployment is an internal module, external component, or another
  trusted integration;
- the local, cross-tenant, and federated principals used by the tests;
- the configured limits, replay window, retention period, and federation
  policy; and
- the implementation and server versions.

Result values should be `pass`, `fail`, `not applicable`, or `not implemented`.
An advertised feature cannot be marked `not applicable`: advertising a feature
commits the addressed entity to its specified behavior.

Requirements marked **required** test `MUST`, `MUST NOT`, schema, state-machine,
or profile requirements. Requirements marked **recommended** test `SHOULD` or
`SHOULD NOT` behavior. Requirements marked **optional** validate a `MAY`
capability when the implementation provides it.

## Test environment and fixtures

Prepare at least:

- two local authenticated users with different bare JIDs and multiple resources
  for one user;
- two authorization tenants or scopes;
- one federated domain not on any allowlist and one explicitly allowed
  federated principal or domain;
- one administrator and one non-administrator;
- an active endpoint with at least two immutable API versions;
- visible/invocable, visible/non-invocable, and hidden endpoints;
- tools with input and output schemas, every task feature, Unicode names, MCP
  annotations, an `isError` result, and a side-effecting operation counter;
- short replay and retention windows suitable for expiry tests;
- controllable task executors that can pause, request input, race cancellation,
  fail, exceed a deadline, crash, restart, and emit duplicate or malformed
  events; and
- stanza capture at caller, target, component, and server boundaries.

Run federation tests with two independently configured XMPP servers connected
over authenticated server-to-server federation. Independent implementations
should be used for a true interoperability claim.

## 1. Common protocol, identifiers, and XML

- [ ] **ID-001 required** — Accept an endpoint identifier that is a normalized
      bare JID.
- [ ] **ID-002 required** — Reject an endpoint identifier containing a
      resourcepart.
- [ ] **ID-003 required** — Compare endpoint identifiers using XMPP address
      comparison rules, including equivalent prepared forms; do not compare display
      strings or URI wrappers.
- [ ] **ID-004 required** — Accept API versions matching
      `[A-Za-z0-9._~-]{1,64}` at lengths 1 and 64.
- [ ] **ID-005 required** — Reject empty, whitespace-containing, overlength, or
      otherwise invalid API versions.
- [ ] **ID-006 required** — Treat API versions as case-sensitive opaque values;
      do not infer semantic-version ordering.
- [ ] **ID-007 required** — Accept any nonempty MCP tool name whose code points
      are legal XML 1.0 characters, including names outside the recommended MCP
      ASCII subset.
- [ ] **ID-008 required** — Compare tool names code point by code point without
      Unicode normalization; canonically equivalent strings remain different names.
- [ ] **ID-009 required** — Reject empty tool names and tool names containing
      characters illegal in the negotiated XML version.
- [ ] **ID-010 required** — Form a collection node as
      `urn:xmpp:agent-tools:0#VERSION` with the exact version.
- [ ] **ID-011 required** — Form a tool node as
      `urn:xmpp:agent-tool:0#VERSION#BASE64URL`, where `BASE64URL` is the unpadded
      RFC 4648 Section 5 encoding of the exact UTF-8 tool name.
- [ ] **ID-012 required** — Decode valid ASCII, Unicode, punctuation-heavy, and
      maximum-supported tool names from tool nodes without changing their bytes.
- [ ] **ID-013 required** — Reject padded, noncanonical, malformed-base64url,
      invalid-UTF-8, empty-decoding, and otherwise invalid tool nodes.
- [ ] **ID-014 required** — Use only the fixed `urn:xmpp:*:0` namespaces,
      feature vars, form types, and node bases assigned by the specification.
- [ ] **ID-015 required** — Validate every Agent API and Agent Task stanza
      against the normative XML Schemas, including required attributes, child
      order, cardinality, enums, fixed media types, identifiers, and date types.
- [ ] **ID-016 required** — Also reject schema-valid stanzas that violate
      authorization, hashing, JSON validation, extension, or state-machine rules.
- [ ] **ID-017 required** — Return an IQ error for every unhandled IQ `get` or
      `set`.
- [ ] **ID-018 recommended** — Omit or safely truncate attacker-controlled
      request payloads in IQ errors to prevent reflection amplification or secret
      disclosure.

## 2. Hosting, routing, connection, and feature advertisement

- [ ] **HOST-001 required** — The gateway has a domain JID and every hosted
      endpoint has a bare JID.
- [ ] **HOST-002 required** — The XMPP server routes stanzas addressed to each
      hosted endpoint JID to the responsible gateway without requiring a C2S
      account or independent stream for the endpoint.
- [ ] **HOST-003 required** — A gateway serving a delegated domain routes and
      authorizes those endpoint JIDs correctly.
- [ ] **HOST-004 required** — The gateway advertises only features implemented
      for the addressed gateway, endpoint, collection, or tool entity.
- [ ] **HOST-005 required** — Effective optional task support is true only when
      both the endpoint advertises the feature and the selected tool declares it in
      the pinned manifest.
- [ ] **HOST-006 required** — A tool declaration cannot enable a capability the
      endpoint did not advertise.
- [ ] **HOST-007 required, external components** — Provisioned component or
      delegated domains, authenticated connection, virtual-JID routing,
      authorization policy, persistence, reconnect limits, keepalive, IQ
      correlation, and task timeouts work together.
- [ ] **HOST-008 required, external components** — Remote component transport
      provides confidentiality and server authentication; a plaintext component
      secret is never sent over an untrusted network.
- [ ] **HOST-009 recommended, external components** — After stream inactivity,
      send XEP-0199 pings.
- [ ] **HOST-010 recommended, external components** — Reconnect with capped
      exponential backoff and jitter.
- [ ] **HOST-011 required, external components** — On stream loss, fail or time
      out outstanding IQs; no IQ remains pending indefinitely.
- [ ] **HOST-012 required** — Only an authorized server/component originates
      stanzas from a virtual target JID, and a caller gateway cannot spoof a remote
      target JID.
- [ ] **HOST-013 recommended, external components** — Component credentials are
      rotatable and rotation does not leave the old credential usable.

## 3. Core Directory profile

### 3.1 Gateway discovery

- [ ] **DIR-001 required** — Discover a candidate gateway through server
      `disco#items`, then confirm support from `disco#info`; clients do not infer it
      from a subdomain name.
- [ ] **DIR-002 required** — Gateway `disco#info` contains identity
      `automation/agent-gateway`.
- [ ] **DIR-003 required** — Gateway `disco#info` advertises
      `urn:xmpp:agent-directory:0` and every other protocol feature actually
      implemented.
- [ ] **DIR-004 required** — Gateway identity does not misuse
      `directory/user` for the agent directory.
- [ ] **DIR-005 recommended, server integration** — A server exposing the
      gateway includes its JID in server `disco#items`.

### 3.2 Directory node and endpoint listing

- [ ] **DIR-010 required** — A node-less gateway `disco#items` query and one
      using `node='urn:xmpp:agent-directory:0'` both list the directory.
- [ ] **DIR-011 required** — Every returned item contains the endpoint bare JID,
      contains no `node`, and never exposes a resourcepart.
- [ ] **DIR-012 recommended** — Returned items contain a human-readable name.
- [ ] **DIR-013 required** — Directory-node `disco#info` returns identity
      `automation/agent-directory` and the `disco#info` and `disco#items` features.
- [ ] **DIR-014 required** — Directory listing supports XEP-0059 forward and
      backward paging, page boundaries, empty pages, and server-enforced page
      maxima.
- [ ] **DIR-015 required** — Results are ordered by normalized endpoint bare
      JID in octetwise ascending order.
- [ ] **DIR-016 required** — The normalized bare JID is the stable RSM item ID,
      and paging remains stable across page traversal.
- [ ] **DIR-017 required** — RSM `first`, `last`, and `count` are correct;
      `count` includes only endpoints visible to the requester.
- [ ] **DIR-018 required** — Visibility policy is applied before ordering,
      counting, and returning items.
- [ ] **DIR-019 required** — A requester with no visible endpoints receives a
      valid empty result without evidence that hidden endpoints exist.
- [ ] **DIR-020 required** — Different principals and authorization scopes see
      their independently permitted directory views.

### 3.3 Endpoint information

- [ ] **DIR-030 required** — A node-less endpoint `disco#info` response contains
      identity `automation/agent-endpoint`, `disco#info`, `disco#items`, all
      implemented API/task features, and the endpoint information result form.
- [ ] **DIR-031 required** — The result form has hidden `FORM_TYPE`
      `urn:xmpp:agent-endpoint-info:0`.
- [ ] **DIR-032 required** — The form contains `server_name`, `server_title`,
      active `version`, `manifest_hash_algo`, `manifest_hash_value`,
      `cold_start_supported`, and `request_replay_seconds`; `description` is
      optional.
- [ ] **DIR-033 required** — `manifest_hash_algo` is `sha-256`, and the value is
      only the Base64 XEP-0300 hash content with no algorithm prefix.
- [ ] **DIR-034 required** — `cold_start_supported` is serialized exactly as
      XEP-0004 boolean `1` or `0`.
- [ ] **DIR-035 required** — `request_replay_seconds` is a positive integer and
      reflects the minimum replay window measured from first receipt.
- [ ] **DIR-036 required** — The active version and manifest hash match exact
      manifest retrieval.
- [ ] **DIR-037 required** — Using `urn:xmpp:agent-endpoint:0` as a disco node
      returns `item-not-found`; it is only a feature var.
- [ ] **DIR-038 required** — Endpoint information applies the relevant
      visibility policy and does not expose a hidden endpoint.
- [ ] **DIR-039 optional** — A cold-startable but currently unavailable
      endpoint may advertise `cold_start_supported=1` while presence is
      unavailable.

## 4. Jabber Search Compatibility profile

- [ ] **SEARCH-001 required when claimed** — Gateway advertises
      `jabber:iq:search` and implements XEP-0055 plus XEP-0059.
- [ ] **SEARCH-002 required when claimed** — The legacy search form supports
      `nick`.
- [ ] **SEARCH-003 recommended** — The gateway also returns an XEP-0004 search
      form.
- [ ] **SEARCH-004 required** — The data form contains hidden `FORM_TYPE`
      `jabber:iq:search`.
- [ ] **SEARCH-005 required** — `nick` searches the deployment-defined
      combination of endpoint localpart, stable name, and display title.
- [ ] **SEARCH-006 recommended** — Matching is Unicode-aware and
      case-insensitive, including non-ASCII case pairs.
- [ ] **SEARCH-007 optional** — If empty search is supported, it lists all and
      only endpoints visible to the requester.
- [ ] **SEARCH-008 required** — Search applies the same visibility policy as
      directory listing and returns an empty result for hidden-only matches.
- [ ] **SEARCH-009 required** — Results are ordered by normalized endpoint bare
      JID in octetwise ascending order, which is also the stable RSM item ID.
- [ ] **SEARCH-010 required** — RSM paging, boundaries, count, and page maxima
      work; count includes only visible matches.
- [ ] **SEARCH-011 required** — The RSM `set` is outside the Data Form.
- [ ] **SEARCH-012 required** — The result form contains only XEP-0004
      `reported` and `item` children and valid `jid`/`nick` fields.
- [ ] **SEARCH-013 required** — Search visibility does not imply invocation
      authorization.

## 5. Tool Discovery profile

### 5.1 Tool listing and information

- [ ] **TOOL-001 required** — List tools only through the exact version-pinned
      collection node.
- [ ] **TOOL-002 required** — Every item uses the endpoint JID and a tool node
      encoding the same exact version and tool name.
- [ ] **TOOL-003 recommended** — Tool items include a human-readable name.
- [ ] **TOOL-004 required** — Listing supports XEP-0059 and orders items by
      exact UTF-8 tool-name bytes in octetwise ascending order.
- [ ] **TOOL-005 required** — The complete encoded tool node is the stable RSM
      item ID; count includes only visible tools.
- [ ] **TOOL-006 required** — Collection-node `disco#info` returns identity
      `automation/agent-tool-collection` plus `disco#info` and `disco#items`.
- [ ] **TOOL-007 required** — Tool-node `disco#info` returns identity
      `automation/agent-tool`, features `disco#info` and
      `urn:xmpp:agent-tool:0`, and only supported tool task features.
- [ ] **TOOL-008 required** — Tool information includes a result form with
      hidden `FORM_TYPE` `urn:xmpp:agent-tool-info:0`.
- [ ] **TOOL-009 required** — The form contains exact `name`, exact
      `api_version`, and input-schema hash algorithm/value; title, description,
      output hash, and annotations appear only when present.
- [ ] **TOOL-010 required** — Each hash algorithm/value pair appears together;
      reject or omit incomplete pairs.
- [ ] **TOOL-011 required** — Hash values contain Base64 hash content without an
      algorithm prefix and match separately retrieved schemas.
- [ ] **TOOL-012 required** — When title is absent, clients display the stable
      name.
- [ ] **TOOL-013 required** — Treat annotations as untrusted hints, not
      authorization or proof of side-effect behavior.
- [ ] **TOOL-014 required** — Preserve absent MCP annotations as absent; a
      bridge does not manufacture values while claiming lossless mapping.
- [ ] **TOOL-015 required** — Tool listing and information remain pinned to the
      immutable selected manifest despite active-version changes.

### 5.2 Schema retrieval and evaluation

- [ ] **SCHEMA-001 required** — `schema-request` requires exact tool, version,
      `input` or `output` direction, and expected manifest hash.
- [ ] **SCHEMA-002 required** — Successful `schema` returns matching tool,
      version, direction, `media-type='application/schema+json'`, manifest hash,
      schema hash, and canonical JSON.
- [ ] **SCHEMA-003 required** — A mismatched manifest hash returns `conflict`.
- [ ] **SCHEMA-004 required** — After XML character extraction, schema JSON
      bytes exactly equal the RFC 8785 canonical UTF-8 bytes represented by the
      schema hash.
- [ ] **SCHEMA-005 required** — Retrieved schema hash matches tool discovery
      information and the schema embedded in the immutable manifest.
- [ ] **SCHEMA-006 required** — Accept valid JSON Schema 2020-12 and select that
      dialect when `$schema` is omitted.
- [ ] **SCHEMA-007 required** — Support Core, Applicator, Validation, Meta-Data,
      Format-Annotation, Content, and Unevaluated vocabularies.
- [ ] **SCHEMA-008 required** — Treat `format` as annotation-only unless a
      supported extension explicitly enables assertion behavior.
- [ ] **SCHEMA-009 required** — Reject an input schema whose root is not an
      object.
- [ ] **SCHEMA-010 required** — Apply `$id` as the normal base URI without
      automatically retrieving network resources.
- [ ] **SCHEMA-011 required** — Correctly evaluate same-document `$ref`,
      `$anchor`, `$dynamicRef`, and `$dynamicAnchor`.
- [ ] **SCHEMA-012 required** — Disable external references by default; when
      enabled, allow only configured resources within explicit time, size, depth,
      and fetch budgets.
- [ ] **SCHEMA-013 required** — Reject registration if an unsupported
      vocabulary is declared `true`.
- [ ] **SCHEMA-014 optional** — Ignore an unsupported vocabulary declared
      `false` only according to its optional semantics.
- [ ] **SCHEMA-015 required** — Evaluate regular expressions with
      ECMA-262-compatible JSON Schema semantics under resource limits.
- [ ] **SCHEMA-016 optional** — Retain and ignore unknown annotation keywords.
- [ ] **SCHEMA-017 required** — Reject registration containing an unsupported
      assertion keyword.
- [ ] **SCHEMA-018 required** — The target, not caller prevalidation, performs
      authoritative evaluation of the exact registered input schema.

## 6. Endpoint registration and administration

### 6.1 Manifest model and canonicalization

- [ ] **REG-001 required** — Accept a valid manifest with
      `manifestSpecVersion: "0"`, required agent fields, and zero or more tools.
- [ ] **REG-002 required** — Enforce every required field, type, length,
      pattern, item limit, uniqueness rule, and `additionalProperties` rule in the
      normative manifest JSON Schema.
- [ ] **REG-003 required** — Reject unknown top-level and `agent` members;
      accept tool extensions only under URI-valued member names.
- [ ] **REG-004 required** — Require every tool to contain a unique valid name
      and object-root `inputSchema`.
- [ ] **REG-005 required** — Preserve MCP `title`, `description`,
      `outputSchema`, `annotations`, `execution`, and `_meta` semantics.
- [ ] **REG-006 required** — Accept only defined XMPP extension members and
      enforce booleans, positive timeouts, unique permissions, and unique tags.
- [ ] **REG-007 required** — Keep XMPP progress, cancellation, timeout,
      authorization, and tag declarations inside the
      `urn:xmpp:agent-api:0` extension object.
- [ ] **REG-008 required** — Fail closed when a declared permission or approval
      requirement cannot be enforced.
- [ ] **REG-009 required** — Return the complete immutable manifest to every
      authorized viewer; never hash or return a requester-filtered tool subset.
- [ ] **REG-010 required** — Reject duplicate JSON object names, lone Unicode
      surrogates, invalid Unicode, and numbers not representable as IEEE-754 double
      precision before hashing.
- [ ] **REG-011 required** — Preserve strings without Unicode normalization.
- [ ] **REG-012 required** — Canonicalize manifests and schemas exactly with RFC
      8785, hash canonical UTF-8 with SHA-256, and encode with XEP-0300 Base64.
- [ ] **REG-013 required** — Equivalent JSON formatting and property order
      produce the same canonical content and hash.
- [ ] **REG-014 required** — Numerically or textually distinct canonical JSON
      produces the expected distinct hash.
- [ ] **REG-015 required** — Never treat the hash as proof of origin.
- [ ] **REG-016 required** — Never dereference `agent.homepage` during
      registration, discovery, or other automatic protocol processing.
- [ ] **REG-017 required** — Apply documented deployment limits that are no
      larger than protocol maxima.
- [ ] **REG-018 required** — When `agent.homepage` is present, accept only a
      valid absolute informational HTTPS URI within the manifest length limit;
      require the serialized lowercase `https` scheme and a non-empty host,
      reject userinfo, and enforce the RFC 9110 HTTP URI grammar independently
      of JSON Schema `format`.
- [ ] **REG-019 required** — When `agent.avatarUrl` is present, accept only a
      valid absolute public HTTPS URI with the same lowercase-scheme,
      non-empty-host, no-userinfo, and RFC 9110 checks, and do not dereference it
      without applying public-profile and remote-resource policy.

### 6.2 Self-registration

- [ ] **SELFREG-001 required when claimed** — Accept self-registration only from
      a genuinely authenticated C2S sender whose bare JID equals `agent.jid`.
- [ ] **SELFREG-002 required** — Reject registration for another JID with the
      appropriate safe IQ error.
- [ ] **SELFREG-003 required** — Do not represent component authority as
      independent endpoint authentication.
- [ ] **SELFREG-004 required** — Federation by itself grants no registration
      authority.
- [ ] **SELFREG-005 required** — Validate and durably commit the manifest before
      returning `registered`.
- [ ] **SELFREG-006 required** — Return exact endpoint JID, version, SHA-256
      algorithm, and canonical hash.
- [ ] **SELFREG-007 required** — Re-registering the same endpoint version and
      canonical hash is idempotent.
- [ ] **SELFREG-008 required** — Re-registering the same version with different
      canonical content returns `conflict` and leaves the original unchanged.
- [ ] **SELFREG-009 required** — Registering a new version creates a separate
      immutable object and does not implicitly select it unless deployment policy
      explicitly does so outside this operation.

### 6.3 Administrative Provisioning profile

- [ ] **ADMIN-001 required when claimed** — Only a trusted authenticated and
      authorized administrator can perform provisioning operations.
- [ ] **ADMIN-002 required** — Administrative `register` has the same
      validation, canonicalization, immutability, and idempotency behavior as
      self-registration.
- [ ] **ADMIN-003 required** — `activate` selects an existing version only after
      the supplied hash matches it.
- [ ] **ADMIN-004 required** — Activation changes only the active-version
      pointer and never mutates a manifest.
- [ ] **ADMIN-005 required** — `deactivate` clears the active pointer without
      deleting versions.
- [ ] **ADMIN-006 required** — `registration-status` reports the endpoint,
      active version, every version and hash, and accurate `active`/`removable`
      flags.
- [ ] **ADMIN-007 required** — `remove-version` removes only an inactive,
      unreferenced version.
- [ ] **ADMIN-008 required** — `remove-endpoint` deactivates and removes all
      versions only if no retained task or result references any version.
- [ ] **ADMIN-009 required** — Removal fails while a retained task or result
      depends on the version.
- [ ] **ADMIN-010 required** — Removing a version leaves a permanent
      endpoint-scoped version/hash tombstone.
- [ ] **ADMIN-011 required** — After removal, identical content may be restored,
      but different content under that version always returns `conflict`.
- [ ] **ADMIN-012 required** — Non-administrators cannot inspect or modify
      registration state.
- [ ] **ADMIN-013 optional** — A deployment using equivalent local
      administration does not advertise the federated admin feature.

### 6.4 Manifest retrieval and pinning

- [ ] **MAN-001 required** — Omitting version retrieves the current active
      version; supplying version retrieves exactly that immutable version.
- [ ] **MAN-002 required** — Result includes exact version,
      `media-type='application/json'`, XEP-0300 hash, and canonical JSON document.
- [ ] **MAN-003 required** — After XML extraction, returned JSON bytes are
      byte-for-byte the RFC 8785 bytes that were hashed and advertised.
- [ ] **MAN-004 required** — Original registration formatting never affects
      retrieval or hash.
- [ ] **MAN-005 required** — Access control matches tool and schema discovery
      policy.
- [ ] **MAN-006 required** — Exact old versions remain retrievable to authorized
      clients that recorded them; no version-enumeration operation is exposed.
- [ ] **MAN-007 required** — Active-version changes do not alter previously
      pinned tool lists, schemas, invocations, tasks, or results.
- [ ] **MAN-008 required** — Retain the exact admitted manifest and schemas
      throughout task lifetime and promised result retention.

## 7. JSON payload encoding and lifecycle schemas

- [ ] **JSON-001 required** — Every JSON-bearing element parses as exactly one
      logical JSON value after entity decoding and adjacent character-node
      concatenation.
- [ ] **JSON-002 required** — Reject trailing non-whitespace data and multiple
      JSON values.
- [ ] **JSON-003 required** — Correctly parse content split across character
      nodes or CDATA boundaries; producers do not rely on those boundaries.
- [ ] **JSON-004 required** — Include the fixed media-type attribute wherever
      required by XML Schema.
- [ ] **JSON-005 required** — Encode JSON as UTF-8 and legal XML character data,
      with correct XML escaping and JSON control-character escaping.
- [ ] **JSON-006 required** — Reject lone surrogates and characters forbidden by
      the negotiated XML version.
- [ ] **JSON-007 required** — Preserve whitespace inside strings while allowing
      insignificant whitespace outside strings.
- [ ] **JSON-008 required** — Enforce documented JSON byte, nesting, string,
      collection, and parsing-time limits.
- [ ] **JSON-009 recommended** — Producers emit one character-data node for a
      JSON payload even though consumers accept correctly concatenated nodes.
- [ ] **EVENT-001 required** — Validate each event payload against the
      definition selected by exact XML `event/@type`.
- [ ] **EVENT-002 required** — Reject unknown top-level members except in the
      explicitly extensible result, metadata, schema, and qualified-detail
      containers.
- [ ] **EVENT-003 required** — Require exact camel-case member names.
- [ ] **EVENT-004 required** — Validate every status state, progress bound,
      string bound, identifier, error code, required field, and
      `additionalProperties` constraint in the normative event schema.
- [ ] **EVENT-005 required** — Every JSON `date-time` also conforms to XEP-0082.
- [ ] **EVENT-006 required** — Validate provided input against the exact pending
      `inputSchema`.
- [ ] **EVENT-007 required** — `task-result` contains the same object as the
      corresponding immutable terminal event payload.
- [ ] **EVENT-008 required** — Reject any event payload that fails validation.
- [ ] **EVENT-009 required** — A malformed recognized lifecycle-event message
      is logged and dropped as a whole; it is never delivered as ordinary chat.

## 8. Task Execution profile

### 8.1 Invocation and durable admission

- [ ] **TASK-001 required** — Accept an IQ `set` invocation only when request
      ID, tool, API version, manifest hash, JSON arguments, and required media type
      are present and valid.
- [ ] **TASK-002 required** — Caller-generated request IDs and target-generated
      task IDs use 22–128 allowed ASCII characters and at least 128 bits of CSPRNG
      unpredictability.
- [ ] **TASK-003 required** — Create the task ID only after validation and
      durable admission.
- [ ] **TASK-004 required** — Pin the exact immutable manifest and schemas before
      admission.
- [ ] **TASK-005 required** — Authorize against the immediate authenticated
      sender bare JID, not a claimed tenant, original user, display identity, or
      model-supplied value.
- [ ] **TASK-006 required** — Use the invoking full JID only as the default
      best-effort notification route; all authorized resources of the bare JID can
      recover the task.
- [ ] **TASK-007 required** — Validate canonical arguments against the
      authoritative registered input schema before admission.
- [ ] **TASK-008 required** — Enforce visibility and invocation as separate
      policy decisions.
- [ ] **TASK-009 required** — Compute replay identity over caller bare JID,
      target bare JID, namespace, request ID, tool, version, manifest hash,
      canonical arguments, deadline, and all security-relevant extensions.
- [ ] **TASK-010 required** — Within the replay window, an identical retry
      returns the same task/acceptance and executes exactly once.
- [ ] **TASK-011 required** — Within the replay window, reuse with any changed
      fingerprint field returns `conflict` and does not execute again.
- [ ] **TASK-012 required** — Retain the replay record through the longest of
      advertised replay window, task lifetime, and promised result retention.
- [ ] **TASK-013 optional** — After every required retention period expires, a
      forgotten request ID may create new work.
- [ ] **TASK-014 required** — Persist task and replay record before sending
      `accepted`.
- [ ] **TASK-015 required** — `accepted` returns identical request ID,
      receiver-generated task ID, revision 0, creation time, and retention promise.
- [ ] **TASK-016 required** — Malformed, unauthorized, conflicting, unavailable,
      expired-deadline, and schema-invalid requests return IQ errors and create no
      task, event, or replay-visible execution.
- [ ] **TASK-017 required** — If the acceptance result is lost, retrying the
      identical request safely recovers the same task.
- [ ] **TASK-018 required** — XEP-0184 receipts are not used as task admission
      acknowledgement.
- [ ] **TASK-019 required** — Reject a fresh side-effecting request generated
      merely because stream loss, IQ timeout, or missing progress obscured the
      original outcome.

### 8.2 Lifecycle events and revision semantics

- [ ] **LIFE-001 required** — Send lifecycle notifications as normal messages
      containing one valid `event`.
- [ ] **LIFE-002 required** — Every event has the target-generated task ID,
      globally unique unpredictable event ID, global revision, and valid type.
- [ ] **LIFE-003 required** — Accepted state is revision 0.
- [ ] **LIFE-004 required** — Each committed state transition increments the
      revision by exactly one and emits exactly one event at that revision.
- [ ] **LIFE-005 required** — Each committed progress update also increments
      revision by exactly one.
- [ ] **LIFE-006 required** — The target creates no revision gaps for hidden
      internal transitions.
- [ ] **LIFE-007 required** — Status, progress, input-required, completed,
      failed, and cancelled events use the exact valid payload shape for their type.
- [ ] **LIFE-008 required** — Complete state and terminal results remain
      queryable through `retain-until`; state remains queryable throughout any
      longer non-terminal lifetime.
- [ ] **LIFE-009 required** — Progress percent, when present, is finite and
      within 0–100 inclusive.
- [ ] **LIFE-010 recommended** — Progress percent is nondecreasing.
- [ ] **LIFE-011 required** — An identical replay retains event ID, revision,
      type, and canonical payload; callers ignore it.
- [ ] **LIFE-012 required** — A repeated revision with a different event ID or
      payload is ignored and logged as a protocol error.
- [ ] **LIFE-013 recommended** — On a received revision gap, the caller queries
      complete task state instead of assuming failure.
- [ ] **LIFE-014 required** — Only the target principal can report progress or
      settle its task.
- [ ] **LIFE-015 required** — Terminal settlement is atomic; the first durable
      terminal commit determines the one immutable terminal state and payload
      among concurrent completion, failure, cancellation, or deadline outcomes.
      Non-terminal input and cancellation races follow their specified commit order.
- [ ] **LIFE-016 required** — Preserve complete MCP `CallToolResult` content,
      structured content, `isError`, and `_meta`.
- [ ] **LIFE-017 required** — MCP `isError=true` is a completed tool call, not
      task state `failed`.
- [ ] **LIFE-018 required** — If the tool declares `outputSchema`, validate
      `structuredContent` before committing completion.
- [ ] **LIFE-019 recommended** — Caller revalidates structured output against
      the pinned output schema.

### 8.3 Interactive Tasks profile

- [ ] **INPUT-001 required when claimed** — Commit `input_required` with a
      task-unique request ID, nonempty question, JSON Schema, creation time, and
      optional expiry.
- [ ] **INPUT-002 required** — At most one input request is pending per task.
- [ ] **INPUT-003 required** — Only an authorized resource of the original
      caller bare JID can answer.
- [ ] **INPUT-004 required** — `provide-input` requires matching task ID,
      request ID, expected revision, media type, and a schema-valid JSON value.
- [ ] **INPUT-005 required** — Validate input and expected revision
      authoritatively before returning `input-accepted`.
- [ ] **INPUT-006 required** — Unknown input request ID returns
      `item-not-found`.
- [ ] **INPUT-007 required** — Schema-invalid input returns `not-acceptable`.
- [ ] **INPUT-008 required** — Stale, expired, already answered, or conflicting
      input returns `conflict`.
- [ ] **INPUT-009 required** — Repeating an accepted input with the identical
      caller, target, task ID, request ID, expected revision, media type,
      canonical input, and security-relevant extensions returns the original
      accepted revision and does not apply or dispatch input twice, including
      after later task transitions; the acceptance remains replayable through
      task retention.
- [ ] **INPUT-010 required** — While pending, every state response contains the
      complete pending request and expiry.
- [ ] **INPUT-011 required** — At the input-acceptance commit boundary, reject
      input at or after expiry; atomically issue a new request or settle the task
      and never leave an unrecoverable pending state.
- [ ] **INPUT-012 required** — Cancellation can transition pending input to
      `cancelling`.
- [ ] **INPUT-013 required** — Order races by durable commit: input accepted
      first remains accepted and permits later terminal settlement from
      `running`; cancellation, input-expiry handling, or terminal settlement
      committed first makes the old input return `conflict`.
- [ ] **INPUT-014 required** — Interactive input is not accepted as a portable
      authorization grant; unenforceable approvals fail closed.
- [ ] **INPUT-015 recommended** — Secrets are supplied by a credential mechanism
      rather than copied into task input.

### 8.4 Cancellation and deadlines

- [ ] **CANCEL-001 required when claimed** — Only an authorized resource of the
      caller bare JID can cancel.
- [ ] **CANCEL-002 required** — Validate exact task ID and expected revision
      before accepting cancellation.
- [ ] **CANCEL-003 required** — Accept cancellation exactly once and move the
      non-terminal task to `cancelling`; an identical retry returns the original
      accepted revision without applying or dispatching cancellation twice,
      including after later transitions and through task retention.
- [ ] **CANCEL-004 required** — Treat cancellation as advisory until the target
      commits `cancelled`, `completed`, or `failed`.
- [ ] **CANCEL-005 required** — If terminal settlement commits first,
      cancellation returns `conflict`.
- [ ] **CANCEL-006 required** — State `cancelling` still permits `completed` or
      `failed`; if terminal `cancelled` settlement commits first, later tool
      output cannot overwrite it.
- [ ] **CANCEL-007 required** — Unauthorized and cross-tenant cancellation does
      not reveal task existence.
- [ ] **CANCEL-008 required** — Reusing a task ID with a changed
      accepted-cancellation fingerprint returns `conflict`; the fingerprint
      covers caller, target, protocol namespace, task, expected revision,
      whether `<reason/>` is present, and the exact parsed XML character data
      when present, but not the outer IQ stanza ID. In particular, absent and
      present-but-empty reasons are distinct.
- [ ] **DEADLINE-001 required** — Accept only XEP-0082-conformant deadlines.
- [ ] **DEADLINE-002 required** — Reject an already expired invocation before
      admission with `not-acceptable`.
- [ ] **DEADLINE-003 required** — Before initial dispatch and at every
      transition commit boundary, a reached deadline on a non-terminal task
      atomically wins with `deadline-expired`; a terminal state committed before
      the deadline remains immutable. Compare represented instants after
      timezone offsets while preserving every supplied fractional digit; do
      not truncate through JavaScript or database timestamp precision.
- [ ] **DEADLINE-004 required** — A caller-side wait timeout never creates or
      asserts a remote terminal state.
- [ ] **DEADLINE-005 required** — Following a local timeout, recover state or
      retry the identical request before considering new side-effecting work.

### 8.5 Task state machine

- [ ] **STATE-001 required** — Support exactly `accepted`, `running`,
      `input_required`, `cancelling`, `cancelled`, `failed`, and `completed`.
- [ ] **STATE-002 required** — Permit all and only the normative transitions
      from each non-terminal state.
- [ ] **STATE-003 required** — Reject transitions out of terminal states except
      an identical idempotent terminal replay.
- [ ] **STATE-004 required** — Validation, rejection, queueing, startup, and
      caller timeout never appear as wire task states.
- [ ] **STATE-005 required** — No task exists before durable acceptance.
- [ ] **STATE-006 required** — Every transition emits the matching status or
      terminal notification type.

### 8.6 Recovery

- [ ] **REC-001 required** — Any authorized resource of the caller bare JID can
      recover state from `task-state-request`.
- [ ] **REC-002 required** — Syntactically invalid task IDs return
      `bad-request`.
- [ ] **REC-003 required** — Nonexistent, expired, unauthorized, and
      cross-tenant IDs all return `item-not-found` with the same safe payload.
- [ ] **REC-004 recommended** — Those indistinguishable lookup cases use similar
      timing and identical rate-limit classes.
- [ ] **REC-005 required** — `task-state` returns exact target endpoint bare
      JID, pinned version and manifest hash, current state and revision, creation,
      update, retention and optional deadline times, and correct result
      availability.
- [ ] **REC-006 required** — Pending input state includes the complete pending
      object with required media type.
- [ ] **REC-007 required** — A terminal state accurately reports whether its
      result remains retained.
- [ ] **REC-008 required** — `task-result` succeeds only for a terminal task and
      returns immutable terminal state, revision, required media type, and complete
      retained payload.
- [ ] **REC-009 required** — `task-result` on a non-terminal task returns
      `unexpected-request`.
- [ ] **REC-010 required** — Lost lifecycle messages, reconnect on another
      resource, and gateway restart do not prevent complete recovery within the
      promised period.
- [ ] **REC-011 required** — State and result IQs remain the source of truth
      when notifications are duplicated, reordered, missing, archived, or routed
      to another resource.

### 8.7 Routing, storage, and delegation

- [ ] **ROUTE-001 required** — Invocation, input, cancellation, and recovery IQs
      are addressed to the target bare JID.
- [ ] **ROUTE-002 recommended** — Events are first addressed to the full JID
      that invoked the task.
- [ ] **ROUTE-003 optional** — After losing the full-JID route, notifications
      may fall back to the caller bare JID.
- [ ] **ROUTE-004 required** — Correctness never depends on notification
      delivery to either full or bare JID.
- [ ] **ROUTE-005 required** — Task events never use XEP-0334 `no-copy`.
- [ ] **ROUTE-006 optional** — `no-store` or `no-permanent-store`, if used, is
      only a preference and never a correctness or confidentiality control.
- [ ] **ROUTE-007 required** — Deduplicate events by target bare JID, task ID,
      and revision while preserving the event ID on identical replay.
- [ ] **ROUTE-008 required** — Scope request IDs and replay fingerprints to both
      authenticated caller bare JID and target bare JID.
- [ ] **ROUTE-009 required** — Knowledge of request/task/event IDs grants no
      authority.
- [ ] **ROUTE-010 required** — Do not accept unverified delegation, original-user
      assertions, agent chains, or prior grants as remote authority.

## 9. Human Messaging profile

- [ ] **MSG-001 required when claimed** — Ordinary direct chat operates
      independently from tool execution.
- [ ] **MSG-002 required** — Human/channel messages remain channel-owned and are
      never converted into tasks merely because an agent or LLM replies.
- [ ] **MSG-003 required** — Tool calls remain task-owned even when their result
      is natural-language prose; they do not inherit human conversation sessions or
      delivery routes.
- [ ] **MSG-004 required** — Advertise only implemented messaging extensions.
- [ ] **MSG-005 optional** — If implemented, XEP-0085 chat states behave
      correctly.
- [ ] **MSG-006 optional** — XEP-0184 receipts are sent only when requested for
      one-to-one chat, never for groupchat or task messages.
- [ ] **MSG-007 optional** — One-to-one offline messages carry appropriate
      XEP-0334 `store` hints.
- [ ] **MSG-008 optional** — XEP-0359 origin IDs provide stable chat-message
      correlation.
- [ ] **MSG-009 optional** — XEP-0461 replies and XEP-0004 structured human
      questions are correctly formed.
- [ ] **MSG-010 optional** — Groupchat is used only when the endpoint implements
      and advertises the applicable XEP-0045 behavior.
- [ ] **MSG-011 required** — Human conversation state, task state, channel
      destinations, and task correlation remain separate; application/model output
      cannot choose its transport path.
- [ ] **MSG-012 optional direct delivery** — Persist only an authenticated
      requester route, have the target author its response, deliver from the target
      endpoint JID without caller repetition, and report only delivery outcome to
      the caller.
- [ ] **MSG-013 required direct delivery** — Preserve the base task result route
      and enforce consent, provenance, and deduplication policy.
- [ ] **MSG-014 required when Human Messaging is claimed** — Honor XEP-0191
      blocking and applicable presence/messaging policy for every message
      originated from a hosted virtual endpoint to a human, including ordinary
      direct chat and application-specific direct delivery.
- [ ] **MSG-015 recommended direct delivery** — Attach XEP-0461 provenance when
      the triggering message is known.
- [ ] **MSG-016 required direct delivery** — Treat delivery as at-least-once
      without an end-to-end acknowledgement/deduplication profile; test the crash
      window after send and before delivery-marker commit.
- [ ] **MSG-017 required when Human Messaging is claimed over XEP-0114** —
      Verify that the recipient server enforces blocking for the exact virtual
      sender or use another trusted enforcement point with authoritative current
      block state; unknown state must prevent delivery.
- [ ] **MSG-018 required when Human Messaging is claimed** — Never infer an
      unblocked decision from presence subscription, presence availability,
      successful stanza routing, or the absence of a stanza error.
- [ ] **MSG-019 required for the NanoClaw implementation profile** — Keep the
      XEP-0114 deployment disabled by default and require an explicit operator
      opt-in for a configuration that cannot claim blocking conformance.

## 10. Errors and information disclosure

- [ ] **ERR-001 required** — Malformed JSON, missing required attributes,
      invalid names, identifiers, or schema-invalid XML receive `bad-request`.
- [ ] **ERR-002 required** — Cross-JID self-registration or an explicitly
      disclosure-safe denied operation receives `forbidden`.
- [ ] **ERR-003 required** — Unknown, hidden, expired, or unauthorized endpoint,
      tool, version, schema, task, and recovery objects receive `item-not-found`.
- [ ] **ERR-004 required** — Unsupported manifest version, schema mismatch,
      failed JSON Schema validation, and pre-admission expired deadline receive
      `not-acceptable`.
- [ ] **ERR-005 required** — Conflicting registration, request replay, input,
      cancellation, or terminal settlement receives `conflict`.
- [ ] **ERR-006 required** — Oversize artifacts/results, excessive pending IQs
      or tasks, exhausted capacity, and rate limits receive
      `resource-constraint`.
- [ ] **ERR-007 required** — Unavailable addressed protocol, endpoint runtime,
      or optional feature receives `service-unavailable`.
- [ ] **ERR-008 required** — Hidden/unauthorized and nonexistent objects use the
      same safe payload and reveal no cross-principal existence information.
- [ ] **ERR-009 required** — Post-admission execution failures use a `failed`
      event with stable code, safe message, and `retryable` boolean.
- [ ] **ERR-010 required** — Failure messages contain no secrets, internal
      prompts, stack traces, or other-principal data.
- [ ] **ERR-011 required** — Use reserved unqualified codes only for
      `deadline-expired`, `internal-error`, and `unavailable`.
- [ ] **ERR-012 required** — Deployment-defined failure codes are
      namespace-qualified.
- [ ] **ERR-013 required** — Argument, permission, version, manifest-hash, and
      replay failures before admission remain IQ errors and never become task
      failure events.

## 11. Presence, profiles, caching, and internationalization

- [ ] **PRES-001 optional** — XEP-0292 profile data is returned only when
      implemented and authorized.
- [ ] **PRES-002 optional** — XEP-0054 compatibility requests are answered when
      advertised/supported.
- [ ] **PRES-003 required** — Public profile data contains only information
      intended for all requesters and does not imply private tool visibility or
      invocation rights.
- [ ] **PRES-004 recommended** — Virtual endpoints correctly answer XMPP IM
      presence subscriptions and probes.
- [ ] **PRES-005 required** — Volatile runtime availability is represented by
      presence, not cacheable endpoint information.
- [ ] **CACHE-001 optional** — Cache keys include endpoint bare JID, exact API
      version, XEP-0300 hash, authenticated principal, and trusted visibility scope.
- [ ] **CACHE-002 required** — Cache entries never cross principals or
      authorization scopes unless policy proves the view is identical.
- [ ] **CACHE-003 required** — Active-version changes require rediscovery and do
      not mutate cached immutable versions.
- [ ] **CACHE-004 required** — A client unable to reproduce RFC 8785 may treat
      the hash as opaque but still validates received JSON and schema content.
- [ ] **I18N-001 required** — Prepare and compare JIDs according to applicable
      XMPP address rules.
- [ ] **I18N-002 recommended** — XML human-readable titles, descriptions,
      instructions, questions, summaries, and errors carry or inherit `xml:lang`.
- [ ] **I18N-003 required** — Localized manifests retain stable non-localized
      names for matching and invocation.
- [ ] **I18N-004 recommended** — Search uses locale-appropriate Unicode case
      handling.
- [ ] **I18N-005 required** — Authorization, JID comparison, tool names,
      versions, hashes, and request/task IDs never use locale-dependent matching.

### 11.1 Accessibility checks

- [ ] **A11Y-001 recommended** — Agent, tool, question, progress, error, and
      approval interfaces expose text labels to assistive technology.
- [ ] **A11Y-002 recommended** — Interfaces do not communicate state solely
      through color, icons, animation, or presence.
- [ ] **A11Y-003 recommended** — Clients show normalized endpoint JIDs alongside
      display titles to distinguish look-alike agents.
- [ ] **A11Y-004 recommended** — Interactive input uses specific field types,
      labels, descriptions, validation errors, and deterministic focus order.
- [ ] **A11Y-005 recommended** — Progress percentages include textual stages
      when available.
- [ ] **A11Y-006 recommended** — Approval UI lets users review full tool
      arguments and declared side-effect hints.

## 12. Security, privacy, and resource limits

- [ ] **SEC-001 required** — Authenticate the XMPP sender, authorize every tool
      call, validate every input, and fail closed.
- [ ] **SEC-002 required** — Discovery metadata, annotations, descriptions,
      schemas, arguments, results, and input questions cannot become policy,
      authorization, or operator instructions.
- [ ] **SEC-003 recommended** — Destructive tools require an explicit grant or
      suitable human approval.
- [ ] **SEC-004 required** — Prevent sender spoofing for virtual endpoint JIDs.
- [ ] **SEC-005 required** — Tenant/workspace identifiers are treated only as
      trusted local context, never as protocol identity assertions from peers.
- [ ] **SEC-006 required** — Bound XML/JSON parsing, schema and regex evaluation,
      identifier lengths, nesting, schema complexity, execution time, pending work,
      task count/duration, retained state, directory results, results, and
      delegation depth.
- [ ] **SEC-007 required** — Disable unsafe XML external-entity resolution for
      protocol payloads.
- [ ] **SEC-008 required** — Authorize task lookup, cancellation, input, and
      result access independently; ID possession alone grants nothing.
- [ ] **SEC-009 required** — Rate-limit registration, directory enumeration,
      search, schema retrieval, invocation, progress events, input requests, and
      result sizes.
- [ ] **SEC-010 recommended** — Cold start has quotas and concurrency limits.
- [ ] **SEC-011 required** — Component secrets, OAuth tokens, API keys, cookies,
      and credentials never appear in manifests, discovery, chat, task context,
      progress, results, or error text.
- [ ] **SEC-012 required, MCP bridge** — Do not pass caller tokens downstream
      without an explicit secure token-exchange design.
- [ ] **SEC-013 required** — Tool output remains data until an explicitly
      authorized application interprets it.
- [ ] **SEC-014 required** — Model-facing endpoint/task handles bind to
      server-side identity and tenant context; stale and cross-context handles are
      rejected.
- [ ] **SEC-015 required** — Ignore model-generated destination markup, sender
      identity, JIDs, tenant claims, and unrelated task handles.
- [ ] **SEC-016 required** — Federated discovery, registration, and invocation
      are denied by default.
- [ ] **SEC-017 required** — Explicit federation allowlists can independently
      grant visibility and invocation; one grant never implies the other.
- [ ] **SEC-018 recommended** — Clients emphasize normalized endpoint JID and
      security context over potentially confusable display names/localparts.
- [ ] **PRIV-001 required** — Apply explicit visibility policy to directory,
      search, endpoint information, tools, schemas, profiles, and availability.
- [ ] **PRIV-002 recommended** — Reveal minimum data to anonymous or
      unauthorized requesters.
- [ ] **PRIV-003 recommended** — Configure and verify task retention, access
      logging, deletion, and encryption behavior.
- [ ] **PRIV-004 required** — Operator logs redact secrets.
- [ ] **PRIV-005 recommended** — Operator logs avoid full task payloads.
- [ ] **PRIV-006 required direct delivery** — Persisted conversation routes have
      task-equivalent access control and contain only delivery-required fields.
- [ ] **PRIV-007 recommended direct delivery** — Delete or minimize routing
      records according to task-retention policy.
- [ ] **PRIV-008 required** — Document and test expected replication through
      carbons, archives, offline storage, routing servers, and administrative logs.
- [ ] **PRIV-009 recommended** — Hidden and nonexistent endpoint responses use
      similar timing and equivalent rate limits.
- [ ] **PRIV-010 recommended** — Sensitive task arguments and results use an
      appropriate end-to-end encryption profile where required by the threat model.

## 13. MCP bridge validation

These tests apply only when the implementation claims an MCP bridge.

- [ ] **MCP-001 required** — Expose normal MCP Tool objects to MCP clients.
- [ ] **MCP-002 required** — Preserve tool schemas, annotations, `execution`,
      result `content`, `structuredContent`, `isError`, and `_meta` wherever
      representable.
- [ ] **MCP-003 required** — Preserve unknown metadata without allowing it to
      affect authorization.
- [ ] **MCP-004 required** — Preserve MCP tool-list cursors internally and never
      substitute an XMPP RSM cursor for an MCP cursor.
- [ ] **MCP-005 required** — Report every semantic loss instead of claiming a
      lossless or transparent mapping.
- [ ] **MCP-006 required** — Keep manifest model version, endpoint API version,
      implementation version, and optional MCP protocol revision distinct.
- [ ] **MCP-007 required** — Preserve MCP `taskSupport` semantics separately
      from XMPP task-feature declarations.
- [ ] **MCP-008 required** — Map several XMPP non-terminal states to MCP
      `working` without inventing a more specific reverse mapping.
- [ ] **MCP-009 required** — Correctly convert MCP millisecond TTL from creation
      and XMPP absolute result-retention deadline, recording any semantic loss.
- [ ] **MCP-010 required** — Explicitly map receiver-generated task IDs,
      creation responses, polling, result retrieval, and cancellation in the
      bridge-loss table.
- [ ] **MCP-011 required** — Do not claim transparent MCP Tasks support when any
      required task semantic is lost.
- [ ] **MCP-012 required** — Treat XMPP interactive input as a distinct mapping,
      not a transparent MCP elicitation tunnel.

## 14. Restart, race, fault-injection, and interoperability scenarios

- [ ] **E2E-001 required** — Restart the gateway after manifest registration;
      immutable versions, active pointer, hashes, and tombstones remain correct.
- [ ] **E2E-002 required** — Restart after durable acceptance but before sending
      the IQ result; identical retry returns the same task and execution occurs
      once.
- [ ] **E2E-003 required** — Restart after acceptance and before/during
      execution; state remains recoverable and settles according to documented
      persistence guarantees.
- [ ] **E2E-004 required** — Drop every individual event type and recover the
      complete current state or terminal result by IQ.
- [ ] **E2E-005 required** — Duplicate and reorder lifecycle messages; caller
      state remains correct and protocol conflicts are logged.
- [ ] **E2E-006 required** — Disconnect the invoking resource and reconnect on
      another authorized resource; state, input, cancellation, and result recovery
      work.
- [ ] **E2E-007 required** — Race completion against failure, cancellation,
      input response, and deadline expiry; exactly one valid terminal settlement
      persists.
- [ ] **E2E-008 required** — Change active manifest version while an older task
      runs; task validation, events, state, and result remain pinned to the old
      version.
- [ ] **E2E-009 required** — Attempt version removal before, during, and after
      task/result retention; it fails until safe and then preserves the tombstone.
- [ ] **E2E-010 required** — Exhaust each documented resource limit and receive
      bounded processing plus the correct safe error without process instability.
- [ ] **E2E-011 required** — Test local allowed, local denied, cross-tenant
      denied, federated default-denied, visibility-only allowlisted, invocation-only
      allowlisted, and fully allowlisted principals.
- [ ] **E2E-012 required** — Across two federated servers, perform discovery,
      manifest/schema pinning, invocation, notification, state recovery, and result
      retrieval.
- [ ] **E2E-013 required for interoperability claim** — Repeat the complete
      profile suite with independently developed caller and target
      implementations; a single implementation on two servers is integration
      evidence only.

## 15. Conformance-profile completion matrix

An implementation can claim a row only when all required tests in that row and
its prerequisites pass.

| Profile                     | Required test groups                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------- |
| Core Directory              | 1, 2, 3, applicable parts of 10–12 and 14                                                      |
| Jabber Search Compatibility | Core Directory plus 4                                                                          |
| Tool Discovery              | Core Directory plus 5–7, registration/retrieval fixtures from 6, and applicable security tests |
| Task Execution              | Tool Discovery plus 8 excluding optional interactive features                                  |
| Interactive Tasks           | Task Execution plus 8.3, 8.4, and advertised progress/cancellation/input behavior              |
| Self Registration           | 6.1, 6.2, 6.4, and applicable security tests                                                   |
| Administrative Provisioning | 6.1, 6.3, 6.4, and applicable security tests                                                   |
| Human Messaging             | 9 and applicable security/privacy tests                                                        |
| MCP bridge                  | Underlying XMPP profile(s) plus 13                                                             |

## 16. Coverage tracking template

Use one row per test ID when this plan is connected to the implementation:

| Test ID    | Level            | Automated test or evidence | Status     | Notes |
| ---------- | ---------------- | -------------------------- | ---------- | ----- |
| `DIR-001`  | Integration      |                            | Not mapped |       |
| `TASK-010` | Integration      |                            | Not mapped |       |
| `E2E-013`  | Interoperability |                            | Not mapped |       |
