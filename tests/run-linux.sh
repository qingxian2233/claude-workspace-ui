#!/usr/bin/env bash
# All tests in a Linux container without any network. The service runs on Linux only, so this is the reference
# result on a Mac. Needs Docker (Docker Desktop is fine).
set -Eeuo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
docker build --progress plain --build-arg DEBIAN_MIRROR="${DEBIAN_MIRROR:-}" -f tests/Dockerfile -t claude-workspace-tests:local .
exec docker run --rm --init --network none claude-workspace-tests:local
