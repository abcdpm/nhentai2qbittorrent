#!/bin/sh
# =====================================================================
# entrypoint.sh —— PUID/PGID/UMASK 通用降权入口（Dockerfile 标准模板）
#   docker run -e PUID=1000 -e PGID=1000 -e UMASK=002 ...
#   以 root 启动：stat 幂等检查目录属主 → chown → setpriv 降权后 exec
#   以非 root 启动（USER / compose user:）：仅建目录，直接透传
# =====================================================================
set -eu

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
UMASK="${UMASK:-002}"
APP_DIRS="${APP_DIRS:-/app/data}"

umask "$UMASK"

# 已由 USER / Compose user: 以非 root 启动 → 仅保证目录存在，直接透传
if [ "$(id -u)" -ne 0 ]; then
  for d in $APP_DIRS; do
    mkdir -p "$d" 2>/dev/null || true
  done
  exec "$@"
fi

if [ "$PUID" = "0" ]; then
  echo "[entrypoint] ERROR: 禁止以 root (PUID=0) 运行，请设置 PUID>=1（如 1000 或 Unraid 的 99）" >&2
  exit 1
fi

for d in $APP_DIRS; do
  mkdir -p "$d"
  current_owner="$(stat -c '%u:%g' "$d" 2>/dev/null || echo '')"
  if [ "$current_owner" != "${PUID}:${PGID}" ]; then
    echo "[entrypoint] 修正目录属主: $d (${current_owner:-unknown} -> ${PUID}:${PGID})"
    chown -R "${PUID}:${PGID}" "$d"
  fi
done

if command -v setpriv >/dev/null 2>&1; then
  exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups "$@"
elif command -v gosu >/dev/null 2>&1; then
  exec gosu "${PUID}:${PGID}" "$@"
elif command -v su-exec >/dev/null 2>&1; then
  exec su-exec "${PUID}:${PGID}" "$@"
else
  echo "[entrypoint] ERROR: 缺少降权工具 (setpriv / gosu / su-exec)" >&2
  exit 1
fi
