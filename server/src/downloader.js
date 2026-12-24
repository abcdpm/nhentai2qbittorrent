'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sleep, parseRetryAfter, formatBytes, nowIso, galleryFolderName, isBadTitle } = require('./util');
const { fetchGalleryMeta } = require('./nhentai');
const { createZipFromDir, readZipEntries } = require('./zip');
const adfilter = require('./adfilter');

/**************************************************************************
 * 文件头魔数校验 —— “下载完整”的核心判定：非空 + 格式文件头匹配
 **************************************************************************/
const MAGIC = {
    jpg: buf => buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF,
    png: buf => buf.length > 7 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47,
    gif: buf => buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38,
    webp: buf => buf.length > 15 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP'
};

/** 识别图片真实格式（jpg/png/gif/webp/avif/bmp/tiff），无法识别返回 null */
function detectImageFormat(buf) {
    if (!buf || buf.length < 8) return null;
    if (MAGIC.jpg(buf)) return 'jpg';
    if (MAGIC.png(buf)) return 'png';
    if (MAGIC.gif(buf)) return 'gif';
    if (MAGIC.webp(buf)) return 'webp';
    if (buf.length > 12 && buf.slice(4, 8).toString('latin1') === 'ftyp') return 'avif';   // AVIF/HEIF
    if (buf[0] === 0x42 && buf[1] === 0x4D) return 'bmp';
    const head4 = buf.slice(0, 4).toString('hex');
    if (head4 === '49492a00' || head4 === '4d4d002a') return 'tiff';
    return null;
}

function sniffMagic(buf, ext) {
    const detected = detectImageFormat(buf);
    if (detected) return detected === String(ext || '').toLowerCase();
    const fn = MAGIC[String(ext || '').toLowerCase()];
    return fn ? false : buf.length > 0;
}

function extOfFile(name) {
    const m = String(name).match(/\.([a-z0-9]+)$/i);
    return m ? m[1].toLowerCase() : '';
}

/** 生成测试用伪图片字节（含合法文件头，供 mock 与单测使用） */
function magicBlob(ext, payload) {
    switch (String(ext).toLowerCase()) {
        case 'jpg': return Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from(payload || 'jfif-test-data')]);
        case 'png': return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from(payload || 'png-test-data')]);
        case 'gif': return Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from(payload || 'gif-test-data')]);
        case 'webp': return Buffer.concat([
            Buffer.from('RIFF', 'latin1'), Buffer.from([0x20, 0, 0, 0]), Buffer.from('WEBP', 'latin1'), Buffer.from(payload || 'webp-test-data')
        ]);
        default: return Buffer.from(payload || 'bin');
    }
}

/** WebP 转换器：sharp 为可选依赖，未安装时自动降级为“保留原格式” */
class WebpConverter {
    constructor(config, logger) {
        this.config = config;
        this.logger = logger;
        this.sharp = null;
        this.checked = false;
        this.available = false;
    }

    _load() {
        if (this.checked) return this.available;
        this.checked = true;
        try {
            // eslint-disable-next-line global-require
            this.sharp = require('sharp');
            this.available = true;
            if (this.logger) this.logger.info('sharp 已加载：WebP 统一转换可用（gif -> 动态 WebP）');
        } catch (e) {
            this.available = false;
            if (this.logger) {
                this.logger.warn('未检测到 sharp（可选依赖），WebP 转换已禁用，图片保留原始格式。' +
                    '如需转换请在 server 目录执行: npm install sharp');
            }
        }
        return this.available;
    }

    /**
     * 将图片转换为 WebP：jpg/png -> webp；gif -> 动态 webp（保留动画）。
     * 返回转换后文件名；转换失败或未启用时返回 null（调用方保留原文件）。
     */
    async convert(filePath) {
        if (!this.config.get('convertToWebp')) return null;
        const ext = extOfFile(filePath);
        if (ext === 'webp') return path.basename(filePath);
        if (!this._load()) return null;
        const outPath = filePath.replace(/\.[a-z0-9]+$/i, '.webp');
        const isGif = ext === 'gif';
        try {
            const img = this.sharp(filePath, isGif ? { animated: true } : {});
            const opts = Object.assign({ quality: this.config.get('webpQuality') }, isGif ? { animated: true } : {});
            await img.webp(opts).toFile(outPath);
            if (!this.config.get('keepOriginal')) {
                try { fs.unlinkSync(filePath); } catch (e) { /* ignore */ }
            }
            return path.basename(outPath);
        } catch (e) {
            if (this.logger) this.logger.warn(`WebP 转换失败，保留原格式 ${path.basename(filePath)}: ${e.message}`);
            try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch (e2) { /* ignore */ }
            return null;
        }
    }
}

/**************************************************************************
 * LANraragi 上传节流：全局串行 + 最小间隔
 *
 * 批量下载时多个任务可能在几秒内先后压缩完成，若一起上传：
 *   1) LRR 同时处理多个大 zip（解压 + 建索引 + 打标签）容易超时/500；
 *   2) 紧跟其后的 LRR 元数据插件任务会和自己抢同一出口 IP 的限流配额。
 * 因此所有上传都走这条串行闸门：
 *   - 同一时刻只有一个上传在进行；
 *   - 相邻两次上传的开始时间至少间隔 lrrUploadIntervalMs（以上一次“结束”时间为基准，更保守）。
 **************************************************************************/
const lrrGate = { chain: Promise.resolve(), lastFinishedAt: 0 };

/** 读取上传间隔（毫秒）：非法/负数回落到 3000；0 = 不限速 */
function lrrUploadIntervalMs(cfg) {
    const v = Number(cfg.get('lrrUploadIntervalMs'));
    if (!Number.isFinite(v) || v < 0) return 3000;
    return v;
}

/** 串行 + 最小间隔执行一次 LRR 操作（fn 的异常原样抛给调用方） */
function withLrrThrottle(cfg, logger, label, fn) {
    const gap = lrrUploadIntervalMs(cfg);
    const run = async () => {
        if (gap > 0 && lrrGate.lastFinishedAt) {
            const wait = lrrGate.lastFinishedAt + gap - Date.now();
            if (wait > 0) {
                if (logger) logger.info(`${label} 节流：等待 ${(Math.ceil(wait / 100) / 10)}s（上传间隔 ${gap}ms）`);
                await sleep(wait);
            }
        }
        try {
            return await fn();
        } finally {
            lrrGate.lastFinishedAt = Date.now();
        }
    };
    // 挂到链尾：失败也不能中断后续上传的排队
    const p = lrrGate.chain.then(run, run);
    lrrGate.chain = p.then(() => {}, () => {});
    return p;
}

/**
 * 上传 zip 到 LANraragi（PUT /api/archives/upload）。
 * 附带 title / tags(source:…) / SHA1 校验；失败抛错，由调用方决定是否影响任务。
 * 注意：实际 HTTP 请求经 withLrrThrottle 串行 + 限速，批量场景不会连传打爆 LRR。
 */
async function uploadToLanraragi(zipPath, task, cfg, logger) {
    const base = String(cfg.get('lrrUrl') || '').trim().replace(/\/+$/, '');
    if (!base) return null;
    return withLrrThrottle(cfg, logger, `[gid:${task.gid}] LANraragi 上传`, () =>
        doUploadToLanraragi(base, zipPath, task, cfg, logger));
}

async function doUploadToLanraragi(base, zipPath, task, cfg, logger) {
    const log = (m) => { if (logger) logger.info(`[gid:${task.gid}] ${m}`); };

    const buf = fs.readFileSync(zipPath);
    const form = new FormData();
    form.append('file', new Blob([buf], { type: 'application/zip' }), path.basename(zipPath));
    form.append('title', task.title || task.folder);
    form.append('tags', `source:nhentai.net/g/${task.gid}`);
    const cat = String(cfg.get('lrrCategory') || '').trim();
    if (cat) form.append('category_id', cat);
    form.append('file_checksum', crypto.createHash('sha1').update(buf).digest('hex'));

    const headers = {};
    const apiKey = String(cfg.get('lrrApiKey') || '').trim();
    if (apiKey) headers['Authorization'] = 'Bearer ' + Buffer.from(apiKey, 'utf8').toString('base64');

    log(`正在上传 LANraragi: ${path.basename(zipPath)} (${formatBytes(buf.length)})…`);
    const res = await fetch(base + '/api/archives/upload', {
        method: 'PUT',
        headers,
        body: form,
        signal: AbortSignal.timeout(180000)
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* 非 JSON 响应 */ }
    const arcid = json && (json.arcid || json.id);
    log(`已上传 LANraragi${arcid ? ` (arcid: ${arcid})` : ''}`);
    return json || {};
}

/**************************************************************************
 * LANraragi 元数据继承：换版本（重下 / 误判广告重下 / lrrReplace）时不丢收藏与分类
 *
 * LRR 的 delete_archive($id) 会 $redis->del($id) —— 该档全部 tags（含 favorite:true 这类收藏标记）
 * 以及它与 Categories 的关联都会被清掉；而新上传的档 id = 内容 SHA1（必然不同）不会自动继承。
 * 所以：删旧档前先 GET 旧档 metadata + categories，新档上传成功后回写（tags = 旧 ∪ 新）、
 * 把新档加回旧档所在分类，最后才 DELETE 旧档。
 * 全部"尽力而为"：任一请求失败只记 errors[] / 日志，绝不影响上传与删除主流程。
 **************************************************************************/
const LRR_META_TIMEOUT_MS = 8000;

/** 逗号分隔 tags → 去重数组 */
function parseLrrTags(s) {
    const out = [];
    for (const part of String(s || '').split(',')) {
        const t = part.trim();
        if (t && !out.includes(t)) out.push(t);
    }
    return out;
}

/** 读取 LRR 旧档元数据（title/tags/summary + 所属分类）；失败/旧版无此端点 → null（不抛） */
async function fetchLrrArchiveMeta(base, headers, arcid, logger) {
    if (!base || !arcid) return null;
    const root = String(base).replace(/\/+$/, '');
    const id = encodeURIComponent(String(arcid));
    const getJson = async (u) => {
        try {
            const r = await fetch(u, { headers, signal: AbortSignal.timeout(LRR_META_TIMEOUT_MS) });
            if (!r.ok) return null;
            return await r.json();
        } catch (e) { return null; }
    };
    const meta = await getJson(`${root}/api/archives/${id}/metadata`);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    const catsRaw = await getJson(`${root}/api/archives/${id}/categories`);
    const categories = (catsRaw && Array.isArray(catsRaw.categories) ? catsRaw.categories : [])
        .filter(c => c && c.id)
        .map(c => ({ id: String(c.id), name: String(c.name || ''), search: c.search || null }));
    const tagsStr = typeof meta.tags === 'string' ? meta.tags : (Array.isArray(meta.tags) ? meta.tags.join(',') : '');
    if (logger) {
        logger.info(`[lrr] 已抓取旧档元数据 (arcid: ${String(arcid).slice(0, 10)}…)：tags ${parseLrrTags(tagsStr).length} 个、分类 ${categories.length} 个`);
    }
    return {
        arcid: String(arcid),
        title: typeof meta.title === 'string' ? meta.title : '',
        tags: tagsStr,
        summary: typeof meta.summary === 'string' ? meta.summary : '',
        categories
    };
}

/** 把旧档元数据回写到新档（tags 合并 + title/summary + 回加分类）；返回执行摘要，不抛错 */
async function restoreLrrArchiveMeta(base, headers, newArcid, oldMetas, extraTags, logger) {
    const root = String(base || '').replace(/\/+$/, '');
    const id = encodeURIComponent(String(newArcid || ''));
    const res = { ok: false, tags: '', title: '', categoriesAdded: [], categoriesSkipped: [], errors: [] };
    if (!root || !newArcid) return res;
    const metas = (Array.isArray(oldMetas) ? oldMetas : [oldMetas]).filter(Boolean);
    if (!metas.length) return res;

    // 合并（一般只有 1 个旧档）：tags 并集 + 第一个非空 title/summary + 分类并集
    const tagList = [];
    let title = '';
    let summary = '';
    const cats = new Map();
    for (const m of metas) {
        for (const t of parseLrrTags(m.tags)) if (!tagList.includes(t)) tagList.push(t);
        if (!title && m.title) title = m.title;
        if (!summary && m.summary) summary = m.summary;
        for (const c of (m.categories || [])) if (c && c.id && !cats.has(c.id)) cats.set(c.id, c);
    }
    for (const t of parseLrrTags(extraTags)) if (!tagList.includes(t)) tagList.push(t);
    res.tags = tagList.join(',');
    res.title = title;

    // ① 回写 metadata（PUT /api/archives/{id}/metadata 是覆盖式 → 必须传合并后的 tags）
    if (res.tags || title || summary) {
        const sendMeta = async (url, form) => fetch(url, {
            method: 'PUT',
            headers: Object.assign({}, headers, { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }),
            body: form.toString(),
            signal: AbortSignal.timeout(LRR_META_TIMEOUT_MS)
        });
        try {
            const form = new URLSearchParams();
            if (title) form.set('title', title);
            if (res.tags) form.set('tags', res.tags);
            if (summary) form.set('summary', summary);
            const r = await sendMeta(`${root}/api/archives/${id}/metadata`, form);
            if (r.ok) res.ok = true;
            else if ((r.status === 404 || r.status === 405) && res.tags) {
                // 旧版 LRR 没有 /metadata PUT → 退回旧端点 PUT /api/archives/{id}/tags?mode=add
                const r2 = await sendMeta(`${root}/api/archives/${id}/tags?mode=add`, new URLSearchParams({ tags: res.tags }));
                if (r2.ok) res.ok = true;
                else res.errors.push(`tags(add) HTTP ${r2.status}`);
            } else {
                res.errors.push(`metadata HTTP ${r.status}`);
            }
        } catch (e) { res.errors.push(`metadata ${e.message}`); }
    }

    // ② 回加分类（动态搜索分类 search≠"" 不接受手工加档 → 跳过）
    for (const c of cats.values()) {
        if (c.search) { res.categoriesSkipped.push(c.id); continue; }
        try {
            const r = await fetch(`${root}/api/categories/${encodeURIComponent(c.id)}/${id}`, {
                method: 'PUT', headers, signal: AbortSignal.timeout(LRR_META_TIMEOUT_MS)
            });
            if (r.ok) res.categoriesAdded.push(c.id);
            else res.errors.push(`category ${c.id} HTTP ${r.status}`);
        } catch (e) { res.errors.push(`category ${c.id} ${e.message}`); }
    }

    if (logger) {
        logger.info(`[lrr] 元数据继承 → ${String(newArcid).slice(0, 10)}…：tags ${tagList.length} 个${title ? ' + title' : ''}`
            + `，分类回加 ${res.categoriesAdded.length} 个`
            + `${res.categoriesSkipped.length ? `（跳过动态分类 ${res.categoriesSkipped.length}）` : ''}`
            + `${res.errors.length ? `，失败 ${res.errors.length} 项: ${res.errors.join('; ')}` : ''}`);
    }
    return res;
}

/**
 * 删除文件夹（SMB/FUSE 占用场景下重试 3 次），返回是否成功
 */
async function removeDirWithRetry(dir) {
    for (let i = 1; i <= 3; i++) {
        try {
            fs.rmSync(dir, { recursive: true, force: true });
            return true;
        } catch (e) {
            if (i >= 3) return false;
            await sleep(1000 * i);   // .fuse_hidden* 被 SMB 占用时稍候会自动释放
        }
    }
    return false;
}

/**
 * 删除单个文件（SMB/FUSE 占用场景下重试 3 次），返回是否成功
 */
async function removeFileWithRetry(file) {
    for (let i = 1; i <= 3; i++) {
        try {
            fs.rmSync(file, { force: true });
            return true;
        } catch (e) {
            if (i >= 3) return false;
            await sleep(1000 * i);   // SMB 占用时稍候会自动释放
        }
    }
    return false;
}

/**************************************************************************
 * 下载引擎：多 CDN 轮询 + 超时重传 + 完整性校验 + 间隔控制 + WebP 统一
 **************************************************************************/
class Downloader {
    constructor(config, logger, janitor) {
        this.config = config;
        this.logger = logger;
        this.janitor = janitor || null;
        this.converter = new WebpConverter(config, logger);
        this._gateNext = 0;
    }

    /** 请求节流闸门：保证相邻图片请求的起始间隔 >= requestIntervalMs */
    async _gate() {
        const interval = this.config.get('requestIntervalMs') || 0;
        if (interval <= 0) return;
        const now = Date.now();
        const wait = this._gateNext - now;
        this._gateNext = Math.max(now, this._gateNext) + interval;
        if (wait > 0) await sleep(wait);
    }

    /** CDN 轮询节点列表：优先封面所在节点，其后是配置的 cdnBaseUrls */
    _hostList(meta) {
        const hosts = [];
        if (this.config.get('preferCoverHost') && meta.coverHost) hosts.push(meta.coverHost.replace(/\/+$/, ''));
        for (const b of this.config.get('cdnBaseUrls') || []) {
            const norm = String(b).replace(/\/+$/, '');
            if (norm && !hosts.includes(norm)) hosts.push(norm);
        }
        return hosts;
    }

    /**
     * 下载单页（详细日志版）。
     * 策略：每一轮把所有 CDN 节点轮询一遍（超时/失败立即换下一节点）；
     * 404 时在同一节点内依次尝试其它后缀兜底（HTML 源后缀表偶有偏差）；
     * 整轮失败退避后进入下一轮，最多 maxAttempts 轮。
     */
    async _downloadPage(ctx, n, ext) {
        const { dir, meta, signal } = ctx;
        const gidTag = ctx.gid || meta.gid || '?';
        const hosts = ctx.hosts;
        const cfg = this.config;
        const info = (m) => { if (this.logger) this.logger.info(`[gid:${gidTag}] ${m}`); };
        const warn = (m) => { if (this.logger) this.logger.warn(`[gid:${gidTag}] ${m}`); };
        const dbg = (m) => { if (this.logger) this.logger.debug(`[gid:${gidTag}] ${m}`); };

        const maxRounds = Math.max(1, cfg.get('maxAttempts'));
        const timeoutMs = cfg.get('timeoutMs');
        const ALL_EXTS = ['webp', 'jpg', 'png', 'gif'];
        // 后缀候选：meta 指定的优先；404 时依次尝试其它后缀兜底
        const extCandidates = ext ? [ext, ...ALL_EXTS.filter(e => e !== ext)] : ALL_EXTS;
        let lastError = '未知错误';
        const startIdx = (n - 1) % hosts.length;
        let attempt = 0;
        const maxAttempts = maxRounds * hosts.length * extCandidates.length;

        for (let round = 1; round <= maxRounds; round++) {
            for (let h = 0; h < hosts.length; h++) {
                if (signal && signal.aborted) throw new Error('已取消');
                const base = hosts[(startIdx + h + round - 1) % hosts.length];

                for (const tryExt of extCandidates) {
                    attempt++;
                    const url = `${base}/galleries/${meta.mediaId}/${n}.${tryExt}`;
                    await this._gate();
                    const t0 = Date.now();
                    try {
                        const res = await fetch(url, {
                            headers: Object.assign({
                                'User-Agent': cfg.get('userAgent'),
                                'Referer': 'https://nhentai.net/',
                                'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
                            }, cfg.get('nhCookie') ? { 'Cookie': cfg.get('nhCookie') } : {}),
                            signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
                        });
                        const ms = Date.now() - t0;

                        if (res.status === 404) {
                            lastError = `404 ${url}`;
                            warn(`页${n} 尝试${attempt}/${maxAttempts} · ${url} → 404 (${ms}ms)`);
                            continue;   // 换下一个后缀兜底
                        }
                        if (res.status === 429) {
                            const ra = parseRetryAfter(res);
                            lastError = `429 限流 ${url}`;
                            warn(`页${n} 尝试${attempt}/${maxAttempts} · ${url} → 429 限流 (${ms}ms)，退避 ${ra || 5}s 换节点`);
                            await sleep(Math.min((ra || 5) * 1000, 60000));
                            break;
                        }
                        if (!res.ok) {
                            lastError = `HTTP ${res.status} ${url}`;
                            warn(`页${n} 尝试${attempt}/${maxAttempts} · ${url} → HTTP ${res.status} (${ms}ms)`);
                            break;
                        }

                        const buf = Buffer.from(await res.arrayBuffer());
                        if (buf.length < 128) {
                            const err = new Error(`内容过小 (${buf.length}B)`);
                            err.contentError = true;
                            throw err;
                        }
                        // 按实际格式校验并保存：nhentai 存在"URL 后缀/Content-Type 与真实格式不符"的图片
                        // （如 18.png 实为 JPEG）——浏览器能下，这里也应按真实格式保存，而不是误判失败
                        const detected = detectImageFormat(buf);
                        if (!detected) {
                            const head = buf.slice(0, 12).toString('hex').replace(/(..)/g, '$1 ').trim();
                            const ctype = res.headers.get('content-type') || '?';
                            const err = new Error(`内容不是图片 (content-type: ${ctype}, 文件头: ${head})`);
                            err.contentError = true;
                            throw err;
                        }

                        const fileName = `${n}.${detected}`;
                        const filePath = path.join(dir, fileName);
                        const tmpPath = filePath + '.part';
                        fs.writeFileSync(tmpPath, buf);
                        fs.renameSync(tmpPath, filePath);
                        if (detected !== tryExt) {
                            warn(`页${n} URL 后缀 .${tryExt} 与实际格式不符（实际为 ${detected.toUpperCase()}），已按 .${detected} 保存`);
                        }
                        dbg(`页${n} ✓ · ${url} · ${formatBytes(buf.length)} (第${attempt}次尝试, ${ms}ms)`);
                        return { file: fileName, bytes: buf.length, ext: detected };
                    } catch (e) {
                        if (signal && signal.aborted) throw new Error('已取消');
                        const ms = Date.now() - t0;
                        lastError = (e.name === 'TimeoutError' || e.name === 'AbortError')
                            ? `超时(>${timeoutMs}ms) ${url}`
                            : `${e.message} · ${url}`;
                        warn(`页${n} 尝试${attempt}/${maxAttempts} · ${url} → ${lastError} (${ms}ms)`);
                        if (!e.contentError) break;   // 网络/超时类错误 → 换下一节点（同后缀）重传
                        // 内容类错误（文件头不符等）→ 继续尝试其它后缀
                    }
                }
            }
            if (round < maxRounds) {
                const backoff = cfg.get('retryDelayMs') * round + Math.floor(Math.random() * 500);
                info(`页${n} 第${round}/${maxRounds}轮所有节点未成功，${backoff}ms 后进入下一轮`);
                await sleep(backoff);
            }
        }
        throw new Error(lastError);
    }

    /** 完整性校验：逐页检查最终文件是否存在、非空、文件头合法 */
    _verify(task, dir) {
        const broken = [];
        let valid = 0;
        for (const p of task.pages) {
            const filePath = path.join(dir, p.file || `${p.n}.${p.ext || 'jpg'}`);
            let ok = false;
            try {
                const st = fs.statSync(filePath);
                if (st.size > 0) {
                    const fd = fs.openSync(filePath, 'r');
                    const head = Buffer.alloc(16);
                    fs.readSync(fd, head, 0, 16, 0);
                    fs.closeSync(fd);
                    ok = sniffMagic(head, extOfFile(p.file || ''));
                }
            } catch (e) { ok = false; }
            if (ok) valid++;
            else broken.push(p);
        }
        return { valid, broken };
    }

    /**
     * 下载整本：元数据 -> 并发逐页下载 -> WebP 转换 -> 完整性校验 -> 缺损补齐轮次。
     * 直接在 task 对象上更新进度（由队列负责持久化）。
     */
    async downloadGallery(task, opts = {}) {
        const signal = opts.signal;
        const onProgress = opts.onProgress || (() => {});
        const cfg = this.config;
        const log = (m) => { if (this.logger) this.logger.info(`[gid:${task.gid}] ${m}`); };

        // 1. 元数据
        if (!task.meta) {
            const meta = await fetchGalleryMeta(task.gid, cfg, this.logger);
            task.meta = meta;
            log(`元数据: media_id=${meta.mediaId}, ${meta.numPages} 页, 标题=${task.title}`);
        }
        const meta = task.meta;
        // 标题自愈：推送时标题解析失败（title 为空 / 回退成 gid / 抓成错误页标题）的场景在此修正，
        // 并在尚无已下载页面时重算文件夹名（避免 zip 被命名成 "gid [gid].zip" 或
        // "You're leaving nhentai [648022].zip"；续传不打断）
        if (meta.title && !/^gallery-/.test(meta.title) &&
            (!task.title || task.title === task.gid || isBadTitle(task.title))) {
            task.title = meta.title;
            const hasDone = (task.pages || []).some(p => p.status === 'done');
            if (!hasDone) task.folder = galleryFolderName(task.title, task.gid);
            log(`标题已修正: ${task.title}（文件夹: ${task.folder}）`);
        }
        const numPages = meta.numPages;
        const dir = path.join(cfg.get('downloadDir'), task.folder);
        fs.mkdirSync(dir, { recursive: true });

        if (!task.pages || task.pages.length !== numPages) {
            task.pages = [];
            for (let i = 1; i <= numPages; i++) {
                task.pages.push({
                    n: i,
                    ext: meta.extMap && meta.extMap[i - 1] ? meta.extMap[i - 1] : null,
                    file: null,
                    status: 'pending',
                    attempts: 0,
                    bytes: 0,
                    error: null
                });
            }
        }
        task.total = numPages;
        task.done = 0;
        task.failed = 0;

        const hosts = this._hostList(meta);
        const ctx = { dir, meta, signal, hosts, gid: task.gid };
        const totalRounds = 1 + Math.max(0, cfg.get('repairRounds'));

        for (let round = 1; round <= totalRounds; round++) {
            const pending = task.pages.filter(p => p.status !== 'done');
            if (pending.length === 0) break;
            if (round > 1) log(`完整性校验发现 ${pending.length} 页缺损，进入补齐轮 ${round - 1}/${totalRounds - 1}`);

            let cursor = 0;
            const concurrency = Math.max(1, Math.min(cfg.get('pageConcurrency'), pending.length));
            const workers = [];
            for (let w = 0; w < concurrency; w++) {
                workers.push((async () => {
                    while (true) {
                        const idx = cursor++;
                        if (idx >= pending.length) return;
                        const p = pending[idx];
                        if (signal && signal.aborted) return;
                        p.attempts++;
                        p.status = 'downloading';
                        try {
                            const r = await this._downloadPage(ctx, p.n, p.ext);
                            p.file = r.file;
                            p.bytes = r.bytes;
                            p.status = 'done';
                            p.error = null;
                            if (cfg.get('convertToWebp')) {
                                const newName = await this.converter.convert(path.join(dir, r.file));
                                if (newName && newName !== r.file) {
                                    p.file = newName;
                                    p.converted = true;
                                }
                            }
                        } catch (e) {
                            p.status = 'failed';
                            p.error = e.message;
                        }
                        task.done = task.pages.filter(x => x.status === 'done').length;
                        task.failed = task.pages.filter(x => x.status === 'failed').length;
                        onProgress(task);
                    }
                })());
            }
            await Promise.all(workers);
            if (signal && signal.aborted) throw new Error('已取消');
        }

        // 2. 最终完整性校验（文件数 + 文件头）
        const check = this._verify(task, dir);
        task.done = check.valid;
        task.failed = task.pages.length - check.valid;
        for (const p of check.broken) {
            p.status = 'failed';
            if (!p.error) p.error = '完整性校验未通过';
        }
        task.downloadedBytes = task.pages.reduce((s, p) => s + (p.bytes || 0), 0);
        task.convertedToWebp = !!(cfg.get('convertToWebp') && this.converter.available);
        task.folderPath = dir;

        const summary = {
            ok: task.failed === 0 && task.done > 0,
            done: task.done,
            failed: task.failed,
            total: task.total,
            dir
        };

        // 收尾（广告移除 → 压缩 → 清理 → 上传 LRR）可延后：队列传 inlineFinalize=false 时
        // 只返回下载结果，由后置 worker 执行收尾，避免阻塞下一本下载
        if (opts.inlineFinalize === false) return Object.assign({}, summary, { pendingFinalize: true });
        return this.finalizeTask(task, summary, opts);
    }

    /**
     * 收尾阶段（可后置到独立 worker 执行）：
     *   广告页识别/移除 → 压缩 zip → 清理原文件夹 → 上传 LANraragi
     * 全流程异常隔离：任一步失败只记录字段，绝不抛给队列。返回下载 summary。
     */
    async finalizeTask(task, summary, opts = {}) {
        const cfg = this.config;
        const dir = summary.dir;
        const onProgress = opts.onProgress || (() => {});
        const log = (m) => { if (this.logger) this.logger.info(`[gid:${task.gid}] ${m}`); };

        // 3. 广告页识别/移除（auto 模式移到 <本子>/_ads/，可回滚）
        if (task.failed === 0 && task.done > 0 && cfg.get('adFilterMode') !== 'off') {
            try {
                const ads = await adfilter.run({
                    dir,
                    task,
                    cfg,
                    dataDir: path.dirname(cfg.file),
                    logger: this.logger
                });
                task.adsScan = ads.scan;
                if (ads.removed.length) task.adsRemoved = ads.removed.length;
            } catch (e) {
                task.adsError = e.message;
                if (this.logger) this.logger.warn(`[gid:${task.gid}] ⚠ 广告页检测失败（不影响本任务）: ${e.message}`);
            }
        }

        // 4. 压缩为 zip（名字以 [id] 结尾，可直接导入 LANraragi）+ 清理 + 上传
        if (task.failed === 0 && task.done > 0 && cfg.get('zipAfterVerify')) {
            const zipName = `${task.folder}.zip`;
            const zipPath = path.join(cfg.get('downloadDir'), zipName);
            try {
                // 清理下载残留 .part（SMB/FUSE 场景偶发）
                for (const f of fs.readdirSync(dir)) {
                    if (f.endsWith('.part')) { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* ignore */ } }
                }
                const r = createZipFromDir(dir, zipPath);
                const entries = readZipEntries(zipPath);
                // 已移除广告页时，条目数基线要相应减少，否则会误报「条目数不符」
                const expectedEntries = Math.max(0, task.done - (task.adsRemoved || 0));
                if (entries.length !== expectedEntries) {
                    task.zipError = `压缩包条目数不符 (${entries.length}/${expectedEntries}`
                        + `${task.adsRemoved ? `，已移除 ${task.adsRemoved} 页广告` : ''})，保留原文件夹`;
                    log(`⚠ ${task.zipError}`);
                } else {
                    task.zipFile = zipName;
                    task.zipBytes = r.bytes;
                    log(`已压缩: ${zipName} (${formatBytes(r.bytes)}, ${r.entries} 个文件)`);
                    if (!cfg.get('keepFolderAfterZip')) {
                        // 先把 _ads/ 归档到 data/ads/archive/<gid>/：否则删文件夹会把广告页备份一起删掉（无法回滚）
                        try {
                            const arch = adfilter.archiveAds(dir, task.gid, path.dirname(cfg.file));
                            if (arch.moved.length) {
                                log(`广告页备份已归档: ${arch.moved.length} 页 → data/ads/archive/${task.gid}`);
                            }
                        } catch (e) { /* 归档失败不影响后续压缩/删除 */ }
                        if (await removeDirWithRetry(dir)) {
                            task.folderRemoved = true;
                            log(`已清理原图片文件夹: ${task.folder}`);
                        } else {
                            task.zipError = '原文件夹被占用未能删除（SMB/.fuse_hidden 占用中，已加入自动清理队列）';
                            log(`⚠ ${task.zipError}`);
                            if (this.janitor) {
                                this.janitor.enqueue(dir, { gid: task.gid, folder: task.folder, zip: zipName });
                            }
                        }
                    }
                    // 联动 LANraragi：压缩成功后自动上传（失败不影响任务本身）
                    if (String(cfg.get('lrrUrl') || '').trim()) {
                        try {
                            // 换版本场景（lrrOldArcid/lrrOldArcids）：上传前先抓旧档元数据（tags 含 favorite、所属分类）→
                            // 新档上传后回写 + 回加分类 → 最后才删旧档（LRR 删档会清空 tags/分类关联，不继承就丢了）
                            const oldList = [];
                            if (task.lrrOldArcid) oldList.push(String(task.lrrOldArcid));
                            if (Array.isArray(task.lrrOldArcids)) for (const a of task.lrrOldArcids) if (a) oldList.push(String(a));
                            const lrrBase = String(cfg.get('lrrUrl') || '').trim().replace(/\/+$/, '');
                            const lrrHeaders = {};
                            const lrrKey = String(cfg.get('lrrApiKey') || '').trim();
                            if (lrrKey) lrrHeaders['Authorization'] = 'Bearer ' + Buffer.from(lrrKey, 'utf8').toString('base64');
                            const inheritOn = cfg.get('lrrInheritMeta') !== false;
                            const oldMetas = [];
                            if (inheritOn && oldList.length) {
                                for (const oldA of [...new Set(oldList)]) {
                                    const m = await fetchLrrArchiveMeta(lrrBase, lrrHeaders, oldA, this.logger);
                                    if (m) oldMetas.push(m);
                                }
                            }

                            const lrr = await uploadToLanraragi(zipPath, task, cfg, this.logger);
                            task.lrrUploaded = { arcid: (lrr && (lrr.arcid || lrr.id)) || null, at: nowIso() };
                            {
                                const newArcid = task.lrrUploaded.arcid ? String(task.lrrUploaded.arcid) : null;
                                const targets = [...new Set(oldList)].filter(a => a && a !== newArcid);
                                // 元数据继承（旧档还在；失败只记 errors[]，不阻塞主流程）
                                if (newArcid && inheritOn && oldMetas.length) {
                                    const inh = await restoreLrrArchiveMeta(lrrBase, lrrHeaders, newArcid, oldMetas,
                                        `source:nhentai.net/g/${task.gid}`, this.logger);
                                    task.lrrMetaInherited = { tags: inh.tags, title: inh.title, categoriesAdded: inh.categoriesAdded, errors: inh.errors };
                                }
                                // 「重下 / 误判广告重下」场景：新上传成功且拿到新 arcid 后，删除 LRR 里被替换的旧版本，
                                // 避免同一本在 LANraragi 出现两份。
                                if (newArcid && targets.length) {
                                    let failedCnt = 0;
                                    for (const oldA of targets) {
                                        try {
                                            const dr = await fetch(`${lrrBase}/api/archives/${encodeURIComponent(oldA)}`, {
                                                method: 'DELETE', headers: lrrHeaders, signal: AbortSignal.timeout(15000)
                                            });
                                            if (dr.ok) log(`已删除 LANraragi 旧版本 (arcid: ${oldA})`);
                                            else { failedCnt++; log(`⚠ 删除 LANraragi 旧版本失败 (arcid: ${oldA}, HTTP ${dr.status})`); }
                                        } catch (e) {
                                            failedCnt++;
                                            log(`⚠ 删除 LANraragi 旧版本异常 (arcid: ${oldA}): ${e.message}`);
                                        }
                                    }
                                    task.lrrOldDeleted = failedCnt === 0;
                                }
                                delete task.lrrOldArcid;
                                delete task.lrrOldArcids;
                            }
                            if (cfg.get('lrrDeleteZipAfterUpload')) {
                                if (await removeFileWithRetry(zipPath)) {
                                    task.zipDeletedAfterLrr = true;
                                    log(`已按设置删除本地压缩包（已上传 LANraragi）: ${zipName}`);
                                } else {
                                    task.zipDeleteError = '上传成功但本地压缩包被占用未能删除（SMB 占用中）';
                                    log(`⚠ ${task.zipDeleteError}`);
                                }
                            }
                        } catch (e) {
                            task.lrrError = e.message;
                            if (this.logger) this.logger.warn(`[gid:${task.gid}] ⚠ LANraragi 上传失败（不影响本任务）: ${e.message}`);
                        }
                    }
                }
            } catch (e) {
                task.zipError = e.message;
                log(`压缩失败，保留原文件夹: ${e.message}`);
            }
        }

        onProgress(task);
        const failedPages = task.pages.filter(p => p.status !== 'done');
        log(`结束：成功 ${task.done}/${task.total}，失败 ${task.failed}` +
            (failedPages.length
                ? `；失败页明细: ${failedPages.map(p => `${p.n}页(${p.error || '未知原因'})`).join('、')}`
                : ''));
        return summary;
    }
}

module.exports = { Downloader, WebpConverter, sniffMagic, extOfFile, magicBlob, MAGIC, uploadToLanraragi, fetchLrrArchiveMeta, restoreLrrArchiveMeta, withLrrThrottle, lrrUploadIntervalMs };


