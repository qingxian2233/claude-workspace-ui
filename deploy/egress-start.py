#!/usr/bin/env python3
"""Create a one-peer WireGuard route and enforce deny-by-default egress before starting the relay."""
import ipaddress
import os
from pathlib import Path
import subprocess
import sys

from wg_config import parse, wireguard_setconf


def run(*args, input_text=None):
    subprocess.run(args, input=input_text, text=True, check=True)


profile = parse(os.environ.get("WG_CONFIG", "/run/wireguard-private/wg0.conf"))
address = profile["local_address"]
peer = profile["peer_address"]
tunnel_ip = str(ipaddress.ip_interface(address).ip)
relay_port = int(os.environ.get("EGRESS_RELAY_PORT", "18882"))
if not 1 <= relay_port <= 65535:
    raise SystemExit("EGRESS_RELAY_PORT is invalid")
if os.environ.get("EGRESS_TUNNEL_ADDRESS", address) != address or os.environ.get("EGRESS_PEER_ADDRESS", peer) != peer:
    raise SystemExit("Compose tunnel addresses do not match the validated WireGuard profile")

run("ip", "link", "add", "wg0", "type", "wireguard")
rules = f"""*filter
:INPUT DROP [0:0]
:FORWARD DROP [0:0]
:OUTPUT DROP [0:0]
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A OUTPUT -o eth0 -d {profile['endpoint_ip']}/32 -p udp --dport {profile['endpoint_port']} -j ACCEPT
-A OUTPUT -o wg0 -d {peer}/32 -p tcp --dport {relay_port} -j ACCEPT
-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
COMMIT
"""
run("iptables-restore", input_text=rules)
try:
    run("ip6tables-restore", input_text="*filter\n:INPUT DROP [0:0]\n:FORWARD DROP [0:0]\n:OUTPUT DROP [0:0]\n-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n-A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\nCOMMIT\n")
except subprocess.CalledProcessError:
    # Compose disables IPv6 in this namespace. If the host kernel has no ip6tables support,
    # the sysctl below is still required and failure there remains fatal.
    pass
conf_path = Path("/run/wg0.conf")
fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w") as stream:
    stream.write(wireguard_setconf(profile))
run("wg", "setconf", "wg0", str(conf_path))
conf_path.unlink()
run("ip", "address", "add", address, "dev", "wg0")
run("ip", "link", "set", "dev", "wg0", "mtu", "1280", "up")
run("ip", "route", "replace", peer + "/32", "dev", "wg0")

os.setgroups([])
os.setgid(1000)
os.setuid(1000)
os.execvp("node", ["node", "/opt/claude-egress/egress-relay.mjs"])
