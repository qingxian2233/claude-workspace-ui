#!/usr/bin/env bash
# Runtime check of the NAS boundary, for whichever kind of NAS sync runs. Sends no credentials and no WebDAV request.
set -Eeuo pipefail
names=${CW_CONTAINER_NAMES:-claude-workspace}   # tests/docker-boundary.sh uses its own names
fail() { echo "FAIL: $*" >&2; exit 1; }
running() { [[ $(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null) == true ]]; }
addresses=(); port=
if running "$names-nas-sync"; then
  nas=$names-nas-sync; mode=folder
  if running "$names-nas-webdav"; then fail "both kinds of NAS sync are running."; fi
else
  nas=$names-nas-webdav; mode=webdav
  running "$nas" || fail "NAS sync is not running."
  url=$(docker exec "$nas" printenv NAS_WEBDAV_URL)
  IFS=, read -r -a addresses <<<"$(docker exec "$nas" printenv NAS_IPS)"
  port=$(python3 -c 'import sys; from urllib.parse import urlsplit; print(urlsplit(sys.argv[1]).port or 443)' "$url")
fi
mounts() { docker inspect --format '{{range .Mounts}}{{println .Name .Destination}}{{end}}' "$1" | sed '/^ *$/d'; }

workspaces=("$names")
for suffix in -2 -3; do if docker inspect "$names$suffix" >/dev/null 2>&1; then workspaces+=("$names$suffix"); fi; done
for workspace in "${workspaces[@]}"; do
  [[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$workspace") == none ]] || fail "$workspace has a network."
  if mounts "$workspace" | grep -Eq 'nas_state|nas_http|nas-sync|/library|docker\.sock'; then fail "$workspace mounts a NAS service volume."; fi
  if docker exec "$workspace" printenv | grep -q '^NAS_'; then fail "$workspace has NAS settings."; fi
  # Were the inbox writable, a link put there by Claude could make nas-sync write into another account's folder.
  if [[ $(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/workspace/inbox"}}{{.RW}}{{end}}{{end}}' "$workspace") != false ]]; then fail "/workspace/inbox is not a read-only mount in $workspace."; fi
  interfaces=$(docker exec "$workspace" ls /sys/class/net | tr '\n' ' ')
  [[ "$interfaces" != *eth* ]] || fail "$workspace has a network interface: $interfaces"
  for address in ${addresses[@]+"${addresses[@]}"}; do
    if docker exec "$workspace" curl --noproxy '*' -sk --connect-timeout 3 --max-time 5 -o /dev/null "https://$address:$port/"; then fail "$workspace reached the NAS directly."; fi
  done
done
echo "PASS: ${workspaces[*]}: no network, no route to the NAS, none of its volumes or settings."
if [[ ${#workspaces[@]} -gt 1 ]]; then
  for ((i=0; i<${#workspaces[@]}; i++)); do
    for ((j=i+1; j<${#workspaces[@]}; j++)); do
      shared=$(comm -12 <(mounts "${workspaces[$i]}" | cut -d' ' -f1 | sort) <(mounts "${workspaces[$j]}" | cut -d' ' -f1 | sort) | grep -v '_egress_socket$' || true)
      [[ -z "$shared" ]] || fail "${workspaces[$i]} and ${workspaces[$j]} share volumes: $shared"
    done
  done
  echo "PASS: ${workspaces[*]} share no files, logins or sockets except the read-only egress socket."
fi

actual=$(mounts "$nas" | awk '{print $NF}' | LC_ALL=C sort | tr '\n' ' ')
if [[ $mode == folder ]]; then expected="/state "; else expected="/run/secrets/nas_ca /run/secrets/nas_cred_key /state "; fi
for slot in $(seq 1 ${#workspaces[@]}); do
  expected+="/exchange/$slot /run/nas-sync/$slot "
  [[ $mode != folder ]] || expected+="/library/$slot /inbox/$slot "
done
expected=$(tr ' ' '\n' <<<"$expected" | sed '/^$/d' | LC_ALL=C sort | tr '\n' ' ')
[[ "$actual" == "$expected" ]] || fail "unexpected mounts in nas-sync: $actual"
if docker exec --user 1000:1000 "$nas" sh -c 'touch /exchange/1/.probe || touch /exchange/2/.probe' 2>/dev/null; then fail "an exchange folder is writable in nas-sync."; fi
owner=$(docker exec "$nas" sh -c 'for p in /proc/[0-9]*; do case "$(tr "\0" " " <$p/cmdline)" in "node /opt/claude-nas-sync/server.mjs "*) awk "/^(Uid|CapEff|NoNewPrivs)/{print \$2}" $p/status | tr "\n" " ";; esac; done')
[[ "$owner" == "1000 0000000000000000 1 " ]] || fail "the nas-sync process is not unprivileged (uid, capabilities, no_new_privs): $owner"
echo "PASS: nas-sync runs without privileges and mounts only exchange folders (read-only), state, sockets and $([[ $mode == folder ]] && echo 'the target folders and inboxes' || echo 'its two secrets')."

if [[ $mode == folder ]]; then
  [[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$nas") == none ]] || fail "nas-sync has a network."
  interfaces=$(docker exec "$nas" ls /sys/class/net | tr '\n' ' ')
  [[ "$interfaces" != *eth* ]] || fail "nas-sync has a network interface: $interfaces"
  echo "PASS: nas-sync has no network."
  exit 0
fi

rules=$(docker exec "$nas" iptables -S OUTPUT | sort)
expected=$({ echo "-P OUTPUT DROP"; for address in "${addresses[@]}"; do echo "-A OUTPUT -d $address/32 -p tcp -m tcp --dport $port -j ACCEPT"; done; echo "-A OUTPUT -m conntrack --ctstate ESTABLISHED -j ACCEPT"; } | sort)
[[ "$rules" == "$expected" ]] || fail "nas-sync output rules differ from the pinned addresses:
$rules"
if docker exec --user 1000:1000 "$nas" node -e 's=require("net").connect(443,"1.1.1.1");s.setTimeout(4000,()=>process.exit(1));s.on("error",()=>process.exit(1));s.on("connect",()=>process.exit(0))'; then fail "nas-sync reached another Internet address."; fi
echo "PASS: nas-sync can open connections to port $port on ${addresses[*]} only."
