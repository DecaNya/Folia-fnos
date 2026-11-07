// HTTP 小工具：读包体、写 JSON、按 Range 发文件、解析 cookie、SSE。
import fs from 'node:fs';
import path from 'node:path';

export const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.mp3': 'audio/mpeg',
    '.flac': 'audio/flac',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.ogg': 'audio/ogg',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.wasm': 'application/wasm',
    '.bin': 'application/octet-stream',
    '.txt': 'text/plain; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
};

export function mimeFor(file) {
    return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

export function readBody(req, limit = 8 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > limit) {
                req.destroy();
                reject(Object.assign(new Error('body too large'), { statusCode: 413 }));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

export async function readJson(req, limit) {
    const raw = await readBody(req, limit);
    if (!raw.length) return {};
    try {
        return JSON.parse(raw.toString('utf8'));
    } catch {
        throw Object.assign(new Error('invalid json'), { statusCode: 400 });
    }
}

export function sendJson(res, status, payload, extraHeaders = {}) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders,
    });
    res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
    const body = Buffer.from(String(text));
    res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
    res.end(body);
}

/** 解析 Cookie 头为对象。 */
export function parseCookies(header) {
    const out = {};
    if (!header) return out;
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index < 0) continue;
        const key = part.slice(0, index).trim();
        if (!key) continue;
        out[key] = decodeURIComponent(part.slice(index + 1).trim());
    }
    return out;
}

export function serializeCookie(name, value, options = {}) {
    const parts = [`${name}=${encodeURIComponent(value)}`];
    if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
    parts.push(`Path=${options.path || '/'}`);
    if (options.httpOnly !== false) parts.push('HttpOnly');
    parts.push(`SameSite=${options.sameSite || 'Lax'}`);
    if (options.secure) parts.push('Secure');
    return parts.join('; ');
}

/**
 * 按 Range 发送文件。封面/音频/视频都走这里，浏览器拖动进度条依赖 206 与 Content-Range。
 * 文件不存在返回 false，交给调用方兜底。
 */
export function sendFile(req, res, file, { cacheControl = 'no-cache', download = false } = {}) {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch {
        return false;
    }
    if (!stat.isFile()) return false;

    const type = mimeFor(file);
    const range = req.headers.range;
    const baseHeaders = {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
        'Last-Modified': stat.mtime.toUTCString(),
    };
    if (download) baseHeaders['Content-Disposition'] = `attachment; filename="${encodeURIComponent(path.basename(file))}"`;

    if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!match) {
            res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return true;
        }
        let start = match[1] === '' ? null : Number(match[1]);
        let end = match[2] === '' ? null : Number(match[2]);
        if (start === null) {
            // 后缀范围：bytes=-N
            const suffix = end ?? 0;
            start = Math.max(0, stat.size - suffix);
            end = stat.size - 1;
        } else {
            end = end === null ? stat.size - 1 : Math.min(end, stat.size - 1);
        }
        if (start > end || start >= stat.size) {
            res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${stat.size}` });
            res.end();
            return true;
        }
        res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Content-Length': end - start + 1,
        });
        if (req.method === 'HEAD') {
            res.end();
            return true;
        }
        fs.createReadStream(file, { start, end }).pipe(res);
        return true;
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (req.method === 'HEAD') {
        res.end();
        return true;
    }
    fs.createReadStream(file).pipe(res);
    return true;
}

/** Server-Sent Events 通道。 */
export function openSse(req, res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const heartbeat = setInterval(() => {
        try {
            res.write(': ping\n\n');
        } catch {
            /* 连接已断 */
        }
    }, 15000);
    req.on('close', () => clearInterval(heartbeat));
    return {
        send(event, data) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        },
        close() {
            clearInterval(heartbeat);
            res.end();
        },
    };
}
