// 反代：把 /netease /kugou /qq 的请求转给本机子进程，负责注入登录态、收集新登录态、改写 CDN 直链。
import http from 'node:http';
import { paths, BASE_PATH } from './paths.mjs';
import { getPort } from './sources.mjs';
import { readCookie, writeCookie, captureFromJson, captureSetCookie } from './cookies.mjs';
import { getSettings } from './settings.mjs';

export { readCookie, writeCookie };

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'host', 'content-length']);

// 会被改写成 NAS 代理的 CDN 域名后缀。
const REWRITE_SUFFIXES = [
    '.music.126.net',
    '.126.net',
    '.163.com',
    '.gtimg.cn',
    '.qqmusic.qq.com',
    '.kugou.com',
    '.kgimg.com',
    '.kugou.net',
];

const REWRITE_PATTERN = new RegExp(
    `https?://[^"'\\\\\\s)]*?(?:${REWRITE_SUFFIXES.map((suffix) => suffix.replace(/\./g, '\\.')).join('|')})[^"'\\\\\\s)]*`,
    'g',
);

// v=2：带上版本号，绕开客户端在旧版本里存下的坏缓存（封面 blob 曾被按错误类型缓存）。
const MEDIA_VERSION = '2';

// 按资源类型判断要不要走 NAS 代理。mode 见 settings.media.mode：
//   nas    全部走 NAS（默认，封面/音频都不依赖浏览器直连）
//   audio  只有音频直连 CDN，图片仍走 NAS（省带宽又不踩封面的 CORS）
//   direct 全部直连（最省 NAS 带宽，但封面可能因 CDN 没给 CORS 头而失败）
const AUDIO_EXT = /\.(mp3|flac|m4a|aac|wav|ogg|ape|opus|wma)(\?|#|$)/i;
const IMAGE_EXT = /\.(jpg|jpeg|png|webp|gif|bmp|avif)(\?|#|$)/i;

function mediaMode() {
    const mode = getSettings().media?.mode;
    return mode === 'audio' || mode === 'direct' ? mode : 'nas';
}

function shouldProxy(url, mode) {
    if (mode === 'direct') return false;
    if (mode === 'audio') return !AUDIO_EXT.test(url);
    return true;
}

function rewriteUrls(text) {
    const mode = mediaMode();
    if (mode === 'direct') return text;
    // 用 base64url 承载原始地址：Folia 前端会把「含 126.net 的 URL」当网易云直链重拼成 ?param=NxN，
    // 明文域名放在查询串里会让它把 url= 参数整个丢掉，代理就收到无 url 的请求。
    return text.replace(REWRITE_PATTERN, (url) => (
        shouldProxy(url, mode)
            ? `${BASE_PATH}/proxy/media?v=${MEDIA_VERSION}&u=${Buffer.from(url, 'utf8').toString('base64url')}`
            : url
    ));
}

function withCookieQuery(id, target, cookie) {
    if (!cookie) return target;
    // 网易云与酷狗的模块都支持把 cookie 放进查询参数（自己解成键值对），两条都带，兼容不同端点。
    if (id !== 'netease' && id !== 'kugou') return target;
    const [pathname, query = ''] = target.split('?');
    const params = new URLSearchParams(query);
    // 必须覆盖前端带来的 cookie：浏览器里没有登录态，前端会退到匿名 cookie，
    // 用了它播放请求会被当成未登录，只会拿到 30~40 秒试听片段。
    params.set('cookie', cookie);
    return `${pathname}?${params.toString()}`;
}

/**
 * @param {'netease'|'kugou'|'qq'} id
 * @param {string} subpath 去掉前缀后的路径（含查询串）
 */
export function proxyUpstream(id, subpath, req, res, bodyBuffer) {
    const port = getPort(id);
    if (!port) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 503, msg: `${id} 服务未就绪` }));
        return;
    }

    const cookie = readCookie(id);
    let target = subpath.startsWith('/') ? subpath : `/${subpath}`;
    target = withCookieQuery(id, target, cookie);

    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (HOP_BY_HOP.has(lower) || lower === 'cookie') continue;
        headers[key] = value;
    }
    if (cookie) headers.cookie = cookie;

    const options = {
        host: '127.0.0.1',
        port,
        path: target,
        method: req.method,
        headers,
        timeout: 30000,
    };
    if (bodyBuffer?.length) options.headers['content-length'] = bodyBuffer.length;

    const upstream = http.request(options, (upstreamRes) => {
        const chunks = [];
        upstreamRes.on('data', (chunk) => chunks.push(chunk));
        upstreamRes.on('end', () => {
            const raw = Buffer.concat(chunks);
            const type = String(upstreamRes.headers['content-type'] || '');
            const setCookie = upstreamRes.headers['set-cookie'];
            if (setCookie) captureSetCookie(id, Array.isArray(setCookie) ? setCookie : [setCookie]);

            const outHeaders = {};
            for (const [key, value] of Object.entries(upstreamRes.headers)) {
                const lower = key.toLowerCase();
                if (HOP_BY_HOP.has(lower) || lower === 'set-cookie' || lower === 'content-length') continue;
                outHeaders[key] = value;
            }
            outHeaders['Cache-Control'] = 'no-store';

            if (raw.length && /json|javascript|text/i.test(type)) {
                const text = raw.toString('utf8');
                // 匿名注册接口返回的是「游客 cookie」，收进来会把账号的 MUSIC_A_T/MUSIC_R_T 覆盖掉。
                if (!/\/register\/anonimous/.test(target)) captureFromJson(id, text);
                const out = Buffer.from(rewriteUrls(text), 'utf8');
                outHeaders['content-length'] = out.length;
                res.writeHead(upstreamRes.statusCode || 200, outHeaders);
                res.end(out);
                return;
            }

            outHeaders['content-length'] = raw.length;
            res.writeHead(upstreamRes.statusCode || 200, outHeaders);
            res.end(raw);
        });
        upstreamRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
        });
    });

    upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', (err) => {
        if (!res.headersSent) {
            res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ code: 502, msg: `上游不可用：${err.message}` }));
        } else {
            res.end();
        }
    });
    if (bodyBuffer?.length) upstream.write(bodyBuffer);
    upstream.end();
}
