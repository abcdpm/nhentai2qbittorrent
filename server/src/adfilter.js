'use strict';
/**
 * 汉化组广告页识别与移除（M1：零依赖层）
 *
 * 设计依据（真实样例实测结论）：
 *   1) 广告几乎只出现在本子末尾，且"一旦出现就连片扎堆" → 只扫末尾窗口 + 从末页往前连续判定
 *   2) 广告排版画布与正文不同（宽/高至少一维偏离）→ 尺寸信号是主信号；
 *      但**必须按维度门控**：部分本子正文高度本身就随机（实测样例 hShare 仅 0.16），
 *      若不禁用该维度会导致整本页页命中（灾难性误删）
 *   3) 文件字节密度(Bpp)不可作主信号（实测正文含极低 Bpp 的扉页，比所有广告页都低）
 *   4) 广告页多为独立素材、跨本复用率高 → sha1 库命中直接判广告（也能覆盖非末尾广告）
 *
 * 本文件不依赖第三方库：尺寸靠文件头解析（JPEG/PNG/GIF/WebP），指纹库为 JSON。
 * 可选增强（QR/pHash，需 sharp）留待后续阶段，只要给 page 补 qr/phash 字段即可参与打分。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJson, atomicWriteJson, nowIso } = require('./util');
const visuals = require('./visuals');
const { hamming } = visuals;

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|bmp)$/i;
const HEAD_BYTES = 64 * 1024;     // JPEG 的 SOF 段可能被 EXIF 缩略图推到较后位置
const ADS_DIR = '_ads';

/* ------------------------------------------------------------------ *
 * 图片尺寸解析（只读文件头）
 * ------------------------------------------------------------------ */
function parseSize(buf) {
    if (!buf || buf.length < 16) return { type: '?', w: 0, h: 0 };

    // JPEG：顺序扫描段，找 SOF0/SOF1/SOF2…（排除 C4/C8/CC）
    if (buf[0] === 0xFF && buf[1] === 0xD8) {
        let i = 2;
        while (i + 9 < buf.length) {
            if (buf[i] !== 0xFF) { i++; continue; }
            const m = buf[i + 1];
            if (m === 0xFF) { i++; continue; }                       // 填充字节
            if (m === 0xD8 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
            const len = buf.readUInt16BE(i + 2);
            if (len < 2) break;
            if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
                return { type: 'jpg', h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
            }
            i += 2 + len;
        }
        return { type: 'jpg', w: 0, h: 0 };
    }

    // PNG：IHDR 固定位于偏移 16/20
    if (buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') {
        if (buf.length < 24) return { type: 'png', w: 0, h: 0 };
        return { type: 'png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }

    // GIF：逻辑屏幕宽高（小端）
    if (buf.slice(0, 3).toString('latin1') === 'GIF') {
        return { type: 'gif', w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    }

    // WebP：VP8 / VP8L / VP8X 三种头
    if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
        const c = buf.slice(12, 16).toString('latin1');
        if (c === 'VP8 ') {
            return { type: 'webp', w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
        }
        if (c === 'VP8L') {
            const v = buf.readUInt32LE(21);
            return { type: 'webp', w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
        }
        if (c === 'VP8X') {
            return { type: 'webp', w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
        }
    }

    // AVIF/HEIF：ftyp + meta/iprp/ipco/ispe（ispe payload: version/flags 4B + width 4B + height 4B）
    if (buf.length > 32 && buf.slice(4, 8).toString('latin1') === 'ftyp') {
        const idx = buf.indexOf('ispe', 0, 'latin1');
        if (idx > 0 && idx + 16 <= buf.length) {
            return { type: 'avif', w: buf.readUInt32BE(idx + 8), h: buf.readUInt32BE(idx + 12) };
        }
        return { type: 'avif', w: 0, h: 0 };
    }

    // BMP：BITMAPINFOHEADER 里宽高为 32-bit 小端（高度可能为负表示自上而下）
    if (buf[0] === 0x42 && buf[1] === 0x4D && buf.length > 26) {
        const w = Math.abs(buf.readInt32LE(18));
        const h = Math.abs(buf.readInt32LE(22));
        if (w > 0 && h > 0) return { type: 'bmp', w, h };
    }

    return { type: 'other', w: 0, h: 0 };
}

/** 只读文件头（默认前 64KB）+ 文件大小 */
function readHead(file, len) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const size = fs.fstatSync(fd).size;
        const n = Math.min(len || HEAD_BYTES, size);
        const buf = Buffer.alloc(n);
        if (n > 0) fs.readSync(fd, buf, 0, n, 0);
        return { buf, size };
    } catch (e) {
        return { buf: Buffer.alloc(0), size: 0 };
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
    }
}

function sha1File(file) {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
}

/* ------------------------------------------------------------------ *
 * 统计工具
 * ------------------------------------------------------------------ */
/** 众数（忽略 0/空值）；share 以"全部取值"为分母（含无效值），因此门控更保守 */
function modeOf(values) {
    const list = Array.isArray(values) ? values : [];
    const cnt = new Map();
    for (const v of list) {
        if (v === null || v === undefined || v === '' || v === 0) continue;
        cnt.set(v, (cnt.get(v) || 0) + 1);
    }
    let v = null;
    let best = 0;
    for (const [key, c] of cnt) if (c > best) { v = key; best = c; }
    return { v, share: list.length ? best / list.length : 0, distinct: cnt.size, count: best };
}

function median(nums) {
    const a = (nums || []).filter(n => Number.isFinite(n) && n > 0).sort((x, y) => x - y);
    if (!a.length) return 0;
    const mid = Math.floor(a.length / 2);
    return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/* ------------------------------------------------------------------ *
 * 广告指纹库：data/ads/library.json
 *   sha1          : { "<sha1>": { hits, firstGid, lastSeen, pages:["gid:page"] } }  跨本复用的广告图
 *   blocklistSha1 : 误判过的图（永不自动删）
 *   whitelistGids : 永不扫描的本子
 * ------------------------------------------------------------------ */
class AdLibrary {
    constructor(dataDir) {
        this.dir = path.join(dataDir, 'ads');
        this.file = path.join(this.dir, 'library.json');
        const loaded = readJson(this.file, null);
        const base = { version: 1, sha1: {}, phash: [], blocklistSha1: [], whitelistGids: [] };
        this.data = loaded && typeof loaded === 'object' ? Object.assign(base, loaded) : base;
        if (!this.data.sha1 || typeof this.data.sha1 !== 'object') this.data.sha1 = {};
        if (!Array.isArray(this.data.phash)) this.data.phash = [];
        if (!Array.isArray(this.data.blocklistSha1)) this.data.blocklistSha1 = [];
        if (!Array.isArray(this.data.whitelistGids)) this.data.whitelistGids = [];
    }

    hasSha1(h) {
        const rec = h && this.data.sha1[h];
        return !!(rec && !rec.pending);          // detect 模式收录的"疑似"指纹不参与判定
    }
    hasBlockSha1(h) { return !!(h && this.data.blocklistSha1.includes(h)); }
    isGidWhitelisted(gid) { return this.data.whitelistGids.map(String).includes(String(gid)); }

    /** detect 模式收录"疑似广告"指纹（pending，不参与后续自动判定，仅供图库展示/人工确认） */
    addPending(sha1, gid, page) {
        if (!sha1) return null;
        const rec = this.data.sha1[sha1] || { hits: 0, firstGid: String(gid), lastSeen: null, pages: [] };
        rec.pending = true;
        rec.lastSeen = nowIso();
        const key = `${gid}:${page}`;
        if (!rec.pages.includes(key)) rec.pages.push(key);
        if (rec.pages.length > 200) rec.pages = rec.pages.slice(-200);
        this.data.sha1[sha1] = rec;
        return rec;
    }

    /** 记录一次命中；同一 sha1 跨 ≥2 个不同 gid 即视为"汉化组固定广告图" */
    addHit(sha1, gid, page) {
        if (!sha1) return null;
        const rec = this.data.sha1[sha1] || { hits: 0, firstGid: String(gid), lastSeen: null, pages: [] };
        delete rec.pending;              // auto 确认后从"疑似"升级为已收录
        rec.hits += 1;
        rec.lastSeen = nowIso();
        const key = `${gid}:${page}`;
        if (!rec.pages.includes(key)) rec.pages.push(key);
        if (rec.pages.length > 200) rec.pages = rec.pages.slice(-200);
        this.data.sha1[sha1] = rec;
        return rec;
    }

    /** 这张广告图被哪些 gid 用到（用于图库页/回滚） */
    gidsFor(sha1) {
        const rec = this.data.sha1[sha1];
        if (!rec) return [];
        return [...new Set((rec.pages || []).map(p => String(p).split(':')[0]))];
    }

    /** 匹配感知哈希（汉明距离 ≤ maxDist），返回命中的记录；pending（疑似）不参与判定 */
    matchPhash(h, maxDist) {
        if (!h) return null;
        const limit = Number.isFinite(maxDist) ? Number(maxDist) : 8;
        for (const rec of this.data.phash) {
            if (rec && !rec.pending && hamming(rec.h, h) <= limit) return rec;
        }
        return null;
    }

    /** 记录一次感知哈希命中（距离 ≤4 视为同一张图，合并计数） */
    addPhashHit(h, gid) {
        if (!h) return null;
        const rec = this.matchPhash(h, 4);
        if (rec) {
            delete rec.pending;
            rec.hits = (rec.hits || 0) + 1;
            rec.lastSeen = nowIso();
            if (!Array.isArray(rec.gids)) rec.gids = [];
            if (gid && !rec.gids.includes(String(gid))) rec.gids.push(String(gid));
            return rec;
        }
        const item = { h, hits: 1, gids: gid ? [String(gid)] : [], lastSeen: nowIso() };
        this.data.phash.push(item);
        if (this.data.phash.length > 5000) this.data.phash = this.data.phash.slice(-5000);
        return item;
    }

    whitelistGid(gid) {
        const g = String(gid);
        if (!this.data.whitelistGids.includes(g)) this.data.whitelistGids.push(g);
        this.save();
    }

    /** 移出白名单（回滚后想恢复该本子的自动清理时用） */
    unwhitelistGid(gid) {
        const g = String(gid);
        const before = this.data.whitelistGids.length;
        this.data.whitelistGids = this.data.whitelistGids.filter(x => String(x) !== g);
        if (this.data.whitelistGids.length !== before) this.save();
        return before !== this.data.whitelistGids.length;
    }

    blockSha1(h) {
        if (h && !this.data.blocklistSha1.includes(h)) this.data.blocklistSha1.push(h);
        this.save();
    }

    save() {
        atomicWriteJson(this.file, this.data);
    }

    summary() {
        const keys = Object.keys(this.data.sha1);
        const pending = keys.filter(k => this.data.sha1[k] && this.data.sha1[k].pending).length;
        return {
            version: this.data.version,
            fingerprintCount: keys.length - pending,   // 已确认（auto 移除过）
            pendingCount: pending,                     // detect 模式收录的疑似
            phashCount: (this.data.phash || []).length,
            blocklistCount: this.data.blocklistSha1.length,
            whitelistCount: this.data.whitelistGids.length
        };
    }
}

/* ------------------------------------------------------------------ *
 * 打分与判定
 * ------------------------------------------------------------------ */

/** 默认参数（均可被 config 覆盖） */
const AD_DEFAULTS = {
    mode: 'auto',
    minPages: 8,          // 少于该页数不扫（护栏）
    windowStart: 8,       // 带 extraneous ads 标签的初始窗口
    windowNoTag: 4,       // 不带标签的初始窗口（广告概率低 → 更保守）
    windowMax: 20,        // 动态扩展上限
    minScore: 0.8,        // 直接判定阈值
    chainScore: 0.5,      // 连片判定的单页阈值（需相邻页也 ≥ 该值）
    dimShareMin: 0.6,     // 维度门控：众数占比低于该值则禁用该维度的尺寸信号
    widthDev: 0.03,       // 宽度偏离阈值（相对）
    heightDev: 0.08,      // 高度偏离阈值（相对）
    keepPages: 5,         // 至少保留页数
    maxRemove: 8,         // 单本最多移除页数
    gapTolerance: 2,      // 广告块内允许"被包围的弱特征页"数（无二维码/尺寸接近正文）
    usePhash: true,       // 感知哈希指纹库（需要 sharp，缺失自动降级）
    useQR: true,          // 二维码检出（需要 sharp + jsqr；缺失自动降级，实测广告页零误报）
    phashMaxDist: 8       // 感知哈希汉明距离阈值（≤ 视为同一张图）
};

/**
 * 单页打分。
 * 权重：宽度偏离 0.5 / 高度偏离 0.5 / sha1 库 1.0 / phash 库 0.95
 *      / QR 0.5 / 非主流格式 0.1 / Bpp 异常低 0.1（仅弱辅助）
 */
function scorePage(p, base) {
    const sig = [];
    let score = 0;

    // 宽度/高度门控与偏离比率：横版豁免、形态豁免都要用到，先统一算好
    const wGated = p.w > 0 && base.wMode.v && base.wMode.share >= base.opts.dimShareMin;
    const hGated = p.h > 0 && base.hMode.v && base.hMode.share >= base.opts.dimShareMin;
    const wDev = wGated ? Math.abs(p.w - base.wMode.v) / base.wMode.v : 0;
    const hDev = hGated ? Math.abs(p.h - base.hMode.v) / base.hMode.v : 0;
    const rfW = wGated ? p.w / base.wMode.v : 0;
    const rfH = hGated ? p.h / base.hMode.v : 0;

    // 形态豁免：同版式的"正文变体"，不是广告
    // ① 等比缩放：宽高比与正文完全一致，只是整体放大/缩小（高清重制页、加页封面）
    //    实测 387937：1280/1111 = 1.1521 与 1790/1554 = 1.1519（相对差 0.017%）；388462：相对差 0.013%
    // ② 整数倍跨页：宽度与正文一致、高度正好是众数的 2~3 倍（双页拼一页）
    //    实测 495151：1280x1791 vs 众数 1280x895 → 高度比值 2.0011（偏差 0.055%）
    // 容差取 0.5%：真实的等比/整数倍关系精度在 0.1% 量级，而普通广告与正文的宽高比差异普遍 >1%
    // （例：800x1100 与 1280x1800 的比值差 2.2%，不应视为同版式）。
    // 广告页极少恰好满足这两种几何关系；即使满足，二维码/指纹库/ext 信号仍然生效。
    let shapeExempt = false;
    if (wGated && hGated) {
        const near = (a, b) => Math.abs(a - b) <= 0.005 * Math.max(Math.abs(a), Math.abs(b), 1e-9);
        const hRound = Math.round(rfH);
        if (near(rfW, rfH)) shapeExempt = true;                                        // 等比缩放
        else if (near(rfW, 1) && (hRound === 2 || hRound === 3) && near(rfH, hRound)) shapeExempt = true; // 整数倍跨页
    }

    if (wGated && wDev > base.opts.widthDev && !shapeExempt) { score += 0.5; sig.push(`w:${wDev.toFixed(2)}`); }

    // 横版页（漫画常见的跨页正文）豁免高度信号：
    // 这类页高度天然远小于竖版正文，h 偏离对它没有判别意义 —— 实测「46 页 / 末 7 页广告」的样本里
    // 第 39 页是同宽横版正文（1280x975 vs 正文 1280x1779），旧逻辑因为 h 偏离 0.45 拿到 0.5 分，
    // 又被"连片弱连接"吸附进广告块而误删。
    // 豁免前需确认「该本广告块本身不是横版形态」（allowLandscapeExempt，由 scanPages 预判）：
    // 有些汉化组的广告就是横幅（如 800x500 / 1280x905），此时横版页是广告，不能豁免。
    const landscape = p.w > 0 && p.h > 0 && p.w > p.h;
    const widthMatchesBody = wGated && wDev <= base.opts.widthDev;
    const landscapeExempt = !!base.opts.allowLandscapeExempt && landscape && widthMatchesBody;
    if (hGated && !landscapeExempt && !shapeExempt) {
        if (hDev > base.opts.heightDev) { score += 0.5; sig.push(`h:${hDev.toFixed(2)}`); }
    }

    if (p.libHit === 'sha1') { score = 1; sig.push('sha1'); }
    else if (p.libHit === 'phash') { score = Math.max(score, 0.95); sig.push('phash'); }

    if (p.qr) { score += 0.5; sig.push('qr'); }
    if (base.extMode.v && base.extMode.share >= 0.6 && p.ext && p.ext !== base.extMode.v) {
        score += 0.1;
        sig.push('ext');
    }
    if (base.bppMed && p.bpp > 0 && p.bpp < 0.15 * base.bppMed) { score += 0.1; sig.push('bpp'); }

    return Object.assign({}, p, { score: Math.min(1, score), sig });
}

/**
 * 从末页往前取"连续广告块"，并容忍块内 1~2 页弱特征（无二维码 / 尺寸接近正文）：
 *   - score ≥ minScore 直接入选
 *   - score ≥ chainScore 需要相邻页也 ≥ chainScore（连片先验）
 *   - 低分页先记入 gap：若随后又遇到高分页，说明它**被广告包围** → 一并计入
 *     （实测 701535：末 5 页广告里第 39 页既无二维码、尺寸又接近正文，
 *       旧实现会在此断裂，连带丢弃前面 2 页真广告）
 *   - gap 连续超过 gapTolerance 页 或 前方不再是广告 → 立即停止
 */
function selectChain(scored, opts) {
    const n = scored.length;
    const selected = new Array(n).fill(false);
    const gapTol = Number.isFinite(opts.gapTolerance) ? opts.gapTolerance : 2;
    const chainScore = Number.isFinite(opts.chainScore) ? opts.chainScore : 0.5;

    let gap = [];
    for (let i = n - 1; i >= 0; i--) {
        const strong = scored[i].score >= opts.minScore;
        const weak = scored[i].score >= chainScore;

        if (strong) {
            for (const j of gap) selected[j] = true;   // 被广告包围的低分页也算广告
            gap = [];
            selected[i] = true;
            continue;
        }
        if (weak && (selected[i + 1] || (i > 0 && scored[i - 1].score >= chainScore))) {
            selected[i] = true;
            gap = [];
            continue;
        }
        // 低分页：只有在"后面已确认是广告"时才可能作为 gap 被后续高分页救回
        if (selected[i + 1] && gap.length < gapTol) {
            gap.push(i);
            continue;
        }
        break;
    }
    return selected;
}

/** 近似同尺寸最大组占比（±2% 容差贪心分组）——用于识别「同规格正文段」（彩页/附页/后记） */
function approxSizeTopShare(pairs, tol = 0.02) {
    const groups = [];
    for (const [w, h] of pairs) {
        if (!w || !h) continue;
        const hit = groups.find(g => Math.abs(w - g.w) / g.w <= tol && Math.abs(h - g.h) / g.h <= tol);
        if (hit) hit.c++; else groups.push({ w, h, c: 1 });
    }
    const total = groups.reduce((a, g) => a + g.c, 0);
    if (!total) return 0;
    return Math.max(...groups.map(g => g.c)) / total;
}

/**
 * 纯函数扫描（无 IO，便于单测）。
 * pages: [{ n, w, h, ext, bpp, sha1?, libHit?, qr? }]
 * 返回 { verdict, removed:[n], pages:[{...score,sig,selected}], windowSize, minScore, reason? }
 */
function scanPages({ gid, pages, opts }) {
    const o = Object.assign({}, AD_DEFAULTS, opts || {});
    const list = Array.isArray(pages) ? pages : [];
    const n = list.length;

    if (o.mode === 'off') return { verdict: 'off', pages: [], removed: [], minScore: o.minScore };
    if (n < o.minPages) {
        return { verdict: 'skip', reason: `页数 ${n} 少于 ${o.minPages}`, pages: [], removed: [], minScore: o.minScore };
    }
    if ((o.whitelistGids || []).map(String).includes(String(gid))) {
        return { verdict: 'skip', reason: 'gid 在白名单', pages: [], removed: [], minScore: o.minScore };
    }

    const hasTag = !!o.hasAdsTag;
    const minScore = hasTag ? o.minScore : Math.min(0.95, o.minScore + 0.1);
    let win = Math.min(n, hasTag ? o.windowStart : o.windowNoTag);
    // 动态扩展上限：不超过 windowMax；但至少给初始窗口留 4 页扩展空间（纯 40% 比例对短本子过紧）
    const hardMax = Math.max(win, Math.min(n, o.windowMax, Math.max(win + 4, Math.ceil(n * 0.4))));

    let scored = [];
    for (let guard = 0; guard < 16; guard++) {
        const body = list.slice(0, n - win);
        const base = {
            wMode: modeOf(body.map(p => p.w)),
            hMode: modeOf(body.map(p => p.h)),
            extMode: modeOf(body.map(p => p.ext)),
            bppMed: median(body.map(p => p.bpp)),
            opts: o
        };
        const winPages = list.slice(n - win);
        // 预判：窗口内是否已有"横版强广告"（横幅类广告形态，如 800x500 / 1280x905）。
        // 有 → 该本广告本身就是横版，横版页不豁免高度信号；
        // 没有 → 同宽横版页更可能是跨页正文（如 1280x975 vs 正文 1280x1779），豁免其高度信号。
        const rawScored = winPages.map(p => scorePage(p, base));
        const hasLandscapeAd = rawScored.some(p => p.score >= minScore && p.w > 0 && p.h > 0 && p.w > p.h);
        const scoreBase = hasLandscapeAd
            ? base
            : Object.assign({}, base, { opts: Object.assign({}, o, { allowLandscapeExempt: true }) });
        scored = winPages.map(p => scorePage(p, scoreBase));
        const sel = selectChain(scored, { minScore, chainScore: o.chainScore, gapTolerance: o.gapTolerance });
        scored.forEach((p, i) => { p.selected = sel[i]; });

        const cnt = sel.filter(Boolean).length;
        // 动态扩展：窗口被广告占满（最前面那页也是广告）→ 再往前 2 页
        if (cnt === win && win < hardMax) { win = Math.min(n, hardMax, win + 2); continue; }
        break;
    }

    let removed = scored.filter(p => p.selected).map(p => p.n);
    if (removed.length > o.maxRemove) {
        removed = removed.slice(-o.maxRemove);
        const keep = new Set(removed);
        scored.forEach(p => { p.selected = keep.has(p.n); });
    }

    // 「同规格正文段」保护（实测 706414 误删 7 页）：
    // 仅在【没有官方 extraneous ads 标签】时启用；若选中块没有任何 QR / 指纹库命中（纯尺寸分），
    // 且块内「近似同尺寸」（±2%）最大组占比 ≥ 60% → 更像同规格的正文段（彩页/附页/后记：
    // 如 706414 末尾 1028x1720 ×5 + 封底 1280x903），取消删除。
    // 有 ads 标签（如 701535 回归用例）不启用该保护，保持原行为。
    if (!hasTag && removed.length >= 3) {
        const sel = scored.filter(p => p.selected);
        const strongEvidence = sel.some(p => p.qr || p.libHit);
        if (!strongEvidence) {
            const share = approxSizeTopShare(sel.map(p => [p.w, p.h]));
            if (share >= 0.6) {
                removed = [];
                scored.forEach(p => { p.selected = false; });
            }
        }
    }

    const mustKeep = Math.max(o.keepPages, Math.ceil(n / 2));
    if (removed.length && n - removed.length < mustKeep) {
        return {
            verdict: 'skip',
            reason: `删除 ${removed.length} 页后剩余不足 ${mustKeep} 页`,
            pages: scored.map(p => Object.assign({}, p, { selected: false })),
            removed: [],
            candidate: removed,
            windowSize: win,
            minScore
        };
    }

    return {
        verdict: removed.length ? 'ads' : 'clean',
        removed,
        pages: scored,
        windowSize: win,
        minScore
    };
}

/* ------------------------------------------------------------------ *
 * 文件层：探测 / 移动 / 恢复
 * ------------------------------------------------------------------ */
const JUNK_FILE = /^(thumbs\.db|desktop\.ini|\._|\.ds_store|\.fuse_hidden)/i;

/** 列出目录内图片（按页码自然排序，排除 _ads 子目录与系统垃圾文件） */
function listPageFiles(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return []; }
    return names
        .filter(f => {
            if (!IMAGE_EXT.test(f)) return false;
            if (f.startsWith('.')) return false;
            if (JUNK_FILE.test(f)) return false;
            try { return fs.statSync(path.join(dir, f)).isFile(); } catch (e) { return false; }
        })
        .sort((a, b) => {
            const na = parseInt(a, 10);
            const nb = parseInt(b, 10);
            if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
            return a < b ? -1 : (a > b ? 1 : 0);
        });
}

/** 探测单页：尺寸/格式/字节/Bpp（只读文件头；大 EXIF 的 JPEG 会回退读更大窗口） */
function probePage(dir, file, index) {
    const full = path.join(dir, file);
    const first = readHead(full);
    let size = first.size;
    let s = parseSize(first.buf);

    // JPEG 的 SOF 段可能被 EXIF/APP 段推到 64KB 之后（大缩略图）→ 回退读 1MB 再试一次
    if (s.w === 0 && s.type === 'jpg') {
        const retry = readHead(full, 1024 * 1024);
        const s2 = parseSize(retry.buf);
        if (s2.w > 0) {
            s = s2;
            size = retry.size || size;
        }
    }

    return {
        n: parseInt(file, 10) || index,
        file,
        ext: s.type,
        w: s.w,
        h: s.h,
        bytes: size,
        bpp: s.w > 0 && s.h > 0 ? size / (s.w * s.h) : 0
    };
}

/** 移到 <本子目录>/_ads/（移动而非删除 → 可回滚） */
function moveToAds(dir, file) {
    const adsDir = path.join(dir, ADS_DIR);
    try { fs.mkdirSync(adsDir, { recursive: true }); } catch (e) { return false; }
    const src = path.join(dir, file);
    const dest = path.join(adsDir, file);
    try {
        fs.renameSync(src, dest);
        return true;
    } catch (e) {
        try {                       // SMB/跨设备 rename 失败 → 复制后删
            fs.copyFileSync(src, dest);
            fs.unlinkSync(src);
            return true;
        } catch (e2) { return false; }
    }
}

/** 把 _ads/ 里的页面移回本子目录（回滚） */
function restoreFromAds(dir) {
    const adsDir = path.join(dir, ADS_DIR);
    let files = [];
    try { files = fs.readdirSync(adsDir); } catch (e) { return { restored: [], failed: [] }; }
    const restored = [];
    const failed = [];
    for (const f of files) {
        try {
            fs.renameSync(path.join(adsDir, f), path.join(dir, f));
            restored.push(f);
        } catch (e) {
            try {
                fs.copyFileSync(path.join(adsDir, f), path.join(dir, f));
                fs.unlinkSync(path.join(adsDir, f));
                restored.push(f);
            } catch (e2) { failed.push(f); }
        }
    }
    try { if (!fs.readdirSync(adsDir).length) fs.rmdirSync(adsDir); } catch (e) { /* ignore */ }
    return { restored, failed };
}

/** 把 <本子>/_ads/ 里的广告页备份归档到 data/ads/archive/<gid>/（压缩后删文件夹前调用，否则备份会被一起删掉） */
function archiveDir(dataDir, gid) {
    return path.join(dataDir, 'ads', 'archive', String(gid == null ? '' : gid).replace(/[^\w.-]/g, '_') || 'unknown');
}

/** 「误判广告」持久化日志（供后续调整/优化广告识别算法）：data/ads/misjudge.jsonl（JSON Lines，追加写） */
function misjudgeLogFile(dataDir) {
    return path.join(dataDir, 'ads', 'misjudge.jsonl');
}

/** 追加一条「误判广告」记录（尽力而为：写入失败不影响主流程），返回是否成功 */
function appendMisjudgeLog(dataDir, rec) {
    try {
        fs.mkdirSync(path.join(dataDir, 'ads'), { recursive: true });
        fs.appendFileSync(misjudgeLogFile(dataDir), JSON.stringify(rec) + '\n', 'utf8');
        return true;
    } catch (e) { return false; }
}

/** 读取最近 limit 条「误判广告」记录（新→旧）；文件不存在/坏行自动忽略 */
function readMisjudgeLog(dataDir, limit = 200) {
    const n = Math.max(1, Math.min(2000, Number(limit) || 200));
    let txt = '';
    try { txt = fs.readFileSync(misjudgeLogFile(dataDir), 'utf8'); } catch (e) { return []; }
    const lines = txt.split('\n').filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
        try { out.push(JSON.parse(lines[i])); } catch (e) { /* 跳过坏行 */ }
    }
    return out;
}

function archiveAds(dir, gid, dataDir) {
    const src = path.join(dir, ADS_DIR);
    let files = [];
    try { files = fs.readdirSync(src); } catch (e) { return { moved: [], dir: null }; }
    const dest = archiveDir(dataDir, gid);
    try { fs.mkdirSync(dest, { recursive: true }); } catch (e) { return { moved: [], dir: null }; }

    const moved = [];
    for (const f of files) {
        try {
            fs.renameSync(path.join(src, f), path.join(dest, f));
            moved.push(f);
        } catch (e) {
            try {
                fs.copyFileSync(path.join(src, f), path.join(dest, f));
                fs.unlinkSync(path.join(src, f));
                moved.push(f);
            } catch (e2) { /* 单个失败忽略 */ }
        }
    }
    try { if (!fs.readdirSync(src).length) fs.rmdirSync(src); } catch (e) { /* ignore */ }
    return { moved, dir: dest };
}

/** 复制（不移动）单页到归档目录：detect 模式收录可疑页，供广告图库预览 */
function copyToArchive(dir, file, gid, dataDir) {
    const dest = archiveDir(dataDir, gid);
    try { fs.mkdirSync(dest, { recursive: true }); } catch (e) { return false; }
    try {
        fs.copyFileSync(path.join(dir, file), path.join(dest, file));
        return true;
    } catch (e) { return false; }
}

/** 从归档目录恢复广告页到本子目录（回滚用；目录不存在时会先创建） */
function restoreFromArchive(dir, gid, dataDir) {
    const src = archiveDir(dataDir, gid);
    let files = [];
    try { files = fs.readdirSync(src); } catch (e) { return { restored: [], failed: [] }; }
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { restored: [], failed: files }; }

    const restored = [];
    const failed = [];
    for (const f of files) {
        try {
            fs.renameSync(path.join(src, f), path.join(dir, f));
            restored.push(f);
        } catch (e) {
            try {
                fs.copyFileSync(path.join(src, f), path.join(dir, f));
                fs.unlinkSync(path.join(src, f));
                restored.push(f);
            } catch (e2) { failed.push(f); }
        }
    }
    try { if (!fs.readdirSync(src).length) fs.rmdirSync(src); } catch (e) { /* ignore */ }
    return { restored, failed };
}

/** 从 config + task 组装扫描参数 */
function buildOpts(cfg, task, modeOverride, lib) {
    const num = (k, d) => {
        const v = Number(cfg.get(k));
        return Number.isFinite(v) && v >= 0 ? v : d;
    };
    return {
        mode: modeOverride || String(cfg.get('adFilterMode') || AD_DEFAULTS.mode),
        minPages: num('adFilterMinPages', AD_DEFAULTS.minPages),
        windowStart: num('adFilterWindowStart', AD_DEFAULTS.windowStart),
        windowNoTag: num('adFilterWindowNoTag', AD_DEFAULTS.windowNoTag),
        windowMax: num('adFilterWindowMax', AD_DEFAULTS.windowMax),
        minScore: num('adFilterMinScore', AD_DEFAULTS.minScore),
        chainScore: num('adFilterChainScore', AD_DEFAULTS.chainScore),
        gapTolerance: num('adFilterGapTolerance', AD_DEFAULTS.gapTolerance),
        collectDetect: cfg.get('adFilterCollectDetect') !== false,
        dimShareMin: num('adFilterDimShareMin', AD_DEFAULTS.dimShareMin),
        keepPages: num('adFilterKeepPages', AD_DEFAULTS.keepPages),
        maxRemove: num('adFilterMaxRemove', AD_DEFAULTS.maxRemove),
        usePhash: cfg.get('adFilterUsePhash') !== false,
        useQR: cfg.get('adFilterUseQR') === true,
        phashMaxDist: num('adFilterPhashMaxDist', AD_DEFAULTS.phashMaxDist),
        hasAdsTag: !!(task && task.meta && task.meta.hasAdsTag),
        whitelistGids: lib ? lib.data.whitelistGids : []
    };
}

/** 审计日志（每行一个 JSON，便于事后复盘/调阈值） */
function appendLog(dataDir, entry) {
    try {
        const file = path.join(dataDir, 'ads-log.jsonl');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, JSON.stringify(entry) + '\n', 'utf8');
    } catch (e) { /* 日志失败不影响主流程 */ }
}

/* ------------------------------------------------------------------ *
 * 对外入口
 * ------------------------------------------------------------------ */
/**
 * 扫描（并可选移除）本子目录末尾的广告页。
 * 返回 { verdict, removed:[页], failed:[页], candidate:[页], scan }
 * 任何异常都由调用方 try/catch 兜住，绝不影响下载/压缩/上传主流程。
 */
async function run({ dir, task, cfg, dataDir, logger, mode: modeOverride }) {
    const lib = new AdLibrary(dataDir);
    const opts = buildOpts(cfg, task, modeOverride, lib);
    if (opts.mode === 'off') {
        return { verdict: 'off', removed: [], failed: [], candidate: [], scan: { mode: 'off', verdict: 'off' } };
    }

    const files = listPageFiles(dir);
    if (!files.length) {
        return { verdict: 'skip', removed: [], failed: [], candidate: [], scan: { mode: opts.mode, verdict: 'skip', reason: '目录内无图片' } };
    }

    const pages = files.map((f, i) => probePage(dir, f, i + 1));

    // 第一轮：只用尺寸粗判，确定候选窗口
    const draft = scanPages({ gid: task.gid, pages, opts });
    const win = draft.windowSize || 0;

    // 只对窗口内页面计算 sha1 / 感知哈希 / 二维码（性能：8~20 页）
    if (win > 0) {
        const usePhash = !!opts.usePhash && visuals.available();
        const useQR = !!opts.useQR && visuals.qrAvailable();
        for (let i = Math.max(0, pages.length - win); i < pages.length; i++) {
            const p = pages[i];
            const full = path.join(dir, p.file);
            try { p.sha1 = sha1File(full); } catch (e) { p.sha1 = null; }
            if (p.sha1 && lib.hasSha1(p.sha1)) p.libHit = 'sha1';

            if (!p.libHit && usePhash) {
                p.phash = await visuals.dHash(full);
                if (p.phash && lib.matchPhash(p.phash, opts.phashMaxDist)) p.libHit = 'phash';
            }
            if (useQR) p.qr = await visuals.hasQrCode(full);
        }
    }

    const result = scanPages({ gid: task.gid, pages, opts });

    const scan = {
        mode: opts.mode,
        verdict: result.verdict,
        reason: result.reason || null,
        at: nowIso(),
        windowSize: result.windowSize || 0,
        minScore: result.minScore,
        hasAdsTag: !!opts.hasAdsTag,
        candidate: result.removed || [],
        removed: [],
        failed: [],
        pages: (result.pages || []).map(p => ({
            n: p.n,
            w: p.w,
            h: p.h,
            ext: p.ext,
            score: Number((p.score || 0).toFixed(2)),
            sig: p.sig || [],
            selected: !!p.selected
        }))
    };

    const candidates = result.removed || [];
    const baseLog = {
        at: scan.at,
        gid: String(task.gid),
        taskId: task.id || null,
        mode: opts.mode,
        verdict: result.verdict,
        reason: scan.reason,
        windowSize: scan.windowSize,
        minScore: scan.minScore,
        hasAdsTag: scan.hasAdsTag
    };

    if (!candidates.length) {
        appendLog(dataDir, Object.assign(baseLog, { candidate: [], removed: [] }));
        return { verdict: result.verdict, removed: [], failed: [], candidate: [], scan };
    }

    // detect：不删除文件，但把候选页复制到归档并收录"疑似"指纹（广告图库可见，便于人工处理）
    if (opts.mode === 'detect') {
        let collected = 0;
        for (const n of candidates) {
            const p = result.pages.find(x => x.n === n);
            if (!p) continue;
            if (p.sha1 && lib.addPending(p.sha1, task.gid, n)) collected++;
            if (opts.collectDetect !== false) copyToArchive(dir, p.file, task.gid, dataDir);
        }
        if (collected) lib.save();
        scan.collected = collected;
        appendLog(dataDir, Object.assign(baseLog, { candidate: candidates, removed: [], collected }));
        if (logger) {
            logger.info(`[gid:${task.gid}] 🔍 检测到疑似广告 ${candidates.length} 页（detect 模式未删除，已收录 ${collected} 条指纹到广告图库）: ${candidates.join(',')}`);
        }
        return { verdict: 'detect', removed: [], failed: [], candidate: candidates, scan };
    }

    // auto：移动到 _ads/（黑名单图永不删）
    const moved = [];
    const failed = [];
    for (const n of candidates) {
        const p = result.pages.find(x => x.n === n);
        if (!p) continue;
        if (p.sha1 && lib.hasBlockSha1(p.sha1)) { failed.push(n); continue; }
        if (moveToAds(dir, p.file)) {
            moved.push(n);
            if (p.sha1) lib.addHit(p.sha1, task.gid, n);
            if (p.phash) lib.addPhashHit(p.phash, task.gid);
        } else {
            failed.push(n);
        }
    }
    if (moved.length) {
        lib.save();
        scan.removed = moved;
        scan.failed = failed;
        if (logger) logger.info(`[gid:${task.gid}] 🧹 已移除 ${moved.length} 页广告页: ${moved.join(',')}（备份在 _ads/，可回滚）`);
    }
    if (failed.length && logger) {
        logger.warn(`[gid:${task.gid}] ⚠ ${failed.length} 页广告页移动失败（文件被占用？）: ${failed.join(',')}`);
    }
    appendLog(dataDir, Object.assign(baseLog, { candidate: candidates, removed: moved, failed }));
    return { verdict: moved.length ? 'ads' : 'clean', removed: moved, failed, candidate: candidates, scan };
}

module.exports = {
    AD_DEFAULTS,
    ADS_DIR,
    IMAGE_EXT,
    AdLibrary,
    parseSize,
    readHead,
    sha1File,
    modeOf,
    median,
    scorePage,
    selectChain,
    scanPages,
    listPageFiles,
    probePage,
    moveToAds,
    restoreFromAds,
    archiveDir,
    misjudgeLogFile,
    appendMisjudgeLog,
    readMisjudgeLog,
    archiveAds,
    restoreFromArchive,
    buildOpts,
    appendLog,
    run
};
