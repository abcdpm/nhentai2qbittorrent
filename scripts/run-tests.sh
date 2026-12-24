#!/usr/bin/env bash
# =====================================================================
# run-tests-template.sh —— 测试闭环总控（模板）
# 复制到项目：cp <documents>/tooling/run-tests-template.sh scripts/run-tests.sh && chmod +x
# 用法: bash scripts/run-tests.sh [--skip-env] [--with-build] [--report <path>]
# 五层: L1 静态与类型 → L2 单元 → L3 功能 → L4 回归 → L5 环境与联动
# 产出: tests/test-report.md（每层 命令/结果/耗时/备注 + 汇总 + 剩余风险）
# 行为: 失败即停（某层失败后其余层记为「跳过：前序层失败」）；全部跳过不算通过
# 退出码: 0 全绿 ｜ 1 有失败层或存在未执行的必需层 ｜ 2 参数错误
# =====================================================================
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd || pwd)"
cd "$ROOT"

REPORT="tests/test-report.md"
SKIP_ENV=0
WITH_BUILD=0
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-env)   SKIP_ENV=1 ;;
    --with-build) WITH_BUILD=1 ;;
    --report)     shift; REPORT="${1:-tests/test-report.md}" ;;
    -h|--help)    sed -n '2,10p' "$0"; exit 0 ;;
    *)            echo "[error] 未知参数: $1" >&2; exit 2 ;;
  esac
  shift
done

BE="./scripts/test-backend.sh"
FE="./scripts/test-frontend.sh"
TOOLING="/workspace/documents/tooling"

# 可靠识别 Compose 文件（避免通配未匹配导致漏检）
compose_files() { find . -maxdepth 1 -type f \( -name 'docker-compose*.yml' -o -name 'docker-compose*.yaml' -o -name 'compose*.yml' -o -name 'compose*.yaml' \) -print 2>/dev/null; }
compose_v2() { command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; }

info() { printf '\033[1;36m[loop]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[ ok ]\033[0m %s\n' "$*"; }
bad()  { printf '\033[1;31m[fail]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }

mkdir -p "$(dirname "$REPORT")"
PASS=0; FAILED=0; SKIPPED=0
: > "$REPORT"
{
  echo "# 测试执行报告"
  echo
  echo "- 时间：$(date '+%Y-%m-%d %H:%M:%S')"
  if git rev-parse --abbrev-ref HEAD >/dev/null 2>&1; then
    echo "- 分支/提交：$(git rev-parse --abbrev-ref HEAD) @ $(git rev-parse --short HEAD 2>/dev/null)"
  fi
  echo
  echo "| 层 | 命令 | 结果 | 耗时 | 备注 |"
  echo "|---|---|---|---|---|"
} >> "$REPORT"

record() { # record <id> <name> <rc> <dur> <cmd> [note]
  local id="$1" name="$2" rc="$3" dur="$4" cmd="$5" note="${6:-}"
  case "$rc" in
    0) PASS=$((PASS + 1));  echo "| $id $name | \`$cmd\` | 通过 | ${dur}s | $note |" >> "$REPORT" ;;
    3) [ -z "$note" ] && note="该模式无测试可执行（退出码 3）"
       SKIPPED=$((SKIPPED + 1)); echo "| $id $name | \`$cmd\` | 跳过 | ${dur}s | $note |" >> "$REPORT" ;;
    *) FAILED=$((FAILED + 1));   echo "| $id $name | \`$cmd\` | 失败 | ${dur}s | $note |" >> "$REPORT" ;;
  esac
}

layer() { # layer <id> <name> <展示命令> <cmd...>
  local id="$1" name="$2" disp="$3"; shift 3
  local t0 dur rc
  t0=$(date +%s)
  info "===== [$id $name] $disp ====="
  "$@"
  rc=$?
  dur=$(( $(date +%s) - t0 ))
  record "$id" "$name" "$rc" "$dur" "$disp"
  return $rc
}

skip_layer() { # skip_layer <id> <name> <原因>
  info "===== [$1 $2] 跳过：$3 ====="
  record "$1" "$2" 3 0 "-" "$3"
  return 0
}

# 依次跑后端/前端同一模式（0 通过 / 3 全跳过 / 1 失败）
run_mode() { # <backend-arg> <frontend-arg>
  local rc=0 executed=0 r
  if [ -f "$BE" ]; then
    bash "$BE" "$1"; r=$?
    case "$r" in 0) executed=1 ;; 3) ;; *) rc=1 ;; esac
  fi
  if [ -f "$FE" ]; then
    bash "$FE" "$2"; r=$?
    case "$r" in 0) executed=1 ;; 3) ;; *) rc=1 ;; esac
  fi
  [ "$rc" -ne 0 ] && return 1
  [ "$executed" -eq 1 ] && return 0
  return 3
}

# ---------- L1：静态与类型检查（含测试点自动补齐）----------
L1_NOTES=""
static_checks() {
  local rc=0 s checked=0
  # 1) 缺测试点则自动补齐（TS-15）
  if [ ! -f tests/test-points.md ] && [ -f "$BE" ]; then
    bash "$BE" --gen-points >/dev/null 2>&1 && L1_NOTES="已自动生成 tests/test-points.md"
  fi
  # 2) 项目内 shell 脚本语法
  for s in scripts/*.sh; do
    [ -f "$s" ] || continue
    bash -n "$s" || rc=1
    checked=$((checked + 1))
  done
  # 3) JSON 配置合法性
  for s in package.json .vscode/tasks.json .vscode/settings.json; do
    [ -f "$s" ] || continue
    node -e "JSON.parse(require('fs').readFileSync('$s','utf8'))" >/dev/null 2>&1 || { bad "JSON 非法: $s"; rc=1; }
    checked=$((checked + 1))
  done
  # 4) Compose 配置校验（find 识别；--skip-env 跳过；V2 不可用则明确跳过）
  if [ -n "$(compose_files)" ]; then
    if [ "$SKIP_ENV" -ne 0 ]; then
      L1_NOTES="${L1_NOTES}已按 --skip-env 跳过 compose 校验 "
    elif ! compose_v2; then
      L1_NOTES="${L1_NOTES}Docker Compose V2 不可用，未执行 compose 校验 "
    else
      docker compose config -q || rc=1
      checked=$((checked + 1))
    fi
  fi
  # 5) Dockerfile 结构与 hadolint
  if [ -f Dockerfile ]; then
    if [ -f "$TOOLING/dockerfile-check.sh" ]; then
      bash "$TOOLING/dockerfile-check.sh" . >/dev/null || rc=1
      checked=$((checked + 1))
    fi
    if [ "$SKIP_ENV" -eq 0 ]; then
      if [ -f "$TOOLING/run-hadolint.sh" ] && command -v docker >/dev/null 2>&1; then
        bash "$TOOLING/run-hadolint.sh" . "$TOOLING/.hadolint.yaml" >/dev/null 2>&1 || rc=1
        checked=$((checked + 1))
      fi
    fi
  fi
  # 6) 前端类型检查 / lint（rc=3 表示无静态检查项）
  if [ -f "$FE" ]; then
    bash "$FE" --static
    local fe_rc=$?
    [ "$fe_rc" -eq 3 ] || { [ "$fe_rc" -eq 0 ] || rc=1; checked=$((checked + 1)); }
  fi
  # 无任何可检查项 → 返回 3（跳过），不得误报通过
  [ "$rc" -eq 0 ] && [ "$checked" -eq 0 ] && return 3
  return $rc
}

# ---------- L5：环境与联动检查 ----------
env_checks() {
  local rc=0 checked=0
  if [ -n "$(compose_files)" ]; then
    if ! compose_v2; then
      warn "Docker Compose V2 不可用，环境层未校验 compose（不计为通过）"
    else
      docker compose config -q || rc=1
      docker compose config --images 2>/dev/null | grep -E ':latest$' && { warn "存在 latest 标签"; rc=1; }
      checked=$((checked + 1))
    fi
  fi
  if [ -f .env ] && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git check-ignore -q .env || { warn ".env 未被 .gitignore 忽略"; rc=1; }
    checked=$((checked + 1))
  fi
  if [ -f .dockerignore ]; then
    grep -qxF '.env' .dockerignore || { warn ".dockerignore 缺少 .env"; rc=1; }
    checked=$((checked + 1))
  fi
  if [ "$WITH_BUILD" -eq 1 ] && [ -f Dockerfile ] && command -v docker >/dev/null 2>&1; then
    docker buildx build --check . || rc=1
    checked=$((checked + 1))
  fi
  # 环境层无可执行检查 → 返回 3（跳过），不得当作通过
  [ "$rc" -eq 0 ] && [ "$checked" -eq 0 ] && return 3
  return $rc
}

# ---------- 执行五层（失败即停，符合 §7.2）----------
HAS_SCRIPT=0
if [ -f "$BE" ] || [ -f "$FE" ]; then HAS_SCRIPT=1; fi

HALT=0
T0=$(date +%s)
info "===== [L1 静态与类型] scripts/*.sh + JSON + compose + Dockerfile + 前端 --static ====="
static_checks
L1_RC=$?
L1_DUR=$(( $(date +%s) - T0 ))
record "L1" "静态与类型" "$L1_RC" "$L1_DUR" "bash -n / JSON / compose config / dockerfile-check / hadolint / 前端 --static" "$L1_NOTES"
[ "$L1_RC" -eq 1 ] && HALT=1

if [ "$HAS_SCRIPT" -eq 1 ]; then
  if [ "$HALT" -eq 0 ]; then
    layer "L2" "单元" "test-backend.sh --unit / test-frontend.sh --unit" run_mode --unit --unit; L2_RC=$?
    [ "$L2_RC" -eq 1 ] && HALT=1
  else skip_layer "L2" "单元" "前序层失败（失败即停）"; L2_RC=3; fi

  if [ "$HALT" -eq 0 ]; then
    layer "L3" "功能" "test-backend.sh --functional / test-frontend.sh --functional" run_mode --functional --functional; L3_RC=$?
    [ "$L3_RC" -eq 1 ] && HALT=1
  else skip_layer "L3" "功能" "前序层失败（失败即停）"; L3_RC=3; fi

  if [ "$HALT" -eq 0 ]; then
    layer "L4" "回归" "test-backend.sh --regression / test-frontend.sh --regression" run_mode --regression --regression; L4_RC=$?
    [ "$L4_RC" -eq 1 ] && HALT=1
  else skip_layer "L4" "回归" "前序层失败（失败即停）"; L4_RC=3; fi
else
  L2_RC=3; L3_RC=3; L4_RC=3
  skip_layer "L2" "单元" "未找到 scripts/test-backend.sh 与 scripts/test-frontend.sh"
  skip_layer "L3" "功能" "未找到测试脚本"
  skip_layer "L4" "回归" "未找到测试脚本"
fi

if [ "$SKIP_ENV" -eq 1 ]; then
  skip_layer "L5" "环境与联动" "使用 --skip-env"
elif [ "$HALT" -eq 1 ]; then
  skip_layer "L5" "环境与联动" "前序层失败（失败即停）"
else
  layer "L5" "环境与联动" "compose config -q / git check-ignore .env / .dockerignore" env_checks
fi

# ---------- 汇总与剩余风险 ----------
{
  echo
  echo "## 汇总"
  echo "- 通过：$PASS ｜ 失败：$FAILED ｜ 跳过：$SKIPPED"
  if [ "$FAILED" -eq 0 ]; then echo "- 结论：全绿（退出码 0）"; else echo "- 结论：**有失败层**（退出码 1）"; fi
  echo
  echo "## 剩余风险"
  if grep -q '| 跳过 |' "$REPORT"; then
    grep '| 跳过 |' "$REPORT" | sed -E 's/^\| ([^|]+) \|[^|]*\| 跳过 \|[^|]*\| (.*) \|$/- \1 被跳过：\2/'
  else
    echo "- 无（五层均实际执行）"
  fi
} >> "$REPORT"

printf '\n----------------------------------------\n'
info "汇总: 通过 $PASS / 失败 $FAILED / 跳过 $SKIPPED ｜ 报告: $REPORT"

if [ "$FAILED" -gt 0 ]; then
  bad "存在失败层：按 TS-16 定位根因 → 修复 → 重跑该层"
  exit 1
fi
if [ "${L2_RC:-0}" -eq 3 ] && [ "${L4_RC:-0}" -eq 3 ]; then
  bad "单元层与回归层均无测试可执行：项目尚无用例"
  printf '  按 TS-15 先补齐最小用例（见 standards §6 常见问题），再重跑\n'
  exit 1
fi
if [ "$PASS" -eq 0 ]; then
  bad "没有任何一层实际执行（缺少测试脚本）"
  printf '  先复制模板：cp /workspace/documents/tooling/test-*-template.sh scripts/ 并 chmod +x\n'
  exit 1
fi
ok "五层闭环通过"
