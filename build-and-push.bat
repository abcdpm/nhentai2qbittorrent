@echo off
chcp 65001 >nul
REM =====================================================================
REM build-and-push.bat —— Windows 等价实现（含多架构 buildx / 重复发布保护 / 状态不确定即阻断）
REM 用法: build-and-push.bat [--no-push] [--no-bump] [--dry-run] [--allow-overwrite] [--platform p1,p2]
REM 退出码: 0 成功 ｜ 1 失败或状态不确定 ｜ 2 参数错误
REM =====================================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "ENV_FILE=.env"
set "PUSH=1"
set "BUMP=1"
set "DRY_RUN=0"
set "ALLOW_OVERWRITE=0"
set "PLATFORM="
set "CLI_PLATFORM=0"

:parse
if "%~1"=="" goto after_parse
if /i "%~1"=="--no-push"  set "PUSH=0"
if /i "%~1"=="--no-bump"  set "BUMP=0"
if /i "%~1"=="--dry-run"  set "DRY_RUN=1"
if /i "%~1"=="--allow-overwrite" set "ALLOW_OVERWRITE=1"
if /i "%~1"=="--platform" ( set "PLATFORM=%~2" & set "CLI_PLATFORM=1" & shift )
if /i "%~1"=="--help"     ( echo 用法: build-and-push.bat [--no-push] [--no-bump] [--dry-run] [--allow-overwrite] [--platform ^<p1,p2^>] & exit /b 0 )
shift
goto parse
:after_parse

if not exist "%ENV_FILE%" ( echo [error] 缺少 %ENV_FILE% & exit /b 1 )

set "DOCKER_USER="
set "IMAGE_NAME="
set "VERSION="
set "DOCKERFILE="
for /f "usebackq tokens=1,* delims==" %%A in ("%ENV_FILE%") do (
  if /i "%%A"=="DOCKER_USER" set "DOCKER_USER=%%B"
  if /i "%%A"=="IMAGE_NAME" set "IMAGE_NAME=%%B"
  if /i "%%A"=="VERSION"    set "VERSION=%%B"
  if /i "%%A"=="DOCKERFILE" set "DOCKERFILE=%%B"
  if /i "%%A"=="PLATFORM"   if "!CLI_PLATFORM!"=="0" if "!PLATFORM!"=="" set "PLATFORM=%%B"
)
if not defined DOCKERFILE set "DOCKERFILE=Dockerfile"
if not defined PLATFORM set "PLATFORM=linux/amd64"
if not defined DOCKER_USER ( echo [error] .env 缺少 DOCKER_USER & exit /b 1 )
if not defined IMAGE_NAME  ( echo [error] .env 缺少 IMAGE_NAME & exit /b 1 )
if not defined VERSION     ( echo [error] .env 缺少 VERSION & exit /b 1 )
if /i "%DOCKER_USER%"=="CHANGE_ME" ( echo [error] .env 仍是占位值 CHANGE_ME & exit /b 1 )
if /i "%IMAGE_NAME%"=="CHANGE_ME"  ( echo [error] .env 仍是占位值 CHANGE_ME & exit /b 1 )
if not exist "%DOCKERFILE%" ( echo [error] 缺少 %DOCKERFILE% & exit /b 1 )
echo %VERSION%| findstr /r "^[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*$" >nul || ( echo [error] VERSION 必须是 X.Y.Z，当前: %VERSION% & exit /b 1 )

set "IMAGE=%DOCKER_USER%/%IMAGE_NAME%"
if "%BUMP%"=="1" (
  for /f "tokens=1,2,3 delims=." %%a in ("!VERSION!") do ( set "MAJOR=%%a" & set "MINOR=%%b" & set "PATCH=%%c" )
  set /a PATCH+=1
  set "NEW_VER=!MAJOR!.!MINOR!.!PATCH!"
) else ( set "NEW_VER=!VERSION!" )

echo [build] 镜像 : %IMAGE%
echo [build] 版本 : %VERSION% -^> %NEW_VER%
echo [build] 平台 : %PLATFORM%

REM ---- 多架构判定：含逗号必须 buildx --push ----
set "MULTI=0"
echo %PLATFORM%| findstr /c:"," >nul && set "MULTI=1"
if "%MULTI%"=="1" if "%PUSH%"=="0" ( echo [error] 多架构必须推送，不支持 --no-push & exit /b 1 )

REM ---- 重复发布保护：0=存在 / 非0 但输出含 not found=不存在 / 其余=状态不确定，阻断 ----
if "%PUSH%"=="1" if "%DRY_RUN%"=="0" (
  set "MI_OUT="
  for /f "delims=" %%L in ('docker manifest inspect %IMAGE%:%NEW_VER% 2^>^&1') do set "MI_OUT=%%L"
  docker manifest inspect %IMAGE%:%NEW_VER% >nul 2>&1
  if !errorlevel! equ 0 (
    if "%ALLOW_OVERWRITE%"=="0" ( echo [error] 版本 %NEW_VER% 已存在，覆盖请加 --allow-overwrite & exit /b 1 )
    echo [warn] 版本 %NEW_VER% 已存在，按 --allow-overwrite 覆盖
  ) else (
    echo !MI_OUT! | findstr /i "no such manifest manifest unknown not found name unknown" >nul
    if !errorlevel! neq 0 ( echo [error] Registry 查询失败或鉴权异常，状态不确定，已阻断发布 & exit /b 1 )
  )
)

if "%MULTI%"=="1" (
  set "BUILD_CMD=docker buildx build --platform %PLATFORM% --build-arg APP_VERSION=%NEW_VER% -f %DOCKERFILE% -t %IMAGE%:%NEW_VER% -t %IMAGE%:latest --push ."
  if "%DRY_RUN%"=="1" ( echo [dry-run] !BUILD_CMD! ) else ( call !BUILD_CMD! || exit /b 1 )
) else (
  set "BUILD_CMD=docker build --platform %PLATFORM% --build-arg APP_VERSION=%NEW_VER% -f %DOCKERFILE% -t %IMAGE%:%NEW_VER% -t %IMAGE%:latest ."
  if "%DRY_RUN%"=="1" ( echo [dry-run] !BUILD_CMD! ) else ( call !BUILD_CMD! || exit /b 1 )
  if "%PUSH%"=="1" (
    if "%DRY_RUN%"=="1" (
      echo [dry-run] docker push %IMAGE%:%NEW_VER%
      echo [dry-run] docker push %IMAGE%:latest
    ) else (
      call docker push %IMAGE%:%NEW_VER% || exit /b 1
      call docker push %IMAGE%:latest   || exit /b 1
    )
  )
)

if "%PUSH%"=="1" if "%DRY_RUN%"=="0" (
  powershell -NoProfile -ExecutionPolicy Bypass -Command "$p='%ENV_FILE%'; $v='%NEW_VER%'; try { $c=(Get-Content -Raw -Encoding UTF8 $p) -replace '(?m)^VERSION=.*', ('VERSION=' + $v); [IO.File]::WriteAllText((Resolve-Path $p), $c, (New-Object Text.UTF8Encoding $false)); exit 0 } catch { Write-Error $_; exit 1 }"
  if errorlevel 1 ( echo [error] .env 回写失败，版本号未更新 & exit /b 1 )
  echo [build] .env 已回写 VERSION=%NEW_VER%
) else ( echo [warn] 未推送或 dry-run：.env 保持 VERSION=%VERSION% 不变 )

echo [build] 完成：%IMAGE%:%NEW_VER% 与 %IMAGE%:latest
endlocal
