# VPS relay

The VPS relay is the second half of the existing egress path:

```text
workspace → local HTTP proxy shim → workspace WireGuard peer
          → this relay on the VPS tunnel address → VPS loopback HTTP CONNECT proxy
```

Configure WireGuard on a VPS you control with a single peer and tunnel-only `AllowedIPs`, using `wg-server.conf.example` as a shape example. Keep the VPS's current default route unchanged. The local upstream must already accept HTTP `CONNECT` on loopback (the existing workflow uses `127.0.0.1:18881`). Do not bind that upstream proxy to a public interface.

Copy `relay.env.example` to a private temporary file such as `/root/claude-workspace-relay.env`, edit the tunnel addresses and upstream port, then run `install-relay.sh /root/claude-workspace-relay.env` as root from this repository. The installer copies it to `/etc/claude-workspace-relay.env` with mode `600`. The service binds only to the WireGuard interface address and accepts only the configured client tunnel address. It does not configure or replace the existing VPS proxy.

Allow the WireGuard UDP port through the VPS firewall. Allow the relay TCP port only on the WireGuard interface and from the single client tunnel address; reject that port on public interfaces. Choose an unused relay port if the host already has a service on 18882. Keep the relay port private even though the relay also checks the peer address.

Generate separate WireGuard keys for the VPS and the workspace. Keep private keys and `/etc/claude-workspace-relay.env` out of Git. The client profile must contain one IPv4 `/32` `AllowedIPs` entry for the VPS tunnel address; default routes and DNS/PostUp/PostDown hooks are rejected by the workspace installer.
