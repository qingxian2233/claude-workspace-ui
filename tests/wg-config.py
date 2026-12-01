#!/usr/bin/env python3
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
script = root / "deploy" / "wg_config.py"
spec = importlib.util.spec_from_file_location("wg_config", script)
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)

key = "A" * 43 + "="  # Valid 32-byte base64 key shape; this is only a generated test value.
base = f"""[Interface]
PrivateKey = {key}
Address = 10.77.0.2/30

[Peer]
PublicKey = {key}
AllowedIPs = 10.77.0.1/32
Endpoint = 8.8.8.8:51873
PersistentKeepalive = 25
"""

with tempfile.TemporaryDirectory(prefix="cw-wg-test-") as directory:
    config = Path(directory) / "wg0.conf"
    config.write_text(base)
    result = module.parse(config)
    assert result["local_address"] == "10.77.0.2/30"
    assert result["peer_address"] == "10.77.0.1"
    assert result["endpoint_ip"] == "8.8.8.8"
    setconf = module.wireguard_setconf(result)
    assert "AllowedIPs = 10.77.0.1/32" in setconf
    assert "0.0.0.0/0" not in setconf

    for name, invalid in {
        "default-route": base.replace("10.77.0.1/32", "0.0.0.0/0"),
        "dns": base.replace("Address = 10.77.0.2/30", "Address = 10.77.0.2/30\nDNS = 1.1.1.1"),
        "hook": base.replace("Address = 10.77.0.2/30", "Address = 10.77.0.2/30\nPostUp = echo unsafe"),
        "ipv6": base.replace("Address = 10.77.0.2/30", "Address = fd00::2/64"),
        "hostname": base.replace("8.8.8.8", "vps.example.test"),
        "extra-peer": base + "\n[Peer]\nPublicKey = " + key + "\nAllowedIPs = 10.77.0.3/32\nEndpoint = 8.8.8.8:51873\n",
    }.items():
        config.write_text(invalid)
        try:
            module.parse(config)
        except ValueError:
            pass
        else:
            raise AssertionError(f"accepted invalid profile: {name}")

    config.write_text(base)
    env_path = Path(directory) / ".env"
    module.write_env(module.parse(config), env_path)
    assert env_path.stat().st_mode & 0o777 == 0o600
    env = env_path.read_text()
    assert "EGRESS_PEER_ADDRESS=10.77.0.1" in env
    assert key not in env
    try:
        module.write_env(module.parse(config), env_path)
    except FileExistsError:
        pass
    else:
        raise AssertionError("refused overwrite must preserve existing settings")

print("PASS WireGuard profile validation, private config permissions, and default-route rejection")
