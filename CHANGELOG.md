# Changelog

## 1.6.1 self-hosted deployment package

- Added the production backend and lifecycle tests to the single-user workspace source.
- Added container images, Docker Compose, a WireGuard fail-closed egress sidecar, VPS relay examples, and shell deployment and verification commands.
- Kept Claude subscription OAuth login inside the user's own Claude Code CLI instance; no API key migration or shared-user gateway was added.
- Replaced deployment-specific identifiers with generic runtime labels and generated local secrets.

## 1.6.0 public-preparation copy

- Preserved the v1.6.0 workbench UI and local mock preview.
- Removed deployment-specific account names, SSH commands, server paths, and endpoint details from the sign-in interface.
- Changed the remote-browser control to require an explicit backend role and URL capability.
- Replaced deployment handoff material with a neutral API contract and release/privacy notes.
- Omitted production screenshots, logs, transcripts, verification dumps, deployment archives, and inherited Git history.
