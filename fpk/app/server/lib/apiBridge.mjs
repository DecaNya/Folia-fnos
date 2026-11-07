// 把仓库自带的 Vercel 风格处理函数挂到普通 http 服务上：
//   - Node 风格 (req, res)：generate-theme、lyric-proxy，补上 Express 的 req.body/req.query/res.status().json()
//   - Edge 风格 (Request) => Response：generate-theme_openai、segment-lyrics，用适配器转换
import { readBody, sendJson } from './http.mjs';
import { error as logError } from './logs.mjs';

// 处理器按需加载：Gemini 那条依赖 @google/genai，纯 OpenAI 部署没有这个包，不应该影响整个网关启动。
const HANDLERS = {
    '/api/generate-theme': { kind: 'node', load: () => import('../../api/generate-theme.js') },
    '/api/lyric-proxy': { kind: 'node', load: () => import('../../api/lyric-proxy.js') },
    '/api/generate-theme_openai': { kind: 'edge', load: () => import('../../api/generate-theme_openai.js') },
    '/api/segment-lyrics': { kind: 'edge', load: () => import('../../api/segment-lyrics.js') },
};

const loaded = new Map();

async function resolveHandler(pathname) {
    if (loaded.has(pathname)) return loaded.get(pathname);
    const entry = HANDLERS[pathname];
    if (!entry) return null;
    try {
        const module = await entry.load();
        const resolved = { kind: entry.kind, handler: module.default };
        loaded.set(pathname, resolved);
        return resolved;
    } catch (err) {
        loaded.set(pathname, { kind: entry.kind, handler: null, error: err.message });
        logError('api', `加载 ${pathname} 失败：${err.message}`);
        return loaded.get(pathname);
    }
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length']);

function attachExpressHelpers(req, res, url, rawBody) {
    req.query = Object.fromEntries(url.searchParams.entries());
    if (rawBody?.length) {
        const type = String(req.headers['content-type'] || '');
        if (/application\/json/i.test(type)) {
            try {
                req.body = JSON.parse(rawBody.toString('utf8'));
            } catch {
                req.body = {};
            }
        } else if (/application\/x-www-form-urlencoded/i.test(type)) {
            req.body = Object.fromEntries(new URLSearchParams(rawBody.toString('utf8')).entries());
        } else {
            req.body = rawBody;
        }
    } else {
        req.body = {};
    }
    res.status = (code) => {
        res.statusCode = code;
        return res;
    };
    res.json = (payload) => {
        const body = Buffer.from(JSON.stringify(payload));
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', body.length);
        res.end(body);
        return res;
    };
    res.send = (payload) => {
        res.end(Buffer.isBuffer(payload) ? payload : String(payload));
        return res;
    };
}

function toFetchHeaders(nodeHeaders) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(nodeHeaders)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP.has(key.toLowerCase())) continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
    }
    return headers;
}

async function runEdge(handler, req, res, url, rawBody) {
    const origin = `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host || 'localhost'}`;
    const search = url.searchParams?.toString();
    const request = new Request(`${origin}${url.pathname}${search ? `?${search}` : ''}`, {
        method: req.method,
        headers: toFetchHeaders(req.headers),
        body: rawBody?.length ? rawBody : undefined,
    });
    const response = await handler(request);
    const outHeaders = {};
    response.headers.forEach((value, key) => {
        if (!HOP_BY_HOP.has(key.toLowerCase())) outHeaders[key] = value;
    });
    const body = Buffer.from(await response.arrayBuffer());
    outHeaders['Content-Length'] = body.length;
    res.writeHead(response.status, outHeaders);
    res.end(body);
}

/** 返回 true 表示这个路径由内置 API 处理。 */
export async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (pathname === '/api/healthz') {
        sendJson(res, 200, { ok: true });
        return true;
    }
    const resolved = await resolveHandler(pathname);
    if (!resolved) return false;
    if (!resolved.handler) {
        sendJson(res, 501, { error: `该接口在当前部署中不可用：${resolved.error}` });
        return true;
    }

    let rawBody = Buffer.alloc(0);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        try {
            rawBody = await readBody(req, 4 * 1024 * 1024);
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
            return true;
        }
    }

    try {
        if (resolved.kind === 'node') {
            attachExpressHelpers(req, res, url, rawBody);
            await resolved.handler(req, res);
        } else {
            await runEdge(resolved.handler, req, res, url, rawBody);
        }
    } catch (err) {
        logError('api', `${pathname} 失败：${err?.stack || err?.message || err}`);
        if (!res.headersSent) sendJson(res, 500, { error: err?.message || 'Internal Server Error' });
        else res.end();
    }
    return true;
}
