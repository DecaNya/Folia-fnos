// 从 GitHub Releases 拉「已经构建好的前端」，NAS 这边只下载几 MB，不再本地编译。
// 约定：Release tag = `webui-<上游 tag>`，资产 = `folia-webui-<上游 tag>.tar.gz`（可选 .sha256）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { getSettings } from './settings.mjs';
import { BASE_PATH } from './paths.mjs';
import { log, error as logError } from './logs.mjs';
import { installWebuiDir } from './builder.mjs';

const API_ROOT = 'https://api.github.com';

export function githubConfig() {
    const github = getSettings().github || {};
    return {
        repo: String(github.repo || '').trim(),
        token: String(github.token || '').trim(),
    };
}

function requireConfig() {
    const config = githubConfig();
    if (!/^[\w.-]+\/[\w.-]+$/.test(config.repo)) {
        throw Object.assign(new Error('还没有配置 GitHub 仓库（形如 owner/repo）'), { statusCode: 400 });
    }
    return config;
}

function requestJson(url, token, { method = 'GET', body = null, hops = 0 } = {}) {
    return new Promise((resolve, reject) => {
        const headers = {
            Accept: 'application/vnd.github+json',
            'User-Agent': 'folia-nas-gateway',
            'X-GitHub-Api-Version': '2022-11-28',
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        let payload = null;
        if (body) {
            payload = Buffer.from(JSON.stringify(body), 'utf8');
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = payload.length;
        }
        const req = https.request(url, { method, headers, timeout: 20000 }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                // 仓库改名/转移后 GitHub 会回 301，跟随 Location（最多 3 跳），否则读不到数据。
                const location = res.headers.location;
                if ((res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) && location && hops < 3) {
                    const next = location.startsWith('http') ? location : new URL(location, url).href;
                    requestJson(next, token, { method, body, hops: hops + 1 }).then(resolve, reject);
                    return;
                }
                const text = Buffer.concat(chunks).toString('utf8');
                let data = null;
                try {
                    data = text ? JSON.parse(text) : null;
                } catch {
                    data = null;
                }
                resolve({ status: res.statusCode || 0, data, text });
            });
        });
        req.on('timeout', () => req.destroy(new Error('请求 GitHub 超时')));
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function curlConfigFile(token) {
    const file = path.join(os.tmpdir(), `folia-gh-${process.pid}-${Date.now()}.cfg`);
    const lines = ['silent', 'show-error', 'fail', 'location', 'max-time = 900', 'retry = 2'];
    if (token) lines.push(`header = "Authorization: Bearer ${token}"`, 'header = "Accept: application/octet-stream"');
    else lines.push('header = "Accept: application/octet-stream"');
    fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
    return file;
}

function curlToFile(url, file, proxy, token) {
    return new Promise((resolve, reject) => {
        const cfg = curlConfigFile(token);
        const args = [];
        if (proxy) args.push('--proxy', proxy);
        args.push('-K', cfg, '-o', file, url);
        const child = spawn('curl', args, { stdio: 'ignore' });
        child.on('error', (err) => { try { fs.unlinkSync(cfg); } catch {} reject(err); });
        child.on('exit', (code) => {
            try { fs.unlinkSync(cfg); } catch {}
            if (code !== 0) return reject(new Error(`curl 退出码 ${code}`));
            const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
            if (!size) return reject(new Error('下载结果为空'));
            resolve(size);
        });
    });
}

// 直连 GitHub 的资产下载很慢（实测 ~10 KB/s），优先走设置里的构建代理；代理失败再退回直连。
async function download(url, token, file) {
    const proxy = String(getSettings().network?.proxy || '').trim();
    if (proxy) {
        try {
            return await curlToFile(url, file, proxy, token);
        } catch (err) {
            log('github', `走代理下载失败（${err.message}），改直连`);
        }
    }
    return curlToFile(url, file, '', token);
}

/** 列出最近的 release（含资产）。 */
// 仓库可见性：公开仓库不需要 token，界面上不该再把「填了 token」当成私有。
export async function getRepoMeta() {
    const config = requireConfig();
    const res = await requestJson(`${API_ROOT}/repos/${config.repo}`, config.token);
    if (res.status !== 200 || !res.data) return null;
    return {
        fullName: res.data.full_name,
        private: Boolean(res.data.private),
        visibility: res.data.visibility || (res.data.private ? 'private' : 'public'),
    };
}

export async function listReleases(limit = 8) {
    const config = requireConfig();
    const response = await requestJson(`${API_ROOT}/repos/${config.repo}/releases?per_page=${limit}`, config.token);
    if (response.status === 404) throw Object.assign(new Error('仓库不存在或 token 没有权限'), { statusCode: 404 });
    if (response.status === 401) throw Object.assign(new Error('token 无效或已过期'), { statusCode: 401 });
    if (response.status !== 200 || !Array.isArray(response.data)) {
        throw Object.assign(new Error(`GitHub 返回 HTTP ${response.status}`), { statusCode: 502 });
    }
    return response.data.map((release) => {
        const raw = release.tag_name;
        const upstream = raw.replace(/^(?:webui-|Folia-|folia-webui-)/i, '');
        return {
        tag: raw,
        label: `Folia-${upstream}`,
        upstream,
        name: release.name || raw,
        publishedAt: release.published_at,
        prerelease: Boolean(release.prerelease),
        assets: (release.assets || []).map((asset) => ({
            name: asset.name,
            size: asset.size,
            url: asset.browser_download_url,
            apiUrl: asset.url,
        })),
        };
    });
}

function pickAsset(assets) {
    const tarball = assets.find((asset) => /^folia-webui-.*\.tar\.gz$/.test(asset.name));
    if (!tarball) throw Object.assign(new Error('这个 release 里没有 folia-webui-*.tar.gz'), { statusCode: 404 });
    const sha = assets.find((asset) => asset.name === `${tarball.name}.sha256`);
    return { tarball, sha };
}

function containsText(dir, needle) {
    let hit = false;
    const walk = (current) => {
        if (hit) return;
        let entries = [];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.(js|mjs)$/.test(entry.name) && fs.statSync(full).size < 12 * 1024 * 1024) {
                if (fs.readFileSync(full, 'utf8').includes(needle)) {
                    hit = true;
                    return;
                }
            }
        }
    };
    walk(dir);
    return hit;
}

function sha256(file) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(file));
    return hash.digest('hex');
}

/**
 * 下载指定 release 的前端产物并切换过去。
 * @param {string} [tag] 上游 tag（如 v0.7.26）；省略则取最新 release
 */
export async function pullPrebuilt(tag) {
    const config = requireConfig();
    const releases = await listReleases(20);
    // 兼容旧命名 webui-<tag>、新命名 Folia-<tag>，也接受直接传上游 tag。
    const wanted = String(tag || '').trim();
    const release = wanted
        ? releases.find((item) => item.tag === wanted
            || item.tag === `Folia-${wanted}`
            || item.tag === `webui-${wanted}`
            || item.upstream === wanted)
        : releases.find((item) => !item.prerelease) || releases[0];
    if (!release) throw Object.assign(new Error(`找不到 ${wanted || '任何'} 对应的 release`), { statusCode: 404 });

    const upstreamTag = release.upstream || release.tag.replace(/^(?:webui-|Folia-)/, '');
    const { tarball, sha } = pickAsset(release.assets);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'folia-gh-'));
    const archive = path.join(tempDir, tarball.name);

    log('github', `下载 ${release.tag}/${tarball.name}（${(tarball.size / 1024 / 1024).toFixed(1)} MB）…`);
    const size = await download(tarball.apiUrl, config.token, archive);
    log('github', `下载完成 ${(size / 1024 / 1024).toFixed(1)} MB`);

    if (sha) {
        const shaFile = path.join(tempDir, sha.name);
        await download(sha.apiUrl, config.token, shaFile);
        const text = fs.readFileSync(shaFile, 'utf8');
        const expected = (text.match(/[a-f0-9]{64}/i) || [])[0];
        if (expected && sha256(archive) !== expected.toLowerCase()) {
            fs.rmSync(tempDir, { recursive: true, force: true });
            throw Object.assign(new Error('产物 sha256 校验失败'), { statusCode: 502 });
        }
        log('github', 'sha256 校验通过');
    }

    const dist = path.join(tempDir, 'dist');
    fs.mkdirSync(dist, { recursive: true });
    await new Promise((resolve, reject) => {
        const child = spawn('tar', ['xzf', archive, '-C', dist], { stdio: 'ignore' });
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`解包失败（tar 退出码 ${code}）`))));
        child.on('error', reject);
    });

    const indexHtml = path.join(dist, 'index.html');
    if (!fs.existsSync(indexHtml) || fs.statSync(indexHtml).size < 500) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw Object.assign(new Error('产物里没有 index.html'), { statusCode: 502 });
    }
    if (!fs.readFileSync(indexHtml, 'utf8').includes(`${BASE_PATH}/webui/`)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw Object.assign(new Error(`产物的资源前缀不是 ${BASE_PATH}/webui/`), { statusCode: 502 });
    }
    // 前端把音源地址编译进产物；少了它们会显示「Web 端未配置 API」，登录/搜索全废。
    if (!containsText(dist, `${BASE_PATH}/netease`)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw Object.assign(
            new Error('产物里没有音源基址（CI 未设置 VITE_*_API_BASE），换个新构建再试'),
            { statusCode: 502 },
        );
    }

    const target = installWebuiDir(dist, upstreamTag, 'github');
    fs.rmSync(tempDir, { recursive: true, force: true });
    log('github', `=== ${upstreamTag} 已切换（来自 GitHub 预构建） ===`);
    return { tag: upstreamTag, dir: target, size };
}
