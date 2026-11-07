// 音源后端：把网易云 / 酷狗 / QQ 音乐三个 API 模块各起一个子进程，只监听回环地址。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { paths, APP_DIR } from './paths.mjs';
import { log, warn, error, pipeChildOutput } from './logs.mjs';

const NODE_BIN = process.execPath;
const LOOPBACK = '127.0.0.1';
const BASE_PORT = 39101;

const DEFINITIONS = {
    netease: {
        label: '网易云',
        entry: path.join(APP_DIR, 'node_modules/@neteasecloudmusicapienhanced/api/app.js'),
    },
    kugou: {
        label: '酷狗',
        entry: path.join(APP_DIR, 'node_modules/kugoumusicapi/app.js'),
    },
    qq: {
        label: 'QQ 音乐',
        // QQ 的包在加载时自己 listen(port)，不带 host；用包装脚本改成只绑回环。
        entry: path.join(APP_DIR, 'server/qqEntry.cjs'),
    },
};

const runtime = {};
for (const [id, def] of Object.entries(DEFINITIONS)) {
    runtime[id] = { ...def, id, port: 0, pid: 0, status: 'stopped', restarts: 0, lastError: '', child: null };
}

function qqSecret() {
    const file = path.join(paths.data, 'qq-secret.txt');
    try {
        const value = fs.readFileSync(file, 'utf8').trim();
        if (value) return value;
    } catch {
        /* 首次 */
    }
    const value = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(paths.data, { recursive: true });
    fs.writeFileSync(file, value, { mode: 0o600 });
    return value;
}

function isPortFree(port) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.once('error', () => resolve(false));
        server.once('listening', () => server.close(() => resolve(true)));
        server.listen(port, LOOPBACK);
    });
}

async function pickPort(index) {
    for (let offset = 0; offset < 40; offset += 1) {
        const port = BASE_PORT + index * 10 + offset;
        if (await isPortFree(port)) return port;
    }
    throw new Error('no free loopback port');
}

function waitForPort(port, timeoutMs = 40000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            const socket = net.connect({ port, host: LOOPBACK });
            socket.setTimeout(1200);
            socket.once('connect', () => {
                socket.destroy();
                resolve();
            });
            socket.once('timeout', () => {
                socket.destroy();
                retry();
            });
            socket.once('error', () => {
                socket.destroy();
                retry();
            });
        };
        const retry = () => {
            if (Date.now() > deadline) reject(new Error(`源端口 ${port} 未就绪`));
            else setTimeout(attempt, 350);
        };
        attempt();
    });
}

function childEnv(id, port) {
    const base = {
        PATH: `${path.dirname(NODE_BIN)}:/usr/local/bin:/usr/bin:/bin`,
        HOME: path.join(paths.data, 'sources', id),
        TMPDIR: process.env.TMPDIR || '/tmp',
        NODE_ENV: 'production',
        PORT: String(port),
        HOST: LOOPBACK,
        NO_PROXY: '*',
        no_proxy: '*',
    };
    if (id === 'qq') {
        base.QQ_AUTH_SESSION_PATH = paths.qqSession;
        base.QQ_SESSION_SECRET = qqSecret();
    }
    return base;
}

function startOne(id) {
    const state = runtime[id];
    if (state.child) return Promise.resolve();
    state.status = 'starting';
    state.restarts += 1;

    state.port = state.port || 0;
    const ensurePort = async () => {
        if (!state.port) {
            const order = Object.keys(DEFINITIONS).indexOf(id);
            state.port = await pickPort(order);
        }
        return state.port;
    };

    return ensurePort().then((port) => new Promise((resolve, reject) => {
        fs.mkdirSync(path.join(paths.data, 'sources', id), { recursive: true });
        const child = spawn(NODE_BIN, [state.entry], {
            cwd: path.join(paths.data, 'sources', id),
            env: childEnv(id, port),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        state.child = child;
        state.pid = child.pid || 0;
        pipeChildOutput(child.stdout, id);
        pipeChildOutput(child.stderr, id, 'warn');

        child.once('error', (err) => {
            state.status = 'failed';
            state.lastError = err.message;
            state.child = null;
            error(id, `启动失败：${err.message}`);
            reject(err);
        });

        child.on('exit', (code, signal) => {
            state.child = null;
            state.pid = 0;
            if (state.stopping) {
                state.status = 'stopped';
                return;
            }
            state.status = 'stopped';
            warn(id, `进程退出 code=${code} signal=${signal || ''}`);
            if (state.restarts < 6) {
                setTimeout(() => {
                    startOne(id).catch(() => {});
                }, 2000 * Math.min(state.restarts, 4));
            } else {
                state.status = 'failed';
                state.lastError = `连续退出（code=${code}）`;
            }
        });

        waitForPort(port)
            .then(() => {
                state.status = 'running';
                log(id, `已就绪 127.0.0.1:${port}`);
                resolve();
            })
            .catch((err) => {
                state.status = 'failed';
                state.lastError = err.message;
                reject(err);
            });
    }));
}

export async function startAll() {
    await Promise.all(Object.keys(DEFINITIONS).map((id) => startOne(id).catch((err) => {
        error(id, `启动异常：${err.message}`);
    })));
}

export function stopAll() {
    for (const state of Object.values(runtime)) {
        state.stopping = true;
        if (state.child) {
            try {
                state.child.kill('SIGTERM');
            } catch {
                /* 已退出 */
            }
            state.child = null;
            state.status = 'stopped';
        }
    }
}

export function getPort(id) {
    return runtime[id]?.port || 0;
}

export function getSourceStatus() {
    return Object.values(runtime).map(({ id, label, port, pid, status, restarts, lastError }) => ({
        id, label, port, pid, status, restarts, lastError,
    }));
}

export function restartSource(id) {
    const state = runtime[id];
    if (!state) throw Object.assign(new Error('未知音源'), { statusCode: 404 });
    state.stopping = false;
    state.restarts = 0;
    if (state.child) {
        state.child.kill('SIGTERM');
        state.child = null;
        state.status = 'stopped';
    }
    state.port = 0;
    return startOne(id);
}
