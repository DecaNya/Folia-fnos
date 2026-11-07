// 运行期设置：NAS 端持久化在 config.json，改动即时生效（AI 走 process.env、网络走构建子进程 env）。
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';

export const DEFAULT_SETTINGS = {
    ai: {
        provider: 'openai',
        apiUrl: 'https://api.openai.com/v1',
        model: '',
        apiKey: '',
        temperature: 0.7,
        proxy: '',
    },
    network: {
        // 构建与更新用：留空表示直连。
        proxy: '',
        // npm 依赖源，默认国内镜像。
        registry: 'https://registry.npmmirror.com',
    },
    media: {
        // 封面等小文件在 NAS 端落盘缓存的上限。
        cacheMaxBytes: 1024 * 1024 * 1024,
        // 资源加载位置：nas（全部走 NAS 代理）/ audio（音频直连）/ direct（全部直连）。
        mode: 'nas',
    },
    github: {
        // 「在 GitHub 上构建前端」用：仓库形如 owner/repo，私有仓库需要 token（repo 权限即可）。
        repo: '',
        token: '',
    },
    security: {
        // 管理器密码保护，默认关闭：飞牛网关本身已经要求登录，外网访问另有反代鉴权时也没必要再挡一层。
        passwordEnabled: false,
    },
    ui: {
        welcomeSeen: false,
    },
};

let cached = null;

function mergeDeep(base, patch) {
    if (patch === null || patch === undefined) return base;
    if (Array.isArray(base) || typeof base !== 'object') return patch;
    const out = { ...base };
    for (const [key, value] of Object.entries(patch)) {
        out[key] = key in base ? mergeDeep(base[key], value) : value;
    }
    return out;
}

function load() {
    try {
        const raw = fs.readFileSync(paths.config, 'utf8');
        cached = mergeDeep(structuredClone(DEFAULT_SETTINGS), JSON.parse(raw));
    } catch {
        cached = structuredClone(DEFAULT_SETTINGS);
    }
    return cached;
}

export function getSettings() {
    return cached || load();
}

export function saveSettings(patch) {
    const next = mergeDeep(getSettings(), patch);
    const tmp = `${paths.config}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(paths.config), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, paths.config);
    cached = next;
    applyAiEnv();
    return next;
}

/** 把 AI 设置写进 process.env，官方 api/*.js 处理器在请求时读这些变量。 */
export function applyAiEnv() {
    const { ai } = getSettings();
    process.env.OPENAI_API_KEY = ai.apiKey || '';
    process.env.OPENAI_API_URL = ai.apiUrl || '';
    process.env.OPENAI_API_MODEL = ai.model || '';
    process.env.OPENAI_API_TEMPERATURE = String(ai.temperature ?? 0.7);
    process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
    // Node 24 的 --use-env-proxy 让内置 fetch 读这些变量；为空即直连。
    if (ai.proxy) {
        process.env.HTTPS_PROXY = ai.proxy;
        process.env.HTTP_PROXY = ai.proxy;
    } else {
        delete process.env.HTTPS_PROXY;
        delete process.env.HTTP_PROXY;
    }
}

/** 对外展示时抹掉密钥。 */
export function publicSettings() {
    const settings = structuredClone(getSettings());
    settings.ai.apiKey = settings.ai.apiKey ? `••••${String(settings.ai.apiKey).slice(-4)}` : '';
    settings.ai.hasApiKey = Boolean(getSettings().ai.apiKey);
    settings.github.token = settings.github.token ? `••••${String(settings.github.token).slice(-4)}` : '';
    settings.github.hasToken = Boolean(getSettings().github.token);
    return settings;
}
