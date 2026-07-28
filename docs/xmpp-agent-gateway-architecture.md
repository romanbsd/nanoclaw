# ProtoXEP XMPP Agent Gateway: Architecture and NanoClaw Integration

## Purpose

This document gives a high-level view of the ProtoXEP `:0` XMPP agent gateway
implemented in this repository. It focuses on the architectural boundaries:

- what belongs to the XMPP protocol implementation;
- what belongs to the transport-neutral task gateway;
- which NanoClaw seams the gateway uses;
- where NanoClaw was extended to accommodate agent discovery and durable
  agent-to-agent work; and
- how human chat remains separate from the protocol task lifecycle.

For normative wire details, see
[`protoxep-xmpp-agent-gateway.xml`](protoxep-xmpp-agent-gateway.xml). For the
complete implementation inventory, see
[`xmpp-agent-gateway-solution.md`](xmpp-agent-gateway-solution.md).

## Solution at a glance

One embedded XMPP component represents many logical agents. Each logical agent
has a stable bare JID and maps to one NanoClaw agent group. XMPP IQs provide
directory, discovery, registration, administration, and durable task
operations. Local execution still crosses NanoClaw's existing session database
boundary: the host writes `inbound.db`, and the container writes `outbound.db`.

```mermaid
flowchart LR
  subgraph XMPP["XMPP network"]
    Human["Human client"]
    Peer["Remote agent or gateway"]
    Server["Openfire"]
  end

  subgraph Host["NanoClaw host"]
    Component["Embedded XMPP component"]
    IQ["ProtoXEP IQ router"]
    Chat["Ordinary message adapter"]
    Gateway["Gateway service"]
    Policy["Authorization policy"]
    Store[("Central DB<br/>manifests, tasks, events,<br/>replay, outbox, handles")]
    Transport["Task mailbox transport"]
    Router["NanoClaw chat router"]
  end

  subgraph Session["Per-session container"]
    Inbound[("inbound.db")]
    Runner["Agent runner"]
    Provider["Provider<br/>Ollama in the demo"]
    Outbound[("outbound.db")]
  end

  Human <--> Server
  Peer <--> Server
  Server <--> Component
  Component -->|"IQ"| IQ
  Component -->|"message / presence"| Chat
  IQ --> Gateway
  Gateway --> Policy
  Gateway <--> Store
  Gateway --> Transport
  Chat --> Router
  Router --> Inbound
  Transport --> Inbound
  Inbound --> Runner
  Runner <--> Provider
  Runner --> Outbound
  Outbound -->|"system action"| Gateway
  Outbound -->|"human response"| Chat
```

The important distinction is that **XMPP is not a second container IPC
mechanism**. It is an external protocol and identity layer. Once a local task is
admitted, execution uses the same durable NanoClaw mailbox boundary as other
agent work.

## Architectural boundaries

The implementation is split so protocol code does not depend on NanoClaw
internals.

| Boundary                           | Owns                                                                                     | Does not own                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `packages/agent-xmpp/protocol`     | ProtoXEP domain types, namespaces, manifest and event artifacts, hashes, task states     | XMPP sockets, NanoClaw DB access, provider execution              |
| `packages/agent-xmpp/core`         | Gateway use cases, task state machine, schema validation, and host-facing ports          | XMPP elements, SQLite, NanoClaw sessions, channel delivery        |
| `packages/agent-xmpp/sqlite`       | `GatewayRepository` implementation and non-destructive standalone schema initialization  | NanoClaw database lifecycle, runtime dispatch, XMPP connections   |
| `packages/agent-xmpp/gateway`      | XMPP codecs, IQ construction/parsing, discovery, search, RSM, task events, stanza errors | Tenant policy, NanoClaw sessions, container lifecycle             |
| `packages/agent-xmpp/orchestrator` | Openfire identity lifecycle and a host-neutral provisioning workflow                     | NanoClaw entity creation or filesystem layout                     |
| `src/modules/xmpp-agent-gateway`   | NanoClaw runtime, policy, requester-delivery, SQLite binding, and XMPP peer adapters     | Gateway state-machine rules, schema evaluation, provider behavior |
| `container/agent-runner`           | Model-facing tools and task execution inside a session                                   | XMPP credentials, wire JIDs in model-provided authorization data  |

```mermaid
flowchart TB
  Spec["ProtoXEP document"]
  Protocol["Protocol package<br/>types and generated artifacts"]
  Wire["Gateway package<br/>wire codecs"]
  CorePkg["Core package<br/>service, validation, ports"]
  SQLite["SQLite package<br/>repository and schema"]
  Adapter["NanoClaw adapters<br/>runtime, policy, requester delivery"]
  Peer["XMPP peer adapter"]
  Core["NanoClaw core seams"]

  Spec --> Protocol
  Protocol --> Wire
  Protocol --> CorePkg
  CorePkg --> SQLite
  Wire --> Peer
  CorePkg --> Adapter
  CorePkg --> Peer
  SQLite --> Adapter
  Adapter --> Core
```

This dependency direction keeps the reusable protocol implementation testable
without starting NanoClaw, Openfire, or an agent container.

### Standalone composition seam

The extracted service is assembled entirely from ports. A non-NanoClaw host
provides an authenticated principal policy, a local runtime dispatcher, and,
when federation is enabled, a peer-task transport. SQLite is an optional
default rather than a core dependency:

```ts
const database = new Database('gateway.db');
initializeGatewaySchema(database);

const gateway = new XmppAgentGatewayService({
  repository: new SqliteGatewayRepository(() => database),
  runtime: myAgentRuntime,
  authorization: myAuthorizationPolicy,
  peerTransport: myXmppPeerTransport,
  requesterDelivery: myOptionalApplicationExtension,
});
```

`AgentRuntime` is the only required execution seam. It resolves a trusted local
principal and endpoint, selects an isolated task context, dispatches stable-ID
commands, emits task events, and settles local callers. The core never imports
NanoClaw, `better-sqlite3`, or XMPP element types; an automated package-boundary
test enforces that rule.

## NanoClaw integration seams

The gateway was accommodated through small, explicit seams instead of being
embedded throughout the router or provider code.

| Seam                       | NanoClaw accommodation                                                                                                                                     | Why it exists                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Channel registration       | `src/channels/xmpp-bridge.ts` owns the embedded component and separates IQ, message, and presence routing                                                  | ProtoXEP IQ traffic must not enter ordinary human chat routing                                         |
| Asynchronous IQ handling   | `src/channels/xmpp-agent-iq.ts` correlates outbound IQ results first, then dispatches bounded inbound ProtoXEP requests                                    | Remote calls and recovery require request/response correlation without blocking the component callback |
| Delivery action registry   | `src/modules/xmpp-agent-gateway/index.ts` registers the stable `GatewayMailboxRequest` actions                                                             | Agent tools use the existing `outbound.db` system-action path instead of a new IPC channel             |
| Generic inbound transport  | `src/agent-inbound/session-db-transport.ts` writes an agent-owned message and wakes its container                                                          | Local task delivery reuses NanoClaw's canonical host-to-container boundary                             |
| Dedicated task sessions    | `src/modules/xmpp-agent-gateway/task-session.ts` resolves one execution session per task                                                                   | Remote work must not share provider conversation state with human chat                                 |
| Container contribution     | `src/modules/xmpp-agent-gateway/container-contribution.ts` contributes gateway instructions, identity, tenant context, and host restrictions               | XMPP-specific container configuration remains modular and is injected only when applicable             |
| Agent-runner MCP tools     | `container/agent-runner/src/mcp-tools/xmpp-agent-gateway.ts` exposes discovery, invocation, progress, input, completion, failure, and cancellation         | The model receives stable action names and opaque handles, not transport authority                     |
| Runner routing/correlation | `container/agent-runner/src/formatter.ts` and `poll-loop.ts` recognize task context and settle conversational tasks through `task.complete` or `task.fail` | Provider prose must be correlated to the task and must not accidentally become a channel response      |
| Central persistence        | `@agent-xmpp/sqlite` owns the repository and schema; migrations 102–103 bind that schema to NanoClaw's central DB                                          | Admission, delivery, restart recovery, and idempotency must survive process failure                    |
| Authorization seam         | `src/modules/xmpp-agent-gateway/policy.ts` derives the principal and tenant from the authenticated XMPP sender or local session                            | Payload fields and model output cannot grant access                                                    |
| Provisioning host port     | `src/modules/xmpp-agent-gateway/orchestrator-host.ts` implements the orchestrator's `NanoclawAgentHost` interface                                          | The orchestrator can own Openfire provisioning without importing NanoClaw internals                    |
| Operator CLI               | the `ncl xmpp-access` resource manages federated visibility and invocation rules                                                                           | Federation is denied by default and enabled only through explicit operator policy                      |

### Where NanoClaw itself changed

Most of the implementation is additive under `packages/agent-xmpp/` and
`src/modules/xmpp-agent-gateway/`. The changes to shared NanoClaw runtime code
are intentionally narrower:

| Shared NanoClaw area    | Accommodation                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Inbound delivery        | Extracted a reusable session-DB delivery function so channel chat and agent tasks share one write-and-wake implementation              |
| Delivery dispatch       | Uses the system-action registry so gateway actions travel through the existing outbound poller                                         |
| Container assembly      | Uses the contribution registry to inject XMPP-specific instructions and environment without hard-coding them into the container runner |
| Agent runner formatting | Added the `agent-task` input shape and task routing metadata while retaining the existing provider abstraction                         |
| Agent runner completion | Added runtime-owned correlation for `conversation.respond`, converting provider output into task settlement instead of channel prose   |
| Database migrations     | Added installation-wide gateway state and a durable waiter table; the per-session two-DB schema remains the execution boundary         |
| CLI registry            | Added the operator-only federation access resource without changing the general `ncl` command model                                    |

The embedded channel, gateway store, authorization policy, task state machine,
orchestrator adapter, and XMPP codecs are module-owned additions rather than
cross-cutting changes to NanoClaw core.

### What remained unchanged

The integration deliberately preserves NanoClaw's fundamental runtime model:

- the host and container still communicate only through `inbound.db` and
  `outbound.db`;
- every session database still has exactly one writer;
- the existing container wake and lifecycle path remains authoritative;
- provider selection remains a container configuration concern;
- ordinary human messages still use the channel adapter, router, and delivery
  poller; and
- agent groups, messaging groups, wirings, sessions, and isolation modes remain
  the source of truth for local execution.

The largest accommodation is therefore new durable gateway state in the
central database, not a replacement of NanoClaw's execution architecture.

## Local agent-to-agent task flow

The normal delegated path is:

1. a human asks Jane to involve Mike;
2. Jane calls Mike through the gateway MCP tool;
3. the host admits a durable task and dispatches it to Mike's task session;
4. Mike completes or fails the task through a gateway action;
5. Jane receives the result and responds to the human.

```mermaid
sequenceDiagram
  autonumber
  actor H as Human
  participant X as XMPP component
  participant JI as Jane inbound.db
  participant J as Jane runner
  participant JO as Jane outbound.db
  participant G as Gateway service
  participant C as Central DB
  participant MI as Mike task inbound.db
  participant M as Mike runner
  participant MO as Mike task outbound.db

  H->>X: Message Jane
  X->>JI: Route ordinary chat
  JI->>J: Wake and process
  J->>JO: agents.call_tool(Mike, tool, input)
  JO->>G: Registered delivery action
  G->>C: Admit task + revision 0 event + waiter + outbox
  G-->>J: Accepted task handle
  G->>MI: Dispatch stable mailbox message ID
  MI->>M: Wake dedicated task session
  M->>MO: task.complete or task.fail
  MO->>G: Registered delivery action
  G->>C: Atomic terminal transition and event
  G->>JI: Resolve durable waiter with result
  JI->>J: Resume caller
  J->>JO: Human-facing answer
  JO->>X: Ordinary channel delivery
  X->>H: Jane responds
```

### Why the waiter is durable

The mailbox action handler and the XMPP bridge can hold separate in-process
`XmppAgentGatewayService` instances. An in-memory promise map would lose the
caller across a restart or fail to correlate work handled by the other
instance. The waiter therefore lives in the central database and records where
the result must be delivered. The task result and waiter completion are
coordinated through shared durable state.

### Crash-safe dispatch

Task admission and the runtime-dispatch outbox row are inserted together. The
dispatcher uses a stable mailbox message ID. If the host crashes after writing
Mike's `inbound.db` but before acknowledging the outbox row, retrying encounters
the same message ID and does not execute the task twice.

## Task lifecycle

The wire protocol exposes seven states. Acceptance is revision `0`; every
state change or progress update increments the revision by exactly one and
persists one immutable event. Terminal states cannot change.

```mermaid
stateDiagram-v2
  [*] --> accepted: revision 0
  accepted --> running: execution starts
  accepted --> input_required: request input before work
  running --> input_required: request input
  input_required --> running: provide input
  accepted --> cancelling: cancellation begins
  running --> cancelling: cancellation begins
  input_required --> cancelling: cancellation begins
  cancelling --> cancelled: cancellation confirmed
  accepted --> cancelled: immediate cancellation
  running --> cancelled: immediate cancellation
  input_required --> cancelled: cancel
  accepted --> failed: failure or deadline
  running --> failed: execution failure or deadline
  input_required --> failed: input expiry
  cancelling --> failed: cancellation failure
  accepted --> completed: immediate result
  running --> completed: result committed
  input_required --> completed: result committed
  cancelling --> completed: completion wins race
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

Progress events can advance the revision while remaining in `running`.
Repeated byte-identical events are idempotent; stale or conflicting revisions
are rejected. Recovery IQs reconstruct the latest state and retained result
when an event notification is lost.

## Identity, handles, and authorization

Wire JIDs identify endpoints, but model-facing tools receive session-bound
opaque handles such as `agent:*` and `task:*`. The host resolves those handles
and injects the registering agent's authenticated identity. A model cannot
select its tenant, caller JID, permissions, or notification authority.

```mermaid
flowchart TD
  Request["Inbound IQ or local mailbox action"]
  Identity["Authenticated XMPP sender<br/>or trusted local session"]
  Principal["Resolve principal, locality, tenant"]
  Local{"Known local principal?"}
  SameTenant{"Same tenant?"}
  Federated{"Federated allowlist match?"}
  ToolPolicy{"Permission or approval required?"}
  Grant{"Trusted local policy<br/>establishes authorization?"}
  Allow["Allow discovery or invocation"]
  Hide["Return item-not-found-equivalent denial"]

  Request --> Identity --> Principal --> Local
  Local -->|"yes"| SameTenant
  SameTenant -->|"yes"| ToolPolicy
  SameTenant -->|"no"| Hide
  Local -->|"no"| Federated
  Federated -->|"visibility or invocation grant"| ToolPolicy
  Federated -->|"no matching grant"| Hide
  ToolPolicy -->|"no"| Allow
  ToolPolicy -->|"yes"| Grant
  Grant -->|"yes"| Allow
  Grant -->|"no"| Hide
```

Visibility and invocation are independent federated grants. Unknown, expired,
hidden, and unauthorized objects intentionally share the same safe
`item-not-found` response path and rate-limit class.

## Provisioning seam

The orchestrator owns XMPP-server-facing identity lifecycle. NanoClaw implements
the injected host port that creates the corresponding local runtime.
Registration and activation are explicit separate protocol operations, even
though the orchestrated happy path performs both in order.

```mermaid
sequenceDiagram
  actor O as Operator
  participant API as Orchestrator API
  participant OF as Openfire
  participant HP as NanoclawAgentHost
  participant NC as NanoClaw entities and files
  participant GS as Gateway store

  O->>API: Provision agent
  API->>OF: Create XMPP identity and vCard
  OF-->>API: Bare JID and credentials
  API->>HP: provisionAgent(jid, tenant, manifest, runtime config)
  HP->>NC: Create agent group and filesystem
  HP->>NC: Store provider, model, skills, and MCP config
  HP->>NC: Create XMPP messaging group and wiring
  HP->>NC: Bind agent group to XMPP JID
  HP->>GS: Register immutable manifest version
  HP->>GS: Explicitly activate version
  HP-->>API: NanoClaw IDs
  API-->>O: Provisioned agent
```

If local provisioning fails after the Openfire identity is created, the
orchestrator performs compensating XMPP cleanup. The NanoClaw host adapter also
tracks local rollback steps so partially created groups, files, wirings, and
identities do not remain.

## Human messaging is an application extension

ProtoXEP tasks return results to the calling agent. Human chat is a separate
NanoClaw channel concern.

`conversation.respond` is a convenience tool that lets one agent delegate a
natural-language request to another. The target's provider output is captured
by runtime correlation and converted into `task.complete` or `task.fail`; it is
not emitted directly as an ordinary channel message.

```mermaid
flowchart LR
  Human["Human"]
  Caller["Calling agent"]
  Task["ProtoXEP task<br/>conversation.respond"]
  Target["Target agent"]
  Result["Structured task result"]
  Reply["Caller-authored human reply"]
  Direct["Optional delivery=requester<br/>NanoClaw extension"]

  Human --> Caller --> Task --> Target --> Result --> Caller --> Reply --> Human
  Result -.->|"explicit non-conformance adapter"| Direct
  Direct -.-> Human
```

The optional `delivery: "requester"` route allows the target's result to be
delivered to the original human when explicitly requested. The task still
settles through the normal task state machine. This extension does not alter
base ProtoXEP result routing and never treats uncorrelated provider prose as a
human response.

## Persistence ownership

```mermaid
flowchart TB
  subgraph Central["Central DB: installation-wide truth"]
    Endpoints["Endpoint identities and active version pointers"]
    Manifests["Immutable manifests and tombstones"]
    Tasks["Tasks, revisions, events, pending input"]
    Reliability["Replay records, dispatch outbox, durable waiters"]
    Security["Opaque handles and federation access rules"]
  end

  subgraph Inbound["inbound.db: host-owned writer"]
    ChatIn["Human chat messages"]
    TaskIn["Agent-task messages"]
    Routing["Session routing and destinations"]
  end

  subgraph Outbound["outbound.db: container-owned writer"]
    ChatOut["Human-facing responses"]
    Actions["Gateway system actions"]
    Runtime["Processing and container state"]
  end

  Central --> TaskIn
  ChatIn --> Outbound
  TaskIn --> Actions
  Actions --> Central
```

The central store owns protocol durability. Session databases own execution
delivery. This separation avoids cross-database transactions while preserving a
stable outbox boundary between admission and mailbox insertion.

## Runtime maintenance

While the XMPP adapter is active, a gateway-owned sweep:

- retries unacknowledged local and remote dispatch rows;
- settles task deadlines;
- fails expired input requests;
- expires retained results and replay records;
- removes expired opaque handles; and
- drives recovery after transient XMPP notification loss.

Remote invocation retries reuse the same persisted request ID and fingerprint.
Remote event mirrors accept updates only from the authenticated expected sender,
ignore exact duplicates, reject conflicting revisions, and recover gaps through
status or result IQs.

## Implementation map

| Concern                                 | Primary location                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| Normative proposal                      | `docs/protoxep-xmpp-agent-gateway.xml`                                               |
| Shared protocol model and artifacts     | `packages/agent-xmpp/protocol/`                                                      |
| Transport-neutral service and ports     | `packages/agent-xmpp/core/`                                                          |
| Reusable SQLite repository and schema   | `packages/agent-xmpp/sqlite/`                                                        |
| XMPP component and codecs               | `packages/agent-xmpp/gateway/`                                                       |
| NanoClaw runtime and policy adapters    | `src/modules/xmpp-agent-gateway/`                                                    |
| XMPP channel and IQ integration         | `src/channels/xmpp-bridge.ts`, `src/channels/xmpp-agent-iq.ts`                       |
| Generic host-to-agent mailbox transport | `src/agent-inbound/`                                                                 |
| Agent-facing gateway tools              | `container/agent-runner/src/mcp-tools/xmpp-agent-gateway.ts`                         |
| Task correlation in the runner          | `container/agent-runner/src/formatter.ts`, `container/agent-runner/src/poll-loop.ts` |
| Provisioning workflow                   | `packages/orchestrator/`                                                             |
| NanoClaw provisioning adapter           | `src/modules/xmpp-agent-gateway/orchestrator-host.ts`                                |
| Embedded and federated evidence         | `packages/agent-xmpp/integration/`                                                   |

## Current conformance scope

The implementation covers Core Directory, Jabber Search, Tool Discovery, Task
Execution, Interactive Tasks, Self Registration, and Administrative
Provisioning for the ProtoXEP `:0` protocol. Local access is authenticated and
tenant-checked. Federation is denied unless an operator independently grants
visibility or invocation.

The embedded and two-domain Openfire suites are integration evidence for one
gateway implementation. They are not a claim of interoperability between two
independent implementations of the protocol.

Portable approval or delegation grants, file transport, result streaming,
end-to-end encryption, manifest expiry, and tool-list push notifications remain
future extensions. Permission-bearing and approval-required tools fail closed
unless trusted local policy establishes the required authorization or approval.
