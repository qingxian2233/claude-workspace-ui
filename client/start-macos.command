#!/bin/bash
# Double-click in Finder, or run in Terminal with the options of claude-workspace.mjs.
cd "$(dirname "$0")" || exit 1
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if command -v node >/dev/null 2>&1; then
  node ./claude-workspace.mjs --reconnect "$@"
  code=$?
else
  echo '没有找到 Node.js。请到 https://nodejs.org/ 安装 LTS 版本，再运行一次。'
  code=1
fi
if [[ $code -ne 0 && -t 0 ]]; then read -r -p '按回车关闭。'; fi
exit "$code"
