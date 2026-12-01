#!/usr/bin/env bash
set -Eeuo pipefail

if [[ ${EUID:-$(id -u)} -ne 0 ]]; then
  echo "Run this VPS-side installer as root." >&2
  exit 1
fi
repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
env_source=${1:-}
if [[ -z "$env_source" || ! -f "$env_source" ]]; then
  echo "Usage: $0 /path/to/claude-workspace-relay.env" >&2
  exit 2
fi
if [[ -e /etc/claude-workspace-relay.env ]]; then
  echo "/etc/claude-workspace-relay.env already exists; review it manually before replacing." >&2
  exit 1
fi
python3 - "$env_source" <<'PY'
import ipaddress, re, sys
from pathlib import Path
values = {}
for raw in Path(sys.argv[1]).read_text().splitlines():
    line = raw.split("#", 1)[0].strip()
    if not line:
        continue
    if "=" not in line:
        raise SystemExit("Invalid relay environment file")
    key, value = (part.strip() for part in line.split("=", 1))
    if key in values or not re.fullmatch(r"[A-Z_]+", key):
        raise SystemExit("Duplicate or invalid relay environment key")
    values[key] = value
required = {"WG_LISTEN_ADDRESS", "WG_CLIENT_ADDRESS", "WG_RELAY_PORT", "UPSTREAM_PROXY_HOST", "UPSTREAM_PROXY_PORT"}
allowed = required | {"WG_INTERFACE"}
if not required <= set(values) or set(values) - allowed:
    raise SystemExit("Relay environment file has missing or unsupported settings")
for key in ("WG_LISTEN_ADDRESS", "WG_CLIENT_ADDRESS"):
    if ipaddress.ip_address(values.get(key, "")).version != 4:
        raise SystemExit(f"{key} must be IPv4")
if values["WG_LISTEN_ADDRESS"] == values["WG_CLIENT_ADDRESS"]:
    raise SystemExit("VPS and client tunnel addresses must differ")
for key in ("WG_RELAY_PORT", "UPSTREAM_PROXY_PORT"):
    if not values.get(key, "").isdigit() or not 1 <= int(values[key]) <= 65535:
        raise SystemExit(f"{key} is invalid")
try:
    upstream = ipaddress.ip_address(values.get("UPSTREAM_PROXY_HOST", ""))
except ValueError as error:
    raise SystemExit("UPSTREAM_PROXY_HOST must be a loopback IP address") from error
if not upstream.is_loopback:
    raise SystemExit("UPSTREAM_PROXY_HOST must be a loopback IP address")
PY

interface=$(python3 - "$env_source" <<'PY'
import re, sys
from pathlib import Path
text = Path(sys.argv[1]).read_text()
match = re.search(r"(?m)^WG_INTERFACE=(\w[\w.-]*)\s*$", text)
print(match.group(1) if match else "wg0")
PY
)
if [[ ! "$interface" =~ ^[A-Za-z0-9_.-]+$ ]]; then
  echo "Invalid WG_INTERFACE." >&2
  exit 1
fi
mapfile -t relay_values < <(python3 - "$env_source" <<'PY'
import sys
from pathlib import Path
values = dict(line.split("=", 1) for raw in Path(sys.argv[1]).read_text().splitlines()
              if (line := raw.split("#", 1)[0].strip()) and "=" in line)
print(values["WG_LISTEN_ADDRESS"])
print(values["UPSTREAM_PROXY_HOST"])
print(values["UPSTREAM_PROXY_PORT"])
PY
)
if ! systemctl is-active --quiet "wg-quick@${interface}.service"; then
  echo "The WireGuard systemd service wg-quick@${interface} is not active." >&2
  exit 1
fi
if ! ip -o -4 address show dev "$interface" | awk '{print $4}' | cut -d/ -f1 | grep -Fqx "${relay_values[0]}"; then
  echo "The configured WireGuard interface does not own WG_LISTEN_ADDRESS." >&2
  exit 1
fi
python3 - "${relay_values[1]}" "${relay_values[2]}" <<'PY'
import socket, sys
try:
    with socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=2):
        pass
except OSError as error:
    raise SystemExit(f"The local upstream proxy is not reachable: {error}")
PY
if [[ -e /etc/systemd/system/claude-workspace-relay.service ]]; then
  echo "A claude-workspace-relay.service already exists; inspect before replacing." >&2
  exit 1
fi
install -m 0600 "$env_source" /etc/claude-workspace-relay.env
install -d -m 0755 /usr/local/libexec
install -m 0755 "$repo_dir/deploy/vps/relay.py" /usr/local/libexec/claude-workspace-relay.py
sed "s/WG_INTERFACE/$interface/g" "$repo_dir/deploy/vps/claude-workspace-relay.service.in" > /etc/systemd/system/claude-workspace-relay.service
chmod 0644 /etc/systemd/system/claude-workspace-relay.service
systemctl daemon-reload
systemctl enable --now claude-workspace-relay.service
echo "Installed the WireGuard-only relay service. Verify with: systemctl status claude-workspace-relay.service"
