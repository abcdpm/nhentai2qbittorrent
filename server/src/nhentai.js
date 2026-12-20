'use strict';
const { stripTags, parseRetryAfter, sleep, isBadTitle } = require('./util');

const TYPE_MAP = { j: 'jpg', p: 'png', g: 'gif', w: 'webp' };

/**
 * 从本子详情页 HTML 中提取元数据（与油猴脚本同一套解析逻辑）。
 * 返回：{ gid, mediaId, numPages, title, extMap, coverHost }
 */
function parseGalleryHtml(html, gid) {
    let mediaId = null;
    let numPages = null;
    let extMap = [];
    let coverHost = null;

    // 新版 UI（2026-12）：内联 JSON 被嵌在 JS 字符串里 → 引号带反斜杠转义（\" 或 \\"）。
    // 生成「反转义视图」专供 JSON 字段正则使用；HTML 标签/属性仍用原文。
    const plain = /\\+"/.test(html) ? html.replace(/\\+"/g, '"') : html;

    const mediaMatch = plain.match(/"media_id":\s*"?(\d+)"?/) || plain.match(/\/galleries\/(\d+)\//);
    if (mediaMatch) mediaId = mediaMatch[1];

    const numMatch = plain.match(/"num_pages":\s*(\d+)/);
    if (numMatch) numPages = parseInt(numMatch[1], 10);
    if (!numPages) {
        const pm = html.match(/pages%3A(\d+)/) || html.match(/Pages:[\s\S]*?<span class="name">(\d+)<\/span>/);
        if (pm) numPages = parseInt(pm[1], 10);
    }

    // 封面 CDN 节点推导：t2.nhentai.net -> i2.nhentai.net（保留其余域名部分，兼容镜像/测试源）
    const coverMatch = html.match(/https:\/\/((t\d+)\.[^"'/]+)\/galleries\/\d+\/cover\.(jpg|png|gif|webp)/);
    if (coverMatch) {
        coverHost = 'https://' + coverMatch[2].replace(/^t/, 'i') + coverMatch[1].slice(coverMatch[2].length);
    }

    const pagesBlock = plain.match(/"pages":\s*\[([\s\S]*?)\]/);
    if (pagesBlock) {
        // 旧格式：pages[].t = 单字符类型（j/p/g/w）
        const tMatches = [...pagesBlock[1].matchAll(/"t":"([jpgw])"/g)];
        if (tMatches.length > 0) {
            extMap = tMatches.map(m => TYPE_MAP[m[1]] || 'jpg');
        } else {
            // 新版格式：无 "t"，pages[].path 自带后缀（如 galleries/4408856/1.webp）
            const pMatches = [...pagesBlock[1].matchAll(/"path":"[^"]*\.(jpg|jpeg|png|gif|webp)"/gi)];
            if (pMatches.length > 0) {
                extMap = pMatches.map(m => { const e = m[1].toLowerCase(); return e === 'jpeg' ? 'jpg' : e; });
            }
        }
    }

    let title = null;
    const h = html.match(/<h[12][^>]*class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\/h[12]>/);
    if (h) title = stripTags(h[1]).replace(/\s+/g, ' ').trim();
    if (!title) {
        const og = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/);
        if (og) title = stripTags(og[1]).replace(/\s*\|\s*nhentai.*$/i, '').trim();
    }
    // 抓到的可能是「外链确认页 / CF 挑战页」的标题（如 "You're leaving nhentai"）→ 视为无效，
    // 回退成 gallery-<gid> 占位，交由下载器的标题自愈（用 v2 API 的 meta.title）修正。
    if (title && isBadTitle(title)) title = null;
    if (!title) title = `gallery-${gid}`;

    // nhentai 官方 tag「extraneous ads」= 本子含多余广告页（社区标注）。
    // 命中则该本子按"广告概率高"处理（扫描窗口更大、阈值更松），详见 adfilter。
    const hasAdsTag = /extraneous[\s_-]*ads/i.test(html);

    return { gid: String(gid), mediaId, numPages, title, extMap, coverHost, hasAdsTag };
}

/** 从 v2/旧版 JSON 的 tags 里识别 extraneous ads 标签 */
function hasExtraneousAdsTag(json) {
    const list = json && Array.isArray(json.tags) ? json.tags : [];
    return list.some(t => {
        const name = t && (t.name || t.slug) ? String(t.name || t.slug) : '';
        return /^extraneous[\s_-]*ads$/i.test(name.trim());
    });
}

/** 解析 JSON API 响应（兼容官方 v2 与旧版格式），与 HTML 解析结果同构 */
function parseGalleryApi(json, gid) {
    if (!json || typeof json !== 'object') return null;

    // 新版 v2：{ media_id, title:{pretty,english}, num_pages, pages:[{number,path:"galleries/x/1.webp"}] }
    if (Array.isArray(json.pages) && json.pages.length && json.pages[0] && json.pages[0].path) {
        const mediaId = json.media_id != null ? String(json.media_id) : null;
        const numPages = json.num_pages || json.pages.length;
        const title = (json.title && (json.title.pretty || json.title.english || json.title.japanese)) || `gallery-${gid}`;
        const extMap = json.pages.map(p => {
            const m = String(p.path || '').match(/\.([a-z0-9]+)$/i);
            return m ? m[1].toLowerCase() : 'jpg';
        });
        return { gid: String(gid), mediaId, numPages, title, extMap, coverHost: null, hasAdsTag: hasExtraneousAdsTag(json) };
    }

    // 旧版：{ images:{pages:[{t}]} }
    const pages = json.images && Array.isArray(json.images.pages) ? json.images.pages : [];
    const mediaId = json.media_id != null ? String(json.media_id) : null;
    const numPages = json.num_pages || pages.length;
    const title = (json.title && (json.title.pretty || json.title.english || json.title.japanese)) || `gallery-${gid}`;
    const extMap = pages.map(p => TYPE_MAP[p && p.t] || 'jpg');
    return { gid: String(gid), mediaId, numPages, title, extMap, coverHost: null, hasAdsTag: hasExtraneousAdsTag(json) };
}

class RateLimitError extends Error {
    constructor(retryAfterSec) {
        super(`429 Too Many Requests${retryAfterSec ? ` (retry after ${retryAfterSec}s)` : ''}`);
        this.name = 'RateLimitError';
        this.retryAfterSec = retryAfterSec || 30;
    }
}

/** 浏览器风格请求头（可选带 Cookie —— Cloudflare 403 的常用解法） */
function browserHeaders(config, isApi) {
    const headers = {
        'User-Agent': config.get('userAgent'),
        'Accept': isApi
            ? 'application/json, text/javascript, */*; q=0.01'
            : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9,ja;q=0.8,zh-CN;q=0.7',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache'
    };
    if (!isApi) {
        headers['Upgrade-Insecure-Requests'] = '1';
        headers['Sec-Fetch-Dest'] = 'document';
        headers['Sec-Fetch-Mode'] = 'navigate';
        headers['Sec-Fetch-Site'] = 'none';
        headers['Sec-Fetch-User'] = '?1';
    }
    // nhentai API v2 官方密钥（可选，防止未来收紧；在 nhentai 账户设置生成）
    const apiKey = config.get('nhApiKey');
    if (isApi && apiKey) headers['Authorization'] = `Key ${apiKey}`;
    const cookie = config.get('nhCookie');
    if (cookie) headers['Cookie'] = cookie;
    return headers;
}

/** 带退避重试的 GET：429 按 Retry-After 退避；403 短暂退避后重试仍 403 则快速失败 */
async function requestGet(url, config, logger, isApi) {
    const attempts = 3;
    for (let i = 1; i <= attempts; i++) {
        let res;
        try {
            res = await fetch(url, {
                headers: browserHeaders(config, isApi),
                signal: AbortSignal.timeout(20000)
            });
        } catch (e) {
            if (i === attempts) throw new Error(`请求失败: ${e.message}`);
            await sleep(1500 * i);
            continue;
        }

        if (res.status === 429) {
            const ra = parseRetryAfter(res);
            if (logger) logger.warn(`429 限流 ${url}，${ra || 30}s 后重试 (${i}/${attempts})`);
            if (i === attempts) throw new RateLimitError(ra);
            await sleep((ra || 5) * 1000);
            continue;
        }
        if (res.status === 403) {
            if (i === attempts) {
                const err = new Error('403 被拦截（Cloudflare/反爬）');
                err.status = 403;
                throw err;
            }
            await sleep(2000);
            continue;
        }
        if (res.status === 404) {
            const err = new Error('404 不存在');
            err.status = 404;
            throw err;
        }
        if (!res.ok) {
            if (i === attempts) throw new Error(`HTTP ${res.status}`);
            await sleep(1500 * i);
            continue;
        }
        return res;
    }
    throw new Error('请求失败');
}

/** 源1：详情页 HTML */
async function fetchMetaFromHtml(gid, config, logger) {
    const url = String(config.get('metaUrlTemplate')).replace('{gid}', encodeURIComponent(gid));
    const res = await requestGet(url, config, logger, false);
    const html = await res.text();
    const meta = parseGalleryHtml(html, gid);
    if (!meta.mediaId || !meta.numPages) {
        throw new Error('页面未包含 media_id / num_pages（可能被 Cloudflare 拦截）');
    }
    return meta;
}

/** 源2（备用）：自定义 JSON API（仅在显式配置了 http(s) 模板时可用） */
async function fetchMetaFromApi(gid, config, logger) {
    const raw = String(config.get('apiUrlTemplate') || '').trim();
    if (!/^https?:\/\//i.test(raw)) throw new Error('未配置可用的 JSON API 模板');
    const url = raw.replace('{gid}', encodeURIComponent(gid));
    const res = await requestGet(url, config, logger, true);
    let json;
    try { json = await res.json(); } catch (e) { throw new Error('API 响应不是 JSON'); }
    const meta = parseGalleryApi(json, gid);
    if (!meta || !meta.mediaId || !meta.numPages) throw new Error('API 响应缺少 media_id / num_pages');
    return meta;
}

/** 官方 v2 API 默认模板：详情页 HTML 已被 Cloudflare 托管挑战，v2 是唯一稳定来源 */
const V2_GALLERIES_TEMPLATE = 'https://nhentai.net/api/v2/galleries/{gid}';
let V2_LAST_CALL = 0;

/**
 * 解析「v2 API 模板」设置项。
 * 该设置曾被用户/浏览器自动填充误填成 nhentai API Key（nhk_xxx），
 * 直接拼进 fetch() 会抛 "Failed to parse URL from nhk_xxx"，导致元数据补取全线失败。
 * 因此这里做运行期防呆：非 http(s):// 开头一律视为未配置，回退官方 v2 模板。
 */
function resolveApiTemplate(config, logger) {
    const raw = String(config.get('apiUrlTemplate') || '').trim();
    if (!raw) return V2_GALLERIES_TEMPLATE;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (logger) {
        logger.warn(`设置项「v2 API 模板」不是合法 URL（${raw.slice(0, 16)}…），已忽略并回退官方 v2 API；`
            + (String(raw).startsWith('nhk_') ? '看起来是把 API Key 填错了框，请填到「nhentai API Key」' : '请填写 http(s):// 开头的地址'));
    }
    return V2_GALLERIES_TEMPLATE;
}

/** v2 API 节流：匿名 20 次/分钟 → 3.2s；带 API Key 45 次/分钟 → 1.5s（可用 nhApiMinIntervalMs 覆盖） */
async function v2Throttle(config) {
    const raw = Number(config.get('nhApiMinIntervalMs'));
    const withKey = !!String(config.get('nhApiKey') || '').trim();
    const gap = Number.isFinite(raw) && raw > 0 ? raw : (withKey ? 1500 : 3200);
    const wait = V2_LAST_CALL + gap - Date.now();
    if (wait > 0) await sleep(wait);
    V2_LAST_CALL = Date.now();
}

/** 源1（首选）：官方 v2 API / 自定义 API 模板（支持 nhApiKey，带节流与 429 退避） */
async function fetchMetaFromV2(gid, config, logger, template) {
    const url = String(template || V2_GALLERIES_TEMPLATE).replace('{gid}', encodeURIComponent(gid));
    await v2Throttle(config);

    const apiKey = String(config.get('nhApiKey') || '').trim();
    const headers = browserHeaders(config, true);
    if (!apiKey) delete headers['Authorization'];

    let res;
    try {
        res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
    } catch (e) {
        throw new Error(`请求失败: ${e.message}`);
    }
    if (res.status === 429) {
        const ra = parseRetryAfter(res) || 60;
        if (logger) logger.warn(`v2 API 限流（${url}），retry-after=${ra}s`);
        throw new RateLimitError(ra);
    }
    if (res.status === 401 && apiKey) {
        // Key 失效时 gallery 端点其实仍按匿名读取（静默忽略无效 Key）→ 去掉 Authorization 重试一次
        if (logger) logger.warn('nhentai API Key 无效（401），改用匿名请求重试（20 次/分钟）');
        delete headers['Authorization'];
        try {
            res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
        } catch (e) {
            throw new Error(`请求失败: ${e.message}`);
        }
    }
    if (res.status === 403) {
        const err = new Error('403 被拦截（Cloudflare/反爬）');
        err.status = 403;
        throw err;
    }
    if (res.status === 404) {
        const err = new Error('404 不存在');
        err.status = 404;
        throw err;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    let json;
    try { json = await res.json(); } catch (e) { throw new Error('v2 响应不是 JSON'); }
    const meta = parseGalleryApi(json, gid);
    if (!meta || !meta.mediaId || !meta.numPages) throw new Error('v2 响应缺少 media_id / num_pages');
    if (logger) {
        const src = /nhentai\.net/i.test(url) ? '官方 v2 API' : '自定义 API';
        logger.info(`元数据来源: ${src}${apiKey ? '（API Key）' : '（匿名 20 次/分钟）'} → media_id=${meta.mediaId}, ${meta.numPages} 页`);
    }
    return meta;
}

/**
 * 校验 nhentai API Key 是否有效。
 * 判据（实测）：`GET /api/v2/user` 需要认证 —— 无 Key / 无效 Key 均返回 401，有效 Key 返回 200（含用户信息）。
 * 注意：gallery 详情端点对无效 Key 会静默按匿名处理（仍 200），所以必须用 /user 才能真正确认 Key 是否生效
 *      （这也是 nhentai 账号里 API Key 显示 "Never used" 的原因：此前我们的请求从未带过 Key）。
 */
async function verifyApiKey(config, logger, overrideKey) {
    const apiKey = String(overrideKey != null ? overrideKey : (config.get('nhApiKey') || '')).trim();
    if (!apiKey) return { ok: false, error: '未配置 API Key（匿名额度 20 次/分钟）' };

    const headers = {
        'User-Agent': config.get('userAgent') || 'nh-download-server',
        'Accept': 'application/json',
        'Authorization': `Key ${apiKey}`
    };
    let res;
    try {
        res = await fetch('https://nhentai.net/api/v2/user', { headers, signal: AbortSignal.timeout(15000) });
    } catch (e) {
        return { ok: false, error: `请求失败: ${e.message}` };
    }
    if (res.status === 200) {
        let user = null;
        try { user = await res.json(); } catch (e) { /* 非 JSON 也算通过 */ }
        if (logger) {
            const name = user && user.username ? `（用户 ${user.username}）` : '';
            logger.info(`nhentai API Key 校验通过${name} → 45 次/分钟`);
        }
        return { ok: true, user };
    }
    if (res.status === 401) return { ok: false, error: 'API Key 无效或已过期（nhentai.net → Settings → API Keys）' };
    if (res.status === 429) return { ok: false, error: '被限流（429），请稍后再试' };
    return { ok: false, error: `HTTP ${res.status}` };
}

/**
 * 抓取并解析本子元数据：
 *   1) **v2 API 优先**（官方 JSON 接口，支持 nhApiKey；HTML 详情页已被 Cloudflare 托管挑战，必然 403）
 *   2) HTML 详情页兜底（仅在 v2 不可用且配置了有效 Cookie 时才有意义）
 * 建议方式：油猴脚本推送时直接附带 meta，服务端即可纯 CDN 下载，零元数据请求。
 */
async function fetchGalleryMeta(gid, config, logger) {
    const errors = [];

    const apiDisabled = config.get('nhApiDisabled') === true;
    if (!apiDisabled) {
        const tpl = resolveApiTemplate(config, logger);
        try {
            return await fetchMetaFromV2(gid, config, logger, tpl);
        } catch (e) {
            // 严重限流且没有 Cookie：HTML 也必然被挑战，直接抛出更清晰
            if (e instanceof RateLimitError && e.retryAfterSec > 20 && !String(config.get('nhCookie') || '').trim()) {
                throw e;
            }
            errors.push(`API: ${e.message}`);
            if (logger) logger.warn(`本子 ${gid} API 元数据获取失败(${e.message})`);
        }
    } else {
        errors.push('API: 已禁用（nhApiDisabled=true）');
    }

    try {
        return await fetchMetaFromHtml(gid, config, logger);
    } catch (e) {
        if (e instanceof RateLimitError && e.retryAfterSec > 20) throw e;
        errors.push(`详情页: ${e.message}`);
        if (logger) logger.warn(`本子 ${gid} 详情页元数据获取失败(${e.message})`);
    }

    const err = new Error(`元数据获取失败：${errors.join('；')}（建议从 nHentai 页面重新推送本子，脚本会自动附带元数据）`);
    if (errors.some(m => /429|限流/.test(m))) err.retryAfterSec = 30;
    throw err;
}

module.exports = { parseGalleryHtml, parseGalleryApi, fetchGalleryMeta, verifyApiKey, hasExtraneousAdsTag, RateLimitError, TYPE_MAP, resolveApiTemplate, V2_GALLERIES_TEMPLATE };
