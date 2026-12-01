# Privacy and secret audit

The source added to this repository was selected from an allowlist of backend, deployment-runtime, and test files. Original server deployment scripts, production Compose files, addresses, authentication material, SSH commands, personal filesystem paths, screenshots, browser profiles, conversations, logs, and test evidence were excluded.

The runtime configuration requires each operator to supply their own one-peer WireGuard profile and complete their own Claude Code login. Secret-bearing files are ignored by Git and stored with restrictive permissions. The application creates an instance access key in a private Docker volume. The repository contains only generic placeholders and examples.

Before pushing changes, scan tracked and untracked files for personal identifiers, IP addresses, home paths, keys, tokens, passwords, private configuration, and output artifacts. Pattern scans may miss secrets and should be combined with manual inspection of deployment code. Review `git status`, the staged diff, and every archive before sharing.

This is a review record for the current source tree, not a certification of a GitHub repository, container registry, dependency, or future release. Public visibility has not been enabled by this project change.
