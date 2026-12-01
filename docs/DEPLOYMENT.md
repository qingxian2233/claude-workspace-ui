# Deployment and network boundary

## Components

| Service | Network and access | Persistent data |
| --- | --- | --- |
| `workspace` | Docker `network_mode: none`; Claude Code and the HTTP/WebSocket API use a loopback HTTP proxy whose only upstream is a Unix socket | project files, Claude config/OAuth state, sessions, access key |
| `egress` | Dedicated bridge, default DROP firewall; fixed WireGuard peer and one relay destination only | WireGuard profile is mounted read-only from ignored `secrets/wg0.conf` |
| `gateway` | Internal bridge; only host publication is `127.0.0.1:${WEB_PORT}` | none |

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

Each instance has one web login and one Claude Code identity. The web access key is an instance password, not a second Claude account. The sole operator completes Claude Code's interactive subscription login inside the container. Do not distribute that key or share the account through a public service.

## Updating

The image pins Claude Code to `2.1.316` by default, matching the version used to validate this workspace source. To test another version, edit the local ignored `.env` value `CLAUDE_CODE_VERSION`, rebuild with `./deploy.sh up`, then run the unit suite and workspace smoke checks before relying on it. Docker build downloads the CLI and Node dependencies; runtime application traffic still uses the isolated proxy path. `.dockerignore` excludes `.env`, `secrets/`, Git history, and local build/test output from the build context.
