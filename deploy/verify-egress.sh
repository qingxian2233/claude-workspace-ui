#!/usr/bin/env bash
set -Eeuo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

mode=$(docker inspect --format '{{.HostConfig.NetworkMode}}' claude-workspace)
if [[ "$mode" != none ]]; then
  echo "FAIL: workspace network mode is '$mode', expected 'none'." >&2
  exit 1
fi
echo "PASS: workspace has no Docker network interface."

if docker exec claude-workspace curl --noproxy '*' --silent --show-error --connect-timeout 4 --max-time 6 https://api.anthropic.com/ -o /dev/null >/dev/null 2>&1; then
  echo "FAIL: a direct request reached api.anthropic.com." >&2
  exit 1
fi
echo "PASS: direct egress without the local proxy fails."

status=$(docker exec claude-workspace curl --proxy http://127.0.0.1:18080 --silent --show-error --connect-timeout 10 --max-time 25 -o /dev/null -w '%{http_code}' https://api.anthropic.com/)
if [[ ! "$status" =~ ^[0-9]{3}$ || "$status" == 000 ]]; then
  echo "FAIL: proxy path did not complete HTTPS (status '$status')." >&2
  exit 1
fi
echo "PASS: HTTPS completed through the required WireGuard proxy path (HTTP $status; no model request)."

policy=$(docker exec claude-workspace-egress iptables -S OUTPUT)
if ! grep -q -- '-P OUTPUT DROP' <<<"$policy"; then
  echo "FAIL: egress container does not have a DROP output policy." >&2
  exit 1
fi
echo "PASS: WireGuard egress container has a DROP-by-default output firewall."
echo "No model request was sent by this check."
