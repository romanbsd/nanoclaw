# XMPP Agent Gateway Operational Verification Checklist

This checklist covers deployment-specific requirements that cannot be proven by
the headless gateway unit suite alone. Record the server, client, gateway build,
date, and evidence for every applicable item.

## Transport and credentials

- [ ] **HOST-008** — The XEP-0114 connection is loopback-local or uses an
      authenticated encrypted transport. Capture the effective
      `XMPP_COMPONENT_SERVICE` and the server-authentication configuration
      without recording the component secret.
- [ ] **HOST-013** — Rotate the component secret at the server and gateway,
      restart the gateway, verify the new secret connects, and verify the old
      secret is rejected. Redact both values from evidence and logs.
- [ ] **SEC-011 / PRIV-004** — Search operator logs for representative component
      secrets, bearer tokens, API keys, cookies, passwords, and task secrets.
      None may appear. The automated host logger test covers structured log
      fields and error messages; this check covers external libraries and server
      logs.

## Replication, retention, and confidentiality

- [ ] **PRIV-003** — Record task, replay, result, requester-route, archive, and
      operator-log retention periods; verify deletion after each configured
      period and document backup retention and encryption.
- [ ] **PRIV-008** — Verify and document whether task notifications and human
      messages are copied by XEP-0280 carbons, XEP-0313 archives, offline
      storage, routing-server logs, and administrative logs. XEP-0334 hints are
      preferences, not confidentiality or correctness controls.
- [ ] **PRIV-010** — If the threat model excludes routing servers or server
      operators from trust, select and test an appropriate end-to-end encryption
      profile. Otherwise record that IQ and message payloads are visible to those
      systems.

## Privacy side channels

- [ ] **PRIV-009** — From one authenticated principal, send equivalent hidden
      and nonexistent endpoint probes under idle and loaded conditions. Confirm
      equivalent errors and rate-limit classes, then compare a statistically
      useful latency sample. Investigate a stable distinguishable timing class.
      Automated coverage proves equivalent error payloads and gateway
      rate-limiting; deployment testing covers server and network timing.

## Language and accessibility

- [ ] **I18N-002** — Configure `XMPP_XML_LANG` with the deployment's BCP 47
      language tag and verify ordinary chat and XEP-0004 question stanzas inherit
      it. Verify localized manifests retain stable non-localized names.
- [ ] **A11Y-001 / A11Y-002** — In every client used for a conformance claim,
      verify agent, tool, question, progress, error, and approval states have
      assistive-technology text and are not communicated only by color, icons,
      animation, or presence.
- [ ] **A11Y-003 / SEC-018** — Verify the client shows the normalized endpoint
      JID and security context alongside display titles, including deliberately
      confusable test names.
- [ ] **A11Y-004 / A11Y-005 / A11Y-006** — Verify question fields have labels,
      descriptions, validation errors, and deterministic focus; progress has a
      textual stage; and approval UI exposes full arguments and side-effect
      hints.

The NanoClaw repository contains no end-user XMPP UI. Accessibility checks are
therefore requirements on the client selected by the deployment and must not be
marked as automated gateway coverage.
