# Changelog

## Unreleased

- Long conversations open quickly. The server used to send up to 400 messages with every image as base64 (tens of MB, more than the connection limit allowed, so they could fail with `1013 Client too slow`), although the page shows no images there. It now sends only what is displayed, newest page first (about 128 KB); older pages load while scrolling up. The transcript is read from its end instead of completely. Update the server before a desktop client built from this version.
- The production gateway sends the page files with `Cache-Control: no-store`.
- Added a desktop client for Windows and macOS (`client/`, `npm run build:client`). It serves the page from the user's own computer and streams `/api/*`, `/health` and `/ws` through an SSH forward. The server is unchanged and still decides on login and origin.
- Added optional NAS sync: a separate `nas-sync` service without network copies selected files from `/workspace/exchange` to a folder of this machine, one per account, after confirmation, with a manifest, conflict protection, idempotent tasks and retry. A confirmed update keeps the previous version in `.history`; synced files can be moved out of the exchange folder into a held area, which is never emptied by the service; its files can be listed and restored. No sync starts while a chat turn is running.
- Added the way back: files selected in the account's NAS folder are copied to `/workspace/inbox`, which the workspace can only read. New volume `nas_inbox` per account; an existing folder of that name is hidden by the mount. Not available over WebDAV.
- `nas-sync-webdav` syncs to one AList WebDAV endpoint on another machine.
- Added the NAS settings page, the sync window and marks for files left by finished conversations.
- The gateway sends `/api/nas/*` to that service, so NAS credentials never enter the workspace container. It changes neither the Claude egress path nor the chat bridge.
- Added an optional second workspace (`deploy.sh add-account`) with its own files, Claude login, web key, port and NAS folder.
- Fixed the workspace container entry point: `deploy/with-proxy.mjs` imported a file that is not in the image, so the container could not start.
- Updated `ws` to 8.23.4 (GHSA-37g9-w4hg-h9qr).
- The workspace mounts the egress socket read-only, since two workspaces can now share it.
- Added `npm run test:linux` and `npm run test:docker` (isolated from a deployment on the same machine); tests that need tmux say so when it is missing.
- New volume `nas_exchange` is mounted at `/workspace/exchange`. **An existing folder of that name in the workspace volume is hidden by the mount; move its files first.**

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
