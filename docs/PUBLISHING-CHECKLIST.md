# Repository review checklist

- [x] Keep the deployment target single-user/single-account and use the operator's own Claude Code OAuth login.
- [x] Preserve the current WireGuard → VPS relay → loopback HTTP CONNECT proxy route.
- [x] Keep the workspace on `network_mode: none` and require a healthy egress sidecar before startup.
- [x] Add a fail-closed firewall and a direct-egress verification command.
- [x] Keep WireGuard profiles, Claude configuration, web keys, session data, and local `.env` out of Git and the Docker build context.
- [x] Replace production labels with generic defaults and omit production deployment logs and screenshots.
- [x] Add Apache-2.0 licensing and third-party notices.
- [x] Add Linux CI for backend, network-profile, and Compose configuration checks.
- [ ] Review the private GitHub copy, commit metadata, license, dependency versions, and deployment assumptions.
- [ ] Enable public repository visibility only after the owner explicitly approves publication.

This repository is prepared for private owner review. Do not publish images, package releases, or public links before the review is complete and repository visibility has been deliberately changed by the owner.
