#!/usr/bin/env node
'use strict';
/**
 * 广告页识别 CLI（离线验证 / 调参 / 人工核对用）
 *
 *   node server/scripts/ads-detect.js <本子目录> [选项]
 *
 * 选项：
 *   --expect 24-29     期望被删的页（用于自动比对，支持 "24-29" 或 "24,25,26"）
 *   --mode detect|auto 默认 detect（只判定不改文件）；auto 会移动到 <dir>/_ads/
 *   --no-tag           本子没有 extraneous ads 标签（窗口更小、阈值更严）
 *   --json             以 JSON 输出（便于脚本/人工确认流程）
 *   --data-dir <目录>   指纹库位置（默认用临时目录，避免污染真实 data/）
 *
 * 注意：默认不改动任何文件；--mode auto 才会移动，且文件只是移进 _ads/ 可回滚。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const adfilter = require('../src/adfilter');

function parseExpect(str) {
    if (!str) return null;
    const out = new Set();
    for (const part of String(str).split(',')) {
        const m = part.trim().match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) {
            const a = Number(m[1]);
            const b = Number(m[2]);
            for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
        } else if (/^\d+$/.test(part.trim())) {
            out.add(Number(part.trim()));
        }
    }
    return out.size ? [...out].sort((x, y) => x - y) : null;
}

function parseArgs(argv) {
    const out = { mode: 'detect', tag: true, json: false, qr: true };
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') out.json = true;
        else if (a === '--no-tag') out.tag = false;
        else if (a === '--no-qr') out.qr = false;
        else if (a === '--mode') out.mode = argv[++i] || 'detect';
        else if (a === '--expect') out.expect = parseExpect(argv[++i]);
        else if (a === '--data-dir') out.dataDir = argv[++i];
        else if (a === '--help' || a === '-h') out.help = true;
        else rest.push(a);
    }
    out.dir = rest[0];
    return out;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help || !args.dir) {
        console.log('用法: node server/scripts/ads-detect.js <本子目录> [--expect 24-29] [--mode detect|auto] [--no-tag] [--json]');
        process.exit(args.dir ? 0 : 2);
    }
    const dir = path.resolve(args.dir);
    if (!fs.existsSync(dir)) {
        console.error(`目录不存在: ${dir}`);
        process.exit(2);
    }
    const dataDir = args.dataDir ? path.resolve(args.dataDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'ads-cli-'));
    const cfg = {
        file: path.join(dataDir, 'config.json'),
        get: (k) => {
            if (k === 'adFilterMode') return args.mode === 'auto' ? 'auto' : 'detect';
            if (k === 'adFilterUseQR') return args.qr !== false;
            if (k === 'adFilterUsePhash') return true;
            return undefined;
        }
    };
    const files = adfilter.listPageFiles(dir);
    const task = { id: 'cli', gid: path.basename(dir), meta: { hasAdsTag: args.tag } };

    const r = await adfilter.run({
        dir,
        task,
        cfg,
        dataDir,
        mode: args.mode,
        logger: args.json ? { info() {}, warn() {} } : { info: m => console.log(m), warn: m => console.warn(m) }
    });

    const removed = r.candidate || [];
    const expect = args.expect;
    const match = expect ? JSON.stringify(expect) === JSON.stringify(removed) : null;

    if (args.json) {
        console.log(JSON.stringify({
            dir, pages: files.length, mode: args.mode, verdict: r.verdict,
            windowSize: r.scan && r.scan.windowSize, minScore: r.scan && r.scan.minScore,
            removed: r.removed, candidate: removed, expect, match
        }, null, 2));
    } else {
        console.log(`目录: ${dir}`);
        console.log(`页数: ${files.length}  模式: ${args.mode}  判定: ${r.verdict}  窗口: ${r.scan && r.scan.windowSize}  阈值: ${r.scan && r.scan.minScore}`);
        if (removed.length) console.log(`候选广告页: ${removed.join(',')}`);
        else console.log('候选广告页: 无');
        if (r.removed.length) console.log(`已移除: ${r.removed.join(',')}（备份在 ${adfilter.ADS_DIR}/）`);
        const pages = (r.scan && r.scan.pages) || [];
        if (pages.length) {
            console.log('窗口内逐页:');
            for (const p of pages) {
                console.log(`  p${String(p.n).padStart(2)}  ${String(p.w)}x${String(p.h)}  score=${p.score.toFixed(2)}  [${(p.sig || []).join(' ')}] ${p.selected ? '✂ 广告' : ''}`);
            }
        }
        if (expect) console.log(`期望 ${expect.join(',')} → ${match ? '✔ 完全一致' : '✘ 不一致'}`);
    }
    process.exit(match === false ? 1 : 0);
}

main().catch((e) => {
    console.error('执行失败:', e && e.message);
    process.exit(3);
});
