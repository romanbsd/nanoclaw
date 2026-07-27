#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
OPENFIRE_SOURCE="${OPENFIRE_SOURCE:-${ROOT}/../../../../../Openfire}"
IMAGE="${OPENFIRE_IMAGE:-clawdike-openfire:5.2.0-snapshot-e2e}"

docker build \
  -f "${OPENFIRE_SOURCE}/Dockerfile" \
  -t "${IMAGE}" \
  "${OPENFIRE_SOURCE}" \
  "$@"

echo "Built ${IMAGE}"
