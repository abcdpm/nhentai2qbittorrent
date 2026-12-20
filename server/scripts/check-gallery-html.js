#!/usr/bin/env node
'use strict';
/**
 * nhentai 页面 HTML 解析兼容性体检（UI 改版后自检）
 *
 * 用法：
 *   node server/scripts/check-gallery-html.js <页面.html> [--json]
 *
 * 怎么拿到页面 HTML：
 *   浏览器打开 https://nhentai.net/g/<gid>/ → 右键「查看网页源代码」→ Ctrl+S 保存。
 *   ⚠️ 若保存的是 Chrome「查看源代码」高亮页（含 <td class="line-content">），先用如下命令还原成原始 HTML：
 *     python3 - <<'PY'  # 调整路径后运行（把 view-source 页还原成 raw）
 *     import re, html
 *     s = open('temp/<gid>/page.html', encoding='utf-8').read()
 *     parts = s.split('<td class="line-content">')[1:]
 *     raw = '\n'.join(html.unescape(re.sub(r'<[^>]+>', '', p.split('</td>', 1)[0])) for p in parts)
 *     open('temp/<gid>/page.raw.html', 'w', encoding='utf-8').write(raw)
 *     PY
 *   （或 DevTools → Network → 文档请求 → Response 直接复制原始 HTML）
 *
 * 检查两条链路：
 *   A. 服务端 parseGalleryHtml（HTML 兜底解析：media_id / num_pages / extMap / title / coverHost）
 *   B. 油猴脚本依赖的页面元素（#info、h1/h2.title、.pretty-format、og:title、封面 URL、download-wrapper）
 * 任一关键项 ✗ → 退出码 1，表示需要适配。
 */
const fs = require('fs');
const path = require('path');
const { parseGalleryHtml } = require('../src/nhentai');

const file = process.argv[2];
const asJson = process.argv.includes('--json');
if (!file) {
    console.error('用法: node server/scripts/check-gallery-html.js <页面.html> [--json]');
    process.exit(2);
}
if (!fs.existsSync(file)) {
    console.error('文件不存在: ' + file);
    process.exit(2);
}
const html = fs.readFileSync(file, 'utf8');
const gid = ((path.basename(file).match(/(\d{4,})/) || file.match(/(\d{4,})/) || [])[1]) || '0';

// A. 服务端解析（HTML 兜底链路）
const meta = parseGalleryHtml(html, gid);

// B. 油猴脚本依赖的 DOM / 正则（与 nh2qb.js 同款）
const smoke = {
    '#info 容器': /<div[^>]+id=["']info["']/i.test(html),
    'h1.title': /<h1[^>]*class="[^"]*title/i.test(html),
    'h2.title': /<h2[^>]*class="[^"]*title/i.test(html),
    '.pretty-format 类（可选，h2.title 可顶替）': /class="[^"]*pretty-format/i.test(html),
    'og:title meta': /<meta[^>]+property="og:title"[^>]+content="[^"]*"/i.test(html),
    '封面 URL（t*.…/galleries/<id>/cover.*）': /https:\/\/t\d+\.[^"'/]+\/galleries\/\d+\/cover\.(jpg|png|gif|webp)/i.test(html),
    'download-wrapper 容器': /id=["']download-wrapper["']/i.test(html),
};
// 新版 UI：内联 JSON 可能带反斜杠转义（\" / \\"）→ 体检时同样走反转义视图
const plain = /\\+"/.test(html) ? html.replace(/\\+"/g, '"') : html;
const innerJson = {
    '内联 "media_id" 字段': /"media_id"\s*:/.test(plain),
    '内联 "pages" 数组': /"pages"\s*:\s*\[/.test(plain),
    'pages[].path（新版）或 "t"（旧版）': /"path"\s*:\s*"[^"]*\.(jpg|jpeg|png|gif|webp)"/i.test(plain) || /"t"\s*:\s*"[jpgw]"/.test(plain),
};

const checks = [
    ['服务端 media_id', !!meta.mediaId, meta.mediaId],
    ['服务端 num_pages', !!meta.numPages, meta.numPages],
    ['服务端 extMap（逐页后缀数）', !!(meta.extMap && meta.extMap.length), meta.extMap && meta.extMap.length],
    ['服务端 title（非 gallery- 占位）', !!(meta.title && !/^gallery-/.test(meta.title)), '(已提取)'],
    ['服务端 coverHost', !!meta.coverHost, meta.coverHost],
];

if (asJson) {
    console.log(JSON.stringify({ gid, meta, smoke, innerJson }, null, 2));
} else {
    console.log('=== nhentai 页面解析体检 ===');
    console.log('文件: ' + file + '（' + html.length + ' 字符）   gid: ' + gid + '\n');
    console.log('— A. 服务端 parseGalleryHtml（HTML 兜底链路）—');
    for (const [name, ok, val] of checks) {
        console.log((ok ? '  ✓ ' : '  ✗ ') + name + ': ' + (val === undefined ? '' : String(val)));
    }
    console.log('  · hasAdsTag（extraneous ads）: ' + meta.hasAdsTag);
    console.log('\n— B. 油猴脚本依赖的页面元素 —');
    for (const [name, ok] of Object.entries(smoke)) console.log((ok ? '  ✓ ' : '  ✗ ') + name);
    console.log('\n— C. 内联 JSON 字段（含新版转义兼容）—');
    for (const [name, ok] of Object.entries(innerJson)) console.log((ok ? '  ✓ ' : '  ✗ ') + name);
    const bad = checks.filter(c => !c[1]).map(c => c[0])
        .concat(Object.entries(smoke).filter(([k, v]) => !v && !/pretty-format/.test(k)).map(([k]) => k))
        .concat(Object.entries(innerJson).filter(([, v]) => !v).map(([k]) => k));
    console.log('\n结论: ' + (bad.length === 0
        ? '✓ 全部通过，新版 UI 不影响解析'
        : '⚠ 缺失项 → 需要适配: ' + bad.join('、')));
    process.exit(bad.length === 0 ? 0 : 1);
}
