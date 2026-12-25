#!/usr/bin/env bash
# The real containers of both accounts and nas-sync, with a shared folder of this machine as the target. With the
# argument `all` also over WebDAV, against a fake NAS on a private Docker network. Builds the images, checks firewall, mounts, users and
# routes from inside, and syncs one file per account. Uses its own Compose project, folder and volumes and removes
# them afterwards. No WireGuard, no Claude login, no real NAS.
# Needs Docker with Compose v2, python3 and openssl; works with Docker Desktop.
set -Eeuo pipefail
KIND=${1:-folder}; [[ $KIND == folder || $KIND == all ]] || { echo "Usage: $0 [all]" >&2; exit 2; }
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P); cd "$ROOT"
unset "${!WEB_@}" "${!NAS_@}" "${!EGRESS_@}" "${!COMPOSE_@}" 2>/dev/null || true   # the shell would override the test's own .env
# Everything has its own name (tests/compose.boundary.yaml): containers, image tags, volumes, networks and ports. A
# deployment on this machine is neither used nor touched, except that both compete for CPU, memory and disk.
export CW_CONTAINER_NAMES=cw-boundary-test
if docker ps -a --format '{{.Names}}' | grep -q '^cw-boundary-test'; then
  echo "Containers named cw-boundary-test* exist: another run is active, or one was cut off. Look at them first; to remove them: docker rm -f \$(docker ps -aq --filter name=^cw-boundary-test)" >&2; exit 2
fi
before=$(docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | sort; docker images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep '^claude-workspace' | sort || true)
WORK="$ROOT/test-results/docker-boundary-$$"; mkdir -p "$WORK"
fail() { echo "FAIL: $*" >&2; exit 1; }
compose() { docker compose --project-name cw-boundary-test --profile second --profile third --profile nas --profile nas-webdav -f compose.yaml -f tests/compose.boundary.yaml "$@"; }
build() {
  if [[ -n ${CW_BUILD_PROXY:-} ]]; then
    compose build --build-arg "HTTP_PROXY=$CW_BUILD_PROXY" --build-arg "HTTPS_PROXY=$CW_BUILD_PROXY" \
      --build-arg "ALL_PROXY=$CW_BUILD_PROXY" --build-arg "http_proxy=$CW_BUILD_PROXY" \
      --build-arg "https_proxy=$CW_BUILD_PROXY" --build-arg "all_proxy=$CW_BUILD_PROXY" "$@"
  else
    compose build "$@"
  fi
}
cleanup() {
  code=$?
  if [[ $code -ne 0 ]]; then compose ps -a || true; compose logs --tail=40 || true; fi
  # Files the containers wrote belong to uid 1000; remove them from a container.
  docker run --rm --user 0:0 --network none -v "$WORK:/work" --entrypoint sh cw-boundary-test-nas-sync:local -c 'rm -rf /work/shared' >/dev/null 2>&1 || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  cd "$ROOT"; rm -rf "$WORK"; exit "$code"
}
tar -cf - --exclude=./node_modules --exclude=./.git --exclude=./secrets --exclude=./.env --exclude=./test-results . | tar -xf - -C "$WORK"
cd "$WORK"; trap cleanup EXIT
mkdir -m 0700 secrets
printf '%s\n' COMPOSE_PROJECT_NAME=cw-boundary-test WEB_PORT=18960 WEB_ACCOUNT_NAME=owner EGRESS_TUNNEL_ADDRESS=10.77.0.2/30 EGRESS_PEER_ADDRESS=10.77.0.1 > .env
python3 deploy/nas_config.py add-account friend 18961 --env .env
python3 deploy/nas_config.py add-account friend2 18962 --env .env
# The account folders exist beforehand and are open to all, since the user running this test is not always uid 1000.
mkdir -p shared/owner shared/friend shared/friend2; chmod 0777 shared/owner shared/friend shared/friend2; echo 'not for the container' > shared/other.txt
python3 deploy/nas_config.py init-folder "$WORK/shared" --system-disk --env .env

# One at a time with plain output, so that a slow download can be told from a build that hangs. The workspace image
# downloads Claude Code (about 150 MB).
for service in nas-sync gateway workspace; do echo "--- $(date +%T) building the image of $service"; build --progress plain "$service"; done; echo "--- $(date +%T) images ready"
compose up -d --no-deps --wait --wait-timeout 90 workspace workspace-2 workspace-3 gateway gateway-2 gateway-3 nas-sync
echo "PASS: images build; all three workspaces (through deploy/with-proxy.mjs), all three gateways and nas-sync are healthy."

# sync <kind>: each person logs in through their own gateway and syncs one file.
sync() {
  for slot in 1 2 3; do
    if [[ $slot -eq 1 ]]; then account=owner; suffix=; elif [[ $slot -eq 2 ]]; then account=friend; suffix=-2; else account=friend2; suffix=-3; fi
    docker exec "cw-boundary-test$suffix" sh -c "echo 'from $account' > /workspace/exchange/$account.txt"
    key=$(docker exec "cw-boundary-test$suffix" cat /home/node/.claude-web/access-key)
    if [[ $1 == folder ]]; then login=; directory="$WORK/shared/$account"; echo "for $account" > "shared/$account/material.txt"; login='"fromNas":"material.txt","readOnly":true,'; else login='"username":"sync-user","password":"boundary-test-password",'; directory="/dav/claude-workspace/$account"; fi
    CW_CLIENT="{\"account\":\"$account\",\"key\":\"$key\",$login\"file\":\"$account.txt\",\"directory\":\"$directory\"}" \
      docker exec -i -e CW_CLIENT "cw-boundary-test-gateway$suffix" node --input-type=module - < tests/fixtures/boundary-client.mjs
  done
}

echo "--- Target: a shared folder of this machine"
bash deploy/verify-nas.sh
sync folder
for account in owner friend friend2; do
  [[ $(cat "shared/$account/$account.txt") == "from $account" ]] || fail "shared/$account does not hold the synced file."
  if docker exec "cw-boundary-test$([[ $account == friend ]] && echo -2 || [[ $account == friend2 ]] && echo -3)" ls "/workspace/exchange/$account.txt" >/dev/null 2>&1; then fail "the synced file was not removed from the outbox of $account."; fi
done
if docker exec cw-boundary-test sh -c 'touch /workspace/inbox/probe || ln -s /library/2 /workspace/inbox/probe || mkdir /workspace/inbox/probe' 2>/dev/null; then fail "the inbox is writable in the workspace."; fi
echo "PASS: the workspace can read its inbox but not write to it."
if docker exec cw-boundary-test-nas-sync sh -c 'ls -R /library' | grep -q other.txt; then fail "nas-sync sees other files of the shared folder."; fi
echo "PASS: each file is in its own account's folder, readable on the host, and gone from the outbox; the rest of the shared folder is invisible to nas-sync."

after=$(docker ps -a --no-trunc --format '{{.ID}} {{.Names}}' | grep -v ' cw-boundary-test' | sort; docker images --no-trunc --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep '^claude-workspace' | sort || true)
[[ "$after" == "$before" ]] || fail "containers or claude-workspace* images of this machine changed during the test (by this script, or by something else):
$(diff <(echo "$before") <(echo "$after") || true)"
echo "PASS: all other containers and all claude-workspace* images are the same as before."

for port in 18960 18961 18962; do
  python3 -c 'import sys,urllib.request; assert urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/health", timeout=5).status == 200' "$port" 2>/dev/null \
    || { docker inspect cw-boundary-test-gateway cw-boundary-test-gateway-2 cw-boundary-test-gateway-3 --format "{{.Name}} host-bindings={{json .HostConfig.PortBindings}} actual={{json .NetworkSettings.Ports}}" 2>/dev/null || true; fail "the web page is not reachable on 127.0.0.1:$port of this host."; }
done
echo "PASS: all three web pages answer on their own loopback port of the host."
for gateway in cw-boundary-test-gateway cw-boundary-test-gateway-2 cw-boundary-test-gateway-3; do
  if docker exec "$gateway" node -e 'fetch("https://api.anthropic.com/", { signal: AbortSignal.timeout(4000) }).then(() => process.exit(3), () => process.exit(0))'; then
    echo "PASS: $gateway has no direct Internet egress."
  else
    fail "$gateway can reach the Internet directly."
  fi
done
if [[ $KIND == folder ]]; then echo "All Docker boundary checks passed (shared folder)."; exit 0; fi

echo "--- Target: WebDAV"
mkdir test-tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout test-tls/tls.key -out test-tls/tls.crt -days 2 -subj /CN=nas.test -addext subjectAltName=DNS:nas.test 2>/dev/null
chmod 0644 test-tls/*
compose rm --stop --force nas-sync >/dev/null
python3 deploy/nas_config.py init https://nas.test:8443/dav 10.213.77.10 --env .env --secrets secrets
cat test-tls/tls.crt > secrets/nas-ca.pem
compose up -d --no-deps --wait --wait-timeout 90 fake-nas fake-other nas-sync-webdav
bash deploy/verify-nas.sh
docker exec --user 1000:1000 cw-boundary-test-nas-webdav node -e 's=require("net").connect(8443,"10.213.77.10");s.on("error",()=>process.exit(1));s.on("connect",()=>process.exit(0))' || fail "nas-sync cannot reach the NAS."
if docker exec --user 1000:1000 cw-boundary-test-nas-webdav node -e 's=require("net").connect(8443,"10.213.77.11");s.setTimeout(3000,()=>process.exit(1));s.on("error",()=>process.exit(1));s.on("connect",()=>process.exit(0))'; then fail "nas-sync reached another host in its own network."; fi
if docker exec --user 1000:1000 cw-boundary-test-nas-webdav node -e 'require("dns").lookup("example.com",e=>process.exit(e?1:0))'; then fail "nas-sync can use DNS."; fi
echo "PASS: from inside nas-sync, the NAS is reachable; a neighbouring host and DNS are not."

sync webdav

everything=$(compose logs --no-color 2>&1; docker inspect cw-boundary-test cw-boundary-test-2 cw-boundary-test-3 cw-boundary-test-gateway cw-boundary-test-gateway-2 cw-boundary-test-gateway-3 cw-boundary-test-nas-webdav; docker exec --user 1000:1000 cw-boundary-test-nas-webdav sh -c 'cat /state/webdav/credentials.json /state/webdav/tasks/*.json')
cipher=$(cat secrets/nas-cred-key)
if grep -qF -e boundary-test-password -e "$cipher" -e "$(printf 'sync-user:boundary-test-password' | base64)" <<<"$everything"; then fail "a credential or the key appears in logs, container settings or state."; fi
echo "PASS: no credential or key in logs, container settings or saved state."

echo "All Docker boundary checks passed (shared folder and WebDAV)."
