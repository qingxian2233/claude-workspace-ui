# Publishing checklist

- [x] Separate public source from deployment notes and production artifacts.
- [x] Remove personal account identifiers, host details, SSH commands, real paths, screenshots, and server/test result dumps from this copy.
- [x] Make owner-only UI affordances depend on backend-provided role/capability data, not a personal username.
- [x] Include Apache-2.0 project license text and preserve vendored xterm MIT notices.
- [ ] Choose the public repository name, owner, and visibility.
- [x] Review the source copy and final archive; run secret and personal-data pattern scans.
- [x] Run `npm run check` and launch the local preview; verify demo login and the project-files view.
- [x] Confirm that no screenshots are included and the changelog contains no personal account or host details.
- [ ] Configure repository security settings and issue templates without exposing private deployment context.

The review archive is `../claude-workspace-v1.6.0-review.zip`. It is a local handoff for owner review, not a published release. Choose the repository owner/name/visibility and configure repository protections before publishing.

Do not copy the original deployment/release-review folders or their archives into the public repository. The preview's demonstration accounts and key are not production authentication.
