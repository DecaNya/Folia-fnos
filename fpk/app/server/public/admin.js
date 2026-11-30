// Folia 管理器前端：无构建步骤的原生 JS，所有数据走同源的 /api/manager/*。
'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const state = {
    configured: false,
    authenticated: false,
    passwordEnabled: false,
    tab: 'overview',
    status: null,
    tags: [],
    buildPoll: null,
    logStream: null,
};

// ---------------------------------------------------------------- 工具
const TOKEN_KEY = 'folia_admin_token';

function authToken() {
    try {
        return localStorage.getItem(TOKEN_KEY) || '';
    } catch {
        return '';
    }
}

async function api(path, options = {}) {
    const headers = {};
    if (options.body) headers['Content-Type'] = 'application/json';
    const token = authToken();
    if (token) {
        headers.Authorization = `Bearer ${token}`;
        headers['X-Folia-Token'] = token;
    }
    const response = await fetch(path, {
        credentials: 'same-origin',
        ...options,
        headers,
    });
    const text = await response.text();
    let data = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text.slice(0, 200) };
    }
    if (!response.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { data });
    return data;
}

function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatDuration(seconds) {
    const total = Math.max(0, Math.floor(seconds || 0));
    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (days) return `${days}天${hours}小时${minutes}分`;
    if (hours) return `${hours}小时${minutes}分${secs}秒`;
    return `${minutes}分${secs}秒`;
}

let toastTimer = null;
function toast(message, isError = false) {
    const node = $('#toast');
    node.textContent = message;
    node.style.borderColor = isError ? 'var(--err)' : 'var(--line)';
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        node.hidden = true;
    }, 2600);
}

// ---------------------------------------------------------------- 登录 / 初始化
function showAuth(mode) {
    $('#auth-view').hidden = false;
    $('#main-view').hidden = true;
    $('#auth-form').hidden = false;
    const isSetup = mode === 'setup';
    $('#auth-hint').textContent = isSetup
        ? '首次使用，请设置一个管理密码（至少 6 位）。这个密码只保护管理器，不影响 WebUI。'
        : '输入管理密码进入。';
    $('#auth-label').textContent = isSetup ? '设置密码' : '管理密码';
    $('#auth-submit').textContent = isSetup ? '设置并进入' : '进入';
    $('#auth-confirm-wrap').hidden = !isSetup;
    $('#auth-confirm').required = isSetup;
    $('#auth-password').value = '';
    $('#auth-confirm').value = '';
    $('#auth-error').textContent = '';
    $('#auth-form').dataset.mode = mode;
    setTimeout(() => $('#auth-password').focus(), 50);
}

$('#auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const mode = $('#auth-form').dataset.mode;
    const password = $('#auth-password').value;
    const error = $('#auth-error');
    error.textContent = '';
    try {
        if (mode === 'setup') {
            if (password.length < 6) throw new Error('密码至少 6 位');
            if (password !== $('#auth-confirm').value) throw new Error('两次输入的密码不一致');
            const data = await api('api/manager/auth/setup', { method: 'POST', body: JSON.stringify({ password }) });
            if (data.token) localStorage.setItem(TOKEN_KEY, data.token);
        } else {
            const data = await api('api/manager/auth/login', { method: 'POST', body: JSON.stringify({ password }) });
            if (data.token) localStorage.setItem(TOKEN_KEY, data.token);
        }
        await enterApp();
    } catch (err) {
        error.textContent = err.message;
    }
});

async function enterApp() {
    $('#auth-view').hidden = true;
    $('#main-view').hidden = false;
    $('#logout').hidden = !state.passwordEnabled;
    await refreshStatus();
    renderOverview();
    renderLoginCards();
    switchPanel('overview');
}

// ---------------------------------------------------------------- 分页导航
const PANEL_TITLES = {
    overview: '概览',
    accounts: '音源与登录',
    update: '更新与构建',
    logs: '运行日志',
    settings: '应用设置',
};

let overviewTimer = null;
let overviewClock = null;

function stopOverviewTimer() {
    if (overviewTimer) {
        clearInterval(overviewTimer);
        overviewTimer = null;
    }
    if (overviewClock) {
        clearInterval(overviewClock);
        overviewClock = null;
    }
}

function startOverviewTimer() {
    stopOverviewTimer();
    // 运行时间每秒自己走，不用等接口
    overviewClock = setInterval(() => {
        if (document.hidden || !state.status) return;
        const uptime = (state.status.app.uptimeSec || 0) + Math.round((Date.now() - (state.statusAt || Date.now())) / 1000);
        const node = $('#st-uptime');
        if (node) node.textContent = formatDuration(uptime);
    }, 1000);
    overviewTimer = setInterval(async () => {
        if (document.hidden || state.panel !== 'overview') return;
        if (state.buildPoll || state.status?.frontend?.building) return;
        try {
            await refreshStatus();
            if (state.status) renderOverview();
        } catch {
            /* 网络抖动忽略，下一轮再来 */
        }
    }, 3000);
}

function switchPanel(id) {
    if (!PANEL_TITLES[id]) return;
    state.panel = id;
    $$('.nav-item[data-panel]').forEach((item) => item.classList.toggle('active', item.dataset.panel === id));
    $$('.panel').forEach((panel) => {
        panel.hidden = panel.dataset.panel !== id;
    });
    $('#page-title').textContent = PANEL_TITLES[id];
    if (id === 'overview') startOverviewTimer();
    else stopOverviewTimer();
    if (id === 'update') {
        loadUpdate();
        loadGitHub();
        if (!state.tags?.length) checkUpdate();
    }
    if (id === 'settings') loadSettings();
    if (id === 'logs') startLogStream();
}

$$('.nav-item[data-panel]').forEach((item) => {
    item.addEventListener('click', () => switchPanel(item.dataset.panel));
});

$('#controls').addEventListener('click', async (event) => {
    const button = event.target.closest('.control');
    if (!button) return;
    const target = button.dataset.restart;
    if (!target) return;
    button.disabled = true;
    try {
        if (target === 'gateway') {
            if (!confirm('重启网关会短暂中断服务（约 3 秒），继续？')) return;
            await api('api/manager/restart', { method: 'POST' });
            toast('正在重启…');
            setTimeout(() => window.location.reload(), 6000);
            return;
        }
        await api('api/manager/sources/restart', { method: 'POST', body: JSON.stringify({ id: target }) });
        toast('已重启');
        await refreshStatus();
        renderOverview();
    } catch (err) {
        toast(err.message, true);
    } finally {
        button.disabled = false;
    }
});

$('#logout').addEventListener('click', async () => {
    if (!state.passwordEnabled) {
        toast('未启用密码保护，无需退出');
        return;
    }
    await api('api/manager/auth/logout', { method: 'POST' }).catch(() => {});
    try {
        localStorage.removeItem(TOKEN_KEY);
    } catch {
        /* 忽略 */
    }
    state.authenticated = false;
    showAuth('login');
});

// ---------------------------------------------------------------- 状态
async function refreshStatus() {
    try {
        state.status = await api('api/manager/status');
        state.statusAt = Date.now();
        $('#page-meta').textContent = `Deploy: ${deployTime(state.status.app)}`;
    } catch (err) {
        toast(err.message, true);
    }
}

function deployTime(app) {
    // 只显示构建时间（打包时写进 version.json）：2026-11-07 16:49
    const raw = app?.builtAt || app?.installedAt;
    if (!raw) return '—';
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return '—';
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderOverview() {
    const status = state.status;
    if (!status) return;

    const running = status.sources.filter((item) => item.status === 'running').length;
    const allRunning = running === status.sources.length;
    $('#st-run-status').innerHTML = allRunning
        ? '<span class="state-ok">运行中</span>'
        : `<span class="state-bad">${running}/${status.sources.length}</span>`;
    const uptime = (status.app.uptimeSec || 0) + Math.max(0, Math.round((Date.now() - (state.statusAt || Date.now())) / 1000));
    $('#st-uptime').textContent = formatDuration(uptime);
    $('#st-pid').textContent = status.app.pid ?? '—';
    $('#st-cpu').textContent = `${status.app.cpu ?? 0}%`;
    $('#st-mem').textContent = `${status.app.memoryMb ?? 0} MB`;

    const front = status.frontend;
    $('#st-app-version').textContent = status.app.version;
    $('#st-fe-version').textContent = front.current ? front.current.tag : '内置版';
    $('#st-fe-tag').textContent = front.current
        ? `前端构建于 ${new Date(front.current.builtAt).toLocaleString()}`
        : '前端为安装包内置版本';
    $('#st-disk').textContent = formatBytes(status.disk.data);
    $('#st-disk-free').textContent = formatBytes(status.disk.free);
    $('#st-sources').textContent = `${running} / ${status.sources.length}`;
    $('#st-platform').textContent = `Node ${status.app.node}`;
    const mediaMode = status.media?.mode || 'nas';
    state.mediaMode = mediaMode;
    $('#st-media').textContent = mediaMode === 'nas' ? 'NAS 代理' : mediaMode === 'audio' ? '音频直连' : '全部直连';
    $('#page-meta').textContent = `Deploy: ${deployTime(status.app)}`;

    const body = $('#sources-table tbody');
    body.innerHTML = status.sources.map((source) => `
        <tr>
            <td>${source.label}</td>
            <td><span class="badge ${source.status === 'running' ? 'ok' : 'err'}">${source.status}</span></td>
            <td>${source.port || '—'}</td>
            <td>${source.pid || '—'}</td>
            <td><button class="btn small" data-restart="${source.id}">重启</button></td>
        </tr>`).join('');

    $$('[data-restart]', body).forEach((button) => {
        button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                await api('api/manager/sources/restart', { method: 'POST', body: JSON.stringify({ id: button.dataset.restart }) });
                toast('已重启');
                await refreshStatus();
                renderOverview();
            } catch (err) {
                toast(err.message, true);
            } finally {
                button.disabled = false;
            }
        });
    });
}

// ---------------------------------------------------------------- 更新
async function loadUpdate() {
    const front = state.status?.frontend;
    $('#up-current').textContent = front?.current
        ? `${front.current.tag}（构建于 ${new Date(front.current.builtAt).toLocaleString()}）`
        : `内置版本 v${front?.bundled?.version ? '包内' : '—'}`;
    $('#up-hint').textContent = front?.building
        ? `正在构建 ${front.building.tag} …`
        : '本地构建：从 GitHub 拉源码，在 NAS 上编译（约 1~2 分钟）；也可以直接用下面的 GitHub 预构建产物。';
    renderHistory(front);
    // 构建进行中（刷新页面、切走再回来）：进度条与日志继续跟着走。
    if (front?.building && !state.buildPoll) {
        $('#up-build-card').hidden = false;
        $('#build-log').hidden = false;
        $('#build-progress').hidden = false;
        $('#build-btn').disabled = true;
        followBuild(front.building.tag);
    }
}

async function loadGitHub() {
    const select = $('#gh-release');
    const button = $('#gh-pull');
    const hint = $('#gh-hint');
    const statusNode = $('#gh-status');
    if (!select || !button) return;
    try {
        const data = await api('api/manager/github/releases');
        if (!data.configured) {
            hint.textContent = '先在「应用设置 → GitHub 预构建」配置仓库';
            select.innerHTML = '<option value="">—</option>';
            select.disabled = true;
            button.disabled = true;
            statusNode.textContent = '';
            return;
        }
        const meta = data.repoMeta;
        const visibility = meta ? (meta.private ? '（私有）' : '（公开）') : '';
        hint.textContent = `${meta?.fullName || data.repo}${visibility}`;
        const releases = (data.releases || []).filter((item) => (item.assets || []).some((a) => /\.tar\.gz$/.test(a.name)));
        if (!releases.length) {
            select.innerHTML = '<option value="">还没有预构建产物</option>';
            select.disabled = true;
            button.disabled = true;
            statusNode.textContent = '去 GitHub Actions 里跑一次 build-folia-webui';
            return;
        }
        select.innerHTML = releases.map((item) => {
            const when = item.publishedAt ? new Date(item.publishedAt).toLocaleDateString() : '';
            const label = item.label || item.tag.replace(/^webui-/, 'Folia-');
            return `<option value="${item.tag}">${label}${when ? ` · ${when}` : ''}</option>`;
        }).join('');
        select.disabled = false;
        button.disabled = false;
        // 当前前端与最新产物不一致时给个提示（只是提示，换不换由你点）
        const currentTag = state.status?.frontend?.current?.tag || `v${state.status?.frontend?.bundled?.version || ''}`;
        const latest = releases[0];
        const latestTag = latest.upstream || latest.tag.replace(/^Folia-/, '');
        if (latestTag && currentTag && latestTag !== currentTag) {
            statusNode.textContent = `有新版本 Folia-${latestTag} 可切换（当前 ${currentTag}）`;
            statusNode.classList.add('accent-text');
        } else {
            statusNode.textContent = `共 ${releases.length} 个可用产物，当前已是最新`;
            statusNode.classList.remove('accent-text');
        }
    } catch (err) {
        statusNode.textContent = err.message;
        select.disabled = true;
        button.disabled = true;
    }
}

$('#gh-refresh')?.addEventListener('click', () => loadGitHub());

$('#gh-pull')?.addEventListener('click', async () => {
    const button = $('#gh-pull');
    const statusNode = $('#gh-status');
    const tag = $('#gh-release').value;
    if (!tag) return;
    button.disabled = true;
    statusNode.textContent = `正在下载 ${tag} …`;
    try {
        const result = await api('api/manager/github/pull', { method: 'POST', body: JSON.stringify({ tag }) });
        statusNode.textContent = `已切换 ${result.tag}（${(result.size / 1024 / 1024).toFixed(1)} MB）`;
        toast('已切换到 GitHub 预构建');
        await refreshStatus();
        renderOverview();
        loadUpdate();
    } catch (err) {
        statusNode.textContent = err.message;
        toast(err.message, true);
    } finally {
        button.disabled = false;
    }
});

$('#gh-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    const token = form.token.value.trim();
    const body = { github: { repo: form.repo.value.trim() } };
    if (token && !token.startsWith('••••')) body.github.token = token;
    try {
        await api('api/manager/settings', { method: 'POST', body: JSON.stringify(body) });
        toast('已保存');
        loadGitHub();
    } catch (err) {
        toast(err.message, true);
    }
});

function renderHistory(front) {
    const body = $('#history-table tbody');
    if (!body) return;
    const rows = [];
    const sourceBadge = (item) => (item?.by === 'github'
        ? ' <span class="badge warn">GitHub</span>'
        : (item?.by === 'nas' ? ' <span class="badge ok2">本地构建</span>' : ''));
    if (front?.current) {
        rows.push(`<tr><td>${front.current.tag} <span class="badge ok">当前</span>${sourceBadge(front.current)}</td>
            <td>${new Date(front.current.builtAt).toLocaleString()}</td><td></td></tr>`);
    }
    for (const item of front?.history || []) {
        rows.push(`<tr><td>${item.tag || '—'}${sourceBadge(item)}</td>
            <td>${item.builtAt ? new Date(item.builtAt).toLocaleString() : '—'}</td>
            <td class="row-actions"><button class="btn small" data-rollback="${item.tag || item.builtAt}">回滚</button>
                <button class="btn small danger" data-delete="${item.id || ''}">删除</button></td></tr>`);
    }
    body.innerHTML = rows.join('') || '<tr><td colspan="3" class="muted">还没有在 NAS 上构建过的版本</td></tr>';
    $$('[data-delete]', body).forEach((button) => {
        button.addEventListener('click', async () => {
            if (!confirm('删除这个版本目录？删了就不能再回滚到它。')) return;
            try {
                await api('api/manager/update/version/delete', { method: 'POST', body: JSON.stringify({ dir: button.dataset.delete }) });
                toast('已删除');
                await refreshStatus();
                loadUpdate();
            } catch (err) {
                toast(err.message, true);
            }
        });
    });

    $$('[data-rollback]', body).forEach((button) => {
        button.addEventListener('click', async () => {
            if (!confirm('回滚到这个版本？')) return;
            try {
                await api('api/manager/update/rollback', { method: 'POST', body: JSON.stringify({ version: button.dataset.rollback }) });
                toast('已回滚');
                await refreshStatus();
                loadUpdate();
            } catch (err) {
                toast(err.message, true);
            }
        });
    });
}

$('#history-clear')?.addEventListener('click', async () => {
    if (!confirm('清空所有历史版本（保留当前）？')) return;
    try {
        const result = await api('api/manager/update/version/clear', { method: 'POST' });
        toast(`已清空 ${result.removed || 0} 个历史版本`);
        await refreshStatus();
        loadUpdate();
    } catch (err) {
        toast(err.message, true);
    }
});

async function checkUpdate() {
    const button = $('#check-update');
    button.disabled = true;
    button.textContent = '检查中…';
    try {
        const result = await api('api/manager/update');
        state.tags = result.tags || [];
        const select = $('#up-tag');
        select.innerHTML = state.tags.map((tag) => `<option value="${tag}">${tag}${tag === result.latest ? '（最新）' : ''}</option>`).join('');
        $('#up-build-card').hidden = state.tags.length === 0;
        $('#up-current').textContent = result.frontend?.current
            ? `${result.frontend.current.tag}（构建于 ${new Date(result.frontend.current.builtAt).toLocaleString()}）`
            : '内置版本';
        renderHistory(result.frontend);
        toast(state.tags.length ? `最新稳定版 ${result.latest}` : '没有取到版本列表', !state.tags.length);
    } catch (err) {
        toast(err.message, true);
    } finally {
        button.disabled = false;
        button.textContent = '检查更新';
    }
}

$('#check-update').addEventListener('click', checkUpdate);

function setBuildPhase(label, percent) {
    const phase = $('#build-phase');
    const bar = $('#build-bar');
    if (phase) phase.textContent = label;
    if (bar) bar.style.width = `${percent}%`;
}

function buildPhaseFromLine(message, current) {
    const match = /阶段 (\d)\/4[：:]\s*(.+)/.exec(message || '');
    if (!match) return null;
    const step = Number(match[1]);
    const percent = [8, 35, 72, 96][step - 1] || 8;
    return { label: `阶段 ${step}/4 · ${match[2]}`, percent };
}

function stopBuildStream() {
    if (state.buildStream) {
        state.buildStream.close();
        state.buildStream = null;
    }
    if (state.buildPoll) {
        clearInterval(state.buildPoll);
        state.buildPoll = null;
    }
    const progress = $('#build-progress');
    if (progress) progress.classList.remove('running');
}

async function seedBuildLog() {
    try {
        const data = await api('api/manager/logs?limit=300');
        const lines = (data.lines || []).filter((line) => line.source === 'build');
        if (!lines.length) return;
        $('#build-log').textContent = '';
        lines.forEach((line) => appendLog('#build-log', line));
        const last = [...lines].reverse().map((line) => buildPhaseFromLine(line.message)).find(Boolean);
        if (last) setBuildPhase(last.label, last.percent);
    } catch {
        /* 种子失败不影响流 */
    }
}

function startBuildStream() {
    if (state.buildStream) return;
    const stream = new EventSource(streamUrl('api/manager/logs/stream'));
    stream.addEventListener('log', (event) => {
        let line;
        try {
            line = JSON.parse(event.data);
        } catch {
            return;
        }
        if (line.source !== 'build') return;
        appendLog('#build-log', line);
        const phase = buildPhaseFromLine(line.message);
        if (phase) setBuildPhase(phase.label, phase.percent);
    });
    stream.onerror = () => stream.close();
    state.buildStream = stream;
}

async function followBuild(tag) {
    const startedAt = Date.now();
    const progress = $('#build-progress');
    if (progress) progress.classList.add('running');
    setBuildPhase(`阶段 1/4 · 准备源码 ${tag}`, 6);
    await seedBuildLog();
    startBuildStream();

    state.buildPoll = setInterval(async () => {
        const elapsed = Math.round((Date.now() - startedAt) / 1000);
        const node = $('#build-elapsed');
        if (node) node.textContent = `${elapsed} 秒`;
        await refreshStatus();
        const building = state.status?.frontend?.building;
        if (!building) {
            if (state.buildPoll) {
                clearInterval(state.buildPoll);
                state.buildPoll = null;
            }
            setBuildPhase('已完成', 100);
            stopBuildStream();
            $('#build-btn').disabled = false;
            await loadUpdate();
            loadGitHub();
            toast('构建结束');
        }
    }, 2000);
}

$('#build-btn').addEventListener('click', async () => {
    const tag = $('#up-tag').value;
    if (!tag) return;
    if (!confirm(`在 NAS 上构建 ${tag}？会下载源码并安装依赖，首次可能需要几分钟。`)) return;
    const button = $('#build-btn');
    button.disabled = true;
    $('#build-log').hidden = false;
    $('#build-log').textContent = '';
    $('#build-progress').hidden = false;
    $('#build-elapsed').textContent = '0 秒';
    try {
        await api('api/manager/update/build', { method: 'POST', body: JSON.stringify({ tag }) });
        followBuild(tag);
    } catch (err) {
        button.disabled = false;
        toast(err.message, true);
        stopBuildStream();
    }
});

// ---------------------------------------------------------------- 日志
const LOG_SOURCE_CLASS = {
    build: 'src-build', github: 'src-github', media: 'src-media',
    netease: 'src-netease', kugou: 'src-kugou', qq: 'src-qq',
    settings: 'src-settings', boot: 'src-boot', api: 'src-api', shell: 'src-boot',
};

function appendLog(container, line) {
    const node = $(container);
    if (!node) return;
    const level = $('#log-level')?.value;
    if (level === 'warn' && line.level === 'info') return;
    if (level === 'error' && line.level !== 'error') return;
    const time = new Date(line.ts).toLocaleTimeString();
    const div = document.createElement('div');
    const srcClass = LOG_SOURCE_CLASS[line.source] || 'src-other';
    div.className = `log-line ${line.level || 'info'}`;
    div.innerHTML = `<span class="t">${time}</span> <span class="src ${srcClass}">${escapeHtml(line.source)}</span> ${escapeHtml(line.message)}`;
    node.appendChild(div);
    while (node.childElementCount > 800) node.removeChild(node.firstChild);
    const follow = $('#log-follow');
    if (!follow || follow.checked || node.id !== 'log-box') node.scrollTop = node.scrollHeight;
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function streamUrl(path) {
    const token = authToken();
    return token ? `${path}?token=${encodeURIComponent(token)}` : path;
}

function startLogStream(target = '#log-box', onlySource = null) {
    if (onlySource) {
        // 构建面板用一次性拉取 + 独立流，避免和日志页抢一个连接。
        const stream = new EventSource(streamUrl('api/manager/logs/stream'));
        stream.addEventListener('log', (event) => {
            const line = JSON.parse(event.data);
            if (line.source === onlySource) appendLog(target, line);
        });
        stream.onerror = () => stream.close();
        return;
    }
    if (state.logStream) return;
    const box = $('#log-box');
    box.textContent = '';
    api('api/manager/logs?limit=200').then((data) => {
        (data.lines || []).forEach((line) => appendLog('#log-box', line));
    }).catch(() => {});
    const stream = new EventSource(streamUrl('api/manager/logs/stream'));
    stream.addEventListener('log', (event) => appendLog('#log-box', JSON.parse(event.data)));
    stream.onerror = () => {
        stream.close();
        state.logStream = null;
    };
    state.logStream = stream;
}

$('#log-clear').addEventListener('click', () => {
    $('#log-box').textContent = '';
});
$('#log-level').addEventListener('change', () => toast('过滤只影响新日志'));

// ---------------------------------------------------------------- 音源登录
const PROVIDERS = {
    netease: {
        keyUrl: () => `netease/login/qr/key?timestamp=${Date.now()}`,
        keyOf: (payload) => payload?.data?.unikey,
        createUrl: (key) => `netease/login/qr/create?key=${encodeURIComponent(key)}&qrimg=true`,
        imageOf: (payload) => payload?.data?.qrimg || payload?.data?.qrurl,
        checkUrl: (key) => `netease/login/qr/check?key=${encodeURIComponent(key)}&timestamp=${Date.now()}`,
        stateOf: (payload) => ({ 800: 'expired', 801: 'waiting', 802: 'scanned', 803: 'authorized' }[payload?.code] || 'unknown'),
    },
    qq: {
        keyUrl: () => 'qq/login/qr/key',
        keyOf: (payload) => payload?.data?.unikey,
        createUrl: (key) => `qq/login/qr/create?key=${encodeURIComponent(key)}`,
        imageOf: (payload) => payload?.data?.qrimg,
        checkUrl: (key) => `qq/login/qr/check?key=${encodeURIComponent(key)}`,
        stateOf: (payload) => ({ 800: 'expired', 801: 'waiting', 802: 'scanned', 803: 'authorized' }[payload?.code] || 'unknown'),
    },
    kugou: {
        keyUrl: () => 'kugou/login/qr/key',
        keyOf: (payload) => payload?.data?.qrcode,
        createUrl: (key) => `kugou/login/qr/create?key=${encodeURIComponent(key)}&qrimg=1`,
        imageOf: (payload) => payload?.data?.base64 || payload?.data?.qrcode_img,
        checkUrl: (key) => `kugou/login/qr/check?key=${encodeURIComponent(key)}`,
        stateOf: (payload) => {
            const code = payload?.data?.status ?? payload?.status;
            return ({ 0: 'expired', 1: 'waiting', 2: 'scanned', 4: 'authorized' })[code] || 'unknown';
        },
    },
};

const pollTimers = {};

async function startQrLogin(providerId) {
    const provider = PROVIDERS[providerId];
    const card = $(`.account[data-provider="${providerId}"]`);
    const wrap = $('.qr-wrap', card);
    const image = $('.qr', card);
    const hint = $('[data-role="qr-hint"]', card);
    wrap.hidden = false;
    hint.textContent = '正在获取二维码…';
    clearInterval(pollTimers[providerId]);

    try {
        const keyPayload = await api(provider.keyUrl());
        const key = provider.keyOf(keyPayload);
        if (!key) throw new Error('获取二维码失败');
        const created = await api(provider.createUrl(key));
        const src = provider.imageOf(created);
        if (!src) throw new Error('二维码图片为空');
        image.src = src;
        hint.textContent = '用对应 App 扫码';

        pollTimers[providerId] = setInterval(async () => {
            try {
                const check = await api(provider.checkUrl(key));
                const status = provider.stateOf(check);
                if (status === 'scanned') hint.textContent = '已扫码，请在手机上确认';
                if (status === 'expired') {
                    hint.textContent = '二维码已过期，请重新点击扫码登录';
                    clearInterval(pollTimers[providerId]);
                }
                if (status === 'authorized') {
                    clearInterval(pollTimers[providerId]);
                    hint.textContent = '登录成功';
                    toast('登录成功');
                    await refreshStatus();
                    renderLoginCards();
                }
            } catch (err) {
                hint.textContent = `检测失败：${err.message}`;
            }
        }, 2500);
    } catch (err) {
        hint.textContent = err.message;
    }
}

function renderLoginCards() {
    const login = state.status?.login || {};
    $$('.account').forEach((card) => {
        const provider = card.dataset.provider;
        const stateNode = $('[data-role="state"]', card);
        const info = login[provider] || { loggedIn: false, nickname: '' };
        stateNode.innerHTML = info.loggedIn
            ? `<span class="badge ok">已登录</span>${info.nickname ? ` <span class="muted small">${escapeHtml(info.nickname)}</span>` : ''}`
            : '<span class="badge warn">未登录</span>';
    });
}

$$('.account').forEach((card) => {
    card.addEventListener('click', async (event) => {
        const action = event.target.dataset.action;
        if (!action) return;
        const provider = card.dataset.provider;
        if (action === 'qr') return startQrLogin(provider);
        if (action === 'logout') {
            if (!confirm('退出该音源登录？')) return;
            try {
                if (provider === 'netease') await api('api/manager/netease/logout', { method: 'POST' });
                else await api('api/manager/logout', { method: 'POST', body: JSON.stringify({ provider }) });
                toast('已退出');
                await refreshStatus();
                renderLoginCards();
            } catch (err) {
                toast(err.message, true);
            }
            return;
        }
        if (action === 'cookie') {
            const cookie = $('[data-role="cookie"]', card).value.trim();
            if (!cookie) return toast('请先粘贴 Cookie', true);
            try {
                await api('api/manager/netease/cookie', { method: 'POST', body: JSON.stringify({ cookie }) });
                toast('Cookie 已保存');
                await refreshStatus();
                renderLoginCards();
            } catch (err) {
                toast(err.message, true);
            }
        }
    });
});

// ---------------------------------------------------------------- 设置
async function loadSettings() {
    try {
        const settings = await api('api/manager/settings');
        const form = $('#ai-form');
        form.apiUrl.value = settings.ai.apiUrl || '';
        form.model.value = settings.ai.model || '';
        form.apiKey.value = settings.ai.apiKey || '';
        form.temperature.value = settings.ai.temperature ?? 0.7;
        form.proxy.value = settings.ai.proxy || '';
        const net = $('#net-form');
        net.proxy.value = settings.network.proxy || '';
        net.registry.value = settings.network.registry || '';
        const gh = $('#gh-form');
        gh.repo.value = settings.github?.repo || '';
        gh.token.value = settings.github?.token || '';
        applyMediaMode(settings.media?.mode || 'nas');
        const enabled = settings.security?.passwordEnabled === true;
        $('#pwd-enabled').checked = enabled;
        $('#pwd-form').hidden = !enabled;
    } catch (err) {
        toast(err.message, true);
    }
}

const MEDIA_MODE_HINTS = {
    nas: 'NAS 代理最稳：浏览器只认 /app/folia 一个域名，封面和音频都由 NAS 转发并缓存。',
    audio: '音频直连：封面仍走 NAS，音频由浏览器直接连 CDN（NAS 只省下音频流量）。',
    direct: '全部直连：最省 NAS 带宽，但部分平台的封面没有 CORS 头，可能加载不出来。',
};

function applyMediaMode(mode) {
    const next = MEDIA_MODE_HINTS[mode] ? mode : 'nas';
    $$('#media-mode .seg').forEach((button) => {
        button.classList.toggle('active', button.dataset.mode === next);
    });
    const hint = $('#media-mode-hint');
    if (hint) hint.textContent = MEDIA_MODE_HINTS[next];
}

$('#media-mode')?.addEventListener('click', async (event) => {
    const button = event.target.closest('.seg');
    if (!button) return;
    const mode = button.dataset.mode;
    const previous = state.mediaMode || 'nas';
    applyMediaMode(mode);
    try {
        await api('api/manager/settings', { method: 'POST', body: JSON.stringify({ media: { mode } }) });
        state.mediaMode = mode;
        toast(mode === 'nas' ? '已切到 NAS 代理' : mode === 'audio' ? '已切到音频直连' : '已切到全部直连');
        await refreshStatus();
        renderOverview();
    } catch (err) {
        applyMediaMode(previous);
        toast(err.message, true);
    }
});

$('#ai-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
        await api('api/manager/settings', {
            method: 'POST',
            body: JSON.stringify({
                ai: {
                    provider: 'openai',
                    apiUrl: form.apiUrl.value.trim(),
                    model: form.model.value.trim(),
                    apiKey: form.apiKey.value.trim(),
                    temperature: Number(form.temperature.value) || 0.7,
                    proxy: form.proxy.value.trim(),
                },
            }),
        });
        toast('已保存，立即生效');
        loadSettings();
    } catch (err) {
        toast(err.message, true);
    }
});

$('#ai-test').addEventListener('click', async () => {
    const node = $('#ai-test-result');
    node.textContent = '测试中…';
    try {
        const result = await api('api/manager/ai/test', { method: 'POST' });
        node.textContent = result.ok
            ? `连接正常（${result.status}，${result.durationMs}ms）`
            : `失败：${result.error || `HTTP ${result.status}`}`;
    } catch (err) {
        node.textContent = err.message;
    }
});

$('#net-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
        await api('api/manager/settings', {
            method: 'POST',
            body: JSON.stringify({
                network: { proxy: form.proxy.value.trim(), registry: form.registry.value.trim() },
            }),
        });
        toast('已保存');
    } catch (err) {
        toast(err.message, true);
    }
});

$('#pwd-enabled').addEventListener('change', async (event) => {
    const enabled = event.target.checked;
    try {
        await api('api/manager/settings', {
            method: 'POST',
            body: JSON.stringify({ security: { passwordEnabled: enabled } }),
        });
        if (enabled) {
            toast('已开启，请设置管理密码');
            setTimeout(() => window.location.reload(), 800);
        } else {
            toast('已关闭密码保护');
            $('#pwd-form').hidden = true;
            state.passwordEnabled = false;
            $('#logout').hidden = true;
        }
    } catch (err) {
        event.target.checked = !enabled;
        toast(err.message, true);
    }
});

// ---------------------------------------------------------------- 数据与安全
$('#import-file').addEventListener('change', async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
        const text = await file.text();
        await api('api/manager/import', { method: 'POST', body: text });
        toast('导入成功');
        await refreshStatus();
    } catch (err) {
        toast(err.message, true);
    }
});

async function clearMediaCache() {
    try {
        await api('api/manager/cache/clear', { method: 'POST' });
        toast('缓存已清理');
        await refreshStatus();
        renderOverview();
    } catch (err) {
        toast(err.message, true);
    }
}

$('#clear-cache').addEventListener('click', clearMediaCache);

$('#pwd-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.target;
    try {
        await api('api/manager/auth/password', {
            method: 'POST',
            body: JSON.stringify({ oldPassword: form.oldPassword.value, newPassword: form.newPassword.value }),
        });
        form.reset();
        toast('密码已修改');
    } catch (err) {
        toast(err.message, true);
    }
});

// ---------------------------------------------------------------- 启动
(async function boot() {
    try {
        const session = await api('api/manager/session');
        state.configured = session.configured;
        state.authenticated = session.authenticated;
        state.passwordEnabled = session.passwordEnabled === true;
        if (!session.configured) return showAuth('setup');
        if (!session.authenticated) return showAuth('login');
        await enterApp();
    } catch (err) {
        $('#auth-hint').textContent = `无法连接网关：${err.message}`;
    }
}());
