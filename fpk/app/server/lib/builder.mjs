// 前端构建与更新：查 tag → 下载源码 → NAS 上 npm install + vite build → 校验 → 原子切换 → 可回滚。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths, BUNDLED_WEBUI } from './paths.mjs';
import { getSettings } from './settings.mjs';
import { log, warn, error as logError } from './logs.mjs';

const REPO = 'chthollyphile/folia-major';
const KEEP_VERSIONS = 3;
const BASE_PATH = (process.env.FOLIA_BASE_PATH || '/app/folia').replace(/\/+$/, '');
const WEBUI_BASE = `${BASE_PATH}/webui/`;

let building = null;
let tagCache = null;

// ------------------------------------------------------------------ 状态
function readIndex() {
    try {
        const parsed = JSON.parse(fs.readFileSync(paths.frontendIndex, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
    } catch {
        /* 还没有版本 */
    }
    return { current: null, history: [] };
}

function writeIndex(index) {
    const tmp = `${paths.frontendIndex}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(paths.frontendIndex), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`);
    fs.renameSync(tmp, paths.frontendIndex);
}

export function getFrontendState() {
    const index = readIndex();
    const current = index.current;
    const currentDir = current?.dir && fs.existsSync(current.dir) ? current.dir : null;
    return {
        bundled: summarizeDir(BUNDLED_WEBUI, '内置'),
        current: currentDir ? { ...current, dir: undefined, id: path.basename(currentDir), size: dirSize(currentDir) } : null,
        history: (index.history || []).map((item) => ({ ...item, dir: undefined, id: path.basename(item.dir || '') })),
        active: currentDir ? 'custom' : 'bundled',
        building: building ? { tag: building.tag, startedAt: building.startedAt } : null,
    };
}

/** 实际要服务的静态目录。 */
export function activeWebuiDir() {
    const index = readIndex();
    const dir = index.current?.dir;
    if (dir && fs.existsSync(path.join(dir, 'index.html'))) return dir;
    return BUNDLED_WEBUI;
}

function summarizeDir(dir, label) {
    const info = { label, size: 0, builtAt: null, version: null };
    try {
        info.size = dirSize(dir);
        info.builtAt = fs.statSync(path.join(dir, 'index.html')).mtime.toISOString();
        const pkg = path.join(dir, '..', 'version.json');
        if (fs.existsSync(pkg)) info.version = JSON.parse(fs.readFileSync(pkg, 'utf8')).version || null;
    } catch {
        /* 忽略 */
    }
    return info;
}

function dirSize(dir) {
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
}

// ------------------------------------------------------------------ 进程工具
function run(command, args, options, onLine) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
            ...options,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...options.env },
        });
        let output = '';
        const handle = (chunk) => {
            const text = chunk.toString('utf8');
            output += text;
            for (const line of text.split('\n')) {
                const trimmed = line.trim();
                if (trimmed) onLine?.(trimmed);
            }
        };
        child.stdout.on('data', handle);
        child.stderr.on('data', handle);
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) resolve(output);
            else reject(new Error(`${command} 退出码 ${code}`));
        });
    });
}

function semverParts(tag) {
    const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(tag || '');
    return match ? match.slice(1, 4).map(Number) : null;
}

function compareTags(a, b) {
    const left = semverParts(a) || [0, 0, 0];
    const right = semverParts(b) || [0, 0, 0];
    for (let i = 0; i < 3; i += 1) {
        if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
}

function proxyEnv() {
    const proxy = getSettings().network?.proxy || '';
    if (!proxy) return { http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '' };
    return { http_proxy: proxy, https_proxy: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy };
}

// ------------------------------------------------------------------ 远端版本
export async function listRemoteTags() {
    const cached = tagCache;
    if (cached && Date.now() - cached.at < 10 * 60 * 1000) {
        return { ...cached.value, cached: true };
    }
    try {
        const tags = await fetchTagsViaApi();
        if (!tags.length) throw new Error('没有取到任何 tag');
        const value = { tags, latest: tags[0], source: 'api' };
        tagCache = { at: Date.now(), value };
        return value;
    } catch (err) {
        warn('update', `GitHub API 失败：${err.message}，改用 git`);
    }

    try {
        const output = await run('git', ['ls-remote', '--tags', `https://github.com/${REPO}.git`], {
            env: proxyEnv(),
            cwd: paths.build,
            timeout: 45000,
        }, (line) => log('update', line.slice(0, 160)));
        const tags = [];
        for (const line of output.split('\n')) {
            const match = /refs\/tags\/(v?\d+\.\d+\.\d+)(\^\{\})?$/.exec(line.trim());
            if (match) tags.push(match[1]);
        }
        const unique = [...new Set(tags)].filter((tag) => semverParts(tag)).sort(compareTags).reverse();
        if (!unique.length) throw new Error('git 没有返回 tag');
        const value = { tags: unique, latest: unique[0], source: 'git' };
        tagCache = { at: Date.now(), value };
        return value;
    } catch (err) {
        throw new Error(`获取版本列表失败：${err.message}`);
    }
}

// ------------------------------------------------------------------ 下载（直连 / HTTP 代理 / 镜像，带重试）
function curlEnv(proxy) {
    return proxy
        ? { http_proxy: proxy, https_proxy: proxy, HTTP_PROXY: proxy, HTTPS_PROXY: proxy }
        : { http_proxy: '', https_proxy: '', HTTP_PROXY: '', HTTPS_PROXY: '', all_proxy: '' };
}

/** 用 curl 下载：比手写 CONNECT 隧道快得多，也自带重定向与断线处理。 */
async function curlDownload(url, file, proxy, timeoutSec = 900) {
    const part = `${file}.${process.pid}.part`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
        await run('curl', [
            '-sSL', '--fail', '--location',
            '--connect-timeout', '20',
            '--max-time', String(timeoutSec),
            '--retry', '0',
            '-o', part, url,
        ], { env: curlEnv(proxy), cwd: paths.build, timeout: (timeoutSec + 30) * 1000 }, (line) => {
            if (/curl:/.test(line)) log('build', line.slice(0, 200));
        });
        const size = fs.statSync(part).size;
        if (size < 64 * 1024) throw new Error(`下载内容过小（${size} 字节）`);
        fs.renameSync(part, file);
        return size;
    } catch (err) {
        try {
            fs.rmSync(part, { force: true });
        } catch {
            /* 忽略 */
        }
        throw err;
    }
}

/** 依次尝试：代理 → 直连 → 国内镜像。 */
async function downloadTag(tag, file) {
    const proxy = getSettings().network?.proxy || '';
    const direct = `https://codeload.github.com/${REPO}/tar.gz/refs/tags/${tag}`;
    const mirror = `https://gh-proxy.com/https://github.com/${REPO}/archive/refs/tags/${tag}.tar.gz`;
    const routes = [];
    if (proxy) routes.push({ label: '代理', url: direct, proxy });
    routes.push({ label: '直连', url: direct, proxy: '' });
    routes.push({ label: '国内镜像', url: mirror, proxy: '' });
    if (proxy) routes.push({ label: '代理（镜像）', url: mirror, proxy });

    let lastError = null;
    for (const route of routes) {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
                log('build', `下载源码（${route.label}，第 ${attempt} 次）…`);
                const size = await curlDownload(route.url, file, route.proxy);
                log('build', `下载完成 ${(size / 1048576).toFixed(1)} MB`);
                return file;
            } catch (err) {
                lastError = err;
                log('build', `该线路失败：${err.message}`);
            }
        }
    }
    throw new Error(`下载源码失败：${lastError?.message || '未知错误'}`);
}

/** 取远端 tag 列表：GitHub API（可带代理），失败退回 git。 */
async function fetchTagsViaApi() {
    const proxy = getSettings().network?.proxy || '';
    const url = `https://api.github.com/repos/${REPO}/tags?per_page=100`;
    let text;
    try {
        text = await run('curl', ['-sS', '--fail', '--max-time', '30', '-H', 'Accept: application/vnd.github+json', url], {
            env: curlEnv(proxy), cwd: paths.build, timeout: 40000,
        });
    } catch (err) {
        if (!proxy) throw err;
        text = await run('curl', ['-sS', '--fail', '--max-time', '30', '-H', 'Accept: application/vnd.github+json', url], {
            env: curlEnv(''), cwd: paths.build, timeout: 40000,
        });
    }
    const data = JSON.parse(text);
    if (!Array.isArray(data)) throw new Error('GitHub API 返回格式异常');
    return data.map((item) => item.name).filter((name) => semverParts(name)).sort(compareTags).reverse();
}

// ------------------------------------------------------------------ 构建
function buildEnv() {
    const settings = getSettings();
    return {
        PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
        HOME: paths.build,
        npm_config_registry: settings.network?.registry || 'https://registry.npmmirror.com',
        npm_config_cache: path.join(paths.build, 'npm-cache'),
        npm_config_proxy: settings.network?.proxy || '',
        npm_config_https_proxy: settings.network?.proxy || '',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        ELECTRON_SKIP_BINARY_DOWNLOAD: '1',
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        PUPPETEER_SKIP_DOWNLOAD: '1',
        VITE_NETEASE_API_BASE: `${BASE_PATH}/netease`,
        VITE_KUGOU_API_BASE: `${BASE_PATH}/kugou`,
        VITE_QQ_API_BASE: `${BASE_PATH}/qq`,
        VITE_AI_PROVIDER: settings.ai?.provider === 'openai' ? 'openai' : 'google',
        ...proxyEnv(),
    };
}

function readAssetsText(dist) {
    let text = '';
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.(js|css|html)$/.test(entry.name) && fs.statSync(full).size < 8 * 1024 * 1024) {
                text += fs.readFileSync(full, 'utf8');
            }
        }
    };
    try {
        walk(dist);
    } catch {
        /* 自检失败不影响构建 */
    }
    return text;
}

function versionDirFor(tag) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(paths.frontend, 'versions', `${tag || 'custom'}-${stamp}`);
}

function pruneVersions(index) {
    const history = index.history || [];
    while (history.length > KEEP_VERSIONS) {
        const removed = history.pop();
        if (removed?.dir) {
            try {
                fs.rmSync(removed.dir, { recursive: true, force: true });
            } catch {
                /* 忽略 */
            }
        }
    }
    index.history = history;
    return index;
}

/**
 * 把一个已经就绪的前端目录装进 frontend/versions 并切换过去。
 * @param {string} dist 前端产物目录（含 index.html）
 * @param {string} tag 版本标记
 * @param {'nas'|'github'} by 来源，写进 version.json
 * @returns {string} 安装后的目录
 */
export function installWebuiDir(dist, tag, by) {
    const target = versionDirFor(tag);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(dist, target, { recursive: true });
    fs.writeFileSync(path.join(target, 'version.json'), JSON.stringify({
        tag,
        builtAt: new Date().toISOString(),
        base: WEBUI_BASE,
        by,
    }, null, 2));

    let index = pruneVersions(readIndex());
    if (index.current?.dir) {
        index.history = [index.current, ...(index.history || [])];
    }
    index.current = { tag, dir: target, builtAt: new Date().toISOString(), by };
    index = pruneVersions(index);
    writeIndex(index);
    return target;
}

// 只允许删 frontend/versions 下的目录，避免这条接口变成任意路径删除。
function assertInsideVersions(dir) {
    const root = path.join(paths.frontend, 'versions');
    const raw = String(dir || '');
    // 前端传的是 basename（版本目录名），也接受绝对路径。
    const resolved = path.resolve(raw.includes('/') ? raw : path.join(root, raw));
    if (!resolved.startsWith(path.resolve(root) + path.sep)) {
        throw Object.assign(new Error('版本目录不合法'), { statusCode: 400 });
    }
    return resolved;
}

/** 删除一个历史版本（当前正在用的不能删）。 */
export function removeVersion(dir) {
    const index = readIndex();
    const target = assertInsideVersions(dir);
    if (index.current?.dir && path.resolve(index.current.dir) === target) {
        throw Object.assign(new Error('当前正在使用的版本不能删，先回滚到别的版本'), { statusCode: 409 });
    }
    const history = index.history || [];
    if (!history.some((item) => path.resolve(item.dir || '') === target)) {
        throw Object.assign(new Error('历史里没有这个版本'), { statusCode: 404 });
    }
    index.history = history.filter((item) => path.resolve(item.dir || '') !== target);
    writeIndex(index);
    fs.rmSync(target, { recursive: true, force: true });
    log('build', `已删除历史版本 ${path.basename(target)}`);
    return { removed: path.basename(target) };
}

/** 清空历史（保留当前版本）。 */
export function clearHistory() {
    const index = readIndex();
    const history = index.history || [];
    let removed = 0;
    for (const item of history) {
        try {
            const target = assertInsideVersions(item.dir);
            fs.rmSync(target, { recursive: true, force: true });
            removed += 1;
        } catch {
            /* 单个删不掉不影响其它 */
        }
    }
    index.history = [];
    writeIndex(index);
    log('build', `已清空历史版本（${removed} 个）`);
    return { removed };
}

export function isBuilding() {
    return Boolean(building);
}

export function buildFrontend(tag) {
    if (building) throw Object.assign(new Error('已有构建在进行'), { statusCode: 409 });
    if (!tag || !semverParts(tag)) throw Object.assign(new Error('版本号不合法'), { statusCode: 400 });

    building = { tag, startedAt: new Date().toISOString() };
    const task = (async () => {
        const tarball = path.join(paths.build, 'cache', `folia-${tag}.tar.gz`);
        const src = paths.buildSrc;

        log('build', `阶段 1/4：准备源码 ${tag} …`);
        if (!fs.existsSync(tarball)) {
            log('build', `下载源码 ${tag} …`);
            await downloadTag(tag, tarball);
        } else {
            log('build', `复用已下载源码 ${tag}`);
        }

        // 解包：保留 node_modules 以便复用依赖缓存。
        const modules = path.join(src, 'node_modules');
        if (fs.existsSync(modules) && !fs.existsSync(paths.buildModules)) {
            fs.renameSync(modules, paths.buildModules);
        }
        fs.rmSync(src, { recursive: true, force: true });
        fs.mkdirSync(src, { recursive: true });
        log('build', '解包源码 …');
        await run('tar', ['xzf', tarball, '-C', src, '--strip-components=1'], { cwd: paths.build, env: {} }, null);
        if (fs.existsSync(paths.buildModules)) fs.renameSync(paths.buildModules, path.join(src, 'node_modules'));

        log('build', '阶段 2/4：安装依赖（首次较慢，之后走缓存）…');
        // 上游 0.7.26 起在仓库里放了 .npmrc（allow-remote=root），而 npm 11.19 会把某些
        // 传递依赖的 GitHub tarball 判成「非根 remote」直接 EALLOWREMOTE 失败。命令行参数优先级高于
        // .npmrc，这里显式放开远程 tarball；不放开就无法安装 kugoumusicapi 这类依赖。
        await run('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', '--allow-remote=all', '--allow-git=all'], { cwd: src, env: buildEnv() }, (line) => {
            // 全量转发：npm 装依赖要 1~2 分钟，只在结尾打一行的话界面看着像卡住。
            const text = line.replace(/\u001b\[[0-9;]*m/g, '').trim();
            if (text) log('build', text.slice(0, 300));
        });

        log('build', '阶段 3/4：编译前端 …');
        await run('npx', ['vite', 'build', `--base=${WEBUI_BASE}`], { cwd: src, env: buildEnv() }, (line) => {
            const text = line.replace(/\u001b\[[0-9;]*m/g, '').trim();
            if (text) log('build', text.slice(0, 300));
        });

        const dist = path.join(src, 'dist');
        const indexHtml = path.join(dist, 'index.html');
        if (!fs.existsSync(indexHtml) || fs.statSync(indexHtml).size < 500) {
            throw new Error('构建产物不完整（缺少 dist/index.html）');
        }
        const html = fs.readFileSync(indexHtml, 'utf8');
        if (!html.includes(WEBUI_BASE)) {
            throw new Error(`构建产物的资源前缀不是 ${WEBUI_BASE}`);
        }

        // 构建后的兼容性自检：把「网关注入依赖的上游约定」量出来，写进构建日志，
        // 将来上游改了这些约定，这里会直接显示出来，而不是等用户发现 AI 主题又坏了。
        const assetText = readAssetsText(dist);
        const apiRefs = (assetText.match(/["'`]\/api\//g) || []).length;
        const hasSw = fs.existsSync(path.join(dist, 'sw.js')) || fs.existsSync(path.join(dist, 'service-worker.js'));
        log('build', `自检：前端硬编码 /api/ 路径 ${apiRefs} 处（网关注入会补前缀）`);
        if (hasSw) log('build', '自检：产物里带 Service Worker（网关会拦掉注册，避免缓存旧页面）');
        if (apiRefs === 0) log('build', '自检：不再有硬编码 /api/ 路径，说明上游改用了相对路径（注入逻辑空转，无副作用）');

        log('build', '阶段 4/4：自检并切换 …');
        const target = installWebuiDir(dist, tag, 'nas');
        log('build', `=== ${tag} 构建完成，已切换 ===`);
        return { tag, dir: target };
    })()
        .catch((err) => {
            logError('build', `构建失败：${err.message}`);
            throw err;
        })
        .finally(() => {
            building = null;
        });

    return task;
}

export function rollback(versionKey) {
    const index = readIndex();
    const candidates = [index.current, ...(index.history || [])].filter((item) => item?.dir);
    const target = versionKey
        ? candidates.find((item) => item.tag === versionKey || item.builtAt === versionKey)
        : index.history?.[0];
    if (!target || !fs.existsSync(target.dir)) throw Object.assign(new Error('没有可回滚的版本'), { statusCode: 404 });

    const history = candidates.filter((item) => item.dir !== target.dir);
    index.current = target;
    index.history = history.filter((item) => item.dir !== target.dir);
    writeIndex(index);
    log('build', `已回滚到 ${target.tag || target.builtAt}`);
    return { tag: target.tag, builtAt: target.builtAt };
}
