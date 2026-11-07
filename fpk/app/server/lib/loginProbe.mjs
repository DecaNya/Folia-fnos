// 音源登录态探测：不能只看「有没有 cookie 文件」——酷狗的设备 cookie（mid/dfid）是匿名访问也会有的。
import http from 'node:http';
import { getPort } from './sources.mjs';
import { readCookie } from './cookies.mjs';

const CACHE_MS = 20000;
let cache = { at: 0, value: null };

function getJson(port, pathname, cookie, timeout = 2500) {
    return new Promise((resolve) => {
        if (!port) return resolve(null);
        const headers = { Accept: 'application/json' };
        if (cookie) headers.Cookie = cookie;
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers, timeout }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                try {
                    resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
                } catch {
                    resolve(null);
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', () => resolve(null));
        req.end();
    });
}

/**
 * @returns {Promise<{netease: {loggedIn: boolean, nickname: string},
 *                    qq: {loggedIn: boolean, nickname: string},
 *                    kugou: {loggedIn: boolean, nickname: string}}>}
 */
export async function probeLogins({ force = false } = {}) {
    if (!force && cache.value && Date.now() - cache.at < CACHE_MS) return cache.value;

    const [netease, qq, kugou] = await Promise.all([
        getJson(getPort('netease'), `/login/status?timestamp=${Date.now()}`, readCookie('netease')),
        getJson(getPort('qq'), '/login/status', readCookie('qq')),
        getJson(getPort('kugou'), '/user/detail', readCookie('kugou')),
    ]);

    const neteaseProfile = netease?.data?.profile || null;
    const qqProfile = qq?.data?.profile || null;
    const kugouData = kugou?.data || null;
    const kugouName = kugouData?.nickname || kugouData?.user_name || '';

    const value = {
        netease: { loggedIn: Boolean(neteaseProfile), nickname: neteaseProfile?.nickname || '' },
        qq: { loggedIn: Boolean(qqProfile), nickname: qqProfile?.nickname || qqProfile?.name || '' },
        kugou: { loggedIn: Boolean(kugouData && (kugouName || kugouData.userid || kugouData.user_id)), nickname: kugouName },
    };
    cache = { at: Date.now(), value };
    return value;
}

export function invalidateLoginProbe() {
    cache = { at: 0, value: null };
}
