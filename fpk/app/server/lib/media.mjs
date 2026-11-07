// 媒体代理：封面/歌词图等小文件在 NAS 落盘缓存，音频/视频按 Range 直通。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { paths } from './paths.mjs';
import { sendFile, mimeFor } from './http.mjs';
import { getSettings } from './settings.mjs';
import { log, warn } from './logs.mjs';

const ALLOWED_SUFFIXES = [
    '.music.126.net',
    '.126.net',
    '.163.com',
    '.gtimg.cn',
    '.qqmusic.qq.com',
    '.kugou.com',
    '.kgimg.com',
    '.kugou.net',
];

const CACHEABLE_TYPES = /^(image|text|application\/json)/i;
const CACHEABLE_MAX_BYTES = 8 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function allowed(hostname) {
    const lower = hostname.toLowerCase();
    return ALLOWED_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/** 按文件头判断真实类型：上游偶尔把 PNG 标成 image/jpeg，靠 content-type 存盘会让浏览器拒渲染。 */
function sniffImageType(buffer) {
    if (!buffer || buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') return 'image/avif';
    return null;
}

function cacheKey(url) {
    return crypto.createHash('sha1').update(url).digest('hex');
}

function cachePathFor(url, contentType) {
    const ext = (() => {
        if (/png/i.test(contentType)) return '.png';
        if (/jpe?g/i.test(contentType)) return '.jpg';
        if (/webp/i.test(contentType)) return '.webp';
        if (/avif/i.test(contentType)) return '.avif';
        if (/gif/i.test(contentType)) return '.gif';
        if (/svg/i.test(contentType)) return '.svg';
        return '.bin';
    })();
    return path.join(paths.mediaCache, `${cacheKey(url)}${ext}`);
}

export function pruneCache() {
    const limit = Number(getSettings().media?.cacheMaxBytes) || 0;
    if (!limit) return;
    let entries = [];
    try {
        entries = fs.readdirSync(paths.mediaCache).map((name) => {
            const file = path.join(paths.mediaCache, name);
            const stat = fs.statSync(file);
            return { file, size: stat.size, mtime: stat.mtimeMs };
        });
    } catch {
        return;
    }
    let total = entries.reduce((sum, item) => sum + item.size, 0);
    if (total <= limit) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const entry of entries) {
        if (total <= limit * 0.8) break;
        try {
            fs.unlinkSync(entry.file);
            total -= entry.size;
        } catch {
            /* 忽略 */
        }
    }
}

/** 解出要代理的原始地址：优先 base64url 的 u=，兼容旧的 url=。 */
export function resolveMediaTarget(searchParams) {
    const encoded = searchParams.get('u');
    if (encoded) {
        try {
            return Buffer.from(encoded, 'base64url').toString('utf8');
        } catch {
            return '';
        }
    }
    return searchParams.get('url') || '';
}

export function proxyMedia(req, res, requestUrl) {
    let target;
    try {
        target = new URL(requestUrl);
    } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad url');
        return;
    }
    if (!/^https?:$/.test(target.protocol) || !allowed(target.hostname)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('host not allowed');
        return;
    }

    const hasRange = Boolean(req.headers.range);
    log('media', `GET ${target.hostname}${target.pathname.slice(0, 60)} range=${hasRange ? 'yes' : 'no'}`);
    const cached = hasRange ? null : cachePathFor(target.href, '');
    if (!hasRange) {
        // 缓存文件名带扩展名，先按前缀找。
        try {
            const key = cacheKey(target.href);
            const hit = fs.readdirSync(paths.mediaCache).find((name) => name.startsWith(`${key}.`));
            if (hit) {
                const file = path.join(paths.mediaCache, hit);
                const head = fs.readFileSync(file).subarray(0, 16);
                const realType = sniffImageType(head);
                if (realType) {
                    res.setHeader('Content-Type', realType);
                    res.setHeader('Access-Control-Allow-Origin', '*');
                }
                if (sendFile(req, res, file, { cacheControl: 'public, max-age=604800' })) return;
            }
        } catch {
            /* 缓存目录还不存在 */
        }
    }

    const mod = target.protocol === 'https:' ? https : http;
    const headers = {
        'User-Agent': UA,
        Referer: target.hostname.includes('126.net') || target.hostname.includes('163.com')
            ? 'https://music.163.com/'
            : `https://${target.hostname}/`,
        Accept: '*/*',
    };
    if (hasRange) headers.Range = req.headers.range;

    const upstream = mod.request(target, { method: 'GET', headers, timeout: 30000 }, (upstreamRes) => {
        const type = String(upstreamRes.headers['content-type'] || 'application/octet-stream');
        const size = Number(upstreamRes.headers['content-length'] || 0);
        const cacheable = !hasRange && upstreamRes.statusCode === 200 && CACHEABLE_TYPES.test(type) && size > 0 && size <= CACHEABLE_MAX_BYTES;
        if (upstreamRes.statusCode !== 200 && upstreamRes.statusCode !== 206) {
            warn('media', `${target.hostname} 返回 ${upstreamRes.statusCode}`);
        }

        if (cacheable) {
            // 小文件先收完再落盘：按魔数定真实类型，避免上游 content-type 和字节不一致。
            const chunks = [];
            upstreamRes.on('data', (chunk) => chunks.push(chunk));
            upstreamRes.on('end', () => {
                const buffer = Buffer.concat(chunks);
                const realType = sniffImageType(buffer) || type;
                const file = cachePathFor(target.href, realType);
                try {
                    fs.writeFileSync(`${file}.${process.pid}.tmp`, buffer);
                    fs.renameSync(`${file}.${process.pid}.tmp`, file);
                } catch (err) {
                    warn('media', `缓存落盘失败：${err.message}`);
                }
                pruneCache();
                res.writeHead(200, {
                    'Content-Type': realType,
                    'Content-Length': buffer.length,
                    'Cache-Control': 'public, max-age=604800',
                    'Accept-Ranges': 'bytes',
                    'Access-Control-Allow-Origin': '*',
                });
                res.end(buffer);
            });
            upstreamRes.on('error', () => {
                if (!res.headersSent) res.writeHead(502);
                res.end();
            });
            return;
        }

        const outHeaders = {
            'Content-Type': type,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'public, max-age=3600',
            'Access-Control-Allow-Origin': '*',
        };
        for (const key of ['content-length', 'content-range', 'accept-ranges']) {
            if (upstreamRes.headers[key]) outHeaders[key] = upstreamRes.headers[key];
        }
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
        upstreamRes.pipe(res);
    });

    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (err) => {
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(`upstream error: ${err.message}`);
        } else {
            res.end();
        }
    });
    upstream.end();
}
