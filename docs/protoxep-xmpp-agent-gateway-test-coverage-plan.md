# XMPP Agent Gateway Test Coverage Assessment and Improvement Plan

Assessment date: 2026-07-30.

Sources:

- `docs/protoxep-xmpp-agent-gateway.xml` revision 0.0.5;
- `docs/protoxep-xmpp-agent-gateway-test-plan.md`;
- current tests under `packages/agent-xmpp/`,
  `src/modules/xmpp-agent-gateway/`, `src/channels/`, and the relevant
  `container/agent-runner/` files.

This is a group-level assessment. Existing tests do not all carry ProtoXEP test
IDs, so an exact percentage of the 365 individual checks would still be
misleading. Progress is therefore reported against the 12 prioritized work
packages in this document; a package counts only after its acceptance criteria
are complete. As of the twenty-second implementation slice, all 12 packages are
complete (**100.0% plan coverage**) and all 5 P0 packages are complete
(**100.0% P0 coverage**).

## Verified baseline

The following suites were executed during this assessment:

| Surface                        |                            Result |
| ------------------------------ | --------------------------------: |
| `@agent-xmpp/protocol`         |               13 tests in 2 files |
| `@agent-xmpp/core`             |                8 tests in 2 files |
| `@agent-xmpp/gateway`          |             104 tests in 19 files |
| `@agent-xmpp/sqlite`           |                3 tests in 2 files |
| NanoClaw gateway/channel tests |              44 tests in 10 files |
| Bun container-runner tests     | 183 passed, 1 skipped in 28 files |
| Embedded Openfire E2E          |               20 live checkpoints |
| Federated Openfire E2E         |                4 live checkpoints |

Total freshly executed: 355 passing automated tests in 63 files, with one
intentional skip, plus 24 passing live E2E checkpoints.

The previously failing container-runner contract is now resolved:

- `container/agent-runner/src/formatter.test.ts` —
  `includes structured remote task arguments and schemas`.

Task admission now projects the registered tool as transport-neutral
`payload.operation` metadata, and `formatTaskMessage()` exposes that operation
without exposing JIDs, tenants, routes, or wire correlation. All 183 Bun tests
pass.

## Current coverage summary

Status meanings:

- **Strong** — important behavior has focused tests and at least one realistic
  integration path.
- **Partial** — representative behavior is tested, but required negative,
  recovery, race, or wire cases remain.
- **Minimal** — only a narrow or indirect assertion exists.
- **Missing** — no concrete current test was found.

| Protocol area                        | Status                        | Current evidence                                                                                                           | Important gaps                                                                              |
| ------------------------------------ | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Fixed namespaces and strict JSON     | Strong                        | `protocol.test.ts`, `schema.test.ts`, config tests                                                                         | Complete XML grammar matrix                                                                 |
| Component connection supervision     | Strong                        | `xmpp-component.test.ts`, `xmpp-keepalive.test.ts`, live Openfire outage                                                   | Transport confidentiality and credential rotation                                           |
| Gateway discovery                    | Strong                        | discovery codec tests, IQ handler tests, embedded E2E                                                                      | Directory-node `disco#info`, hidden/nonexistent equivalence across every entity             |
| Directory RSM and visibility         | Partial                       | codec paging test, embedded listing, federated default deny                                                                | Forward/backward boundary matrix, visibility-scoped counts, concurrent page stability       |
| Jabber Search                        | Partial                       | search plugin tests and embedded search                                                                                    | RSM search paging, visible-only counts, hidden-only queries over live policy                |
| Endpoint/tool discovery              | Strong happy path             | discovery codec tests and embedded E2E                                                                                     | Malformed/noncanonical nodes, old-version pinning after activation changes                  |
| Schema retrieval                     | Partial                       | canonical hash/unit tests and live input/output retrieval                                                                  | Mismatched-hash wire error, missing/invalid fields, full dialect and resource-budget matrix |
| Manifest validation/canonicalization | Strong                        | RFC 8785, duplicate-key, Unicode, vocabulary, dynamic-reference tests                                                      | Complete normative manifest-schema boundary table and homepage semantics                    |
| Registration immutability            | Strong                        | activation/pinning, task-lifetime retention, tombstone restore, restart persistence, and IQ registration tests             | Complete administrative IQ operation and authorization matrix                               |
| Task admission/replay                | Strong                        | atomic admission, restart durability, field-by-field conflicts, live dropped acceptance plus gateway restart and replay    | Advertised replay-window configuration and live reuse after expiry                          |
| Authorization and federation         | Strong policy core            | policy tests and four live federated checkpoints                                                                           | Per-operation cross-principal matrix and federated lifecycle after admission                |
| Event revisions/deduplication        | Strong at store/service level | exact increment, replay, conflict, gap recovery                                                                            | Live dropped/reordered/duplicated event scenarios and restart persistence                   |
| Task state/result recovery           | Strong first slice            | live second-resource state, retained result, unauthorized/unknown equivalence, focused cross-tenant equivalence            | Live expired/cross-tenant equivalence and every lifecycle event type                        |
| Interactive input                    | Partial                       | durable answer history, exact accepted-input replay, expiry settlement; stanza round trip                                  | Live input request/recovery/answer, authorization, replacement input, remaining races       |
| Cancellation                         | Partial                       | normative store transitions, immutable terminal winners, stanza round trip and durable outbound retry                      | Live authorization, repeated cancellation, and advisory-cancellation settlement races       |
| Deadlines                            | Partial                       | strict XEP-0082 admission, pre-admission expiry, atomic deadline settlement and notification                               | Live deadline expiry and a deterministic completion/deadline race                           |
| Terminal result semantics            | Partial                       | terminal freeze, `isError=true`, and live retained-result recovery                                                         | Output-schema rejection and every terminal race                                             |
| Human/task routing separation        | Strong                        | formatter, poll loop, immutable route, provenance, stable retry identity, consent/block policy, and embedded message tests | An enabled deployment still requires an authoritative block-aware enforcement point         |
| Error mapping/disclosure             | Partial                       | protocol-error/IQ tests plus live indistinguishable hidden-task errors                                                     | Attacker payload truncation and secret/stack-trace corpus                                   |
| Resource limits and rate limiting    | Minimal                       | pending-IQ cap, JSON worker bound, search cap                                                                              | Registration, schema, task, event, result, cold-start, and retention exhaustion             |
| Opaque model handles                 | Strong unit coverage          | store isolation and container MCP-tool tests                                                                               | Expiry and stale-handle coverage through the real container boundary                        |
| Runtime task contract                | Strong                        | arguments, pinned schemas, opaque ownership, and provider-prose isolation pass                                             | Full container-backed remote task execution                                                 |
| MCP bridge fidelity                  | Partial                       | ordinary MCP tool projection and structured result tests                                                                   | Explicit loss table, cursors, TTL, task-state mapping, metadata round trips                 |
| Presence/vCard                       | Strong                        | plugin, persistence, restart and embedded tests                                                                            | Public-profile disclosure boundaries and volatile/static capability distinction             |
| Security hardening                   | Partial                       | default deny, fail-closed permissions, handle isolation, XXE rejection, central logger secret redaction                    | External-library/server log review, prompt-injection treatment, confused-deputy attempts    |
| Privacy/accessibility/i18n           | Strong gateway coverage       | endpoint preparation, locale-independent search, payload-minimized logs, `xml:lang`, equivalent hidden errors/rate limits  | Deployment retention/timing checks and end-user client accessibility evidence               |
| Independent interoperability         | Missing                       | two Openfire domains use the same implementation                                                                           | A second independently developed caller or target                                           |

## Priority principles

The order below is based on failure impact, not ease:

1. prevent duplicate side effects and unauthorized task control;
2. prove accepted work remains recoverable across message loss and restart;
3. prove exactly one terminal outcome wins every race;
4. reject malformed or resource-exhausting wire input before admission;
5. expand browse/discovery completeness;
6. cover optional application and UX profiles.

## P0 — correctness and security gates

P0 should be completed before expanding lower-risk discovery or UI coverage.

### P0.0 Restore the task-runtime contract baseline — completed

Investigate the failing formatter test before adding new coverage:

1. Confirm the current canonical mailbox payload emitted by the gateway for
   `task_invoke`.
2. Decide the smallest transport-neutral schema projection the runtime needs to
   produce and validate a structured result. It must not expose JIDs, tenants,
   routes, or wire correlation.
3. Make the formatter and fixture agree on that canonical contract.
4. Keep the existing opaque-boundary and provider-prose isolation tests green.
5. Run the four focused Bun files and require all 89 tests to pass.

This is a real contract check, not a cosmetic stale assertion: the runtime must
receive enough pinned tool metadata to perform the task correctly, while the
gateway retains wire identity and authorization ownership.

Implemented: admission includes the safe registered operation projection,
formatting preserves it for the model, and all 183 Bun tests pass.

### P0.1 Live durable admission and recovery

The first live slice is implemented. The embedded Openfire suite now covers
`TASK-010`, `TASK-014`, `TASK-017`, `REC-001`, `REC-003`, `REC-005`,
`REC-007` through `REC-011`, `ROUTE-009`, `ERR-003`, `ERR-008`, `E2E-002`,
`E2E-004`, and `E2E-006` in named checkpoints.

Target tests:

- `TASK-010` through `TASK-019`;
- `REC-001` through `REC-011`;
- `E2E-002` through `E2E-006`.

Add to `packages/agent-xmpp/integration/e2e-embedded-gateway.ts`:

1. Send an invocation, allow the target to commit it, deliberately discard the
   first IQ result, and retry the byte-identical request ID and payload.
2. Assert the second response returns the same task ID and the runtime dispatch
   counter remains one.
3. Stop and recreate the gateway after admission, then recover `task-state`
   from a second resource of the same caller bare JID.
4. Drop the completed event and retrieve the exact retained terminal payload
   through `task-result`.
5. Query state and result as another bare JID, another tenant, and an
   unauthorized resource; compare the safe error condition and payload to an
   unknown task.
6. Query `task-result` while running and assert `unexpected-request`.

Add focused store/service tests for:

- replay retention being the maximum of replay window, task lifetime, and
  result retention;
- request-ID reuse with each individual fingerprint field changed;
- reuse after all promised retention has expired; and
- restart after database commit but before dispatch or IQ response.

Implemented in the second slice:

- repository reopen preserves the admitted task and single dispatch;
- identical replay is resolved before endpoint state and capacity checks;
- changes to tool, API version, manifest hash, arguments, or deadline conflict;
- caller and target bare JIDs independently scope the request ID;
- a live task retains replay identity even after the nominal replay window;
- terminal expiry permits the request ID to create new work; and
- a later task deadline extends task and replay retention.

Acceptance criteria:

- one side-effect counter increment;
- one durable task and one dispatch record;
- same task ID on identical retry;
- no dependence on lifecycle message delivery;
- recovery works from another authorized resource;
- unauthorized and nonexistent task lookups are indistinguishable.

### P0.2 Complete task transition and race matrix

Target tests:

- `LIFE-003` through `LIFE-019`;
- `INPUT-001` through `INPUT-014`;
- `CANCEL-001` through `CANCEL-007`;
- `DEADLINE-001` through `DEADLINE-005`;
- `STATE-001` through `STATE-006`;
- `E2E-007`.

Create table-driven tests around
`XmppAgentGatewayStore.commitTransition()` and the service action methods:

- every allowed source/destination transition;
- every forbidden source/destination transition;
- progress updates from each non-terminal state;
- identical event replay and conflicting same-revision replay;
- completion vs cancellation;
- completion vs deadline;
- failure vs cancellation;
- input answer vs cancellation;
- input answer vs terminal settlement;
- input expiry vs replacement input;
- repeated cancellation and repeated accepted input; and
- late runtime output after a terminal commit.

Add one live embedded scenario that drives:

1. `accepted → running → input_required`;
2. state recovery of the complete pending request after dropping the event;
3. schema-invalid and stale-revision answers;
4. an idempotent repeated valid answer;
5. cancellation racing completion; and
6. verification that only one immutable terminal result is queryable.

Use deterministic barriers or promises, not timing sleeps, to choose each race
winner.

Acceptance criteria:

- exactly one revision per committed transition;
- exactly one event per revision;
- no hidden revision gaps;
- terminal state and result never change;
- correct IQ errors for stale, expired, conflicting, or unauthorized actions.

### P0.3 Cross-principal authorization matrix

Target tests:

- `TASK-005`, `TASK-008`;
- `INPUT-003`, `CANCEL-001`, `REC-003`;
- `ERR-003`, `ERR-008`;
- `SEC-008`, `SEC-016`, `SEC-017`.

Build a shared authorization matrix fixture with:

- invoking full JID;
- another resource of the same bare JID;
- another local bare JID in the same tenant;
- another tenant;
- visibility-only federated principal;
- invocation-allowed federated principal;
- administrator; and
- unknown principal.

Apply the matrix to:

- directory and search;
- endpoint and tool information;
- manifest and schema retrieval;
- invocation;
- input;
- cancellation;
- state recovery;
- result recovery; and
- registration/admin operations.

Tests should compare semantic error objects and serialized safe payloads, not
error-message substrings. Add equivalent rate-limit bucket assertions where the
implementation exposes them.

Acceptance criteria:

- authorization always derives from authenticated bare JID and trusted policy;
- visibility never implies invocation;
- task knowledge never grants task control;
- hidden, unauthorized, expired, and unknown objects do not reveal existence.

### P0.4 Negative wire, identifier, and payload validation

Target tests:

- `ID-001` through `ID-018`;
- `JSON-001` through `JSON-009`;
- `EVENT-001` through `EVENT-008`;
- `ERR-001` through `ERR-013`;
- `SEC-006`, `SEC-007`.

Expand `task-stanza-codec.test.ts`, `agent-api-disco.test.ts`,
`protocol.test.ts`, and `schema.test.ts` with table-driven invalid inputs:

- endpoint JIDs with resources or invalid prepared forms;
- versions at 0, 1, 64, and 65 characters and every forbidden character class;
- empty, padded, noncanonical, invalid-UTF-8, and Unicode tool nodes;
- identifiers at 21, 22, 128, and 129 characters;
- missing, reordered, duplicated, or wrong-namespace XML children;
- wrong fixed media types and invalid XEP-0082 timestamps;
- adjacent character nodes, CDATA boundaries, XML entities, trailing JSON, and
  multiple JSON values;
- duplicate object names, lone surrogates, forbidden XML characters, excessive
  nesting, and pathological regex/schema input;
- every malformed lifecycle event type/payload combination; and
- unsafe XML external entity payloads.

Where practical, extract and execute the normative XSD/JSON Schema fixtures in
tests so the checked-in protocol artifacts and runtime validation cannot drift.

Acceptance criteria:

- every invalid case is rejected before task creation or digest calculation;
- error conditions match the ProtoXEP table;
- attacker-controlled JSON and host exceptions are not reflected.

## P1 — durability, pinning, and federated completeness

### P1.1 Immutable manifest lifecycle

Target tests:

- `REG-001` through `REG-019`;
- `ADMIN-001` through `ADMIN-013`;
- `MAN-001` through `MAN-008`;
- `E2E-001`, `E2E-008`, `E2E-009`.

Add:

- a normative manifest boundary matrix for every required field, maximum,
  extension rule, duplicate tool name, HTTPS homepage, and annotation absence;
- all administrative IQ operations and unauthorized variants;
- explicit activation of version B while a version-A task is running;
- exact old-version manifest/tool/schema/task/result checks;
- removal before and after result retention;
- tombstone restore with identical content and permanent conflict for changed
  content; and
- process restart preserving manifests, selected version, tombstones, and task
  pins.

### P1.2 Full federated lifecycle

Extend `e2e-federated-gateway.ts` beyond admission:

1. retrieve endpoint information, manifest, tool information, and schema;
2. invoke and receive a revisioned running/completed event;
3. deliberately lose one event;
4. recover state and terminal result;
5. repeat from another resource of the same remote bare JID;
6. exercise input and cancellation;
7. prove an invocation-only grant cannot read hidden schemas, and a
   visibility-only principal cannot invoke or control another caller's task;
8. revoke invocation after admission and document which retained operations
   remain authorized by policy.

This remains integration evidence because both ends use this implementation.
Label it accordingly.

### P1.3 Resource exhaustion and retention

Target tests:

- `SCHEMA-012`, `SCHEMA-015`;
- `JSON-008`;
- `ERR-006`;
- `SEC-006`, `SEC-009`, `SEC-010`;
- `E2E-010`.

Add deterministic configurable-limit tests for:

- manifest/schema/JSON/result byte limits;
- nesting, object/array member, string, and regex complexity;
- schema worker timeout and external-reference budget;
- pending IQ, active task, retained task, and input-request limits;
- registration, discovery, search, schema, invocation, progress, and input rate
  limits; and
- cold-start concurrency.

Assert bounded time, bounded memory where measurable, correct
`resource-constraint`, and zero partial persistence.

### P1.4 Discovery and RSM completeness

Target tests:

- `DIR-010` through `DIR-020`;
- `SEARCH-001` through `SEARCH-013`;
- `TOOL-001` through `TOOL-015`.

Add reusable RSM contract tests for directory, search, and tools:

- `max=0`, one-item, exact-page, final-page, and empty-page cases;
- `after`, `before`, and last-page traversal;
- server-capped maxima;
- stable first/last IDs;
- counts after visibility filtering;
- exact UTF-8 ordering with ASCII and Unicode tool names; and
- active-version changes between queries without mutating pinned collections.

## P2 — optional profiles and defense in depth

### P2.1 MCP bridge fidelity

Cover `MCP-001` through `MCP-012` with round-trip fixtures for:

- annotations and `_meta`, including absent and false values;
- structured and unstructured results;
- `isError=true`;
- MCP and XMPP cursor separation;
- task-state loss table;
- TTL/absolute-retention conversion; and
- explicit reporting of semantic loss.

### P2.2 Human delivery safety

Cover `MSG-011` through `MSG-019` and privacy route tests:

- consent and XEP-0191 blocking;
- blocking enforcement for ordinary direct chat as well as requester delivery;
- authoritative external-component block-state handling without presence or
  routing inference;
- disabled-by-default XEP-0114 deployment with explicit operator opt-in;
- provenance;
- crash after network send but before local delivery commit;
- duplicate delivery recognition;
- route-record minimization and task-equivalent access control; and
- proof that provider prose cannot escape a task session.

### P2.3 Privacy, i18n, accessibility, and operational security — completed

Add checks for:

- log redaction and payload minimization;
- documented archive/carbons/offline-storage behavior;
- `xml:lang` inheritance;
- confusable endpoint display;
- accessibility labels and non-color-only state;
- component transport configuration and credential rotation; and
- timing/rate-limit equivalence for hidden and nonexistent lookups.

These can combine automated policy tests, UI accessibility tests, and a short
operator verification checklist.

## Traceability and suite structure

Do not create one test per checklist item when one scenario proves a coherent
invariant. Instead:

1. add the covered ProtoXEP IDs to each new test name or a nearby
   `Covers:` comment;
2. maintain a small generated index from ID to test file/name;
3. allow one test to cover multiple IDs and one ID to have unit plus E2E
   evidence;
4. distinguish `unit`, `integration`, `live embedded`, `live federated`, and
   `independent interoperability`; and
5. fail CI if a required ID is marked covered but its referenced test no longer
   exists.

Recommended suite placement:

| Concern                             | Primary surface                   |
| ----------------------------------- | --------------------------------- |
| Pure identifier/JSON/schema rules   | `protocol` and `core` unit tests  |
| XML stanza shape and errors         | `gateway` codec/router unit tests |
| Atomic replay/state/retention       | `sqlite` and NanoClaw store tests |
| Authorization and orchestration     | NanoClaw service/policy/IQ tests  |
| Real routing, restart, and recovery | embedded Openfire E2E             |
| S2S policy and lifecycle            | federated Openfire E2E            |
| Provider/model isolation            | Bun container-runner tests        |
| Cross-implementation behavior       | separate interoperability harness |

## First implementation slice

Completed on 2026-07-29: **P0.0** is green and the live portion of **P0.1
Durable admission and recovery** is implemented. The gateway now proves that
an accepted task is replay-safe and recoverable when the acceptance or terminal
notification is discarded.

The first pull-request-sized slice should:

1. add controllable event/result dropping to the embedded E2E harness;
2. prove identical invocation retry returns one task and one dispatch;
3. recover state from a second resource;
4. recover a dropped terminal result through IQ;
5. add unauthorized/unknown recovery equivalence; and
6. attach the relevant `TASK-*`, `REC-*`, and `E2E-*` IDs to those tests.

The slice exposed two implementation defects, both fixed with regression
coverage: the model-facing invocation omitted the pinned operation schema, and
IQ error responses omitted the original request payload required by XMPP.

## Second implementation slice

Completed on 2026-07-29: the focused **P0.1** durability, replay precedence,
fingerprint, identity-scope, and retention matrix is implemented. Repository
restart preserves the admitted task and its one dispatch; retries cannot be
rejected merely because capacity or endpoint state changed after acceptance;
and replay identity is not swept while its task is still live.

This slice exposed and fixed three correctness defects:

1. replay lookup occurred after mutable admission checks, so an accepted retry
   could incorrectly fail after capacity or endpoint state changed;
2. replay rows could expire while their nonterminal task was still live, and a
   deadline later than result retention did not extend task retention; and
3. optional operation fields containing `undefined` reached strict canonical
   JSON serialization instead of being compacted at the model boundary.

The next priority is **P0.2 Complete task transition and race matrix**. The
remaining live expired/cross-tenant recovery equivalence belongs in its
negative-path expansion.

## Third implementation slice

Completed on 2026-07-29: the first focused **P0.2** transition, input replay,
and expiry slice is implemented.

Coverage added:

- all allowed and forbidden normative task-state transitions;
- immutable completion/failure/cancellation terminal winners;
- strict XEP-0082 deadline lexical, calendar, timezone, and expiry checks;
- atomic deadline and input-expiry settlement with the required emitted event;
- accepted-input replay with the original revision and no second dispatch,
  including after terminal settlement; and
- a migration that retains multiple historical input requests per task while
  enforcing at most one unanswered request.

The implementation audit also found four defects in the ProtoXEP and its
generated contracts. The
accepted-input idempotency requirement did not define replay identity,
retention, or the required replay response. The cancellation text also said
"cancellation committed first" where it needed to distinguish advisory state
`cancelling` from terminal settlement `cancelled`. In addition, the normative
manifest schema omitted the already-supported `agent.avatarUrl`, while
`agent.homepage` was described as HTTPS-only but accepted every URI scheme.
The XML, generated schemas, runtime validation, and checklist entries now
agree.

The next P0.2 slice is the live interactive-input scenario plus deterministic
input/cancellation, input/terminal, completion/deadline, and repeated
cancellation races.

## Fourth implementation slice

Completed on 2026-07-29: the live **P0.2** interactive-input and advisory
cancellation slice is implemented.

Coverage added:

- a real Openfire path from admission through `running`, `input_required`,
  complete pending-input state recovery, invalid and stale input errors,
  accepted-input replay, `cancelling`, completion, late terminal rejection,
  and retained result recovery;
- accepted-cancellation replay with the original revision and no second
  runtime dispatch, including when completion advances the task concurrently;
- changed cancellation fingerprints returning `conflict`;
- durable cancellation replay storage and its schema migration; and
- required-property input request schemas at the actual runtime mailbox seam.

The implementation audit found and fixed two important correctness defects.
First, runtime input requests validated the empty object as an instance of the
requested schema, which rejected normal required-property and primitive
schemas even though the schema itself was valid. Second, inbound cancellation
acceptance was not replayable: loss of `<cancel-accepted/>` turned an identical
retry into a stale-revision conflict and could dispatch cancellation more than
once.

The second defect also exposed a gap in the ProtoXEP. Cancellation said
"accepted exactly once" but did not define retry identity, retention, the
response to an identical retry, or behavior after later transitions. The
normative text and `CANCEL-003`/`CANCEL-008` checklist now specify those
requirements.

The next P0.2 slice is the remaining deterministic completion/deadline and
input/cancellation ordering matrix, followed by revision-gap recovery and
negative authorization expansion.

## Fifth implementation slice

Completed on 2026-07-29: the remaining focused **P0.2** deadline, input,
cancellation, and terminal ordering matrix is implemented.

Coverage added:

- both durable commit orders for input versus cancellation;
- input acceptance before terminal settlement and terminal settlement before
  input;
- deadline expiry before initial runtime dispatch;
- deadline expiry before a late runtime completion;
- rejection of a second input request while one remains pending; and
- input expiry winning before an attempted replacement request.

The implementation audit found and fixed three correctness defects:

1. deadline enforcement depended on the periodic sweep, so an expired task
   could still be dispatched or completed before the next sweep;
2. initial dispatch did not discard durable outbox rows for terminal tasks; and
3. a second runtime input request surfaced a SQLite uniqueness error instead
   of the protocol-level `conflict`.

The race review also found two ambiguous normative statements. “Terminal
settlement wins any race with input” contradicted first-durable-commit ordering,
and deadline expiry did not define when it became authoritative relative to
dispatch or another transition. The ProtoXEP and `LIFE-015`, `INPUT-011`,
`INPUT-013`, and `DEADLINE-003` now define exact commit-boundary behavior.

The next P0.2 slice is revision-gap recovery and negative lifecycle-event
handling, followed by the P0.3 cross-principal authorization matrix.

## Sixth implementation slice

Completed on 2026-07-29: the focused **P0.2** revision-gap, replay, and
negative lifecycle-event slice is implemented.

Coverage added:

- identical lifecycle-event replay preserves one durable event and revision;
- a changed event at an already committed revision is rejected without
  changing durable history;
- a received revision gap queries complete remote state and adopts an
  authoritative non-terminal or terminal snapshot;
- all six lifecycle payload types reject representative schema-invalid
  payloads before persistence;
- lifecycle stanza parsing rejects non-normal message types, duplicate event
  elements, revision zero, unknown event types, and malformed JSON; and
- malformed or conflicting recognized lifecycle messages are logged and
  dropped without leaking into ordinary chat delivery.

The implementation audit found and fixed a correctness defect at the XMPP
message boundary: lifecycle parse, schema, conflict, and unrecoverable-gap
errors escaped a fire-and-forget stanza callback as rejected promises. The
router now contains these peer protocol errors, logs them, and drops the
recognized lifecycle stanza. The codec also enforces the previously implicit
single-event and normal-message wire shape.

The ProtoXEP was incomplete about malformed recognized lifecycle messages. It
now explicitly requires whole-stanza drop and logging, prohibits fallback to
ordinary chat, and distinguishes malformed known-namespace events from
unsupported message extensions as required by RFC 6120. `EVENT-009` records
the new conformance obligation.

The next slice is **P0.3 cross-principal authorization**: same bare JID on
another resource, different local principal, tenant peer, unknown sender, and
federated principal across state, result, cancel, input, and lifecycle-event
surfaces.

## Seventh implementation slice

Completed on 2026-07-29: the **P0.3** cross-principal authorization matrix is
implemented.

Coverage added:

- visibility-only and invocation-only federated principals across directory,
  search, endpoint information, manifest retrieval, schema retrieval, and
  invocation;
- state recovery denial for another same-tenant bare JID, another tenant,
  federated peers, an administrator, an unknown principal, and the wrong target
  endpoint;
- state and result recovery from another resource of the immediate caller bare
  JID;
- cancellation and input denial without revision changes, followed by
  successful use from another caller resource;
- durable caller and notification identities derived from the authenticated
  sender rather than claimed invocation fields; and
- lifecycle-event authentication using target and caller bare JIDs while
  allowing different resources.

The implementation audit found and fixed a task-routing authorization defect.
Endpoint visibility was evaluated before every task IQ, which incorrectly made
visibility a prerequisite for invocation and for access to an already accepted
task. Task IQs now route before metadata visibility: new work is governed by
the independent invocation policy, while state, result, cancellation, and input
remain bound to the durable caller bare JID and target endpoint.

The ProtoXEP business rule was asymmetric: it said visibility did not imply
invocation but omitted the inverse. It now states that invocation permission
does not imply visibility, matching the independent-grant requirement in
`SEC-017`.

The live federated Openfire scenario now switches from a visibility-only grant
to an invocation-only grant and verifies both that directory results disappear
and that invocation succeeds. Its stale checkpoint total was also corrected so
the footer reports all six checks printed by the scenario.

The next slice is **P0.4 negative wire, identifier, and payload validation**,
starting with identifier boundaries and missing, duplicated, or
wrong-namespace task IQ children.

## Eighth implementation slice

Completed on 2026-07-29: the first **P0.4** negative wire and identifier slice
is implemented.

Coverage added:

- request identifier boundaries at 21, 22, 128, and 129 characters plus a
  forbidden-character case;
- API-version boundaries at 0, 1, 64, and 65 characters plus whitespace,
  slash, colon, and node-separator cases;
- exact Unicode tool-name preservation without normalization, XML-illegal
  character rejection, and padded, malformed, noncanonical, empty, and
  invalid-UTF-8 tool-node rejection;
- missing, reordered, duplicated, wrong-namespace, extra, and extra-attribute
  invocation children, plus the fixed JSON media type; and
- wire-level `bad-request` behavior that creates no task or dispatch and does
  not reflect the malformed JSON payload.

Implementation fixes:

- shared identifier validators now keep task IQ parsing, discovery-node
  encoding/decoding, manifest validation, and recovery identifiers aligned;
- task invocation parsing now enforces the normative XSD child order,
  cardinality, namespaces, attributes, identifier lengths, API-version
  grammar, tool-name XML legality, and fixed media type before admission;
- registration rejects invalid API versions and XML-illegal tool names before
  canonical digest calculation;
- malformed wire input is converted to bounded semantic `bad-request` text;
- `bad-request` and `internal-server-error` IQs omit the optional echoed request
  payload, preventing attacker-controlled JSON reflection; and
- unexpected host exceptions now map to generic `internal-server-error`
  instead of exposing their original message as a client `bad-request`.

RFC 6120 permits, but does not require, an IQ error to include the original
request child. The non-reflecting malformed-request behavior is therefore
standards-compatible and matches `ID-018`.

Progress after this slice:

- overall prioritized plan: **4/12 complete = 33.3%**;
- P0 correctness/security packages: **4/5 complete = 80.0%**;
- P0.4 invalid-input matrix groups: **4/10 complete = 40.0%** (identifier,
  API-version, tool-node/name, and invocation XML-shape groups).

The next P0.4 slice covers endpoint JID preparation, JSON character-node and
CDATA boundaries, lifecycle-event payload combinations, XEP-0082 wire
timestamps, and unsafe XML entity input.

## Ninth implementation slice

Completed on 2026-07-29: the second **P0.4** negative wire and payload slice is
implemented.

Coverage added:

- endpoint bare-JID resource rejection, structural invalid forms, NFC/case
  preparation, equivalent prepared-form comparison, and validation on every
  administrative endpoint operation;
- adjacent JSON character nodes, CDATA boundaries, predefined XML entity
  decoding, preservation of whitespace inside strings, and rejection of nested
  XML in JSON/event payloads;
- the complete cross-product of lifecycle event types and payload definitions,
  plus exact camel-case and unknown-member rejection;
- XEP-0082 UTC, fractional-second, timezone-offset, leap-day, impossible-date,
  missing-timezone, hour, and offset boundaries; and
- an XXE probe against the actual XMPP XML parser, proving that a DTD/external
  entity payload produces no stanza for application delivery or expansion.

Implementation fixes:

- registration now rejects non-normalized endpoint JIDs before canonical digest
  calculation;
- invocation rejects resource-qualified or otherwise invalid endpoint targets
  before task admission;
- all administrative endpoint operations validate the endpoint JID before
  storage access, while activation/removal also validate the API version;
- task deadlines, acceptance timestamps, and recovery-state timestamps now use
  one calendar-aware XEP-0082 validator instead of presence checks or a lexical
  regex that accepted impossible dates;
- host and worker-side JSON Schema evaluation now share that exact date-time
  format assertion; and
- lifecycle event parsing now rejects extra attributes and nested XML before
  JSON parsing and event-schema validation.

Standards review found no normative ProtoXEP defect in this slice. The
specification already requires normalized bare JIDs, XEP-0082/XML Schema
date-times, logical JSON character content, type-selected lifecycle schemas,
and XMPP Core's restricted-XML behavior. The fixes close implementation drift
from those requirements.

Progress after this slice:

- overall prioritized plan: **4/12 complete = 33.3%**;
- P0 correctness/security packages: **4/5 complete = 80.0%**;
- P0.4 invalid-input matrix groups: **8/10 complete = 80.0%**.

The endpoint group remains partially open because the current validator covers
the deployed normalized forms but does not claim a complete independent
PRECIS/IDNA2008 implementation for every internationalized RFC 7622 address.
The final P0.4 slice covers that residual plus JSON resource limits, pathological
schemas/regular expressions, and complete XSD-artifact execution against wire
fixtures.

## Tenth implementation slice

Completed on 2026-07-29: the third **P0.4** negative resource-boundary and
artifact-execution slice is implemented.

Coverage added:

- exact accepted/rejected boundaries for JSON byte length, decoded string
  length, nesting depth, aggregate object/array members, and invalid limit
  configurations;
- schema byte, structural-depth, node-count, pattern-length, evaluation-time,
  and outstanding-work limits;
- catastrophic regular-expression timeout and worker-replacement recovery;
- execution of both generated normative XSD artifacts through libxml2/Wasm,
  with one accepted wire fixture for every declared Agent API and Agent Task
  top-level element;
- XSD-negative fixtures for required attributes, child order, cardinality,
  identifier/version facets, enums, revisions, and fixed media types; and
- endpoint width/case mapping, final-domain-dot removal, IDNA A-label/U-label
  comparison, and DNS label-length boundaries.

Implementation fixes:

- invalid JSON limit options can no longer silently weaken or disable a bound;
- schema preflight now applies iterative depth/node checks before recursive
  canonicalization, bounds regular-expression size, and rejects invalid
  ECMA-262 patterns;
- schema evaluation now caps running plus queued work, and timeouts terminate
  and replace the affected worker;
- JSON and schema resource-limit failures are distinct from malformed input and
  map to `<resource-constraint/>`;
- resource-limit IQ errors no longer reflect the attacker-controlled request
  payload; and
- endpoint comparison now maps width before case/NFC processing, strips the
  RFC 7622 final domain dot, and compares equivalent IDNA A-label/U-label
  domains in a common U-label form.

Normative specification fix:

- the JSON encoding section and error table now explicitly require documented
  JSON/schema resource-limit and validation-time failures to use a bounded
  `<resource-constraint/>` error without reflecting the oversized payload.
  Previously the error table named only selected capacity cases, while
  `E2E-010` required a "correct" error for every documented limit; conforming
  implementations could therefore choose observably different errors.

The implementation defaults are now documented in
`docs/xmpp-agent-gateway-resource-limits.md`.

Progress after this slice:

- overall prioritized plan: **4/12 complete = 33.3%**;
- P0 correctness/security packages: **4/5 complete = 80.0%**;
- P0.4 invalid-input matrix groups: **9/10 complete = 90.0%**.

P0.4 remains open only for a complete RFC 7622 internationalized address
profile. The current implementation covers the deployed endpoint subset and
important PRECIS/IDNA mapping boundaries, but it still does not claim complete
IdentifierClass, contextual-rule, bidirectional-rule, IP-literal, and IDNA2008
conformance.

## Eleventh implementation slice

Completed on 2026-07-29: the **authoritative ProtoXEP 0.0.3
implementation-alignment** slice is implemented. The replacement specification
is the source of truth; its changes were applied to the implementation and
tests rather than reconciled against earlier implementation behavior.

Coverage added:

- application-level `agent.homepage` and `agent.avatarUrl` checks for a
  lowercase `https` scheme, non-empty host, and absent userinfo, independently
  of JSON Schema `format`;
- exact XEP-0082 instant comparison across timezone offsets and arbitrary
  fractional-second precision;
- admission and sweep boundaries where a deadline is less than one millisecond
  after the implementation clock;
- retention cleanup that does not delete a task before a fractional
  `retain-until` instant; and
- cancellation replay identity distinguishing an absent `<reason/>` from a
  present but empty element, including outbound stanza construction and inbound
  IQ parsing.

Implementation fixes:

- manifest registration no longer accepts HTTPS profile URIs containing
  embedded credentials;
- deadline and input-expiry enforcement no longer truncates through
  `Date.parse()`, `Date#getTime()`, or SQLite `datetime()`;
- task and invocation-replay retention no longer rounds advertised retention
  timestamps down to whole seconds; and
- empty cancellation reasons are preserved on both wire directions instead of
  being collapsed to absence.

Proposed normative amendment retained:

- the immediately preceding resource-limit proposal is the only change layered
  onto the authoritative replacement. The JSON encoding section and error table
  require bounded, non-reflecting `<resource-constraint/>` responses for
  documented JSON/schema size, complexity, pending-work, and validation-time
  limits.

Progress after this slice:

- overall prioritized plan: **4/12 complete = 33.3%**;
- P0 correctness/security packages: **4/5 complete = 80.0%**;
- P0.4 invalid-input matrix groups: **9/10 complete = 90.0%**.

## Twelfth implementation slice

Completed on 2026-07-29: the final **P0.4 RFC 7622 internationalized endpoint
address** slice is implemented. The authoritative ProtoXEP is unchanged.

Coverage added:

- UsernameCaseMapped PRECIS width, case, NFC, IdentifierClass, contextual, and
  bidirectional rules for endpoint localparts;
- the RFC 7622 examples that distinguish sharp-s, ordinary sigma, final sigma,
  forbidden compatibility characters, and forbidden symbols;
- valid and invalid CONTEXTJ/CONTEXTO cases for middle dot, Greek keraia,
  Hebrew punctuation, Katakana middle dot, join controls, and mixed Arabic
  digit sets in localparts and domain labels;
- IDNA2008 U-label/A-label conversion, contextual and bidirectional domain
  enforcement, alternate final label separators, label/hostname DNS limits,
  and malformed ACE labels; and
- IPv4 and bracketed IPv6 domainparts, including RFC 6874 zone identifiers,
  canonical IPv6 rendering, and malformed literal rejection.

Implementation fixes:

- localpart preparation no longer uses NFKC, which incorrectly converted
  prohibited compatibility characters such as U+2163 ROMAN NUMERAL FOUR into
  valid ASCII instead of rejecting the JID;
- symbol, contextual-rule, and bidirectional-rule violations are rejected
  before endpoint registration or task parsing;
- domain validation no longer relies on Node's URL conversion alone, which
  accepted IDNA2008-invalid contextual forms such as `a·b`; and
- valid RFC 7622 IPv6 domainparts are no longer rejected as malformed DNS
  labels.

Dependency selection:

- `precis-wasm@0.1.0` and `idn-hostname@15.1.10` are exact-pinned runtime
  dependencies with no install scripts;
- the older pure-JavaScript PRECIS candidate was not used because inspection
  found incorrect Greek-keraia and Katakana-middle-dot contextual rules.

Progress after this slice:

- overall prioritized plan: **5/12 complete = 41.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P0.4 invalid-input matrix groups: **10/10 complete = 100.0%**.

The next slice is **P1.1 Immutable manifest lifecycle**.

## Thirteenth implementation slice

Completed on 2026-07-29: the first **P1.1 immutable manifest storage
lifecycle** slice is implemented. The authoritative ProtoXEP is unchanged.

Coverage added:

- activation of version B while a version-A task is running, with the active
  lookup moving to B while exact manifest, tool, input-schema, task version,
  and manifest-hash pins remain on A;
- registration-status flags before and after terminal settlement;
- version and endpoint removal while a pinned task is non-terminal, including
  a live task whose nominal `retain-until` is already in the past;
- removal after terminal result retention has expired;
- permanent version/hash tombstones, conflict for changed content, and
  identical-content restoration; and
- restart persistence for the selected version, canonical manifests, hashes,
  tombstones, and inactive restored versions.

Implementation fixes:

- a non-terminal task now retains its exact manifest for its whole lifetime
  even when it runs beyond `retain-until`; previously both `remove-version`
  and `remove-endpoint` could remove that pinned manifest;
- `registration-status/@removable` now uses the same task-lifetime rule, so it
  no longer advertises an unsafe removal;
- terminal retention comparisons use the exact XEP-0082 comparator instead of
  SQLite `datetime()`, preserving timezone and arbitrary fractional-second
  precision; and
- endpoint removal now applies one consistent retention predicate to every
  version rather than a separate active-version special case.

Plan correction:

- P1.1 now targets `REG-001` through `REG-019`, including the authoritative
  `agent.avatarUrl` requirement introduced in ProtoXEP 0.0.3.

Progress after this slice:

- overall prioritized plan: **5/12 complete = 41.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 remains in progress: storage lifecycle and restart invariants are
  covered, while the complete administrative IQ operation/authorization
  matrix is the next sub-slice.

## Fourteenth implementation slice

Completed on 2026-07-30: the **P1.1 administrative provisioning IQ**
sub-slice is implemented. The authoritative ProtoXEP is unchanged.

Coverage added:

- the complete administrative IQ lifecycle: register two immutable versions,
  reject activation with a mismatched hash, activate, inspect status,
  deactivate, remove one version, and remove the endpoint;
- exact `registration-status` version/hash and `active`/`removable` response
  fields;
- denial of all six provisioning operations to a non-administrator without
  changing registration state;
- administrative registration of an endpoint other than the administrator's
  own JID;
- rejection of federated self-registration; and
- rejection of an otherwise-authorized registration addressed to an endpoint
  instead of the gateway.

Implementation fixes:

- `registration-status` no longer emits the undeclared
  `registration/@active-version` and `version/@removed` attributes. The active
  selection is now represented by the normative `version/@active` flag, so the
  response conforms to the authoritative embedded XSD;
- manifest registration now verifies that the IQ is addressed to the gateway
  before applying self-registration or administrative authority. Previously a
  valid sender could register through an IQ addressed to an endpoint; and
- the full provisioning path is now exercised through the real IQ policy and
  repository boundary, including safe `forbidden`, `item-not-found`, and
  `conflict` results.

Spec reconciliation:

- no ProtoXEP change was needed. The replacement document is internally
  consistent here: its XSD defines `registration/@jid` and per-version
  `id`/`active`/`removable`, with the selected version identified by
  `active='true'`. The implementation had retained non-normative response
  attributes and was corrected to the document.

Progress after this slice:

- overall prioritized plan: **5/12 complete = 41.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 remains in progress: the storage lifecycle, restart invariants, and
  administrative IQ/authorization matrix are covered; the normative manifest
  boundary matrix and real-XMPP lifecycle checks remain.

## Fifteenth implementation slice

Completed on 2026-07-30: the **P1.1 normative manifest boundary matrix**
sub-slice is implemented. The authoritative ProtoXEP is unchanged.

Coverage added:

- every required top-level, agent, implementation, and tool member;
- every declared string maximum, the 64-character API-version boundary, the
  2,048-character public-URI boundary, the endpoint-JID schema ceiling, and the
  4,096-tool maximum;
- manifest constants, patterns, minimum lengths, integer timeout constraints,
  and the default-timeout/maximum-timeout relationship;
- extension placement: URI-valued tool extension names are accepted, while
  top-level, agent, implementation, non-URI tool, uppercase-scheme, and unknown
  XMPP-extension members are rejected;
- duplicate tool names, permissions, and tags;
- exact preservation of absent MCP annotations and explicit `false` hints; and
- strict public HTTPS URI cases, including valid percent encoding and IPv6,
  plus malformed text that a WHATWG URL parser would otherwise normalize.

Implementation fix:

- public `agent.homepage` and `agent.avatarUrl` validation now checks the
  original wire value as RFC 3986 text before constructing a URL. It rejects
  raw spaces, controls, backslashes, non-ASCII URI characters, malformed
  percent escapes, empty ports, and fragments. Previously Node's URL parser
  normalized and accepted these values even though the ProtoXEP requires an
  absolute lowercase HTTPS URI whose HTTP components satisfy RFC 9110.

Spec reconciliation:

- no ProtoXEP change was needed. The prose deliberately requires application
  validation independently of the annotation-only JSON Schema `format`
  keyword, and the implementation was corrected to enforce that rule.

Progress after this slice:

- overall prioritized plan: **5/12 complete = 41.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 remains in progress: focused manifest, storage, restart, and
  administrative coverage is complete; real-XMPP immutable lifecycle and
  restart checks remain.

## Sixteenth implementation slice

Completed on 2026-07-30: the **P1.1 real-XMPP immutable manifest lifecycle**
sub-slice is implemented. The authoritative ProtoXEP is unchanged.

Coverage added:

- an authorized administrator registers manifest versions A and B through a
  real Openfire C2S session, activates each version, and verifies the returned
  SHA-256 hashes;
- a version-A task is admitted and dispatched before version B becomes active;
- a full gateway-process reconstruction reopens the persistent repository and
  proves that B remains selected while the exact A manifest, A input schema,
  running task state, API version, and manifest hash remain pinned;
- the restarted service completes the task against A's output schema, and the
  terminal state/result remain available with A-specific content;
- version-A removal returns `conflict` while the terminal task/result is
  retained, then succeeds after a deterministic retention sweep;
- a second gateway-process reconstruction preserves the removal tombstone:
  changed content for A remains a permanent conflict, while byte-equivalent A
  restores with the original hash without changing the active B pointer; and
- post-restart registration status proves A is inactive/removable and B is
  active/non-removable with both original hashes.

Test-harness fix:

- lifecycle IQ assertions now collect all same-ID responses for a bounded
  window. Openfire can emit a fallback `service-unavailable` alongside the
  external component's authoritative error, so selecting the matching gateway
  condition avoids arrival-order-dependent false failures.

Spec reconciliation:

- no ProtoXEP change was needed. Live results confirmed that hashes use the
  specified Base64 wire encoding, task pins are exposed by task-state rather
  than repeated on task-result, and an active manifest version is necessarily
  non-removable.

Progress after this slice:

- overall prioritized plan: **6/12 complete = 50.0%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 immutable manifest lifecycle: **complete**;
- the next slice is **P1.2 Full federated lifecycle**.

## Seventeenth implementation slice

Completed on 2026-07-30: **P1.2 Full federated lifecycle** is implemented.
The authoritative ProtoXEP is unchanged.

Coverage added:

- two independently configured Openfire servers now carry the complete
  discovery-to-result flow over a live S2S route;
- a visibility-authorized remote caller retrieves endpoint information, the
  immutable manifest and hash, tool information, and both pinned schemas;
- the visibility-only, invocation-only, and deny-by-default policy surfaces
  are tested independently, including hidden schema retrieval and safe
  `item-not-found` invocation errors;
- an admitted task is dispatched locally and emits revisioned running and
  completed notifications across federation;
- the `input_required` notification is deliberately dropped, the invoking
  resource disconnects, and another resource of the same remote bare JID
  recovers the complete pending request;
- a second remote bare JID with visibility permission cannot recover or
  control the first caller's retained task;
- invocation permission is revoked after admission: new invocation is denied,
  while the admitted caller retains task-scoped state recovery, input,
  cancellation, terminal-state recovery, and result retrieval;
- completion after advisory cancellation validates the pinned output schema,
  and the retained terminal state/result preserve the expected revision,
  version, hash, and structured content; and
- the suite explicitly labels these two-server checks as integration evidence,
  not independent implementation interoperability.

Implementation fixes:

- the federated integration runtime is now bound to the endpoint's `tenant-a`
  tenant. Previously it could test wire admission but target-side model actions
  derived a mismatched tenant and therefore could not exercise input or
  completion;
- the remote Openfire fixture now provisions a second principal so task-owner
  isolation is verified over the real federated route; and
- the echo fixture advertises and exercises progress, input, cancellation, and
  a pinned output schema rather than stopping at admission.

Plan correction:

- the earlier P1.2 wording incorrectly said that a visibility-only grant could
  not read hidden schemas. The ProtoXEP requires the same visibility decision
  to govern endpoint, manifest, tool, and schema retrieval. The plan now tests
  the correct independent cases: invocation-only cannot read hidden schemas,
  while visibility-only cannot invoke or control another caller's task.

Progress after this slice:

- overall prioritized plan: **7/12 complete = 58.3%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 immutable manifest lifecycle: **complete**;
- P1.2 full federated lifecycle: **complete**;
- the next slice is **P1.3 Resource exhaustion and retention**.

## Eighteenth implementation slice

Completed on 2026-07-30: **P1.3 Resource exhaustion and retention** is
implemented. The authoritative ProtoXEP is unchanged; no contradictory or
missing normative requirement was found in this slice.

Coverage added:

- configurable byte limits now cover invocation JSON, runtime progress and
  input objects, local/remote/recovered results, manifests, and schemas;
- iterative JSON tests cover cycles, nesting, member count, string length, and
  encoded UTF-8 size without unbounded recursive traversal;
- schema limits cover nesting, node count, regex size, unsupported
  vocabularies, the zero external-reference budget, worker queue capacity, and
  validation timeout;
- concurrent task admission proves active-task and retained-terminal-task caps,
  retention expiry, correct `resource-constraint`, and zero partial task,
  replay, or outbox persistence;
- pending input-request capacity is exercised transactionally and proves that a
  rejected transition writes neither task state, event, nor input request;
- fixed-window limits cover registration, discovery, search, schema retrieval,
  invocation, progress, input, and cold-start admission, using caller or
  endpoint subjects as appropriate, with deterministic clock-driven reset
  tests and a bounded subject map; and
- inbound and outbound pending IQ capacity is configurable and tested,
  including safe `resource-constraint` responses under concurrent inbound
  pressure.

Implementation fixes:

- active-task enforcement moved into the SQLite admission transaction. The
  previous service-side count/check sequence had a time-of-check/time-of-use
  race that could admit concurrent tasks beyond the configured limit;
- retained-terminal-task and pending-input limits are now enforced in the same
  transactions that would create their rows, preventing partial persistence;
- in-memory runtime values can no longer bypass JSON structural and byte
  limits merely because they did not arrive through the XML JSON parser;
- local, remote, and recovered results are bounded before output validation or
  persistence, so oversized results cannot consume schema-worker capacity or
  become terminal task state;
- all specified public request surfaces now use integrated operation-scoped
  rate limits and return the protocol-safe `resource-constraint` condition; and
- the component's formerly hard-coded pending-IQ limit is now controlled by
  `XMPP_MAX_PENDING_IQ_REQUESTS` and applies consistently to inbound and
  outbound requests.

Progress after this slice:

- overall prioritized plan: **8/12 complete = 66.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- P1.1 immutable manifest lifecycle: **complete**;
- P1.2 full federated lifecycle: **complete**;
- P1.3 resource exhaustion and retention: **complete**;
- the next slice is **P1.4 Discovery and RSM completeness**.

## Nineteenth implementation slice

Completed on 2026-07-30: **P1.4 Discovery and RSM completeness** is
implemented. The authoritative ProtoXEP is unchanged; its distinct tool-order
key and stable RSM item-ID requirements, and its immutable version-pinning
requirements, were already explicit.

Coverage added:

- reusable XEP-0059 codec coverage now exercises `max=0`, one-item,
  exact-page, final-page, empty-page, forward `after`, backward `before`,
  last-page `<before/>`, server-capped maxima, and correct `first`, `last`, and
  `count`;
- node-less and directory-node listings now share contract tests for stable
  normalized bare-JID ordering, endpoint-only items, human-readable names, and
  forward/backward/count-only pages;
- visibility is verified before directory/search ordering and counting, with
  independently authorized principals receiving counts that reveal no hidden
  endpoints;
- legacy and XEP-0004 search tests cover the advertised form, Unicode-aware
  case matching, localpart/name/title matching, octetwise ordering, all RSM
  page directions, server caps, and placement of the RSM set outside the
  result Data Form;
- tool discovery tests cover collection and tool identities/features, exact
  metadata and hash fields, preservation of absent/false annotations, encoded
  stable item IDs, and exact UTF-8 ordering across ASCII and Unicode names; and
- an integrated IQ test activates a newer manifest between queries and proves
  that both the old and new version-pinned tool collections remain independently
  retrievable and immutable.

Implementation fixes:

- tool listing no longer sorts by the Base64url-encoded tool node. Encoding is
  not order-preserving for arbitrary UTF-8, so the previous implementation
  could return Unicode tool names in the wrong normative order. RSM now accepts
  a distinct octetwise order key while preserving the complete encoded node as
  the cursor ID; and
- endpoint discovery now extracts the version from a tool-collection node
  before repository lookup. Previously an old pinned collection was resolved
  through the active manifest and stopped working as soon as a newer version
  became active.

Progress after this slice:

- overall prioritized plan: **9/12 complete = 75.0%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- all four P1 packages: **complete**;
- the next slice is **P2.1 MCP bridge fidelity**.

## Twentieth implementation slice

Completed on 2026-07-30: **P2.1 MCP bridge fidelity** is implemented.
`MCP-001` through `MCP-012` now have automated coverage. The authoritative
ProtoXEP is unchanged: its MCP mapping already states the required field
preservation, cursor separation, explicit loss reporting, and non-transparent
MCP Tasks semantics accurately.

Coverage added:

- ordinary projected MCP Tool objects preserve input/output schemas,
  annotations (including absent versus explicit `false`), `execution`
  `taskSupport`, `_meta`, and the separate XMPP task-feature extension;
- completed tool calls round-trip content-only and structured
  `CallToolResult` objects, including multiple content block types,
  `structuredContent`, explicit `isError` values, and result `_meta`;
- opaque unknown metadata is preserved but cannot alter the endpoint or tool
  selected by the trusted invocation closure;
- MCP tool-list cursor state is bridge-private and tested independently from
  XMPP RSM tokens;
- task fixtures explicitly map XMPP request ID, receiver-generated task ID,
  revision, creation/update timestamps, absolute retention, and the earlier
  enforceable MCP TTL;
- state tests collapse `accepted`, `running`, and `cancelling` to MCP
  `working`, and reverse mapping requires bridge-owned detail rather than
  inventing it; and
- the namespaced bridge metadata publishes the full creation, state,
  retention, polling/result, cancellation, and interactive-input loss table
  and always declares `transparentMcpTasks: false`.

Implementation fixes:

- remote-tool projection no longer drops annotations, `execution`, `_meta`, or
  XMPP task-feature metadata;
- the model-boundary sanitizer no longer recursively deletes fields named
  `jid`, `tenantId`, or similar from opaque schemas, MCP metadata, content, or
  structured results. It still removes those fields from trusted transport
  envelopes;
- completed remote calls no longer replace the complete MCP result with only
  `structuredContent`. The host now returns the retained `CallToolResult`, and
  the container bridge forwards its content blocks, `structuredContent`,
  `isError`, and `_meta` unchanged;
- endpoint discovery/description now keeps manifest model version, endpoint
  API version, implementation name/version, and MCP protocol revision as four
  distinct values; and
- model-facing tool listing now includes `execution`, `_meta`, and the
  separately declared XMPP feature object instead of silently narrowing the
  registered manifest.

Validation:

- focused Bun bridge tests: **11 passed**;
- complete Bun agent-runner suite: **189 passed, 1 skipped**;
- host suite: **1,256 passed**;
- package suites: **287 passed**;
- TypeScript builds and the separate Bun typecheck pass;
- all **7** generated ProtoXEP artifacts match the authoritative XML; and
- embedded Openfire end-to-end suite: **22 checks passed**.

Progress after this slice:

- overall prioritized plan: **10/12 complete = 83.3%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- all four P1 packages: **complete**;
- P2.1 MCP bridge fidelity: **complete**;
- the next slice is **P2.2 Human delivery safety**.

## Twenty-first implementation slice

Completed on 2026-07-30: **P2.2 Human delivery safety** is implemented.
`MSG-011` through `MSG-016`, `PRIV-006`, and `PRIV-007` now have automated
coverage. `MSG-019` now has automated coverage. `MSG-014`, `MSG-017`, and
`MSG-018` are not claimed for the current XEP-0114 deployment; enabling it does
not turn the implementation into a conforming Human Messaging deployment.

Authoritative-spec reconciliation:

- live Openfire investigation showed that a human's XEP-0191 block did not
  filter a stanza originated by the XEP-0114 virtual endpoint and did not
  expose an authoritative block-state change to the component. The former
  wording said direct delivery MUST honor blocking but did not define what an
  external component must do when the server does not enforce or expose it;
- authoritative ProtoXEP revision 0.0.5 requires a verified block-aware
  enforcement point for the virtual sender identity, explicitly says presence
  subscription or availability is not proof of an unblocked state, and
  requires fail-closed behavior when current block state is unknown; and
- the implementation-status section now accurately records stable delivery
  IDs, XEP-0461 provenance, at-least-once semantics, and the disabled-by-default
  NanoClaw XEP-0114 deployment.

Coverage added:

- requester routes are accepted only from the authenticated active XMPP
  session, capture the triggering message ID, and remain immutable after task
  admission;
- delivery uses the target endpoint JID as author, exposes only pending/sent
  outcome to the caller, and cannot be redirected by model output;
- explicit consent, blocked, and unknown-block-state cases prove that delivery
  fails closed unless an injected policy returns both consent and a known
  unblocked decision;
- delivery stanzas reuse one deterministic ID across retries, carry the same
  XEP-0359 origin ID, and attach XEP-0461 provenance to the triggering human
  message;
- a simulated crash after network send but before delivery-marker commit
  leaves the result pending, and the next sweep retries with the identical
  delivery identity before committing sent state;
- route persistence contains only channel, requester, thread, instance,
  delivery identity, source-message identity, and delivery time; task retention
  deletes the route through the task-owned cascade; and
- the Bun runner's task-session test is now explicitly traced to `MSG-011`,
  proving provider prose and model-selected message markup cannot escape the
  task-owned return path.

Implementation fixes:

- requester delivery is no longer wired into either NanoClaw production
  gateway construction path merely because a presence subscription exists.
  Until a deployment supplies an authoritative block-aware policy, the
  optional `delivery="requester"` mode is unavailable rather than unsafe;
- the XEP-0114 channel deployment now requires
  `XMPP_COMPONENT_ENABLED=1` in addition to component credentials, so merely
  retaining credentials cannot activate the non-conforming Human Messaging
  configuration;
- the local agents demo opts into XEP-0114 explicitly and no longer waits for
  requester delivery when no authoritative block-aware policy is configured;
- the reusable requester-delivery adapter now requires separate consent and
  authoritative blocking decisions and treats unknown block state as denial;
- the authenticated requester route is resolved before admission and is
  inserted in the same SQLite transaction as the task, replay record, and
  dispatch outbox row; an unavailable policy therefore creates no task, and a
  replay with a different route is rejected as a conflict;
- completed requester deliveries are durable, sweep-retryable records with a
  stable identity, instead of a one-shot best-effort side effect;
- a delivery failure no longer rolls back or hides the already committed task
  result; the caller receives a pending outcome and recovery continues;
- channel delivery now carries caller-supplied message and reply identifiers
  through the registry, XMPP bridge, stanza ID, XEP-0359 origin ID, and
  XEP-0461 reply element;
- session routing now binds delivery provenance to the latest matching
  authenticated human chat row and refuses a route without a source message;
  and
- legacy delivery rows receive deterministic IDs during migration but do not
  invent missing provenance, so they remain safely undeliverable.

Validation:

- host suite: **1,264 passed**;
- package suites: **289 passed**;
- complete Bun agent-runner suite: **189 passed, 1 skipped**;
- TypeScript builds and the separate Bun typecheck pass;
- all **7** generated ProtoXEP artifacts match the authoritative XML; and
- embedded Openfire end-to-end suite: **22 checks passed**.

Progress after this slice:

- overall prioritized plan: **11/12 complete = 91.7%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- all four P1 packages: **complete**;
- P2.1 MCP bridge fidelity: **complete**;
- P2.2 Human delivery safety: **complete**;
- the next and final slice is **P2.3 Privacy, i18n, accessibility, and
  operational security**.

## Twenty-second implementation slice

Completed on 2026-07-30: **P2.3 Privacy, i18n, accessibility, and operational
security** is implemented. The final work package combines automated gateway
invariants with an explicit operator checklist for server-, network-, and
client-dependent requirements.

Coverage added:

- central log tests cover `PRIV-004`, `PRIV-005`, and `SEC-011`, including
  nested credential fields, bearer tokens, error messages and stacks, and
  task-payload minimization;
- outbound ordinary chat and XEP-0004 question messages inherit a validated
  deployment-level BCP 47 `xml:lang`, covering `I18N-002`;
- the XML parser contract now has `SEC-007` regressions for undeclared entities
  and external-entity declarations;
- hidden and nonexistent endpoint discovery now has one wire-level
  `PRIV-009` / `SEC-009` test proving identical error payloads and the same
  principal/rate-limit class; and
- the operational checklist maps transport, component-secret rotation,
  external logging, retention, archives/carbons/offline storage, timing,
  end-to-end encryption decisions, language, confusable identities, and
  accessibility requirements to evidence that a deployment must retain.

Implementation fixes:

- the shared host logger now recursively redacts credential-shaped fields and
  inline bearer/key-value secrets before formatting operator output;
- task arguments, bodies, content, progress, results, and similar payload
  fields are omitted from structured operator logs instead of being serialized
  by default;
- `XMPP_XML_LANG` is validated at configuration load and propagated through
  both normal chat delivery and interactive question forms, while callers can
  still provide a per-message language;
- endpoint lookups that policy hides now consume the same discovery
  rate-limit bucket and emit the same `item-not-found` error subtree as
  nonexistent endpoints; and
- setup documentation now exposes the language setting and links the
  deployment checklist so manual requirements are not mistaken for automated
  gateway guarantees.

Operational boundary:

- NanoClaw has no end-user XMPP UI, so `A11Y-001` through `A11Y-006` remain
  client-deployment checks. The checklist requires labels, non-color-only
  states, normalized JID/security context for confusable names, deterministic
  focus, textual progress, and complete approval details;
- archive, carbons, offline storage, server logs, credential rotation,
  retention, end-to-end encryption, and statistically useful timing comparison
  depend on the selected server/client deployment and must be executed there;
  and
- **100.0% plan coverage means all 12 prioritized improvement packages have
  their required automated coverage or documented operational verification
  path. It does not mean all 365 conformance checks have been executed against
  every deployment.**

Authoritative-spec handling:

- `docs/protoxep-xmpp-agent-gateway.xml` remained unchanged; and
- no defect or ambiguity requiring escalation to the specialized spec-writing
  agent was found in this slice.

Validation:

- host suite: **1,267 passed**;
- package suites: **292 passed**;
- TypeScript build passes under Node 26; and
- the focused P2.3 suites pass **82 tests** across five files.

Progress after this slice:

- overall prioritized plan: **12/12 complete = 100.0%**;
- P0 correctness/security packages: **5/5 complete = 100.0%**;
- all four P1 packages: **complete**; and
- all three P2 packages: **complete**.

## Twenty-third implementation slice

Completed on 2026-07-31: the **Agent API retrieval production-to-contract
slice** closes the test seam that allowed hand-written XSD fixtures, unit
fixtures, and real gateway behavior to disagree.

TDD evidence:

- nine new handler cases first failed against the previous implementation;
- missing required schema versions, wrong IQ types, undeclared attributes,
  duplicate hashes, and unexpected children were incorrectly accepted;
- invalid schema directions and manifest versions were rejected through the
  hidden-object path instead of as malformed requests; and
- the same cases pass after moving strict retrieval parsing into the reusable
  gateway codec layer.

Coverage added:

- `SCHEMA-001` now includes exact required attributes, IQ type, direction,
  child cardinality, child namespace, and undeclared-content rejection;
- manifest retrieval now covers its `get` IQ type, optional version grammar,
  empty content model, and closed attribute set;
- actual production-built manifest and input/output schema response payloads
  are executed through the generated normative Agent API XSD;
- embedded Openfire rejects missing-version, wrong-IQ-type, and
  extra-attribute schema requests with `bad-request`; and
- the federated Openfire path independently rejects missing-version and
  wrong-IQ-type schema requests over S2S.

Implementation fixes:

- schema requests now use one strict codec that validates the complete wire
  shape before endpoint lookup or schema selection;
- manifest requests use the same shape validator and no longer accept a set IQ,
  unknown attributes, unexpected children, or malformed version pins;
- malformed retrieval requests consistently map to `bad-request` instead of
  succeeding or leaking through hidden-object behavior; and
- the handler consumes typed parsed tool, version, direction, and manifest-hash
  values rather than re-reading permissive XML attributes.

Authoritative-spec handling:

- `docs/protoxep-xmpp-agent-gateway.xml` remained unchanged; and
- no specification defect or ambiguity was found.

Validation:

- complete host and package suites: **1,588 passed**;
- gateway package: **183 passed**, including production XSD execution;
- TypeScript build passes under Node 26;
- all **7** generated ProtoXEP artifacts match the authoritative XML;
- embedded Openfire: **22 checks passed**; and
- federated Openfire: **13 checkpoints passed**.

Progress after this slice:

- overall prioritized plan coverage remains **12/12 = 100.0%**;
- production-to-XSD coverage now includes manifest and schema retrieval
  responses; and
- the next contract-hardening slice should apply the same strict request codec
  and production-XSD pattern to task recovery, cancellation, input, and
  administrative IQs.

## Twenty-fourth implementation slice

Completed on 2026-07-31: the **task-control strict wire-contract slice**
closes the permissive parsing gap for task recovery, cancellation, and input
submission.

TDD evidence:

- new codec tests first failed because no task-control request parsers existed;
- the previous handler accepted wrong IQ types, extra attributes and payloads,
  duplicate children, direct character data, and non-integer revisions before
  invoking task business logic; and
- all new cases pass after moving the complete request shapes into typed
  gateway codecs.

Coverage added:

- state and result recovery now cover IQ type, single-payload cardinality,
  closed attributes, empty content, and opaque task identifiers;
- cancellation now covers exact attributes, non-negative integer revisions,
  optional single reason content, and rejection of duplicate or foreign
  children;
- input submission now covers exact attributes, exactly one JSON input child,
  opaque task/request identifiers, revision grammar, media type, and strict
  JSON parsing;
- actual production-built invocation, acceptance, recovery, cancellation,
  input, state, and result payloads are executed through the generated
  normative task XSD; and
- embedded Openfire now rejects malformed state, cancellation, and input IQs
  with `bad-request` over a real XMPP connection.

Implementation fixes:

- **task recovery no longer accepts set IQs, undeclared attributes, extra IQ
  payloads, or non-empty request elements**;
- **cancellation no longer coerces missing, fractional, negative, or invalid
  revisions through `Number(...)` into the service layer**;
- **input submission no longer silently selects the first of duplicate input
  children or accepts undeclared wire content**;
- **all three handler branches consume typed parsed values instead of
  re-reading permissive XML nodes**; and
- malformed task-control requests consistently become `bad-request` before
  authorization or task-state lookup.

Authoritative-spec handling:

- `docs/protoxep-xmpp-agent-gateway.xml` remained unchanged; and
- no specification defect or ambiguity was found in this slice.

Validation:

- complete host and package suites: **1,592 passed**;
- gateway package: **187 passed**, including production task-XSD execution;
- TypeScript XMPP build passes under Node **26.5.0**;
- all **7** generated ProtoXEP artifacts match the authoritative XML; and
- embedded Openfire: **22 checks passed**, including the new task-control
  negative cases.

Progress after this slice:

- overall prioritized plan coverage remains **12/12 = 100.0%**;
- production-to-XSD coverage now includes the complete task IQ payload family;
  and
- the next contract-hardening slice should apply strict request codecs and
  production-XSD validation to administrative IQs.

## Definition of done

The coverage improvement effort is complete when:

- every required checklist ID for the claimed profiles has at least one
  automated test or a justified operational/interoperability check;
- every security, replay, state-transition, and recovery invariant has both a
  focused test and at least one real XMPP path;
- embedded and federated suites remain deterministic and report named
  checkpoints;
- container-runner task-isolation tests run in the standard CI environment;
- protocol artifacts and runtime validators are checked for drift;
- no test labels integration evidence as independent interoperability; and
- the generated ID-to-test index has no stale references.
