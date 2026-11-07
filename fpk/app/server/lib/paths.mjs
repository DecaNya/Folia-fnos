// 路径与常量：app 目录、数据目录、前端版本目录，全部由环境变量或相对位置推出。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** app/ 目录（含 server、webui、api、shared、node_modules）。 */
export const APP_DIR = path.resolve(here, '..', '..');
/** 运行期数据目录，由 cmd/common 通过 FOLIA_DATA 注入。 */
export const DATA_DIR = path.resolve(process.env.FOLIA_DATA || path.join(APP_DIR, '.data'));
/** 应用在飞牛网关下的前缀，例如 /app/folia。 */
export const BASE_PATH = (process.env.FOLIA_BASE_PATH || '/app/folia').replace(/\/+$/, '');
/** 初始内置的前端产物。 */
export const BUNDLED_WEBUI = path.join(APP_DIR, 'webui');
/** 管理器页面与静态资源。 */
export const PUBLIC_DIR = path.join(here, '..', 'public');

export const paths = {
    app: APP_DIR,
    data: DATA_DIR,
    bundledWebui: BUNDLED_WEBUI,
    publicDir: PUBLIC_DIR,
    config: path.join(DATA_DIR, 'config.json'),
    auth: path.join(DATA_DIR, 'auth.json'),
    frontend: path.join(DATA_DIR, 'frontend'),
    frontendIndex: path.join(DATA_DIR, 'frontend', 'index.json'),
    logs: path.join(DATA_DIR, 'logs'),
    appLog: path.join(DATA_DIR, 'logs', 'app.log'),
    buildLog: path.join(DATA_DIR, 'logs', 'build.log'),
    cache: path.join(DATA_DIR, 'cache'),
    mediaCache: path.join(DATA_DIR, 'cache', 'media'),
    build: path.join(DATA_DIR, 'build'),
    buildSrc: path.join(DATA_DIR, 'build', 'src'),
    buildModules: path.join(DATA_DIR, 'build', 'node_modules'),
    neteaseCookie: path.join(DATA_DIR, 'netease_cookie.txt'),
    qqSession: path.join(DATA_DIR, 'qq-session.enc'),
    kugouState: path.join(DATA_DIR, 'kugou-state.json'),
};

export function ensureDirs() {
    for (const dir of [paths.data, paths.frontend, paths.logs, paths.cache, paths.mediaCache, paths.build]) {
        fs.mkdirSync(dir, { recursive: true });
    }
}
