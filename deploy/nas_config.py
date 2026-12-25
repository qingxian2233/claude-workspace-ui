#!/usr/bin/env python3
"""Validate where NAS sync writes (a folder of this machine, or a WebDAV endpoint) and keep it in the local .env."""
import argparse
import errno
import ipaddress
import os
from pathlib import Path
import re
import secrets
import socket
import sys
import unicodedata
import uuid
from urllib.parse import unquote, urlsplit

SEGMENT = re.compile(r"^[^\x00-\x1f\x7f\\:*?\"<>|/.$'#%][^\x00-\x1f\x7f\\:*?\"<>|/$'#%]*$")
HOST = re.compile(r"^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$")


def check_path(value, label, required=False):
    parts = [part for part in value.strip("/").split("/")] if value.strip("/") else []
    if required and not parts:
        raise ValueError(f"{label} must name a dedicated folder, not the NAS root")
    if any(not SEGMENT.match(part) or part != part.strip() or part.endswith(".") for part in parts):
        raise ValueError(f"{label} contains an unsafe segment")
    return "/" + "/".join(parts) if parts else ""


def check_address(value):
    address = ipaddress.ip_address(value)
    if address.version != 4:
        raise ValueError("NAS address must be IPv4")
    if address.is_loopback or address.is_link_local or address.is_multicast or address.is_unspecified or address.is_reserved:
        raise ValueError("NAS address must not be loopback, link-local, multicast or reserved")
    return str(address)


def parse_url(value):
    if re.search(r"[\s$'\"\\#?]", value):
        raise ValueError("NAS URL must not contain spaces, quotes, a query or a fragment")
    url = urlsplit(value)
    if url.scheme != "https":
        raise ValueError("NAS URL must use https")
    if "@" in url.netloc:
        raise ValueError("NAS URL must not contain credentials")
    host = (url.hostname or "").lower()
    if not HOST.match(host):
        raise ValueError("NAS URL needs a plain host name or IPv4 address")
    port = url.port or 443
    base = check_path(unquote(url.path), "NAS URL path")
    return {"host": host, "port": port, "url": f"https://{host}" + (f":{port}" if port != 443 else "") + base}


# Cloudflare's published IPv4 ranges (https://www.cloudflare.com/ips-v4). Used only to recognise its proxy.
CLOUDFLARE = [ipaddress.ip_network(item) for item in (
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22")]
CLOUDFLARE_PORTS = (443, 2053, 2083, 2087, 2096, 8443)
CLOUDFLARE_FILE_MB = 95   # its free and pro plans refuse request bodies over 100 MB


def is_cloudflare(address):
    return any(ipaddress.ip_address(address) in network for network in CLOUDFLARE)


def endpoint(url, addresses):
    """The endpoint with its pinned addresses (a comma-separated string or a list)."""
    result = parse_url(url)
    values = addresses.split(",") if isinstance(addresses, str) else addresses
    pinned = sorted({check_address(value.strip()) for value in values}, key=ipaddress.ip_address)
    if not 1 <= len(pinned) <= 8:
        raise ValueError("between one and eight NAS addresses are needed")
    try:
        literal = str(ipaddress.ip_address(result["host"]))
    except ValueError:
        literal = None
    if literal and pinned != [literal]:
        raise ValueError("NAS address must equal the address in the NAS URL")
    result["addresses"] = pinned
    return result


def resolve(host, port):
    return sorted({item[4][0] for item in socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)}, key=ipaddress.ip_address)


def check_choice(result, explicit, pin_all, cloudflare):
    """Several addresses, and a shared proxy instead of the NAS itself, are accepted only when asked for."""
    addresses = result["addresses"]
    proxied = [address for address in addresses if is_cloudflare(address)]
    if proxied and not cloudflare:
        raise ValueError(
            f"{result['host']} is behind Cloudflare ({', '.join(proxied)}). These addresses are shared by all of Cloudflare's customers, so the firewall "
            "could not limit nas-sync to your NAS; Cloudflare would also see the NAS password and files, and refuse files over 100 MB. "
            "Use an address of the NAS itself (LAN, VPN such as WireGuard or Tailscale, or a DNS-only record). To accept these limits, add --cloudflare")
    if cloudflare and len(proxied) != len(addresses):
        raise ValueError("--cloudflare was given, but not every address belongs to Cloudflare")
    if cloudflare and result["port"] not in CLOUDFLARE_PORTS:
        raise ValueError(f"Cloudflare proxies HTTPS only on ports {', '.join(map(str, CLOUDFLARE_PORTS))}")
    if len(addresses) > 1 and not (explicit or pin_all or cloudflare):
        raise ValueError(f"{result['host']} has several addresses ({', '.join(addresses)}). Add --pin-all to allow exactly these, or pass the ones to use")


def firewall(addresses, port):
    """Default DROP in every direction; one TCP port on the pinned addresses. No DNS rule, on purpose."""
    allowed = "".join(f"-A OUTPUT -d {address}/32 -p tcp --dport {port} -j ACCEPT\n" for address in addresses)
    return f"""*filter
:INPUT DROP [0:0]
:FORWARD DROP [0:0]
:OUTPUT DROP [0:0]
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
{allowed}-A OUTPUT -m conntrack --ctstate ESTABLISHED -j ACCEPT
COMMIT
"""


FIREWALL_V6 = "*filter\n:INPUT DROP [0:0]\n:FORWARD DROP [0:0]\n:OUTPUT DROP [0:0]\nCOMMIT\n"


def read_env(path):
    values = {}
    for line in Path(path).read_text().splitlines():
        name, separator, value = line.partition("=")
        if separator and not line.startswith("#"):
            values[name.strip()] = value.strip().strip("\"'")
    return values


def update_env(path, changes, profile, without=None):
    """Replace only the given settings in an existing private .env, and enable a Compose profile (instead of another)."""
    path = Path(path)
    profiles = [item for item in read_env(path).get("COMPOSE_PROFILES", "").split(",") if item and item != without]
    if profile not in profiles:
        profiles.append(profile)
    changes = {**changes, "COMPOSE_PROFILES": ",".join(profiles)}
    lines = [line for line in path.read_text().splitlines() if line.partition("=")[0] not in changes]
    lines += [f"{name}='{value}'" for name, value in changes.items()]
    temporary = path.with_name(path.name + ".nas-tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as stream:
        stream.write("\n".join(lines) + "\n")
    if os.geteuid() == 0:   # run with sudo: the file stays readable for its owner
        os.chown(temporary, path.stat().st_uid, path.stat().st_gid)
    os.replace(temporary, path)


def check_separate(folders):
    keys = [unicodedata.normalize("NFC", folder).lower() + "/" for folder in folders]
    if any(other.startswith(key) for index, key in enumerate(keys) for at, other in enumerate(keys) if at != index):
        raise ValueError("the NAS folders of two accounts must not be the same or contain each other")


def account_folders(env, first=None, second=None, third=None):
    """The fixed folder of each account: given now, else as configured before, else /claude-workspace/<account>."""
    folders = {}
    configured = [
        ("1", first, env.get("WEB_ACCOUNT_NAME", "owner")),
        ("2", second, env.get("WEB_ACCOUNT_NAME_2")),
        ("3", third, env.get("WEB_ACCOUNT_NAME_3")),
    ]
    for slot, given, account in configured:
        if not account:
            if given:
                raise ValueError(f"there is no account in slot {slot}; add that account first")
            continue
        value = given or env.get(f"NAS_REMOTE_DIR_{slot}") or f"/claude-workspace/{account}"
        folders[f"NAS_REMOTE_DIR_{slot}"] = check_path(value, f"NAS folder of account {slot}", required=True)
    check_separate(folders.values())
    return folders

MARKER = ".claude-sync-target"   # as in nas-sync/folder-store.mjs
SERVICE_UID = 1000


def check_links(folder):
    """A new file can get its name without any risk of replacing another only on a disk with hard links."""
    probe = folder / f".cw-probe-{uuid.uuid4().hex}"
    second = Path(f"{probe}-2")
    probe.touch(exist_ok=False)
    try:
        os.link(probe, second)
    except OSError as error:
        if error.errno not in (errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):
            raise
        raise ValueError(f"the disk of {folder} has no hard links (exFAT, FAT32 and some network shares do not), so files could not be written safely. Use ext4, XFS, Btrfs, APFS or NTFS") from error
    finally:
        probe.unlink()
        second.unlink(missing_ok=True)


def prepare_folder(base, name):
    """One account's folder below the shared folder, with the marker that proves later that the disk is mounted."""
    check_path(name, "the account name", required=True)
    folder = Path(base) / name
    if folder.is_symlink():
        raise ValueError(f"{folder} is a symbolic link")
    try:
        if not folder.exists():
            folder.mkdir()
            folder.chmod(0o755)
            if os.geteuid() == 0:
                os.chown(folder, SERVICE_UID, SERVICE_UID)
        stat = folder.stat()
        if not folder.is_dir():
            raise ValueError(f"{folder} is not a folder")
        if not (stat.st_uid == SERVICE_UID and stat.st_mode & 0o200 or stat.st_mode & 0o002):
            raise ValueError(f"the sync service (uid {SERVICE_UID}) cannot write to {folder}. Run: sudo chown {SERVICE_UID}:{SERVICE_UID} '{folder}'  (NTFS: mount the disk with uid={SERVICE_UID})")
        if not (folder / MARKER).exists():
            fd = os.open(folder / MARKER, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            with os.fdopen(fd, "w") as stream:
                stream.write(f"{uuid.uuid4()}\n")
            os.chmod(folder / MARKER, 0o644)
        check_links(folder)
    except PermissionError as error:
        raise ValueError(f"no permission to prepare {folder}. Run: sudo install -d -o {SERVICE_UID} -g {SERVICE_UID} '{folder}', then this command again with sudo") from error
    return str(folder)


def shared_folder(value, system_disk):
    if not value.startswith("/") or re.search(r"[\x00-\x1f\x7f:$'\"\\#]", value):
        raise ValueError("give the absolute path of the shared folder, without : $ # quotes or backslashes")
    base = Path(value).resolve()
    if not base.is_dir():
        raise ValueError(f"{base} does not exist. Is the disk mounted?")
    if len(base.parts) < 3 or {Path(value).parts[1], base.parts[1]} & {"etc", "proc", "sys", "dev", "run", "boot", "usr", "bin", "sbin", "lib", "root"} or str(base).startswith("/var/lib/docker"):
        raise ValueError(f"{base} is not a place for synced files; use a folder of its own, such as /mnt/nas/public")
    if base.stat().st_dev == os.stat("/").st_dev and not system_disk:
        raise ValueError(f"{base} is on the system disk. If it should be on another disk, that disk is not mounted now. If the system disk is what you want, add --system-disk")
    return base


def folder_init(args):
    env = read_env(args.env)
    base = shared_folder(args.folder, args.system_disk)
    names = [env.get("WEB_ACCOUNT_NAME", "owner"), env.get("WEB_ACCOUNT_NAME_2"), env.get("WEB_ACCOUNT_NAME_3")]
    folders = {f"NAS_FOLDER_{slot}": prepare_folder(base, name) for slot, name in enumerate(names, 1) if name}
    check_separate(folders.values())
    update_env(args.env, folders, "nas", without="nas-webdav")
    for name, folder in folders.items():
        print(f"Account {names[int(name[-1]) - 1]}: {folder}")


def folder_check(env):
    for name in ("NAS_FOLDER_1", "NAS_FOLDER_2", "NAS_FOLDER_3"):
        folder = env.get(name)
        if folder and not (Path(folder) / MARKER).is_file():
            raise ValueError(f"{folder} has no marker file, so nothing is written there. Is the disk mounted? Mount it and restart nas-sync; for a new disk run nas-init again")
        if folder:
            print(f"PASS: {folder} is there.")


def add_account(path, name, port=None):
    env = read_env(path)
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,31}", name):
        raise ValueError("the account name may use letters, digits, - and _")
    names = [env.get("WEB_ACCOUNT_NAME", "owner"), env.get("WEB_ACCOUNT_NAME_2"), env.get("WEB_ACCOUNT_NAME_3")]
    if any(existing and existing.lower() == name.lower() for existing in names):
        raise ValueError("each account needs a different name")
    try:
        slot = next(index for index, existing in enumerate(names[1:], 2) if not existing)
    except StopIteration as error:
        raise ValueError("all three workspace slots are in use") from error
    default_port = str(18160 + slot - 1)
    port = port or default_port
    used_ports = {env.get("WEB_PORT", "18160")}
    used_ports.update(env[key] for key in ("WEB_PORT_2", "WEB_PORT_3") if env.get(key))
    if not (port.isdigit() and 1024 <= int(port) <= 65535) or port in used_ports:
        raise ValueError(f"account {slot} needs a unique port (1024-65535)")
    changes = {f"WEB_ACCOUNT_NAME_{slot}": name, f"WEB_PORT_{slot}": port}
    profiles = env.get("COMPOSE_PROFILES", "").split(",")
    if "nas" in profiles:
        first = env.get("NAS_FOLDER_1")
        if not first:
            raise ValueError("the shared-folder NAS is not configured")
        changes[f"NAS_FOLDER_{slot}"] = prepare_folder(Path(first).parent, name)
    if "nas-webdav" in profiles:
        folders = account_folders({**env, **changes})
        changes[f"NAS_REMOTE_DIR_{slot}"] = folders[f"NAS_REMOTE_DIR_{slot}"]
    profile = "second" if slot == 2 else "third"
    update_env(path, changes, profile)
    folder = changes.get(f"NAS_FOLDER_{slot}") or changes.get(f"NAS_REMOTE_DIR_{slot}")
    print(f"Workspace {slot}: {name} on port {port}" + (f", NAS folder {folder}." if folder else "."))

def nas_init(args):
    env = read_env(args.env)
    parsed = parse_url(args.url)
    result = endpoint(args.url, args.addresses or resolve(parsed["host"], parsed["port"]))
    check_choice(result, bool(args.addresses), args.pin_all, args.cloudflare)
    changes = {"NAS_WEBDAV_URL": result["url"], "NAS_IPS": ",".join(result["addresses"]), **account_folders(env, args.remote_dir, args.remote_dir_2, args.remote_dir_3)}
    limit = env.get("NAS_MAX_FILE_MB", "")
    if args.cloudflare and not (limit.isdigit() and 0 < int(limit) <= CLOUDFLARE_FILE_MB):
        changes["NAS_MAX_FILE_MB"] = limit = str(CLOUDFLARE_FILE_MB)
    write_secrets(args.secrets)
    update_env(args.env, changes, "nas-webdav", without="nas")
    print(f"NAS sync may reach port {result['port']} on {', '.join(result['addresses'])} only, as {result['host']}.")
    for name, folder in changes.items():
        if name.startswith("NAS_REMOTE_DIR_"):
            print(f"Account {name[-1]}: {folder}")
    if limit:
        print(f"Largest file: {limit} MB (NAS_MAX_FILE_MB in .env)")
    if args.cloudflare:
        print("WARNING: these addresses are shared by all Cloudflare customers. The certificate and host name still tie nas-sync to your NAS, the firewall does not.")


def nas_check(args):
    """Folder: is the marker there? WebDAV: compare the pinned addresses with DNS. Changes nothing: a new address is accepted only by nas-init."""
    env = read_env(args.env)
    if "nas" in env.get("COMPOSE_PROFILES", "").split(","):
        return folder_check(env)
    result = endpoint(env.get("NAS_WEBDAV_URL", ""), env.get("NAS_IPS", ""))
    current = resolve(result["host"], result["port"])
    if current == result["addresses"]:
        print(f"PASS: {result['host']} still resolves to the pinned address(es): {', '.join(current)}.")
        return
    raise ValueError(f"{result['host']} now resolves to {', '.join(current)}, pinned are {', '.join(result['addresses'])}. "
                     "If the change is expected, run nas-init again with the same options, then ./deploy.sh up. Saved credentials are kept")


def write_secrets(directory):
    """Create the encryption key once. An existing key or CA file is never replaced."""
    for name, content in (("nas-cred-key", secrets.token_hex(32) + "\n"), ("nas-ca.pem", "")):
        try:
            fd = os.open(Path(directory) / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            continue
        with os.fdopen(fd, "w") as stream:
            stream.write(content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init")
    init.add_argument("url")
    init.add_argument("addresses", nargs="?", help="IPv4 address(es) of the NAS, comma-separated; default: from DNS, once")
    init.add_argument("--pin-all", action="store_true", help="allow every address DNS returns now")
    init.add_argument("--cloudflare", action="store_true", help="accept the shared addresses of Cloudflare's proxy")
    init.add_argument("--remote-dir", help="NAS folder of the first account")
    init.add_argument("--remote-dir-2", help="NAS folder of the second account")
    init.add_argument("--remote-dir-3", help="NAS folder of the third account")
    init.add_argument("--secrets", required=True)
    folder = commands.add_parser("init-folder")
    folder.add_argument("folder", help="existing shared folder of this machine; each account gets a folder of its name in it")
    folder.add_argument("--system-disk", action="store_true", help="the folder is meant to be on the system disk")
    account = commands.add_parser("add-account")
    account.add_argument("name")
    account.add_argument("port", nargs="?", default=None)
    check = commands.add_parser("check")
    for command in (init, folder, account, check):
        command.add_argument("--env", required=True)
    args = parser.parse_args()
    try:
        if args.command == "init":
            nas_init(args)
        elif args.command == "init-folder":
            folder_init(args)
        elif args.command == "check":
            nas_check(args)
        else:
            add_account(args.env, args.name, args.port)
    except (OSError, ValueError) as error:
        print(f"Rejected: {error}.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
