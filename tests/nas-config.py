#!/usr/bin/env python3
import contextlib
import importlib.util
import io
from pathlib import Path
import sys
import tempfile

root = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("nas_config", root / "deploy" / "nas_config.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def rejects(call, *args, **kwargs):
    try:
        call(*args, **kwargs)
    except ValueError:
        return
    raise AssertionError(f"accepted {args} {kwargs}")


good = module.endpoint("https://NAS.example.test:5245/dav/", "192.168.1.5")
assert (good["host"], good["port"], good["url"], good["addresses"]) == ("nas.example.test", 5245, "https://nas.example.test:5245/dav", ["192.168.1.5"])
for url in ("http://nas.test/dav", "https://u:p@nas.test/", "https://nas.test/?a=1", "https://nas.test/#a", "https://nas.test/a/../b", "https://nas.test/%2e%2e/x",
            "https://nas.test/$(id)", "https://nas.test/a'b", "https://nas test/", "https://nas.test:99999/", "https://[::1]/", "ftp://nas.test/", ""):
    rejects(module.parse_url, url)
for address in ("127.0.0.1", "0.0.0.0", "169.254.169.254", "224.0.0.1", "255.255.255.255", "::1", "nas.test", "", "10.0.0.1,", ",".join(f"10.0.0.{n}" for n in range(1, 10))):
    rejects(module.endpoint, "https://nas.test/dav", address)
rejects(module.endpoint, "https://192.168.1.6/dav", "192.168.1.5")
for folder in ("", "/", "/../x", "/a/../b", "/a/.hidden", "/a'b", "/$HOME"):
    rejects(module.check_path, folder, "folder", required=True)

# The firewall: everything DROP, one rule per pinned address for new connections, no DNS, no IPv6.
rules = module.firewall(["10.0.0.7", "192.168.1.5"], 5245).splitlines()
assert [line for line in rules if line.startswith(":")] == [":INPUT DROP [0:0]", ":FORWARD DROP [0:0]", ":OUTPUT DROP [0:0]"]
assert [line for line in rules if line.startswith("-A OUTPUT") and "ESTABLISHED" not in line] == [f"-A OUTPUT -d {ip}/32 -p tcp --dport 5245 -j ACCEPT" for ip in ("10.0.0.7", "192.168.1.5")]
assert [line for line in rules if line.startswith("-A INPUT")] == ["-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT"]
assert "ACCEPT" not in module.FIREWALL_V6

for address, expected in {"104.16.0.1": True, "172.67.1.1": True, "104.28.0.1": False, "172.80.0.1": False, "192.168.1.5": False}.items():
    assert module.is_cloudflare(address) is expected, address

with tempfile.TemporaryDirectory(prefix="cw-nas-test-") as directory:
    env = Path(directory) / ".env"
    env.write_text("WEB_PORT=18160\nWEB_ACCOUNT_NAME=owner\nEGRESS_PEER_ADDRESS=10.77.0.1\nCOMPOSE_PROFILES=other\n")
    dns = {"nas.test": ["192.168.1.5"], "many.test": ["10.0.0.9", "10.0.0.8"], "proxied.test": ["172.67.1.1", "104.16.0.1"], "mixed.test": ["104.16.0.1", "10.0.0.8"]}
    module.resolve = lambda host, port: sorted(dns[host])

    def run(*args):
        """The command line as deploy.sh uses it: exit code and output."""
        output = io.StringIO()
        sys.argv = ["nas_config.py", *args, "--env", str(env), *(["--secrets", directory] if args[0] == "init" else [])]
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = module.main()
        return code, output.getvalue()

    before = env.read_text()
    for args, reason in ((("https://many.test/dav",), "--pin-all"), (("https://proxied.test/dav",), "--cloudflare"), (("https://proxied.test/dav", "104.16.0.1"), "--cloudflare"), (("https://proxied.test/dav", "--pin-all"), "--cloudflare"),
                         (("https://mixed.test/dav", "--cloudflare"), "not every address"), (("https://proxied.test:5245/dav", "--cloudflare"), "only on ports"), (("https://nas.test/dav", "--remote-dir-2", "/x"), "no account in slot 2")):
        code, output = run("init", *args)
        assert code == 1 and reason in output, (args, output)
        assert env.read_text() == before, "a refused command changes nothing"

    # Several addresses: pinned exactly, the same result every time, and drift is reported instead of followed.
    for _ in range(2):
        assert run("init", "https://many.test/dav", "--pin-all")[0] == 0
        assert module.read_env(env)["NAS_IPS"] == "10.0.0.8,10.0.0.9"
    assert run("check")[0] == 0
    dns["many.test"] = ["10.0.0.8", "10.0.0.10"]
    code, output = run("check")
    assert code == 1 and "10.0.0.10" in output and module.read_env(env)["NAS_IPS"] == "10.0.0.8,10.0.0.9"
    code, output = run("init", "https://proxied.test/dav", "--cloudflare")
    assert code == 0 and "WARNING" in output and module.read_env(env)["NAS_MAX_FILE_MB"] == "95"

    # Three accounts: fixed, separate folders; add-account and nas-init work in either order.
    assert run("init", "https://nas.test/dav")[0] == 0
    first = env.read_text()
    assert run("add-account", "friend")[0] == 0, run("add-account", "friend")
    two = module.read_env(env)
    assert (two["NAS_REMOTE_DIR_1"], two["NAS_REMOTE_DIR_2"], two["WEB_PORT_2"], two["COMPOSE_PROFILES"]) == ("/claude-workspace/owner", "/claude-workspace/friend", "18161", "other,nas-webdav,second")
    assert run("add-account", "friend2")[0] == 0
    three = module.read_env(env)
    assert (three["NAS_REMOTE_DIR_3"], three["WEB_PORT_3"], three["COMPOSE_PROFILES"]) == ("/claude-workspace/friend2", "18162", "other,nas-webdav,second,third")
    assert run("init", "https://nas.test/dav")[0] == 0 and module.read_env(env) == three
    env.write_text(before)
    assert run("add-account", "friend")[0] == 0 and run("add-account", "friend2")[0] == 0 and run("init", "https://nas.test/dav")[0] == 0
    assert {name: value for name, value in module.read_env(env).items() if name.startswith(("NAS_REMOTE", "WEB_"))} == {name: value for name, value in three.items() if name.startswith(("NAS_REMOTE", "WEB_"))}
    env.write_text(before)
    assert run("init", "https://nas.test/dav")[0] == 0 and run("add-account", "friend")[0] == 0 and run("add-account", "friend2")[0] == 0
    before_invalid = module.read_env(env)
    invalid = (("init", "https://nas.test/dav", "--remote-dir-2", "/claude-workspace/OWNER"), ("init", "https://nas.test/dav", "--remote-dir-3", "/claude-workspace/friend/sub"), ("init", "https://nas.test/dav", "--remote-dir", "/claude-workspace"),
               ("add-account", "friend2"), ("add-account", "fourth"), ("add-account", "Owner"), ("add-account", "a b"), ("add-account", "fourth", "18160"), ("add-account", "fourth", "80"))
    for args in invalid:
        assert run(*args)[0] == 1, args
    assert module.read_env(env) == before_invalid

    text = env.read_text()
    assert env.stat().st_mode & 0o777 == 0o600 and "EGRESS_PEER_ADDRESS=10.77.0.1\n" in text
    key = Path(directory) / "nas-cred-key"
    value = key.read_text()
    assert len(value.strip()) == 64 and key.stat().st_mode & 0o777 == 0o600 and value.strip() not in text
    module.write_secrets(directory)
    assert key.read_text() == value, "an existing key must never be replaced"

# Folder mode: refuses a disk that is not mounted, prepares one folder per account, keeps the marker, reports a lost disk.
with tempfile.TemporaryDirectory(prefix="cw-nas-test-") as directory:
    env = Path(directory).resolve() / ".env"
    env.write_text("WEB_PORT=18160\nWEB_ACCOUNT_NAME=owner\nCOMPOSE_PROFILES=nas-webdav\n")
    public = env.parent / "公共 folder"
    public.mkdir()
    module.SERVICE_UID = public.stat().st_uid   # whoever runs this test stands in for uid 1000

    def run(*args):
        output = io.StringIO()
        sys.argv = ["nas_config.py", *args, "--env", str(env)]
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = module.main()
        return code, output.getvalue()

    before = env.read_text()
    for value in ("relative", "/", "/etc", "/usr/share", "/mnt", str(public) + "/missing", str(public) + ":/x", "/a$b"):
        assert run("init-folder", value, "--system-disk")[0] == 1, value
    real_stat = module.os.stat
    module.os.stat = lambda path, *rest, **more: public.stat() if path == "/" else real_stat(path, *rest, **more)
    code, output = run("init-folder", str(public))
    module.os.stat = real_stat
    assert code == 1 and "--system-disk" in output and env.read_text() == before and not list(public.iterdir()), output
    assert run("init-folder", str(public), "--system-disk")[0] == 0
    marker = public / "owner" / module.MARKER
    identity = marker.read_text()
    assert module.read_env(env) == {"WEB_PORT": "18160", "WEB_ACCOUNT_NAME": "owner", "NAS_FOLDER_1": str(public / "owner"), "COMPOSE_PROFILES": "nas"}
    assert run("add-account", "friend")[0] == 0 and module.read_env(env)["NAS_FOLDER_2"] == str(public / "friend") and (public / "friend" / module.MARKER).is_file()
    assert run("add-account", "friend2")[0] == 0 and module.read_env(env)["NAS_FOLDER_3"] == str(public / "friend2") and (public / "friend2" / module.MARKER).is_file()
    assert run("init-folder", str(public), "--system-disk")[0] == 0 and marker.read_text() == identity, "running it again keeps the identity of the disk"
    assert run("check")[0] == 0
    link = module.os.link
    def no_links(*args):
        raise OSError(module.errno.EPERM, "not supported")
    module.os.link = no_links
    code, output = run("init-folder", str(public), "--system-disk")
    module.os.link = link
    assert code == 1 and "hard links" in output, "exFAT and the like are refused at set-up"
    assert sorted(item.name for item in (public / "owner").iterdir()) == [module.MARKER]
    marker.unlink()
    code, output = run("check")
    assert code == 1 and "mounted" in output
    module.SERVICE_UID += 1
    code, output = run("init-folder", str(public), "--system-disk")
    assert code == 1 and "chown" in output, "a folder the service could not write to is reported now, not at the first sync"

print("PASS shared folder: unmounted disk refused, three marked folders per account, lost disk reported")
print("PASS NAS endpoint validation, pinned addresses and drift, Cloudflare refusal, three separate account folders, firewall, key preservation")
