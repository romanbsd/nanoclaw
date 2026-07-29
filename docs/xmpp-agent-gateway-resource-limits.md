# XMPP Agent Gateway Resource Limits

These are the default application-level limits enforced by the current
ProtoXEP gateway implementation. Deployments may impose smaller limits.

## JSON parsing

| Limit                                    |   Default |
| ---------------------------------------- | --------: |
| UTF-8 bytes per JSON text                | 1,048,576 |
| Nesting depth                            |        64 |
| UTF-8 bytes per decoded string           | 1,048,576 |
| Aggregate object members and array items |   100,000 |

The parser rejects duplicate object names, lone surrogates, non-finite or
lossy numbers, trailing data, and invalid limit configuration. A wire request
that exceeds one of these bounds receives a bounded
`<resource-constraint/>` error without reflecting the request payload.

## Manifests and JSON Schemas

| Limit                                      |   Default |
| ------------------------------------------ | --------: |
| Canonical manifest bytes                   | 1,048,576 |
| Canonical schema bytes                     |   262,144 |
| Schema structural depth                    |        64 |
| Schema value nodes                         |    10,000 |
| UTF-8 bytes per regular-expression pattern |     4,096 |
| Schema validation wall time                |    500 ms |
| Concurrent schema workers                  |         2 |
| Running and queued schema validations      |        64 |

External `$ref` and `$dynamicRef` targets are disabled. Unsupported required
vocabularies, invalid ECMA-262 patterns, and schemas beyond the structural
limits are rejected during registration preflight. Caller-controlled schema
evaluation runs in replaceable workers; a timeout terminates and replaces the
worker before another request is dispatched to it.

These limits apply after the XMPP implementation has parsed the containing
stanza. Stream-level XML byte, depth, and rate limits remain the responsibility
of the deployed XMPP server/component transport and are not replaced by the
application JSON limits.
