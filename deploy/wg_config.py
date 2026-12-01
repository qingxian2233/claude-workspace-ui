#!/usr/bin/env python3
"""Parse a deliberately small WireGuard client profile for the fail-closed egress container."""
import argparse
import base64
import ipaddress
import os
from pathlib import Path
import sys

ALLOWED = {
    "Interface": {"PrivateKey", "Address"},
    "Peer": {"PublicKey", "AllowedIPs", "Endpoint", "PersistentKeepalive"},
}


def parse(path):
    sections = {}
    section = None
    for number, raw in enumerate(Path(path).read_text().splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            section = line[1:-1]
            if section not in ALLOWED or section in sections:
                raise ValueError(f"line {number}: only one Interface and one Peer section are accepted")
            sections[section] = {}
            continue
        if section is None or "=" not in line:
            raise ValueError(f"line {number}: invalid WireGuard configuration")
        key, value = (part.strip() for part in line.split("=", 1))
        if key not in ALLOWED[section] or key in sections[section] or not value:
            raise ValueError(f"line {number}: unsupported, duplicate, or empty field")
        sections[section][key] = value

    if set(sections) != {"Interface", "Peer"}:
        raise ValueError("profile must contain exactly one Interface and one Peer section")
    interface, peer = sections["Interface"], sections["Peer"]
    if set(interface) != {"PrivateKey", "Address"}:
        raise ValueError("Interface must contain only PrivateKey and Address")
    if set(peer) - ALLOWED["Peer"] or not {"PublicKey", "AllowedIPs", "Endpoint"} <= set(peer):
        raise ValueError("Peer requires PublicKey, AllowedIPs and Endpoint")

    for name, value in (("PrivateKey", interface["PrivateKey"]), ("PublicKey", peer["PublicKey"])):
        try:
            decoded = base64.b64decode(value, validate=True)
        except Exception as error:
            raise ValueError(f"{name} is not a valid WireGuard key") from error
        if len(decoded) != 32:
            raise ValueError(f"{name} must encode exactly 32 bytes")

    local = ipaddress.ip_interface(interface["Address"])
    if local.version != 4:
        raise ValueError("only IPv4 tunnel addresses are supported")
    if "," in peer["AllowedIPs"]:
        raise ValueError("AllowedIPs must contain exactly one tunnel peer address")
    peer_network = ipaddress.ip_network(peer["AllowedIPs"], strict=False)
    if peer_network.version != 4 or peer_network.prefixlen != 32:
        raise ValueError("AllowedIPs must be one IPv4 /32 tunnel peer address; default routes are rejected")
    if peer_network.network_address == local.ip:
        raise ValueError("local and peer tunnel addresses must differ")

    endpoint = peer["Endpoint"].rsplit(":", 1)
    if len(endpoint) != 2:
        raise ValueError("Endpoint must be a numeric IPv4 address and UDP port")
    endpoint_ip = ipaddress.ip_address(endpoint[0])
    if endpoint_ip.version != 4 or not endpoint_ip.is_global:
        raise ValueError("Endpoint must be a public IPv4 address")
    if not endpoint[1].isdigit() or not 1 <= int(endpoint[1]) <= 65535:
        raise ValueError("Endpoint has an invalid UDP port")
    keepalive = int(peer.get("PersistentKeepalive", "25"))
    if not 10 <= keepalive <= 120:
        raise ValueError("PersistentKeepalive must be between 10 and 120 seconds")

    return {
        "private_key": interface["PrivateKey"],
        "public_key": peer["PublicKey"],
        "local_address": str(local),
        "peer_address": str(peer_network.network_address),
        "endpoint_ip": str(endpoint_ip),
        "endpoint_port": int(endpoint[1]),
        "keepalive": keepalive,
    }


def wireguard_setconf(profile):
    return (
        "[Interface]\n"
        f"PrivateKey = {profile['private_key']}\n"
        "\n[Peer]\n"
        f"PublicKey = {profile['public_key']}\n"
        f"AllowedIPs = {profile['peer_address']}/32\n"
        f"Endpoint = {profile['endpoint_ip']}:{profile['endpoint_port']}\n"
        f"PersistentKeepalive = {profile['keepalive']}\n"
    )


def write_env(profile, output):
    path = Path(output)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (
        "COMPOSE_PROJECT_NAME=claude-workspace\n"
        "WEB_PORT=18160\n"
        "CLAUDE_CODE_VERSION=2.1.316\n"
        "WEB_ACCOUNT_NAME=owner\n"
        "WEB_HOST_LABEL=claude-workspace\n"
        f"EGRESS_TUNNEL_ADDRESS={profile['local_address']}\n"
        f"EGRESS_PEER_ADDRESS={profile['peer_address']}\n"
        "EGRESS_RELAY_PORT=18882\n"
    )
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config")
    parser.add_argument("--write-env")
    args = parser.parse_args()
    try:
        profile = parse(args.config)
        if args.write_env:
            write_env(profile, args.write_env)
            print(f"Validated WireGuard peer {profile['endpoint_ip']}:{profile['endpoint_port']} and wrote local Compose settings.")
        else:
            print(f"WireGuard profile valid: public endpoint {profile['endpoint_ip']}:{profile['endpoint_port']}, tunnel peer {profile['peer_address']}; no default route.")
    except (OSError, ValueError) as error:
        print(f"WireGuard profile rejected: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
