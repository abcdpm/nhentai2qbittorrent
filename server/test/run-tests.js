'use strict';
/**
 * 全链路自测：mock 源站 + 队列下载 + API 鉴权
 * 运行：npm test  （或 node test/run-tests.js）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { Config } = require('../src/config');
const { Logger } = require('../src/logger');
const { KeyStore } = require('../src/keys');
const { TaskStore } = require('../src/store');
const { Downloader, magicBlob, sniffMagic, lrrUploadIntervalMs, withLrrThrottle } = require('../src/downloader');
const { QueueManager, FinalizeWorker } = require('../src/queue');
const { createHandler } = require('../src/api');
const { parseGalleryHtml, parseGalleryApi, fetchGalleryMeta, resolveApiTemplate, V2_GALLERIES_TEMPLATE } = require('../src/nhentai');
const { galleryFolderName, sanitizeFileName, isBadTitle } = require('../src/util');
const { readZipEntries, extractZipEntry, crc32, numericNameCompare, createZipFromDir } = require('../src/zip');
const { StateStore } = require('../src/state');
const { FolderJanitor } = require('../src/janitor');
const { AuthManager } = require('../src/auth');
const adfilter = require('../src/adfilter');
const { AdsJobManager } = require('../src/adsjobs');

/**************************************************************************
 * mock 源站：/g/:gid/ 详情页 + /:cdn/galleries/:media/:file 图片
 * plans: '1.jpg' -> ['500','ok'] 或 'cdn1|1.jpg' -> [...]（按 host 区分）
 *************************************************************************/
function createMockSite(galleries) {
    const state = {
        galleries,
        plans: new Map(),
        hits: [],
        pending: [],
        metaHits: [],
        lrrUploads: [],
        lrrDeletes: [],
        lrrMeta: {},            // arcid -> { title, tags, summary }（GET /api/archives/<id>/metadata）
        lrrMetaGets: [],
        lrrMetaPuts: [],
        lrrMetaPutFail: null,   // 设为状态码模拟「/metadata PUT 不可用」（旧版 LRR）
        lrrCats: {},            // arcid -> [{ id, name, search }]（GET /api/archives/<id>/categories）
        lrrCatGets: [],
        lrrCatAdds: [],
        lrrCatAddFail: null,    // 设为状态码模拟「分类加档失败」（如 423 locked）
        lrrTagAdds: []          // PUT /api/archives/<id>/tags?mode=add（旧版 LRR 回退端点）
    };

    function planFor(hostSeg, file) {
        for (const key of [`${hostSeg}|${file}`, file]) {
            const plan = state.plans.get(key);
            if (plan === undefined) continue;
            if (Array.isArray(plan)) return plan.length ? plan.shift() : 'ok';
            return plan;   // 常量行为（如恒定 '403'）
        }
        return 'ok';
    }

    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const parts = u.pathname.split('/').filter(Boolean);

        if (parts[0] === 'g' && parts[1]) {
            state.metaHits.push({ kind: 'html', id: parts[1], cookie: req.headers.cookie || '' });
            const action = planFor('html', parts[1]);
            if (action === '403') { res.writeHead(403); res.end('cf challenge'); return; }
            const g = state.galleries[parts[1]];
            if (!g) { res.writeHead(404); res.end('not found'); return; }
            const pagesJson = g.types.map(t => `{"t":"${t}"}`).join(',');
            const html = `<!DOCTYPE html><html><head><title>${g.title}</title></head><body>
<div id="info"><h2 class="title">${g.title}</h2></div>
<script>window._gallery = {"media_id":"${g.mediaId}","num_pages":${g.types.length},"pages":[${pagesJson}]};</script>
<img src="https://t2.mockhost/galleries/${g.mediaId}/cover.jpg">
</body></html>`;
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }

        if (parts[0] === 'api' && parts[1] === 'archives') {
            // LANraragi 模拟：PUT /api/archives/upload、GET /api/archives
            let bodyBuf = Buffer.alloc(0);
            req.on('data', c => { bodyBuf = Buffer.concat([bodyBuf, c]); });
            req.on('end', () => {
                const q = new URL(req.url, 'http://x');
                // GET/PUT /api/archives/<arcid>/metadata（换版本时的元数据继承）
                if (parts[3] === 'metadata' && parts[2]) {
                    const arcid = decodeURIComponent(parts[2]);
                    if (req.method === 'GET') {
                        state.lrrMetaGets.push({ arcid, at: Date.now() });
                        const m = state.lrrMeta[arcid];
                        if (!m) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(Object.assign({ arcid }, m)));
                        return;
                    }
                    if (req.method === 'PUT') {
                        const form = new URLSearchParams(bodyBuf.toString('utf8'));
                        for (const [k, v] of q.searchParams) form.set(k, v);
                        state.lrrMetaPuts.push({ arcid, title: form.get('title'), tags: form.get('tags'), summary: form.get('summary'), at: Date.now() });
                        if (state.lrrMetaPutFail) { res.writeHead(state.lrrMetaPutFail); res.end('{}'); return; }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ operation: 'update_metadata', success: 1 }));
                        return;
                    }
                }
                // PUT /api/archives/<arcid>/tags?mode=add（旧版 LRR 的 tags 端点，/metadata 不可用时的回退）
                if (parts[3] === 'tags' && parts[2] && req.method === 'PUT') {
                    const form = new URLSearchParams(bodyBuf.toString('utf8'));
                    for (const [k, v] of q.searchParams) form.set(k, v);
                    state.lrrTagAdds.push({ arcid: decodeURIComponent(parts[2]), mode: q.searchParams.get('mode'), tags: form.get('tags'), at: Date.now() });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: 1 }));
                    return;
                }
                // GET /api/archives/<arcid>/categories
                if (parts[3] === 'categories' && parts[2] && req.method === 'GET') {
                    const arcid = decodeURIComponent(parts[2]);
                    state.lrrCatGets.push({ arcid, at: Date.now() });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ operation: 'find_arc_categories', success: 1, categories: state.lrrCats[arcid] || [] }));
                    return;
                }
                // DELETE /api/archives/<arcid>（LRR 官方删除端点，复数；operationId=deleteArchive）
                if (req.method === 'DELETE' && parts[2] && parts[2] !== 'upload') {
                    state.lrrDeletes.push({ arcid: parts[2], at: Date.now(), auth: req.headers.authorization || '' });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ operation: 'delete_archive', id: parts[2], success: 1 }));
                    return;
                }
                if (parts[2] === 'upload') {
                    state.lrrUploads.push({
                        at: Date.now(),
                        auth: req.headers.authorization || '',
                        method: req.method,
                        size: bodyBuf.length,
                        hasZipName: bodyBuf.includes('.zip'),
                        hasTitle: bodyBuf.includes('测试本子标题'),
                        hasSource: bodyBuf.includes('source:nhentai.net/g/'),
                        hasSha1Field: bodyBuf.includes('file_checksum')
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ arcid: 'a'.repeat(40), success: 1 }));
                } else {
                    // GET /api/archives（列表；带 source 标签用于按 gid 找旧版）
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify([
                        { arcid: 'x'.repeat(40), tags: 'source:nhentai.net/g/123001, language:chinese' }
                    ]));
                }
            });
            return;
        }

        // PUT /api/categories/<catid>/<arcid>（把新档加回旧档所在分类）
        if (parts[0] === 'api' && parts[1] === 'categories' && req.method === 'PUT' && parts[2] && parts[3]) {
            state.lrrCatAdds.push({ cat: decodeURIComponent(parts[2]), archive: decodeURIComponent(parts[3]), at: Date.now() });
            if (state.lrrCatAddFail) { res.writeHead(state.lrrCatAddFail); res.end('{}'); return; }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ operation: 'add_to_category', success: 1 }));
            return;
        }

        if (parts[0] === 'api' && parts[1]) {
            state.metaHits.push({ kind: 'api', id: parts[1], cookie: req.headers.cookie || '', auth: req.headers.authorization || '' });
            const action = planFor('api', parts[1]);
            if (action === '403') { res.writeHead(403); res.end('cf challenge'); return; }
            const g = state.galleries[parts[1]];
            if (!g) { res.writeHead(404); res.end('not found'); return; }
            const typeMap = { j: 'jpg', p: 'png', g: 'gif', w: 'webp' };
            // 官方 v2 API 格式：pages[].path 含精确文件名
            const json = {
                id: Number(parts[1]),
                media_id: g.mediaId,
                title: { pretty: g.title, english: g.title },
                num_pages: g.types.length,
                pages: g.types.map((t, i) => ({ number: i + 1, path: `galleries/${g.mediaId}/${i + 1}.${typeMap[t]}` }))
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(json));
            return;
        }

        if (parts[0] && parts[0].startsWith('cdn') && parts[1] === 'galleries') {
            const file = parts[3];
            const hostSeg = parts[0];
            state.hits.push({ host: hostSeg, file });
            const action = planFor(hostSeg, file);
            if (action === 'hang') { state.pending.push(res); return; }
            if (action === '404') { res.writeHead(404); res.end('nope'); return; }
            if (action === '500') { res.writeHead(500); res.end('err'); return; }
            if (action === '429') { res.writeHead(429, { 'Retry-After': '1' }); res.end('rate'); return; }
            if (action === 'jpeg') {
                // 后缀错位场景：URL 是 .png 但实际内容是 JPEG（nhentai 真实存在的老文件）
                const buf = imgCache.jpg || magicBlob('jpg', Buffer.alloc(300, 7));
                res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': buf.length });
                res.end(buf);
                return;
            }
            if (action === 'html') {
                // 非图片内容（拦截页/错误页）
                const buf = Buffer.from('<html><body>Just a moment...</body></html>'.padEnd(300, ' '));
                res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': buf.length });
                res.end(buf);
                return;
            }
            const ext = (file.match(/\.[a-z0-9]+$/i) || ['.bin'])[0].slice(1);
            const buf = imgCache[ext] || magicBlob(ext, Buffer.alloc(300, 7));
            res.writeHead(200, { 'Content-Type': 'image/' + ext, 'Content-Length': buf.length });
            res.end(buf);
            return;
        }

        res.writeHead(404); res.end('not found');
    });

    const sharpMod = (() => { try { return require('sharp'); } catch (e) { return null; } })();
    const imgCache = {};

    /**
     * sharp 可用时用真实合法图片响应（否则 WebP 转换测试会因"合成头不合法"而失败）；
     * 不可用时继续用 magicBlob（覆盖降级路径）。
     */
    async function ensureImages() {
        if (!sharpMod) return;
        const base = { width: 200, height: 300, channels: 3 };
        try {
            imgCache.jpg = await sharpMod({ create: Object.assign({ background: '#8899aa' }, base) }).jpeg({ quality: 80 }).toBuffer();
            imgCache.png = await sharpMod({ create: Object.assign({ background: '#8899aa' }, base) }).png().toBuffer();
            imgCache.webp = await sharpMod({ create: Object.assign({ background: '#8899aa' }, base) }).webp().toBuffer();
            imgCache.gif = await sharpMod({ create: Object.assign({ background: '#445566' }, base) }).gif().toBuffer();
        } catch (e) {
            // 某些平台的 sharp 未编译 gif 输出 → 该格式继续用 magicBlob
        }
    }

    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', async () => {
            await ensureImages();
            const port = server.address().port;
            resolve({
                port,
                state,
                plan(key, actions) { state.plans.set(key, Array.isArray(actions) ? actions.slice() : actions); },
                close() {
                    for (const res of state.pending) { try { res.destroy(); } catch (e) { /* ignore */ } }
                    server.close();
                }
            });
        });
    });
}

function makeEnv(mock, tmpName) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), tmpName || 'nh-test-'));
    const config = new Config(tmp);
    config.data.downloadDir = path.join(tmp, 'dl');
    config.data.requestIntervalMs = 0;
    config.data.galleryIntervalMs = 0;
    config.data.lrrUploadIntervalMs = 0;   // 测试默认不等待上传间隔（专项用例会显式设置）
    config.data.nhApiMinIntervalMs = 1;     // 测试环境几乎不节流（正式默认：匿名 3.2s / 带 Key 1.5s）
    config.data.pageConcurrency = 2;
    config.data.timeoutMs = 1200;
    config.data.maxAttempts = 3;
    config.data.retryDelayMs = 80;
    config.data.repairRounds = 2;
    config.data.convertToWebp = false;
    config.data.zipAfterVerify = false;
    config.data.preferCoverHost = false;
    config.data.metaUrlTemplate = `http://127.0.0.1:${mock.port}/g/{gid}/`;
    config.data.apiUrlTemplate = `http://127.0.0.1:${mock.port}/api/{gid}`;
    config.data.cdnBaseUrls = [`http://127.0.0.1:${mock.port}/cdn1`, `http://127.0.0.1:${mock.port}/cdn2`];
    fs.mkdirSync(config.data.downloadDir, { recursive: true });

    const logger = new Logger(200);
    const origLog = logger.log.bind(logger);
    logger.log = (level, msg, meta) => { if (process.env.VERBOSE) origLog(level, msg, meta); };

    const store = new TaskStore(tmp);
    const downloader = new Downloader(config, logger);
    const queue = new QueueManager(store, config, logger, downloader);
    return { tmp, config, logger, store, downloader, queue };
}

async function waitFor(fn, timeoutMs, what) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const v = fn();
        if (v) return v;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('等待超时: ' + what);
}

function filesOf(dir) {
    try { return fs.readdirSync(dir).filter(f => !f.endsWith('.part')).sort(); } catch (e) { return []; }
}

const tests = [];

function test(name, fn) { tests.push({ name, fn }); }

const GALLERY_1 = {
    '123001': { mediaId: '900001', title: '[作者A] 测试本子标题', types: ['j', 'p', 'w'] },
    '123002': { mediaId: '900002', title: '[作者B] 旋转与重试', types: ['j', 'j'] },
    '123003': { mediaId: '900003', title: '[作者C] 完整性补齐', types: ['j', 'j', 'p'] },
    '123004': { mediaId: '900004', title: '[作者D] 限流处理', types: ['j', 'w'] },
    '123005': { mediaId: '900005', title: '[作者E] WebP转换', types: ['j', 'g'] },
    '123009': { mediaId: '900009', title: '[作者G] 后缀错位', types: ['p'] }
};

test('元数据解析：离开提示页（You\'re leaving nhentai）不得被当作本子标题', () => {
    const html = `<!DOCTYPE html><html><head><title>You're leaving nhentai</title>
        <meta property="og:title" content="You're leaving nhentai"></head>
        <body><h1>You're leaving nhentai</h1></body></html>`;
    const meta = parseGalleryHtml(html, '648022');
    assert.strictEqual(meta.mediaId, null, '离开页不应解析出 media_id（上层据此判定抓取失败）');
    assert.strictEqual(meta.title, 'gallery-648022', '无效标题应回退成 gallery-<gid> 占位，绝不能用离开页标题');
    assert.ok(!/leaving/i.test(meta.title), '标题中不得残留 leaving');
});

test('元数据解析：新版 UI 页面（转义内联 JSON + pages[].path 后缀、无 "t" 字段）', () => {
    const json = '{"id":706461,"media_id":"4408856","num_pages":3,"pages":['
        + '{"number":1,"path":"galleries/4408856/1.webp","width":1280,"height":1808},'
        + '{"number":2,"path":"galleries/4408856/2.jpg"},'
        + '{"number":3,"path":"galleries/4408856/3.png"}]}';
    const escaped = json.replace(/"/g, '\\\\"');   // 新版：JSON 嵌在 JS 字符串里，引号带反斜杠转义
    const html = `<div id="info"><h1 class="title">占位标题</h1><h2 class="title">占位副标题</h2></div>
        <script>window.__DATA__ = "${escaped}";</script>
        <img src="https://t3.nhentai.net/galleries/4408856/cover.webp">`;
    const meta = parseGalleryHtml(html, '706461');
    assert.strictEqual(meta.mediaId, '4408856');
    assert.strictEqual(meta.numPages, 3, '转义 JSON 中的 num_pages 应可提取');
    assert.deepStrictEqual(meta.extMap, ['webp', 'jpg', 'png'], '新版无 "t"，应从 pages[].path 后缀提取 extMap');
    assert.strictEqual(meta.title, '占位标题', 'h1.title 仍应可提取标题');
    assert.strictEqual(meta.coverHost, 'https://i3.nhentai.net');
});

test('元数据解析：media_id / num_pages / 后缀表 / 标题 / CDN 主机', () => {
    const html = `<div id="info"><h2 class="title">[作者A] 测试本子标题</h2></div>
        <script>"media_id":"900001","num_pages":3,"pages":[{"t":"j"},{"t":"p"},{"t":"w"}]</script>
        <img src="https://t2.nhentai.net/galleries/900001/cover.jpg">`;
    const meta = parseGalleryHtml(html, '123001');
    assert.strictEqual(meta.mediaId, '900001');
    assert.strictEqual(meta.numPages, 3);
    assert.deepStrictEqual(meta.extMap, ['jpg', 'png', 'webp']);
    assert.strictEqual(meta.title, '[作者A] 测试本子标题');
    assert.strictEqual(meta.coverHost, 'https://i2.nhentai.net');
});

test('文件夹命名规则：本子名 [本子id]（非法字符/Windows保留名/长度双平台限制）', () => {
    assert.strictEqual(galleryFolderName('[作者A] 测试本子标题', '123001'), '[作者A] 测试本子标题 [123001]');
    const name = galleryFolderName('标题/含:非法*字符?  ', '42');
    assert.strictEqual(name, '标题 含 非法 字符 [42]');
    assert.ok(!/[\\/:*?"<>|]/.test(name));
    assert.strictEqual(sanitizeFileName('  a..b  '), 'a..b');

    // 超长标题（中文 300 字 = 900 字节）：截掉最后面的文字，但保留末端 [id]
    const longName = galleryFolderName('很长的标题'.repeat(60), '123456');
    assert.ok(Buffer.byteLength(longName, 'utf8') <= 180, `总长应 ≤180 字节, 实际 ${Buffer.byteLength(longName, 'utf8')}`);
    assert.ok(/\ \[123456\]$/.test(longName), '必须保留末端 [id] 标记');
    assert.ok(longName.startsWith('很长的标题'), '截断必须从标题尾部进行');

    // ASCII 超长同样限字节
    const ascii = galleryFolderName('A'.repeat(300), '1');
    assert.ok(Buffer.byteLength(ascii, 'utf8') <= 180);

    // Windows 保留设备名 / 结尾点与空格
    assert.strictEqual(galleryFolderName('con', '1'), 'con_ [1]');
    assert.strictEqual(galleryFolderName('NUL', '2'), 'NUL_ [2]');
    assert.strictEqual(galleryFolderName('标题. . ', '2'), '标题 [2]');
});

test('文件头魔数校验', () => {
    assert.ok(sniffMagic(magicBlob('jpg'), 'jpg'));
    assert.ok(sniffMagic(magicBlob('png'), 'png'));
    assert.ok(sniffMagic(magicBlob('gif'), 'gif'));
    assert.ok(sniffMagic(magicBlob('webp'), 'webp'));
    assert.ok(!sniffMagic(magicBlob('png'), 'jpg'));
});

test('完整下载：多格式 (jpg/png/webp) + 目录名 + 队列状态', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    try {
        const { added } = env.queue.enqueue([{ gid: '123001', title: '[作者A] 测试本子标题' }]);
        assert.strictEqual(added.length, 1);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && t.status !== 'queued' && t.status !== 'downloading' ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed', '应全部完成, got: ' + task.status + ' err=' + task.error);
        assert.strictEqual(task.done, 3);
        const dir = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg', '2.png', '3.webp']);
        assert.strictEqual(task.folder, '[作者A] 测试本子标题 [123001]');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('多 CDN 轮询：节点1 持续失败自动切到节点2', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('cdn1|1.jpg', ['500', '500', '500', '500', '500', '500']);
    const env = makeEnv(mock);
    try {
        const { added } = env.queue.enqueue([{ gid: '123002', title: '[作者B] 旋转与重试' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        const okOnCdn2 = mock.state.hits.some(h => h.host === 'cdn2' && h.file === '1.jpg');
        assert.ok(okOnCdn2, '应轮询到 CDN2 并下载成功');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('超时重传：首次请求挂起超时后自动换节点重试', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('1.jpg', ['hang', 'ok']);
    const env = makeEnv(mock);
    env.config.data.timeoutMs = 500;
    try {
        const { added } = env.queue.enqueue([{ gid: '123002', title: '[作者B] 旋转与重试' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        const hits = mock.state.hits.filter(h => h.file === '1.jpg');
        assert.ok(hits.length >= 2, `超时后应重传, 实际请求 ${hits.length} 次`);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('完整性校验 + 缺损补齐：首次全失败后补齐轮重传成功', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('3.png', ['500', '500', 'ok']);   // 第一轮两个节点均失败，补齐轮恢复
    const env = makeEnv(mock);
    env.config.data.maxAttempts = 1;
    env.config.data.repairRounds = 2;
    try {
        const { added } = env.queue.enqueue([{ gid: '123003', title: '[作者C] 完整性补齐' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed', '补齐后应完整, got ' + task.status);
        assert.strictEqual(task.done, 3);
        const dir = path.join(env.config.get('downloadDir'), '[作者C] 完整性补齐 [123003]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg', '2.jpg', '3.png']);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('间隔下载：图片请求按 requestIntervalMs 节流', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.pageConcurrency = 1;
    env.config.data.requestIntervalMs = 250;
    try {
        const t0 = Date.now();
        const { added } = env.queue.enqueue([{ gid: '123001', title: '[作者A] 测试本子标题' }]);
        env.queue.start();
        await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');
        const elapsed = Date.now() - t0;
        assert.ok(elapsed >= 500, `3 页间隔 250ms 至少耗时 500ms, 实际 ${elapsed}ms`);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('429 限流退避后重试成功', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('1.jpg', ['429', 'ok']);
    const env = makeEnv(mock);
    try {
        const { added } = env.queue.enqueue([{ gid: '123004', title: '[作者D] 限流处理' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');
        assert.strictEqual(task.status, 'completed');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('环境变量覆盖配置（Docker 部署：NH_* 优先级最高）', () => {
    process.env.NH_REQUEST_INTERVAL_MS = '777';
    process.env.NH_CONVERT_TO_WEBP = 'true';
    process.env.NH_CDN_BASE_URLS = 'http://a.test, http://b.test';
    process.env.NH_DOWNLOAD_DIR = '/data/dl';
    process.env.NH_HOST = '0.0.0.0';
    try {
        const cfg = new Config(os.tmpdir());
        assert.strictEqual(cfg.get('requestIntervalMs'), 777);
        assert.strictEqual(cfg.get('convertToWebp'), true);
        assert.deepStrictEqual(cfg.get('cdnBaseUrls'), ['http://a.test', 'http://b.test']);
        assert.strictEqual(cfg.get('downloadDir'), '/data/dl');
        assert.strictEqual(cfg.get('host'), '0.0.0.0');
    } finally {
        delete process.env.NH_REQUEST_INTERVAL_MS;
        delete process.env.NH_CONVERT_TO_WEBP;
        delete process.env.NH_CDN_BASE_URLS;
        delete process.env.NH_DOWNLOAD_DIR;
        delete process.env.NH_HOST;
    }
});

test('入队去重：重复 gid 与非法 gid 被跳过', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    try {
        env.queue.pause();
        const r1 = env.queue.enqueue([{ gid: '123001', title: 'A' }, { gid: 'abc', title: 'bad' }, { gid: '123001', title: 'A' }]);
        assert.strictEqual(r1.added.length, 1);
        assert.strictEqual(r1.skipped.length, 2);
        assert.strictEqual(r1.skipped[0].reason, 'gid 无效');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('WebP 统一转换：jpg/png → webp，gif → 动态 webp（sharp 缺失时优雅降级保留原格式）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.convertToWebp = true;
    const sharpAvailable = env.downloader.converter._load();
    try {
        const { added } = env.queue.enqueue([{ gid: '123005', title: '[作者E] WebP转换' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');
        assert.strictEqual(task.status, 'completed');

        const dir = path.join(env.config.get('downloadDir'), '[作者E] WebP转换 [123005]');
        const files = filesOf(dir);
        if (sharpAvailable) {
            assert.deepStrictEqual(files, ['1.webp', '2.webp'], 'jpg 与 gif 均应转为 webp');
            assert.ok(task.convertedToWebp);
        } else {
            console.log('    [SKIP] 未安装 sharp，验证降级路径：保留原始 jpg/gif');
            assert.deepStrictEqual(files, ['1.jpg', '2.gif']);
        }
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('CRC32 标准向量与 zip 条目数值排序', () => {
    assert.strictEqual(crc32(Buffer.from('123456789', 'utf8')), 0xCBF43926);
    assert.deepStrictEqual(['10.jpg', '2.jpg', '1.jpg'].sort(numericNameCompare), ['1.jpg', '2.jpg', '10.jpg']);
});

test('完整性校验通过后压缩 zip 并清理原文件夹', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.keepFolderAfterZip = false;
    try {
        const { added } = env.queue.enqueue([{ gid: '123001', title: '[作者A] 测试本子标题' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');
        assert.strictEqual(task.status, 'completed');

        const dl = env.config.get('downloadDir');
        const zipPath = path.join(dl, '[作者A] 测试本子标题 [123001].zip');
        assert.ok(fs.existsSync(zipPath), '应生成 zip 压缩包');
        assert.ok(!fs.existsSync(path.join(dl, '[作者A] 测试本子标题 [123001]')), '默认应删除原图片文件夹');

        const entries = readZipEntries(zipPath);
        assert.deepStrictEqual(entries.map(e => e.name), ['1.jpg', '2.png', '3.webp'], '条目按页码排序');
        const raw = extractZipEntry(zipPath, entries[0]);
        assert.ok(sniffMagic(raw, 'jpg'), '解压内容应与源图片一致');
        assert.strictEqual(task.zipFile, '[作者A] 测试本子标题 [123001].zip');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('keepFolderAfterZip=true 时压缩后保留原文件夹', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.keepFolderAfterZip = true;
    try {
        const { added } = env.queue.enqueue([{ gid: '123002', title: '[作者B] 旋转与重试' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');
        assert.strictEqual(task.status, 'completed');
        const dl = env.config.get('downloadDir');
        assert.ok(fs.existsSync(path.join(dl, '[作者B] 旋转与重试 [123002].zip')), 'zip 应生成');
        assert.ok(fs.existsSync(path.join(dl, '[作者B] 旋转与重试 [123002]')), '原文件夹应保留');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('JSON API 元数据解析（备用源）', () => {
    const meta = parseGalleryApi({
        media_id: '555', num_pages: 2,
        title: { pretty: 'Pretty Title' },
        images: { pages: [{ t: 'j' }, { t: 'g' }] }
    }, '42');
    assert.strictEqual(meta.mediaId, '555');
    assert.strictEqual(meta.numPages, 2);
    assert.strictEqual(meta.title, 'Pretty Title');
    assert.deepStrictEqual(meta.extMap, ['jpg', 'gif']);
});

test('官方 v2 API 元数据解析（pages.path 精确扩展名）', () => {
    const meta = parseGalleryApi({
        id: 687629, media_id: '4238061',
        title: { pretty: '小目与小潘多拉', english: '[ふぇぇり] 小目与小潘多拉' },
        num_pages: 3,
        pages: [
            { number: 1, path: 'galleries/4238061/1.webp' },
            { number: 2, path: 'galleries/4238061/2.jpg' },
            { number: 3, path: 'galleries/4238061/3.gif' }
        ]
    }, '687629');
    assert.strictEqual(meta.mediaId, '4238061');
    assert.strictEqual(meta.numPages, 3);
    assert.strictEqual(meta.title, '小目与小潘多拉');
    assert.deepStrictEqual(meta.extMap, ['webp', 'jpg', 'gif']);
});

test('任务自带 meta（脚本随推送附带）→ 零元数据请求，纯 CDN 下载', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001',
            title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        assert.strictEqual(added[0].meta.mediaId, '900001', 'meta 应随任务保存');

        // 非法 meta 应被拒绝（回退为服务端自行抓取）
        const bad = env.queue.enqueue([{ gid: '123002', title: 'x', meta: { mediaId: '', numPages: 0 } }]);
        assert.strictEqual(bad.added[0].meta, null, '非法 meta 应置空');
        env.queue.remove(bad.added[0].id);   // 移除，避免其抓取元数据干扰零请求断言

        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        const dir = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg', '2.png', '3.webp']);
        assert.strictEqual(mock.state.metaHits.length, 0, '应零元数据请求（纯 CDN 下载）');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('元数据 API 优先（携带 API Key），失败后才回退详情页 HTML（携带 Cookie）', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('api|123001', '403');            // API 持续 403 → 回退 HTML 兜底
    const env = makeEnv(mock);
    env.config.data.nhCookie = 'cf_clearance=abc123';
    env.config.data.nhApiKey = 'k-123';
    try {
        const { added } = env.queue.enqueue([{ gid: '123001', title: '[作者A] 测试本子标题' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '任务完成');

        assert.strictEqual(task.status, 'completed', '应经 HTML 兜底完成, got: ' + task.status + ' err=' + task.error);
        const dir = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg', '2.png', '3.webp']);

        const apiHit = mock.state.metaHits.find(h => h.kind === 'api' && h.id === '123001');
        assert.ok(apiHit, '应先尝试 API（HTML 详情页已被 Cloudflare 挑战）');
        assert.strictEqual(apiHit.auth, 'Key k-123', 'API 请求应携带 Authorization: Key <nhApiKey>');

        const htmlHit = mock.state.metaHits.find(h => h.kind === 'html' && h.id === '123001');
        assert.ok(htmlHit, 'API 失败后应回退详情页 HTML');
        assert.strictEqual(htmlHit.cookie, 'cf_clearance=abc123', 'HTML 请求应携带 Cookie');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('nhApiDisabled=true 时完全不用 API（仅 HTML），失败信息可读', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('html|123001', '403');          // HTML 也失败（模拟 CF 拦截）
    const env = makeEnv(mock);
    env.config.data.nhApiDisabled = true;     // 显式关闭 API
    try {
        const { added } = env.queue.enqueue([{ gid: '123001', title: '[作者A] 测试本子标题' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '任务完成');

        assert.strictEqual(task.status, 'failed');
        assert.ok(/已禁用/.test(task.error || ''), '错误应说明 API 已被显式禁用');
        assert.ok(!mock.state.metaHits.some(h => h.kind === 'api'), 'nhApiDisabled=true 时不得请求 API');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('HTTP API：鉴权 / 入队 / 去重 / 密钥管理 / 设置校验', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const call = async (p, method, body, key) => {
        const res = await fetch(base + p, {
            method: method || 'GET',
            headers: Object.assign(
                key === null ? {} : { 'X-API-Key': key || created.raw },
                body ? { 'Content-Type': 'application/json' } : {}
            ),
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };

    try {
        // 鉴权
        let r = await call('/api/stats', 'GET', null, null);
        assert.strictEqual(r.status, 401, '无密钥必须 401');
        r = await call('/api/stats', 'GET', null, 'nhk_wrong_key');
        assert.strictEqual(r.status, 401, '错误密钥必须 401');
        r = await call('/api/stats');
        assert.strictEqual(r.status, 200, '有效密钥放行');
        assert.strictEqual(r.data.ok, true);

        // Bearer 也支持
        const res2 = await fetch(base + '/api/stats', { headers: { 'Authorization': 'Bearer ' + created.raw } });
        assert.strictEqual(res2.status, 200);

        // 入队 + 去重
        env.queue.pause();
        r = await call('/api/tasks', 'POST', { items: [{ gid: '123001', title: 'A' }, { gid: '123001', title: 'A' }, { gid: 'x' }] });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.data.added.length, 1);
        assert.strictEqual(r.data.skipped.length, 2);

        // 查询任务
        r = await call('/api/tasks?gid=123001');
        assert.strictEqual(r.data.tasks.length, 1);
        assert.strictEqual(r.data.tasks[0].folder, 'A [123001]');

        // 密钥管理
        r = await call('/api/keys', 'POST', { name: '第二把钥匙' });
        assert.strictEqual(r.status, 200);
        assert.ok(r.data.rawKey.startsWith('nhk_'));
        const newKeyId = r.data.key.id;
        r = await call('/api/keys');
        assert.strictEqual(r.data.keys.length, 2);
        assert.ok(!JSON.stringify(r.data).includes(created.raw), '列表不得回显明文');
        r = await call('/api/keys/' + newKeyId, 'DELETE');
        assert.strictEqual(r.status, 200);

        // 最后一把密钥不可吊销
        r = await call('/api/keys/' + created.record.id, 'DELETE');
        assert.strictEqual(r.status, 400, '至少保留一把密钥');

        // 设置校验：未知键拒绝，合法键保存
        r = await call('/api/settings', 'PUT', { settings: { evilKey: 1 } });
        assert.strictEqual(r.status, 400);
        r = await call('/api/settings', 'PUT', { settings: { requestIntervalMs: 321, convertToWebp: true } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.data.settings.requestIntervalMs, 321);

        // 日志接口
        r = await call('/api/logs?since=0');
        assert.strictEqual(r.status, 200);
        assert.ok(Array.isArray(r.data.logs));
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('POST /api/cookie：脚本自动同步浏览器 Cookie（解 403）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, method, body) => {
        const res = await fetch(base + p, {
            method: method || 'GET',
            headers: Object.assign({ 'X-API-Key': created.raw }, body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
        let r = await call('/api/cookie', 'POST', { cookie: 'cf_clearance=xyz; session=abc' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(env.config.get('nhCookie'), 'cf_clearance=xyz; session=abc', 'Cookie 应保存到 nhCookie');

        r = await call('/api/stats');
        assert.strictEqual(r.data.cookieSet, true, 'stats 应报告 cookieSet=true');

        r = await call('/api/cookie', 'POST', { cookie: '' });
        assert.strictEqual(r.status, 400, '空 cookie 应被拒绝');

        const noKey = await fetch(base + '/api/cookie', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cookie: 'x=1' })
        });
        assert.strictEqual(noKey.status, 401, '无密钥不得写入 Cookie');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('GET/PUT /api/state：前端状态云端持久化（并集 + 快照替换 + 鉴权）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const state = new StateStore(env.tmp);
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, method, body) => {
        const res = await fetch(base + p, {
            method: method || 'GET',
            headers: Object.assign({ 'X-API-Key': created.raw }, body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
        // 上传浏览器状态（含非法 gid 应被过滤）
        let r = await call('/api/state', 'PUT', { state: {
            downloadedGids: ['111', '222', 'abc'],
            checked: { '333': '标题A', '444': '标题B' },
            downloadingGids: ['555'],
            pushedGids: { '555': 1700000000000 }
        } });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual([...r.data.state.downloadedGids].sort(), ['111', '222'], '非法 gid 应过滤');
        assert.strictEqual(r.data.state.checked['333'], '标题A');

        // 快照替换：取消勾选 444 应同步移除
        r = await call('/api/state', 'PUT', { state: { checked: { '333': '标题A' } } });
        assert.deepStrictEqual(Object.keys(r.data.state.checked), ['333'], '勾选状态快照替换');

        // 并集：已下载清单不回退
        r = await call('/api/state', 'PUT', { state: { downloadedGids: ['666'] } });
        assert.deepStrictEqual([...r.data.state.downloadedGids].sort(), ['111', '222', '666'], '已下载并集合并');

        // GET 应合并服务端已完成任务的 gid
        env.store.add({ id: 'fake-done', gid: '999', status: 'completed', title: 't', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z' });
        r = await call('/api/state', 'GET');
        assert.ok(r.data.state.downloadedGids.includes('999'), 'GET 应包含已完成任务');
        assert.ok(r.data.state.downloadedGids.includes('666'), 'GET 应包含云端清单');

        // 无密钥不得读写
        const noKey = await fetch(base + '/api/state', {
            method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        assert.strictEqual(noKey.status, 401);
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('POST /api/queue/clear-completed：清空已下载记录（磁盘保留）+ 历史记录备份/导入', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const state = new StateStore(env.tmp);
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, method, body) => {
        const res = await fetch(base + p, {
            method: method || 'GET',
            headers: Object.assign({ 'X-API-Key': created.raw }, body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
        // 造两条已完成 + 一条排队中的任务
        env.store.add({ id: 'd1', gid: '111', status: 'completed', title: '本子A', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z' });
        env.store.add({ id: 'd2', gid: '222', status: 'completed', title: '本子B', folder: 'f', pages: [], createdAt: '2026-01-02T00:00:00Z' });
        env.store.add({ id: 'q1', gid: '333', status: 'queued', title: '本子C', folder: 'f', pages: [], createdAt: '2026-01-03T00:00:00Z' });

        // 历史记录导入（油猴备份格式：纯数组 / 对象格式）
        let r = await call('/api/history/import', 'POST', ['444', '555', '444']);
        assert.strictEqual(r.data.added, 2, '去重后新增 2 条');
        r = await call('/api/history/import', 'POST', { gids: ['666'] });
        assert.strictEqual(r.data.added, 1, '对象格式 {gids:[...]} 亦可导入');

        // 历史列表：云端清单 ∪ 已完成任务（仅记录 gid，不记录/返回标题）
        r = await call('/api/history');
        const gids = r.data.gids;
        for (const g of ['444', '555', '666', '111', '222']) assert.ok(gids.includes(g), `历史应含 ${g}`);
        assert.ok(!gids.includes('333'), '排队中的任务不算历史下载');
        assert.ok(gids.every(g => typeof g === 'string'), '历史条目应仅为 gid 字符串');
        assert.ok(!JSON.stringify(r.data).includes('本子A'), '历史接口不应记录/返回标题');

        // 导出为与前端一致的 JSON 数组
        const res2 = await fetch(base + '/api/history/export', { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(res2.status, 200);
        assert.ok(/attachment/.test(res2.headers.get('content-disposition') || ''), '导出应为附件下载');
        const arr = await res2.json();
        assert.ok(Array.isArray(arr) && arr.includes('444') && arr.includes('111'), '导出为 gid 数组');

        // 清空已下载：仅移除 completed 任务记录（磁盘保留）
        r = await call('/api/queue/clear-completed', 'POST');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.data.removed, 2);
        assert.strictEqual(env.store.list({ status: 'completed' }).length, 0);
        assert.strictEqual(env.store.list({ status: 'queued' }).length, 1, '排队中的任务应保留');

        // 清空后：云端导入的历史记录仍然保留
        r = await call('/api/history');
        const gids2 = r.data.gids;
        for (const g of ['444', '555', '666']) assert.ok(gids2.includes(g), `清空后云端历史应保留 ${g}`);
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('POST /api/cdn/test：CDN 节点延迟测量（含不可达节点）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state: new StateStore(env.tmp)
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const res = await fetch(base + '/api/cdn/test', {
            method: 'POST',
            headers: { 'X-API-Key': created.raw, 'Content-Type': 'application/json' },
            body: JSON.stringify({ urls: [`http://127.0.0.1:${mock.port}/cdn1`, `http://127.0.0.1:${mock.port}/cdn2`, 'http://127.0.0.1:1/unreachable'] })
        });
        assert.strictEqual(res.status, 200);
        const d = await res.json();
        assert.strictEqual(d.results.length, 3);
        assert.ok(d.results[0].ok && typeof d.results[0].latencyMs === 'number', '可达节点应有延迟数值');
        assert.ok(d.results[1].ok, '第二个节点可达');
        const bad = d.results.find(r => r.url.includes('unreachable'));
        assert.ok(bad && !bad.ok, '不可达节点应标记失败');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('部分失败重试：仅重新下载失败的页（成功页不重复请求）', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('2.png', ['500', '500']);   // 首轮两个节点均失败
    const env = makeEnv(mock);
    env.config.data.maxAttempts = 1;
    env.config.data.repairRounds = 0;
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001', title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '首次下载');
        assert.strictEqual(task.status, 'completed_with_errors', '应为部分失败');
        assert.strictEqual(task.done, 2);
        assert.strictEqual(task.failed, 1);

        const hitsOf = (f) => mock.state.hits.filter(h => h.file === f).length;
        const before = { '1.jpg': hitsOf('1.jpg'), '2.png': hitsOf('2.png'), '3.webp': hitsOf('3.webp') };

        env.queue.retry(task.id);
        const done = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t.status === 'completed' ? t : null;
        }, 15000, '补齐完成');
        assert.strictEqual(done.done, 3, '补齐后全部完成');
        assert.strictEqual(hitsOf('1.jpg'), before['1.jpg'], '成功页不应重复请求');
        assert.strictEqual(hitsOf('3.webp'), before['3.webp'], '成功页不应重复请求');
        assert.ok(hitsOf('2.png') > before['2.png'], '仅失败页被重新请求');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('zip 打包排除 SMB/FUSE 垃圾文件（.fuse_hidden / Thumbs.db / .part）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.keepFolderAfterZip = true;
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001', title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        env.queue.start();
        await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        const dir = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001]');
        // 模拟 SMB/FUSE 挂载产生的垃圾文件
        fs.writeFileSync(path.join(dir, '.fuse_hidden0a798aec0000b986'), 'junk');
        fs.writeFileSync(path.join(dir, 'Thumbs.db'), 'junk');
        fs.writeFileSync(path.join(dir, 'desktop.ini'), 'junk');
        fs.writeFileSync(path.join(dir, '5.part'), 'junk');

        const zipPath = path.join(env.config.get('downloadDir'), 'junk-test.zip');
        const r = createZipFromDir(dir, zipPath);
        assert.strictEqual(r.entries, 3, '垃圾文件与 .part 不应进包');
        assert.deepStrictEqual(readZipEntries(zipPath).map(e => e.name), ['1.jpg', '2.png', '3.webp']);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('GET /api/sync：轻量同步接口（已下载/下载中/失败/最近完成，无 pages 明细）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state: new StateStore(env.tmp)
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        env.store.add({ id: 'c1', gid: '111', status: 'completed', title: 'T1', folder: 'f', pages: [{ n: 1 }], createdAt: '2026-01-01T00:00:00Z', finishedAt: new Date().toISOString() });
        env.store.add({ id: 'q1', gid: '222', status: 'queued', title: 'T2', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z' });
        env.store.add({ id: 'f1', gid: '333', status: 'failed', title: 'T3', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z', error: 'boom' });

        const res = await fetch(base + '/api/sync', { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(res.status, 200);
        const raw = await res.text();
        assert.ok(!raw.includes('"pages"'), '轻量接口不应包含 pages 明细');
        const d = JSON.parse(raw);
        assert.ok(d.downloadedGids.includes('111'));
        assert.ok(d.downloadingGids.includes('222'));
        assert.ok((d.failed || []).some(f => f.gid === '333' && f.error === 'boom'));
        assert.ok((d.recentDone || []).some(x => x.gid === '111' && x.title === 'T1'));
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('「下载中」标记对账：云端标记保留 / 终态剪枝 / 24h TTL / 多客户端并集不互删', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const state = new StateStore(env.tmp);
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (p, method, body) => {
        const res = await fetch(base + p, {
            method: method || 'GET',
            headers: Object.assign({ 'X-API-Key': created.raw }, body ? { 'Content-Type': 'application/json' } : {}),
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, data: await res.json().catch(() => ({})) };
    };
    try {
        const now = Date.now();
        // 页签 A 打标 555；页签 B 随后上传不含 555 的旧快照——并集合并，不得互删（多页签互扰回归测试）
        await call('/api/state', 'PUT', { state: { downloadingGids: ['555'], pushedGids: { '555': now } } });
        let r = await call('/api/state', 'PUT', { state: { downloadingGids: ['666'], pushedGids: { '666': now } } });
        assert.ok(r.data.state.downloadingGids.includes('555'), '其他页签的下载中标记不得被旧快照清掉');
        assert.ok(r.data.state.downloadingGids.includes('666'));

        // 任务：111 已完成 / 222 失败 / 333 排队中；777 无任务且推送已超 24h
        env.store.add({ id: 'n1', gid: '111', status: 'completed', title: 'T1', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z', finishedAt: new Date().toISOString() });
        env.store.add({ id: 'n2', gid: '222', status: 'failed', title: 'T2', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z', error: 'boom' });
        env.store.add({ id: 'n3', gid: '333', status: 'queued', title: 'T3', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z' });
        await call('/api/state', 'PUT', { state: {
            downloadingGids: ['111', '222', '333', '777'],
            pushedGids: { '111': now, '222': now, '777': now - 25 * 3600 * 1000 }
        } });

        r = await call('/api/sync');
        const d = r.data;
        assert.ok(d.downloadedGids.includes('111'), '已完成应在已下载清单');
        assert.ok(d.downloadingGids.includes('555') && d.downloadingGids.includes('666'), '云端「下载中」标记（无活动任务）不应被丢弃');
        assert.ok(d.downloadingGids.includes('333'), '活动任务应在下载中');
        assert.ok(!d.downloadingGids.includes('111'), '已完成不显示下载中');
        assert.ok(!d.downloadingGids.includes('222'), '失败任务的黄标应剪枝');
        assert.ok(!d.downloadingGids.includes('777'), '无任务且推送超 24h 的残留标记应过期');

        // 对账结果写回 state.json（唯一事实源）
        r = await call('/api/state', 'GET');
        assert.ok(!r.data.state.downloadingGids.includes('777'), '过期标记应从云端剪除');
        assert.ok(r.data.state.downloadingGids.includes('555'), '有效标记应保留在云端');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('isBadTitle：识别外链提示页 / CF 挑战页 / 纯站名 / gid 占位', () => {
    const bad = ["You're leaving nhentai", "you're leaving", 'Just a moment...',
        'Attention Required! | Cloudflare', 'Access denied', 'nhentai',
        'gallery-123456', '', null, undefined, '   '];
    for (const t of bad) {
        assert.strictEqual(isBadTitle(t), true, `应判为无效标题: ${JSON.stringify(t)}`);
    }
    const good = ['[作者A] 正常标题', 'Some Gallery Title', 'Kimi no Na wa.',
        'nhentai.net 相关作品', 'Café 少女', 'You are leaving me (title)'];
    for (const t of good) {
        assert.strictEqual(isBadTitle(t), false, `不应判为无效标题: ${JSON.stringify(t)}`);
    }
});

test('标题兜底与自愈：meta.title 替代 gid 占位标题；下载启动时修正标题并重算文件夹', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    try {
        // ① 入队：title 是 gid 占位（DOM 提取失败回退）→ 用 meta.title
        let r = env.queue.enqueue([{
            gid: '123001', title: '123001',
            meta: { title: '[作者A] 测试本子标题', mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        assert.strictEqual(r.added[0].title, '[作者A] 测试本子标题', 'gid 占位标题应被 meta.title 替代');
        assert.strictEqual(r.added[0].folder, '[作者A] 测试本子标题 [123001]');

        // ①b 推送时抓到「外链提示页 / CF 挑战页」标题 → 视为无效，改用 meta.title
        r = env.queue.enqueue([{
            gid: '123004', title: "You're leaving nhentai",
            meta: { title: '[作者B] 挑战页兜底', mediaId: '900002', numPages: 2, extMap: ['jpg', 'png'], coverHost: null }
        }]);
        assert.strictEqual(r.added[0].title, '[作者B] 挑战页兜底', '错误页标题（You\'re leaving…）应被 meta.title 替代');
        assert.strictEqual(r.added[0].folder, '[作者B] 挑战页兜底 [123004]', '文件夹名不得出现 You\'re leaving nhentai');

        // ② 无任何标题 → gid 兜底（向后兼容）
        r = env.queue.enqueue([{ gid: '123002', title: '' }]);
        assert.strictEqual(r.added[0].title, '123002', '无标题时用 gid 兜底');

        // ③ 下载自愈：title=gid 且不带 meta → 服务端抓元数据后修正标题并重算文件夹
        const { added } = env.queue.enqueue([{ gid: '123003', title: '123003' }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        assert.strictEqual(task.title, '[作者C] 完整性补齐', '下载启动时应自愈标题（原为 gid 占位）');
        assert.strictEqual(task.folder, '[作者C] 完整性补齐 [123003]', '文件夹名应按修正后的标题重算');
        const dir = path.join(env.config.get('downloadDir'), '[作者C] 完整性补齐 [123003]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg', '2.jpg', '3.png']);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('元数据自愈通道：缺 meta 任务补挂 / needMeta 通告 / 旧版 apiUrlTemplate 遗留自动清理', async () => {
    // ① 旧版本遗留的官方 API 模板自动清空（否则缺 meta 的任务会去请求官方 API，与"默认禁用"不符）
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nh-test-cfg-'));
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ apiUrlTemplate: 'https://nhentai.net/api/gallery/{gid}' }), 'utf8');
    const cfg = new Config(tmp);
    assert.strictEqual(cfg.get('apiUrlTemplate'), '', '旧版本遗留的官方 API 模板应自动清空');
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ apiUrlTemplate: 'https://example.com/api/{gid}' }), 'utf8');
    const cfg2 = new Config(tmp);
    assert.strictEqual(cfg2.get('apiUrlTemplate'), 'https://example.com/api/{gid}', '用户显式配置的其它模板不受迁移影响');

    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const state = new StateStore(env.tmp);
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // ② 队列中缺 meta 的任务允许补挂（updated）+ gid 占位标题/文件夹名自愈
        const { added } = env.queue.enqueue([{ gid: '123001', title: '123001' }]);   // 无 meta、标题是 gid 占位
        const r2 = env.queue.enqueue([{
            gid: '123001', title: '123001',
            meta: { title: '[作者A] 测试本子标题', mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        assert.strictEqual(r2.updated.length, 1, '排队中缺 meta 的任务应补挂而不是跳过');
        assert.strictEqual(r2.skipped.length, 0);
        const task = env.store.get(added[0].id);
        assert.ok(task.meta && task.meta.mediaId === '900001', 'meta 应补挂成功');
        assert.strictEqual(task.title, '[作者A] 测试本子标题', 'gid 占位标题应随 meta 自愈');
        assert.strictEqual(task.folder, '[作者A] 测试本子标题 [123001]');

        // ③ /api/sync 通告 needMeta：缺 meta 的活动/失败任务（浏览器在详情页时自动补挂）
        env.store.add({ id: 'f1', gid: '222', status: 'failed', title: 'T2', folder: 'f', pages: [], createdAt: '2026-01-01T00:00:00Z', error: 'x' });
        env.store.add({ id: 'c1', gid: '333', status: 'completed', title: 'T3', folder: 'f', pages: [], meta: { mediaId: '1' }, createdAt: '2026-01-01T00:00:00Z' });
        const res = await fetch(base + '/api/sync', { headers: { 'X-API-Key': created.raw } });
        const d = await res.json();
        assert.ok(d.needMeta.includes('222'), '缺 meta 的失败任务应通告 needMeta（浏览器可补挂后自动重新入队）');
        assert.ok(!d.needMeta.includes('123001'), '已补挂 meta 的任务不应再通告');
        assert.ok(!d.needMeta.includes('333'), '已完成任务不通告 needMeta');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('Web 登录：账号密码 + 会话 Cookie + 登出 + 修改密码（API Key 保持可用）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('测试密钥');
    const auth = new AuthManager({ dataDir: env.tmp, config: env.config, logger: env.logger });
    const boot = auth.ensureBootstrapUser();
    assert.ok(boot && boot.username === 'admin' && boot.password, '首次启动应生成登录账号');
    assert.ok(fs.existsSync(path.join(env.tmp, 'INITIAL_PASSWORD.txt')), '初始密码应写入 INITIAL_PASSWORD.txt');

    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state: new StateStore(env.tmp), auth
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (p, body, cookie) => fetch(base + p, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}),
        body: JSON.stringify(body)
    });
    try {
        // 登录配置公开
        let res = await fetch(base + '/api/auth/config');
        let d = await res.json();
        assert.strictEqual(d.oidc, false, '未配置 OIDC 时 oidc=false（前端显示账号密码入口）');
        assert.strictEqual(d.passwordLogin, true);

        // 错误密码拒绝
        res = await post('/api/auth/login', { username: 'admin', password: 'wrong' });
        assert.strictEqual(res.status, 401);

        // 正确密码 → HttpOnly 会话 Cookie
        res = await post('/api/auth/login', { username: boot.username, password: boot.password });
        assert.strictEqual(res.status, 200);
        const setCookie = res.headers.get('set-cookie') || '';
        assert.ok(/nh_sid=/.test(setCookie) && /HttpOnly/.test(setCookie), '会话应为 HttpOnly Cookie');
        const sid = setCookie.split(';')[0];

        // 无凭据 401；带会话放行
        res = await fetch(base + '/api/stats');
        assert.strictEqual(res.status, 401);
        res = await fetch(base + '/api/stats', { headers: { Cookie: sid } });
        assert.strictEqual(res.status, 200, '会话 Cookie 应可访问 API');

        res = await fetch(base + '/api/auth/me', { headers: { Cookie: sid } });
        d = await res.json();
        assert.strictEqual(d.user.username, boot.username);
        assert.strictEqual(d.user.via, 'password');

        // 修改密码：旧密码失效、新密码可登录
        res = await post('/api/auth/password', { currentPassword: boot.password, newPassword: 'newpass123' }, sid);
        assert.strictEqual(res.status, 200);
        res = await post('/api/auth/login', { username: boot.username, password: boot.password });
        assert.strictEqual(res.status, 401, '旧密码应失效');
        res = await post('/api/auth/login', { username: boot.username, password: 'newpass123' });
        assert.strictEqual(res.status, 200);

        // 登出后旧会话失效
        res = await post('/api/auth/logout', {}, sid);
        assert.strictEqual(res.status, 200);
        res = await fetch(base + '/api/stats', { headers: { Cookie: sid } });
        assert.strictEqual(res.status, 401, '登出后会话应失效');

        // API Key（油猴脚本）保持可用
        res = await fetch(base + '/api/stats', { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(res.status, 200, 'API Key 鉴权应保持可用');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('OIDC 单点登录全链路（Mock IdP：discovery / PKCE / RS256 验签 / 会话）', async () => {
    const crypto = require('crypto');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = Object.assign(publicKey.export({ format: 'jwk' }), { kid: 'test-key', alg: 'RS256', use: 'sig' });
    let authReq = null;            // 由测试从授权跳转 URL 提取 { state, nonce, challenge }
    let pkceOk = false;

    const idp = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const idpBase = `http://127.0.0.1:${idp.address().port}`;
        const json = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (u.pathname === '/.well-known/openid-configuration') {
            json({
                issuer: idpBase,
                authorization_endpoint: idpBase + '/authorize',
                token_endpoint: idpBase + '/token',
                jwks_uri: idpBase + '/jwks'
            });
            return;
        }
        if (u.pathname === '/jwks') { json({ keys: [jwk] }); return; }
        if (u.pathname === '/token') {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', () => {
                const p = new URLSearchParams(body);
                // PKCE 校验：sha256(code_verifier) 必须等于授权请求里的 code_challenge
                const challenge = crypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url');
                pkceOk = challenge === authReq.challenge;
                const now = Math.floor(Date.now() / 1000);
                const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
                const pl = Buffer.from(JSON.stringify({
                    // iss 带尾斜杠：模拟 authentik 等 IdP（配置的 Issuer 不带尾斜杠，比对应忽略尾斜杠）
                    iss: idpBase + '/', sub: 'user-001', aud: 'test-client',
                    exp: now + 600, iat: now, nonce: authReq.nonce, preferred_username: 'sso-user'
                })).toString('base64url');
                const signer = crypto.createSign('RSA-SHA256');
                signer.update(h + '.' + pl);
                const sig = signer.sign(privateKey).toString('base64url');
                json({ access_token: 'at', token_type: 'Bearer', id_token: `${h}.${pl}.${sig}` });
            });
            return;
        }
        res.writeHead(404); res.end();
    });
    await new Promise(r => idp.listen(0, '127.0.0.1', r));

    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    keys.create('k');
    env.config.data.oidcIssuer = `http://127.0.0.1:${idp.address().port}`;
    env.config.data.oidcClientId = 'test-client';
    const auth = new AuthManager({ dataDir: env.tmp, config: env.config, logger: env.logger });
    auth.ensureBootstrapUser();
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state: new StateStore(env.tmp), auth
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // ① auth/config 报告 oidc 已启用（前端据此自动隐藏账号密码入口）
        let res = await fetch(base + '/api/auth/config');
        let d = await res.json();
        assert.strictEqual(d.oidc, true);

        // ② 发起登录 → 302 到 IdP（携带 PKCE / nonce / state）
        res = await fetch(base + '/auth/oidc/login', { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        const loc = new URL(res.headers.get('location'));
        assert.ok(loc.href.startsWith(`http://127.0.0.1:${idp.address().port}/authorize`), '应跳转到 IdP 授权端点');
        assert.strictEqual(loc.searchParams.get('code_challenge_method'), 'S256');
        assert.strictEqual(loc.searchParams.get('client_id'), 'test-client');
        authReq = {
            state: loc.searchParams.get('state'),
            nonce: loc.searchParams.get('nonce'),
            challenge: loc.searchParams.get('code_challenge')
        };

        // ③ 模拟 IdP 回跳 → 换 token + 验签 → 建会话
        res = await fetch(`${base}/auth/oidc/callback?code=good-code&state=${authReq.state}`, { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        assert.strictEqual(res.headers.get('location'), base + '/', '登录成功应跳回应用基址（子路径部署含前缀）');
        const setCookie = res.headers.get('set-cookie') || '';
        assert.ok(/nh_sid=/.test(setCookie), 'OIDC 登录成功应创建会话');
        const sid = setCookie.split(';')[0];
        assert.ok(pkceOk, 'token 交换应通过 PKCE code_verifier 校验');

        res = await fetch(base + '/api/auth/me', { headers: { Cookie: sid } });
        d = await res.json();
        assert.strictEqual(d.user.username, 'sso-user');
        assert.strictEqual(d.user.via, 'oidc');

        // ④ 非法 state → 拒绝并引导到备用登录
        res = await fetch(`${base}/auth/oidc/callback?code=x&state=bogus`, { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        assert.ok((res.headers.get('location') || '').includes('login=local'), 'OIDC 失败应引导到备用登录入口');

        // ⑤ state 一次性：重放同一 state 应失败
        res = await fetch(`${base}/auth/oidc/callback?code=good-code&state=${authReq.state}`, { redirect: 'manual' });
        assert.ok((res.headers.get('location') || '').includes('login=local'), 'state 不可重放');

        // ⑥ iss 仅忽略尾斜杠比对：不同域仍拒绝（尾斜杠兼容不等于放宽比对）
        const now6 = Math.floor(Date.now() / 1000);
        const h6 = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
        const pl6 = Buffer.from(JSON.stringify({
            iss: 'http://evil.example/', sub: 'x', aud: 'test-client', exp: now6 + 600, iat: now6
        })).toString('base64url');
        const signer6 = crypto.createSign('RSA-SHA256');
        signer6.update(h6 + '.' + pl6);
        const sig6 = signer6.sign(privateKey).toString('base64url');
        await assert.rejects(
            () => auth.verifyIdToken(`${h6}.${pl6}.${sig6}`, {
                issuer: env.config.data.oidcIssuer, audience: 'test-client',
                jwksUri: `http://127.0.0.1:${idp.address().port}/jwks`
            }),
            /iss 不匹配/,
            '不同域的 iss 必须拒绝'
        );
    } finally {
        server.close();
        idp.close();
        await env.queue.stop();
        mock.close();
    }
});

test('OIDC 跳转地址：子路径部署由 oidcRedirectUri 推导应用基址（回调/错误不丢前缀）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    keys.create('k');
    env.config.data.oidcIssuer = 'https://idp.example/application/o/app';
    env.config.data.oidcClientId = 'c';
    env.config.data.oidcRedirectUri = 'https://host.example/nhentai/auth/oidc/callback';
    const auth = new AuthManager({ dataDir: env.tmp, config: env.config, logger: env.logger });
    auth.ensureBootstrapUser();
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader, state: new StateStore(env.tmp), auth
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // ① 回调失败（state 无效）→ 跳回带前缀的备用登录（不得丢 /nhentai）
        let res = await fetch(`${base}/auth/oidc/callback?code=x&state=bogus`, { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        const loc1 = res.headers.get('location') || '';
        assert.ok(loc1.startsWith('https://host.example/nhentai/?login=local'), `错误跳转应带应用基址，实际: ${loc1}`);
        assert.ok(loc1.includes('error='), '应携带错误信息');

        // ② 未配置 OIDC 时 /auth/oidc/login 同样跳回带前缀的登录页
        env.config.data.oidcIssuer = '';
        res = await fetch(`${base}/auth/oidc/login`, { redirect: 'manual' });
        assert.strictEqual(res.status, 302);
        assert.ok((res.headers.get('location') || '').startsWith('https://host.example/nhentai/?login=local'),
            '未配置 OIDC 的跳转同样应带应用基址');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('LRR 上传间隔配置：默认 3000ms、允许 0 不限速、非法值回落', () => {
    const cfg = (v) => ({ get: (k) => (k === 'lrrUploadIntervalMs' ? v : undefined) });
    assert.strictEqual(lrrUploadIntervalMs(cfg(undefined)), 3000, '未配置时默认 3000ms');
    assert.strictEqual(lrrUploadIntervalMs(cfg(0)), 0, '0 = 不限速');
    assert.strictEqual(lrrUploadIntervalMs(cfg(-5)), 3000, '负值回落 3000');
    assert.strictEqual(lrrUploadIntervalMs(cfg('abc')), 3000, '非法值回落 3000');
    assert.strictEqual(lrrUploadIntervalMs(cfg(1500)), 1500, '合法值原样使用');
});

test('LRR 上传闸门全局串行：并发调用也不会同时上传', async () => {
    const cfg = { get: () => 0 };
    let running = 0;
    let maxRunning = 0;
    await Promise.all([1, 2, 3].map(() => withLrrThrottle(cfg, null, 'test', async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await new Promise(r => setTimeout(r, 20));
        running--;
    })));
    assert.strictEqual(maxRunning, 1, '上传必须串行执行（同一时刻只有 1 个）');
});

test('LRR 连续上传按 lrrUploadIntervalMs 限速（批量任务不再快速连传）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrUploadIntervalMs = 300;      // 测试用小间隔（默认 3000）
    try {
        const { added } = env.queue.enqueue([
            {
                gid: '123001', title: '[作者A] 测试本子标题',
                meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
            },
            {
                gid: '123002', title: '[作者B] 旋转与重试',
                meta: { mediaId: '900002', numPages: 2, extMap: ['jpg', 'jpg'], coverHost: null }
            }
        ]);
        env.queue.start();
        await waitFor(() => {
            const ts = added.map(t => env.store.get(t.id));
            return ts.every(t => t && ['completed', 'completed_with_errors', 'failed'].includes(t.status));
        }, 30000, '两个任务完成');

        assert.strictEqual(mock.state.lrrUploads.length, 2, '两本都应上传到 LANraragi');
        const gap = mock.state.lrrUploads[1].at - mock.state.lrrUploads[0].at;
        assert.ok(gap >= 250, `两次上传应至少间隔约 300ms（实际 ${gap}ms）`);
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('压缩后自动上传 LANraragi（Bearer 认证 / 标题 / source 标签 / SHA1）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001', title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        assert.ok(task.lrrUploaded && task.lrrUploaded.arcid, '任务应记录 LRR 上传结果');
        assert.ok(!task.lrrError, '不应有上传错误');

        const up = mock.state.lrrUploads[0];
        assert.ok(up, 'LANraragi 应收到上传请求');
        assert.strictEqual(up.method, 'PUT');
        assert.strictEqual(up.auth, 'Bearer ' + Buffer.from('secret', 'utf8').toString('base64'), '认证头应为 Bearer base64(api_key)');
        assert.ok(up.hasZipName && up.size > 0, '应上传 zip 文件');
        assert.ok(up.hasTitle, '应携带标题');
        assert.ok(up.hasSource, '应携带 source:nhentai.net/g/ 标签（与 LRR 插件闭环）');
        assert.ok(up.hasSha1Field, '应携带 SHA1 校验字段');

        // 默认（lrrDeleteZipAfterUpload=false）：上传成功后本地 zip 仍保留
        const zipPath = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001].zip');
        assert.ok(fs.existsSync(zipPath), '默认应保留本地 zip 压缩包');
        assert.ok(!task.zipDeletedAfterLrr, '默认不删除 zip');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('LRR 上传成功后可选自动删除本地 zip（lrrDeleteZipAfterUpload，删除仅发生在上传成功后）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrDeleteZipAfterUpload = true;
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001', title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '任务完成');

        assert.strictEqual(task.status, 'completed');
        assert.ok(task.lrrUploaded && task.lrrUploaded.arcid, '应上传成功');
        assert.ok(mock.state.lrrUploads.length >= 1, '应先完成上传再删除');
        assert.strictEqual(task.zipDeletedAfterLrr, true, '上传成功后应删除本地 zip');
        assert.ok(!task.zipDeleteError, '不应有删除错误');
        const zipPath = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001].zip');
        assert.ok(!fs.existsSync(zipPath), '本地 zip 压缩包应已删除');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('LRR 上传失败时绝不删除本地 zip（即使 lrrDeleteZipAfterUpload=true）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = 'http://127.0.0.1:1';   // 不可达地址：上传必失败
    env.config.data.lrrDeleteZipAfterUpload = true;
    try {
        const { added } = env.queue.enqueue([{
            gid: '123001', title: '[作者A] 测试本子标题',
            meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '任务完成');

        assert.strictEqual(task.status, 'completed', '上传失败不影响任务本身');
        assert.ok(task.lrrError, '应记录上传失败');
        assert.ok(!task.zipDeletedAfterLrr, '上传失败不应删除 zip');
        const zipPath = path.join(env.config.get('downloadDir'), '[作者A] 测试本子标题 [123001].zip');
        assert.ok(fs.existsSync(zipPath), '本地 zip 压缩包应保留');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('URL 后缀与实际格式不符（1.png 实为 JPEG）→ 按实际格式保存且一次成功', async () => {
    const mock = await createMockSite(GALLERY_1);
    mock.plan('1.png', 'jpeg');   // 每次请求 1.png 都返回 JPEG 内容（nhentai 真实存在的错位文件）
    const env = makeEnv(mock);
    try {
        const { added } = env.queue.enqueue([{
            gid: '123009', title: '[作者G] 后缀错位',
            meta: { mediaId: '900009', numPages: 1, extMap: ['png'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'completed', '内容是有效图片即应成功');
        assert.strictEqual(task.pages[0].file, '1.jpg', '应按实际格式 JPEG 保存为 1.jpg');
        const dir = path.join(env.config.get('downloadDir'), '[作者G] 后缀错位 [123009]');
        assert.deepStrictEqual(filesOf(dir), ['1.jpg']);

        assert.strictEqual(mock.state.hits.filter(h => h.file === '1.png').length, 1, '一次请求即成功，不再空转');
        assert.strictEqual(mock.state.hits.filter(h => h.file !== '1.png').length, 0, '无需尝试其它后缀/节点');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('非图片内容（拦截页）→ 报错含 content-type 与文件头十六进制', async () => {
    const mock = await createMockSite(GALLERY_1);
    for (const f of ['1.png', '1.jpg', '1.webp', '1.gif']) mock.plan(f, 'html');   // 所有后缀都返回 HTML
    const env = makeEnv(mock);
    env.config.data.maxAttempts = 1;
    env.config.data.repairRounds = 0;
    try {
        const { added } = env.queue.enqueue([{
            gid: '123009', title: '[作者G] 后缀错位',
            meta: { mediaId: '900009', numPages: 1, extMap: ['png'], coverHost: null }
        }]);
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(added[0].id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 15000, '任务完成');

        assert.strictEqual(task.status, 'failed');
        const err = (task.pages[0] && task.pages[0].error) || task.error || '';
        assert.ok(/内容不是图片/.test(err), '应明确说明返回的不是图片: ' + err);
        assert.ok(/text\/html/.test(err), '报错应包含 content-type');
        assert.ok(/文件头:/.test(err), '报错应包含文件头十六进制');
    } finally {
        await env.queue.stop();
        mock.close();
    }
});

test('残留文件夹清理：占用释放后自动删除（周期检测 + 队列持久化重启续跑）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nh-janitor-'));
    const downloads = path.join(tmp, 'dl');
    fs.mkdirSync(downloads);
    const dir1 = path.join(downloads, '残留本子 [123]');
    fs.mkdirSync(dir1);
    fs.writeFileSync(path.join(dir1, '1.jpg'), 'x');
    fs.writeFileSync(path.join(downloads, '残留本子 [123].zip'), 'zipdata');
    fs.writeFileSync(path.join(downloads, '残留本子 [123].zip.part'), 'junk');

    // 模拟占用：第一次删除抛 EBUSY，之后成功
    let calls = 0;
    const mk = (rmFn) => new FolderJanitor({
        dataDir: tmp, downloadDir: downloads, logger: null, intervalMs: 60000, rmFn
    });
    const janitor = mk((d) => {
        calls++;
        if (calls < 2) throw new Error('EBUSY: .fuse_hidden 占用中');
        fs.rmSync(d, { recursive: true, force: true });
    });

    janitor.enqueue(dir1, { gid: '123', folder: '残留本子 [123]', zip: '残留本子 [123].zip' });
    janitor.enqueue(dir1, { gid: '123' });   // 重复入队应去重
    assert.strictEqual(janitor.pending(), 1, '重复入队应去重');

    await janitor._tick();
    assert.ok(fs.existsSync(dir1), '占用中不应删除');
    assert.strictEqual(janitor.pending(), 1, '失败保留在队列继续重试');
    assert.ok(!fs.existsSync(path.join(downloads, '残留本子 [123].zip.part')), '顺带清理 .zip.part 残留');

    await janitor._tick();
    assert.ok(!fs.existsSync(dir1), '占用释放后应自动删除');
    assert.strictEqual(janitor.pending(), 0, '删除成功移出队列');

    // 重启场景：队列持久化到 cleanup.json，新实例继续清理
    const dir2 = path.join(downloads, '残留本子 [456]');
    fs.mkdirSync(dir2);
    const janitor2 = mk((d) => fs.rmSync(d, { recursive: true, force: true }));
    janitor2.enqueue(dir2, { gid: '456', folder: '残留本子 [456]' });
    const janitor3 = mk((d) => fs.rmSync(d, { recursive: true, force: true }));
    assert.strictEqual(janitor3.pending(), 1, '重启后队列从磁盘恢复');
    await janitor3._tick();
    assert.ok(!fs.existsSync(dir2), '重启后占用释放同样自动删除');

    // 安全护栏：下载目录之外的路径不删
    const outside = path.join(tmp, 'outside-dir');
    fs.mkdirSync(outside);
    const janitor4 = mk((d) => fs.rmSync(d, { recursive: true, force: true }));
    janitor4.enqueue(outside, { gid: '999' });
    await janitor4._tick();
    assert.ok(fs.existsSync(outside), '下载目录外的文件夹绝不能删');
});

test('Web 界面与静态资源可访问（无需密钥）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    keys.create('k');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const idx = await fetch(base + '/');
        assert.strictEqual(idx.status, 200);
        const html = await idx.text();
        assert.ok(html.includes('nHentai 下载服务'));
        assert.ok(html.includes('href="style.css') && html.includes('src="app.js') && html.includes('href="favicon.svg"'),
            '静态资源应使用相对路径（支持 /nhentai 子路径反代）');
        assert.ok(!html.includes('__ASSET_VER__'), 'HTML 里的资源版本占位符必须被服务端替换');
        assert.ok(/app\.js\?v=[\w.\-]+/.test(html), 'app.js 必须带版本戳（否则升级后浏览器仍用旧缓存、与 index.html 版本错配）');
        assert.ok(/style\.css\?v=[\w.\-]+/.test(html), 'style.css 必须带版本戳');
        assert.ok(!html.includes('login=local'), '页面不得暴露备用登录入口（?login=local）');
        const css = await fetch(base + '/style.css');
        assert.strictEqual(css.status, 200);
        const js = await fetch(base + '/app.js');
        assert.strictEqual(js.status, 200);
        const jsText = await js.text();
        assert.ok(jsText.includes('data-act="open"') && jsText.includes('nhentai.net/g/'),
            '失败任务条目应提供一键跳转 nHentai 页面的按钮');
        assert.ok(jsText.includes('gid-link'), 'GID 应渲染为可点击的 nHentai 跳转链接');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

/**************************************************************************
/**************************************************************************
 * 广告页识别（零依赖层：尺寸/格式解析 + 维度门控 + 连片判定 + 回滚）
 **************************************************************************/
/** 生成"文件头合法"的图片（只要求尺寸可被解析，不要求可解码） */
function makeImageFile(file, w, h, type, seed) {
    const t = String(type || 'png').toLowerCase();
    let buf;
    if (t === 'png') {
        const chunk = (ty, data) => {
            const len = Buffer.alloc(4);
            len.writeUInt32BE(data.length);
            const tyBuf = Buffer.from(ty, 'latin1');
            const crc = Buffer.alloc(4);
            crc.writeUInt32BE(crc32(Buffer.concat([tyBuf, data])) >>> 0);
            return Buffer.concat([len, tyBuf, data, crc]);
        };
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(w, 0);
        ihdr.writeUInt32BE(h, 4);
        ihdr[8] = 8;
        ihdr[9] = 2;
        const row = w * 3 + 1;
        const raw = Buffer.alloc(row * h);
        const idat = require('zlib').deflateSync(raw, { level: 9 });
        buf = Buffer.concat([
            Buffer.from('89504e470d0a1a0a', 'hex'),
            chunk('IHDR', ihdr),
            chunk('IDAT', idat),
            chunk('IEND', Buffer.alloc(0))
        ]);
    } else if (t === 'gif') {
        buf = Buffer.alloc(32);
        buf.write('GIF89a', 0, 'latin1');
        buf.writeUInt16LE(w, 6);
        buf.writeUInt16LE(h, 8);
        buf[13] = 0x3B;
    } else if (t === 'jpg') {
        const sof = Buffer.alloc(19);
        sof.writeUInt16BE(0xFFC0, 0);
        sof.writeUInt16BE(17, 2);
        sof[4] = 8;
        sof.writeUInt16BE(h, 5);
        sof.writeUInt16BE(w, 7);
        sof[9] = 3;
        buf = Buffer.concat([Buffer.from([0xFF, 0xD8]), sof, Buffer.from([0xFF, 0xD9])]);
    } else if (t === 'webp') {
        const bits = ((w - 1) & 0x3FFF) | (((h - 1) & 0x3FFF) << 14);
        const body = Buffer.alloc(5);
        body[0] = 0x2F;
        body.writeUInt32LE(bits >>> 0, 1);
        const chunkHdr = Buffer.alloc(8);
        chunkHdr.write('VP8L', 0, 'latin1');
        chunkHdr.writeUInt32LE(body.length, 4);
        const payload = Buffer.concat([chunkHdr, body]);
        const riff = Buffer.alloc(12);
        riff.write('RIFF', 0, 'latin1');
        riff.writeUInt32LE(payload.length + 4, 4);
        riff.write('WEBP', 8, 'latin1');
        buf = Buffer.concat([riff, payload]);
    } else {
        buf = Buffer.alloc(16);
    }
    // 追加种子字节：让相同尺寸的不同页拥有不同 sha1（尺寸解析不受尾部填充影响）
    if (seed !== undefined && seed !== null) buf = Buffer.concat([buf, Buffer.from(`#${seed}`)]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
    return file;
}

/** 按尺寸序列建一个临时本子目录，返回 { dir, pages } */
function buildAdSample(dir, spec) {
    spec.forEach((p, i) => makeImageFile(path.join(dir, `${i + 1}.${p[2] || 'png'}`), p[0], p[1], p[2] || 'png', i + 1));
    const files = adfilter.listPageFiles(dir);
    return files.map((f, i) => adfilter.probePage(dir, f, i + 1));
}

test('广告页识别：脱敏尺寸档案回归（十份真实样例的尺寸序列）', () => {
    const fixturePath = path.join(__dirname, 'fixtures', 'ads', 'size-profiles.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    assert.ok(Array.isArray(fixture.profiles) && fixture.profiles.length >= 10, '脱敏档案应至少含 10 份尺寸序列');
    for (const prof of fixture.profiles) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-prof-'));
        try {
            const pages = buildAdSample(dir, prof.pages);
            assert.strictEqual(pages.length, prof.n, `${prof.id}: 应生成 ${prof.n} 页`);
            // qrPages：这些页在真实本子里带二维码（尺寸与正文一致，只能靠二维码信号命中）
            if (Array.isArray(prof.qrPages)) {
                for (const p of pages) {
                    if (prof.qrPages.includes(p.n)) p.qr = true;
                }
            }
            const r = adfilter.scanPages({ gid: prof.id, pages, opts: { mode: 'detect', hasAdsTag: prof.hasAdsTag !== false } });
            assert.deepStrictEqual(r.removed, prof.expectRemove,
                `${prof.id}: 应精确移除 ${prof.expectRemove.join(',')}，实际 ${r.removed.join(',') || '无'}`);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }
});

test('广告判定：无 ads 标签 + 块内高一致性 + 无 QR/指纹 → 视为同规格正文段不删（706414）', () => {
    // 仿 706414：封面 2 + 正文 34（1087x1512）+ 末段 6 页 1028x1720（近似同尺寸 5/7 ≈ 71%）+ 封底 1280x903
    const pages = [];
    let n = 0;
    const add = (w, h, cnt = 1) => { for (let i = 0; i < cnt; i++) pages.push({ n: ++n, w, h, ext: 'webp', qr: false }); };
    add(1280, 903, 2); add(1087, 1512, 34);
    add(1028, 1720, 3); add(1078, 1720); add(1028, 1720); add(1029, 1720); add(1280, 903);
    assert.strictEqual(pages.length, 43);

    const r0 = adfilter.scanPages({ gid: 'x', pages, opts: { mode: 'detect', hasAdsTag: false } });
    assert.deepStrictEqual(r0.removed, [], '无 ads 标签 + 无 QR/指纹 + 高一致性 → 不应删除');

    // 同一数据带官方 extraneous ads 标签 → 保持原逻辑（仍删，保护 701535 等用例）
    const r1 = adfilter.scanPages({ gid: 'x', pages, opts: { mode: 'detect', hasAdsTag: true } });
    assert.ok(r1.removed.length >= 6, `有 ads 标签时应保持原行为（实际删 ${r1.removed.length} 页）`);

    // 若块内出现 QR 强证据 → 不适用该保护
    const pagesQr = pages.map(p => Object.assign({}, p));
    pagesQr[36].qr = true;   // p37
    const r2 = adfilter.scanPages({ gid: 'x', pages: pagesQr, opts: { mode: 'detect', hasAdsTag: false } });
    assert.ok(r2.removed.length >= 6, `有 QR 强证据时应仍删（实际 ${r2.removed.length} 页）`);
});

test('广告页识别：与正文同尺寸的广告页二维码漏检时，gap 机制仍能救回（防回归）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-qr-gap-'));
    try {
        // 用脱敏档案 sample-f 的尺寸序列：正文 1280x1795，末尾 7 页广告，
        // 其中第 32、36 页与正文同尺寸，只能靠二维码识别。
        const fixturePath = path.join(__dirname, 'fixtures', 'ads', 'size-profiles.json');
        const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
        const prof = fixture.profiles.find(x => x.id === 'sample-f');
        assert.ok(prof, '应存在 sample-f 脱敏档案');
        const pages = buildAdSample(dir, prof.pages);
        // 模拟线上环境（依赖版本/图片质量）导致第 32 页二维码漏检
        const qrPages = (prof.qrPages || []).filter(n => n !== 32);
        for (const p of pages) {
            if (qrPages.includes(p.n)) p.qr = true;
        }
        const r = adfilter.scanPages({ gid: 'sample-f', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.deepStrictEqual(r.removed, prof.expectRemove,
            `第 32 页二维码漏检时应靠 gap 机制救回全部 7 页，实际 ${r.removed.join(',') || '无'}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('广告页识别：页数过少不扫描（护栏）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-short-'));
    try {
        const pages = buildAdSample(dir, [
            [1280, 1800], [1280, 1800], [1280, 1800], [1280, 1800], [800, 600]
        ]);
        const r = adfilter.scanPages({ gid: '1', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.strictEqual(r.verdict, 'skip', '少于 8 页应跳过');
        assert.ok(/少于/.test(r.reason || ''), '应说明原因');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('广告页识别：删除后剩余页数不足则放弃（保底护栏）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-keep-'));
    try {
        const spec = [];
        for (let i = 0; i < 4; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 8; i++) spec.push([800, 1100]);
        const pages = buildAdSample(dir, spec);
        const r = adfilter.scanPages({ gid: '1', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.strictEqual(r.verdict, 'skip', '删 8 页只剩 4 页，应放弃');
        assert.deepStrictEqual(r.removed, [], '不得返回待删页');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('广告页识别：动态窗口扩展（末尾广告多于初始 8 页）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-expand-'));
    try {
        const spec = [];
        for (let i = 0; i < 12; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 8; i++) spec.push([900, 1200]);
        const pages = buildAdSample(dir, spec);
        const r = adfilter.scanPages({ gid: '1', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.deepStrictEqual(r.removed, [13, 14, 15, 16, 17, 18, 19, 20], '应命中末尾 8 页');
        assert.ok(r.windowSize >= 10, `窗口应从 8 动态扩展到 10（实际 ${r.windowSize}）`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('广告页识别：detect 只标记不动文件；auto 移入 _ads 且可回滚', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-data-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-run-'));
    try {
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 3; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);
        const task = { id: 't1', gid: '111', meta: { hasAdsTag: true } };
        const mkCfg = (mode) => ({
            file: path.join(dataDir, 'config.json'),
            get: (k) => (k === 'adFilterMode' ? mode : undefined)
        });

        const d = await adfilter.run({ dir, task, cfg: mkCfg('detect'), dataDir });
        assert.deepStrictEqual(d.candidate, [11, 12, 13], 'detect 应给出候选页');
        assert.deepStrictEqual(d.removed, [], 'detect 不得删除');
        assert.ok(fs.existsSync(path.join(dir, '13.png')), 'detect 模式文件必须原样保留');

        const a = await adfilter.run({ dir, task, cfg: mkCfg('auto'), dataDir });
        assert.deepStrictEqual(a.removed, [11, 12, 13], 'auto 应移除 3 页');
        assert.ok(!fs.existsSync(path.join(dir, '13.png')), '主目录不应再有被移除的页');
        assert.ok(fs.existsSync(path.join(dir, adfilter.ADS_DIR, '13.png')), '被移除页应备份在 _ads/');

        const rr = adfilter.restoreFromAds(dir);
        assert.strictEqual(rr.restored.length, 3, '回滚应恢复 3 页');
        assert.ok(fs.existsSync(path.join(dir, '13.png')), '回滚后页面应回到主目录');
        assert.ok(!fs.existsSync(path.join(dir, adfilter.ADS_DIR)), '_ads 目录清空后应删除');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('广告页识别：指纹库命中可删除尺寸正常的重复广告页', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-lib-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-libbook-'));
    try {
        buildAdSample(dir, Array.from({ length: 20 }, () => [1280, 1800]));
        const sha1 = adfilter.sha1File(path.join(dir, '20.png'));
        const lib = new adfilter.AdLibrary(dataDir);
        lib.addHit(sha1, '9999', 20);     // 模拟"另一本里已确认的广告图"
        lib.save();

        const cfg = { file: path.join(dataDir, 'config.json'), get: (k) => (k === 'adFilterMode' ? 'auto' : undefined) };
        const r = await adfilter.run({
            dir,
            task: { id: 't', gid: '2002', meta: { hasAdsTag: true } },
            cfg,
            dataDir
        });
        assert.deepStrictEqual(r.removed, [20], 'sha1 命中应删除最后一页（即使尺寸与正文一致）');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('广告页识别：gid 白名单跳过扫描', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-wl-'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-wlbook-'));
    try {
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([880, 1240]);
        buildAdSample(dir, spec);

        new adfilter.AdLibrary(dataDir).whitelistGid('3003');
        const cfg = { file: path.join(dataDir, 'config.json'), get: (k) => (k === 'adFilterMode' ? 'auto' : undefined) };
        const r = await adfilter.run({
            dir,
            task: { id: 't', gid: '3003', meta: { hasAdsTag: true } },
            cfg,
            dataDir
        });
        assert.strictEqual(r.verdict, 'skip', '白名单 gid 应跳过');
        assert.deepStrictEqual(r.removed, [], '白名单不得删除任何页');
        assert.ok(fs.existsSync(path.join(dir, '12.png')), '文件应原样保留');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test('广告页移除后重新压缩：zip 不含 _ads 目录且条目数正确', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-zip-'));
    try {
        const dir = path.join(root, 'book');
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([880, 1240]);
        buildAdSample(dir, spec);
        assert.ok(adfilter.moveToAds(dir, '12.png'), '移动最后一页应成功');

        const zipPath = path.join(root, 'out.zip');
        const r = createZipFromDir(dir, zipPath);
        assert.strictEqual(r.entries, 11, '压缩包应含 11 个条目（12 页 − 1 页广告）');
        const dumped = JSON.stringify(readZipEntries(zipPath));
        assert.ok(!dumped.includes('_ads'), '压缩包不得包含 _ads 备份目录');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('广告页备份 TTL：过期 _ads 文件被清理，主目录页面不受影响', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-ttl-'));
    try {
        const book = path.join(root, 'book [111]');
        const adsDir = path.join(book, '_ads');
        fs.mkdirSync(adsDir, { recursive: true });
        fs.writeFileSync(path.join(adsDir, 'old.png'), 'x');
        fs.writeFileSync(path.join(book, '1.png'), 'keep');
        const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
        fs.utimesSync(path.join(adsDir, 'old.png'), old, old);

        const janitor = new FolderJanitor({ dataDir: root, downloadDir: root, logger: new Logger(10) });
        await janitor._tick();
        assert.ok(!fs.existsSync(path.join(adsDir, 'old.png')), '超过保留天数的广告页备份应被清理');
        assert.ok(fs.existsSync(path.join(book, '1.png')), '主目录页面绝不能被清理');
        assert.ok(!fs.existsSync(adsDir), '_ads 清空后应删除该目录');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('API：/api/ads/scan（dry-run）与 /api/ads/rollback（恢复+重压缩）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = 'book [888]';
    try {
        const dir = path.join(env.config.get('downloadDir'), folder);
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 3; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);
        const task = {
            id: 'ads-api', gid: '888', title: 'book', folder, status: 'completed',
            pages: [], total: 13, done: 13, failed: 0, meta: { hasAdsTag: true },
            createdAt: new Date().toISOString()
        };
        env.store.add(task);
        env.config.data.adFilterMode = 'detect';

        const unauth = await fetch(base + '/api/ads/scan', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: task.id })
        });
        assert.ok([401, 403].includes(unauth.status), `未带密钥应被拒绝（实际 ${unauth.status}）`);

        const scan = await fetch(base + '/api/ads/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: task.id })
        });
        const sd = await scan.json();
        assert.strictEqual(scan.status, 200, JSON.stringify(sd));
        assert.deepStrictEqual(sd.candidate, [11, 12, 13], 'scan 应返回候选广告页');
        assert.ok(fs.existsSync(path.join(dir, '13.png')), 'dry-run 不得改动文件');

        // 模拟 auto 已移除（直接移动），再走回滚接口
        for (const n of [11, 12, 13]) assert.ok(adfilter.moveToAds(dir, `${n}.png`));
        task.adsRemoved = 3;
        env.config.data.lrrUrl = '';

        const rb = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: task.id, actions: ['restore', 'rezip'] })
        });
        const rd = await rb.json();
        assert.strictEqual(rb.status, 200, JSON.stringify(rd));
        assert.strictEqual(rd.restored.length, 3, '应恢复 3 页');
        assert.ok(rd.rezip && rd.rezip.entries === 13, `重压缩应含 13 条目（实际 ${rd.rezip && rd.rezip.entries}）`);
        assert.ok(!task.adsRemoved, '回滚后应清除 adsRemoved');
        assert.ok(fs.existsSync(path.join(dir, '13.png')), '页面应恢复到主目录');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('收尾 worker：push 立即返回（不阻塞下载）且串行执行', async () => {
    const order = [];
    const downloader = {
        async finalizeTask(t) {
            order.push('start:' + t.gid);
            await new Promise(r => setTimeout(r, 80));
            order.push('end:' + t.gid);
        }
    };
    const store = { persist() {} };
    const worker = new FinalizeWorker(downloader, store, null);
    const t1 = { gid: 'a' };
    const t2 = { gid: 'b' };

    const t0 = Date.now();
    worker.push(t1, { ok: true, done: 1, failed: 0, total: 1 });
    worker.push(t2, { ok: true, done: 1, failed: 0, total: 1 });
    assert.ok(Date.now() - t0 < 40, 'push 必须立即返回（收尾在后台跑，不阻塞下载队列）');
    assert.strictEqual(t1.status, undefined, 'push 后任务状态由 worker 异步写入');

    await worker.drain();
    assert.strictEqual(t1.status, 'completed', '收尾完成后应置为 completed');
    assert.strictEqual(t2.status, 'completed');
    assert.deepStrictEqual(order, ['start:a', 'end:a', 'start:b', 'end:b'], '收尾必须串行（避免同时压缩/上传抢 IO）');
    assert.strictEqual(t1.finishedAt !== undefined, true, '收尾应写入 finishedAt');
});


test('广告清理任务（本地上传）：扫描候选 → 应用生成干净 zip', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-jobs-'));
    try {
        const srcDir = path.join(root, 'src');
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 3; i++) spec.push([820, 1160]);
        buildAdSample(srcDir, spec);
        const zipPath = path.join(root, 'book.zip');
        createZipFromDir(srcDir, zipPath);
        const buf = fs.readFileSync(zipPath);

        const mgr = new AdsJobManager({ dataDir: path.join(root, 'data'), cacheDays: 7 });
        const job = await mgr.create({ name: 'book.zip', buf });
        assert.strictEqual(job.pages, 13, '应解出 13 页');
        assert.deepStrictEqual(job.candidate, [11, 12, 13], '应识别末尾 3 页为广告候选');

        const applied = mgr.apply(job.id, null);       // 不传 pages → 用候选
        assert.deepStrictEqual(applied.appliedPages, [11, 12, 13]);
        assert.strictEqual(applied.outEntries, 10, '干净 zip 应含 10 个条目');

        const outFile = mgr.filePath(job.id, 'out');
        assert.ok(outFile && fs.existsSync(outFile), '应生成 out.zip');
        assert.strictEqual(readZipEntries(outFile).length, 10, '下载包条目数应为 10');
        assert.ok(mgr.pagePath(job.id, 11), '预览应能取到第 11 页原图');
        assert.strictEqual(mgr.cleanupExpired(), 0, '未过期不应被清理');

        mgr.remove(job.id);
        assert.ok(!fs.existsSync(path.join(root, 'data', 'ads', 'jobs', job.id)), '删除任务应移除目录');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});


test('感知哈希：汉明距离、指纹库匹配与持久化（sharp 缺失时安全降级）', async () => {
    const visuals = require('../src/visuals');
    assert.strictEqual(visuals.hamming('0000000000000000', '0000000000000000'), 0);
    assert.strictEqual(visuals.hamming('0000000000000000', '0000000000000001'), 1);
    assert.strictEqual(visuals.hamming('ffffffffffffffff', '0000000000000000'), 64);
    assert.strictEqual(visuals.hamming('bad', '0000000000000000'), 64, '非法哈希应返回最大距离');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-phash-'));
    try {
        const lib = new adfilter.AdLibrary(root);
        lib.addPhashHit('00000000000000ff', '1001');
        lib.addPhashHit('0000000000000002', '1002');   // 与第一条距离 > 4 → 新建条目
        assert.strictEqual(lib.data.phash.length, 2, '距离大于合并阈值时应新建条目');

        const hit = lib.matchPhash('00000000000000fe', 8);   // 距离 1 → 命中
        assert.ok(hit && hit.gids.includes('1001'), '应命中已收录广告图并记录 gid');
        assert.strictEqual(lib.matchPhash('ffffffffffffffff', 8), null, '距离过大不应命中');
        assert.strictEqual(lib.summary().phashCount, 2);
        lib.save();

        const lib2 = new adfilter.AdLibrary(root);
        assert.ok(lib2.matchPhash('00000000000000fe', 8), '持久化后仍应命中');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }

    if (!visuals.available()) {
        assert.strictEqual(await visuals.dHash(__filename), null, '未安装 sharp 时 dHash 必须安全返回 null');
        assert.strictEqual(visuals.qrAvailable(), false);
    }
});

test('广告判定：phash 库命中可删除"尺寸正常"的重复广告页', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-phashbook-'));
    try {
        buildAdSample(dir, Array.from({ length: 20 }, () => [1280, 1800]));
        const files = adfilter.listPageFiles(dir);
        const pages = files.map((f, i) => {
            const p = adfilter.probePage(dir, f, i + 1);
            if (i === 19) p.libHit = 'phash';     // 模拟 sharp 已算出并命中指纹库
            return p;
        });
        const r = adfilter.scanPages({ gid: '9', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.deepStrictEqual(r.removed, [20], 'phash 命中应判定最后一页为广告');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('API：/api/ads/rollback 的 redownload 动作（删记录 + 重新入队）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads2');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        env.store.add({
            id: 'rd1', gid: '123001', title: 'T', folder: 'T [123001]', status: 'completed',
            pages: [], done: 3, failed: 0, total: 3, adsRemoved: 2, createdAt: new Date().toISOString()
        });
        const res = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: 'rd1', actions: ['redownload'] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.redownload.added, 1, '应重新入队 1 本');
        assert.ok(!env.store.get('rd1'), '旧任务记录应被删除');
        const fresh = env.store.findByGid('123001');
        assert.strictEqual(fresh.length, 1, '应有新的排队任务');
        assert.strictEqual(fresh[0].status, 'queued');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('链路：redownload 重下后新上传成功 → 自动删除 LANraragi 旧版本（DELETE /api/archives/<old>）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('chain');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const oldArcid = '1'.repeat(40);   // 旧版（被误删广告的那份）
        mock.state.lrrMeta[oldArcid] = { title: '旧标题', tags: 'favorite:true, artist:q', summary: '' };
        env.store.add({
            id: 'rd2', gid: '123001', title: '[作者A] 测试本子标题', folder: '[作者A] 测试本子标题 [123001]',
            status: 'completed', pages: [], done: 3, failed: 0, total: 3, adsRemoved: 2,
            lrrUploaded: { arcid: oldArcid, at: new Date().toISOString() },
            createdAt: new Date().toISOString()
        });
        // ① redownload：删旧记录 → 重新入队，且旧 arcid 传给新任务
        const res = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: 'rd2', actions: ['redownload'] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.redownload.oldArcid, oldArcid, '响应应带旧 arcid');
        assert.ok(!env.store.get('rd2'), '旧任务记录应被删除');
        const fresh = env.store.findByGid('123001')[0];
        assert.strictEqual(fresh.lrrOldArcid, oldArcid, '新任务应携带 lrrOldArcid');

        // ② 新任务跑完 → 重新上传（新 arcid）→ 自动 DELETE 旧 arcid
        env.queue.start();
        const task = await waitFor(() => {
            const t = env.store.get(fresh.id);
            return t && ['completed', 'completed_with_errors', 'failed'].includes(t.status) ? t : null;
        }, 20000, '重下任务完成');
        assert.strictEqual(task.status, 'completed');
        assert.ok(task.lrrUploaded && task.lrrUploaded.arcid, '重下后应重新上传 LRR');
        assert.notStrictEqual(task.lrrUploaded.arcid, oldArcid, '新 arcid 应与旧版不同');
        assert.strictEqual(mock.state.lrrDeletes.length, 1, '应删除 LRR 旧版本 1 次');
        assert.strictEqual(mock.state.lrrDeletes[0].arcid, oldArcid, '被删的应是旧 arcid');
        assert.strictEqual(task.lrrOldDeleted, true, '应标记旧版已删除');
        assert.ok(!task.lrrOldArcid, 'lrrOldArcid 字段应清理');
        // 元数据继承：新档回写旧 tags（含 favorite:true）+ source，且回写发生在删除旧档之前
        assert.strictEqual(mock.state.lrrMetaPuts.length, 1, '应把旧档元数据回写到新档');
        const mp = mock.state.lrrMetaPuts[0];
        assert.strictEqual(mp.arcid, task.lrrUploaded.arcid, '应回写到新 arcid');
        assert.ok(mp.tags.includes('favorite:true'), '收藏 tag 应保留');
        assert.ok(mp.tags.includes('source:nhentai.net/g/123001'), '应补上 source tag');
        assert.ok(mp.at <= mock.state.lrrDeletes[0].at, '回写必须早于删除旧档');
        assert.ok(task.lrrMetaInherited && task.lrrMetaInherited.tags.includes('favorite:true'), '任务应记录继承结果');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：rollback 的 lrrReplace 用复数端点 DELETE /api/archives/<old> 删旧并重传', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.zipAfterVerify = true;
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('chain2');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const folder = '[作者A] 测试本子标题 [123001]';
        const zipName = folder + '.zip';
        const dl = env.config.get('downloadDir');
        fs.mkdirSync(dl, { recursive: true });
        fs.writeFileSync(path.join(dl, zipName), Buffer.from('PK\x03\x04fake-zip'));
        const oldArcid = '2'.repeat(40);
        env.store.add({
            id: 'lr1', gid: '123001', title: '[作者A] 测试本子标题', folder, status: 'completed',
            pages: [], done: 3, failed: 0, total: 3, zipFile: zipName,
            lrrUploaded: { arcid: oldArcid, at: new Date().toISOString() },
            createdAt: new Date().toISOString()
        });
        const res = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: 'lr1', actions: ['lrrReplace'] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(mock.state.lrrDeletes.length, 1, '应调用 DELETE 删除旧版本（复数端点）');
        assert.strictEqual(mock.state.lrrDeletes[0].arcid, oldArcid);
        assert.strictEqual(mock.state.lrrUploads.length, 1, '应重新上传新版本');
        assert.ok(d.lrr && d.lrr.uploaded, '应返回上传结果');
    } finally {
        server.close();
        mock.close();
    }
});

/** 换版本（lrrReplace）测试脚手架：起 server + 造 zip + 建带 lrrUploaded 的 completed 任务 */
async function setupLrrReplaceCase(createName) {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create(createName || 'meta');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = '[作者A] 测试本子标题 [123001]';
    const zipName = folder + '.zip';
    const dl = env.config.get('downloadDir');
    fs.mkdirSync(dl, { recursive: true });
    fs.writeFileSync(path.join(dl, zipName), Buffer.from('PK\x03\x04fake-zip'));
    const oldArcid = '2'.repeat(40);
    const newArcid = 'a'.repeat(40);   // mock 上传固定返回
    env.store.add({
        id: 'lr1', gid: '123001', title: '[作者A] 测试本子标题', folder, status: 'completed',
        pages: [], done: 3, failed: 0, total: 3, zipFile: zipName,
        lrrUploaded: { arcid: oldArcid, at: new Date().toISOString() },
        createdAt: new Date().toISOString()
    });
    const doReplace = async () => {
        const res = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: 'lr1', actions: ['lrrReplace'] })
        });
        return { res, d: await res.json() };
    };
    return { mock, env, created, server, base, folder, zipName, oldArcid, newArcid, doReplace };
}

test('LRR 元数据继承（lrrReplace）：删旧前抓旧档 tags/favorite+分类 → 新档回写（tags 合并）+ 回加分类 → 最后才删旧', async () => {
    const c = await setupLrrReplaceCase('inherit');
    try {
        c.mock.state.lrrMeta[c.oldArcid] = { title: '[作者A] 用户改过的标题', tags: 'favorite:true, artist:someone, source:nhentai.net/g/123001', summary: '旧简介' };
        c.mock.state.lrrCats[c.oldArcid] = [
            { id: 'SET_1', name: 'Favorites', search: null },
            { id: 'SET_2', name: '动态搜索', search: 'artist:x' }
        ];
        const { res, d } = await c.doReplace();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.ok(c.mock.state.lrrMetaGets.some(g => g.arcid === c.oldArcid), '应 GET 旧档 metadata');
        assert.strictEqual(c.mock.state.lrrMetaPuts.length, 1, '应回写 1 次 metadata');
        const mp = c.mock.state.lrrMetaPuts[0];
        assert.strictEqual(mp.arcid, c.newArcid, '回写到新 arcid');
        assert.ok(mp.tags.includes('favorite:true'), '收藏 tag 必须保留');
        assert.ok(mp.tags.includes('artist:someone'), '旧自定义 tag 应保留');
        assert.ok(mp.tags.includes('source:nhentai.net/g/123001'), 'source tag 应保留');
        assert.strictEqual(mp.title, '[作者A] 用户改过的标题', '应继承旧 title');
        assert.strictEqual(mp.summary, '旧简介', '应继承旧 summary');
        assert.strictEqual(c.mock.state.lrrCatAdds.length, 1, '只应回加普通分类（动态搜索分类跳过）');
        assert.deepStrictEqual({ cat: c.mock.state.lrrCatAdds[0].cat, archive: c.mock.state.lrrCatAdds[0].archive }, { cat: 'SET_1', archive: c.newArcid });
        assert.strictEqual(c.mock.state.lrrDeletes.length, 1, '仍应删除旧档');
        assert.strictEqual(c.mock.state.lrrDeletes[0].arcid, c.oldArcid);
        assert.ok(mp.at <= c.mock.state.lrrDeletes[0].at, '回写必须早于删旧');
        assert.ok(d.lrrMetaInherited && d.lrrMetaInherited.categoriesAdded.includes('SET_1'), '响应应带回继承结果');
        assert.ok(d.lrrMetaInherited.categoriesSkipped.includes('SET_2'), '动态搜索分类应标为 skipped');
    } finally {
        c.server.close();
        c.mock.close();
    }
});

test('LRR 元数据继承健壮性：旧档 metadata 404（无元数据/已删）→ 跳过继承，仍正常上传并删旧', async () => {
    const c = await setupLrrReplaceCase('meta404');
    try {
        // mock.state.lrrMeta 为空 → GET /metadata 404 → fetchLrrArchiveMeta 返回 null
        const { res, d } = await c.doReplace();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.ok(c.mock.state.lrrMetaGets.some(g => g.arcid === c.oldArcid), '应尝试 GET 旧档 metadata');
        assert.strictEqual(c.mock.state.lrrMetaPuts.length, 0, '404 → 不应回写 metadata');
        assert.strictEqual(c.mock.state.lrrCatAdds.length, 0, '404 → 不应尝试回加分类');
        assert.ok(d.lrr && d.lrr.uploaded && d.lrr.uploaded.arcid, '仍应上传新档');
        assert.strictEqual(c.mock.state.lrrDeletes.length, 1, '仍应删除旧档');
        assert.strictEqual(c.mock.state.lrrDeletes[0].arcid, c.oldArcid);
    } finally {
        c.server.close();
        c.mock.close();
    }
});

test('LRR 元数据继承健壮性：旧版无 PUT /metadata（404）→ 回退 tags?mode=add；分类 423 只记 errors 不影响主流程', async () => {
    const c = await setupLrrReplaceCase('metafb');
    try {
        c.mock.state.lrrMeta[c.oldArcid] = { title: '', tags: 'favorite:true', summary: '' };
        c.mock.state.lrrCats[c.oldArcid] = [{ id: 'SET_9', name: 'Favorites', search: null }];
        c.mock.state.lrrMetaPutFail = 404;   // 旧版 LRR 没有 /metadata PUT
        c.mock.state.lrrCatAddFail = 423;    // 分类被锁（locked）
        const { res, d } = await c.doReplace();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(c.mock.state.lrrMetaPuts.length, 1, '先尝试 PUT metadata（收到 404）');
        assert.strictEqual(c.mock.state.lrrTagAdds.length, 1, '应回退到 PUT /api/archives/<id>/tags');
        assert.strictEqual(c.mock.state.lrrTagAdds[0].mode, 'add', '回退用 mode=add');
        assert.ok(c.mock.state.lrrTagAdds[0].tags.includes('favorite:true'), '回退也带上旧 tags（favorite:true）');
        assert.strictEqual(c.mock.state.lrrCatAdds.length, 1, '分类回加已尝试');
        assert.ok(d.lrrMetaInherited && Array.isArray(d.lrrMetaInherited.errors)
            && d.lrrMetaInherited.errors.some(e => e.includes('423')), '分类 423 应记入 errors');
        assert.strictEqual(c.mock.state.lrrDeletes.length, 1, '失败不阻塞：仍删旧档');
    } finally {
        c.server.close();
        c.mock.close();
    }
});

test('配置开关 lrrInheritMeta=false → 不抓取/不回写元数据，但仍上传新档并删旧', async () => {
    const c = await setupLrrReplaceCase('noinherit');
    try {
        c.env.config.data.lrrInheritMeta = false;
        c.mock.state.lrrMeta[c.oldArcid] = { title: '旧', tags: 'favorite:true', summary: '' };
        const { res, d } = await c.doReplace();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(c.mock.state.lrrMetaGets.length, 0, '关闭开关后不应 GET 旧档元数据');
        assert.strictEqual(c.mock.state.lrrMetaPuts.length, 0, '关闭开关后不应回写 metadata');
        assert.strictEqual(c.mock.state.lrrCatAdds.length, 0, '关闭开关后不应回加分类');
        assert.strictEqual(c.mock.state.lrrDeletes.length, 1, '仍应删除旧档');
    } finally {
        c.server.close();
        c.mock.close();
    }
});

test('API：广告图库「误判广告 重新下载」= 屏蔽指纹 + 重下全部 gid + 收集 LRR 旧版（任务记忆 + 按 gid 搜索）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('lib');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const sha1 = 'a'.repeat(40);
        const dataDir = path.dirname(env.config.file);
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1[sha1] = { hits: 2, firstGid: '123001', lastSeen: new Date().toISOString(), pages: ['123001:39', '123001:40'], pending: false };
        lib.save();
        env.store.add({
            id: 'lib1', gid: '123001', title: '[作者A] 测试本子标题', folder: '[作者A] 测试本子标题 [123001]',
            status: 'completed', pages: [], done: 3, failed: 0, total: 3, adsRemoved: 2,
            lrrUploaded: { arcid: '1'.repeat(40), at: new Date().toISOString() },
            createdAt: new Date().toISOString()
        });
        const res = await fetch(base + '/api/ads/library/redownload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ sha1 })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.deepStrictEqual(d.blocked, [sha1], '应屏蔽该指纹（新响应 blocked 为数组）');
        assert.strictEqual(d.gid, '123001', '应从 pages 提取 gid（旧参数 {sha1} 兼容路径）');
        assert.strictEqual(d.queued, 1, '应重新入队 1 本');
        const lib2 = new adfilter.AdLibrary(dataDir);
        assert.ok(lib2.hasBlockSha1(sha1), '指纹应写入 blocklist（今后不再自动删）');
        assert.ok(!env.store.get('lib1'), '旧任务记录应被删除');
        const fresh = env.store.findByGid('123001')[0];
        assert.ok(fresh && fresh.status === 'queued', '应有新的排队任务');
        const olds = fresh.lrrOldArcids || [];
        assert.ok(olds.includes('1'.repeat(40)), '旧 arcid 应含任务记忆 lrrUploaded.arcid');
        assert.ok(olds.includes('x'.repeat(40)), '旧 arcid 应含 LRR 按 gid 搜到的同 gid 本子（source 标签）');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：广告图库「误判广告 重新下载」新参数 { gid, sha1s } = 只屏蔽勾选的指纹 + 重下该 gid', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('lib2');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const shaA = 'b'.repeat(40), shaB = 'c'.repeat(40);
        const dataDir = path.dirname(env.config.file);
        const nowIso = new Date().toISOString();
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1[shaA] = { hits: 1, lastSeen: nowIso, pages: ['123001:39'], pending: false };
        lib.data.sha1[shaB] = { hits: 1, lastSeen: nowIso, pages: ['123001:40'], pending: false };
        lib.save();
        env.store.add({
            id: 'lib2a', gid: '123001', title: '[作者A] 测试本子标题', folder: '[作者A] 测试本子标题 [123001]',
            status: 'completed', pages: [], done: 3, failed: 0, total: 3, adsRemoved: 2,
            lrrUploaded: { arcid: '2'.repeat(40), at: nowIso },
            createdAt: nowIso
        });
        const res = await fetch(base + '/api/ads/library/redownload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001', sha1s: [shaA] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.gid, '123001');
        assert.deepStrictEqual(d.blocked, [shaA], '只屏蔽勾选的指纹');
        assert.strictEqual(d.queued, 1, '应重新入队 1 本');
        const lib2 = new adfilter.AdLibrary(dataDir);
        assert.ok(lib2.hasBlockSha1(shaA), '勾选的指纹应写入 blocklist');
        assert.ok(!lib2.hasBlockSha1(shaB), '未勾选的指纹不应被屏蔽');
        const fresh = env.store.findByGid('123001')[0];
        assert.ok(fresh && fresh.status === 'queued', '应有新的排队任务');
        const olds = fresh.lrrOldArcids || [];
        assert.ok(olds.includes('2'.repeat(40)), '旧 arcid 应含任务记忆 lrrUploaded.arcid');
        assert.ok(olds.includes('x'.repeat(40)), '旧 arcid 应含 LRR 按 gid 搜到的同 gid 本子（source 标签）');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：广告图库 gidGroups = 按 gid 聚合 + 超过保留期的 gid 不显示且删本地归档（AdLibrary 记录保留）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('lib3');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const dataDir = path.dirname(env.config.file);
        const nowIso = new Date().toISOString();
        const oldIso = new Date(Date.now() - 20 * 86400e3).toISOString();
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1['d'.repeat(40)] = { hits: 1, lastSeen: nowIso, pages: ['706414:39'], pending: false };
        lib.data.sha1['e'.repeat(40)] = { hits: 1, lastSeen: nowIso, pages: ['706414:41'], pending: false };
        lib.data.sha1['f'.repeat(40)] = { hits: 2, lastSeen: nowIso, pages: ['706415:7', '706416:8'], pending: false };
        lib.data.sha1['9'.repeat(40)] = { hits: 1, lastSeen: oldIso, pages: ['706417:3'], pending: false };
        lib.save();
        // 造归档目录：过期 gid + 未过期 gid
        const oldDir = adfilter.archiveDir(dataDir, '706417');
        fs.mkdirSync(oldDir, { recursive: true });
        fs.writeFileSync(path.join(oldDir, 'ad.png'), 'x');
        const keepDir = adfilter.archiveDir(dataDir, '706414');
        fs.mkdirSync(keepDir, { recursive: true });
        fs.writeFileSync(path.join(keepDir, 'ad.png'), 'x');

        const res = await fetch(base + '/api/ads/library', { headers: { 'X-API-Key': created.raw } });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        const groups = d.gidGroups || [];
        const gids = groups.map(g => g.gid).sort();
        assert.deepStrictEqual(gids, ['706414', '706415', '706416'], '过期 gid 不应出现在 gidGroups');
        const g1 = groups.find(g => g.gid === '706414');
        assert.strictEqual(g1.sha1s.length, 2, '706414 应聚合 2 个指纹');
        assert.ok(g1.lastSeen, '每个 gid 应有 lastSeen');
        // 一个指纹跨两个 gid → 两个 gid 都含该 sha1
        for (const g of ['706415', '706416']) {
            const grp = groups.find(x => x.gid === g);
            assert.deepStrictEqual(grp.sha1s, ['f'.repeat(40)]);
        }
        assert.ok(!fs.existsSync(oldDir), '过期 gid 的本地归档目录应被删除');
        assert.ok(fs.existsSync(keepDir), '未过期 gid 的归档目录应保留');
        const lib2 = new adfilter.AdLibrary(dataDir);
        assert.ok(lib2.data.sha1['9'.repeat(40)], 'AdLibrary 指纹记录应保留（只删本地图片）');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：误判广告重下时 gid 仍被已有任务占用（skipped）→ lrrOldArcids 补到现有任务', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('lib4');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const sha1 = 'a'.repeat(40);
        const dataDir = path.dirname(env.config.file);
        const nowIso = new Date().toISOString();
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1[sha1] = { hits: 1, lastSeen: nowIso, pages: ['123001:39'], pending: false };
        lib.save();
        // 两条同 gid 的历史记录：API 删掉 dup1 后，dup2 仍占着 gid → enqueue 返回 skipped
        env.store.add({ id: 'dup1', gid: '123001', title: 'x', folder: 'x [123001]', status: 'completed', pages: [], done: 1, failed: 0, total: 1, createdAt: nowIso });
        env.store.add({ id: 'dup2', gid: '123001', title: 'x', folder: 'x [123001]', status: 'completed', pages: [], done: 1, failed: 0, total: 1, createdAt: nowIso });
        const res = await fetch(base + '/api/ads/library/redownload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001', sha1s: [sha1] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.queued, 0, 'gid 仍被占用 → 不重复入队');
        assert.strictEqual(d.skipped, 1);
        const t2 = env.store.get('dup2');
        assert.ok(t2 && (t2.lrrOldArcids || []).includes('x'.repeat(40)), 'skipped 时也应把 LRR 搜到的旧 arcid 补到现有任务');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：误判广告写入持久化日志 data/ads/misjudge.jsonl（gid + 指纹上下文）+ GET /api/ads/library/misjudge-log 可读', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    env.config.data.lrrUrl = `http://127.0.0.1:${mock.port}`;
    env.config.data.lrrApiKey = 'secret';
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('mjlog');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const shaA = 'b'.repeat(40);
        const dataDir = path.dirname(env.config.file);
        const nowIso = new Date().toISOString();
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1[shaA] = { hits: 2, firstGid: '123001', lastSeen: nowIso, pages: ['123001:39', '123001:40'], pending: false };
        lib.save();
        const res = await fetch(base + '/api/ads/library/redownload', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001', sha1s: [shaA] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.misjudgeLogged, true, '响应应标记已写误判日志');
        const logFile = path.join(dataDir, 'ads', 'misjudge.jsonl');
        assert.ok(fs.existsSync(logFile), '应生成 data/ads/misjudge.jsonl（持久化）');
        const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(x => JSON.parse(x));
        assert.strictEqual(lines.length, 1, '应写入 1 条记录');
        const rec = lines[0];
        assert.strictEqual(rec.gid, '123001', '记录应含本子 gid');
        assert.strictEqual(rec.via, 'redownload');
        assert.ok(rec.at, '应含时间戳');
        assert.deepStrictEqual(rec.sha1s, [shaA], '记录应含被屏蔽指纹');
        assert.strictEqual(rec.items.length, 1);
        assert.strictEqual(rec.items[0].sha1, shaA);
        assert.strictEqual(rec.items[0].hits, 2, '应记录命中次数（供算法调优）');
        assert.ok(rec.items[0].pages.includes('123001:39'), '应记录命中页码上下文');

        const r2 = await fetch(base + '/api/ads/library/misjudge-log', { headers: { 'X-API-Key': created.raw } });
        const d2 = await r2.json();
        assert.strictEqual(r2.status, 200, JSON.stringify(d2));
        assert.strictEqual(d2.count, 1, '读数应返回 1 条');
        assert.strictEqual(d2.items[0].gid, '123001');
        const noAuth = await fetch(base + '/api/ads/library/misjudge-log');
        assert.strictEqual(noAuth.status, 401, '未鉴权应 401');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：广告图库「清空记录」= 清空命中记录（gidGroups 空）+ 指纹保留（仍参与判定）；GET 返回 405', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('clear');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const sha1 = 'd'.repeat(40);
        const dataDir = path.dirname(env.config.file);
        const nowIso = new Date().toISOString();
        const lib = new adfilter.AdLibrary(dataDir);
        lib.data.sha1[sha1] = { hits: 3, firstGid: '706414', lastSeen: nowIso, pages: ['706414:39'], pending: false };
        lib.save();

        const before = await (await fetch(base + '/api/ads/library', { headers: { 'X-API-Key': created.raw } })).json();
        assert.strictEqual(before.gidGroups.length, 1, '清空前应有 1 个 gid 卡片');

        const res = await fetch(base + '/api/ads/library/clear', {
            method: 'POST', headers: { 'X-API-Key': created.raw }
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.cleared, 1, '应清 1 个指纹的命中记录');

        const lib2 = new adfilter.AdLibrary(dataDir);
        assert.ok(lib2.data.sha1[sha1], '指纹本身不应被删除（仍保留在指纹库）');
        assert.strictEqual(lib2.data.sha1[sha1].pages.length, 0, '命中记录 pages 应清空');
        assert.strictEqual(lib2.data.sha1[sha1].lastSeen, null, 'lastSeen 应清空');
        assert.strictEqual(lib2.data.sha1[sha1].hits, 3, 'hits（历史计数）保留');
        assert.strictEqual(lib2.hasSha1(sha1), true, '指纹仍参与广告识别判定');

        const after = await (await fetch(base + '/api/ads/library', { headers: { 'X-API-Key': created.raw } })).json();
        assert.strictEqual(after.gidGroups.length, 0, '清空后 gidGroups 应为空（图库列表清空）');
        assert.strictEqual(after.items.length, 1, '指纹条目仍在 items 中（指纹不清空）');

        // 幂等：再清一次 cleared=0
        const again = await (await fetch(base + '/api/ads/library/clear', { method: 'POST', headers: { 'X-API-Key': created.raw } })).json();
        assert.strictEqual(again.cleared, 0, '重复清空应 cleared=0（幂等）');

        // 方法校验：GET 返回 405（POST-only）
        const g = await fetch(base + '/api/ads/library/clear', { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(g.status, 405, 'GET 访问 POST-only 接口应 405');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('广告页归档：压缩删文件夹前归档 _ads，目录已删也能从归档回滚', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-archive-'));
    try {
        const dataDir = path.join(root, 'data');
        const dir = path.join(root, 'book [777]');
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);
        assert.ok(adfilter.moveToAds(dir, '11.png') && adfilter.moveToAds(dir, '12.png'));

        const arch = adfilter.archiveAds(dir, '777', dataDir);
        assert.strictEqual(arch.moved.length, 2, '应归档 2 页广告');
        assert.ok(!fs.existsSync(path.join(dir, adfilter.ADS_DIR)), '_ads 清空后应删除');

        fs.rmSync(dir, { recursive: true, force: true });     // 模拟压缩后删掉整个本子目录
        assert.ok(!fs.existsSync(dir));

        const r = adfilter.restoreFromArchive(dir, '777', dataDir);
        assert.strictEqual(r.restored.length, 2, '应从归档恢复 2 页');
        assert.ok(fs.existsSync(path.join(dir, '11.png')) && fs.existsSync(path.join(dir, '12.png')));
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('janitor：data/ads/archive 里的过期归档同样按 TTL 清理', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-arch-ttl-'));
    try {
        const gidDir = path.join(root, 'ads', 'archive', '123');
        fs.mkdirSync(gidDir, { recursive: true });
        fs.writeFileSync(path.join(gidDir, 'old.png'), 'x');
        const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
        fs.utimesSync(path.join(gidDir, 'old.png'), old, old);

        const janitor = new FolderJanitor({ dataDir: root, downloadDir: root, logger: new Logger(10) });
        await janitor._tick();
        assert.ok(!fs.existsSync(path.join(gidDir, 'old.png')), '过期归档应被清理');
        assert.ok(!fs.existsSync(gidDir), '空归档目录应删除');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('API 回滚：目录已删时自动从 zip 重建 + 归档恢复广告页并重压缩', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads3');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = 'book [889]';
    try {
        const dl = env.config.get('downloadDir');
        const dir = path.join(dl, folder);
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);

        for (const n of [11, 12]) assert.ok(adfilter.moveToAds(dir, `${n}.png`));
        adfilter.archiveAds(dir, '889', env.tmp);              // 归档（模拟压缩前的动作）
        createZipFromDir(dir, path.join(dl, `${folder}.zip`)); // 干净 zip（10 页）
        fs.rmSync(dir, { recursive: true, force: true });      // 模拟 keepFolderAfterZip=false

        env.store.add({
            id: 'rb1', gid: '889', title: 'book', folder, status: 'completed',
            pages: [], done: 10, failed: 0, total: 10, adsRemoved: 2, createdAt: new Date().toISOString()
        });

        const res = await fetch(base + '/api/ads/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ taskId: 'rb1', actions: ['restore', 'rezip'] })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.restored.length, 2, '应从归档恢复 2 页');
        assert.ok(d.rezip && d.rezip.entries === 12, `重压缩应为 12 条目（实际 ${d.rezip && d.rezip.entries}）`);
        assert.ok(!env.store.get('rb1').adsRemoved, '回滚后应清除 adsRemoved');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('广告图库：_ads 已归档（本子目录已删）后仍能从 archive 取到预览图', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads4');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = 'book [890]';
    try {
        const dl = env.config.get('downloadDir');
        const dir = path.join(dl, folder);
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);

        assert.ok(adfilter.moveToAds(dir, '11.png'));
        const sha1 = adfilter.sha1File(path.join(dir, adfilter.ADS_DIR, '11.png'));
        const lib = new adfilter.AdLibrary(env.tmp);
        lib.addHit(sha1, '890', 11);
        lib.save();

        adfilter.archiveAds(dir, '890', env.tmp);            // 模拟 finalize：归档
        fs.rmSync(dir, { recursive: true, force: true });    // 模拟压缩后删目录

        env.store.add({
            id: 'lib1', gid: '890', title: 'book', folder, status: 'completed',
            pages: [], createdAt: new Date().toISOString()
        });

        const r1 = await fetch(base + '/api/ads/library', { headers: { 'X-API-Key': created.raw } });
        const d1 = await r1.json();
        assert.ok(
            (d1.items || []).some(i => i.sha1 === sha1 && i.gids.includes('890')),
            '图库应列出该指纹及命中的 gid'
        );

        const r2 = await fetch(base + `/api/ads/library/${sha1}/preview`, { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(r2.status, 200, '应从 data/ads/archive 取到预览图');
        const buf = Buffer.from(await r2.arrayBuffer());
        assert.ok(buf.length > 100, '预览图内容不应为空');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('广告白名单：加入与移除（回滚后想恢复该本自动清理时用）', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-wl2-'));
    try {
        const lib = new adfilter.AdLibrary(root);
        lib.whitelistGid('12345');
        assert.ok(lib.isGidWhitelisted('12345'), '应加入白名单');
        assert.strictEqual(lib.summary().whitelistCount, 1);

        assert.strictEqual(lib.unwhitelistGid('12345'), true, '应移除成功');
        assert.strictEqual(lib.isGidWhitelisted('12345'), false, '移除后不再是白名单');
        assert.strictEqual(lib.unwhitelistGid('not-exist'), false, '不存在时返回 false');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});


test('广告判定：广告块内夹 1 页弱特征页（无二维码且尺寸接近正文）也应整块移除', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-gap-'));
    try {
        // 20 页：1-15 正文；16,17 广告；18 尺寸接近正文（弱特征）；19,20 广告
        const spec = [];
        for (let i = 0; i < 15; i++) spec.push([1280, 1800]);
        spec.push([900, 1200], [900, 1200], [1268, 1800], [900, 1200], [900, 1200]);
        const pages = buildAdSample(dir, spec);
        const r = adfilter.scanPages({ gid: '1', pages, opts: { mode: 'detect', hasAdsTag: true } });
        assert.deepStrictEqual(r.removed, [16, 17, 18, 19, 20],
            '被广告包围的低分页应一并移除（实测样例 701535 就是这种情形）');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('detect 模式：收录疑似指纹（pending）并复制到归档供广告图库预览', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-pending-'));
    try {
        const dataDir = path.join(root, 'data');
        const dir = path.join(root, 'book [901]');
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);

        const mkCfg = (mode) => ({ file: path.join(dataDir, 'config.json'), get: (k) => (k === 'adFilterMode' ? mode : undefined) });
        const r = await adfilter.run({
            dir, task: { id: 't', gid: '901', meta: { hasAdsTag: true } }, cfg: mkCfg('detect'), dataDir
        });
        assert.deepStrictEqual(r.candidate, [11, 12], 'detect 应给出候选页');
        assert.strictEqual(r.scan.collected, 2, '应收录 2 条疑似指纹');
        assert.ok(fs.existsSync(path.join(dir, '11.png')), 'detect 模式不得删除原文件');

        const lib = new adfilter.AdLibrary(dataDir);
        assert.strictEqual(lib.summary().pendingCount, 2, '应记为疑似');
        assert.strictEqual(lib.summary().fingerprintCount, 0, '疑似不计入已确认');
        const sha1 = adfilter.sha1File(path.join(dir, '11.png'));
        assert.strictEqual(lib.hasSha1(sha1), false, 'pending 指纹不参与自动判定（避免错误传播）');

        const arch = adfilter.archiveDir(dataDir, '901');
        assert.ok(fs.existsSync(path.join(arch, '11.png')), '应复制一份到归档供图库预览');

        const r2 = await adfilter.run({
            dir, task: { id: 't', gid: '901', meta: { hasAdsTag: true } }, cfg: mkCfg('auto'), dataDir
        });
        assert.deepStrictEqual(r2.removed, [11, 12], 'auto 应移除候选页');
        assert.strictEqual(new adfilter.AdLibrary(dataDir).hasSha1(sha1), true, 'auto 后该指纹升级为已确认');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});


test('API：/api/ads/rescan 可从已下载 zip 重新提取广告页并补齐图库预览', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads5');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const folder = 'book [902]';
    try {
        const dl = env.config.get('downloadDir');
        const dir = path.join(dl, folder);
        const spec = [];
        for (let i = 0; i < 10; i++) spec.push([1280, 1800]);
        for (let i = 0; i < 2; i++) spec.push([820, 1160]);
        buildAdSample(dir, spec);
        createZipFromDir(dir, path.join(dl, `${folder}.zip`));
        fs.rmSync(dir, { recursive: true, force: true });     // 模拟目录已删、只剩 zip

        env.store.add({
            id: 'rs2', gid: '902', title: 'book', folder, status: 'completed',
            pages: [], createdAt: new Date().toISOString()
        });

        const res = await fetch(base + '/api/ads/rescan', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '902' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.deepStrictEqual(d.candidate, [11, 12], '应重新识别出末尾 2 页广告');
        assert.strictEqual(d.collected, 2, '应收录 2 条指纹');

        const lib = new adfilter.AdLibrary(env.tmp);
        assert.strictEqual(lib.summary().pendingCount, 2, '应记为疑似指纹');
        const archDir = adfilter.archiveDir(env.tmp, '902');
        assert.strictEqual(fs.readdirSync(archDir).length, 2, '归档里应有 2 张预览图');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('API：/api/ads/fetch-previews 按广告页码从 CDN 重抓预览图（zip 里没有广告页）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads6');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        env.store.add({
            id: 'fp1', gid: '123001', title: 'book', folder: 'book [123001]', status: 'completed',
            pages: [], meta: { mediaId: '900001', numPages: 3, extMap: ['jpg', 'png', 'webp'], hasAdsTag: true },
            adsScan: { mode: 'auto', verdict: 'ads', candidate: [2, 3], removed: [2, 3] },
            createdAt: new Date().toISOString()
        });

        const res = await fetch(base + '/api/ads/fetch-previews', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.fetched, 2, '应重抓 2 页（按 extMap 使用 png/webp 后缀）');
        assert.deepStrictEqual(d.pages, [2, 3]);

        const archDir = adfilter.archiveDir(env.tmp, '123001');
        assert.strictEqual(fs.readdirSync(archDir).length, 2, '归档里应有 2 张预览图');
        const lib = new adfilter.AdLibrary(env.tmp);
        assert.strictEqual(lib.summary().pendingCount, 2, '应收录为疑似指纹');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('尺寸解析鲁棒性：大 EXIF 的 JPEG 回退读取、AVIF/BMP 也能取到尺寸', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-fmt-'));
    try {
        // 1) BMP（构造合法头：宽 800 / 高 1200）
        const bmp = Buffer.alloc(54);
        bmp.write('BM', 0, 'latin1');
        bmp.writeUInt32LE(54, 2);
        bmp.writeUInt32LE(54, 10);
        bmp.writeInt32LE(800, 18);
        bmp.writeInt32LE(1200, 22);
        fs.writeFileSync(path.join(dir, '1.bmp'), bmp);
        const s1 = adfilter.parseSize(bmp);
        assert.strictEqual(s1.type, 'bmp');
        assert.strictEqual(s1.w, 800);
        assert.strictEqual(s1.h, 1200);

        // 2) 大 EXIF 的 JPEG：SOF 被两段共 80KB 的 APP1 推到 64KB 之后
        const mkApp1 = (n) => {
            const s = Buffer.alloc(n + 4);
            s.writeUInt16BE(0xFFE1, 0);
            s.writeUInt16BE(n + 2, 2);
            s.fill(0x20, 4);
            return s;
        };
        const sof = Buffer.alloc(19);
        sof.writeUInt16BE(0xFFC0, 0);
        sof.writeUInt16BE(17, 2);
        sof[4] = 8;
        sof.writeUInt16BE(1200, 5);   // height
        sof.writeUInt16BE(900, 7);    // width
        sof[9] = 3;
        const bigJpg = Buffer.concat([
            Buffer.from([0xFF, 0xD8]), mkApp1(40000), mkApp1(40000), sof, Buffer.from([0xFF, 0xD9])
        ]);
        fs.writeFileSync(path.join(dir, '2.jpg'), bigJpg);
        assert.strictEqual(adfilter.parseSize(bigJpg.slice(0, 64 * 1024)).w, 0, '前 64KB 应解析不到（验证回退路径）');
        const p2 = adfilter.probePage(dir, '2.jpg', 2);
        assert.strictEqual(p2.w, 900, 'probePage 应回退读更大窗口并取到宽度');
        assert.strictEqual(p2.h, 1200);

        // 3) AVIF（本机 sharp 支持时生成真实文件）
        let avif = null;
        try {
            avif = await require('sharp')({
                create: { width: 640, height: 960, channels: 3, background: '#334455' }
            }).avif().toBuffer();
        } catch (e) {
            avif = null;
        }
        if (avif) {
            const s3 = adfilter.parseSize(avif);
            assert.strictEqual(s3.type, 'avif');
            assert.strictEqual(s3.w, 640);
            assert.strictEqual(s3.h, 960);
        }
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


test('API：fetch-previews 无 adsScan 时回退图库页码，并自动尝试多个后缀', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads7');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 旧任务：没有 adsScan、meta 里也没有 extMap（后缀只能回退尝试）
        env.store.add({
            id: 'fp2', gid: '123001', title: 't', folder: 't [123001]', status: 'completed',
            pages: [], meta: { mediaId: '900001', numPages: 3 },
            createdAt: new Date().toISOString()
        });
        // 图库里记录了这个本子的广告页（gid:page）
        const lib = new adfilter.AdLibrary(env.tmp);
        lib.addHit('sha-fake-2', '123001', 2);
        lib.addHit('sha-fake-3', '123001', 3);
        lib.save();

        // 让 .jpg 在全部节点都 404，逼它回退到 .webp
        mock.plan('cdn1|2.jpg', '404');
        mock.plan('cdn2|2.jpg', '404');
        mock.plan('cdn1|3.jpg', '404');
        mock.plan('cdn2|3.jpg', '404');

        const res = await fetch(base + '/api/ads/fetch-previews', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.fetched, 2, '页码应回退到图库记录并成功抓取 2 页');
        assert.deepStrictEqual(d.pages, [2, 3]);

        const files = fs.readdirSync(adfilter.archiveDir(env.tmp, '123001')).sort();
        assert.deepStrictEqual(files, ['2.webp', '3.webp'], 'jpg 404 后应自动回退到 webp 后缀');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('API：GET 访问 POST-only 接口返回 405（避免"接口不存在"误导排障）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('m405');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const res = await fetch(base + '/api/ads/fetch-previews', { headers: { 'X-API-Key': created.raw } });
        const d = await res.json();
        assert.strictEqual(res.status, 405, JSON.stringify(d));
        assert.ok(/仅支持 POST/.test(d.error || ''), '错误信息应说明仅支持 POST');

        // 不存在的路径仍是 404
        const nf = await fetch(base + '/api/ads/not-exist', { headers: { 'X-API-Key': created.raw } });
        assert.strictEqual(nf.status, 404, '真正不存在的接口仍返回 404');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});

test('API：/api/health 公开可访问（Docker HEALTHCHECK 探活用），其它 /api/* 仍需鉴权', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    keys.create('health');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 不带任何 API Key / 会话（Docker HEALTHCHECK、compose healthcheck 均为无凭证探活）
        const res = await fetch(base + '/api/health');
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.ok, true, '应返回 ok:true');
        assert.strictEqual(d.status, 'ok');
        assert.strictEqual(typeof d.version, 'string', '应返回 version');
        assert.ok(Number.isFinite(d.uptimeSec), '应返回 uptimeSec');
        // 其它 /api/* 仍需鉴权
        const guarded = await fetch(base + '/api/tasks');
        assert.strictEqual(guarded.status, 401, '其它 /api/* 仍需鉴权');
    } finally {
        server.close();
        mock.close();
    }
});

test('API：/api/ads/capabilities 公开可访问（部署排障用）并声明能力', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    keys.create('caps');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 不带任何 API Key / 会话 —— 排障时浏览器直接访问就能判断进程是否更新
        const res = await fetch(base + '/api/ads/capabilities');
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(typeof d.version, 'string');
        assert.ok(d.features && d.features.library, '应声明图库能力');
        assert.ok(d.features.fetchPreviews, '应声明 fetch-previews 能力（前端依赖它判断后端是否旧版）');
        assert.ok(d.features.rescan, '应声明 rescan 能力');
        assert.strictEqual(typeof d.features.sharp, 'boolean', '应暴露 sharp 是否可用');
        assert.strictEqual(typeof d.features.qr, 'boolean', '应暴露二维码检出是否可用');

        // 其它 /api/* 仍需鉴权
        const guarded = await fetch(base + '/api/ads/library');
        assert.strictEqual(guarded.status, 401, '图库接口仍需鉴权');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('fetch-previews：任务记录已被删除（只剩图库页码）时仍能回填预览', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads8');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 关键：store 里**没有**该 gid 的任务（模拟用户点过「清空已下载」）
        assert.strictEqual(env.store.findByGid('123001').length, 0, '前置条件：任务记录应为空');

        // 图库里仍有该本的广告页记录
        const lib = new adfilter.AdLibrary(env.tmp);
        lib.addHit('sha-x-2', '123001', 2);
        lib.addHit('sha-x-3', '123001', 3);
        lib.save();

        const res = await fetch(base + '/api/ads/fetch-previews', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.fetched, 2, '页码来自图库、media_id 从源站补取，应成功抓取 2 页');
        assert.deepStrictEqual(d.pages, [2, 3]);

        const files = fs.readdirSync(adfilter.archiveDir(env.tmp, '123001')).sort();
        assert.strictEqual(files.length, 2, '归档里应有 2 张预览图');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('API：/api/nh/test 校验 nhentai API Key（未配置时明确提示且不发起请求）', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('nhtest');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const res = await fetch(base + '/api/nh/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ apiKey: '' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 200, JSON.stringify(d));
        assert.strictEqual(d.ok, false);
        assert.ok(/未配置 API Key/.test(d.error || ''), '空 Key 应明确提示未配置（且不发起网络请求）');

        // 未带密钥访问该接口仍应 401（业务接口需鉴权）
        const unauth = await fetch(base + '/api/nh/test', { method: 'POST' });
        assert.strictEqual(unauth.status, 401, '校验接口本身需要鉴权');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});


test('fetch-previews：图库无该 gid 页码时返回 400 并带可定位诊断', async () => {
    const mock = await createMockSite(GALLERY_1);
    const env = makeEnv(mock);
    const keys = new KeyStore(env.tmp, env.logger);
    const created = keys.create('ads9');
    const handler = createHandler({
        config: env.config, store: env.store, keys, queue: env.queue,
        logger: env.logger, downloader: env.downloader
    });
    const server = http.createServer((req, res) => handler(req, res).catch(() => { res.writeHead(500); res.end(); }));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        // 图库里只有**其它** gid 的记录；任务记录也不存在
        const lib = new adfilter.AdLibrary(env.tmp);
        lib.addHit('sha-other', '999999', 5);
        lib.save();

        const res = await fetch(base + '/api/ads/fetch-previews', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': created.raw },
            body: JSON.stringify({ gid: '123001' })
        });
        const d = await res.json();
        assert.strictEqual(res.status, 400, JSON.stringify(d));
        assert.ok(d.diagnostic, '应返回 diagnostic 便于定位');
        assert.strictEqual(d.diagnostic.libraryRecords, 1, '诊断应报告库记录总数');
        assert.strictEqual(d.diagnostic.matchedRecords, 0, '诊断应报告命中 gid 的记录数');
        assert.strictEqual(d.diagnostic.hasTask, false, '诊断应报告任务是否存在');
        assert.ok(/命中 gid 123001 的 0 条/.test(d.error), '错误信息应包含命中数量');
    } finally {
        server.close();
        await env.queue.stop();
        mock.close();
    }
});
test('配置防呆：API Key 误填进「v2 API 模板」框会被自动迁移到 nhApiKey', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nh-keymig-'));
    const KEY = 'nhk_abcdEFGH1234567890abcdef';
    fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ apiUrlTemplate: KEY }), 'utf8');
    const cfg = new Config(tmp);
    assert.strictEqual(cfg.get('apiUrlTemplate'), '', '「v2 API 模板」应被清空');
    assert.strictEqual(cfg.get('nhApiKey'), KEY, 'API Key 应被迁移到 nhApiKey');
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
    assert.strictEqual(saved.apiUrlTemplate, '', '迁移结果应持久化（模板清空）');
    assert.strictEqual(saved.nhApiKey, KEY, '迁移结果应持久化（Key 写入）');

    // 已有 nhApiKey 时不能被覆盖
    fs.writeFileSync(path.join(tmp, 'config.json'),
        JSON.stringify({ apiUrlTemplate: KEY, nhApiKey: 'nhk_existing_key_123456' }), 'utf8');
    const cfg2 = new Config(tmp);
    assert.strictEqual(cfg2.get('nhApiKey'), 'nhk_existing_key_123456', '已有 Key 时不应被覆盖');
    assert.strictEqual(cfg2.get('apiUrlTemplate'), '', '非法模板仍应被清空');
});

test('v2 模板防呆：形如 API Key 的值不会拼进 fetch URL（回退官方 v2）', async () => {
    const warns = [];
    const logger = { warn: m => warns.push(String(m)) };
    const stub = v => ({ get: k => (k === 'apiUrlTemplate' ? v : undefined) });

    assert.strictEqual(resolveApiTemplate(stub('nhk_abcdEFGH1234567890'), logger),
        V2_GALLERIES_TEMPLATE, '形如 Key 的模板应回退官方 v2（否则 fetch 会抛 Failed to parse URL）');
    assert.ok(/API Key 填错了框/.test(warns.join('\n')), '应提示 Key 填错了框');
    assert.strictEqual(resolveApiTemplate(stub(''), logger), V2_GALLERIES_TEMPLATE, '留空应使用官方 v2');
    assert.strictEqual(resolveApiTemplate(stub('nhentai.net/api/v2/galleries/{gid}'), logger),
        V2_GALLERIES_TEMPLATE, '缺少协议的地址也应回退（否则同样是解析失败）');
    assert.strictEqual(resolveApiTemplate(stub('https://example.com/api/{gid}'), logger),
        'https://example.com/api/{gid}', '合法模板应原样使用');
});


/**************************************************************************
 * 运行器
 *************************************************************************/
(async () => {
    let pass = 0;
    let fail = 0;
    console.log('==========================================');
    console.log(' nHentai 下载服务 自动化测试');
    console.log('==========================================');
    for (const t of tests) {
        const t0 = Date.now();
        try {
            await t.fn();
            pass++;
            console.log(`  ✓ ${t.name}  (${Date.now() - t0}ms)`);
        } catch (e) {
            fail++;
            console.error(`  ✗ ${t.name}`);
            console.error('    ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n    ') : e));
        }
    }
    console.log('------------------------------------------');
    console.log(`  通过 ${pass} / ${tests.length}，失败 ${fail}`);
    console.log('==========================================');
    process.exit(fail > 0 ? 1 : 0);
})();

