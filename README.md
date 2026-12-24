# nHentai → 本地下载服务 / 原图直刮

在 nHentai 页面添加按钮，支持批量推送下载任务到本地 Web 下载服务（排队下载）或浏览器直接下载；带美观通知栏、设置弹窗、自动记忆复选框状态、封面右下角快捷复制链接等。

## 组成

| 部分 | 说明 |
| --- | --- |
| `nh2qb.js` | 油猴脚本：勾选本子 → 推送到本地服务队列 / 浏览器直接下载原图 |
| `server/` | 本地 Web 下载服务：任务队列 + 现代化管理界面 + API Key 鉴权 |
| `lanraragi-plugin/` | LANraragi 元数据插件：按压缩包末端 `[id]` / 名称三级回退抓取 nHentai 元数据 |

## 本地下载服务（server/）

**环境**：Node.js ≥ 18.17（推荐 20）。核心零依赖，直接启动即可。

```bash
cd server
node server.js          # 启动（默认 http://127.0.0.1:8787）
npm install sharp       # 可选：启用“统一 WebP 转换”（含 gif → 动态 webp）
npm test                # 运行自动化测试（mock 源站全链路验证）
```

### Docker Compose 部署（推荐）

镜像内置 `sharp`（WebP 统一转换开箱即用），配置与下载内容均通过数据卷持久化。

```bash
cd server

# 1) 构建镜像并推送到 Docker Hub（每次推送 <版本号> + latest 两个标签；首次会提示 docker login）
./build-and-push.sh                     # Linux/macOS：默认用户 llllalex，版本号取自 .env 的 IMAGE_TAG
./build-and-push.sh 1.1.0 我的用户名    # 也可指定 [版本号] [用户名]，并同步写回 .env
.\build-and-push.bat                    # Windows（批处理，可双击快速执行；参数相同）
.\build-and-push.bat 1.1.0 我的用户名   # 同样支持 [版本号] [用户名]，并同步写回 .env

# 2) 部署（compose 不参与镜像构建，仅拉取镜像运行）
docker compose pull && docker compose up -d   # 从 Docker Hub 拉取部署
docker compose up -d                          # 本机刚推送过则直接运行本地镜像
```

- **镜像版本**：`.env` 中 `DOCKERHUB_USER=llllalex`、`IMAGE_TAG=1.0.0`，推送脚本（`build-and-push.sh` / `build-and-push.bat`）与 compose 共用；每次推送固定上传 `:1.0.0`（当前版本号）与 `:latest` 两个标签
- **持久化**：`./data`（配置 / API 密钥 / 任务队列）、`./downloads`（本子，格式 `本子名 [本子id]`）
- **文件归属**：支持 `PUID`/`PGID`（linuxserver.io 风格），默认 `PUID=1000 PGID=100`，下载文件自动归属该用户：`PUID=$(id -u) PGID=$(id -g) docker compose up -d`（或写入 `.env`）
- **首次 API Key**：`docker logs nh-download-server` 或 `./data/INITIAL_API_KEY.txt`
- **Web 控制台**：`http://部署机IP:8787`（宿主机端口可改：`NH_HOST_PORT=8080 docker compose up -d`）
- **环境变量**：所有配置项都可用 `NH_` 前缀环境变量固定（如 `NH_REQUEST_INTERVAL_MS`、`NH_CONVERT_TO_WEBP`、`NH_CDN_BASE_URLS` 逗号分隔），**优先级高于 Web 界面保存值**；compose 默认仅固定 `NH_HOST`/`NH_PORT`（监听相关，界面中不可改）

### 反向代理子路径部署（如 https://example.com/nhentai）

前端已支持子路径部署（静态资源相对路径 + 自适应 API 基址），nginx 只需按前缀转发并**去掉前缀**：

```nginx
# 无尾斜杠 → 补斜杠
location = /nhentai {
    return 301 /nhentai/;
}
# 注意 proxy_pass 末尾的 "/"：会把 /nhentai 前缀去掉再转发给服务
location /nhentai/ {
    proxy_pass http://192.168.1.10:8787/;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_connect_timeout 60s;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

- 油猴脚本「服务地址」填 `https://example.com/nhentai`（拼接为 `/nhentai/api/...`）
- 公网暴露时所有 API 仍需 API Key，安全机制不变
- **⚠ 不要在该 location 里配置 `proxy_redirect` 改写 Location**——服务端的跳转（含 OIDC 回调/错误跳转）已自带正确子路径前缀（由 `oidcRedirectUri` 推导）；若用 `proxy_redirect` 把 `/x` 或 `https://host/` 改写为 `https://host/nhentai/...`，会**误伤跳转 IdP 的授权地址**（`https://host/authentik/...` 被改成 `https://host/nhentai/authentik/...`，SSO 登录转一圈回到登录页）
- OIDC 子路径部署：设置里显式配置 `oidcRedirectUri` 为 `https://example.com/nhentai/auth/oidc/callback`（authentik 等 IdP 的 redirect_uri 需一致）


**首次启动**会自动生成一枚 API Key，打印在日志里，并写入 `server/data/INITIAL_API_KEY.txt`（复制后建议删除该文件）。
浏览器打开 `http://127.0.0.1:8787`，输入 API Key 进入控制台。**所有 `/api/*` 均需密钥**（请求头 `X-API-Key`），公网暴露也不会被陌生人刷任务；密钥可随时在控制台生成 / 吊销（磁盘只存 SHA-256 哈希）。

### 功能

- **下载队列**：推送后自动排队下载，可暂停/继续、取消、重试；任务持久化，服务重启自动恢复未完成任务
- **完整性校验**：每本下载完成后校验页数 + 文件头魔数（jpg/png/gif/webp），缺损自动进入补齐轮重传
- **超时重传**：单次请求超时自动重试（`timeoutMs`）
- **多 CDN 轮询**：每轮把所有 CDN 节点轮询一遍（i.nhentai.net / i1 / i2 / i3 / i5 / i7…），失败自动换节点；429 限流自动退避
- **元数据（原逻辑，避开官方 API 限流）**：油猴脚本推送时**自动附带元数据**（页面解析 `media_id` / `Pages: N` / 后缀表），服务端**直接请求 CDN 下载图片、零元数据请求**；无 meta 的任务按原逻辑抓详情页 HTML 解析；官方 v2 API **默认禁用**（限流严重，`apiUrlTemplate` 留空即不使用，可选配置为备用源）
- **多图片格式**：webp / jpg / png / gif 全支持；开启“统一 WebP”后 jpg、png → webp，**gif → 动态 WebP（保留动画）**
  - 未安装 `sharp` 时自动降级为保留原格式（不会失败）
- **间隔下载**：`requestIntervalMs` 图片请求间隔（防限流）+ `galleryIntervalMs` 任务间隔
- **文件夹命名**：`本子名 [本子id]`（如 `本子名 [123456]`），内部为 `1.jpg`、`2.webp` …
  - 已适配 **Windows/Linux 双平台限制**：非法字符/控制符/保留设备名（CON、NUL…）/结尾点空格自动清洗；超长时按 UTF-8 字节**截掉标题最后面的文字**（整体 ≤180 字节，保留末端 `[id]` 标记）
- **自动打包 ZIP**：完整性校验通过后自动压缩为 `本子名 [本子id].zip`（条目按页码排序，可直接导入 LANraragi）；默认删除原图片文件夹（可设置保留）
- **LANraragi 联动**：压缩成功后自动上传（标题 + `source:nhentai.net/g/{gid}` 标签 + SHA1 校验）；可选**上传成功后自动删除本地 zip**（默认关闭，仅在上传成功后删除，上传失败保留压缩包）
- **广告页自动识别与移除（默认开启）**：只扫末尾窗口（带 `extraneous ads` 标签 8 页起 / 无标签 4 页起，窗口被广告占满时 +2 页动态扩展）；尺寸按「宽/高分别取众数 + 维度门控」判定（正文尺寸本身随机时会自动禁用该维度，避免整本误删）+ 跨本 sha1 指纹库 + 连片先验；移除的页移入 `<本子>/_ads/` 保留 14 天，任务卡片可「↩ 回滚广告」（恢复→重压缩→删除 LRR 旧版并重传）；模式 `auto`/`detect`/`off` 可选
- **Web 管理界面**：深色现代 UI、实时进度、设置面板、API 密钥管理、运行日志

### API 速览（均需 `X-API-Key`）

```bash
# 提交任务（油猴脚本即调用此接口）
curl -X POST http://127.0.0.1:8787/api/tasks \
  -H "Content-Type: application/json" -H "X-API-Key: nhk_xxx" \
  -d '{"items":[{"gid":"123456","title":"本子标题"}]}'

# 查询任务 / 统计 / 日志 / 设置 / 密钥
GET    /api/tasks?status=&gid=        GET  /api/stats        GET  /api/logs?since=
GET    /api/tasks/:id                 POST /api/tasks/:id/retry|cancel    DELETE /api/tasks/:id
POST   /api/queue/pause|resume|retry-failed
POST   /api/ads/scan                  # 广告页重扫（dry-run 预览）
POST   /api/ads/jobs?name=x.zip       # 上传本地 zip 做广告清理（body 为 zip 二进制）
GET    /api/ads/jobs/:id              # 任务详情（含窗口内每页得分）
POST   /api/ads/jobs/:id/apply        # 按勾选生成干净 zip
GET    /api/ads/jobs/:id/download     # 下载干净 zip（?which=out|in）
GET    /api/ads/library               # 广告图指纹库（含命中 gid）
POST   /api/ads/rollback              # 回滚广告移除（恢复/重压缩/LRR 删旧+重传）
GET/PUT /api/settings                 GET/POST /api/keys     DELETE /api/keys/:id
```

## 油猴脚本（nh2qb.js）v5.11.0

- 列表页右下角按钮组（三按钮等距）：「批量下载到本地」「推送到下载服务」（绿色）「设置」
- 详情页右下角按钮组（三按钮等距）：「提取原图下载」「推送到下载服务」（绿色）「设置」
- **状态云端持久化**：`nh_qb_downloaded_gids`（已下载）/ `nh_qb_checked`（勾选）/ `nh_qb_downloading_gids`（下载中）/ `nh_pushed_gids`（推送清单）以**下载服务为主存储**（`data/state.json`），浏览器 localStorage 仅作缓存；任何变更自动（防抖 2s）上传服务端
- **手动同步**：设置 →「🔄 从服务同步状态」一键把云端状态（含所有已完成任务）拉回浏览器，换浏览器/清缓存后可完整恢复
- **推送自动附带元数据**：脚本按原逻辑解析页面拿 `media_id` / `Pages: N` / 后缀表随任务上传，服务端纯 CDN 下载（避开官方 API 限流）
- **元数据解析失败快速重试**：解析失败的提示框内直接给出「🔁 重试解析元数据并重新传送给下载服务」按钮——一键逐本重试解析并补传（服务端自动补挂、失败任务重新入队），仍失败可继续点按钮重试
- **元数据解析间隔可配置**：批量解析/重试时相邻两本之间自动间隔（设置中可调，默认 500ms，0=不限速），防止触发 nHentai 限流
- **自动同步浏览器 Cookie**：`GM_cookie` 抓取（含 HttpOnly 的 `cf_clearance`）经 `POST /api/cookie` 传给服务端；每 60s 同步，推送前强制刷新
- 设置：下载根目录、本地服务地址 + API Key、🔌 测试连接、🔄 从服务同步状态、历史记录备份/恢复
- **自动标记已下载**：服务端完成下载 + 校验后自动标记「已下载」（角标 + 封面变暗 + 取消勾选）；推送后立即打黄色「下载中」角标，完成自动换绿色——同步为**静默进行**，不弹通知打扰
- 与服务端一致的文件夹格式：`【根目录】/【本子名 [本子id]】/【页码.后缀】`

## 更新日志

### Web 控制台（镜像 5.0.5）
- **LANraragi 插件升级到 3.2：元数据改走官方 v2 API，不再依赖 Cookie**——实测 `GET /api/v2/galleries/{id}` 不带 `cf_clearance` 也返回 200（JSON 内含 title/tags/media_id/num_pages），而 HTML 页面 `/g/{id}/`、`/search` 已被 Cloudflare 托管挑战接管（无效 cookie 直接 403「Just a moment...」）；新链路 `[id] → v2 详情 →（限流/失败）→ v2 搜索 → HTML DOM（3.1 的 CF 诊断）`。**实测频率上限**：单本详情 **20 次/分钟/IP**（第 21 次即 429，`x-ratelimit-limit: 20`、`retry-after: 60`；带 API Key 45 次），搜索 10 次/分钟（Key 20 次）；插件内置 Redis 全局节流（跨 worker 共享配额；没配 Key 3.2s / 配了 Key 自动放宽到 1.5s）+ 429 按 `retry-after` 等待（默认最多 90s，熬过 nhentai 的 60s 窗口；等不起且无 `cf_clearance` 时直接报可操作错误而不白跑 HTML），并支持 `NHENTAI_API_KEY`/`NHENTAI_API_MIN_INTERVAL`/`NHENTAI_API_DISABLE`/`NHENTAI_BASE_URL`
- **LANraragi 上传加上节流（避免批量任务快速连传把 LRR 打爆）**——所有上传改为走一条**全局串行闸门 + 最小间隔**：同一时刻只上传一个 zip，且相邻两次上传的开始时间距上一次**结束**至少 `lrrUploadIntervalMs`（设置 → LANraragi →「上传间隔（毫秒）」，默认 **3000ms**，`0`=不限速；也可用环境变量 `NH_LRR_UPLOAD_INTERVAL_MS`）；被节流时日志打印「节流：等待 Ns（上传间隔 3000ms）」；顺带修复「保存设置」时数字项**留空会被存成 0** 的问题（现在留空=保留原值）
- **新增：汉化组广告页自动识别与移除（默认开启）**——只扫末尾窗口（带 `extraneous ads` 标签 8 页起、无标签 4 页起；窗口被广告占满时每次 +2 页动态扩展，上限 20 页）；判定用「**宽/高分别取众数 + 维度门控**」的尺寸偏离（实测必须分维度门控：正文高度随机时若不禁用该维度会整本误删）＋跨本 **sha1 指纹库**命中（覆盖非末尾广告）＋连片先验（末尾连续块才删）；**实测三本真值样例全部命中且 0 误报**（末 6 页 / 末 7 页 / 末 4 页）。被移除页移入 `<本子>/_ads/`（默认保留 **14 天**，`adFilterAdBackupDays`），压缩前移除、zip 条目数基线自动校正；任务卡片显示「🧹 已移除 N 页广告」并提供「↩ 回滚广告」（恢复文件 → 重新压缩 → 删除 LANraragi 旧版本并重传，该本自动加入白名单）；设置 → 广告页清理可选 `auto`/`detect`（仅标记）/`off`；附带离线 CLI `node server/scripts/ads-detect.js <目录> --expect 24-29`，`npm test` 新增 9 个用例（含**脱敏尺寸档案** regression，测试不依赖任何真实图片/`temp/`）
- **广告功能 M3：感知哈希 + 二维码检出（实测二维码在广告页零误报）**——新增 `src/visuals.js`：**dHash**（64-bit 感知哈希，抗重压缩/缩放/转格式）+ **jsQR 二维码检出**，两者都是可选依赖（`sharp` / `jsqr`），未安装时自动降级回「尺寸 + sha1」。**实测你的三本样例**：正文页二维码 **0 误报**（702269 的 1–23 页、424700/698200 的正文全为 false），广告页命中 702269 **6/6**、424700 6/7、698200 2/4 —— 与尺寸信号互补（尺寸召回高、二维码精确），因此 `adFilterUseQR` / `adFilterUsePhash` 默认开启（无依赖时自动关闭）；指纹库新增 `phash` 段（汉明距离 ≤ `adFilterPhashMaxDist`(8) 命中，≤4 合并计数）。任务卡片新增「🔄 重下」= 回滚并整本重新下载（`/api/ads/rollback` 的 `redownload` 动作：删任务记录 → 重新入队）。CLI 新增 `--no-qr`；**实测耗时**：含二维码+感知哈希约 **0.7–1.0s/本**（仅扫末尾 8 页，且在后置收尾 worker 里执行，不阻塞下载）。`npm test` 增至 **59** 个用例
- **广告功能 M4：修复「压缩后删文件夹导致广告页备份丢失」的关键缺陷**——默认配置（`keepFolderAfterZip=false`，压缩后删除原图片文件夹）会连 `<本子>/_ads/` 一起删掉，**回滚将无数据可恢复**；现在压缩成功后、删文件夹前会先把 `_ads/` 归档到 `data/ads/archive/<gid>/`（同样 14 天 TTL，janitor 每小时巡检清理，`_ads` 与 archive 两处都会清）。回滚接口同步升级为「目录已删也能救」：先按需从 `本子.zip` 解包重建目录，再从归档恢复广告页 → 重新压缩 →（可选）删除 LANraragi 旧版本并重传。`npm test` 增至 **64** 例（新增归档往返、archive TTL、API 从归档回滚、图库从归档取预览图、白名单移除 5 个用例）；顺带修复「`_ads` 归档后广告图库缩略图 404」——图库预览现在会同时查 `_ads/` 与 `data/ads/archive/<gid>/`。另：回滚会把本子加入白名单（今后不再自动处理），现在可用 `POST /api/ads/library/whitelist {gid, remove:true}` 撤销
- **广告功能修复（实测反馈：701535 漏检 3 页 / 图库空白 / 上传任务为空）**——① **块内弱特征页导致连带漏检**：701535 共 41 页、末 5 页为广告，其中**第 39 页既无二维码、尺寸又贴近正文**（仅 0.10 分），旧逻辑在"末尾连续块"判定时于此断裂，连带丢弃它前面 2 页真广告（结果只删末 2 页）；新增 `adFilterGapTolerance`（默认 **2**）：广告块内允许 1–2 页弱特征页，若其后又出现高分页（说明该页"被广告包围"）则一并移除 —— 修复后该本 **37–41 全部命中**，其余三本真值无回归。② **detect 模式下图库全空**：此前只在 auto 真正删页时才收录指纹，detect 什么都不记；现在 detect 也会把候选页**复制**到 `data/ads/archive/<gid>/` 并收录为「疑似」指纹（`pending`，**不参与**后续自动判定，避免误判传播），图库可正常看到图片 + 命中的 gid，切回 auto 删除后自动升级为「已确认」。③ 「广告清理」页任务列表文案澄清：**只显示在本页上传的 zip 任务**（缓存 7 天），下载流程的清理记录在「下载队列」任务卡片上（🧹 已移除 N 页 + 回滚）。`npm test` 增至 **66** 例
- **广告图库「只显示数字、没有图片和 gid」的修复**——① 图库摘要末尾增加「列表 N 项」便于核对是否真的取到数据；② 图片缺失时显示虚线占位 + 明确提示（历史本子或超过 14 天保留期），不再是一片空白；③ 卡片补充**页码**与可点击 **gid**；④ 新增 **`POST /api/ads/rescan`** 与图库页「🔄 补全预览图」按钮：对已完成任务**从已下载的 zip 重新解包扫描**，把广告页复制到 `data/ads/archive/<gid>/` 并收录指纹（`pending` 疑似，不参与自动判定）——专门修复"归档功能上线前删掉的广告页已无备份"导致图库无图可显示的问题。实测对 701535 重扫后立刻出现 5 张预览（HTTP 200，254–307KB），gid 与页码完整。`npm test` 增至 **67** 例
- **广告图库预览回填走 nhentai 直抓（zip 方案无效）+ 699713 真值入库**——上一版「从 zip 重扫补全预览」其实拿不到图：本子 zip 是**删完广告之后**才压缩的，里面根本没有广告页（实测 4 本全部「新增 0 条」）。现在改为 **`POST /api/ads/fetch-previews`**：按任务里记录的广告页码（`task.adsScan.candidate`）+ `media_id`/`extMap`，直接从 CDN 重新下载那几页 → 存入 `data/ads/archive/<gid>/` 并收录疑似指纹；前端「🔄 补全预览图（重抓）」优先用它，失败再回退 zip 重扫。另：新样例 **699713（46 页 / 末 7 页广告）实测当前算法 7/7 全中**（其中第 41、46 页尺寸与正文一致，只靠二维码特征命中），已作为第 4 份真值脱敏档案入库（`sample-d`，含 `qrPages` 标注），`npm test` 增至 **68** 例
- **格式无关性验证 + 两个真实边界加固（jpg/png/webp/avif/gif 混排不影响识别）**——把 699713 的正文与广告分别转成 4 种组合实测（正文 jpg↔广告 png、正文 webp↔广告 jpg、正文 jpg↔广告 webp、正文 png↔广告 jpg），识别结果**全部仍是 40–46（7/7 全中）**：尺寸判据来自**文件头解析**、二维码与感知哈希来自 sharp 解码，均与编码格式无关；唯 `sha1` 精确指纹会因重编码而失效，已由 **dHash 感知哈希**兜底（同一张图不同格式汉明距离通常 ≤2）。顺带修两个边界：① **大 EXIF 的 JPEG**（SOF 段被 APP1 推到 64KB 之后，以前取不到尺寸 → 该页丢失尺寸信号）现在会**回退读取 1MB** 重新解析；② **AVIF / BMP** 以前完全解析不到尺寸，现在支持（AVIF 读 `ispe` box、BMP 读 BITMAPINFOHEADER），避免这两类图在窗口内"无尺寸信号"而漏检。`npm test` 增至 **69** 例
- **「补全预览图」在生产环境 11 本全部 0 条（关键修复）**——旧实现只认 `task.adsScan` 里记录的广告页码，而**早期版本产生的任务没有这个字段** → 每本都直接返回「没有广告页记录」，于是全部失败。现在三重回退：① **页码**：`task.adsScan` → 退回到**图库记录里的 `gid:page`**（图库必然有，`addHit` 一直在记）；② **`media_id`**：任务 meta → 退回调用源站 v2 接口补取并写回任务；③ **后缀**：先用 `extMap` 记录的，再自动尝试 **jpg/webp/png/gif**（源站后缀表与真实文件偶尔不一致，这也是很多 404 的来源）。失败会返回 `reasons[]`，前端提示里直接显示「首条失败原因」。**真实网络实测**：对一个**没有 `adsScan`** 的旧任务、页码仅来自图库记录 → `{"fetched":5,"failed":[],"reasons":[]}` 并落盘 5 张预览。`npm test` 增至 **70** 例
- **排障可观测性：`/api/ads/capabilities` 免鉴权 + POST-only 接口返回 405**——① 新增**公开** `GET /api/ads/capabilities`，返回 `version` 与 `features{fetchPreviews,rescan,library,jobs,scan,rollback,archive,phash,sharp,qr}`：浏览器直接打开即可判断"服务端进程是否真的更新过"（**404=旧进程/旧镜像，200=已更新**），还能确认镜像里 `sharp`/`qr` 可选依赖是否装上；② 修排障误判：地址栏 GET 访问 `/api/ads/fetch-previews` 以前返回 `{"ok":false,"error":"接口不存在"}`（实际该接口只接受 POST，容器内 POST 返回 **401 = 路由存在**，极易被误读成"后端没更新"）；现在 `ads/scan|rollback|rescan|fetch-previews|library/whitelist` 增加方法校验 → GET 返回 **405「该接口仅支持 POST」**，真正不存在的路径仍是 404 —— **401 / 405 / 404 三者语义清晰**。实测基线：`capabilities` 200、`library` 401、`fetch-previews`(POST) 401、`fetch-previews`(GET) 405。`npm test` 增至 **72** 例
- **修复「任务不存在」导致预览永远回填不了（真凶）**——实测报错：`POST /api/ads/fetch-previews {"gid":"701535"}` → `404 {"ok":false,"error":"任务不存在"}`。根因：该接口为了拿 `media_id` 与广告页码而依赖 `store` 里的**任务记录**，但用户点过「🗑️ 清空已下载」后 completed 任务会被删除（**图库指纹记录仍保留**）→ 接口直接 404，于是不管点多少次都是「0 条」。现在改为**完全不再依赖任务记录**：页码从图库的 `gid:page` 取、`media_id` 从源站 v2 接口补取（两者都拿不到才报错），仅「完全没传 gid」才返回 400。`npm test` 增至 **73** 例（新增：任务记录已删除时仍能回填）
- **元数据改为 v2 API 优先（你的 nhentai API Key 终于会生效）**——真实日志 `本子 700561 详情页元数据获取失败(403 被拦截（Cloudflare/反爬）)`：详情页 HTML 已在 Cloudflare 托管挑战后面，而旧逻辑**只在配置了 `apiUrlTemplate` 时才走 JSON API**（默认留空 → 永远只打 HTML）→ `nhApiKey` 形同虚设；更糟的是元数据失败会导致拿不到 `media_id`，连带 `ads/fetch-previews` 返回 400。现在优先级改为：**① `apiUrlTemplate`（自定义/官方 v2；留空自动使用 `https://nhentai.net/api/v2/galleries/{gid}`）→ ② HTML 兜底（仅 v2 不可用且配了 Cookie 时）**；v2 请求带 `Authorization: Key <nhApiKey>`（45 次/分钟），并按 **有 Key 1.5s / 匿名 3.2s** 自动节流（`nhApiMinIntervalMs` 可覆盖，429 按 `retry-after` 退避）；新增 `nhApiDisabled=true` 可强制只用 HTML。设置页（高级）新增「**nhentai API Key**」输入框与「留空=自动使用官方 v2 API」说明。**实测**：`apiUrlTemplate` 留空时 700561 / 697758 均走官方 v2 成功（`media_id=4360568, 28 页` / `media_id=4332939, 24 页`，并顺带拿到 `extraneous ads` 标签），403 日志消失。`npm test` 73 例（两条旧断言按新语义更新：API 优先、`nhApiDisabled` 才禁用 API）
- **nhentai API Key 真正生效 + 可自检（解释后台的 "Never used"）**——查官方 OpenAPI 确认认证就是 `Authorization: Key <api_key>`（格式无误），但实测发现关键细节：**gallery 详情端点对「无效 Key」会静默按匿名处理（仍返回 200）**，只有 `GET /api/v2/user` 才真正要求认证（无 Key / 无效 Key = **401**，有效 = 200）。所以 nhentai 后台显示 `Never used` 的原因就是：**我们的请求从未带过 Key**（旧逻辑在 `apiUrlTemplate` 为空时根本不调 API）。现在：① 元数据 v2 API 优先并携带 `Authorization: Key`；② 新增 **`POST /api/nh/test`** 与设置页「**🔌 测试 nhentai API Key**」按钮，用 `/api/v2/user` 判定真伪（有效时显示账号名 + 45 次/分钟，同时让 nhentai 记录该 Key 被使用过，`Never used` 随即消失）；③ Key 失效（401）时自动去掉 Authorization 按匿名重试，避免 Key 过期导致元数据整体失败。实测：无 Key 与无效 Key 访问 `/api/v2/user` 均 401。`npm test` 增至 **74** 例











- **广告功能 M2：收尾不阻塞下载 + `extraneous ads` 标签先验 + 两个新标签页**——① 下载完成即返回、进入 `finalizing` 状态交给**后置收尾 worker**（单并发串行：广告清理 → 压缩 → 清理文件夹 → 上传 LRR），压缩/上传再慢也不耽误下一本下载；服务重启时自动把卡在 `finalizing` 的任务重新入队续跑；② 服务端现在会解析 nhentai 的 **`extraneous ads` 标签**（HTML 字面量 + v2 `tags[]`），带标签的本子走更宽松档位（窗口 8 起、阈值 0.8），无标签走保守档（窗口 4 起、阈值 0.9）；③ 新增「🧹 广告清理」标签页：上传本地 zip（bare body，无需 multipart）→ 预览窗口内每页缩略图/得分/勾选 → 生成干净包下载，任务缓存 **7 天**（`adFilterJobDays`，janitor 每小时回收）；④ 新增「🖼️ 广告图库」标签页：展示已收集的广告图指纹、命中次数、**用到它的本子 gid**（点击跳 nhentai），并可一键「🚫 屏蔽此图」（今后不自动删，用于纠正误判）；⑤ `npm test` 增至 **56** 个用例（新增收尾 worker 串行/非阻塞、本地上传全流程）



- **修复：子路径部署下 OIDC 重定向丢前缀 / 被 nginx proxy_redirect 误伤**——回调成功/失败的跳转原先为根相对地址 `Location: /`（子路径部署会跳出 `/nhentai` 落到 404），常见"用 proxy_redirect 打补丁"的做法又会把跳转 IdP 的 `https://host/authentik/...` 误改成 `https://host/nhentai/authentik/...`，导致**SSO 登录后退出再登录转一圈回到登录页**；现服务端跳转一律由 `oidcRedirectUri` 推导应用基址、自带正确前缀（`https://host/nhentai/`），**升级后请删除 nginx 里为修此问题添加的 `proxy_redirect` 规则**
- **登录页不再暴露备用登录入口**：`?login=local` 提示从登录页与设置页移除（页面不展示，仅管理员通过文档知晓）；**打开首页自动跳转 SSO 登录**——已登录用户直接进控制台不受影响；主动退出后显示登录门与 SSO 按钮但不自动跳回（避免静默 SSO 立刻登回）；OIDC 失败自动落回备用登录入口，不会循环跳转
- **修复：OIDC `iss` 校验兼容尾斜杠**——部分 IdP（如 authentik）的 `id_token.iss` 带尾斜杠而配置的 Issuer 不带，触发 "id_token iss 不匹配"；现 `iss` 比对忽略尾斜杠（Issuer 配置保持不带尾斜杠、端点拼接照旧），不同域仍拒绝
- **修复：Windows 下构建的镜像启动报 `exec /usr/local/bin/entrypoint.sh: no such file or directory`**——`.sh` 脚本被 git（`core.autocrlf=true`）检出为 CRLF 行尾，shebang 的解释器带上 `\r` 导致内核找不到 `/bin/sh\r`；现统一 `*.sh` 为 LF（新增 `.gitattributes` 强制，`*.bat`/`*.cmd` 保持 CRLF），并在 Dockerfile 构建时 `sed` 再清洗一道兜底
- **历史下载记录精简为仅 gid**：不再记录、展示标题（接口只返回 gid 清单，不再从任务记录补全标题）；列表改为紧凑的 **gid 网格**（等宽字体、点击跳转 nHentai），搜索仅按 gid 过滤
- **LANraragi 联动新增「上传成功后自动删除本地 zip」**（设置 → LANraragi，`lrrDeleteZipAfterUpload`，默认关闭）：仅在上传成功后删除；上传失败或删除失败（SMB 占用）均保留本地压缩包且不影响任务，任务卡片显示「已上传 LRR，本地已删除」
- 新增 Windows 构建推送脚本 `build-and-push.bat`（纯批处理、可双击快速执行），用法与 `build-and-push.sh` 完全一致；输出为英文（cmd 按系统 ANSI 代码页解析批处理文件，UTF-8 中文会破坏解析，纯 ASCII 最稳）
- **修复：「登录与安全」输入框样式不一致**——修改密码的密码框（`type=password`）此前漏掉统一样式（无内边距/圆角/主题背景），现与页面其他输入框完全一致
- **修复：OIDC 表单同排输入框高低不齐**——「Client Secret（公共客户端可留空）」标签折行会把输入框顶低，与同排的 Scopes / 会话有效期错位；现标签折行时同排输入框自动沉底对齐
- 左下角版本号与**镜像版本号同步**（构建时经 `APP_VERSION` 烧入，与 `IMAGE_TAG` 一致；本地运行取 `package.json` 版本）
- **CDN 节点延迟栏**：设置 → CDN 节点列表新增「📡 测速」，展示各节点**连接延迟**（服务端实测，快→慢排序，<200ms 绿 / <500ms 黄 / 更慢或失败红；打开设置自动测速）
- **统计数字按类别着色**：全部=蓝、排队中=紫、下载中=青、已完成=绿、部分失败=黄、失败=红、已取消=灰（0 时半透明）
- **修复**：CDN 测速改为 **TCP/TLS 连接延迟测量**（原先 HTTP fetch 根路径被 WAF 断开导致 "fetch failed"），失败时显示具体原因（ENOTFOUND/ECONNREFUSED/超时）
- **修复**：勾选状态（`nh_qb_checked`）不再存储到 web 服务，仅存浏览器本地且只在用户操作时写入——后台刷新/多页签不再互相覆写导致勾选消失
- **修复**：勾选莫名消失根因——移除"每次渲染剪枝勾选"逻辑，改为仅在本子**刚变为已下载的那一刻**自动取消其勾选
- **修复**：已下载状态及时同步——新增轻量 `GET /api/sync` 接口（无 pages 明细），前端每 12s + 推送后 4s/10s 快速轮询，下载完成即刻标记
- **修复**：部分失败重试仅重新下载失败的页（成功页零重复请求，已加测试验证）
- **修复：SMB/FUSE 占用的残留文件夹自动清理**——`.fuse_hidden*` 等垃圾文件不再进 zip；文件夹删除失败时进入**自动清理队列**：每 **5 分钟**检测一次占用，**释放后自动删除**（含服务重启后从 `data/cleanup.json` 恢复续跑）；顺带清理 `*.zip.part` 残留；下载目录之外的路径绝不删除（安全护栏）
- 推送时元数据（media_id / 页数）随任务上传并显示「元数据 n/n 随任务上传」（失败自动重试 1 次）
- **下载详细日志**：每次请求记录 页码/尝试序号/完整 URL/耗时/结果（404/429/超时/HTTP状态/文件头校验），轮次退避、CDN 轮换、任务结束输出「失败页明细（含每页最后错误）」——下载异常一眼定位原因
- **下载可靠性增强**：404 时同节点自动尝试其它后缀兜底（HTML 源后缀表偏差自愈）；网络/超时错误保持换节点重传语义
- **修复：后缀错位文件下载失败**（nhentai 存在 `.png` 实为 JPEG 等"扩展名/Content-Type 与真实格式不符"的文件）——现按**文件头识别真实格式**并以真实后缀保存（`18.png` 实为 JPEG → 存 `18.jpg`，一次成功）；识别范围 jpg/png/gif/webp/avif/bmp/tiff；真正非图片（拦截页）才报错，且报错带 content-type 与文件头十六进制；顺带修复日志 `[gid:undefined]`
- **LANraragi 联动**：压缩成功后自动上传（`PUT /api/archives/upload`，`Authorization: Bearer <base64(api_key)>`）并附带**标题 + `source:nhentai.net/g/{gid}` 标签 + SHA1 校验**（与 LRR 插件三级回退闭环）；设置页可配地址/API Key/分类 ID 并「🔌 测试连接」；上传失败仅告警不影响任务
- 下载队列**分页**（每页 20 条 + 页码控件）；右上新增「🗑️ 清空已下载」（仅清任务记录，磁盘 zip/文件保留）
- 顶部统计数字改为**显示在各过滤按钮右侧**（全部/排队中/下载中/已完成/部分失败/失败/已取消）
- 左侧新增「📚 历史下载记录」：查看全部历史 gid（含标题、搜索、跳转 nhentai），支持本地 JSON 备份/导入（与油猴脚本备份同格式 `["gid",...]`）
- 设置页移除已弃用配置：「元数据 API 模板」「nhentai API Key」

- **广告图库改为「按本子（gid）聚合 + 横向滑动槽」+ 只屏蔽勾选的指纹**——① `/api/ads/library` 新增 `gidGroups`（`items` 保留兼容）：一个 gid 一张卡（含其全部指纹缩略图），`lastSeen` 取该 gid 最大值、按时间倒序；**超过 `adFilterAdBackupDays`（默认 14 天）的 gid 不再显示**，同时删除其本地广告图片 `data/ads/archive/<gid>/`（AdLibrary 指纹记录保留，供统计 / blocklist 历史）；② 前端图库重做：每张卡 = 标题行（本子 gid 外链 + 本地时间）+ **横向滑动槽**（缩略图 88×117 固定尺寸、不换行、细滚动条 + 溢出才出现的左右箭头，卡片行高恒定）+ 缩略图右上角 **22px 勾选框**（hover / 已勾选时常显）；勾选后卡片才出现「误判广告 重新下载」，未勾选时按钮占位隐藏（不抖动）；删除旧的「🔄 补全此图」「🚫 屏蔽此图」「已确认 N / 疑似」徽标；分页按 gid 聚合数、每页 12 张卡；③ `POST /api/ads/library/redownload` 参数改为 `{ gid, sha1s:[...] }`（**只屏蔽勾选的指纹**，未勾选的不动），兼容旧 `{ sha1 }`；该 gid 仍在队列（skipped）时也会把 `lrrOldArcids` 补到现有任务（修掉漏删 LRR 旧版）；④ 单测新增 3 例（gidGroups 聚合 + 14 天过滤/删归档、新参数只屏蔽勾选、skipped 补 olds），`npm test` 增至 **88** 例

- **广告图库布局调整：一个本子占一整行（单列）+ 日期与「误判广告 重新下载」按钮同一行**——卡片改为单列整行宽度（`#ads-lib-grid { grid-template-columns: 1fr }`），标题行右侧 `日期 + 按钮` 同一行（按钮未勾选时 `visibility:hidden` 占位 → 行高不抖动），去掉原卡片底部按钮区；顺带覆盖 `.btn` 的 `transition: all` 让勾选后按钮即时显示（不再有 180ms 延迟）；`server` 版本 5.0.5 → **5.0.6**（`style.css?v=` / `app.js?v=` 版本戳变化，避免旧 CSS 命中 immutable 长缓存）

- **广告图库：点击缩略图放大查看**——新增轻量 lightbox（`.ad-zoom`，遮罩 + 居中大图 `max-width:94vw; max-height:92vh`，右上角 ✕ 关闭；点遮罩任意处或 `Esc` 关闭；`cursor: zoom-in/zoom-out` 提示；打开期间锁住背景滚动）；复用已加载的 blob URL 不重复请求，尚未加载（懒加载未触发）时先自动补载再放大；点缩略图右上角勾选框不触发放大（仍走勾选逻辑）；`server` 版本 5.0.6 → **5.0.7**（资源版本戳变化，刷新即时生效）

- **广告图库：新增「全选」按钮（在「误判广告 重新下载」左侧）**——点一下 = 勾选该本子全部缩略图的复选框（随后「误判广告 重新下载」随之显示），**再点一下 = 取消全选**；按钮文案会随勾选状态同步（全勾时显示「取消全选」，手动取消任意一张则回到「全选」）；`server` 版本 5.0.7 → **5.0.8**

- **LANraragi 换版本不再丢「收藏 / 标签 / 分类」——新增元数据继承**（`lrrInheritMeta`，设置 → LANraragi，默认开启）——LRR 的 `delete_archive($id)` 会 `$redis->del($id)` 清空该档全部 tags（含 `favorite:true` 等收藏标记）并把档从所有 Categories 移除，而新上传的档 id = 内容 SHA1（必然不同）不会自动继承；旧版「先删后传」还会在上传失败时两头空。现在两条换版本链路（`redownload` / `误判广告重下` 与 `/api/ads/rollback` 的 `lrrReplace`）都改为：**删旧前** `GET /api/archives/<old>/metadata` + `GET /api/archives/<old>/categories` → **上传新档** → `PUT /api/archives/<new>/metadata`（`tags = 旧 tags ∪ source:nhentai.net/g/<gid>`，同时继承旧 title/summary）→ `PUT /api/categories/<cid>/<new>` 回加原分类（动态搜索分类自动跳过）→ **最后才** `DELETE /api/archives/<old>`（无新档/同 arcid 则保留旧档不删）。健壮性：metadata 404（旧版 LRR 或已删）→ 跳过继承仍照常上传+删旧；旧版没有 `PUT /metadata`（404/405）→ 回退 `PUT /api/archives/<id>/tags?mode=add`；分类回加失败（如 423 locked）→ 只记 `errors[]` 不阻塞；单测新增 4 例（继承全流程时序、404 跳过、回退+423、开关关闭），`npm test` 增至 **92** 例。`server` 版本 5.0.8 → **5.0.9**

### v5.12.1
- **修复：元数据重试按钮残留「重试中…」状态**——点击「🔁 重试解析元数据并重新传送给下载服务」后，旧提示框不再一直挂着禁用的"重试中…"按钮；重试结束（无论成败）自动关闭旧提示，结果由新弹窗展示（仍失败时新弹窗内给出可继续点击的重试按钮）

### v5.12.0
- **下载完成改为静默同步**：web 后端本子下载完成后不再弹出「✅ 下载完成」通知栏，仅静默更新「已下载」角标 / 封面变暗 / 取消勾选（浏览器本地下载完成的提示保持不变）

### v5.11.0
- **元数据解析间隔可配置**：推送批量解析元数据、点「重试解析」时，相邻两本之间按设置的间隔等待（设置 →「元数据解析间隔（毫秒）」，默认 500ms，0=不限速），防止连续解析触发 nHentai 限流

### v5.10.0
- **元数据解析失败弹出快速重试按钮**：推送时解析元数据失败（或详情页自动补挂失败）的提示框内直接给出「🔁 重试解析元数据并重新传送给下载服务」按钮——点击即逐本重新解析（各 3 次）并重新 POST 给下载服务；服务端对缺 meta 的活动任务补挂、失败任务随补挂自动重新入队继续下载；仍失败会再次给出按钮可持续重试（也保留打开详情页自动补挂的兜底）

### v5.7.0
- 「推送到下载服务」按钮移至「批量下载到本地」右侧（顺序：批量下载到本地 | 推送到下载服务 | 设置）
- **前端状态云端持久化**：`nh_qb_downloaded_gids` / `nh_qb_checked` / `nh_qb_downloading_gids` / `nh_pushed_gids` 以下载服务为主存储（`data/state.json`，新增 `GET/PUT /api/state`），浏览器变更自动上传；设置 →「🔄 从服务同步状态」手动拉回浏览器（换浏览器/清缓存可完整恢复）

### v5.8.0
- **修复：「下载中」黄标莫名丢失 / 多标签页互相干扰**——根因有二：
  ① 多页签对 `nh_qb_downloading_gids`/`nh_qb_downloaded_gids` 的"旧快照整体覆写"竞态（storage 监听漏了下载中键 + 每次渲染从缓存整体重建集合）；现改为**并集合并读写（只增不减）**，移除只由「已下载」与服务端权威对账驱动，storage 监听补齐下载中键；
  ② 服务端 `GET /api/sync` 的 `downloadingGids` 只含活动任务、丢弃云端标记，前端把它当权威快照导致黄标被删；现改为**权威对账**：`(云端标记 ∪ 活动任务) − 已下载 − 终态任务（失败/取消/部分失败）`，无任务的标记按推送时间 24h 过期，对账结果写回 `state.json`；`PUT /api/state` 的 `downloadingGids` 也改为并集合并（旧快照不再清掉其他页签的标记）
- **修复：已下载数据在前端丢失**——`nh_qb_downloaded_gids` 的读写同样改并集合并，任何页签的旧快照都不会把清单写少
- **修复：zip 被命名成 `gid [gid].zip`（标题丢失）**——标题提取改多级回退（`.pretty-format` → `h2/h1.title` → `og:title` → `document.title`，用 `textContent` 替代对隐藏元素返回空的 `innerText`）；推送元数据附带标题，服务端入队取「推送标题 > 元数据标题 > gid」（与 gid 相同的占位标题视为无效）；下载启动时对 `title=gid` 的任务自愈修正标题并重算文件夹名（无已下载页面时才重算，不打断续传）
- **修复：任务缺元数据时仍去请求官方 API（`元数据获取失败：详情页: 403；API: 403`）**——两层根因：
  ① 任务入队时 meta 解析失败被静默吞掉（服务端没有 media_id 就只能自己抓元数据，"纯 CDN 零请求"失效）；现推送时 meta 缺失会**明确告警并列出 GID**，解析重试 3 次且每次重试抓取新页面（不再复用失败 HTML）；
  ② 旧版本（< v5.5.0）把官方 API 模板 `https://nhentai.net/api/gallery/{gid}` 当默认值持久化进了 `data/config.json`，新默认值（禁用）被覆盖且设置界面无处可清——现**自动清理该遗留值**，并在设置 → 高级中新增「官方 API 模板」字段（留空=禁用，可见可清）
- **元数据自愈通道**：`GET /api/sync` 新增 `needMeta`（缺元数据的活动/失败任务）；浏览器打开对应**详情页**时脚本自动解析当前页面补挂 meta——失败任务随补挂**自动重新入队继续下载**（无需手动重试、无需请求官方 API）；队列中缺 meta 的任务也允许补挂（`POST /api/tasks` 返回 `updated`）
- **修复：「已下载最大 GID / 上次下载最大 GID」时间记录不正确（时间倒挂：上次 19:49:23 > 最大 19:49:19）**——根因是时间语义混用（服务端 finishedAt 的服务端时钟 vs 本地记录时刻）+ 拿不到完成时间时伪造"当前时刻" + 批量只记最大一本、单本本地下载不记录。**时间统一为浏览器本地时间**：水位线时间 = **发送到 web 服务 API 时的本地时间**（浏览器时钟，记录顺序天然单调，倒挂不再可能）；批量逐本滚动保留中间水位线；单本本地下载补记
- **修复：时间显示不统一**——油猴脚本此前硬编码北京时区（`Asia/Shanghai`）、Web 控制台直接截 ISO 串**显示的是 UTC**（任务"开始时间"、密钥创建/使用时间、日志时间）；现全部统一为**浏览器本地时间**（任务时间、密钥时间、日志时间、备份文件名日期均为本地时区）
- **Web 控制台：失败任务一键跳转 nHentai**——任务条目 GID 变为可点击跳转链接；失败/部分失败/已取消的条目新增「🌐 去 nHentai 补元数据 / 🌐 nHentai 页面」按钮（元数据类错误显示前者，点开即达该本页面，由油猴脚本自动补挂元数据/重新推送恢复下载）
- **Web 控制台：登录改为账号密码 + OIDC 单点登录**——`/api/*` 同时接受 **API Key 或登录会话**（油猴脚本 / curl 的 `X-API-Key` 完全不受影响）：
  - **OIDC 为主要登录入口**（授权码 + PKCE + nonce，内置 RS256/ES256 JWT 验签，零依赖）：设置 →「登录与安全」配置 Issuer / Client ID（留空=不启用 SSO）；登录页显示「🔐 使用 SSO 登录」按钮；
  - **账号密码为备用登录**（scrypt 哈希存 `data/users.json`）：配置了 OIDC 后登录页**自动隐藏**账号密码入口，手动访问 **`?login=local`** 可进入备用登录；未配置 OIDC 时默认显示账号密码登录；
  - 首次启动自动生成登录账号（日志 + `data/INITIAL_PASSWORD.txt`；支持 `NH_AUTH_USER`/`NH_AUTH_PASSWORD` 环境变量），设置页可修改密码；会话为 HttpOnly Cookie（默认 30 天，可配置），可退出登录；子路径反代部署可显式配置 `oidcRedirectUri`

### v5.6.0
- 推送到下载服务时立即打**黄色「下载中」角标 + 封面变暗 + 取消勾选**；下载完成自动换成绿色「已下载」角标（失败/取消则恢复普通封面）；页面刷新后状态经服务端同步自动恢复
- Docker 镜像支持 **`PUID`/`PGID`**（linuxserver.io 风格）：entrypoint 自动调整用户/组、修正数据卷归属并降权运行，默认 `PUID=1000 PGID=100`

### v5.5.1
- Web 控制台下载进度条改为绿色
- 下载完成提示增强：新完成的任务弹「✅ 下载完成（已自动标记已下载）」；**本浏览器推送过的任务即使关闭浏览器、隔天再打开页面也会提示**（完成状态由服务端持久化，页面加载 3 秒内自动补标；标签页切回前台时立即同步）
- 同步机制说明：服务端 `data/tasks.json` 为唯一事实源，前端每 60s + 页面加载时 + 标签页激活时拉取已完成列表补标「已下载」

### v5.5.0
- **放弃官方 v2 API（限流严重）**：恢复原逻辑——脚本推送时自动附带元数据（页面解析 `media_id` / `Pages: N` / 后缀表），服务端**直接请求 CDN 下载图片、零元数据请求**；无 meta 的任务按原逻辑抓详情页 HTML；`apiUrlTemplate` 默认留空=不使用官方 API（可选配置为备用源）
- 任务接口支持 `meta` 字段（含合法性校验）

### v5.4.0
- **修复「元数据 HTTP 403」根因**：nhentai 已废弃旧 `/api/gallery/` 接口（403 "Use new API"），元数据首选源切换为**官方 v2 API**（`/api/v2/galleries/{gid}`，不受 Cloudflare 挑战、无需认证即可读取），并解析 `pages[].path` 得到每页精确扩展名；详情页 HTML 降为后备源
- 支持可选 nhentai API Key（`nhApiKey`，`Authorization: Key xxx`，账户设置生成），防止官方未来收紧
- 按钮等距：列表页「推送到下载服务/批量下载到本地/设置」、详情页「提取原图下载/推送到下载服务/设置」各自同一按钮组统一间距，删除重复的独立设置按钮

### v5.3.0
- 油猴脚本**自动获取浏览器 Cookie 并同步给下载服务**（新增 `POST /api/cookie` 接口）：优先 `GM_cookie` 拿 HttpOnly 的 `cf_clearance`，推送前强制刷新、每 60s 自动同步——彻底解决「元数据 HTTP 403」
- 「推送到下载服务」按钮改为绿色，右下角按钮组与「设置」按钮间距收紧
- `/api/stats` 新增 `cookieSet` 状态

### v5.2.0
- 修复推送任务「元数据 HTTP 403」：详情页被拦时自动回退官方 JSON API 备用源；新增 `nhCookie` 配置（填浏览器 Cookie 解 Cloudflare 拦截），请求头补全为浏览器风格；403 时错误信息给出明确排障引导
- Web 控制台新增站点图标（favicon），高级设置新增备用 API 模板与浏览器 Cookie 字段
- 油猴脚本按钮调整：列表页/详情页按钮统一移至右下角按钮组；「推送到下载服务」改名并与「提取原图下载」同款样式
- 下载服务完成下载 + 完整性校验通过后，nHentai 页面**自动标记「已下载」**（与本地下载标记逻辑一致）

### v5.1.0
- 文件夹命名适配 Windows/Linux 限制：非法字符/保留设备名/结尾点空格清洗，超长按 UTF-8 字节截掉标题尾部文字（保留末端 `[id]`），整体 ≤180 字节
- 完整性校验通过后自动压缩为 `本子名 [本子id].zip`（零依赖 deflate，条目按页码排序，默认清理原文件夹，可设置保留）
- 新增 LANraragi 元数据插件 **`nHentaiCustom.pm` 2.0**（`lanraragi-plugin/`，在你的原版上最小改动并已合并为单文件）：① 优先识别压缩包末端 `[id]` 按 ID 抓取 → ② 无 `[id]` 按名称搜索 → ③ 有 `[id]` 但抓不到时去掉 `[id]` 按名称搜索

### v5.0.0
- 新增本地 Web 下载服务（server/）：任务队列、完整性校验、超时重传、多 CDN 轮询、WebP 统一转换（gif → 动态 webp）、请求/任务间隔
- 新增 Web 管理界面 + API Key 生成/吊销鉴权（防公网骚扰）
- 新增 Docker 部署：Dockerfile / docker-compose.yml / build-and-push.sh（构建并推送 Docker Hub，每次推送 `<版本号>`+`latest` 双标签，默认用户 llllalex、版本号存于 `.env`；compose 仅拉取运行不参与构建），支持 `NH_*` 环境变量配置
- 油猴脚本新增「📤 推送到下载服务」（列表页/详情页）、服务地址与 API Key 配置、测试连接、从服务同步已下载
- 文件夹命名调整为「本子名 [本子id]」

### v2.4
添加备份/恢复按钮，防止浏览器缓存清理导致历史已下载记录数据丢失

### v2.2
修复单人页按钮消失问题

### v2.1
添加 updateURL 和 downloadURL

### v2.0
在下载本子前先和历史已下载记录进行比对进行去重，利用浏览器的 localStorage 本地存储一份“已下载清单”。


