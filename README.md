# nHentai → 本地下载服务 / 原图直刮

> 给 nHentai 列表/详情页加按钮的油猴脚本 + 自托管下载服务：批量推送本子到本地排队下载（多 CDN 轮询 / 完整性校验 / 广告页自动识别与移除 / 自动打包 ZIP / LANraragi 联动），带现代化 Web 管理界面与 API Key 鉴权。

## ✨ 核心特性

- **油猴脚本 + 本地服务**：`nh2qb.js` 勾选本子 → 推送到本地队列（排队下载）或浏览器直接下载原图
- **Docker 一键部署**：内置非 Root 降权（`PUID`/`PGID`/`UMASK`），适配 NAS 权限；镜像版本标签写死，健康检查齐全
- **可靠下载**：任务队列 / 失败重试 / 完整性校验（页数 + 文件头魔数）/ 缺损补齐轮 / 多 CDN 轮询 / 429 退避 / 请求间隔
- **广告页自动识别与移除**（默认开启）：尺寸 + sha1 指纹 + dHash + 二维码综合判定，可回滚；附「广告图库」管理页（按本子聚合、点击放大、勾选误判后重新下载）
- **LANraragi 联动**：压缩成功后自动上传（`source:nhentai.net/g/{gid}` 标签 + SHA1 校验）；换版本时自动继承旧档元数据（tags/收藏、标题、所属分类不丢）
- **Web 管理界面**：深色现代 UI、实时进度、设置面板、API 密钥管理、运行日志；账号密码 / OIDC 登录

## 🧩 组成

| 部分 | 说明 |
| --- | --- |
| `nh2qb.js` | 油猴脚本：勾选本子 → 推送到本地服务队列 / 浏览器直接下载原图 |
| `server/` | 本地 Web 下载服务：任务队列 + 现代化管理界面 + API Key 鉴权 |
| `lanraragi-plugin/` | LANraragi 元数据插件：按压缩包末端 `[id]` / 名称三级回退抓取 nHentai 元数据 |
| `Dockerfile` / `docker-compose.yml` / `build-and-push.sh` | 根目录：镜像构建与部署配置（`.env` 本地私有，仅提交 `.env.example`） |

## 🚀 快速开始（Docker Compose）

新建 `docker-compose.yml`（与仓库根目录的 `docker-compose.yml` 等价的最小配置）：

```yaml
services:
  nh-server:
    image: llllalex/nh-download-server:6.1.7   # 固定版本号，勿用裸 :latest
    container_name: nh-download-server
    restart: unless-stopped
    init: true
    ports:
      - "10092:8787"                          # 左侧宿主端口可按需改，右侧容器端口勿动
    environment:
      TZ: Asia/Shanghai
      # 镜像默认 1000:1000；NAS 环境可改为 99:100（与 SMB / qBittorrent 对齐）
      PUID: 1000
      PGID: 1000
      UMASK: "002"
      NH_HOST: "0.0.0.0"
      NH_PORT: "8787"
    volumes:
      - ./data:/app/data
      - ./downloads:/app/downloads
```

启动服务：

```bash
docker compose up -d
```

启动后访问 `http://<NAS_IP>:10092` 即可使用（首次启动会生成 Web 登录账号与 API Key，见下方「登录与密钥」）。

## ⚙️ 配置说明

### 环境变量

| 变量名 | 默认值 | 必填 | 说明 |
| --- | --- | --- | --- |
| `TZ` | `Asia/Shanghai` | 否 | 容器时区 |
| `PUID` | `1000` | 否 | 运行进程 UID（NAS 推荐 `99`，禁止设为 `0`） |
| `PGID` | `1000` | 否 | 运行进程 GID（NAS 推荐 `100`） |
| `UMASK` | `002` | 否 | 新建文件默认权限掩码（目录 `775` / 文件 `664`） |
| `NH_HOST` | `0.0.0.0` | 否 | 容器内监听地址（固定 `0.0.0.0` 才能映射端口；界面中不可改） |
| `NH_PORT` | `8787` | 否 | 容器内监听端口（与 `EXPOSE` / 健康检查一致） |
| `NH_<配置项>` | — | 否 | 任意 Web 设置项都可用 `NH_` 前缀环境变量固定（**优先级最高**），如 `NH_REQUEST_INTERVAL_MS`、`NH_CONVERT_TO_WEBP`、`NH_CDN_BASE_URLS`（逗号分隔） |

### 持久化目录

| 容器路径 | 用途 | 备注 |
| --- | --- | --- |
| `/app/data` | 配置 / API 密钥 / 任务队列 / 广告图库 / 运行日志 | 必须挂载持久化 |
| `/app/downloads` | 下载的本子（`本子名 [本子id]` 文件夹 / zip） | 必须挂载，可指向媒体库 |

### 端口与健康检查

- **服务端口**：容器内监听 `8787`（`EXPOSE 8787`）；宿主示例映射 `10092:8787`
- **健康检查**：`GET /api/health`（公开、免鉴权，返回 HTTP 200 即就绪）；Dockerfile 与 compose 均为 `interval=30s / timeout=5s / retries=3 / start-period=15s`

### 登录与密钥

- **Web 控制台**：首次启动自动生成管理员账号密码（打印在日志，并写入 `<data>/INITIAL_PASSWORD.txt`）；支持账号密码登录与 OIDC 单点登录
- **API 调用**：所有 `/api/*`（除 `/api/health`、`/api/ads/capabilities` 等公开端点）需请求头 `X-API-Key`；首次启动的密钥在日志与 `<data>/INITIAL_API_KEY.txt`（磁盘只存 SHA-256 哈希，可随时在控制台生成/吊销）

## 🔧 进阶部署（可选）

### NAS 权限对齐

在 NAS 环境下建议设置 `PUID=99`、`PGID=100`、`UMASK=002`，与 qBittorrent、Emby 及 SMB 共享目录读写保持一致；卷挂载用宿主机绝对路径（示例，按实际路径修改）：

```yaml
    volumes:
      - /path/to/data:/app/data
      - /path/to/downloads:/app/downloads
```

### 反向代理（Nginx 子路径示例，如 `https://example.com/nhentai`）

前端已支持子路径部署（相对路径静态资源 + 自适应 API 基址），nginx 按前缀转发并**去掉前缀**：

```nginx
location = /nhentai { return 301 /nhentai/; }
location /nhentai/ {
    proxy_pass http://<NAS_IP>:10092/;   # 注意末尾的 "/"：把 /nhentai 前缀去掉再转发
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_connect_timeout 60s;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

- 油猴脚本「服务地址」填 `https://example.com/nhentai`（自动拼接 `/nhentai/api/...`）
- **⚠ 不要在该 location 里配置 `proxy_redirect` 改写 Location**（服务端跳转已自带正确子路径前缀）
- OIDC 子路径部署：设置里把 `oidcRedirectUri` 配成 `https://example.com/nhentai/auth/oidc/callback`

## 🛠️ 本地开发与构建

**环境**：Node.js ≥ 18.17（推荐 20+；镜像基于 `node:22.14.0-bookworm-slim`）。核心零依赖，直接启动即可。

```bash
# 1) 本地运行服务（默认 http://127.0.0.1:8787）
cd server
node server.js
npm test                     # 自动化测试（mock 源站全链路，无外网依赖）

# 2) 规范与安全校验（仓库根目录）
bash /workspace/documents/tooling/dockerfile-check.sh .
bash /workspace/documents/tooling/run-hadolint.sh . /workspace/documents/tooling/.hadolint.yaml
docker compose config -q
bash scripts/run-tests.sh    # 五层测试闭环（报告写入 tests/test-report.md）

# 3) 镜像构建 / 发布（仓库根目录）
cp .env.example .env         # 首次：填 DOCKER_USER / IMAGE_NAME / VERSION
./build-and-push.sh           # patch +1 构建并推送 :<版本> 与 :latest（成功后回写 .env）
./build-and-push.sh --dry-run # 只打印将执行的 docker 命令
./build-and-push.sh --no-push # 只构建，不推送/不回写
.\build-and-push.bat          # Windows 等价实现
```

- VSCode 任务/按钮：`.vscode/tasks.json` 提供 `build-push` / `build-only` / `build-dry-run`，`.vscode/settings.json` 通过 Task Buttons 暴露为状态栏按钮
- 多架构：`.env` 中 `PLATFORM=linux/amd64,linux/arm64` → 自动走 `docker buildx build --push`（需 buildx + binfmt）

## 📖 功能详述

- **下载队列**：推送后自动排队下载，可暂停/继续、取消、重试；任务持久化，服务重启自动恢复未完成任务
- **完整性校验**：每本下载完成后校验页数 + 文件头魔数（jpg/png/gif/webp），缺损自动进入补齐轮重传
- **超时重传**：单次请求超时自动重试（`timeoutMs`）；**多 CDN 轮询**：每轮把所有 CDN 节点轮询一遍，失败自动换节点，429 限流自动退避
- **元数据**：油猴脚本推送时自动附带元数据（`media_id` / `Pages: N` / 后缀表）→ 服务端直接 CDN 下载、零元数据请求；无 meta 的任务按详情页 HTML 解析；官方 v2 API 默认禁用（可选配置备用源）
- **多图片格式**：webp / jpg / png / gif 全支持；开启「统一 WebP」后 jpg、png → webp，**gif → 动态 WebP（保留动画）**；未安装 `sharp` 自动降级保留原格式
- **间隔下载**：`requestIntervalMs` 图片请求间隔 + `galleryIntervalMs` 任务间隔
- **文件夹命名**：`本子名 [本子id]`（内部 `1.jpg`、`2.webp` …）；已适配 Windows/Linux 双平台限制（非法字符 / 保留设备名 / 结尾点空格清洗；超长按 UTF-8 字节截断并保留末端 `[id]`）
- **自动打包 ZIP**：校验通过后压缩为 `本子名 [本子id].zip`（条目按页码排序，可直接导入 LANraragi）；默认删除原图片文件夹（可设置保留）
- **LANraragi 联动**：压缩成功后自动上传（标题 + `source:nhentai.net/g/{gid}` 标签 + SHA1 校验）；可选**上传成功后自动删除本地 zip**（默认关闭）；换版本继承旧档元数据（`lrrInheritMeta`，默认开启）
- **广告页自动识别与移除（默认开启）**：只扫末尾窗口（带 `extraneous ads` 标签 8 页起 / 无标签 4 页起，窗口被广告占满时 +2 页动态扩展）；尺寸按「宽/高众数 + 维度门控」+ 跨本 sha1 指纹库 + 连片先验；移除的页移入 `<本子>/_ads/`（归档到 `data/ads/archive/<gid>/`）保留 14 天，任务卡片可「↩ 回滚广告」；模式 `auto`/`detect`/`off` 可选
- **广告图库**：按本子聚合（gid 卡片，**每页 3 个**方便快速切页）；横向滑动槽；点击放大（**上一张 / 下一张**：左右按钮或 ←/→ 键，底部 `N / M` 序号，单图不显示按钮）；勾选误判指纹后「误判广告 重新下载」（屏蔽勾选指纹 + 重下该本子）；「🧹 清空记录」清空命中记录（**指纹不清空**，仍参与识别判定）；超过 `adFilterAdBackupDays`（默认 14 天）自动隐藏并清理本地图片
- **误判广告持久化日志**：每次「误判广告 重新下载」自动追加 `data/ads/misjudge.jsonl`（含 gid、被屏蔽指纹的 hits / pending / pages 上下文）——供后续调整与优化广告识别算法；`GET /api/ads/library/misjudge-log` 可读
- **Web 管理界面**：深色现代 UI、实时进度、设置面板、API 密钥管理、运行日志

## 🔌 API 速览（除公开端点外均需 `X-API-Key`）

```bash
# 提交任务（油猴脚本即调用此接口）
curl -X POST http://127.0.0.1:8787/api/tasks \
  -H "Content-Type: application/json" -H "X-API-Key: nhk_xxx" \
  -d '{"items":[{"gid":"123456","title":"本子标题"}]}'

# 健康检查（公开）/ 能力探测（公开）
GET /api/health                      GET /api/ads/capabilities

# 查询任务 / 统计 / 日志 / 设置 / 密钥
GET    /api/tasks?status=&gid=        GET  /api/stats        GET  /api/logs?since=
GET    /api/tasks/:id                 POST /api/tasks/:id/retry|cancel    DELETE /api/tasks/:id
POST   /api/queue/pause|resume|retry-failed
POST   /api/ads/scan                  # 广告页重扫（dry-run 预览）
POST   /api/ads/jobs?name=x.zip       # 上传本地 zip 做广告清理（body 为 zip 二进制）
GET    /api/ads/jobs/:id              # 任务详情（含窗口内每页得分）
POST   /api/ads/jobs/:id/apply        # 按勾选生成干净 zip
GET    /api/ads/jobs/:id/download     # 下载干净 zip（?which=out|in）
GET    /api/ads/library               # 广告图指纹库（含 gidGroups 聚合）
GET    /api/ads/library/misjudge-log   # 「误判广告」持久化日志（data/ads/misjudge.jsonl）
POST   /api/ads/library/clear          # 手动清空图库命中记录（指纹保留）
POST   /api/ads/rollback              # 回滚广告移除（恢复/重压缩/LRR 删旧+重传）
GET/PUT /api/settings                 GET/POST /api/keys     DELETE /api/keys/:id
```

## 🐒 油猴脚本（nh2qb.js）v5.11.0

- 列表页右下角按钮组（三按钮等距）：「批量下载到本地」「推送到下载服务」（绿色）「设置」
- 详情页右下角按钮组（三按钮等距）：「提取原图下载」「推送到下载服务」（绿色）「设置」
- **状态云端持久化**：`nh_qb_downloaded_gids`（已下载）/ `nh_qb_checked`（勾选）/ `nh_qb_downloading_gids`（下载中）/ `nh_pushed_gids`（推送清单）以**下载服务为主存储**（`data/state.json`），浏览器 localStorage 仅作缓存；任何变更自动（防抖 2s）上传服务端
- **手动同步**：设置 →「🔄 从服务同步状态」一键把云端状态（含所有已完成任务）拉回浏览器，换浏览器/清缓存后可完整恢复
- **推送自动附带元数据**：脚本按原逻辑解析页面拿 `media_id` / `Pages: N` / 后缀表随任务上传，服务端纯 CDN 下载（避开官方 API 限流）
- **元数据解析失败快速重试**：解析失败提示框内直接给出「🔁 重试解析元数据并重新传送给下载服务」按钮（一键逐本重试解析并补传）
- **元数据解析间隔可配置**：批量解析/重试时相邻两本之间自动间隔（默认 500ms，0=不限速），防止触发 nHentai 限流
- **自动同步浏览器 Cookie**：`GM_cookie` 抓取（含 HttpOnly 的 `cf_clearance`）经 `POST /api/cookie` 传给服务端；每 60s 同步，推送前强制刷新
- 设置：下载根目录、本地服务地址 + API Key、🔌 测试连接、🔄 从服务同步状态、历史记录备份/恢复
- **自动标记已下载**：服务端完成下载 + 校验后自动标记「已下载」（角标 + 封面变暗 + 取消勾选）；推送后立即打黄色「下载中」角标，完成自动换绿色（静默同步）
- 与服务端一致的文件夹格式：`【根目录】/【本子名 [本子id]】/【页码.后缀】`

## ❓ 常见问题

- **挂载目录提示 `Permission denied`（容器内写不进去）**：检查宿主机目录属主是否与 `PUID:PGID` 一致；确认未将 `PUID` 设为 `0`（入口脚本会直接拒绝启动）
- **首次启动没找到登录/API 密钥**：看容器日志，或读 `<data>/INITIAL_PASSWORD.txt` / `<data>/INITIAL_API_KEY.txt`（复制后建议删除该文件）
- **为什么 compose 里不用 `:latest`**：版本标签写死可直接回滚并避免意外升级；每次发布同时推送 `:<版本>` 与 `:latest`，生产编排请固定版本号
- **反向代理后登录跳转丢前缀**：不要配置 `proxy_redirect`，并确保 `proxy_pass` 末尾带 `/`

## 📜 更新日志

见 [CHANGELOG.md](CHANGELOG.md)（长更新日志独立成文）。
