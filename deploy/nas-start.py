#!/usr/bin/env python3
"""Close the network to everything but the NAS, hand over the key, then start the service unprivileged."""
import os
import subprocess

from nas_config import FIREWALL_V6, endpoint, firewall


def read_secret(path):
    """Read a host file that is private to its owner. Root here has no capability to override file modes, so
    the read is done as the owner; nothing else runs with that identity."""
    owner = os.stat(path).st_uid
    if owner:
        os.seteuid(owner)
    try:
        with open(path) as stream:
            return stream.read(65536)
    finally:
        if owner:
            os.seteuid(0)


target = endpoint(os.environ.get("NAS_WEBDAV_URL", ""), os.environ.get("NAS_IPS", ""))
subprocess.run(["iptables-restore"], input=firewall(target["addresses"], target["port"]), text=True, check=True)
try:
    subprocess.run(["ip6tables-restore"], input=FIREWALL_V6, text=True, check=True)
except (OSError, subprocess.CalledProcessError):
    # Compose disables IPv6 in this namespace; the container does not start if that sysctl fails.
    pass

key = read_secret("/run/secrets/nas_cred_key")
certificate = read_secret("/run/secrets/nas_ca")
reader, writer = os.pipe()
os.write(writer, key.encode())   # 65 bytes: always fits the pipe buffer
os.close(writer)
os.set_inheritable(reader, True)

environment = {name: value for name, value in os.environ.items() if name.startswith("NAS_") or name == "PATH"}
environment.update(NAS_KEY_FD=str(reader), NAS_CA_PEM=certificate, HOME="/tmp", NODE_ENV="production")
os.setgroups([])
os.setgid(1000)
os.setuid(1000)
os.execvpe("node", ["node", "/opt/claude-nas-sync/server.mjs"], environment)
