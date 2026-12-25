'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const net = require('net');
const { parse } = require('url');

const VERSION = process.env.APP_VERSION || (() => { try { return require('../package.json').version; } catch (e) { return 'dev'; } })();
const { SESSION_COOKIE } = require('./auth');
const { nowIso } = require('./util');
const { createZipFromDir } = require('./zip');
const adfilter = require('./adfilter');
const visuals = require('./visuals');
const { AdsJobManager, extractImagesFromZip } = require('./adsjobs');
const { fetchGalleryMeta, verifyApiKey } = require('./nhentai');
const { uploadToLanraragi, fetchLrrArchiveMeta, restoreLrrArchiveMeta } = require('./downloader');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.zip': 'application/zip',
    '.ico': 'image/x-icon',
    '.json': 'application/json; charset=utf-8'
};

function sendJson(res, status, data, extraHeaders) {
    const body = JSON.stringify(data);
    res.writeHead(status, Object.assign({
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
    }, extraHeaders || {}));
    res.end(body);
}

/** 对外公开地址（OIDC redirect_uri 用）：尊重 X-Forwarded-*，可被 oidcRedirectUri 配置覆盖 */
function publicBaseUrl(req) {
    const proto = String(req.headers['x-forwarded-proto'] || (req.socket && req.socket.encrypted ? 'https' : 'http')).split(',')[0].trim() || 'http';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return `${proto}://${host}`;
}

function parseCookies(req) {
    const out = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i < 0) continue;
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}

function readBody(req, limit = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) return resolve({});
            try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON 解析失败')); }
        });
        req.on('error', reject);
    });
}

/** 读取原始二进制 body（上传 zip 用；默认上限 512MB） */
function readRawBody(req, limit = 512 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (c) => {
            size += c.length;
            if (size > limit) { reject(new Error('文件过大（上限 512MB）')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

/** 发送本地文件（广告页预览图 / 干净 zip 下载） */
function sendFile(res, file, opts = {}) {
    let stat;
    try { stat = fs.statSync(file); } catch (e) { sendJson(res, 404, { ok: false, error: '文件不存在' }); return; }
    const ext = path.extname(file).toLowerCase();
    const headers = Object.assign({
        'Content-Type': opts.type || MIME[ext] || 'application/octet-stream',
        'Content-Length': stat.size
    }, opts.headers || {});
    if (opts.download) {
        headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(opts.download)}`;
    }
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
}

function extractApiKey(req, query) {
    const h = req.headers['x-api-key'];
    if (h) return String(h).trim();
    const auth = req.headers.authorization;
    if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
    if (query && query.api_key) return String(query.api_key).trim();
    return null;
}

/**
 * 静态资源服务（带缓存治理）：
 *   - HTML：把 __ASSET_VER__ 替换为构建版本号，并强制 no-cache —— 版本升级后立刻拿到新引用
 *   - JS/CSS/SVG：带版本戳（?v=）时允许 immutable 长缓存；否则仍用 no-cache
 * 目的：避免"index.html 已是新版、app.js 还是旧缓存"的版本错配（会导致切换标签页抛错、页面不加载数据）。
 */
const ASSET_VER = VERSION;

function sendHtml(res, html) {
    const body = String(html).replace(/__ASSET_VER__/g, encodeURIComponent(ASSET_VER));
    res.writeHead(200, {
        'Content-Type': MIME['.html'],
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-cache, must-revalidate'
    });
    res.end(body);
}

function serveStatic(res, pathname, query) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) {
        res.writeHead(403); res.end('Forbidden'); return;
    }
    const ext = path.extname(file).toLowerCase();
    const versioned = !!(query && query.v);

    fs.readFile(file, (err, data) => {
        if (err) {
            // 未知路径回退到首页（SPA），同样做版本替换
            fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
                if (err2) { res.writeHead(404); res.end('Not Found'); return; }
                sendHtml(res, html);
            });
            return;
        }
        if (ext === '.html') { sendHtml(res, data); return; }

        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Content-Length': data.length,
            // 带 ?v=版本戳的资源可长期缓存（版本升级 URL 会变）；无版本戳则每次校验
            'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate'
        });
        res.end(data);
    });
}

/**
 * 纯连接延迟探测：DNS + TCP + TLS 握手计时。
 * 不发 HTTP 请求——避免被 WAF/Cloudflare 对根路径断开（fetch failed）；
 * 失败时返回具体原因（ENOTFOUND / ECONNREFUSED / 超时 …）。
 */
function probeConnection(rawUrl, timeoutMs = 5000) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(rawUrl); } catch (e) {
            resolve({ url: rawUrl, latencyMs: null, ok: false, error: 'URL 无效' });
            return;
        }
        const isHttps = u.protocol === 'https:';
        const host = u.hostname;
        const port = u.port ? Number(u.port) : (isHttps ? 443 : 80);
        const t0 = Date.now();
        let settled = false;
        let sock = null;
        const done = (err) => {
            if (settled) return;
            settled = true;
            const latencyMs = Date.now() - t0;
            try { if (sock) sock.destroy(); } catch (e) { /* ignore */ }
            if (err) resolve({ url: rawUrl, latencyMs: null, ok: false, error: String(err) });
            else resolve({ url: rawUrl, latencyMs, ok: true });
        };
        const opts = { host, port, timeout: timeoutMs };
        if (isHttps) opts.servername = host;
        sock = isHttps
            ? tls.connect(opts, () => done(null))
            : net.connect(opts, () => done(null));
        sock.on('timeout', () => done(`超时(>${timeoutMs}ms)`));
        sock.on('error', (e) => done(e.code || e.message || '连接失败'));
    });
}

/**
 * 创建请求处理器。依赖注入：{ config, store, keys, queue, logger, downloader }
 * 所有 /api/* 均需 X-API-Key 鉴权（避免公网骚扰）。
 */
function createHandler(ctx) {
    const { config, store, keys, queue, logger, downloader, state, janitor, auth } = ctx;

    // 本地压缩包广告清理任务（Web「广告清理」标签页；缓存 adFilterJobDays 天）
    const adsJobs = ctx.adsJobs || new AdsJobManager({
        dataDir: path.dirname(config.file),
        cacheDays: Number(config.get('adFilterJobDays')) || 7,
        logger
    });

    /** 图库某张广告图的本地文件：按指纹库记录反查「本子的 _ads/」或「data/ads/archive/<gid>/」 */
    function findAdFile(sha1) {
        try {
            const dataDir = path.dirname(config.file);
            const lib = new adfilter.AdLibrary(dataDir);
            const rec = lib.data.sha1[String(sha1)];
            if (!rec) return null;

            const dirs = [];
            for (const key of rec.pages || []) {
                const gid = String(key).split(':')[0];
                for (const t of store.findByGid(gid).filter(x => x.folder)) {
                    dirs.push(path.join(config.get('downloadDir'), t.folder, adfilter.ADS_DIR));
                }
                dirs.push(adfilter.archiveDir(dataDir, gid));
            }

            for (const d of dirs) {
                let files = [];
                try { files = fs.readdirSync(d); } catch (e) { continue; }
                for (const f of files) {
                    const p = path.join(d, f);
                    try { if (adfilter.sha1File(p) === String(sha1)) return p; } catch (e) { /* ignore */ }
                }
            }
        } catch (e) { /* ignore */ }
        return null;
    }

    /**
     * 应用对外基址（子路径部署含前缀）：由 oidcRedirectUri 推导（去掉 /auth/oidc/callback）。
     * OIDC 回调成功/失败都跳回控制台/登录页——跳转自带正确前缀，
     * 无需（也不应）在 nginx 用 proxy_redirect 改写 Location（会误伤跳转 IdP 的地址）。
     */
    function appBaseUrl(req) {
        const explicit = String(config.get('oidcRedirectUri') || '').trim();
        const m = explicit.match(/^(.*)\/auth\/oidc\/callback\/?$/);
        return (m ? m[1].replace(/\/+$/, '') : publicBaseUrl(req).replace(/\/+$/, ''));
    }

    /** 历史下载记录：云端清单 ∪ 服务端已完成任务（仅记录 gid，不记录标题） */
    function historyData() {
        const s = state.get();
        const set = new Set(s.downloadedGids);
        for (const t of store.list({ status: 'completed' })) set.add(String(t.gid));
        const gids = [...set].sort((a, b) => Number(b) - Number(a));
        return { total: gids.length, gids };
    }

    return async function handler(req, res) {
        const parsed = parse(req.url, true);
        const pathname = decodeURIComponent(parsed.pathname || '/');
        const query = parsed.query || {};
        const method = req.method || 'GET';

        if (method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
                'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
            });
            res.end();
            return;
        }

        // ---- OIDC 登录（公开，无需鉴权）----
        if (pathname === '/auth/oidc/login' && method === 'GET') {
            if (!auth || !auth.isOidcEnabled()) {
                res.writeHead(302, { Location: appBaseUrl(req) + '/?login=local&error=' + encodeURIComponent('未配置 OIDC 登录') });
                res.end();
                return;
            }
            try {
                const { url } = await auth.beginOidcLogin(publicBaseUrl(req));
                res.writeHead(302, { Location: url });
                res.end();
            } catch (e) {
                logger.warn(`OIDC 登录发起失败: ${e.message}`);
                res.writeHead(302, { Location: appBaseUrl(req) + '/?login=local&error=' + encodeURIComponent(e.message) });
                res.end();
            }
            return;
        }
        if (pathname === '/auth/oidc/callback' && method === 'GET') {
            if (!auth) { res.writeHead(404); res.end('Not Found'); return; }
            try {
                const { user } = await auth.completeOidcLogin(query, publicBaseUrl(req));
                const { token } = auth.createSession(user, 'oidc');
                logger.info(`OIDC 登录成功: ${user.username}`);
                res.writeHead(302, {
                    'Set-Cookie': auth.sessionCookie(token, req),
                    Location: appBaseUrl(req) + '/'
                });
                res.end();
            } catch (e) {
                logger.warn(`OIDC 登录失败: ${e.message}`);
                res.writeHead(302, { Location: appBaseUrl(req) + '/?login=local&error=' + encodeURIComponent(e.message) });
                res.end();
            }
            return;
        }

        if (!pathname.startsWith('/api/')) {
            serveStatic(res, pathname, query);
            return;
        }

        // ---- 健康检查（公开，无需鉴权；Docker HEALTHCHECK / compose healthcheck 用）----
        if (pathname === '/api/health' && method === 'GET') {
            sendJson(res, 200, { ok: true, status: 'ok', version: VERSION, uptimeSec: Math.round(process.uptime()) });
            return;
        }

        // ---- 广告功能能力探测（公开，无需鉴权）----
        // 用途：部署排障 —— 浏览器直接访问即可判断"服务端进程是否真的更新过"（404=旧进程/旧镜像）
        if (pathname === '/api/ads/capabilities' && method === 'GET') {
            sendJson(res, 200, {
                ok: true,
                version: VERSION,
                features: {
                    library: true,
                    jobs: true,
                    scan: true,
                    rollback: true,
                    rescan: true,
                    fetchPreviews: true,
                    archive: true,
                    phash: true,
                    sharp: visuals.available(),
                    qr: visuals.qrAvailable()
                }
            });
            return;
        }

        // ---- 鉴权：API Key（程序化调用）或登录会话（Web 控制台）----
        const session = auth ? auth.sessionFromRequest(req) : null;
        const rawKey = extractApiKey(req, query);
        const keyInfo = rawKey ? keys.verify(rawKey) : null;
        // 登录相关接口公开；其余 /api/* 需要 API Key 或有效会话
        const isPublicAuth = pathname === '/api/auth/config' || pathname === '/api/auth/login' || pathname === '/api/auth/logout';
        if (!isPublicAuth && !keyInfo && !session) {
            sendJson(res, 401, { ok: false, error: '未授权：请登录（账号密码 / SSO），或提供有效 API Key（请求头 X-API-Key 或 Authorization: Bearer）' });
            return;
        }

        try {
            // ---- 登录鉴权接口 ----
            if (pathname === '/api/auth/config' && method === 'GET') {
                sendJson(res, 200, {
                    ok: true,
                    oidc: auth ? auth.isOidcEnabled() : false,
                    passwordLogin: true
                });
                return;
            }
            if (pathname === '/api/auth/login' && method === 'POST') {
                if (!auth) { sendJson(res, 503, { ok: false, error: '服务未启用登录模块' }); return; }
                const body = await readBody(req);
                const user = auth.verifyPassword(body.username, body.password);
                if (!user) {
                    logger.warn(`登录失败: 用户名 ${String(body.username || '').slice(0, 40)}`);
                    sendJson(res, 401, { ok: false, error: '用户名或密码错误' });
                    return;
                }
                const { token } = auth.createSession(user, 'password');
                logger.info(`登录成功: ${user.username}（账号密码）`);
                sendJson(res, 200, { ok: true, user: { username: user.username } }, { 'Set-Cookie': auth.sessionCookie(token, req) });
                return;
            }
            if (pathname === '/api/auth/me' && method === 'GET') {
                sendJson(res, 200, {
                    ok: true,
                    user: session ? { username: session.username, via: session.via } : null,
                    keyName: keyInfo ? keyInfo.name : null
                });
                return;
            }
            if (pathname === '/api/auth/logout' && method === 'POST') {
                if (auth) {
                    const token = parseCookies(req)[SESSION_COOKIE];
                    auth.destroySession(token);
                }
                sendJson(res, 200, { ok: true }, auth ? { 'Set-Cookie': auth.clearSessionCookie(req) } : undefined);
                return;
            }
            if (pathname === '/api/auth/password' && method === 'POST') {
                if (!auth || !session) { sendJson(res, 401, { ok: false, error: '请先登录后再修改密码' }); return; }
                const body = await readBody(req);
                const user = auth.verifyPassword(session.username, body.currentPassword);
                if (!user) { sendJson(res, 401, { ok: false, error: '当前密码错误' }); return; }
                const r = auth.setPassword(user.id, body.newPassword);
                if (!r.ok) { sendJson(res, 400, { ok: false, error: r.error }); return; }
                logger.info(`登录密码已修改: ${user.username}`);
                sendJson(res, 200, { ok: true });
                return;
            }

            if (pathname === '/api/stats' && method === 'GET') {
                sendJson(res, 200, {
                    ok: true,
                    version: VERSION,
                    counts: store.counts(),
                    paused: queue.paused,
                    currentTaskId: queue.current,
                    sharpAvailable: downloader.converter._load(),
                    cookieSet: !!config.get('nhCookie'),
                    pendingCleanups: janitor ? janitor.pending() : 0,
                    downloadDir: config.get('downloadDir'),
                    keyName: keyInfo ? keyInfo.name : (session ? session.username : '-')
                });
                return;
            }

            // ---- 任务 ----
            if (pathname === '/api/tasks' && method === 'GET') {
                const list = store.list({ status: query.status, gid: query.gid });
                sendJson(res, 200, { ok: true, tasks: list, counts: store.counts() });
                return;
            }

            if (pathname === '/api/tasks' && method === 'POST') {
                const body = await readBody(req);
                let items = [];
                if (Array.isArray(body.items)) items = body.items;
                else if (Array.isArray(body.gids)) {
                    const titles = Array.isArray(body.titles) ? body.titles : [];
                    items = body.gids.map((g, i) => ({ gid: g, title: titles[i] || '' }));
                }
                if (items.length === 0) {
                    sendJson(res, 400, { ok: false, error: '请求体为空：请提供 items:[{gid,title}] 或 gids:[gid]' });
                    return;
                }
                const result = queue.enqueue(items);
                sendJson(res, 200, {
                    ok: true,
                    added: result.added.map(t => ({ id: t.id, gid: t.gid, title: t.title, folder: t.folder, status: t.status })),
                    updated: (result.updated || []).map(t => ({ id: t.id, gid: t.gid, title: t.title, folder: t.folder, status: t.status })),
                    skipped: result.skipped,
                    counts: store.counts()
                });
                return;
            }

            const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(retry|cancel))?$/);
            if (taskMatch) {
                const id = taskMatch[1];
                const action = taskMatch[2];
                const task = store.get(id);
                if (!task) { sendJson(res, 404, { ok: false, error: '任务不存在' }); return; }

                if (!action && method === 'GET') { sendJson(res, 200, { ok: true, task }); return; }
                if (!action && method === 'DELETE') { sendJson(res, 200, queue.remove(id)); return; }
                if (action === 'retry' && method === 'POST') {
                    const r = queue.retry(id);
                    sendJson(res, r.ok ? 200 : 400, r);
                    return;
                }
                if (action === 'cancel' && method === 'POST') {
                    const r = queue.cancel(id);
                    sendJson(res, r.ok ? 200 : 400, r);
                    return;
                }
                sendJson(res, 405, { ok: false, error: '方法不允许' });
                return;
            }

            // ---- 队列控制 ----
            if (pathname === '/api/queue/pause' && method === 'POST') {
                queue.pause();
                sendJson(res, 200, { ok: true, paused: true });
                return;
            }
            if (pathname === '/api/queue/resume' && method === 'POST') {
                queue.resume();
                sendJson(res, 200, { ok: true, paused: false });
                return;
            }
            if (pathname === '/api/queue/retry-failed' && method === 'POST') {
                sendJson(res, 200, queue.retryFailed());
                return;
            }

            // ---- CDN 节点测速（TCP/TLS 连接延迟，不受 WAF/Cloudflare 拦截影响）----
            if (pathname === '/api/cdn/test' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                let urls = Array.isArray(body.urls) && body.urls.length
                    ? body.urls.map(String)
                    : (config.get('cdnBaseUrls') || []);
                urls = urls.map(u => u.trim()).filter(Boolean).slice(0, 30);
                const results = await Promise.all(urls.map(u => probeConnection(u)));
                sendJson(res, 200, { ok: true, results });
                return;
            }

            // ---- nhentai API Key 校验（设置页「测试 nhentai API Key」）----
            // 判据：v2 /api/v2/user 需要认证（无 Key/无效 Key=401，有效=200），gallery 端点则会静默忽略无效 Key
            if (pathname === '/api/nh/test' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                try {
                    const r = await verifyApiKey(config, logger, body.apiKey);
                    sendJson(res, 200, r);
                } catch (e) {
                    sendJson(res, 200, { ok: false, error: e.message });
                }
                return;
            }

            // ---- LANraragi 连通性测试（可传当前表单值，未传则用已保存配置）----
            if (pathname === '/api/lrr/test' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const base = String(body.lrrUrl !== undefined ? body.lrrUrl : (config.get('lrrUrl') || ''))
                    .trim().replace(/\/+$/, '');
                if (!base) { sendJson(res, 400, { ok: false, error: '未配置 LANraragi 地址' }); return; }
                try {
                    const headers = {};
                    const apiKey = String(body.lrrApiKey !== undefined ? body.lrrApiKey : (config.get('lrrApiKey') || '')).trim();
                    if (apiKey) headers['Authorization'] = 'Bearer ' + Buffer.from(apiKey, 'utf8').toString('base64');
                    const r = await fetch(base + '/api/archives', { headers, signal: AbortSignal.timeout(8000) });
                    if (!r.ok) { sendJson(res, 200, { ok: false, error: `HTTP ${r.status}${r.status === 401 ? '（API Key 无效？）' : ''}` }); return; }
                    const arr = await r.json().catch(() => []);
                    sendJson(res, 200, { ok: true, count: Array.isArray(arr) ? arr.length : 0 });
                } catch (e) {
                    sendJson(res, 200, { ok: false, error: e.message });
                }
                return;
            }

            // ---- 广告图库：指纹列表（含命中的 gid）----
            if (pathname === '/api/ads/library' && method === 'GET') {
                const lib = new adfilter.AdLibrary(path.dirname(config.file));
                const items = Object.entries(lib.data.sha1 || {}).map(([sha1, rec]) => ({
                    sha1,
                    hits: rec.hits || 0,
                    pending: !!rec.pending,
                    gids: [...new Set((rec.pages || []).map(p => String(p).split(':')[0]))],
                    pages: (rec.pages || []).slice(-20),
                    lastSeen: rec.lastSeen || null
                })).sort((a, b) => {
                    // 按「最后一次命中时间」倒序（≈ 该本下载/清理完成的时间，最新 → 最旧）；
                    // 同一时间再按命中次数降序，保证顺序稳定可复现
                    const ta = a.lastSeen ? Date.parse(a.lastSeen) : 0;
                    const tb = b.lastSeen ? Date.parse(b.lastSeen) : 0;
                    if (tb !== ta) return tb - ta;
                    return b.hits - a.hits;
                });
                const phashItems = (lib.data.phash || []).map(rec => ({
                    phash: rec.h,
                    hits: rec.hits || 0,
                    gids: rec.gids || [],
                    lastSeen: rec.lastSeen || null
                })).sort((a, b) => {
                    const ta = a.lastSeen ? Date.parse(a.lastSeen) : 0;
                    const tb = b.lastSeen ? Date.parse(b.lastSeen) : 0;
                    if (tb !== ta) return tb - ta;
                    return b.hits - a.hits;
                });
                // ---- gid 聚合视图（按本子）：卡片 = 一个 gid + 其关联的全部指纹 ----
                // 超过保留天数（adFilterAdBackupDays，默认 14）的 gid 不再返回，并删除其本地广告图片
                // （data/ads/archive/<gid>/）；不删 AdLibrary 里的指纹记录（保留统计与 blocklist）。
                const dataDir = path.dirname(config.file);
                const cutoffDays = Number(config.get('adFilterAdBackupDays')) || 14;
                const cutoffMs = cutoffDays * 86400 * 1000;
                const nowMs = Date.now();
                const gidMap = new Map();
                for (const it of items) {
                    const ts = it.lastSeen ? Date.parse(it.lastSeen) : 0;
                    for (const g of (it.gids || [])) {
                        if (!g) continue;
                        let grp = gidMap.get(g);
                        if (!grp) { grp = { gid: g, lastSeenMs: ts, sha1s: [] }; gidMap.set(g, grp); }
                        if (ts > grp.lastSeenMs) grp.lastSeenMs = ts;
                        if (!grp.sha1s.includes(it.sha1)) grp.sha1s.push(it.sha1);
                    }
                }
                const gidGroups = [];
                for (const grp of gidMap.values()) {
                    const expired = grp.lastSeenMs > 0 && (nowMs - grp.lastSeenMs) > cutoffMs;
                    if (expired) {
                        try { fs.rmSync(adfilter.archiveDir(dataDir, grp.gid), { recursive: true, force: true }); } catch (e) { /* ignore */ }
                        continue;
                    }
                    gidGroups.push({
                        gid: grp.gid,
                        lastSeen: grp.lastSeenMs ? new Date(grp.lastSeenMs).toISOString() : null,
                        sha1s: grp.sha1s
                    });
                }
                gidGroups.sort((a, b) => {
                    const ta = a.lastSeen ? Date.parse(a.lastSeen) : 0;
                    const tb = b.lastSeen ? Date.parse(b.lastSeen) : 0;
                    if (tb !== ta) return tb - ta;
                    return b.sha1s.length - a.sha1s.length;
                });
                sendJson(res, 200, { ok: true, library: lib.summary(), items, phashItems, gidGroups });
                return;
            }
            if (pathname === '/api/ads/library/whitelist' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const lib = new adfilter.AdLibrary(path.dirname(config.file));
                if (body.gid && body.remove === true) lib.unwhitelistGid(String(body.gid));
                else if (body.gid) lib.whitelistGid(String(body.gid));
                if (body.sha1) lib.blockSha1(String(body.sha1));
                lib.save();
                sendJson(res, 200, { ok: true, library: lib.summary(), whitelistGids: lib.data.whitelistGids });
                return;
            }
            // ---- 广告图库：手动清空记录（图库列表清空；**指纹本身不清空**，仍参与后续识别判定）----
            if (pathname === '/api/ads/library/clear' && method === 'POST') {
                const lib = new adfilter.AdLibrary(path.dirname(config.file));
                let cleared = 0;
                for (const rec of Object.values(lib.data.sha1 || {})) {
                    if (!rec || typeof rec !== 'object') continue;
                    if ((Array.isArray(rec.pages) && rec.pages.length) || rec.lastSeen) cleared++;
                    rec.pages = [];          // 清掉「命中记录」（gid:page）→ gidGroups / 图库列表随之清空
                    rec.lastSeen = null;
                }
                lib.save();
                logger.info(`广告图库：已手动清空记录（${cleared} 个指纹的命中记录已清；指纹保留）`);
                sendJson(res, 200, { ok: true, cleared, library: lib.summary() });
                return;
            }
            // ---- 广告图库：「误判广告」持久化日志（data/ads/misjudge.jsonl）读取，供算法调优 ----
            if (pathname === '/api/ads/library/misjudge-log' && method === 'GET') {
                const limit = query && query.limit ? Number(query.limit) : 200;
                const items = adfilter.readMisjudgeLog(path.dirname(config.file), limit);
                sendJson(res, 200, { ok: true, count: items.length, items });
                return;
            }
            // ---- 广告图库：误判广告 → 屏蔽勾选的指纹 + 重新下载该本子（新上传后删 LRR 旧版）----
            // 新参数：{ gid, sha1s: [...] }（勾选视图，只屏蔽勾选的指纹）
            // 兼容旧参数：{ sha1 }（= 屏蔽该指纹 + 重下它命中的第一个 gid）
            if (pathname === '/api/ads/library/redownload' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const lib = new adfilter.AdLibrary(path.dirname(config.file));
                let gid = String(body.gid || '').trim();
                let sha1s = Array.isArray(body.sha1s)
                    ? body.sha1s.map(x => String(x).trim()).filter(Boolean)
                    : [];
                if (!gid && body.sha1) {
                    const s = String(body.sha1).trim();
                    const rec0 = (lib.data.sha1 || {})[s];
                    if (!rec0) { sendJson(res, 404, { ok: false, error: '图库中无此指纹' }); return; }
                    sha1s = [s];
                    gid = String((rec0.pages || [])[0] || '').split(':')[0] || '';
                    if (!gid) { sendJson(res, 400, { ok: false, error: '该图没有关联的本子 gid' }); return; }
                }
                if (!gid) { sendJson(res, 400, { ok: false, error: '缺少 gid' }); return; }
                if (!sha1s.length) { sendJson(res, 400, { ok: false, error: '缺少 sha1s（要屏蔽的指纹）' }); return; }

                // ① 屏蔽勾选的指纹（今后不再自动删除）；未勾选的保持原样
                const blocked = [];
                for (const s of sha1s) {
                    if (!(lib.data.sha1 || {})[s]) continue;
                    lib.blockSha1(s);
                    blocked.push(s);
                }
                if (!blocked.length) { sendJson(res, 400, { ok: false, error: '勾选的指纹都不在图库中' }); return; }
                lib.save();

                // 记录「误判广告」持久化日志（data/ads/misjudge.jsonl）：供后续调整 / 优化广告识别算法
                // 每条含本子 gid + 被屏蔽指纹的上下文（pages / hits / pending / firstGid / lastSeen）
                const misjudgeRec = {
                    at: nowIso(),
                    gid,
                    via: 'redownload',
                    sha1s: blocked.slice(),
                    items: blocked.map((s) => {
                        const rec = (lib.data.sha1 || {})[s] || {};
                        return {
                            sha1: s,
                            hits: rec.hits || 0,
                            pending: !!rec.pending,
                            firstGid: rec.firstGid || null,
                            lastSeen: rec.lastSeen || null,
                            pages: (rec.pages || []).slice(-50)
                        };
                    })
                };
                const misjudgeLogged = adfilter.appendMisjudgeLog(path.dirname(config.file), misjudgeRec);
                if (misjudgeLogged) logger.info(`[ads] 误判广告已写入日志 data/ads/misjudge.jsonl（gid=${gid}，${blocked.length} 张指纹）`);

                // ② 远端旧版收集：任务记忆里的 lrrUploaded.arcid + LANraragi 里按 source 标签搜到的同 gid 本子
                const lrrUrl = String(config.get('lrrUrl') || '').trim().replace(/\/+$/, '');
                const lrrHeaders = {};
                const lrrKey = String(config.get('lrrApiKey') || '').trim();
                if (lrrKey) lrrHeaders['Authorization'] = 'Bearer ' + Buffer.from(lrrKey, 'utf8').toString('base64');
                let lrrArchives = null;   // 懒加载一次：GET /api/archives 全列表
                const lrrArcsByGid = async (gid) => {
                    if (!lrrUrl) return [];
                    if (lrrArchives === null) {
                        try {
                            const r = await fetch(lrrUrl + '/api/archives', { headers: lrrHeaders, signal: AbortSignal.timeout(15000) });
                            const arr = r.ok ? await r.json().catch(() => []) : [];
                            lrrArchives = Array.isArray(arr) ? arr : [];
                        } catch (e) { lrrArchives = []; }
                    }
                    const needle = ('source:nhentai.net/g/' + gid).toLowerCase();
                    return lrrArchives
                        .filter(a => a && String(a.tags || '').toLowerCase().includes(needle))
                        .map(a => a.arcid).filter(Boolean);
                };

                // ② 重下该 gid：删旧记录 → 重新入队；远端旧版 arcid 收集（任务记忆 + LRR 按 source 搜）
                const olds = new Set();
                const existing = store.findByGid(gid)[0];
                const title = existing ? existing.title : gid;
                if (existing) {
                    if (existing.lrrUploaded && existing.lrrUploaded.arcid) olds.add(String(existing.lrrUploaded.arcid));
                    store.remove(existing.id);
                }
                const r = queue.enqueue([{ gid, title }]);
                let queued = 0;
                let targetTask = (r.added && r.added[0]) || null;
                if (targetTask) queued = 1;
                // skipped（该 gid 已在队列）：把 olds 补到现有排队任务上，避免漏删 LRR 旧版
                if (!targetTask) targetTask = store.findByGid(gid)[0] || null;
                for (const a of await lrrArcsByGid(gid)) olds.add(String(a));
                if (targetTask && olds.size) targetTask.lrrOldArcids = [...olds];
                store.persist();
                logger.info(`[ads] 误判广告重新下载：gid=${gid} 屏蔽 ${blocked.length} 张指纹 → ${queued ? '重新入队' : '已在队列（补 lrrOldArcids）'}`);
                sendJson(res, 200, { ok: true, gid, blocked, queued, skipped: queued ? 0 : 1, oldArcids: [...olds], misjudgeLogged });
                return;
            }
            // ---- 广告图库预览图：新增不含 "ads" 的短路径（避免被 uBlock 等广告拦截器按 URL 关键词拦截）----
            {
                const m = pathname.match(/^\/api\/al\/preview\/([a-f0-9]{8,64})$/i);
                if (m && method === 'GET') {
                    const file = findAdFile(m[1]);
                    if (!file) { sendJson(res, 404, { ok: false, error: '本地已无该广告图（可能超过保留期）' }); return; }
                    sendFile(res, file, { headers: { 'Cache-Control': 'no-store' } });
                    return;
                }
            }
            {
                const m = pathname.match(/^\/api\/ads\/library\/([a-f0-9]{8,64})\/preview$/i);
                if (m && method === 'GET') {
                    const file = findAdFile(m[1]);
                    if (!file) { sendJson(res, 404, { ok: false, error: '本地已无该广告图（可能超过保留期）' }); return; }
                    // no-store：避免浏览器把早期 404 缓存下来，导致后补的图片仍不显示
                    sendFile(res, file, { headers: { 'Cache-Control': 'no-store' } });
                    return;
                }
            }

            // ---- 广告图库：从已下载的 zip 重新提取广告页（补齐历史缺失的预览图/指纹）----
            if (pathname === '/api/ads/rescan' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const task = body.taskId
                    ? store.get(String(body.taskId))
                    : store.findByGid(String(body.gid || ''))[0];
                if (!task) { sendJson(res, 404, { ok: false, error: '任务不存在' }); return; }

                const dataDir = path.dirname(config.file);
                const dl = config.get('downloadDir');
                const dir = path.join(dl, task.folder || '');
                let workDir = dir;
                let tmpDir = null;
                try {
                    if (!fs.existsSync(dir)) {
                        const zipPath = path.join(dl, `${task.folder}.zip`);
                        if (!fs.existsSync(zipPath)) {
                            sendJson(res, 400, { ok: false, error: '原目录与 zip 都不存在（可能已被清理）' });
                            return;
                        }
                        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-rescan-'));
                        extractImagesFromZip(zipPath, tmpDir);
                        workDir = tmpDir;
                    }
                    const r = await adfilter.run({
                        dir: workDir,
                        task,
                        cfg: config,
                        dataDir,
                        logger,
                        mode: 'detect'          // 只提取/收录，不动已有文件
                    });
                    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
                    sendJson(res, 200, {
                        ok: true,
                        verdict: r.verdict,
                        candidate: r.candidate,
                        collected: (r.scan && r.scan.collected) || 0
                    });
                } catch (e) {
                    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e2) { /* ignore */ } }
                    sendJson(res, 500, { ok: false, error: e.message });
                }
                return;
            }

            // ---- 广告图库：从 nhentai 重新抓取被删掉的广告页（补齐预览图/指纹）----
            // 说明：本子 zip 是"删广告后"才压缩的，所以从 zip 重扫永远找不到广告页；
            //      这里按 task.adsScan 记录的页码 + media_id 直接从 CDN 重新下载那几页。
            if (pathname === '/api/ads/fetch-previews' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const bodyGid = String(body.gid || '').trim();
                const all = body.taskId
                    ? [store.get(String(body.taskId))].filter(Boolean)
                    : (bodyGid ? store.findByGid(bodyGid) : []);
                // 优先挑"有广告页记录"的那个任务（同一 gid 可能存在多条历史任务）
                const found = all.find(t => t.adsScan && (t.adsScan.candidate || []).length) || all[0] || null;
                const gid = bodyGid || (found ? String(found.gid) : '');
                if (!gid) { sendJson(res, 400, { ok: false, error: '缺少 gid' }); return; }
                // 任务记录可能已被「清空已下载」删除：此时仍可用最小 task 继续 ——
                // 页码来自图库记录的 gid:page，media_id 从源站 v2 接口补取
                const task = found || { id: null, gid, title: gid, meta: {} };
                const dataDir = path.dirname(config.file);

                // 页码来源：① 任务记录的广告页 ② 退回到图库记录里的 gid:page（旧任务没有 adsScan 时也能救）
                let pages = (task.adsScan && (task.adsScan.candidate || task.adsScan.removed)) || [];
                if (!pages.length) {
                    const libAll = new adfilter.AdLibrary(dataDir);
                    const set = new Set();
                    for (const rec of Object.values(libAll.data.sha1 || {})) {
                        for (const key of Array.isArray(rec.pages) ? rec.pages : []) {
                            const parts = String(key).split(':');
                            if (parts.length === 2 && String(parts[0]) === String(task.gid)) {
                                const pn = Number(parts[1]);
                                if (Number.isFinite(pn) && pn > 0) set.add(pn);
                            }
                        }
                    }
                    pages = [...set].sort((a, b) => a - b);
                }
                // media_id 来源：任务 meta → 退回调用源站接口补一次（服务端 v2 API 可用）
                let mediaId = task.meta && task.meta.mediaId;
                let metaErr = '';
                if (!mediaId) {
                    try {
                        const meta = await fetchGalleryMeta(task.gid, config, logger);
                        if (meta && meta.mediaId) {
                            mediaId = meta.mediaId;
                            task.meta = Object.assign({}, task.meta || {}, meta);
                            if (found) { found.meta = task.meta; store.persist(); }
                        }
                    } catch (e) {
                        metaErr = e.message;
                        if (logger) logger.warn(`[gid:${task.gid}] 回填预览时补取元数据失败: ${e.message}`);
                    }
                }

                if (!pages.length) {
                    // 诊断：库里有多少记录、命中该 gid 的有多少 —— 便于区分"没记录"与"gid 不匹配"
                    let total = 0;
                    let matched = 0;
                    try {
                        const libAll = new adfilter.AdLibrary(dataDir);
                        const recs = Object.values(libAll.data.sha1 || {});
                        total = recs.length;
                        for (const rec of recs) {
                            const keys = Array.isArray(rec.pages) ? rec.pages : [];
                            if (keys.some(k => String(k).split(':')[0] === String(gid))) matched++;
                        }
                    } catch (e) { /* ignore */ }
                    sendJson(res, 400, {
                        ok: false,
                        error: `该本子没有广告页记录（图库共 ${total} 条、命中 gid ${gid} 的 ${matched} 条；任务记录${found ? '存在但无广告页记录' : '已不存在'}）→ 需在 auto 模式下重新下载该本子`,
                        diagnostic: {
                            gid,
                            libraryRecords: total,
                            matchedRecords: matched,
                            hasTask: !!found,
                            hasAdsScan: !!(found && found.adsScan)
                        }
                    });
                    return;
                }
                if (!mediaId) {
                    sendJson(res, 400, {
                        ok: false,
                        error: `缺少 media_id 且无法补取${metaErr ? `（${metaErr}）` : ''}，无法构造图片地址`,
                        diagnostic: { gid, metaError: metaErr, hasTask: !!found, hasAdsScan: !!(found && found.adsScan) }
                    });
                    return;
                }

                const archDir = adfilter.archiveDir(dataDir, task.gid);
                try { fs.mkdirSync(archDir, { recursive: true }); } catch (e) { /* ignore */ }
                const extMap = task.meta.extMap || [];
                const hosts = (config.get('cdnBaseUrls') || ['https://i.nhentai.net'])
                    .filter(h => /^https?:\/\//i.test(String(h))).slice(0, 3);
                const lib = new adfilter.AdLibrary(dataDir);
                const fetched = [];
                const failed = [];
                const reasons = [];

                for (const n of pages.slice(0, 16)) {
                    // 后缀：先用 extMap 记录的，再回退 jpg/webp/png/gif（源站后缀表与实际文件偶尔不一致）
                    const exts = [];
                    const mapped = extMap[n - 1];
                    if (mapped) exts.push(mapped);
                    for (const e of ['jpg', 'webp', 'png', 'gif']) {
                        if (!exts.includes(e)) exts.push(e);
                    }

                    let buf = null;
                    let usedExt = exts[0] || 'jpg';
                    let lastErr = '';
                    for (const ext of exts) {
                        if (buf) break;
                        for (const host of hosts) {
                            try {
                                const r = await fetch(`${String(host).replace(/\/+$/, '')}/galleries/${mediaId}/${n}.${ext}`, {
                                    headers: { 'User-Agent': config.get('userAgent') || 'nh-download-server' },
                                    signal: AbortSignal.timeout(20000)
                                });
                                if (r.status === 200) {
                                    buf = Buffer.from(await r.arrayBuffer());
                                    usedExt = ext;
                                    break;
                                }
                                lastErr = `HTTP ${r.status} (.${ext})`;
                            } catch (e) {
                                lastErr = `${e.message} (.${ext})`;
                            }
                        }
                    }

                    if (!buf || buf.length < 128) {
                        failed.push(n);
                        reasons.push(`p${n}: ${lastErr || '内容过小'}`);
                        continue;
                    }
                    try {
                        const file = path.join(archDir, `${n}.${usedExt}`);
                        fs.writeFileSync(file, buf);
                        lib.addPending(adfilter.sha1File(file), task.gid, n);
                        fetched.push(n);
                    } catch (e) {
                        failed.push(n);
                        reasons.push(`p${n}: 写入失败 ${e.message}`);
                    }
                }
                if (fetched.length) lib.save();
                if (logger) logger.info(`[gid:${task.gid}] 广告预览回填: 成功 ${fetched.length} 页，失败 ${failed.length} 页${reasons.length ? '（' + reasons.slice(0, 3).join('；') + '）' : ''}`);
                sendJson(res, 200, { ok: true, fetched: fetched.length, pages: fetched, failed, reasons });
                return;
            }

            // ---- 广告清理任务：上传本地 zip（bare body）→ 扫描预览 ----
            if (pathname === '/api/ads/jobs' && method === 'POST') {
                const name = String(query.name || 'upload.zip');
                try {
                    const buf = await readRawBody(req);
                    if (!buf.length) { sendJson(res, 400, { ok: false, error: '请上传 zip 文件（请求体为二进制）' }); return; }
                    const meta = await adsJobs.create({ name, buf });
                    sendJson(res, 200, { ok: true, job: meta });
                } catch (e) {
                    sendJson(res, 400, { ok: false, error: e.message });
                }
                return;
            }
            if (pathname === '/api/ads/jobs' && method === 'GET') {
                sendJson(res, 200, { ok: true, jobs: adsJobs.list() });
                return;
            }
            {
                const m = pathname.match(/^\/api\/ads\/jobs\/([A-Za-z0-9-]+)(\/.*)?$/);
                if (m) {
                    const id = m[1];
                    const rest = m[2] || '';
                    const job = adsJobs.get(id);
                    if (!job) { sendJson(res, 404, { ok: false, error: '任务不存在或已过期' }); return; }

                    if (!rest && method === 'GET') { sendJson(res, 200, { ok: true, job }); return; }
                    if (!rest && method === 'DELETE') { adsJobs.remove(id); sendJson(res, 200, { ok: true }); return; }

                    if (rest === '/apply' && method === 'POST') {
                        const body = await readBody(req).catch(() => ({}));
                        try {
                            sendJson(res, 200, { ok: true, job: adsJobs.apply(id, body.pages) });
                        } catch (e) {
                            sendJson(res, 400, { ok: false, error: e.message });
                        }
                        return;
                    }
                    if (rest === '/download' && method === 'GET') {
                        const which = query.which === 'in' ? 'in' : 'out';
                        const file = adsJobs.filePath(id, which);
                        if (!file) {
                            sendJson(res, 404, {
                                ok: false,
                                error: which === 'out' ? '尚未生成干净压缩包（请先应用勾选）' : '原文件不存在'
                            });
                            return;
                        }
                        const base = String(job.name || 'book.zip').replace(/\.zip$/i, '');
                        sendFile(res, file, { download: which === 'out' ? `${base}_clean.zip` : job.name });
                        return;
                    }
                    const pm = rest.match(/^\/page\/(\d+)$/);
                    if (pm && method === 'GET') {
                        const file = adsJobs.pagePath(id, Number(pm[1]));
                        if (!file) { sendJson(res, 404, { ok: false, error: '页面不存在' }); return; }
                        sendFile(res, file);
                        return;
                    }
                    sendJson(res, 404, { ok: false, error: '未知接口' });
                    return;
                }
            }

            // ---- 广告页：对已完成任务重扫（dry-run 预览，不改动任何文件）----
            if (pathname === '/api/ads/scan' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const task = body.taskId
                    ? store.get(String(body.taskId))
                    : store.findByGid(String(body.gid || ''))[0];
                if (!task) { sendJson(res, 404, { ok: false, error: '任务不存在' }); return; }
                const dir = path.join(config.get('downloadDir'), task.folder || '');
                if (!fs.existsSync(dir)) {
                    sendJson(res, 400, { ok: false, error: `目录不存在（可能已压缩后删除原文件夹）: ${task.folder}` });
                    return;
                }
                try {
                    const r = await adfilter.run({
                        dir,
                        task,
                        cfg: config,
                        dataDir: path.dirname(config.file),
                        logger,
                        mode: 'detect'
                    });
                    sendJson(res, 200, { ok: true, verdict: r.verdict, candidate: r.candidate, scan: r.scan });
                } catch (e) {
                    sendJson(res, 500, { ok: false, error: e.message });
                }
                return;
            }

            // ---- 广告页：回滚（恢复 _ads/ 文件 → 重新压缩 → 可选 LRR 删旧版+重传）----
            if (pathname === '/api/ads/rollback' && method === 'POST') {
                const body = await readBody(req).catch(() => ({}));
                const task = body.taskId
                    ? store.get(String(body.taskId))
                    : store.findByGid(String(body.gid || ''))[0];
                if (!task) { sendJson(res, 404, { ok: false, error: '任务不存在' }); return; }

                const actions = Array.isArray(body.actions) && body.actions.length
                    ? body.actions.map(String)
                    : ['restore', 'rezip', 'lrrReplace'];
                const dir = path.join(config.get('downloadDir'), task.folder || '');
                const result = { actions, restored: [], failed: [], rezip: null, lrr: null };

                try {
                    if (actions.includes('redownload')) {
                        // 整本重新下载：先删任务记录，再重新入队（否则会被「已存在」跳过）
                        const gid = String(task.gid);
                        const title = task.title;
                        // LRR 旧版清理：重下后的 zip 内容不同 → 上传会得到新 arcid，旧版必须删掉否则同一本两份。
                        // 把旧 arcid 传给新任务，由 downloader 在「新上传成功后」再删除（删失败不影响任务）。
                        const oldArcid = (task.lrrUploaded && task.lrrUploaded.arcid) || null;
                        store.remove(task.id);
                        const r = queue.enqueue([{ gid, title }]);
                        if (oldArcid && r.added && r.added[0]) r.added[0].lrrOldArcid = String(oldArcid);
                        result.redownload = { added: r.added.length, skipped: r.skipped, oldArcid: oldArcid || null };
                        store.persist();
                        sendJson(res, 200, Object.assign({ ok: true }, result));
                        return;
                    }

                    if (actions.includes('restore')) {
                        const dataDir = path.dirname(config.file);
                        let restored = [];
                        let failed = [];

                        if (fs.existsSync(dir)) {
                            const r = adfilter.restoreFromAds(dir);
                            restored = r.restored;
                            failed = r.failed;
                        } else {
                            // 目录已在压缩后被删除：按需从 zip 解包重建，再从归档（data/ads/archive/<gid>）恢复广告页
                            const zipPath = path.join(config.get('downloadDir'), `${task.folder}.zip`);
                            if (fs.existsSync(zipPath)) {
                                fs.mkdirSync(dir, { recursive: true });
                                try { extractImagesFromZip(zipPath, dir); } catch (e) { /* ignore */ }
                            }
                            const r = adfilter.restoreFromArchive(dir, task.gid, dataDir);
                            restored = r.restored;
                            failed = r.failed;
                        }

                        result.restored = restored;
                        result.failed = failed;
                        if (restored.length) {
                            delete task.adsRemoved;
                            task.adsRollback = { at: nowIso(), actions, restored: restored.length };
                            if (task.adsScan) task.adsScan.rolledBackAt = nowIso();
                            task.zipError = null;
                        }
                        // 学习：这本以后不再自动处理，避免每次重跑都误删
                        try { new adfilter.AdLibrary(dataDir).whitelistGid(task.gid); } catch (e) { /* ignore */ }
                    }

                    if (actions.includes('rezip')) {
                        if (!fs.existsSync(dir)) {
                            sendJson(res, 400, { ok: false, error: `原目录不存在，无法重新压缩: ${task.folder}` });
                            return;
                        }
                        const zipName = `${task.folder}.zip`;
                        const zipPath = path.join(config.get('downloadDir'), zipName);
                        try { if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true }); } catch (e) { /* ignore */ }
                        const r = createZipFromDir(dir, zipPath);
                        task.zipFile = zipName;
                        task.zipBytes = r.bytes;
                        result.rezip = { zip: zipName, bytes: r.bytes, entries: r.entries };
                    }

                    if (actions.includes('lrrReplace') && String(config.get('lrrUrl') || '').trim()) {
                        const base = String(config.get('lrrUrl')).trim().replace(/\/+$/, '');
                        const headers = {};
                        const apiKey = String(config.get('lrrApiKey') || '').trim();
                        if (apiKey) headers['Authorization'] = 'Bearer ' + Buffer.from(apiKey, 'utf8').toString('base64');

                        const oldArcid = task.lrrUploaded && task.lrrUploaded.arcid;
                        const inheritOn = config.get('lrrInheritMeta') !== false;
                        // ① 删旧档前先抓旧档元数据（tags 含 favorite、所属分类）→ 新档上传后回写，收藏/分类不丢
                        const oldMeta = (oldArcid && inheritOn)
                            ? await fetchLrrArchiveMeta(base, headers, oldArcid, logger)
                            : null;

                        // ② 先用现有 zip 上传新档（上传在前：上传失败时旧档仍完整、不删）
                        const zipPath = path.join(config.get('downloadDir'), task.zipFile || `${task.folder}.zip`);
                        let uploaded = null;
                        if (fs.existsSync(zipPath)) {
                            const r = await uploadToLanraragi(zipPath, task, config, logger);
                            uploaded = { arcid: (r && (r.arcid || r.id)) || null };
                            task.lrrUploaded = { arcid: uploaded.arcid, at: nowIso() };
                        }

                        // ③ 元数据继承到新档（tags = 旧 ∪ source、title/summary、回加分类；尽力而为，失败不影响主流程）
                        if (uploaded && uploaded.arcid && oldMeta && uploaded.arcid !== oldArcid) {
                            const inh = await restoreLrrArchiveMeta(base, headers, uploaded.arcid, [oldMeta],
                                `source:nhentai.net/g/${task.gid}`, logger);
                            result.lrrMetaInherited = inh;
                            task.lrrMetaInherited = { tags: inh.tags, title: inh.title, categoriesAdded: inh.categoriesAdded, errors: inh.errors };
                        }

                        // ④ 新档已就绪后才删旧档（继承已完成；无新档 / 同 arcid 则保留旧档不删）
                        let deleted = null;
                        if (oldArcid && uploaded && uploaded.arcid && uploaded.arcid !== oldArcid) {
                            try {
                                // 官方端点：DELETE /api/archives/{id}（复数，operationId=deleteArchive）
                                const dr = await fetch(`${base}/api/archives/${encodeURIComponent(oldArcid)}`, {
                                    method: 'DELETE',
                                    headers,
                                    signal: AbortSignal.timeout(15000)
                                });
                                deleted = { arcid: oldArcid, status: dr.status, ok: dr.ok };
                                if (dr.ok) logger.info(`已删除 LANraragi 旧版本 (arcid: ${oldArcid})`);
                                else logger.warn(`⚠ 删除 LANraragi 旧版本失败 (arcid: ${oldArcid}, HTTP ${dr.status})`);
                            } catch (e) {
                                deleted = { arcid: oldArcid, error: e.message };
                                logger.warn(`⚠ 删除 LANraragi 旧版本异常: ${e.message}`);
                            }
                        } else if (oldArcid) {
                            logger.warn(`⚠ 未上传新档（zip 不存在或上传失败）→ 保留 LANraragi 旧版本 (arcid: ${oldArcid}) 不删`);
                        }
                        result.lrr = { deleted, uploaded };
                    }

                    store.persist();
                    sendJson(res, 200, Object.assign({ ok: true }, result));
                } catch (e) {
                    store.persist();
                    sendJson(res, 500, { ok: false, error: e.message, partial: result });
                }
                return;
            }

            // ---- Cookie 同步（油猴脚本自动上传浏览器 Cookie，解除 Cloudflare 403）----
            if (pathname === '/api/cookie' && method === 'POST') {
                const body = await readBody(req);
                const cookie = String(body.cookie || '').trim();
                if (!cookie) {
                    sendJson(res, 400, { ok: false, error: 'cookie 为空' });
                    return;
                }
                if (cookie.length > 8192) {
                    sendJson(res, 400, { ok: false, error: 'cookie 过长' });
                    return;
                }
                const r = config.update({ nhCookie: cookie });
                if (!r.ok) { sendJson(res, 400, { ok: false, error: r.errors.join('；') }); return; }
                logger.info('浏览器 Cookie 已同步（将用于元数据/图片请求；内容不记录日志）');
                sendJson(res, 200, { ok: true });
                return;
            }

            // ---- 队列：清空已下载（仅移除任务记录，磁盘文件保留）----
            if (pathname === '/api/queue/clear-completed' && method === 'POST') {
                let removed = 0;
                for (const t of store.list({ status: 'completed' })) {
                    if (store.remove(t.id)) removed++;
                }
                logger.info(`已清空 ${removed} 条已下载任务记录（磁盘文件保留）`);
                sendJson(res, 200, { ok: true, removed, counts: store.counts() });
                return;
            }

            // ---- 历史下载记录 ----
            if (pathname === '/api/history' && method === 'GET') {
                sendJson(res, 200, { ok: true, ...historyData() });
                return;
            }
            if (pathname === '/api/history/export' && method === 'GET') {
                const body = JSON.stringify(historyData().gids);
                const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Disposition': `attachment; filename="nh_downloaded_history_${dateStr}.json"`,
                    'Content-Length': Buffer.byteLength(body),
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
                    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS'
                });
                res.end(body);
                return;
            }
            if (pathname === '/api/history/import' && method === 'POST') {
                const body = await readBody(req);
                // 兼容：纯数组 / {gids:[...]} / 油猴备份格式
                const gids = Array.isArray(body) ? body
                    : (Array.isArray(body.gids) ? body.gids : null);
                if (!gids) {
                    sendJson(res, 400, { ok: false, error: '需要 JSON 数组 ["gid",...] 或 {"gids":[...]}' });
                    return;
                }
                const before = new Set(state.get().downloadedGids);
                const merged = state.merge({ downloadedGids: gids.map(String) });
                const added = merged.downloadedGids.filter(g => !before.has(g)).length;
                logger.info(`历史记录导入：新增 ${added} 条，当前共 ${merged.downloadedGids.length} 条`);
                sendJson(res, 200, { ok: true, added, total: merged.downloadedGids.length });
                return;
            }

            // ---- 前端轻量同步（高频轮询专用：不含 pages 明细，体积小）----
            if (pathname === '/api/sync' && method === 'GET') {
                const s = state.get();
                const set = new Set(s.downloadedGids);
                const active = new Set();      // 排队中/下载中的任务
                const terminal = new Set();    // 失败/取消/部分失败的终态任务（黄标应消失）
                const failed = [];
                const needMeta = [];           // 缺元数据的任务 gid（浏览器在详情页时自动补挂）
                const recentDone = [];
                const now = Date.now();
                for (const t of store.list()) {
                    const gid = String(t.gid);
                    if (!(t.meta && t.meta.mediaId) && t.status !== 'completed') {
                        if (t.status === 'queued' || t.status === 'downloading' || t.status === 'failed' || t.status === 'completed_with_errors') {
                            needMeta.push(gid);
                        }
                    }
                    if (t.status === 'completed') {
                        set.add(gid);
                        const ft = t.finishedAt ? new Date(t.finishedAt).getTime() : 0;
                        if (ft && now - ft < 24 * 3600 * 1000) {
                            recentDone.push({ gid, title: t.title, finishedAt: t.finishedAt });
                        }
                    } else if (t.status === 'queued' || t.status === 'downloading' || t.status === 'finalizing') {
                        active.add(gid);
                    } else {
                        terminal.add(gid);
                        if (t.status === 'failed' || t.status === 'completed_with_errors') {
                            failed.push({ gid, title: t.title, error: t.error });
                        }
                    }
                }
                // 「下载中」权威对账：(云端标记 ∪ 活动任务) − 已下载 − 终态任务。
                // 云端标记（浏览器推送后打的黄标）不再被丢弃；无任务的标记按推送时间 24h 过期
                // （覆盖任务被删除/清空后的残留），对账结果写回 state.json 作为唯一事实源。
                const downloading = new Set();
                for (const gid of [...s.downloadingGids, ...active]) {
                    if (set.has(gid) || terminal.has(gid)) continue;
                    if (active.has(gid)) { downloading.add(gid); continue; }
                    const ts = Number(s.pushedGids[gid]) || 0;
                    if (ts && now - ts < 24 * 3600 * 1000) downloading.add(gid);
                }
                state.setDownloading([...downloading]);
                sendJson(res, 200, {
                    ok: true,
                    downloadedGids: [...set],
                    downloadingGids: [...downloading],
                    failed,
                    needMeta,
                    recentDone
                });
                return;
            }

            // ---- 前端状态云端持久化（nh_qb_* 字段主存储）----
            if (pathname === '/api/state' && method === 'GET') {
                const s = state.get();
                // 已下载清单 = 云端状态 ∪ 服务端已完成任务
                const set = new Set(s.downloadedGids);
                for (const t of store.list({ status: 'completed' })) set.add(String(t.gid));
                s.downloadedGids = [...set];
                sendJson(res, 200, { ok: true, state: s });
                return;
            }
            if (pathname === '/api/state' && method === 'PUT') {
                const body = await readBody(req);
                const merged = state.merge(body.state || body);
                sendJson(res, 200, { ok: true, state: merged });
                return;
            }

            // ---- 设置 ----
            if (pathname === '/api/settings' && method === 'GET') {
                sendJson(res, 200, { ok: true, settings: config.all(), sharpAvailable: downloader.converter._load() });
                return;
            }
            if (pathname === '/api/settings' && method === 'PUT') {
                const body = await readBody(req);
                const r = config.update(body.settings || body);
                if (!r.ok) { sendJson(res, 400, { ok: false, error: r.errors.join('；') }); return; }
                logger.info('设置已更新');
                sendJson(res, 200, { ok: true, settings: r.data });
                return;
            }

            // ---- API 密钥管理 ----
            if (pathname === '/api/keys' && method === 'GET') {
                sendJson(res, 200, { ok: true, keys: keys.list() });
                return;
            }
            if (pathname === '/api/keys' && method === 'POST') {
                const body = await readBody(req);
                const created = keys.create(body.name || '新密钥');
                logger.info(`已生成新 API Key: ${created.record.name} (${created.record.prefix}…)`);
                sendJson(res, 200, { ok: true, key: created.record, rawKey: created.raw });
                return;
            }
            const keyMatch = pathname.match(/^\/api\/keys\/([^/]+)$/);
            if (keyMatch && method === 'DELETE') {
                const r = keys.revoke(keyMatch[1]);
                if (r.ok) logger.warn('已吊销一枚 API Key');
                sendJson(res, r.ok ? 200 : 400, r);
                return;
            }

            // ---- 日志 ----
            if (pathname === '/api/logs' && method === 'GET') {
                sendJson(res, 200, { ok: true, logs: logger.since(query.since), latest: logger.seq });
                return;
            }

            // 方法不匹配时返回标准 405：避免浏览器直接 GET 到 POST-only 接口时被误判为"接口不存在"
            const POST_ONLY_PATHS = [
                '/api/ads/scan',
                '/api/ads/rollback',
                '/api/ads/rescan',
                '/api/ads/fetch-previews',
                '/api/ads/library/whitelist',
                '/api/ads/library/clear',
                '/api/ads/library/redownload'
            ];
            if (POST_ONLY_PATHS.includes(pathname) && method !== 'POST') {
                sendJson(res, 405, { ok: false, error: `该接口仅支持 POST（收到 ${method}）` });
                return;
            }

            sendJson(res, 404, { ok: false, error: '接口不存在' });
        } catch (e) {
            if (e.message === 'JSON 解析失败' || e.message === '请求体过大') {
                sendJson(res, 400, { ok: false, error: e.message });
                return;
            }
            logger.error(`API 处理异常: ${e.message}`);
            sendJson(res, 500, { ok: false, error: e.message });
        }
    };
}

module.exports = { createHandler, VERSION };

