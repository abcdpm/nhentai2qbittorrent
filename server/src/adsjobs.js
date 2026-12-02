'use strict';
/**
 * 本地压缩包广告清理任务（Web「广告清理」标签页用）
 *
 * 上传方式（零依赖，无需 multipart 解析）：POST /api/ads/jobs?name=<文件名>，body 为 zip 二进制。
 * 目录布局：data/ads/jobs/<jobId>/{in.zip, work/, keep/, out.zip, result.json}
 * 缓存：默认 7 天（adFilterJobDays），由 janitor 每小时巡检清理。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { readJson, atomicWriteJson, nowIso, uuid } = require('./util');
const { readZipEntries, createZipFromDir } = require('./zip');
const adfilter = require('./adfilter');
const visuals = require('./visuals');

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;

/** 解包 zip 中的图片到目录（只取 basename；读一次 zip 避免逐条重读；跳过非图片/隐藏/垃圾文件） */
function extractImagesFromZip(zipPath, outDir) {
    const buf = fs.readFileSync(zipPath);
    const entries = readZipEntries(zipPath);
    const written = [];
    for (const e of entries) {
        if (!e || !e.name || e.name.endsWith('/')) continue;
        const base = path.basename(e.name);
        if (!base || base.startsWith('.')) continue;
        if (!IMAGE_EXT.test(base)) continue;
        const p = e.localOffset;
        if (buf.readUInt32LE(p) !== 0x04034b50) continue;
        const nameLen = buf.readUInt16LE(p + 26);
        const extraLen = buf.readUInt16LE(p + 28);
        const dataStart = p + 30 + nameLen + extraLen;
        const data = buf.slice(dataStart, dataStart + e.compSize);
        let raw;
        try {
            raw = e.method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
        } catch (err) {
            continue;   // 单条目损坏不影响其它页
        }
        fs.writeFileSync(path.join(outDir, base), raw);
        written.push(base);
    }
    return written;
}

class AdsJobManager {
    constructor(opts = {}) {
        this.root = path.join(opts.dataDir || path.join(__dirname, '..', 'data'), 'ads', 'jobs');
        this.cacheDays = Number(opts.cacheDays) > 0 ? Number(opts.cacheDays) : 7;
        this.logger = opts.logger || null;
        fs.mkdirSync(this.root, { recursive: true });
    }

    _dir(id) { return path.join(this.root, String(id)); }
    _metaFile(id) { return path.join(this._dir(id), 'result.json'); }
    _meta(id) { return readJson(this._metaFile(id), null); }

    list() {
        let ids = [];
        try { ids = fs.readdirSync(this.root); } catch (e) { return []; }
        return ids.map(id => this._meta(id)).filter(Boolean)
            .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    }

    get(id) { return this._meta(id); }

    /** 创建任务：保存 zip → 解包图片 → 扫描（只判定，不动文件） */
    async create({ name, buf }) {
        if (!buf || !buf.length) throw new Error('zip 内容为空');
        const id = uuid();
        const dir = this._dir(id);
        const work = path.join(dir, 'work');
        fs.mkdirSync(work, { recursive: true });
        const zipPath = path.join(dir, 'in.zip');
        fs.writeFileSync(zipPath, buf);

        const files = extractImagesFromZip(zipPath, work);
        if (!files.length) {
            fs.rmSync(dir, { recursive: true, force: true });
            throw new Error('压缩包内没有可识别的图片');
        }

        const pages = adfilter.listPageFiles(work).map((f, i) => adfilter.probePage(work, f, i + 1));
        const baseOpts = Object.assign({}, adfilter.AD_DEFAULTS, { mode: 'detect', hasAdsTag: true });

        // 先粗判确定窗口，再对窗口内页面做二维码检出（sharp+jsqr 可用时；实测广告页零误报）
        const draft = adfilter.scanPages({ gid: `job:${id}`, pages, opts: baseOpts });
        const win = draft.windowSize || 0;
        if (win > 0 && visuals.qrAvailable()) {
            for (let i = Math.max(0, pages.length - win); i < pages.length; i++) {
                pages[i].qr = await visuals.hasQrCode(path.join(work, pages[i].file));
            }
        }
        const scan = adfilter.scanPages({ gid: `job:${id}`, pages, opts: baseOpts });

        const meta = {
            id,
            name: String(name || 'upload.zip').slice(0, 200),
            createdAt: nowIso(),
            expiresAt: new Date(Date.now() + this.cacheDays * 86400000).toISOString(),
            pages: pages.length,
            verdict: scan.verdict,
            reason: scan.reason || null,
            windowSize: scan.windowSize || 0,
            candidate: scan.removed || [],
            appliedPages: [],
            outFile: null,
            pageFiles: adfilter.listPageFiles(work),
            scanPages: (scan.pages || []).map(p => ({
                n: p.n,
                w: p.w,
                h: p.h,
                ext: p.ext,
                score: Number((p.score || 0).toFixed(2)),
                sig: p.sig || [],
                selected: !!p.selected
            }))
        };
        atomicWriteJson(this._metaFile(id), meta);
        if (this.logger) {
            this.logger.info(`广告清理任务已创建: ${meta.name}（${meta.pages} 页，疑似广告 ${meta.candidate.length} 页）`);
        }
        return meta;
    }

    /** 按用户勾选生成干净 zip（不修改 work/，可反复调整） */
    apply(id, pages) {
        const meta = this._meta(id);
        if (!meta) throw new Error('任务不存在或已过期');
        const dir = this._dir(id);
        const work = path.join(dir, 'work');
        const list = Array.isArray(pages) ? pages.map(Number).filter(Number.isFinite) : [];
        const removeSet = new Set(list.length ? list : (meta.candidate || []).map(Number));

        const keepDir = path.join(dir, 'keep');
        fs.rmSync(keepDir, { recursive: true, force: true });
        fs.mkdirSync(keepDir, { recursive: true });

        let kept = 0;
        for (const f of adfilter.listPageFiles(work)) {
            const n = parseInt(f, 10);
            if (removeSet.has(n)) continue;
            fs.copyFileSync(path.join(work, f), path.join(keepDir, f));
            kept++;
        }
        if (!kept) throw new Error('不能移除全部页面（至少要保留 1 页）');

        const outPath = path.join(dir, 'out.zip');
        try { fs.rmSync(outPath, { force: true }); } catch (e) { /* ignore */ }
        const r = createZipFromDir(keepDir, outPath);

        meta.appliedPages = [...removeSet].sort((a, b) => a - b);
        meta.outFile = 'out.zip';
        meta.outEntries = r.entries;
        meta.outBytes = r.bytes;
        meta.appliedAt = nowIso();
        atomicWriteJson(this._metaFile(id), meta);
        return meta;
    }

    /** 下载用文件路径（in / out） */
    filePath(id, which) {
        const p = path.join(this._dir(id), which === 'in' ? 'in.zip' : 'out.zip');
        return fs.existsSync(p) ? p : null;
    }

    /** 预览用：某页原图路径 */
    pagePath(id, n) {
        const meta = this._meta(id);
        if (!meta) return null;
        const file = (meta.pageFiles || []).find(x => parseInt(x, 10) === Number(n));
        if (!file) return null;
        const p = path.join(this._dir(id), 'work', file);
        return fs.existsSync(p) ? p : null;
    }

    remove(id) {
        fs.rmSync(this._dir(id), { recursive: true, force: true });
        return true;
    }

    /** 清理过期任务（janitor 每小时调用） */
    cleanupExpired() {
        let ids = [];
        try { ids = fs.readdirSync(this.root); } catch (e) { return 0; }
        const now = Date.now();
        let removed = 0;
        for (const id of ids) {
            const meta = this._meta(id);
            const exp = meta && meta.expiresAt ? Date.parse(meta.expiresAt) : 0;
            if (!meta || (Number.isFinite(exp) && exp > 0 && exp < now)) {
                try { fs.rmSync(this._dir(id), { recursive: true, force: true }); removed++; } catch (e) { /* ignore */ }
            }
        }
        if (removed && this.logger) {
            this.logger.info(`已清理过期广告清理任务 ${removed} 个（保留 ${this.cacheDays} 天）`);
        }
        return removed;
    }
}

module.exports = { AdsJobManager, extractImagesFromZip };
