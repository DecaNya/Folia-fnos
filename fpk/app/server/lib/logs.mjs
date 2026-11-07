// 日志：内存环形缓冲 + 落盘 + SSE 订阅，管理器页面实时看。
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.mjs';

const MAX_LINES = 2000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const lines = [];
const subscribers = new Set();
let fileBroken = false;

// 日志脱敏：上游会把带 cookie 的请求 URL 打出来，落盘前先抹掉凭据。
const SENSITIVE_KEYS = [
    'cookie', 'MUSIC_U', 'MUSIC_A_T', 'MUSIC_R_T', 'MUSIC_R_U', 'MUSIC_A', '__csrf', 'NMTID',
    'qqmusic_key', 'qqmusic_session', 'qqmusic_uin', 'qqmusic_musicid', 'tmeLoginType',
    'token', 'userid', 'dfid', 'mid', 'sid', 'kugouID', 'kg_mid', 'Authorization',
    'api_key', 'apiKey', 'OPENAI_API_KEY',
];

function redact(text) {
    let out = String(text);
    // cookie 作为查询参数时会带整串（分号分隔），先整体吃掉，避免只红掉第一段。
    out = out.replace(/(cookie=)[^&\s]+/gi, '$1***');
    for (const key of SENSITIVE_KEYS) {
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`(${escaped}=)([^&\\s;,'\"]+)`, 'gi'), '$1***');
    }
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***');
    out = out.replace(/(sk-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1***');
    return out;
}

function stamp() {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function push(level, source, message) {
    const message2 = redact(message);
    const line = { ts: Date.now(), level, source, message: message2 };
    if (process.env.FOLIA_QUIET !== '1') {
        const text = `[${stamp()}] ${level.toUpperCase()} [${source}] ${message2}`;
        if (level === 'error') console.error(text);
        else console.log(text);
    }
    lines.push(line);
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
    for (const fn of subscribers) {
        try {
            fn(line);
        } catch {
            /* 订阅者自己炸了，忽略 */
        }
    }
    if (!fileBroken) {
        try {
            fs.appendFileSync(paths.appLog, `[${stamp()}] ${level.toUpperCase()} [${source}] ${message2}\n`);
            const stat = fs.statSync(paths.appLog);
            if (stat.size > MAX_FILE_BYTES) {
                fs.renameSync(paths.appLog, `${paths.appLog}.1`);
            }
        } catch {
            fileBroken = true;
        }
    }
}

export function log(source, message) {
    push('info', source, message);
}
export function warn(source, message) {
    push('warn', source, message);
}
export function error(source, message) {
    push('error', source, message);
}

export function recent(limit = 400) {
    return lines.slice(-limit);
}

export function subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
}

/** 把子进程的一行输出转进统一日志。 */
export function pipeChildOutput(stream, source, level = 'info') {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
        pending += chunk;
        const parts = pending.split('\n');
        pending = parts.pop() || '';
        for (const part of parts) {
            const text = part.trim();
            if (text) push(level, source, text);
        }
    });
}
