#!/usr/bin/env bash
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd "$ROOT"

usage() {
  cat <<'EOF'
Claude Workspace single-user deployment

  ./deploy.sh init /path/to/wg0-client.conf   Copy a restricted WireGuard profile and create private .env
  ./deploy.sh up                              Build and start the stack
  ./deploy.sh status                          Show service health
  ./deploy.sh logs [service]                  Follow service logs
  ./deploy.sh login                           Open Claude Code's interactive subscription login
  ./deploy.sh key                             Print the private web access key
  ./deploy.sh verify                          Check proxy connectivity and fail-closed direct access
  ./deploy.sh shell                           Open a shell in the isolated workspace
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
    docker compose up -d workspace gateway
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
    docker compose exec workspace claude
    ;;
  key)
    need_config
    docker compose exec workspace cat /home/node/.claude-web/access-key
    ;;
  verify)
    need_config
    bash deploy/verify-egress.sh
    ;;
  shell)
    need_config
    docker compose exec workspace bash -l
    ;;
  down)
    need_config
    docker compose down
    ;;
  -h|--help|help|'') usage ;;
  *) usage >&2; exit 2 ;;
esac
