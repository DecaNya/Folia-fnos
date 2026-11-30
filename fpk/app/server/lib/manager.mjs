// 管理器 API：会话、状态、设置、更新构建、回滚、日志、导出导入、音源与 AI 配置。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';
import { getSettings, saveSettings, publicSettings, DEFAULT_SETTINGS } from './settings.mjs';
import {
    isConfigured, setPassword, verifyPassword, changePassword,
    issueSessionToken, verifySessionToken, recordFailure, isLockedOut, clearFailures,
    SESSION_COOKIE, SESSION_MAX_AGE,
} from './auth.mjs';
import { readJson, sendJson, parseCookies, serializeCookie, openSse, sendFile } from './http.mjs';
import { recent, subscribe, log, warn } from './logs.mjs';
import { getSourceStatus, restartSource } from './sources.mjs';
import { readCookie, writeCookie } from './cookies.mjs';
import { probeLogins, invalidateLoginProbe } from './loginProbe.mjs';
import { getFrontendState, listRemoteTags, buildFrontend, rollback, isBuilding, removeVersion, clearHistory } from './builder.mjs';
import { listReleases, pullPrebuilt, githubConfig, getRepoMeta } from './github.mjs';
import { pruneCache } from './media.mjs';

const startedAt = Date.now();
// CPU 占用按两次请求之间的 cpuUsage 差值算，和 `top` 的 %CPU 同口径。
let lastCpu = process.cpuUsage();
let lastCpuAt = Date.now();

function cpuPercent() {
    const now = Date.now();
    const usage = process.cpuUsage(lastCpu);
    const elapsedMs = Math.max(1, now - lastCpuAt);
    lastCpu = process.cpuUsage();
    lastCpuAt = now;
    const percent = ((usage.user + usage.system) / 1000 / elapsedMs) * 100;
    return Math.max(0, Math.round(percent * 10) / 10);
}

function clientIp(req) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return forwarded || req.socket.remoteAddress || '';
}

function isSecure(req) {
    return String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
}

function currentSession(req, url) {
    const cookies = parseCookies(req.headers.cookie);
    if (verifySessionToken(cookies[SESSION_COOKIE] || '')) return true;
    // 飞牛网关若不透传 Set-Cookie，前端会退到 localStorage + Authorization 头。
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ') && verifySessionToken(header.slice(7))) return true;
    const custom = String(req.headers['x-folia-token'] || '');
    if (custom && verifySessionToken(custom)) return true;
    const token = url?.searchParams?.get('token');
    return Boolean(token && verifySessionToken(token));
}

function cookiePath(req) {
    const base = (process.env.FOLIA_BASE_PATH || '/app/folia').replace(/\/+$/, '');
    return String(req.url || '').startsWith(`${base}/`) ? base : '/';
}

function setSessionCookie(req, res) {
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, issueSessionToken(), {
        maxAge: SESSION_MAX_AGE,
        path: cookiePath(req),
        secure: isSecure(req),
    }));
}

function clearSessionCookie(req, res) {
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, '', {
        maxAge: 0,
        path: cookiePath(req),
        secure: isSecure(req),
    }));
}

function diskUsage() {
    const result = { data: 0, frontend: 0, cache: 0 };
    const size = (dir) => {
        let total = 0;
        const walk = (current) => {
            let entries = [];
            try {
                entries = fs.readdirSync(current, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) walk(full);
                else {
                    try {
                        total += fs.statSync(full).size;
                    } catch {
                        /* 忽略 */
                    }
                }
            }
        };
        walk(dir);
        return total;
    };
    result.data = size(paths.data);
    result.frontend = size(path.join(paths.frontend, 'versions'));
    result.cache = size(paths.mediaCache);
    let free = 0;
    let total = 0;
    try {
        const stat = fs.statfsSync(paths.data);
        free = stat.bavail * stat.bsize;
        total = stat.blocks * stat.bsize;
    } catch {
        /* 忽略 */
    }
    return { ...result, free, total };
}

function readVersion() {
    try {
        return JSON.parse(fs.readFileSync(path.join(paths.app, 'version.json'), 'utf8'));
    } catch {
        return { version: '1.0.0' };
    }
}

async function testAi() {
    const { ai } = getSettings();
    if (!ai.apiKey) return { ok: false, error: '还没有填 API Key' };
    const base = String(ai.apiUrl || '').replace(/\/+$/, '');
    const url = /\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`;
    const started = Date.now();
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ai.apiKey}` },
            body: JSON.stringify({
                model: ai.model || undefined,
                messages: [{ role: 'user', content: 'ping' }],
                max_tokens: 8,
                temperature: 0,
            }),
            signal: AbortSignal.timeout(20000),
        });
        const text = (await response.text()).slice(0, 400);
        return { ok: response.ok, status: response.status, durationMs: Date.now() - started, body: text };
    } catch (err) {
        return { ok: false, error: err.message, durationMs: Date.now() - started };
    }
}

export async function handleManager(req, res, url) {
    const pathname = url.pathname;
    if (!pathname.startsWith('/api/manager')) return false;

    const method = req.method || 'GET';
    const passwordEnabled = getSettings().security?.passwordEnabled === true;
    const authed = passwordEnabled ? currentSession(req, url) : true;

    // ---------------------------------------------------------------- 公开端点
    if (pathname === '/api/manager/session' && method === 'GET') {
        sendJson(res, 200, {
            configured: passwordEnabled ? isConfigured() : true,
            authenticated: authed,
            passwordEnabled,
            version: readVersion().version,
        });
        return true;
    }

    if (pathname === '/api/manager/auth/setup' && method === 'POST') {
        if (!passwordEnabled) return sendJson(res, 400, { error: '密码保护已关闭' }), true;
        if (isConfigured()) return sendJson(res, 409, { error: '密码已设置过' }), true;
        const body = await readJson(req);
        try {
            setPassword(body.password);
            setSessionCookie(req, res);
            log('auth', '已设置管理器密码');
            sendJson(res, 200, { ok: true, token: issueSessionToken() });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/auth/login' && method === 'POST') {
        if (!passwordEnabled) return sendJson(res, 400, { error: '密码保护已关闭' }), true;
        const ip = clientIp(req);
        if (isLockedOut(ip)) return sendJson(res, 429, { error: '尝试次数过多，请 10 分钟后再试' }), true;
        const body = await readJson(req);
        if (!isConfigured()) return sendJson(res, 409, { error: '还没有设置密码' }), true;
        if (!verifyPassword(body.password)) {
            recordFailure(ip);
            warn('auth', `登录失败 ${ip}`);
            return sendJson(res, 403, { error: '密码不正确' }), true;
        }
        clearFailures(ip);
        setSessionCookie(req, res);
        log('auth', `登录成功 ${ip}`);
        sendJson(res, 200, { ok: true, token: issueSessionToken() });
        return true;
    }

    if (pathname === '/api/manager/auth/logout' && method === 'POST') {
        clearSessionCookie(req, res);
        sendJson(res, 200, { ok: true });
        return true;
    }

    if (!authed) {
        sendJson(res, 401, { error: '未登录' });
        return true;
    }

    // ---------------------------------------------------------------- 需要登录
    if (pathname === '/api/manager/auth/password' && method === 'POST') {
        if (!passwordEnabled) return sendJson(res, 400, { error: '密码保护已关闭' }), true;
        const body = await readJson(req);
        try {
            changePassword(body.oldPassword, body.newPassword);
            setSessionCookie(req, res);
            sendJson(res, 200, { ok: true });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/status' && method === 'GET') {
        const version = readVersion();
        const loginStates = await probeLogins();
        const { ai, network } = getSettings();
        sendJson(res, 200, {
            app: {
                version: version.version,
                builtAt: version.builtAt,
                // 安装时间：manifest 的修改时间，重装/升级就会变，比 version.json 里的构建时间更靠谱。
                installedAt: (() => {
                    // 飞牛会把 manifest 复制到 /var/apps/<app>/，安装/升级时它的 mtime 就是部署时间；
                    // /vol1/@appcenter/<app> 里没有 manifest，退而用应用目录本身的 mtime。
                    const candidates = [
                        path.join('/var/apps', path.basename(paths.app), 'manifest'),
                        paths.app,
                    ];
                    for (const candidate of candidates) {
                        try {
                            return fs.statSync(candidate).mtime.toISOString();
                        } catch {
                            /* 换下一个 */
                        }
                    }
                    return version.builtAt || null;
                })(),
                uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
                node: process.version,
                platform: `${process.platform}/${process.arch}`,
                pid: process.pid,
                cpu: cpuPercent(),
                memoryMb: Math.round((process.memoryUsage().rss / 1048576) * 10) / 10,
            },
            frontend: getFrontendState(),
            sources: getSourceStatus(),
            login: loginStates,
            media: { mode: getSettings().media?.mode || 'nas' },
            settings: {
                aiConfigured: Boolean(ai.apiKey),
                aiModel: ai.model || '(默认)',
                proxy: network.proxy || '',
                registry: network.registry,
            },
            disk: diskUsage(),
        });
        return true;
    }

    if (pathname === '/api/manager/settings' && method === 'GET') {
        sendJson(res, 200, publicSettings());
        return true;
    }

    if (pathname === '/api/manager/settings' && method === 'POST') {
        const body = await readJson(req);
        // 前端回传的掩码密钥不能被当真密钥写回去。
        if (body.ai && typeof body.ai.apiKey === 'string' && body.ai.apiKey.startsWith('••••')) {
            delete body.ai.apiKey;
        }
        if (body.github && typeof body.github.token === 'string' && body.github.token.startsWith('••••')) {
            delete body.github.token;
        }
        const next = saveSettings(body);
        log('settings', '设置已更新');
        sendJson(res, 200, publicSettings());
        return true;
    }

    if (pathname === '/api/manager/ai/test' && method === 'POST') {
        sendJson(res, 200, await testAi());
        return true;
    }

    if (pathname === '/api/manager/update' && method === 'GET') {
        try {
            const remote = await listRemoteTags();
            sendJson(res, 200, { ...remote, frontend: getFrontendState() });
        } catch (err) {
            sendJson(res, 502, { error: err.message, frontend: getFrontendState() });
        }
        return true;
    }

    if (pathname === '/api/manager/github/releases' && method === 'GET') {
        const config = githubConfig();
        if (!config.repo) {
            sendJson(res, 200, { configured: false, releases: [] });
            return true;
        }
        try {
            const releases = await listReleases(10);
            const repoMeta = await getRepoMeta().catch(() => null);
            sendJson(res, 200, { configured: true, ...config, token: undefined, hasToken: Boolean(config.token), repoMeta, releases });
        } catch (err) {
            sendJson(res, err.statusCode || 502, { configured: true, error: err.message, releases: [] });
        }
        return true;
    }

    if (pathname === '/api/manager/github/pull' && method === 'POST') {
        if (isBuilding()) {
            sendJson(res, 409, { error: '本地构建正在进行，等它结束再拉取' });
            return true;
        }
        const body = await readJson(req);
        try {
            const result = await pullPrebuilt(body.tag);
            sendJson(res, 200, { ok: true, ...result, frontend: getFrontendState() });
        } catch (err) {
            sendJson(res, err.statusCode || 502, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/update/build' && method === 'POST') {
        const body = await readJson(req);
        try {
            buildFrontend(body.tag).catch(() => {});
            sendJson(res, 202, { ok: true, tag: body.tag, building: true });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/update/rollback' && method === 'POST') {
        const body = await readJson(req);
        try {
            const result = rollback(body.version);
            sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/update/version/delete' && method === 'POST') {
        const body = await readJson(req);
        try {
            const result = removeVersion(body.dir);
            sendJson(res, 200, { ok: true, ...result, frontend: getFrontendState() });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/update/version/clear' && method === 'POST') {
        try {
            const result = clearHistory();
            sendJson(res, 200, { ok: true, ...result, frontend: getFrontendState() });
        } catch (err) {
            sendJson(res, err.statusCode || 400, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/logs' && method === 'GET') {
        const limit = Math.min(Number(url.searchParams.get('limit') || 300), 2000);
        sendJson(res, 200, { lines: recent(limit) });
        return true;
    }

    if (pathname === '/api/manager/logs/stream' && method === 'GET') {
        const channel = openSse(req, res);
        const unsubscribe = subscribe((line) => channel.send('log', line));
        req.on('close', unsubscribe);
        return true;
    }

    if (pathname === '/api/manager/sources/restart' && method === 'POST') {
        const body = await readJson(req);
        try {
            await restartSource(body.id);
            sendJson(res, 200, { ok: true, sources: getSourceStatus() });
        } catch (err) {
            sendJson(res, err.statusCode || 500, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/netease/logout' && method === 'POST') {
        writeCookie('netease', '');
        invalidateLoginProbe();
        log('netease', '已清除登录态');
        sendJson(res, 200, { ok: true });
        return true;
    }

    if (pathname === '/api/manager/netease/cookie' && method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        const cookie = String(body?.cookie || '').trim();
        if (!cookie.includes('=')) return sendJson(res, 400, { error: 'Cookie 格式不正确' }), true;
        writeCookie('netease', cookie);
        invalidateLoginProbe();
        log('netease', '已用 Cookie 登录');
        sendJson(res, 200, { ok: true });
        return true;
    }

    if (pathname === '/api/manager/logout' && method === 'POST') {
        const body = await readJson(req, 64 * 1024);
        const provider = String(body?.provider || '');
        if (!['netease', 'qq', 'kugou'].includes(provider)) return sendJson(res, 400, { error: '未知音源' }), true;
        writeCookie(provider, '');
        invalidateLoginProbe();
        log(provider, '已清除登录态');
        sendJson(res, 200, { ok: true });
        return true;
    }

    if (pathname === '/api/manager/restart' && method === 'POST') {
        sendJson(res, 202, { ok: true, message: '正在重启' });
        setTimeout(() => {
            // 飞牛把 fpk 的 cmd/ 装在 /var/apps/<appname>/cmd，不是应用目录里。
            const appName = path.basename(paths.app);
            const candidates = [
                path.join('/var/apps', appName, 'cmd', 'main'),
                path.join(paths.app, 'cmd', 'main'),
            ];
            const script = candidates.find((item) => fs.existsSync(item)) || candidates[0];
            try {
                const child = spawn('bash', ['-c', `sleep 1; "${script}" stop >/dev/null 2>&1; sleep 1; "${script}" start`], {
                    detached: true,
                    stdio: 'ignore',
                    env: {
                        ...process.env,
                        TRIM_APPDEST: paths.app,
                        TRIM_PKGVAR: paths.data,
                        TRIM_TEMP_LOGFILE: '/tmp/folia-restart.log',
                        PATH: '/var/apps/nodejs_v24/target/bin:/usr/local/bin:/usr/bin:/bin',
                    },
                });
                child.unref();
                log('boot', '收到重启请求，正在重启网关');
            } catch (err) {
                log('boot', `重启失败：${err.message}`);
            }
        }, 200);
        return true;
    }

    if (pathname === '/api/manager/cache/clear' && method === 'POST') {
        try {
            fs.rmSync(paths.mediaCache, { recursive: true, force: true });
            fs.mkdirSync(paths.mediaCache, { recursive: true });
            pruneCache();
            sendJson(res, 200, { ok: true });
        } catch (err) {
            sendJson(res, 500, { error: err.message });
        }
        return true;
    }

    if (pathname === '/api/manager/export' && method === 'GET') {
        const payload = {
            exportedAt: new Date().toISOString(),
            settings: getSettings(),
            cookies: {
                netease: readCookie('netease'),
                qq: readCookie('qq'),
                kugou: readCookie('kugou'),
            },
        };
        const body = Buffer.from(JSON.stringify(payload, null, 2));
        res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': 'attachment; filename="folia-nas-config.json"',
            'Content-Length': body.length,
        });
        res.end(body);
        return true;
    }

    if (pathname === '/api/manager/import' && method === 'POST') {
        const body = await readJson(req, 2 * 1024 * 1024);
        if (!body || typeof body !== 'object') return sendJson(res, 400, { error: '文件内容不正确' }), true;
        if (body.settings) saveSettings(body.settings);
        const cookies = body.cookies || {};
        invalidateLoginProbe();
        for (const provider of ['netease', 'qq', 'kugou']) {
            if (typeof cookies[provider] === 'string' && cookies[provider].trim()) writeCookie(provider, cookies[provider]);
        }
        if (typeof body.neteaseCookie === 'string' && body.neteaseCookie.trim()) writeCookie('netease', body.neteaseCookie);
        log('settings', '配置已导入');
        sendJson(res, 200, { ok: true, settings: publicSettings() });
        return true;
    }

    if (pathname === '/api/manager/meta' && method === 'GET') {
        sendJson(res, 200, { defaults: DEFAULT_SETTINGS, building: isBuilding() });
        return true;
    }

    if (pathname === '/api/manager/download/cookie' && method === 'GET') {
        const file = paths.neteaseCookie;
        if (!fs.existsSync(file)) return sendJson(res, 404, { error: '还没有登录态' }), true;
        sendFile(req, res, file, { download: true });
        return true;
    }

    sendJson(res, 404, { error: 'not found' });
    return true;
}
