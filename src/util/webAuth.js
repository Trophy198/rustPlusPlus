/*
    Copyright (C) 2026

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see <https://www.gnu.org/licenses/>.

    https://github.com/alexemanuelol/rustplusplus

*/

const Crypto = require('crypto');
const Fs = require('fs');
const Path = require('path');

/*
    Access control for the Web UI.

    Every guild has its own code (set with the /web Discord command, stored as a scrypt hash in the
    guild's instance file). Logging in with it gives access to that guild's data only, through a
    signed cookie. Changing or removing the code invalidates the guild's sessions.

    The code may be as short as a 4-digit code lock code. What makes that safe is the guild-wide
    limit: wrong attempts are counted per code, no matter where they come from, and after
    MAX_FAILED_ATTEMPTS the code is discarded and has to be set again in Discord. Guessing a
    4-digit code then succeeds with a chance of 0.2% per code, however long somebody keeps trying.

    Requests from the machine itself (loopback, not forwarded by a proxy) are trusted and see every
    guild, unless web.auth is 'always'.
*/

const COOKIE_NAME = 'rpp_session';
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const SECRET_FILE = Path.join(__dirname, '..', '..', 'data', 'webSessionSecret');

const MIN_PASSWORD_LENGTH = 4;
const MAX_PASSWORD_LENGTH = 128;

const MAX_FAILED_ATTEMPTS = 20;      /* per code, from anywhere: then the code is discarded */

const MAX_ATTEMPTS = 5;             /* per address and guild, per window: slows a single source down */
const ATTEMPT_WINDOW_MS = 5 * 60 * 1000;
const attempts = new Map();    /* `${ip}|${guildId}` -> { count, resetAt } */

let secret = null;

function getSecret() {
    if (secret !== null) return secret;

    try {
        secret = Buffer.from(Fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
    }
    catch (e) {
        secret = null;
    }

    if (secret === null || secret.length < 32) {
        secret = Crypto.randomBytes(32);
        try {
            Fs.mkdirSync(Path.dirname(SECRET_FILE), { recursive: true });
            Fs.writeFileSync(SECRET_FILE, secret.toString('hex'), { mode: 0o600 });
        }
        catch (e) { /* sessions then only last until the next restart */ }
    }

    return secret;
}

function hashPassword(password) {
    const salt = Crypto.randomBytes(16);
    return {
        salt: salt.toString('hex'),
        hash: Crypto.scryptSync(password, salt, 64).toString('hex'),
        updatedAt: Math.floor(Date.now() / 1000),
        failedAttempts: 0
    };
}

function verifyPassword(password, record) {
    if (!record || typeof record.salt !== 'string' || typeof record.hash !== 'string') return false;
    if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) return false;

    const expected = Buffer.from(record.hash, 'hex');
    const actual = Crypto.scryptSync(password, Buffer.from(record.salt, 'hex'), expected.length || 64);
    return expected.length === actual.length && Crypto.timingSafeEqual(expected, actual);
}

function passwordRecord(client, guildId) {
    const instance = client && client.getInstance ? client.getInstance(guildId) : null;
    return instance && instance.webPassword ? instance.webPassword : null;
}

function setPassword(client, guildId, password, setBy = null) {
    const instance = client.getInstance(guildId);
    instance.webPassword = { ...hashPassword(password), setBy: setBy };
    client.setInstance(guildId, instance);
}

/*
    Count a wrong code for this guild. Returns { locked, record }: locked is true when this attempt
    used up the code, which is then removed (record is what it was, for the notification).
*/
function registerFailure(client, guildId) {
    const instance = client.getInstance(guildId);
    const record = instance && instance.webPassword;
    if (!record) return { locked: false, record: null };

    record.failedAttempts = (record.failedAttempts || 0) + 1;
    const locked = record.failedAttempts >= MAX_FAILED_ATTEMPTS;
    if (locked) delete instance.webPassword;
    client.setInstance(guildId, instance);

    return { locked: locked, record: record };
}

function clearPassword(client, guildId) {
    const instance = client.getInstance(guildId);
    delete instance.webPassword;
    client.setInstance(guildId, instance);
}

function sign(guildId, expiresAt, record) {
    return Crypto.createHmac('sha256', getSecret())
        .update(`${guildId}.${expiresAt}.${record.hash}`).digest('hex');
}

function createToken(guildId, record) {
    const expiresAt = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    return `${guildId}.${expiresAt}.${sign(guildId, expiresAt, record)}`;
}

function readCookie(req) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
        const index = part.indexOf('=');
        if (index !== -1 && part.slice(0, index).trim() === COOKIE_NAME) {
            return decodeURIComponent(part.slice(index + 1).trim());
        }
    }
    return '';
}

/* Tokens in the cookie that are still valid: Map<guildId, token>. */
function validTokens(client, req) {
    const tokens = new Map();
    const now = Math.floor(Date.now() / 1000);

    for (const token of readCookie(req).split('|')) {
        const [guildId, expiresAt, signature] = token.split('.');
        if (!guildId || !signature || !(Number(expiresAt) > now)) continue;

        const record = passwordRecord(client, guildId);
        if (!record) continue;

        const expected = Buffer.from(sign(guildId, expiresAt, record), 'hex');
        const actual = Buffer.from(signature, 'hex');
        if (expected.length === actual.length && Crypto.timingSafeEqual(expected, actual)) {
            tokens.set(guildId, token);
        }
    }
    return tokens;
}

function isLoopback(req) {
    const address = req.socket ? req.socket.remoteAddress : null;
    const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
    return local && !req.headers['x-forwarded-for'];
}

/* Who is asking: { all: true } (trusted), or { all: false, guilds: Set } (possibly empty). */
function getAccess(client, req, mode) {
    if (mode !== 'always' && isLoopback(req)) return { all: true, guilds: new Set() };
    return { all: false, guilds: new Set(validTokens(client, req).keys()) };
}

function canSee(access, guildId) {
    return !!access && (access.all || access.guilds.has(`${guildId}`));
}

function hasAnyAccess(access) {
    return !!access && (access.all || access.guilds.size > 0);
}

/* Set-Cookie value that adds guildId to the sessions already in the request's cookie. */
function loginCookie(client, req, guildId) {
    const tokens = validTokens(client, req);
    tokens.set(`${guildId}`, createToken(guildId, passwordRecord(client, guildId)));
    return `${COOKIE_NAME}=${encodeURIComponent([...tokens.values()].join('|'))}; Path=/; HttpOnly; ` +
        `SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
}

function logoutCookie() {
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/* Returns false when this address has failed too often for this guild recently. */
function attemptAllowed(ip, guildId) {
    const now = Date.now();
    if (attempts.size > 5000) {
        for (const [key, entry] of attempts) if (entry.resetAt <= now) attempts.delete(key);
    }

    const entry = attempts.get(`${ip}|${guildId}`);
    return !entry || entry.resetAt <= now || entry.count < MAX_ATTEMPTS;
}

function attemptFailed(ip, guildId) {
    const now = Date.now(), key = `${ip}|${guildId}`;
    const entry = attempts.get(key);
    if (!entry || entry.resetAt <= now) attempts.set(key, { count: 1, resetAt: now + ATTEMPT_WINDOW_MS });
    else entry.count += 1;
}

function attemptSucceeded(ip, guildId) {
    attempts.delete(`${ip}|${guildId}`);
}

module.exports = {
    MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH, MAX_FAILED_ATTEMPTS,
    hashPassword, verifyPassword, passwordRecord, setPassword, clearPassword, registerFailure,
    getAccess, canSee, hasAnyAccess, loginCookie, logoutCookie,
    attemptAllowed, attemptFailed, attemptSucceeded
};
