// Folia NAS 网关入口：一个 Node 进程，监听飞牛网关的 unix socket，同时提供
// 管理器页面、Folia 前端、官方 API 处理函数、三个音源反代与媒体代理。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { paths, BASE_PATH, ensureDirs, APP_DIR } from './lib/paths.mjs';
import { applyAiEnv, getSettings } from './lib/settings.mjs';
import { sendJson, sendFile, sendText, readBody } from './lib/http.mjs';
import { log, warn, error as logError } from './lib/logs.mjs';
import { startAll, stopAll, getSourceStatus } from './lib/sources.mjs';
import { proxyUpstream } from './lib/upstream.mjs';
import { writeCookie, readCookie } from './lib/cookies.mjs';
import { invalidateLoginProbe, probeLogins } from './lib/loginProbe.mjs';
import { proxyMedia, pruneCache, resolveMediaTarget } from './lib/media.mjs';
import { handleApi } from './lib/apiBridge.mjs';
import { handleManager } from './lib/manager.mjs';
import { activeWebuiDir, getFrontendState } from './lib/builder.mjs';

const SOCKET_PATH = process.env.FOLIA_SOCKET || path.join(APP_DIR, 'app.sock');
const TCP_PORT = Number(process.env.FOLIA_PORT || 0);

ensureDirs();
applyAiEnv();

function stripBase(pathname) {
    if (pathname === BASE_PATH) return '/';
    if (pathname.startsWith(`${BASE_PATH}/`)) return pathname.slice(BASE_PATH.length);
    return pathname;
}

function serveManagerAsset(req, res, pathname) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const name = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    // 允许 fonts/xxx.woff2 这种子目录，但禁止任何形式的路径穿越。
    if (name.includes('..') || !/^[\w.\-]+(\/[\w.\-]+)*$/.test(name)) return false;
    const file = path.join(paths.publicDir, name);
    if (!fs.existsSync(file)) return false;
    sendFile(req, res, file, { cacheControl: name === 'index.html' ? 'no-store' : 'no-cache' });
    return true;
}

// 一次性客户端缓存清理：旧版本把封面地址（含 ?url=）缓存进了 IndexedDB，
// 这些地址现在会 400，表现为首页正常、点进歌单全空。版本号变化时清一次缓存再重载。
const WEBUI_CACHE_GEN = '3';

// Folia 前端里 AI 主题 / 歌词分词 / 歌词代理用的是硬编码的绝对路径 /api/*，
// 应用挂在 /app/folia 下，必须把这些请求改写到网关前缀，否则会打到飞牛根路径上。
// Service Worker 会把 index.html 预缓存下来，之后导航直接返回旧的 HTML，绕过我们注入的前缀改写与缓存清理。
// 这个应用始终在线、挂在 NAS 上，离线能力没有价值，因此关掉 SW 并让已注册的那个自我注销。
const NOOP_SW_SCRIPT = '/* Folia NAS: service worker disabled by gateway */\n';
const SELF_UNREGISTER_SW = `self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',(event)=>event.waitUntil(self.registration.unregister().then(()=>self.clients.claim())));`;

const SESSION_SYNC_TAG = `<script src="${BASE_PATH}/webui/__folia-session.js"></script>`;

const API_PREFIX_SCRIPT = `<script>(function(){
var BASE='${BASE_PATH}';
function fix(u){return (typeof u==='string'&&u.indexOf('/api/')===0)?BASE+u:u;}
if(window.fetch){var of=window.fetch;window.fetch=function(input,init){
  if(typeof input==='string'){input=fix(input);}
  else if(input&&input.url){try{var url=new URL(input.url,location.href);if(url.pathname.indexOf('/api/')===0){input=new Request(BASE+url.pathname+url.search,input);}}catch(e){}}
  return of.call(this,input,init);};}
if(navigator.serviceWorker){
  try{navigator.serviceWorker.register=function(){return Promise.resolve({scope:'',unregister:function(){return Promise.resolve(true);}});};}catch(e){}
  if(navigator.serviceWorker.getRegistrations){navigator.serviceWorker.getRegistrations().then(function(rs){rs.forEach(function(r){r.unregister().catch(function(){});});}).catch(function(){});}
  if(window.caches&&caches.keys){caches.keys().then(function(ks){ks.forEach(function(k){caches.delete(k).catch(function(){});});}).catch(function(){});}
}
if(window.EventSource){var OE=window.EventSource;window.EventSource=function(u,o){return new OE(fix(u),o);};window.EventSource.prototype=OE.prototype;}
var xo=XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open=function(method,url){var args=[].slice.call(arguments);args[1]=fix(url);return xo.apply(this,args);};
})();</script>`;
const CACHE_PURGE_SCRIPT = `<script>(function(){try{
var GEN='${WEBUI_CACHE_GEN}';
if(localStorage.getItem('folia_gw_cache_gen')===GEN)return;
localStorage.setItem('folia_gw_cache_gen',GEN);
var stores=['api_cache','media_cache','user_cache','metadata_cache','theme_registry'];
var done=false;
function finish(){if(done)return;done=true;try{location.reload();}catch(e){}}
var req=indexedDB.open('KineticPlayerDB');
req.onsuccess=function(){
  var db=req.result;
  try{
    var names=stores.filter(function(n){return db.objectStoreNames.contains(n);});
    var tx=db.transaction(names,'readwrite');
    names.forEach(function(n){tx.objectStore(n).clear();});
    tx.oncomplete=function(){db.close();finish();};
    tx.onerror=finish;tx.onabort=finish;
  }catch(e){db.close();finish();}
};
req.onerror=function(){finish();};
setTimeout(finish,2000);
}catch(e){}})();</script>`;

/** 首页 HTML 注入清理脚本：只改 index.html，其他静态文件照旧。 */
// 网易云登录态缓存：true 才把 cookie 同步进浏览器。每 30 秒最多探测一次。
let sessionAlive = false;
let sessionCheckedAt = 0;
let sessionChecking = false;
function refreshSessionFlag() {
    if (sessionChecking || Date.now() - sessionCheckedAt < 30000) return;
    if (!readCookie('netease')) {
        sessionAlive = false;
        sessionCheckedAt = Date.now();
        return;
    }
    sessionChecking = true;
    probeLogins()
        .then((result) => {
            sessionAlive = Boolean(result?.netease?.loggedIn);
        })
        .catch(() => {
            sessionAlive = false;
        })
        .finally(() => {
            sessionChecking = false;
            sessionCheckedAt = Date.now();
        });
}

function serveWebuiIndex(req, res, file) {
    try {
        const html = fs.readFileSync(file, 'utf8');
        const inject = `${SESSION_SYNC_TAG}${API_PREFIX_SCRIPT}${CACHE_PURGE_SCRIPT}`;
        const out = html.includes('</head>')
            ? html.replace('</head>', `${inject}</head>`)
            : inject + html;
        const body = Buffer.from(out, 'utf8');
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': body.length,
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(body);
        return true;
    } catch {
        return false;
    }
}

function serveWebui(req, res, pathname) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const root = activeWebuiDir();
    let rel = pathname.replace(/^\/webui\/?/, '');
    if (rel === '') rel = 'index.html';
    if (rel === 'registerSW.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(NOOP_SW_SCRIPT);
        return true;
    }
    if (rel === 'sw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(SELF_UNREGISTER_SW);
        return true;
    }
    if (rel === '__folia-session.js') {
        // 把 NAS 端的登录态同步到浏览器 localStorage：Folia 的「已登录」判断读的是本地
        // online_provider:<id>:cookie，没有它就会把账号当游客（自建歌单、红心、头像都不对）。
        // 只有服务端确认「真的登录着」才同步：登录过期时不要往浏览器里塞一个已失效的 cookie，
        // 否则 Folia 每次启动都会读出一份假登录态再自我清理。探测是异步的，这里读缓存并顺手刷新。
        refreshSessionFlag();
        const neteaseCookie = readCookie('netease');
        const alive = sessionAlive;
        const body = `(function(){try{
var k='online_provider:netease:cookie';
var v=${JSON.stringify(alive ? neteaseCookie : '')};
if(v){localStorage.setItem(k,v);}else{localStorage.removeItem(k);}
}catch(e){}})();`;
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(body);
        return true;
    }
    if (rel === 'runtime-config.js') {
        const settings = getSettings();
        const provider = settings.ai?.provider === 'openai' ? 'openai' : 'gemini';
        const body = `window.__FOLIA_RUNTIME_CONFIG__={aiProvider:"${provider}"};`;
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(body);
        return true;
    }
    const decoded = (() => {
        try {
            return decodeURIComponent(rel);
        } catch {
            return rel;
        }
    })();
    const file = path.normalize(path.join(root, decoded));
    if (!file.startsWith(root)) {
        sendText(res, 403, 'Forbidden');
        return true;
    }
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        if (file.endsWith(`${path.sep}index.html`)) return serveWebuiIndex(req, res, file);
        const isHtml = file.endsWith('.html');
        const immutable = /\/assets\//.test(file);
        sendFile(req, res, file, {
            cacheControl: isHtml ? 'no-store' : immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        });
        return true;
    }
    // SPA 兜底：非静态资源的路径一律回 index.html。
    if (!path.extname(decoded)) {
        serveWebuiIndex(req, res, path.join(root, 'index.html'));
        return true;
    }
    sendText(res, 404, 'Not Found');
    return true;
}

const server = http.createServer(async (req, res) => {
    let url;
    try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
        return sendText(res, 400, 'Bad Request');
    }
    const pathname = stripBase(url.pathname);


    try {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
                'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '*',
            });
            return res.end();
        }

        if (pathname === '/healthz') return sendJson(res, 200, { ok: true, sources: getSourceStatus() });

        if (pathname.startsWith('/api/manager')) {
            const handled = await handleManager(req, res, { pathname, searchParams: url.searchParams });
            if (!handled) sendJson(res, 404, { error: 'not found' });
            return undefined;
        }

        if (pathname.startsWith('/api/')) {
            const handled = await handleApi(req, res, { pathname, searchParams: url.searchParams });
            if (!handled) sendJson(res, 404, { error: 'not found' });
            return undefined;
        }

        // 酷狗/QQ 的 API 没有 /logout 路由，前端启动时会调一次，404 会在控制台留下错误。
        // 这里当成「清掉本地登录态」处理，直接回成功。
        if (pathname === '/kugou/logout' || pathname === '/qq/logout') {
            writeCookie(pathname.startsWith('/kugou') ? 'kugou' : 'qq', '');
            invalidateLoginProbe();
            return sendJson(res, 200, { status: 1, error_code: 0, data: null });
        }

        if (pathname.startsWith('/netease') || pathname.startsWith('/kugou') || pathname.startsWith('/qq')) {
            const id = pathname.split('/')[1];
            const subpath = pathname.slice(id.length + 1) || '/';
            const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req, 16 * 1024 * 1024);
            const query = url.search || '';
            return proxyUpstream(id, `${subpath}${query}`, req, res, body);
        }

        if (pathname === '/proxy/media') {
            const target = resolveMediaTarget(url.searchParams);
            if (!target) return sendText(res, 400, 'missing url');
            return proxyMedia(req, res, target);
        }

        if (pathname.startsWith('/webui')) return serveWebui(req, res, pathname);

        if (serveManagerAsset(req, res, pathname)) return undefined;

        return sendText(res, 404, 'Not Found');
    } catch (err) {
        logError('http', `${req.method} ${pathname} 出错：${err?.stack || err?.message || err}`);
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.end();
    }
});

server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

function listen(port) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            server.removeListener('error', reject);
            resolve();
        });
    });
}

async function boot() {
    try {
        fs.rmSync(SOCKET_PATH, { force: true });
    } catch {
        /* 忽略 */
    }

    const started = listen(SOCKET_PATH).catch(async (err) => {
        warn('boot', `socket 监听失败（${err.message}），改用 TCP 回环`);
        await listen(TCP_PORT || 39100);
    });
    await started;
    try {
        fs.chmodSync(SOCKET_PATH, 0o666);
    } catch {
        /* 有的文件系统不支持 */
    }

    log('boot', `Folia 网关已启动：socket=${SOCKET_PATH} base=${BASE_PATH}`);
    log('boot', `前端：${getFrontendState().active === 'custom' ? `已更新 ${getFrontendState().current?.tag}` : '内置版本'}`);

    // 音源在后台启动，不阻塞网关对外服务。
    startAll().then(() => {
        log('boot', `音源就绪：${getSourceStatus().filter((item) => item.status === 'running').length}/3`);
    }).catch((err) => warn('boot', `音源启动异常：${err.message}`));

    pruneCache();
    setInterval(pruneCache, 30 * 60 * 1000).unref();
}

function shutdown(signal) {
    log('boot', `收到 ${signal}，正在退出`);
    stopAll();
    server.close(() => {
        try {
            fs.rmSync(SOCKET_PATH, { force: true });
        } catch {
            /* 忽略 */
        }
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => logError('process', `未捕获异常：${err?.stack || err}`));
process.on('unhandledRejection', (err) => logError('process', `未处理拒绝：${err?.stack || err}`));

boot().catch((err) => {
    logError('boot', `启动失败：${err?.stack || err}`);
    process.exit(1);
});
