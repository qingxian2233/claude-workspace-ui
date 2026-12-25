# Claude Workspace

A self-hosted web workspace for **one operator per workspace container**. It combines structured Claude Code conversations, a browser terminal, project files, settings, persistent sessions, and isolated proxy egress. The operator signs in to the official Claude Code CLI with their own Claude subscription account. Do not use an instance as a multi-user service or share subscription credentials.

This independent community project is not affiliated with or endorsed by Anthropic. Claude Code and Claude are Anthropic trademarks or product names. Follow the current terms that apply to your account and deployment.

## Network path

```text
Claude Code (network_mode: none)
  → HTTP_PROXY / HTTPS_PROXY at 127.0.0.1:18080
  → private Unix socket
  → isolated WireGuard egress container
  → one configured VPS WireGuard UDP endpoint
  → relay on the VPS tunnel address
  → existing HTTP CONNECT proxy bound to VPS loopback
  → destination
```

The workspace has no Docker network interface and cannot access the Internet without the proxy. The egress container defaults to DROP and permits only the configured WireGuard endpoint and one relay address/port inside the tunnel. IPv6 is disabled. The repository contains no production host addresses, private keys, proxy credentials, or account state.

This keeps the existing “workspace → WireGuard → VPS relay → local VPS proxy” route. You provide a public VPS, its one-peer WireGuard interface, and an HTTP CONNECT proxy bound to VPS loopback. The installer does not replace the VPS default route or existing proxy.

## Deploy

The workspace host needs Linux, Docker Engine, Docker Compose v2, WireGuard kernel support, and Bash. Configure the VPS WireGuard peer and its loopback HTTP CONNECT proxy first. Examples and a VPS relay installer are in [`deploy/vps/`](deploy/vps/README.md). The client profile is restricted to one IPv4 `/32` tunnel route; default routes, DNS, custom hooks, and non-public IPv4 endpoints are rejected.

Save the client profile on the server in a protected local path, then run:

```sh
./deploy.sh init /secure/path/wg0-client.conf
./deploy.sh up
./deploy.sh login
```

`init` copies the profile to Git-ignored `secrets/wg0.conf` with mode `600` and creates an ignored `.env`. The private key is not baked into the image or printed. `up` builds and starts the egress, workspace, and gateway services. The egress health check must complete a CONNECT to `api.anthropic.com:443` through the VPS proxy before the workspace starts.

`login` starts Claude Code in the container. Complete its official OAuth flow with the account owner's own subscription. OAuth state and history persist in Docker volumes. Get the initial web access key with `./deploy.sh key`.

The web gateway binds only to server loopback at `127.0.0.1:18160`. On your computer, create an SSH local forward:

```sh
ssh -N -L 18160:127.0.0.1:18160 your-user@your-server
```

Then open `http://127.0.0.1:18160/`, enter `owner` as the default web account, and paste the key from `./deploy.sh key`. Do not share the key.

Alternatively use the Windows/macOS client, which keeps the page on the user's own computer and sends only API and terminal traffic through SSH. `npm run build:client` creates `dist/claude-workspace-client.zip`; unpack it and run the start script. Build it again after changing `public/`.

Useful commands:

```sh
./deploy.sh status
./deploy.sh logs
./deploy.sh verify
./deploy.sh down
```

`down` leaves Docker volumes intact. The file panel can edit, download, and export files inside the workspace.

## NAS sync (optional)

Copies files you select from `/workspace/exchange` to a shared folder of this machine, one subfolder per account, only after you press the confirm button. AList can show that folder as local storage. It runs as a separate `nas-sync` container without any network; the workspace keeps `network_mode: none` and cannot reach the target.

```sh
sudo ./deploy.sh nas-init /mnt/nas/public
./deploy.sh up
```

A marker file proves that the right disk is mounted; without it nothing is written. A file synced again after a change replaces its previous version, which moves to `.history`. Files that someone else put there or changed are reported as conflicts and never overwritten. The other tab of the sync window copies files you select in your NAS folder to `/workspace/inbox`, which the workspace can only read. No sync to the NAS can start while a chat turn is running. Synced files move from the outbox to `exchange/.synced` and are never deleted automatically; the sync window lists them with their size and lets you restore them. To free space, stop all conversations and terminal programs, delete `exchange/.synced` in the file sidebar, then empty the trash. If AList has no password, everyone who can open its address can read all synced files.

For a NAS on another machine, use WebDAV instead: `./deploy.sh nas-init https://nas.example.com:5245/dav 192.168.1.5`, with a dedicated low-privilege AList account entered under Settings → NAS sync. The addresses are pinned. A host name with several addresses needs `--pin-all`; one behind Cloudflare's proxy is refused unless you accept the limits with `--cloudflare`. `./deploy.sh nas-check` reports DNS changes. `./deploy.sh add-account <name> [port]` adds a second person's separate workspace with its own folder.

See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#nas-sync-optional).

## Verify the egress boundary

```sh
./deploy.sh verify
```

The check confirms `network_mode: none`, verifies a direct request without the proxy fails, confirms HTTPS through the proxy, and checks the egress container's default DROP output policy. It sends no model request.

If the WireGuard/VPS proxy is unavailable, the health check fails and Compose will not start the workspace. Running sessions may lose proxy connectivity while the link is down, but there is no direct fallback. See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for boundaries and data persistence.

## Local preview and development

Node.js 18 or newer can run the mock preview without Claude or Internet access:

```sh
npm start
npm run check
npm run test:unit
```

The mock login uses demo data only and must not be exposed publicly.

## License

Application code is Apache-2.0. See [`LICENSE`](LICENSE). xterm components and Node runtime dependency licenses are listed in [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md). The Claude Code CLI is downloaded from its official npm package during the image build; the repository does not distribute its binary.
