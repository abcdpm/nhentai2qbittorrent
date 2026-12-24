#!/usr/bin/env bash
# =====================================================================
# test-backend-template.sh —— 后端测试统一入口（模板）
# 复制到项目：cp <documents>/tooling/test-backend-template.sh scripts/test-backend.sh
#             chmod +x scripts/test-backend.sh
# 用法: bash scripts/test-backend.sh [--static|--unit|--functional|--regression|--all] [--gen-points]
# 自动识别：Python(pytest) / Node(package.json scripts 或 node --test)
#           / Go(go test) / PHP(artisan test 或 phpunit)
# 退出码: 0 全通过 ｜ 1 有失败用例 ｜ 3 该模式无测试可执行（视为跳过）｜ 2 参数错误
# =====================================================================
set -uo pipefail

MODE="all"
GEN_POINTS=0
for arg in "$@"; do
  case "$arg" in
    --unit)       MODE="unit" ;;
    --functional) MODE="functional" ;;
    --regression) MODE="regression" ;;
    --all)        MODE="all" ;;
    --gen-points) GEN_POINTS=1 ;;
    --static)     MODE="static" ;;
    -h|--help)    sed -n '2,11p' "$0"; exit 0 ;;
    *)            echo "[error] 未知参数: $arg" >&2; exit 2 ;;
  esac
done

info() { printf '\033[1;36m[test]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[ ok ]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[fail]\033[0m %s\n' "$*"; }

PASS=0; FAILED=0; SKIPPED=0
record() { # record <rc> <name>
  if [ "$1" -eq 0 ]; then PASS=$((PASS + 1)); ok "$2"; else FAILED=$((FAILED + 1)); fail "$2"; fi
}
skip() { SKIPPED=$((SKIPPED + 1)); warn "跳过：$1"; }
run_stage() { # run_stage <name> <cmd...>
  local name="$1"; shift
  info "===== $name ====="
  ( "$@" )
  record $? "$name"
}

# ---------- 定位后端根目录 ----------
find_root() {
  for d in . backend server api app service; do
    [ -d "$d" ] || continue
    # 跳过前端工程（monorepo 下避免把 frontend/ 当成后端）
    if [ -f "$d/package.json" ]; then
      node -e "const p=require('./$d/package.json');const x={...p.dependencies,...p.devDependencies};process.exit(['vue','react','next','vite','@vitejs/plugin-vue','nuxt'].some(k=>x[k])?0:1)" >/dev/null 2>&1 && continue
    fi
    for m in requirements.txt pyproject.toml setup.py package.json go.mod composer.json artisan phpunit.xml; do
      if [ -f "$d/$m" ]; then printf '%s\n' "$d"; return 0; fi
    done
  done
  return 1
}

ROOT="$(find_root)" || { fail "未找到后端工程（检查 requirements.txt / package.json / go.mod / composer.json）"; exit 1; }
info "后端根目录: $ROOT"

# ---------- 技术栈识别 ----------
STACK=""
if [ -f "$ROOT/go.mod" ]; then
  STACK="go"
elif [ -f "$ROOT/artisan" ] || [ -f "$ROOT/composer.json" ] || [ -f "$ROOT/phpunit.xml" ]; then
  STACK="php"
elif [ -f "$ROOT/package.json" ]; then
  STACK="node"
elif [ -f "$ROOT/requirements.txt" ] || [ -f "$ROOT/pyproject.toml" ] || [ -f "$ROOT/setup.py" ]; then
  STACK="python"
fi
info "识别技术栈: $STACK"

has_python_pytest() { ( cd "$ROOT" && python3 -m pytest --version >/dev/null 2>&1 ); }
has_npm_script()    { ( cd "$ROOT" && node -e "const s=require('./package.json').scripts||{};process.exit(s[process.argv[1]]?0:1)" "$1" >/dev/null 2>&1 ); }
has_dir()           { [ -d "$ROOT/$1" ]; }

no_framework_hint() {
  warn "未发现可用测试框架/测试脚本，最小可运行用例指引："
  case "$1" in
    python) printf '  python3 -m pip install -U pytest\n  mkdir -p tests/unit && printf "def test_smoke():\\n    assert True\\n" > tests/unit/test_smoke.py\n' ;;
    node)   printf '  { "scripts": { "test": "node --test tests/unit/*.test.js" } }  # package.json（注意：node 的 --test 不接受裸目录，需 glob 或先 cd 进目录）\n  mkdir -p tests/unit && printf "const test=require(\\"node:test\\");const a=require(\\"node:assert\\");test(\\"smoke\\",()=>a.ok(true));\\n" > tests/unit/smoke.test.js\n' ;;
    php)    printf '  composer require --dev phpunit/phpunit\n  mkdir -p tests && printf "<?php\\nuse PHPUnit\\\\Framework\\\\TestCase;\\nfinal class SmokeTest extends TestCase { public function testSmoke(): void { $this->assertTrue(true); } }\\n" > tests/SmokeTest.php\n' ;;
    go)     printf '  mkdir -p internal && printf "package internal\\n\\nimport \\"testing\\"\\n\\nfunc TestSmoke(t *testing.T) {}\\n" > internal/smoke_test.go\n' ;;
  esac
}

# ---------- Python ----------
py_run() { # <pytest 参数...>
  ( cd "$ROOT" && python3 -m pytest -q "$@" )
}
stage_python() { # <unit|functional|full>
  if ! has_python_pytest; then
    skip "未安装 pytest（python3 -m pytest --version 失败）"
    return 0
  fi
  case "$1" in
    unit)
      if has_dir tests/unit; then run_stage "单元测试 (pytest tests/unit)" py_run tests/unit
      else run_stage "单元测试 (pytest 全量，未找到 tests/unit)" py_run; fi ;;
    functional)
      if has_dir tests/functional; then run_stage "功能测试 (pytest tests/functional)" py_run tests/functional
      elif has_dir tests/integration; then run_stage "功能测试 (pytest tests/integration)" py_run tests/integration
      else skip "未找到 tests/functional 或 tests/integration"; fi ;;
    full)
      run_stage "回归测试 (pytest 全量)" py_run ;;
  esac
}

# ---------- Node ----------
npm_run() { ( cd "$ROOT" && npm run --silent "$1" ); }
stage_node() {
  case "$1" in
    unit)
      if has_npm_script test:unit; then run_stage "单元测试 (npm run test:unit)" npm_run test:unit
      elif has_dir tests/unit; then run_stage "单元测试 (node --test)" bash -c "cd '$ROOT/tests/unit' && node --test"
      elif has_npm_script test; then run_stage "单元测试 (npm test)" npm_run test
      else skip "package.json 无 test:unit / test 脚本"; fi ;;
    functional)
      for s in test:functional test:e2e test:integration; do
        if has_npm_script "$s"; then run_stage "功能测试 (npm run $s)" npm_run "$s"; return 0; fi
      done
      skip "package.json 无 test:functional / test:e2e / test:integration 脚本" ;;
    full)
      if has_npm_script test; then run_stage "回归测试 (npm test)" npm_run test
      else stage_node unit; fi ;;
  esac
}

# ---------- Go ----------
go_run() { ( cd "$ROOT" && go test "$@" ); }
stage_go() {
  command -v go >/dev/null 2>&1 || { skip "未找到 go 命令"; return 0; }
  case "$1" in
    unit)       run_stage "单元测试 (go test -short ./...)" go_run -short ./... ;;
    functional) run_stage "功能测试 (go test -run 'Integration|Functional|E2E' ./...)" go_run -run 'Integration|Functional|E2E' ./... ;;
    full)       run_stage "回归测试 (go test ./...)" go_run ./... ;;
  esac
}

# ---------- PHP ----------
php_suite() { # <Unit|Feature>
  ( cd "$ROOT" && php artisan test --testsuite="$1" )
}
stage_php() {
  command -v php >/dev/null 2>&1 || { skip "未找到 php 命令"; return 0; }
  case "$1" in
    unit)
      if [ -f "$ROOT/artisan" ] && grep -q 'testsuite name="Unit"' "$ROOT/phpunit.xml" 2>/dev/null; then
        run_stage "单元测试 (artisan test --testsuite=Unit)" php_suite Unit
      elif [ -x "$ROOT/vendor/bin/phpunit" ]; then run_stage "单元测试 (phpunit)" "$ROOT/vendor/bin/phpunit"
      elif [ -f "$ROOT/artisan" ]; then run_stage "单元测试 (artisan test 全量)" bash -c "cd '$ROOT' && php artisan test"
      else skip "未找到 artisan / phpunit"; fi ;;
    functional)
      if [ -f "$ROOT/artisan" ] && grep -q 'testsuite name="Feature"' "$ROOT/phpunit.xml" 2>/dev/null; then
        run_stage "功能测试 (artisan test --testsuite=Feature)" php_suite Feature
      else skip "phpunit.xml 未定义 Feature 测试套件"; fi ;;
    full)
      if [ -f "$ROOT/artisan" ]; then run_stage "回归测试 (artisan test 全量)" bash -c "cd '$ROOT' && php artisan test"
      elif [ -x "$ROOT/vendor/bin/phpunit" ]; then run_stage "回归测试 (phpunit)" "$ROOT/vendor/bin/phpunit"
      else skip "未找到 artisan / phpunit"; fi ;;
  esac
}

# ---------- 静态检查（与前端 --static 对齐；无可查项时返回跳过）----------
stage_static() {
  case "$STACK" in
    python)
      local target=""
      [ -d "$ROOT/app" ] && target="app"
      [ -z "$target" ] && [ -d "$ROOT/src" ] && target="src"
      if [ -n "$target" ]; then
        run_stage "静态检查 (python compileall $target)" bash -c "cd '$ROOT' && python3 -m compileall -q '$target' >/dev/null"
      else
        skip "未找到 app/ 或 src/ 目录，跳过 Python 静态检查"
      fi ;;
    node)
      run_stage "静态检查 (package.json 合法)" node -e "JSON.parse(require('fs').readFileSync('$ROOT/package.json','utf8'))"
      if has_npm_script lint; then run_stage "静态检查 (npm run lint)" npm_run lint; else skip "package.json 无 lint 脚本"; fi ;;
    go)
      if command -v gofmt >/dev/null 2>&1; then
        run_stage "静态检查 (gofmt -l)" bash -c "out=\$(gofmt -l '$ROOT'); [ -z \"\$out\" ] || { echo \"\$out\"; exit 1; }"
      else skip "未找到 gofmt"; fi ;;
    php)
      if [ -f "$ROOT/artisan" ]; then run_stage "静态检查 (php artisan --version)" bash -c "cd '$ROOT' && php artisan --version"
      else skip "未找到 artisan"; fi ;;
  esac
}

dispatch() { # <static|unit|functional|full>
  case "$1" in
    static)     stage_static ;;
    unit)       case "$STACK" in python) stage_python unit;; node) stage_node unit;; go) stage_go unit;; php) stage_php unit;; esac ;;
    functional) case "$STACK" in python) stage_python functional;; node) stage_node functional;; go) stage_go functional;; php) stage_php functional;; esac ;;
    full)       case "$STACK" in python) stage_python full;; node) stage_node full;; go) stage_go full;; php) stage_php full;; esac ;;
  esac
}

# ---------- 测试点清单 ----------
gen_points() {
  local f="$ROOT/tests/test-points.md"
  mkdir -p "$ROOT/tests"
  if [ -f "$f" ]; then info "测试点清单已存在：$f（未覆盖）"; return 0; fi
  cat > "$f" <<'TPL'
# 测试点清单（Test Points）

> 维护方式：新增需求 / 修 Bug 时先补本表，再写用例；用例与测试点编号一一对应。

| 编号 | 来源（需求/Bug） | 类型 | 测试点描述 | 预期结果 | 用例位置 | 状态 |
|---|---|---|---|---|---|---|
| TP-001 | REQ-001 | 正向 |  |  | tests/unit/test_xxx.py | 待实现 |
| TP-002 | BUG-012 | 回归 | 复现步骤 → 修复后应通过 |  | tests/regression/test_bug012.py | 待实现 |

## 覆盖维度自检
- [ ] 正向路径
- [ ] 参数 / 边界（空值、极大值、非法类型）
- [ ] 异常 / 鉴权（401/403/404/409/500）
- [ ] 前后端联动（接口契约、状态码、字段）
TPL
  info "已生成测试点模板：$f"
}

# ---------- 主流程 ----------
if [ "$GEN_POINTS" -eq 1 ]; then gen_points; fi

case "$MODE" in
  static)     dispatch static ;;
  unit)       dispatch unit ;;
  functional) dispatch functional ;;
  all)        dispatch static; dispatch unit; dispatch functional ;;
  regression) dispatch full ;;
esac

printf '\n----------------------------------------\n'
info "汇总: 通过 ${PASS} / 失败 ${FAILED} / 跳过 ${SKIPPED}（模式: ${MODE}）"

if [ "$FAILED" -gt 0 ]; then
  fail "存在失败用例（见上方输出）"
  exit 1
fi
if [ "$PASS" -eq 0 ]; then
  warn "该模式下没有可执行的测试（视为跳过，退出码 3）"
  no_framework_hint "$STACK"
  exit 3
fi

ok "全部通过"
