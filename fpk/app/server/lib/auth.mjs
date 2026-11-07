// 管理器密码与会话：scrypt 存哈希，会话是 HMAC 签名的时间戳，不需要服务端会话表。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { paths } from './paths.mjs';

const SCRYPT_KEYLEN = 64;
const SESSION_DAYS = 30;
const MAX_FAILURES = 8;
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

let state = null;

function load() {
    if (state) return state;
    try {
        state = JSON.parse(fs.readFileSync(paths.auth, 'utf8'));
    } catch {
        state = null;
    }
    return state;
}

function persist(next) {
    state = next;
    const tmp = `${paths.auth}.${process.pid}.tmp`;
    fs.mkdirSync(paths.data, { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, paths.auth);
}

export function isConfigured() {
    const current = load();
    return Boolean(current && current.hash && current.salt && current.secret);
}

export function setPassword(password) {
    if (typeof password !== 'string' || password.length < 6) {
        throw Object.assign(new Error('密码至少 6 位'), { statusCode: 400 });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
    persist({
        version: 1,
        salt,
        hash,
        secret: crypto.randomBytes(32).toString('hex'),
        createdAt: new Date().toISOString(),
    });
}

export function verifyPassword(password) {
    const current = load();
    if (!current) return false;
    const expected = Buffer.from(current.hash, 'hex');
    const actual = crypto.scryptSync(String(password || ''), current.salt, SCRYPT_KEYLEN);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
}

export function changePassword(oldPassword, newPassword) {
    if (!verifyPassword(oldPassword)) {
        throw Object.assign(new Error('原密码不正确'), { statusCode: 403 });
    }
    const secret = load()?.secret || crypto.randomBytes(32).toString('hex');
    setPassword(newPassword);
    // 换密码后让既有会话失效：重新写一次 secret。
    persist({ ...load(), secret });
}

const base64url = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload) {
    const secret = load()?.secret;
    if (!secret) return '';
    return base64url(crypto.createHmac('sha256', secret).update(payload).digest());
}

export function issueSessionToken() {
    const payload = base64url(JSON.stringify({ exp: Date.now() + SESSION_DAYS * 24 * 3600 * 1000 }));
    return `${payload}.${sign(payload)}`;
}

export function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return false;
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return false;
    const expected = sign(payload);
    if (expected.length !== signature.length) return false;
    if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return typeof data.exp === 'number' && data.exp > Date.now();
    } catch {
        return false;
    }
}

// ------------------------------------------------------------------ 暴力破解限速
const failures = new Map();

export function recordFailure(ip) {
    const now = Date.now();
    const entry = failures.get(ip) || { count: 0, first: now };
    if (now - entry.first > FAILURE_WINDOW_MS) {
        entry.count = 0;
        entry.first = now;
    }
    entry.count += 1;
    failures.set(ip, entry);
    return entry.count;
}

export function isLockedOut(ip) {
    const entry = failures.get(ip);
    if (!entry) return false;
    if (Date.now() - entry.first > FAILURE_WINDOW_MS) {
        failures.delete(ip);
        return false;
    }
    return entry.count >= MAX_FAILURES;
}

export function clearFailures(ip) {
    failures.delete(ip);
}

export const SESSION_COOKIE = 'folia_admin';
export const SESSION_MAX_AGE = SESSION_DAYS * 24 * 3600;
