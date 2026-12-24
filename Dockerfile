# syntax=docker/dockerfile:1
# =====================================================================
# nHentai 本地下载服务 —— 镜像定义（类型 B：Node.js 服务）
# 构建上下文：仓库根目录（应用源码在 server/）
#   构建并推送: ./build-and-push.sh   （Windows: build-and-push.bat）
#   本地构建:   docker build -t nh-download-server:dev .
# =====================================================================
ARG BASE_IMAGE=node:22.14.0-bookworm-slim
FROM ${BASE_IMAGE}

ARG APP_VERSION=dev
ARG APP_PORT=8787
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG BUILD_REVISION=unknown

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    APP_PORT=${APP_PORT} \
    APP_VERSION=${APP_VERSION} \
    NH_HOST=0.0.0.0 \
    NH_PORT=${APP_PORT} \
    DATA_DIR=/app/data \
    DOWNLOAD_DIR=/app/downloads \
    APP_DIRS="/app/data /app/downloads"

LABEL org.opencontainers.image.title="nh-download-server" \
      org.opencontainers.image.description="nHentai 本地下载服务：任务队列 / 完整性校验 / 广告页识别 / WebP 转换 / LANraragi 联动" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.source="https://github.com/abcdpm/nhentai2qbittorrent" \
      org.opencontainers.image.revision="${BUILD_REVISION}"

WORKDIR /app

# 系统依赖：tzdata（换源 + 同层清理；无编译器、无临时目录残留）
RUN set -eux; \
    if [ -n "${APT_MIRROR}" ]; then \
      for f in /etc/apt/sources.list.d/debian.sources /etc/apt/sources.list; do \
        [ -f "$f" ] && sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; \
      done; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends tzdata; \
    rm -rf /var/lib/apt/lists/*

# 依赖层：锁文件必须一起拷（npm ci 可复现）；sharp/jsqr 为可选依赖，装不上自动跳过
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --registry="${NPM_REGISTRY}" \
 && npm cache clean --force

# 应用源码：白名单拷贝（严禁 COPY . .）
COPY server/server.js ./
COPY server/src ./src
COPY server/public ./public
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh \
 && mkdir -p /app/data /app/downloads \
 && chown -R node:node /app

# /app/data      -> 配置 / API 密钥 / 任务队列 / 广告图库持久化
# /app/downloads -> 下载的本子（文件夹格式：本子名 [本子id]）
VOLUME ["/app/data", "/app/downloads"]
EXPOSE ${APP_PORT}

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.NH_PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# 入口按 PUID:PGID（默认 1000:1000，等价 node）降权 + UMASK；无 NAS 需求可改静态 USER node
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "/app/server.js"]
