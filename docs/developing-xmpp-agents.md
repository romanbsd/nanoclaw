# Developing and provisioning XMPP agents

This guide shows how to define a NanoClaw agent, expose its structured tools
through the shared XMPP Agent Gateway, provision it with the orchestrator, and
verify the result.

> **Current boundary:** provisioning is a source-run developer interface, not a
> production service installed by NanoClaw. It currently provisions XMPP
> identities through the Openfire REST API. Keep the orchestrator on loopback
> during development; a non-loopback bind requires bearer authentication.

The gateway and the orchestrator have different jobs:

| Component                | Responsibility                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| XMPP Agent Gateway       | One shared XEP-0114 component that routes chat, discovery, and durable tool tasks for every provisioned agent                  |
| Orchestrator             | Creates and removes the Openfire identity, NanoClaw agent group, inbox wiring, container configuration, and Agent API manifest |
| Agent container          | Runs the selected provider with the agent's instructions, skills, MCP servers, and task lifecycle tools                        |
| OneCLI credentials proxy | Injects service credentials into outbound HTTPS requests; it is not the XMPP Agent Gateway                                     |

Provisioning another agent does not start another gateway. Each agent gets a
stable bare JID, its own NanoClaw group and session mailboxes, and a versioned
manifest behind the existing shared component.

## Quick start

Configure and start the embedded gateway as described in
[Embedded XMPP Agent Gateway](xmpp-setup.md). For local provisioning, the host
environment also needs Openfire access and an orchestrator secret:

```bash
XMPP_AGENT_DOMAIN=agents.example
OPENFIRE_URL=http://127.0.0.1:9090
OPENFIRE_REST_SECRET=<openfire-rest-secret>
OPENFIRE_XMPP_BASE_DOMAIN=agents.example
ORCHESTRATOR_HOST=127.0.0.1
ORCHESTRATOR_PORT=19300
ORCHESTRATOR_API_SECRET=<orchestrator-secret>
```

Start NanoClaw and the orchestrator in separate terminals:

```bash
pnpm run dev
```

```bash
pnpm run start:xmpp-orchestrator
```

Confirm the unauthenticated health endpoint, then provision an agent. Put the
bearer token in a shell variable so it is not copied into the request body:

```bash
curl --fail http://127.0.0.1:19300/health

export XMPP_ORCHESTRATOR_TOKEN='<orchestrator-secret>'
curl --fail-with-body \
  --request POST http://127.0.0.1:19300/v1/agents \
  --header "Authorization: Bearer ${XMPP_ORCHESTRATOR_TOKEN}" \
  --header 'Content-Type: application/json' \
  --data @- <<'JSON'
{
  "name": "Text Agent",
  "agentId": "text",
  "tenantId": "default",
  "displayName": "Text",
  "provider": "claude",
  "personality": {
    "assistantName": "Text",
    "instructions": "Summarize supplied text. For a text.summarize task, read Task data, then finish exactly once with task.complete or task.fail."
  },
  "skills": [],
  "mcpServers": [],
  "groups": ["finance-agents"],
  "agentApiManifest": {
    "agent": {
      "name": "text",
      "title": "Text",
      "description": "Summarizes supplied text.",
      "version": "1.0.0"
    },
    "tools": [
      {
        "name": "text.summarize",
        "description": "Summarize supplied text in one sentence.",
        "inputSchema": {
          "type": "object",
          "properties": {
            "text": { "type": "string", "minLength": 1 }
          },
          "required": ["text"],
          "additionalProperties": false
        },
        "outputSchema": {
          "type": "object",
          "properties": {
            "summary": { "type": "string" }
          },
          "required": ["summary"],
          "additionalProperties": false
        },
        "annotations": {
          "readOnlyHint": true,
          "openWorldHint": false
        },
        "urn:xmpp:agent-api:0": {
          "supportsProgress": true,
          "supportsCancellation": true,
          "defaultTimeoutSeconds": 30,
          "maximumTimeoutSeconds": 120,
          "tags": ["text", "summary"]
        }
      }
    ]
  }
}
JSON
```

A successful response has status `201` and returns the orchestrator ID, agent
group ID, folder, JID, and inbox messaging-group ID. The HTTP API deliberately
does not return the generated XMPP password.

## Designing an agent

An agent has two contracts that must agree:

1. **Runtime behavior** — standing instructions, provider/model, skills, and MCP
   servers describe how the container performs work.
2. **Public Agent API** — the manifest describes what callers may discover and
   invoke, including exact input and output schemas.

Do not advertise a tool that the instructions and available runtime tools cannot
reliably execute. Conversely, private capabilities do not need to appear in the
manifest.

### Write task-aware instructions

Ordinary XMPP chat is handled like any other channel conversation. A structured
tool invocation is delivered to a dedicated task session as an `agent-task`
message. The formatted prompt contains `Task data` with the selected tool,
validated arguments, event, and session-bound task ID.

For every custom tool, tell the agent how to:

- read arguments from `Task data` rather than from prose or the thread ID;
- use the session-bound `taskId` exactly;
- call `task.report_progress` only when the manifest advertises progress;
- call `task.request_input` only when the manifest advertises structured input;
- end exactly once with `task.complete`, `task.fail`, or `task.cancelled`;
- pass structured results as JSON objects, not JSON-encoded strings; and
- avoid sending a normal channel message for a structured task result.

The gateway validates completion results against the pinned output schema. A
natural-language answer is not a substitute for `task.complete` on a custom
tool. The default `conversation.respond` tool is the exception: the runtime
turns the agent's normal response into the structured result.

Keep instructions concrete. A useful pattern is:

```text
When executing text.summarize, read arguments.text from Task data. On success
call task.complete once with {"summary":"..."}; on failure call task.fail
with a stable code and a safe message. Use the Task data taskId exactly and do
not send a channel message.
```

### Define a versioned manifest

The orchestrator supplies `manifestSpecVersion: "0"` and the provisioned bare
JID. The request supplies the remaining optional agent metadata and the tools.
If `agentApiManifest` is omitted, the agent exposes only the default
`conversation.respond` tool.

Each tool follows the MCP tool shape:

| Field                  | Requirement | Guidance                                                                               |
| ---------------------- | ----------- | -------------------------------------------------------------------------------------- |
| `name`                 | Required    | Stable, unique within the manifest, and valid in XML 1.0                               |
| `description`          | Recommended | State the behavior and important side effects                                          |
| `inputSchema`          | Required    | Reject unknown fields with `additionalProperties: false` where practical               |
| `outputSchema`         | Optional    | Provide it for structured interoperability and result validation                       |
| `annotations`          | Optional    | Preserve MCP hints such as read-only, destructive, idempotent, and open-world behavior |
| `urn:xmpp:agent-api:0` | Optional    | Declares progress, cancellation, input, timeouts, permissions, approvals, and tags     |

Manifest versions are opaque and immutable per endpoint JID. Re-provisioning
different content under an existing version fails with a conflict. Change
`agent.version` whenever a tool, schema, or material manifest field changes;
callers pin both the version and canonical manifest hash.

Public profile URLs (`homepage` and `avatarUrl`) must be absolute lowercase
`https://` URLs with a host, no userinfo, and no fragment. A manifest is limited
to 1 MiB, tool names must be unique, and a default timeout cannot exceed its
maximum timeout.

### Add skills and MCP servers

`skills` selects the container skills available to the agent. Use an explicit
list for a narrow agent, `[]` for none, or `"all"` only when the broader surface
is intentional.

`mcpServers` adds process-based MCP servers to the group's container config:

```json
{
  "mcpServers": [
    {
      "name": "ledger",
      "command": "ledger-mcp",
      "args": ["serve"]
    }
  ]
}
```

The command must already exist in the image or be made available by the
agent-group configuration. Provisioning does not install arbitrary packages.
Test that the MCP server starts inside the same container image used in
production.

### Provision service credentials safely

Never put real credentials in the manifest, personality instructions,
`mcpServers[].env`, or `spawnEnv`. Those values become container configuration
or prompt-visible runtime state.

Store API credentials in OneCLI. At container spawn NanoClaw ensures the agent
exists in the credentials gateway; outbound HTTPS requests are matched by host
and receive credentials at the proxy boundary. If an MCP server refuses to boot
without an environment variable, use a non-secret placeholder only, then let
OneCLI authenticate the actual outbound request:

```json
{
  "name": "acme",
  "command": "acme-mcp",
  "args": ["serve"],
  "env": { "ACME_API_KEY": "placeholder" }
}
```

Use the OneCLI web UI to configure human approval for sensitive credentialed
requests. NanoClaw can route held requests to an authorized approver, but it
cannot create the gateway-side approval policy through the current CLI.

The XMPP component secret, Openfire REST secret, and orchestrator bearer secret
are operator credentials. Keep them in the host environment; they are not agent
service credentials and must not be provisioned into a container.

## Provisioning API reference

`POST /v1/agents` accepts these top-level fields:

| Field               | Required | Meaning                                                                      |
| ------------------- | -------- | ---------------------------------------------------------------------------- |
| `name`              | Yes      | NanoClaw agent-group name                                                    |
| `agentId`           | Yes      | Stable local identifier used to allocate the group folder and JID local part |
| `tenantId`          | Yes      | Gateway tenant used for discovery and invocation isolation                   |
| `displayName`       | Yes      | Human-facing XMPP and assistant name                                         |
| `personality`       | No       | `instructions` and `assistantName`                                           |
| `provider`, `model` | No       | Runtime selection; omission currently falls back to the mock provider        |
| `skills`            | No       | Explicit skill names or `"all"`                                              |
| `mcpServers`        | No       | MCP process definitions (`name`, `command`, optional `args` and `env`)       |
| `groups`            | No       | Openfire shared groups to create or join                                     |
| `avatarUrl`         | No       | Public HTTPS avatar URL                                                      |
| `spawnEnv`          | No       | Non-secret extra container environment variables                             |
| `agentApiManifest`  | No       | Agent metadata and MCP-compatible tools; defaults to `conversation.respond`  |

The orchestrator derives the JID from `agentId` and the configured base domain,
then creates the Openfire identity, NanoClaw group and filesystem, container
config, XMPP inbox and wiring, orchestrator record, and active manifest. If a
later step fails, it runs best-effort compensation in reverse order.

Other endpoints are:

| Method   | Path             | Purpose                                                   |
| -------- | ---------------- | --------------------------------------------------------- |
| `GET`    | `/health`        | Unauthenticated liveness check                            |
| `GET`    | `/v1/agents`     | List provisioned agents                                   |
| `GET`    | `/v1/agents/:id` | Inspect one agent, including non-secret spawn environment |
| `DELETE` | `/v1/agents/:id` | Remove the identity and owned NanoClaw state              |

`DELETE` uses the orchestrator ID returned by `POST`, not the agent-group ID or
JID. It is destructive: it removes the Openfire user, manifest, sessions,
mailboxes, wiring, container config, and group files.

For a database-only development test, set `ORCHESTRATOR_SKIP_OPENFIRE=1`. This
skips Openfire mutations but still exercises NanoClaw provisioning. It does not
prove that the JID is usable on a real XMPP server.

## Verify an agent

Verify each layer instead of treating a `201` response as end-to-end success.

1. Inspect the orchestrator record:

   ```bash
   curl --fail \
     --header "Authorization: Bearer ${XMPP_ORCHESTRATOR_TOKEN}" \
     http://127.0.0.1:19300/v1/agents
   ```

2. Confirm the NanoClaw group, container config, XMPP inbox wiring, and stable
   JID exist.
3. From an authorized peer, discover the endpoint and verify the active version,
   manifest hash, tool list, and schemas.
4. Invoke every advertised tool with a reference value, invalid input, and a
   result that exercises output validation.
5. For applicable tools, exercise progress, cancellation, input-required, retry,
   and idempotency behavior.
6. Restart the host during a task and verify task state and result recovery.
7. Complete the deployment checks in the
   [XMPP Agent Gateway Operational Verification Checklist](xmpp-agent-gateway-operations-checklist.md)
   before making a conformance claim.

Run the relevant automated gates from the repository root:

```bash
pnpm --filter @agent-xmpp/orchestrator test
pnpm --filter @agent-xmpp/orchestrator typecheck
pnpm run build
pnpm run test:xmpp-e2e
cd container/agent-runner && bun test src/mcp-tools/xmpp-agent-gateway.test.ts
```

The operator demo provisions two independent agents and exercises chat,
discovery, and task calls through the shared gateway:

```bash
pnpm run demo:xmpp-agents
```

The selected local model must already be installed. A successful demo is useful
development evidence, but deployment conformance still requires the operational
checklist because server retention, transport security, block state, clients,
and accessibility are outside the headless test harness.

## Troubleshooting

| Symptom                                         | Likely cause                                                                          | Check                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Orchestrator refuses to bind                    | Non-loopback host without `ORCHESTRATOR_API_SECRET`                                   | Keep `ORCHESTRATOR_HOST=127.0.0.1` or configure a strong bearer secret                           |
| `401 unauthorized` from `/v1/agents`            | Missing or mismatched bearer token                                                    | Compare the request header with the orchestrator process environment                             |
| Provision returns `400`                         | Invalid request, Openfire failure, duplicate identity, or manifest validation failure | Read the response body and orchestrator log; do not retry blindly with a reused manifest version |
| Agent exists but cannot receive XMPP traffic    | Embedded component disabled, disconnected, or domain mismatch                         | Check `XMPP_COMPONENT_ENABLED`, component JID/secret, and `XMPP_AGENT_DOMAIN`                    |
| Tool is discoverable but never completes        | Instructions do not implement the structured task lifecycle                           | Inspect `Task data` handling and require one terminal `task.*` call                              |
| `task.complete` rejects the result              | Result does not match the pinned output schema                                        | Pass an object with the exact required fields and types                                          |
| MCP server starts but API calls get `401`/`403` | Credential is absent or the OneCLI agent uses selective secret mode                   | Connect the API host in OneCLI or assign the matching secret, then retry                         |
| Updated manifest conflicts                      | Existing endpoint version is immutable                                                | Publish the changed contract under a new `agent.version`                                         |

For deeper runtime and protocol details, see
[XMPP Agent Gateway architecture](xmpp-agent-gateway-architecture.md),
[solution details](xmpp-agent-gateway-solution.md), and the normative
[ProtoXEP](protoxep-xmpp-agent-gateway.xml).
