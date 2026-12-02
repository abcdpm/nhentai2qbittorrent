'use strict';
const fs = require('fs');
const path = require('path');
const { readJson, atomicWriteJson, nowIso } = require('./util');

const DEFAULT_INTERVAL = 5 * 60 * 1000;   // 每 5 分钟检测一次占用情况

/**
 * 残留文件夹清理器（SMB/.fuse_hidden 占用场景）：
 * 压缩完成但文件夹删除失败时入队；此后每 intervalMs 检测一次占用，
 * 占用释放后自动删除该文件夹。队列持久化到 data/cleanup.json —— 服务重启后继续清理。
 */
class FolderJanitor {
    constructor(opts) {
        this.dataDir = opts.dataDir;
        this.downloadDir = opts.downloadDir;
        this.logger = opts.logger;
        this.intervalMs = opts.intervalMs || DEFAULT_INTERVAL;
        this.rmFn = opts.rmFn || ((dir) => { fs.rmSync(dir, { recursive: true, force: true }); });
        this.adBackupDays = Number(opts.adBackupDays) > 0 ? Number(opts.adBackupDays) : 14;
        this.extraCleanups = Array.isArray(opts.extraCleanups) ? opts.extraCleanups : [];
        this._lastAdsCleanup = 0;
        this.file = path.join(this.dataDir, 'cleanup.json');
        this.items = readJson(this.file, []);
        if (!Array.isArray(this.items)) this.items = [];
        this._timer = null;
        this.running = false;
    }

    /** 压缩完成但文件夹被占用时调用：登记待清理项 */
    enqueue(dir, info = {}) {
        if (this.items.some(i => i.dir === dir)) return;
        this.items.push({
            dir,
            gid: String(info.gid || ''),
            folder: info.folder || path.basename(dir),
            zip: info.zip || '',
            enqueuedAt: nowIso(),
            attempts: 0,
            lastTryAt: null
        });
        this.persist();
        if (this.logger) {
            this.logger.info(`[gid:${info.gid || '?'}] 文件夹被占用，已加入自动清理队列（每 ${Math.round(this.intervalMs / 1000)}s 检测一次占用，释放后自动删除）`);
        }
    }

    start() {
        if (this.running) return;
        this.running = true;
        this._tick();                       // 启动即补一次（覆盖服务重启场景）
        this._timer = setInterval(() => this._tick(), this.intervalMs);
        if (this._timer.unref) this._timer.unref();
    }

    stop() {
        this.running = false;
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        this.persist();
    }

    pending() {
        return this.items.length;
    }

    async _tick() {
        // 顺带清理过期的广告页备份（<本子>/_ads/，默认保留 14 天，每小时最多扫一次）
        this._cleanupAdsBackups();

        // 顺带清理下载根目录残留的 *.zip.part 临时文件
        try {
            for (const f of fs.readdirSync(this.downloadDir)) {
                if (f.endsWith('.zip.part')) {
                    try {
                        fs.unlinkSync(path.join(this.downloadDir, f));
                        if (this.logger) this.logger.info(`已清理残留临时文件: ${f}`);
                    } catch (e) { /* ignore */ }
                }
            }
        } catch (e) { /* ignore */ }

        for (const item of [...this.items]) {
            try {
                if (!fs.existsSync(item.dir)) {
                    // 文件夹已不存在（已删/手动清理）
                    this._drop(item);
                    continue;
                }
                // 安全护栏：只删下载根目录内的文件夹
                const rel = path.relative(this.downloadDir, item.dir);
                if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
                    this._drop(item);
                    continue;
                }

                item.attempts++;
                item.lastTryAt = nowIso();
                try {
                    this.rmFn(item.dir);
                    this._drop(item);
                    if (this.logger) {
                        this.logger.info(`[gid:${item.gid || '?'}] 占用已释放，残留文件夹已自动清理: ${item.folder}`);
                    }
                } catch (e) {
                    if (this.logger && (item.attempts === 1 || item.attempts % 12 === 0)) {
                        this.logger.warn(`[gid:${item.gid || '?'}] 残留文件夹仍被占用（第 ${item.attempts} 次尝试，继续每 ${Math.round(this.intervalMs / 1000)}s 重试）: ${item.folder} · ${e.message}`);
                    }
                    this.persist();
                }
            } catch (e) {
                if (this.logger) this.logger.warn(`清理残留文件夹出错: ${e.message}`);
            }
        }
    }

    _drop(item) {
        this.items = this.items.filter(i => i !== item);
        this.persist();
    }

    /**
     * 清理过期的广告页备份：<下载目录>/<本子>/_ads/ 下超过 adBackupDays 的文件。
     * 每小时最多执行一次；_ads 清空后顺带删除该目录。不触碰下载目录之外、也不删主目录页面。
     */
    _cleanupAdsBackups() {
        const now = Date.now();
        if (now - this._lastAdsCleanup < 60 * 60 * 1000) return;
        this._lastAdsCleanup = now;

        const days = this.adBackupDays;
        const cutoff = now - days * 24 * 3600 * 1000;
        let names = [];
        try { names = fs.readdirSync(this.downloadDir); } catch (e) { return; }

        let removed = 0;
        for (const name of names) {
            const adsDir = path.join(this.downloadDir, name, '_ads');
            let files = [];
            try { files = fs.readdirSync(adsDir); } catch (e) { continue; }
            for (const f of files) {
                const p = path.join(adsDir, f);
                try {
                    if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed++; }
                } catch (e) { /* 单个文件失败不影响其它 */ }
            }
            try {
                if (!fs.readdirSync(adsDir).length) fs.rmdirSync(adsDir);
            } catch (e) { /* ignore */ }
        }

        // 归档备份 data/ads/archive/<gid>/（压缩后删文件夹时广告页会被移到这里，同样按 TTL 清理）
        const archRoot = path.join(this.dataDir, 'ads', 'archive');
        let archGids = [];
        try { archGids = fs.readdirSync(archRoot); } catch (e) { archGids = []; }
        for (const g of archGids) {
            const d = path.join(archRoot, g);
            let files = [];
            try { files = fs.readdirSync(d); } catch (e) { continue; }
            for (const f of files) {
                const p = path.join(d, f);
                try {
                    if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed++; }
                } catch (e) { /* ignore */ }
            }
            try { if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch (e) { /* ignore */ }
        }
        if (removed && this.logger) {
            this.logger.info(`已清理过期广告页备份 ${removed} 个文件（保留 ${days} 天）`);
        }

        // 其它定时清理（如「本地压缩包广告清理」任务缓存过期回收），共用同一小时节流
        for (const fn of this.extraCleanups) {
            try { fn(); } catch (e) { if (this.logger) this.logger.warn(`附加清理任务失败: ${e.message}`); }
        }
    }

    persist() {
        try { atomicWriteJson(this.file, this.items); } catch (e) { /* ignore */ }
    }
}

module.exports = { FolderJanitor, DEFAULT_INTERVAL };
