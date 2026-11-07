// 音源登录态：每个平台一份 cookie 串，存在 NAS 上，所有浏览器共享。
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';
import { log } from './logs.mjs';

const FILES = {
    netease: paths.neteaseCookie,
    qq: path.join(paths.data, 'qq_cookie.txt'),
    kugou: path.join(paths.data, 'kugou_cookie.txt'),
};

const cache = new Map();

export function readCookie(provider) {
    const file = FILES[provider];
    if (!file) return '';
    try {
        const stat = fs.statSync(file);
        const hit = cache.get(provider);
        if (hit && hit.mtime === stat.mtimeMs) return hit.value;
        const value = fs.readFileSync(file, 'utf8').trim();
        cache.set(provider, { mtime: stat.mtimeMs, value });
        return value;
    } catch {
        cache.delete(provider);
        return '';
    }
}

export function writeCookie(provider, value) {
    const file = FILES[provider];
    if (!file) return;
    fs.mkdirSync(paths.data, { recursive: true });
    fs.writeFileSync(file, String(value || '').trim(), { mode: 0o600 });
    cache.delete(provider);
}

/** 合并新旧 cookie 串，同名键以新值为准。 */
export function mergeCookie(existing, incoming) {
    const map = new Map();
    for (const chunk of String(existing || '').split(';')) {
        const index = chunk.indexOf('=');
        if (index <= 0) continue;
        map.set(chunk.slice(0, index).trim(), chunk.slice(index + 1).trim());
    }
    for (const chunk of String(incoming || '').split(';')) {
        const index = chunk.indexOf('=');
        if (index <= 0) continue;
        const key = chunk.slice(0, index).trim();
        const value = chunk.slice(index + 1).trim();
        if (key) map.set(key, value);
    }
    return [...map.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

/** 从上游 JSON 里捞 cookie（网易云与 QQ 的扫码检查都会在 body 里回 cookie）。 */
export function captureFromJson(provider, text) {
    try {
        const payload = JSON.parse(text);
        const candidate = payload?.cookie
            || payload?.data?.cookie
            || (Array.isArray(payload?.cookies) ? payload.cookies.join('; ') : '');
        if (typeof candidate === 'string' && candidate.includes('=')) {
            const merged = mergeCookie(readCookie(provider), candidate);
            if (merged !== readCookie(provider)) {
                writeCookie(provider, merged);
                log(provider, `已更新登录态（${candidate.split(';').length} 项）`);
            }
            return true;
        }
    } catch {
        /* 不是 JSON 就算了 */
    }
    return false;
}

/** 合并上游 Set-Cookie。 */
export function captureSetCookie(provider, setCookieHeaders) {
    if (!setCookieHeaders?.length) return;
    const pairs = setCookieHeaders.map((item) => String(item).split(';')[0].trim()).filter((item) => item.includes('='));
    if (!pairs.length) return;
    const merged = mergeCookie(readCookie(provider), pairs.join('; '));
    if (merged !== readCookie(provider)) {
        writeCookie(provider, merged);
        log(provider, '已更新登录态（Set-Cookie）');
    }
}

export function hasCookie(provider) {
    return Boolean(readCookie(provider));
}
