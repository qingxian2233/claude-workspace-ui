#!/usr/bin/env bash
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$ROOT"

usage() {
  cat <<'EOF'
Claude Workspace single-user deployment

  ./deploy.sh init /path/to/wg0-client.conf   Copy a restricted WireGuard profile and create private .env
  ./deploy.sh nas-init /shared/folder         Enable sync to a folder of this machine, one subfolder per account
  ./deploy.sh nas-init https://host[:port]/dav [ipv4,...]   Or: enable sync to a NAS elsewhere over WebDAV
  ./deploy.sh nas-check                       Check that the folder (or the NAS address) still is the right one
  ./deploy.sh add-account <name> [port]       Add a second person's own workspace
  ./deploy.sh up                              Build and start the stack
  ./deploy.sh status                          Show service health
  ./deploy.sh logs [service]                  Follow service logs
  ./deploy.sh login [1|2|3]                   Open Claude Code's interactive subscription login
  ./deploy.sh key [1|2|3]                     Print the private web access key
  ./deploy.sh verify                          Check proxy connectivity and fail-closed direct access
  ./deploy.sh shell [1|2|3]                   Open a shell in the isolated workspace
  ./deploy.sh down                            Stop services without deleting saved data
EOF
}

need_config() {
  if [[ ! -f .env || ! -f secrets/wg0.conf ]]; then
    echo "Run './deploy.sh init /path/to/wg0-client.conf' first." >&2
    exit 1
  fi
  chmod 0600 .env secrets/wg0.conf
  python3 deploy/wg_config.py secrets/wg0.conf >/dev/null
  docker compose config --quiet
}
profile_enabled() { grep -Eq "^COMPOSE_PROFILES='?(.*,)?$1(,.*)?'?\$" .env; }
workspace_service() {
  case ${1:-1} in
    1) echo workspace ;;
    2) echo workspace-2 ;;
    3) echo workspace-3 ;;
    *) echo "Use 1, 2 or 3 for the account." >&2; return 2 ;;
  esac
}

case ${1:-} in
  init)
    source_config=${2:-}
    if [[ -z "$source_config" || ! -f "$source_config" ]]; then
      echo "Usage: $0 init /path/to/wg0-client.conf" >&2
      exit 2
    fi
    if [[ -e .env || -e secrets/wg0.conf ]]; then
      echo "Local config already exists. Review it manually; init will not overwrite it." >&2
      exit 1
    fi
    mkdir -p secrets
    chmod 0700 secrets
    install -m 0600 "$source_config" secrets/wg0.conf
    if ! python3 deploy/wg_config.py secrets/wg0.conf --write-env .env; then
      rm -f secrets/wg0.conf .env
      exit 1
    fi
    echo "Private deployment config is ready. No private key was printed."
    echo "Next: ./deploy.sh up"
    ;;
  nas-init)
    need_config
    shift
    if [[ $# -eq 0 ]]; then
      echo "Usage: $0 nas-init /shared/folder [--system-disk]" >&2
      echo "   or: $0 nas-init https://nas.example.com:5245/dav [ipv4[,ipv4]] [--pin-all] [--cloudflare] [--remote-dir /folder] [--remote-dir-2 /folder] [--remote-dir-3 /folder]" >&2
      exit 2
    fi
    if [[ $1 != https://* ]]; then
      python3 deploy/nas_config.py init-folder "$@" --env .env
      echo "Next: ./deploy.sh up"
      exit 0
    fi
    python3 deploy/nas_config.py init "$@" --env .env --secrets secrets
    echo "The encryption key is in secrets/nas-cred-key (not printed). Back it up apart from the Docker volumes."
    echo "Private certificate authority? Put its PEM in secrets/nas-ca.pem."
    echo "Next: ./deploy.sh up, then each person enters their low-privilege NAS account in Settings > NAS sync."
    ;;
  nas-check)
    need_config
    python3 deploy/nas_config.py check --env .env
    ;;
  add-account)
    need_config
    if [[ -z ${2:-} ]]; then echo "Usage: $0 add-account <name> [port]" >&2; exit 2; fi
    python3 deploy/nas_config.py add-account "$2" ${3:+"$3"} --env .env
    echo "Next: ./deploy.sh up, then use the workspace number printed above with ./deploy.sh key and ./deploy.sh login."
    ;;
  up)
    need_config
    docker compose build
    docker compose up -d egress
    for _ in {1..30}; do
      state=$(docker inspect --format '{{.State.Health.Status}}' claude-workspace-egress 2>/dev/null || true)
      [[ "$state" == healthy ]] && break
      [[ "$state" == unhealthy ]] && { docker compose logs --tail=100 egress; exit 1; }
      sleep 2
    done
    if [[ ${state:-} != healthy ]]; then
      docker compose logs --tail=100 egress
      echo "WireGuard egress did not become healthy; workspace remains isolated and will not start without it." >&2
      exit 1
    fi
    # The two kinds of NAS sync share their sockets; the one that is not configured must not keep running.
    if profile_enabled nas; then docker compose --profile nas-webdav rm --stop --force nas-sync-webdav; fi
    if profile_enabled nas-webdav; then docker compose --profile nas rm --stop --force nas-sync; fi
    docker compose up -d   # everything enabled in COMPOSE_PROFILES
    docker compose ps
    echo
    echo "Open http://127.0.0.1:${WEB_PORT:-18160} through an SSH local forward."
    echo "Get the web access key with: ./deploy.sh key"
    echo "Complete Claude subscription login with: ./deploy.sh login"
    ;;
  status)
    need_config
    docker compose ps
    ;;
  logs)
    need_config
    shift
    docker compose logs --tail=100 -f "${@:-workspace}"
    ;;
  login)
    need_config
    service=$(workspace_service "${2:-}")
    docker compose exec "$service" claude
    ;;
  key)
    need_config
    service=$(workspace_service "${2:-}")
    docker compose exec "$service" cat /home/node/.claude-web/access-key
    ;;
  verify)
    need_config
    bash deploy/verify-egress.sh
    if profile_enabled nas || profile_enabled nas-webdav; then bash deploy/verify-nas.sh; fi
    ;;
  shell)
    need_config
    service=$(workspace_service "${2:-}")
    docker compose exec "$service" bash -l
    ;;
  down)
    need_config
    docker compose down
    ;;
  -h|--help|help|'') usage ;;
  *) usage >&2; exit 2 ;;
esac
