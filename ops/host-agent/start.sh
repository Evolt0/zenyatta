#!/bin/sh
# Starts the host-side omp/agy bridge. Run this from a normal desktop terminal;
# it needs the host's omp/agy login and macOS environment.
set -eu
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
STATE="$HOME/.local/state/zenyatta-host-agent"
CONFIG="$HOME/.config/zenyatta"
mkdir -p "$STATE" "$CONFIG"
chmod 700 "$STATE" "$CONFIG"
TOKEN="$CONFIG/host-agent-token"
if [ ! -s "$TOKEN" ]; then
  umask 077
  openssl rand -hex 32 > "$TOKEN"
fi
chmod 600 "$TOKEN"
export ZEN_HOST_AGENT_TOKEN_FILE="$TOKEN"
export ZEN_HOST_AGENT_STATE="$STATE"
export ZEN_HOST_AGENT_PORT="${ZEN_HOST_AGENT_PORT:-8791}"
if [ -s "$TOKEN" ] && curl -sS --max-time 2 -H "Authorization: Bearer $(cat "$TOKEN")" "http://127.0.0.1:${ZEN_HOST_AGENT_PORT:-8791}/health" >/dev/null 2>&1; then
  echo "宿主代理已在运行"
  exit 0
fi
if [ -z "${ZEN_HOST_AGENT_PROJECTS:-}" ] && [ -s "$CONFIG/host-agent-projects.json" ]; then
  ZEN_HOST_AGENT_PROJECTS=$(cat "$CONFIG/host-agent-projects.json")
fi
if [ -z "${ZEN_HOST_AGENT_PROJECTS:-}" ]; then
  echo "未配置宿主项目映射：设置 ZEN_HOST_AGENT_PROJECTS 环境变量，或写入 $CONFIG/host-agent-projects.json（JSON：{\"目录名\":\"宿主绝对路径\"}）。" >&2
  exit 1
fi
export ZEN_HOST_AGENT_PROJECTS
# Self-development uses this checkout, not a directory selected by the message sender.
export ZEN_HOST_AGENT_SELF_ROOT="$ROOT"
exec node "$ROOT/ops/host-agent/bridge.mjs"
