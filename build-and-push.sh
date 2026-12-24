#!/usr/bin/env bash
# =====================================================================
# build-and-push.sh —— 构建并推送镜像（默认 patch +1，双标签，push 成功才回写 .env）
#
# 用法:
#   ./build-and-push.sh                 # VERSION patch+1 → 推送 :<NEW_VER> 与 :latest
#   ./build-and-push.sh --no-push       # 只构建，不推送、不回写 .env
#   ./build-and-push.sh --no-bump       # 用当前 VERSION，不自增
#   ./build-and-push.sh --dry-run       # 只打印将要执行的命令
#   ./build-and-push.sh --platform linux/arm64
#   ./build-and-push.sh --platform linux/amd64,linux/arm64   # 自动走 buildx --push
#   ./build-and-push.sh --allow-overwrite   # 允许覆盖已存在的同版本 tag
#
# 前置: 已 docker login；.env 由 .env.example 复制而来
# 多架构: PLATFORM 含逗号 → 自动使用 docker buildx build --push（要求 buildx + binfmt）
#   Linux 无 binfmt 时先: docker run --privileged --rm tonistiigi/binfmt --install all
# =====================================================================
set -euo pipefail
cd "$(dirname "$0")"

ENV_FILE=".env"
PUSH=1
BUMP=1
DRY_RUN=0
ALLOW_OVERWRITE=0
PLATFORM_OVERRIDE=""

log()  { printf '\033[1;36m[build]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m  %s\n' "$*"; }
die()  { printf '\033[1;31m[error]\033[0m %s\n' "$*" >&2; exit 1; }
trap 'rc=$?; printf "\033[1;31m[error]\033[0m 失败于第 %s 行（退出码 %s）\n" "$LINENO" "$rc" >&2' ERR

# ---------- 参数 ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --no-push)  PUSH=0 ;;
    --no-bump)  BUMP=0 ;;
    --dry-run)  DRY_RUN=1 ;;
    --allow-overwrite) ALLOW_OVERWRITE=1 ;;
    --platform) [ $# -ge 2 ] || die "--platform 需要参数"; PLATFORM_OVERRIDE="$2"; shift ;;
    -h|--help)  sed -n '2,20p' "$0"; exit 0 ;;
    *)          die "未知参数: $1（可用: --no-push --no-bump --dry-run --platform）" ;;
  esac
  shift
done

# ---------- 读取 .env（逐键解析，不 source，避免执行任意代码）----------
env_get() {
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" 2>/dev/null \
    | head -n 1 | tr -d '\r' | sed -e 's/^["'\'']//' -e 's/["'\'']$//' -e 's/[[:space:]]*$//'
}

[ -f "$ENV_FILE" ] || die "缺少 $ENV_FILE：先执行 cp .env.example .env 并填写"
ENV_DOCKERFILE="$(env_get DOCKERFILE)"
ENV_PLATFORM="$(env_get PLATFORM)"
DOCKERFILE="${DOCKERFILE:-${ENV_DOCKERFILE:-Dockerfile}}"
PLATFORM="${PLATFORM_OVERRIDE:-${PLATFORM:-${ENV_PLATFORM:-linux/amd64}}}"

[ -f "$DOCKERFILE" ] || die "缺少 $DOCKERFILE（请在项目根目录运行）"

DOCKER_USER="$(env_get DOCKER_USER)"
IMAGE_NAME="$(env_get IMAGE_NAME)"
VERSION="$(env_get VERSION)"
[ -n "$DOCKER_USER" ] && [ -n "$IMAGE_NAME" ] && [ -n "$VERSION" ] \
  || die "$ENV_FILE 缺少 DOCKER_USER / IMAGE_NAME / VERSION"
[ "$DOCKER_USER" != "CHANGE_ME" ] && [ "$IMAGE_NAME" != "CHANGE_ME" ] \
  || die "$ENV_FILE 仍是占位值 CHANGE_ME，请填写真实 DOCKER_USER / IMAGE_NAME"
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "VERSION 必须是 X.Y.Z 三段式，当前: $VERSION"

IMAGE="${DOCKER_USER}/${IMAGE_NAME}"

# ---------- 计算新版本（默认 patch +1，B-02）----------
if [ "$BUMP" -eq 1 ]; then
  MAJOR="${VERSION%%.*}"
  REST="${VERSION#*.}"
  MINOR="${REST%%.*}"
  PATCH="${REST#*.}"
  NEW_VER="${MAJOR}.${MINOR}.$((10#$PATCH + 1))"
else
  NEW_VER="$VERSION"
fi

log "镜像 : ${IMAGE}"
log "版本 : ${VERSION} -> ${NEW_VER}$( [ "$BUMP" -eq 1 ] && printf '（patch +1）' || printf '（不自增）' )"
log "平台 : ${PLATFORM}"
log "方式 : $([ "$PUSH" -eq 1 ] && printf 'build + push' || printf 'build only')$([ "$DRY_RUN" -eq 1 ] && printf ' (dry-run)')"

run() {
  if [ "$DRY_RUN" -eq 1 ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi
}

# ---------- 多架构判定 + 重复发布保护（B-11 / B-12）----------
MULTI_ARCH=0
case "$PLATFORM" in *,*) MULTI_ARCH=1 ;; esac
if [ "$MULTI_ARCH" -eq 1 ] && [ "$PUSH" -eq 0 ]; then
  die "多架构构建必须推送（PLATFORM=${PLATFORM}），不支持 --no-push"
fi

if [ "$DRY_RUN" -eq 0 ] && [ "$PUSH" -eq 1 ] && command -v docker >/dev/null 2>&1; then
  if docker manifest inspect "${IMAGE}:${NEW_VER}" >/dev/null 2>&1; then
    if [ "$ALLOW_OVERWRITE" -eq 0 ]; then
      die "版本 ${NEW_VER} 已存在于 ${IMAGE}:${NEW_VER}；确认覆盖请加 --allow-overwrite"
    fi
    warn "版本 ${NEW_VER} 已存在，按 --allow-overwrite 覆盖"
  fi
  LATEST_REF="$(docker manifest inspect "${IMAGE}:latest" 2>/dev/null | grep -m1 '"digest"' | cut -d'"' -f4 || true)"
  [ -n "$LATEST_REF" ] && warn ":latest 当前指向 ${LATEST_REF}，本次发布将替换"
fi

# ---------- 构建 + 推送（B-03 / B-05 / B-13）----------
if [ "$MULTI_ARCH" -eq 1 ]; then
  # 多架构：buildx 直接 --push（多平台镜像无法 --load 到本地）
  run docker buildx build \
    --platform "$PLATFORM" \
    --build-arg APP_VERSION="$NEW_VER" \
    -f "$DOCKERFILE" \
    -t "${IMAGE}:${NEW_VER}" \
    -t "${IMAGE}:latest" \
    --push .
else
  run docker build \
    --platform "$PLATFORM" \
    --build-arg APP_VERSION="$NEW_VER" \
    -f "$DOCKERFILE" \
    -t "${IMAGE}:${NEW_VER}" \
    -t "${IMAGE}:latest" \
    .
  if [ "$PUSH" -eq 1 ]; then
    run docker push "${IMAGE}:${NEW_VER}"
    run docker push "${IMAGE}:latest"
  fi
fi

# ---------- 仅推送成功且非 dry-run 才回写 .env（B-04）----------
if [ "$PUSH" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  TMP_FILE="$(mktemp)"
  sed -E "s|^[[:space:]]*VERSION[[:space:]]*=.*|VERSION=${NEW_VER}|" "$ENV_FILE" > "$TMP_FILE"
  mv "$TMP_FILE" "$ENV_FILE"
  log ".env 已回写 VERSION=${NEW_VER}"
else
  warn "未推送或 dry-run：.env 保持 VERSION=${VERSION} 不变"
fi

log "完成：${IMAGE}:${NEW_VER} 与 ${IMAGE}:latest"
