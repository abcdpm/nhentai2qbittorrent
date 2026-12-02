'use strict';
/**
 * 可选图像增强（全部依赖可选安装，缺失时返回 null/false，adfilter 自动降级为「尺寸 + sha1」）：
 *   - dHash（64-bit 感知哈希）：抗重压缩 / 缩放 / 转格式，用于跨本广告图指纹匹配
 *   - 二维码检出：汉化组引流/赞助页的强特征（漫画正文极少出现二维码）
 *
 * 依赖：
 *   sharp  —— 已在 optionalDependencies（WebP 转换也用它）
 *   jsqr   —— 纯 JS（无 native 编译），仅用于二维码检出
 */
let sharpMod = null;
let jsqrMod = null;
let loaded = false;

function load() {
    if (loaded) return { sharp: sharpMod, jsqr: jsqrMod };
    loaded = true;
    try { sharpMod = require('sharp'); } catch (e) { sharpMod = null; }
    try { jsqrMod = require('jsqr'); } catch (e) { jsqrMod = null; }
    return { sharp: sharpMod, jsqr: jsqrMod };
}

/** 是否具备图像解码能力（sharp） */
function available() {
    return !!load().sharp;
}

/** 是否具备二维码检出能力（sharp + jsqr） */
function qrAvailable() {
    const m = load();
    return !!m.sharp && !!m.jsqr;
}

function toHex64(bits) {
    let hex = '';
    for (let i = 0; i < 64; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    return hex;
}

/**
 * dHash：缩放到 9×8 灰度，比较相邻像素 → 64 bit（16 字符 hex）。
 * 同一张广告图被重新压缩/缩放后仍能得到相同或极小距离的指纹。
 */
async function dHash(file) {
    const { sharp } = load();
    if (!sharp) return null;
    try {
        const { data } = await sharp(file)
            .greyscale()
            .resize(9, 8, { fit: 'fill' })
            .raw()
            .toBuffer({ resolveWithObject: true });
        let bits = '';
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                const i = y * 9 + x;
                bits += data[i] < data[i + 1] ? '1' : '0';
            }
        }
        return toHex64(bits);
    } catch (e) {
        return null;
    }
}

/** 两个 64-bit 十六进制哈希的汉明距离（0~64）；参数非法返回 64 */
function hamming(a, b) {
    const sa = String(a || '');
    const sb = String(b || '');
    if (sa.length !== 16 || sb.length !== 16) return 64;
    let dist = 0;
    for (let i = 0; i < 16; i++) {
        const x = parseInt(sa[i], 16) ^ parseInt(sb[i], 16);
        if (!Number.isFinite(x)) return 64;
        dist += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1);
    }
    return dist;
}

/** 二维码检出（缩到 600px 内再扫，兼顾速度与成功率） */
async function hasQrCode(file) {
    const m = load();
    if (!m.sharp || !m.jsqr) return false;
    try {
        const { data, info } = await m.sharp(file)
            .resize(600, 600, { fit: 'inside' })
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });
        const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
        return !!m.jsqr(pixels, info.width, info.height);
    } catch (e) {
        return false;
    }
}

module.exports = { available, qrAvailable, dHash, hamming, hasQrCode, load };
