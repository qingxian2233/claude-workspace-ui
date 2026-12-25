# Deployment and network boundary

## Components

| Service | Network and access | Persistent data |
| --- | --- | --- |
| `workspace` | Docker `network_mode: none`; Claude Code and the HTTP/WebSocket API use a loopback HTTP proxy whose only upstream is a Unix socket | project files, Claude config/OAuth state, sessions, access key |
| `egress` | Dedicated bridge, default DROP firewall; fixed WireGuard peer and one relay destination only | WireGuard profile is mounted read-only from ignored `secrets/wg0.conf` |
| `gateway` | Internal bridge; only host publication is `127.0.0.1:${WEB_PORT}` | none |
| `nas-sync` (optional) | Docker `network_mode: none`, uid 1000, no capabilities | sync tasks; exchange folders mounted read-only, each account's target folder of this machine and its inbox volume read-write |
| `nas-sync-webdav` (optional, instead of `nas-sync`) | Own bridge, default DROP firewall; one TCP port on the pinned NAS addresses only | encrypted NAS credentials and sync tasks; the exchange folders are mounted read-only |

The Docker gateway speaks to the workspace over a private Unix socket. It does not connect to the Internet. The workspace and egress service share only the proxy socket volume; the workspace cannot mount the Docker socket, access the VPS public interface, or use host networking.

## Client WireGuard profile

Create a dedicated key pair and one-peer profile. The client configuration accepted by `deploy.sh init` is deliberately narrower than a general `wg-quick` profile:

```ini
[Interface]
PrivateKey = <workspace-private-key>
Address = 10.77.0.2/30

[Peer]
PublicKey = <vps-public-key>
AllowedIPs = 10.77.0.1/32
Endpoint = <public-vps-ipv4>:51873
PersistentKeepalive = 25
```

Only the key/address fields above are accepted. DNS settings, hooks, extra peers, hostnames, IPv6, and `0.0.0.0/0` are rejected. The private profile is stored in `secrets/wg0.conf` with mode `600`; `.env` contains only non-secret tunnel values.

## VPS-side boundary

The WireGuard VPS example assigns a separate tunnel address to the one client. Its `AllowedIPs` contains only that client address, so the VPS default route is not changed. A small systemd relay binds only to the VPS tunnel IP, checks the client's tunnel source address, and forwards raw CONNECT traffic only to a loopback proxy IP. Firewall the relay port to `wg0` and the single client tunnel address; allow the WireGuard UDP listener through the VPS firewall. See [`../deploy/vps/README.md`](../deploy/vps/README.md).

The relay assumes an HTTP proxy that supports `CONNECT` is already listening on the VPS loopback address. It does not install, authenticate to, or replace that upstream proxy. If the upstream requires a username/password, configure an authenticated local CONNECT proxy in front of it; never put proxy credentials in this repository or in the WireGuard profile.

## Fail-closed properties

- The workspace has no network namespace interfaces except loopback.
- All Claude CLI proxy variables point to `127.0.0.1:18080`; `NO_PROXY` contains loopback only.
- The local HTTP proxy shim forwards bytes only through the mounted Unix socket.
- The egress container installs INPUT, FORWARD, and OUTPUT default-DROP rules before bringing `wg0` up or starting the relay. Its only new network connections are UDP to the configured public WireGuard endpoint and TCP to the VPS tunnel relay.
- The WireGuard peer's only `AllowedIPs` route is the VPS tunnel relay address `/32`; no default route is installed.
- IPv6 is disabled in the egress namespace and filtered when ip6tables is available. If WireGuard setup, the firewall, or the upstream proxy fails, the egress health check fails and Compose does not start the workspace.
- The gateway publishes only on host loopback. Access from another machine requires SSH local forwarding.

## Data and credentials

Claude Code's `CLAUDE_CONFIG_DIR`, project files, web session metadata, and generated access key are stored in separate named volumes. Back up volumes through Docker-aware procedures before moving hosts. `docker compose down` keeps volumes; deleting volumes loses local sessions, files, OAuth state, and access keys.

Each workspace container has one web login and one Claude Code identity. The web access key is an instance password, not a second Claude account. The sole operator completes Claude Code's interactive subscription login inside the container. Do not distribute that key or share the account through a public service.

## NAS sync (optional)

### Shared folder of this machine

`sudo ./deploy.sh nas-init /mnt/nas/public` prepares `/mnt/nas/public/<account>` for each account, writes `NAS_FOLDER_1`, `NAS_FOLDER_2` and `COMPOSE_PROFILES=nas` to the private `.env`, and needs no secret. `sudo` is needed only when your user may not create folders there. The account folders must be writable for uid 1000; on NTFS mount the disk with `uid=1000`. The disk needs hard links, because only they give a file its name without any chance of replacing another; exFAT, FAT32 and some network shares are refused by `nas-init` and by the service. Only these folders are mounted into the container, not the shared folder around them.

- **Unmounted disk.** `nas-init` refuses a folder on the system disk unless `--system-disk` is given. It creates a marker, `.claude-sync-target`, with a random identity. Without a marker the service writes nothing and says so. A container started before the disk was mounted keeps seeing the empty folder: mount the disk, then `docker restart claude-workspace-nas-sync`. What was synced to one disk does not count as synced on another.
- **Copying.** Each file is written to `.cw-tmp` in the account's folder, flushed, read back and compared by SHA-256, and then gets its final name in a step that cannot replace a file. Files are mode 644, folders 755.
- **Updates.** A changed file is replaced only if the page showed it as an update, you confirmed, and the target still is byte for byte what this service wrote last. The old version moves to `.history`, with the UTC time in its name. If someone changed the file at that very moment, it gets its name back, keeps a second name in `.history`, and the task reports a conflict. Nothing deletes old versions; remove them yourself.
- **Running conversations.** The gateway accepts no new task while a chat turn is running, because files may be half written. Terminal sessions give no such signal.
- **Emptying the outbox.** After success the page asks the workspace to take out exactly what was synced. Each file is moved in one step to `/workspace/exchange/.synced/<id>/`, then its SHA-256 is compared with the synced content; anything else gets its name back. If a newer file has taken the name meanwhile, the older one stays held, marked as changed. If the browser is closed, the files stay in the outbox and can be taken out later in the sync window.
- **Held files are never deleted, neither by age nor by a button.** Claude and the workspace service run as the same user, so a program could open a held file and write to it between any check and the delete. The files use space on the disk of the Docker volume. The sync window lists them with their total size; *Restore* gives a file its name back, or a new name if it is taken. The held name stays as a second name of the same file (a hard link): the entry disappears from the list and takes no extra space, and is listed again if the file in the outbox is later replaced or deleted. To free space, first stop all conversations and terminal programs, then delete `exchange/.synced` in the file sidebar and empty the trash. Files marked as changed hold content that was not synced; restore those first.
- **From the NAS to the workspace.** Files selected in the “从 NAS 取” tab are copied from the account's folder to its `nas_inbox` volume, which the workspace mounts read-only at `/workspace/inbox`. It must stay read-only: this service writes there, and a link placed by Claude could lead it into another account's folder. `deploy/verify-nas.sh` checks this. Links, hidden files and files over the size limit are not offered. Copies use space on the disk of the Docker volume until they are removed in the sync window. **An existing `/workspace/inbox` folder is hidden by the mount; move its files first.** Without the volume the tab does not appear.
- **Who can read it.** The service gives each account its own folder. Who can read them in AList is decided there; without a password, everyone who can reach AList can.

### WebDAV to another machine

`./deploy.sh nas-init https://host[:port]/dav [ipv4[,ipv4]]` validates the endpoint, writes `NAS_*` and `COMPOSE_PROFILES=nas-webdav` to the private `.env`, and creates two files in `secrets/`. Then run `./deploy.sh up`.

The last `nas-init` decides which of the two kinds is active; `up` stops the other. To disable NAS sync, stop its container and remove `nas` or `nas-webdav` from `COMPOSE_PROFILES`.

### Secrets and settings (WebDAV)

| Item | Where | Notes |
| --- | --- | --- |
| Credential encryption key | `secrets/nas-cred-key`, Docker secret | 32 random bytes as hex, generated once and never replaced. Back it up apart from the volumes. Without it the saved credentials are unreadable and must be entered again. |
| Private CA | `secrets/nas-ca.pem`, Docker secret | Empty means the public CAs. Put a PEM here for a private CA or self-signed certificate. Certificate checks cannot be turned off. |
| NAS account | Settings → NAS sync | Stored with AES-256-GCM in the `nas_state` volume, bound to the web account and the NAS origin. |
| `NAS_WEBDAV_URL`, `NAS_IPS`, `NAS_REMOTE_DIR_1`, `NAS_REMOTE_DIR_2` | `.env` | Not secret. The browser cannot change them. Run `nas-init` again when the address changes; credentials must be entered again if the origin changed. |
| `NAS_MAX_FILE_MB`, `NAS_MAX_TASK_MB`, `NAS_MAX_TASK_FILES` | `.env`, optional | Defaults 2048, 10240 and 500. |

Use a dedicated AList account whose base path is the sync folder, never an administrator. It needs WebDAV read, WebDAV management, create/upload, rename and delete (delete only removes this service's own `cw-upload-*.part` files). The service refuses the user name `admin`, but WebDAV gives it no way to detect an administrator with another name. For cloud-backed storage, set the WebDAV policy to local proxy: redirects are never followed.

### Choosing and maintaining the addresses (WebDAV)

`nas-init` decides the addresses once and pins them; nothing follows DNS later. In order of preference:

1. An address of the NAS itself: LAN, a VPN such as WireGuard or Tailscale, or a DNS-only public record. Keep the host name in the URL, since the certificate is checked against it.
2. Several addresses that all belong to your NAS: pass them separated by commas, or add `--pin-all` to take exactly what DNS returns now (at most eight). An address that does not answer is skipped for the next.
3. A host name behind Cloudflare's proxy: refused by default, accepted with `--cloudflare`. Those addresses serve every Cloudflare customer, so the firewall no longer limits the service to your NAS; only the certificate and host name do. Cloudflare decrypts the NAS password and files, refuses request bodies over 100 MB on its free and pro plans (`NAS_MAX_FILE_MB` is set to 95) and proxies HTTPS only on 443, 2053, 2083, 2087, 2096 and 8443. Bot protection or Cloudflare Access must not cover the WebDAV path.

`./deploy.sh nas-check` compares the pinned addresses with DNS and exits with an error when they differ; it can run from cron. It changes nothing. When the change is expected, run `nas-init` again with the same options and then `up`. Credentials are bound to the origin, not the address, so they stay valid.

### Two accounts

`./deploy.sh add-account <name> [port]` enables `workspace-2` and `gateway-2`: a second person's own container, files, Claude login, web key and loopback port. The two share the egress service, whose socket both mount read-only, and `nas-sync`. Each account is a numbered slot in `nas-sync` with its own exchange volume, target folder, credentials, queue and socket. Only that account's gateway mounts the socket, so nothing in a request or in the other workspace can select the account. Equal or nested folders are refused. The order of `add-account` and `nas-init` does not matter.

Browser cookies are shared between ports of one host, so one browser can be logged in to only one of the two accounts at a time.

### Boundary

- With a shared folder, `nas-sync` has no network at all, no capability and no secret.
- With WebDAV, only `nas-sync-webdav` joins the `nas_uplink` network. Before the service starts, its firewall drops everything except new TCP connections to the NAS port on the addresses in `NAS_IPS`. There is no DNS rule; the addresses are pinned and the certificate must match the host name. IPv6 is disabled.
- NAS traffic leaves from the server directly, not through the WireGuard proxy. The NAS sees the server's address. The Claude egress path is unchanged.
- The service mounts the exchange volume read-only, its own state, its own sockets, and either the target folders and inboxes or its two secrets. It has no Claude configuration, project files, other host folders or Docker socket.
- NAS requests go browser → gateway → `nas-sync`. The workspace container, where Claude runs, has neither the credentials, the key nor the socket, so Claude cannot start a sync by calling the API.
- `./deploy.sh verify` also runs `deploy/verify-nas.sh` against the running containers. `npm run test:docker` runs the same checks on a throw-away stack with a shared folder. It has its own container names, image tags, volumes and ports (18960, 18961), and fails if any other container changed meanwhile, so it can run next to a deployment; its images `cw-boundary-test*` stay behind. `npm run test:docker -- all` repeats the checks over WebDAV with a fake NAS.

### WebDAV uploads

Each file is hashed into the manifest first and uploaded to a temporary name. After a size check and a second look at the target it is renamed with `Overwrite: F`. Existing files with different content are conflicts and stay untouched. After a restart, unfinished tasks are shown as interrupted and continue only when you press retry.

### Known limits

- The workspace serves the web page and decides who is logged in. Code that takes over the workspace server process, which runs as the same user as Claude, could serve a changed page to your browser and act through it. Separating this needs the page and the login to move out of the workspace.
- A program that opened a target file before an update and writes to it afterwards writes to the copy in `.history`.
- A WebDAV server may ignore `Overwrite: F` or answer from a directory cache. The service checks the target immediately before the rename, but a file created in that instant, or one a stale cache hides, may not be noticed. Avoid other writers in the sync folder and set the AList cache expiry of that storage to 0.
- At most two accounts. A third needs another slot in `compose.yaml`, `Dockerfile.nas` and `nas-sync/config.mjs`.

## Updating

The image pins Claude Code to `2.1.355` by default. The protocol notes and fake CLI fixtures still describe `2.1.316`, so run the unit suite and workspace smoke checks against the installed CLI before relying on version-specific behavior. To select another version, edit the local ignored `.env` value `CLAUDE_CODE_VERSION` and rebuild with `./deploy.sh up`. Docker build downloads the CLI and Node dependencies; runtime application traffic still uses the isolated proxy path. `.dockerignore` excludes `.env`, `secrets/`, Git history, and local build/test output from the build context.
