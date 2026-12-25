# Privacy and secret audit

The source added to this repository was selected from an allowlist of backend, deployment-runtime, and test files. Original server deployment scripts, production Compose files, addresses, authentication material, SSH commands, personal filesystem paths, screenshots, browser profiles, conversations, logs, and test evidence were excluded.

The runtime configuration requires each operator to supply their own one-peer WireGuard profile and complete their own Claude Code login. Secret-bearing files are ignored by Git and stored with restrictive permissions. The application creates an instance access key in a private Docker volume. The repository contains only generic placeholders and examples.

NAS sync to a folder of this machine needs no secret; the folder's path is in the ignored `.env` and shown to the logged-in user. NAS sync over WebDAV adds two ignored files, `secrets/nas-cred-key` and `secrets/nas-ca.pem`, and NAS addresses in the ignored `.env`. The NAS password is encrypted in a Docker volume and is not logged, returned by the API or kept in the browser. Tests use a generated certificate and a fake local server.

Before pushing changes, scan tracked and untracked files for personal identifiers, IP addresses, home paths, keys, tokens, passwords, private configuration, and output artifacts. Pattern scans may miss secrets and should be combined with manual inspection of deployment code. Review `git status`, the staged diff, and every archive before sharing.

This is a review record for the current source tree, not a certification of a GitHub repository, container registry, dependency, or future release. Public visibility has not been enabled by this project change.
