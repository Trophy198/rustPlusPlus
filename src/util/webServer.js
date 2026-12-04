/*
    Copyright (C) 2026 rustplusplus contributors

    Live map Web UI server. Serves a browser page that renders the Rust map with real-time
    team member positions and event markers (cargo ship, patrol helicopter, chinook, crates,
    vending machines, ...). Data is pushed over a WebSocket from the bot's polling loop.

    Optimised for constrained hosts (e.g. Oracle free tier, ~1GB RAM):
      - bare Node http (no Express) to keep the resident footprint minimal
      - map images are streamed, never buffered whole into memory
      - the bot only builds/sends snapshots while a browser is actually connected
    This is additive and read-only; it does not affect existing bot behaviour.
*/

const Http = require('http');
const Fs = require('fs');
const Path = require('path');
const { WebSocketServer } = require('ws');

const Zlib = require('zlib');

const CameraFeed = require('./cameraFeed.js');
const Config = require('../../config');
const getTeamHistoryStorage = require('./getTeamHistoryStorage');
const Scrape = require('./scrape.js');
const WebAuth = require('./webAuth.js');

const AUTH_MODE = Config.web && Config.web.auth === 'always' ? 'always' : 'auto';
const MAX_SAVED_PER_GUILD = 100;
const MAX_SAVED_NAME_LENGTH = 60;

const PUBLIC_DIR = Path.join(__dirname, '..', 'web', 'public');
const MAPS_DIR = Path.join(__dirname, '..', '..', 'maps');

let httpServer = null;
let wss = null;

const VENDOR_TYPES = { '.js': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm' };
let theClient = null;

/* Latest snapshot per guildId, so newly-connected browsers immediately get current state. */
const latestByGuild = new Object();

function start(client, port) {
    if (httpServer) return; /* already started */

    theClient = client;
    httpServer = Http.createServer(handleRequest);
    wss = new WebSocketServer({ server: httpServer });

    wss.on('connection', (ws, req) => {
        ws._camera = null;
        ws._access = WebAuth.getAccess(theClient, req, AUTH_MODE);

        if (!WebAuth.hasAnyAccess(ws._access)) {
            ws.close(4401, 'login required');
            return;
        }

        try {
            ws.send(JSON.stringify({
                type: 'init',
                guilds: Object.values(latestByGuild).filter((d) => WebAuth.canSee(ws._access, d.guildId))
            }));
        }
        catch (e) { /* ignore */ }

        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw); } catch (e) { return; }
            if (msg.type === 'camera:subscribe') {
                if (WebAuth.canSee(ws._access, msg.guildId)) startCamera(ws, msg.guildId, msg.identifier);
            }
            else if (msg.type === 'camera:unsubscribe') stopCamera(ws);
            else if (msg.type === 'camera:input') {
                if (ws._camera) ws._camera.input(msg.b, msg.x, msg.y);
            }
        });

        /* Always release the camera (closes its feed when nobody else watches) when a
           viewer leaves - critical on a constrained host. */
        ws.on('close', () => stopCamera(ws));
    });

    httpServer.on('error', (e) => {
        client.log('WEB', `Web UI server error: ${e && e.message}`, 'error');
    });

    httpServer.listen(port, () => {
        client.log('WEB', `Live map Web UI running at http://localhost:${port}`);
    });
}

function handleRequest(req, res) {
    const url = req.url.split('?')[0];

    if (url === '/login') return handleLogin(req, res);
    if (url === '/logout') {
        res.writeHead(303, { 'Set-Cookie': WebAuth.logoutCookie(), 'Location': '/login' });
        return res.end();
    }

    const access = WebAuth.getAccess(theClient, req, AUTH_MODE);
    if (!WebAuth.hasAnyAccess(access)) {
        if (url.startsWith('/api/') || url.startsWith('/map/')) return sendJson(req, res, 401, { error: 'Login required.' });
        res.writeHead(303, { 'Location': '/login' });
        return res.end();
    }

    if (url === '/' || url === '/index.html') {
        return streamFile(res, Path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }

    /* Clean (marker-less) map image per guild - used as the canvas background. */
    const mapMatch = url.match(/^\/map\/(\d+)$/);
    if (mapMatch) {
        if (!WebAuth.canSee(access, mapMatch[1])) return sendJson(req, res, 403, { error: 'Forbidden.' });
        return streamFile(res, Path.join(MAPS_DIR, `${mapMatch[1]}_map_clean.png`), 'image/png');
    }

    if (url === '/timeline' || url === '/timeline.html') {
        return streamFile(res, Path.join(PUBLIC_DIR, 'timeline.html'), 'text/html; charset=utf-8');
    }

    if (url === '/camera' || url === '/camera.html') {
        return streamFile(res, Path.join(PUBLIC_DIR, 'camera.html'), 'text/html; charset=utf-8');
    }
    if (url === '/cameraRays.js' || url === '/cameraHd.js' || url === '/cameraPlayers.js') {
        return streamFile(res, Path.join(PUBLIC_DIR, url.slice(1)), 'text/javascript; charset=utf-8');
    }
    /* three.js and its loaders, used by the 3D camera view. */
    if (url.startsWith('/vendor/')) {
        const type = VENDOR_TYPES[Path.extname(url)];
        if (!type || !/^\/vendor\/[A-Za-z0-9_\-./]+$/.test(url) || url.includes('..')) { res.writeHead(404); return res.end(); }
        return streamFile(res, Path.join(PUBLIC_DIR, url), type, 'public, max-age=86400');
    }
    if (url === '/api/camera/guilds') return sendJson(req, res, 200, cameraGuilds(access));
    if (url === '/api/camera/world') return sendCameraWorld(req, res, access);

    if (url.startsWith('/api/history/') || url.startsWith('/map/history/')) {
        return handleHistoryRequest(req, res, url, access);
    }

    if (url === '/api/guilds') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(Object.values(latestByGuild).filter((d) => WebAuth.canSee(access, d.guildId)).map((d) => ({
            guildId: d.guildId,
            serverName: d.serverName
        }))));
    }

    res.writeHead(404);
    res.end();
}

/* Team timeline: recorded team member positions (see teamHistoryHandler.js). */
function handleHistoryRequest(req, res, url, access) {
    let storage = null;
    try {
        storage = getTeamHistoryStorage();
    }
    catch (e) {
        return sendJson(req, res, 503, { error: 'Team history is unavailable.' });
    }

    try {
        if (url === '/api/history/wipes') {
            return sendJson(req, res, 200, storage.listWipes().filter((w) => WebAuth.canSee(access, w.guildId)));
        }

        if (url === '/api/history/saved') {
            if (req.method === 'POST') return handleSave(req, res, storage, access);
            return sendJson(req, res, 200, storage.listSaved().filter((saved) => WebAuth.canSee(access, saved.guildId)));
        }

        const savedMatch = url.match(/^\/api\/history\/saved\/(\d+)$/);
        if (savedMatch) {
            const saved = storage.getSaved(Number(savedMatch[1]));
            if (!saved || !WebAuth.canSee(access, saved.guildId)) return sendJson(req, res, 404, { error: 'Not found.' });
            if (req.method !== 'DELETE') return sendJson(req, res, 200, saved);
            storage.deleteSaved(saved.id);
            return sendJson(req, res, 200, { deleted: saved.id });
        }

        const mapMatch = url.match(/^\/map\/history\/(\d+)$/);
        const match = mapMatch || url.match(/^\/api\/history\/wipe\/(\d+)(\/avatars)?$/);
        const wipe = match ? storage.getWipe(Number(match[1])) : null;
        if (!wipe || !WebAuth.canSee(access, wipe.guildId)) return sendJson(req, res, 404, { error: 'Not found.' });

        if (mapMatch) {
            return streamFile(res, storage.mapPath(wipe.id), 'image/png', 'private, max-age=86400');
        }

        if (match[2]) {
            return resolveAvatars(storage, wipe.id).then(
                (avatars) => sendJson(req, res, 200, avatars),
                () => sendJson(req, res, 200, {}));
        }

        return sendJson(req, res, 200, {
            wipe: wipe,
            members: storage.listMembers(wipe.id),
            tracks: storage.loadTracks(wipe.id)
        });
    }
    catch (e) {
        if (theClient) theClient.log('WEB', `history request failed [${url}]: ${errToString(e)}`, 'error');
        return sendJson(req, res, 500, { error: 'Internal error.' });
    }
}

/* Login page (GET) and password check (POST). The link with ?g=<guild id> comes from the /web Discord command. */
function handleLogin(req, res) {
    const query = new URLSearchParams(req.url.split('?')[1] || '');

    if (req.method !== 'POST') {
        return sendLoginPage(res, 200, query.get('g') || '', '');
    }

    let body = '';
    req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
        const form = new URLSearchParams(body);
        const guildId = (form.get('g') || '').trim();
        const ip = req.socket.remoteAddress || 'unknown';

        if (!/^\w{1,32}$/.test(guildId)) return sendLoginPage(res, 400, '', 'Open the link from the /web link command again.');
        if (!WebAuth.attemptAllowed(ip, guildId)) {
            return sendLoginPage(res, 429, guildId, 'Too many attempts. Try again in a few minutes.');
        }

        const record = WebAuth.passwordRecord(theClient, guildId);
        if (!record) {
            WebAuth.attemptFailed(ip, guildId);
            return sendLoginPage(res, 401, guildId, 'No code is set for this server. Set one in Discord with /web password.');
        }
        if (!WebAuth.verifyPassword(form.get('password') || '', record)) {
            WebAuth.attemptFailed(ip, guildId);
            const failure = WebAuth.registerFailure(theClient, guildId);
            if (failure.locked) {
                dropSessions(guildId);
                notifyCodeLocked(guildId, failure.record);
                return sendLoginPage(res, 401, guildId,
                    'Too many wrong codes. The code was locked: set a new one in Discord with /web password.');
            }
            return sendLoginPage(res, 401, guildId, 'Wrong code.');
        }

        WebAuth.attemptSucceeded(ip, guildId);
        const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        res.writeHead(303, { 'Set-Cookie': WebAuth.loginCookie(theClient, req, guildId) + secure, 'Location': '/timeline' });
        res.end();
    });
}

/*
    Tell the Discord server that its code was discarded: a direct message to whoever set it (then
    the credential hoster, then the server owner, when that fails), and a line in the activity channel.
*/
async function notifyCodeLocked(guildId, record) {
    const client = theClient;
    if (!client || !client.users || !client.channels) return;

    const guild = client.guilds && client.guilds.cache ? client.guilds.cache.get(guildId) : null;
    const where = guild ? `"${guild.name}"` : 'your Discord server';
    const text = `The Web UI code for ${where} was locked after ${WebAuth.MAX_FAILED_ATTEMPTS} wrong attempts, ` +
        'and everyone was logged out. Set a new one with `/web password`.';

    client.log('WEB', `Web UI code locked for guild ${guildId} after ${WebAuth.MAX_FAILED_ATTEMPTS} wrong attempts.`, 'warn');

    const recipients = [];
    if (record && record.setBy) recipients.push(record.setBy);
    try {
        const credentials = JSON.parse(Fs.readFileSync(
            Path.join(__dirname, '..', '..', 'credentials', `${guildId}.json`), 'utf8'));
        const hoster = credentials && credentials.hoster ? credentials[credentials.hoster] : null;
        if (hoster && hoster.discord_user_id && !recipients.includes(hoster.discord_user_id)) {
            recipients.push(hoster.discord_user_id);
        }
    }
    catch (e) { /* no credentials file */ }
    if (guild && guild.ownerId && !recipients.includes(guild.ownerId)) recipients.push(guild.ownerId);

    for (const userId of recipients) {
        try {
            const user = await client.users.fetch(userId);
            await user.send(text);
            break;      /* one person is enough: the next one is only a fallback */
        }
        catch (e) { /* direct messages closed or user gone: try the next one */ }
    }

    try {
        const instance = client.getInstance(guildId);
        const channelId = instance && instance.channelId ? instance.channelId.activity : null;
        if (channelId) {
            const channel = await client.channels.fetch(channelId);
            await channel.send({ content: `@everyone ${text}`, allowedMentions: { parse: ['everyone'] } });
        }
    }
    catch (e) { /* channel missing or no permission */ }
}

function escapeHtml(text) {
    return `${text}`.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function sendLoginPage(res, status, guildId, error) {
    const safeGuildId = /^\w{1,32}$/.test(guildId) ? guildId : '';
    const form = safeGuildId ? `
        <form method="post" action="/login">
            <input type="hidden" name="g" value="${safeGuildId}" />
            <input type="password" name="password" placeholder="Code" autofocus required maxlength="128" />
            <button type="submit">Log in</button>
        </form>
        <p class="hint">The code is set in your Discord server with <code>/web password</code>.</p>` : `
        <p class="hint">Run <code>/web link</code> in your Discord server and open the link it gives you.</p>`;

    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>rustplusplus · Log in</title>
<style>
    :root { color-scheme: dark; }
    body { margin: 0; background: #12100e; color: #e6e1d8; font: 14px/1.5 -apple-system, Segoe UI, Roboto, sans-serif;
        min-height: 100vh; display: flex; align-items: center; justify-content: center; }
    main { width: 300px; background: #1b1815; border: 1px solid #2c2823; border-radius: 10px; padding: 22px; }
    h1 { font-size: 16px; margin: 0 0 14px; } h1 b { color: #cd412b; }
    input[type=password], button { width: 100%; box-sizing: border-box; background: #26221d; color: #e6e1d8;
        border: 1px solid #3a352e; border-radius: 6px; padding: 9px 10px; font: inherit; margin-bottom: 10px; }
    button { background: #cd412b; border-color: #cd412b; color: #fff; cursor: pointer; }
    .hint { font-size: 12px; color: #8a8377; margin: 4px 0 0; } .error { color: #ff7a66; font-size: 13px; margin: 0 0 10px; }
    code { background: #26221d; padding: 1px 5px; border-radius: 4px; }
</style></head>
<body><main>
    <h1><b>rustplusplus</b> · Web UI</h1>
    ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}${form}
</main></body></html>`);
}

/* Close the live connections of a guild's password sessions (its password was changed or removed). */
function dropSessions(guildId) {
    if (!wss) return;
    for (const ws of wss.clients) {
        if (ws._access && !ws._access.all && ws._access.guilds.has(`${guildId}`)) ws.close(4401, 'login required');
    }
}

/* Keep a named part of a wipe: POST { wipeId, name, fromTs, toTs } as JSON. */
function handleSave(req, res, storage, access) {
    let body = '';
    req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
        try {
            const input = JSON.parse(body);
            const wipe = storage.getWipe(Number(input.wipeId));
            if (!wipe || !WebAuth.canSee(access, wipe.guildId)) return sendJson(req, res, 404, { error: 'Not found.' });

            const name = `${input.name || ''}`.trim().slice(0, MAX_SAVED_NAME_LENGTH);
            const fromTs = Math.max(wipe.firstTs, Math.floor(Number(input.fromTs)));
            const toTs = Math.min(wipe.lastTs, Math.ceil(Number(input.toTs)));
            if (!name) return sendJson(req, res, 400, { error: 'Give it a name.' });
            if (!(toTs > fromTs)) return sendJson(req, res, 400, { error: 'Nothing to save in that range.' });
            if (storage.countSaved(wipe.guildId) >= MAX_SAVED_PER_GUILD) {
                return sendJson(req, res, 400, { error: `Only ${MAX_SAVED_PER_GUILD} recordings can be saved. Delete one first.` });
            }

            const id = storage.addSaved(wipe.id, name, fromTs, toTs);
            return sendJson(req, res, 200, storage.getSaved(id));
        }
        catch (e) {
            return sendJson(req, res, 400, { error: 'Could not save.' });
        }
    });
}

/* Steam profile pictures for the members of a wipe. Looked up once per steamId, then kept in the database. */
async function resolveAvatars(storage, wipeId) {
    const avatars = {};
    await Promise.all(storage.listMembers(wipeId).map(async (member) => {
        let avatar = member.avatar || storage.findAvatar(member.steamId);
        if (!avatar && /^\d{17}$/.test(member.steamId)) {
            try {
                avatar = await Promise.race([
                    Scrape.scrapeSteamProfilePicture(theClient, member.steamId),
                    new Promise((resolve) => setTimeout(resolve, 6000, null))
                ]);
            }
            catch (e) { avatar = null; }
        }
        if (avatar && avatar !== member.avatar) storage.setAvatar(wipeId, member.steamId, avatar);
        if (avatar) avatars[member.steamId] = avatar;
    }));
    return avatars;
}

function sendJson(req, res, status, body) {
    const json = Buffer.from(JSON.stringify(body));
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

    if (json.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
        headers['Content-Encoding'] = 'gzip';
        return Zlib.gzip(json, (error, zipped) => {
            if (error) { res.writeHead(500); return res.end(); }
            res.writeHead(status, headers);
            res.end(zipped);
        });
    }

    res.writeHead(status, headers);
    res.end(json);
}

/* Stream a file to the response (never buffers the whole file in memory). */
function streamFile(res, filePath, contentType, cacheControl = 'no-cache') {
    const stream = Fs.createReadStream(filePath);
    stream.on('error', () => { res.writeHead(404); res.end(); });
    stream.once('open', () => {
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': cacheControl });
    });
    stream.pipe(res);
}

/* Terrain and map prefabs around a camera that is being watched (binary, see RustMap.patch). */
function sendCameraWorld(req, res, access) {
    const query = new URL(req.url, 'http://localhost').searchParams;
    const guildId = `${query.get('g') || ''}`, identifier = `${query.get('c') || ''}`;
    if (!/^\d+$/.test(guildId) || !WebAuth.canSee(access, guildId)) return sendJson(req, res, 403, { error: 'Forbidden.' });

    CameraFeed.world(guildId, identifier).then((buffer) => {
        const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, max-age=300' };
        if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(200, headers); return res.end(buffer); }
        Zlib.gzip(buffer, { level: 4 }, (error, zipped) => {
            if (error) { res.writeHead(500); return res.end(); }
            headers['Content-Encoding'] = 'gzip';
            res.writeHead(200, headers);
            res.end(zipped);
        });
    }).catch((e) => {
        if (!e || e.message !== 'not_available') theClient.log('CAMERA', `terrain for ${identifier}: ${errToString(e)}`, 'error');
        sendJson(req, res, 404, { error: 'No terrain for this camera.' });
    });
}

/* Guilds the viewer may watch cameras for: the ones with an active server. */
function cameraGuilds(access) {
    const guilds = [];
    if (!theClient || !theClient.guilds) return guilds;

    for (const guild of theClient.guilds.cache.values()) {
        if (!WebAuth.canSee(access, guild.id)) continue;
        const instance = theClient.getInstance(guild.id);
        const server = instance && instance.activeServer && instance.serverList ?
            instance.serverList[instance.activeServer] : null;
        if (!server) continue;
        guilds.push({
            guildId: guild.id,
            name: guild.name,
            serverName: server.title || null,
            accounts: CameraFeed.candidates(theClient, guild.id).length
        });
    }
    return guilds;
}

/* Let a viewer watch a CCTV camera (see cameraFeed.js). The browser draws the picture itself, so
   this costs the bot no rendering; the feed is closed again when its last viewer leaves. */
function startCamera(ws, guildId, identifier) {
    stopCamera(ws); /* one camera per viewer */

    const send = (message) => {
        if (ws.readyState !== 1) return;
        /* A viewer that cannot keep up skips pictures rather than piling them up in memory. */
        if (message.type === 'camera:rays' && ws.bufferedAmount > 512 * 1024) return;
        try { ws.send(JSON.stringify(message)); } catch (e) { /* ignore */ }
    };

    try {
        ws._camera = CameraFeed.watch(theClient, guildId, identifier, send);
    }
    catch (e) {
        ws._camera = null;
        send({ type: 'camera:state', state: 'error', identifier: `${identifier}`.slice(0, 64), error: errToString(e) });
    }
}

function errToString(e) {
    if (!e) return 'unknown error';
    if (e.message) return e.message;
    if (typeof e === 'string') return e;
    try { return JSON.stringify(e); } catch (_) { return String(e); }
}

function stopCamera(ws) {
    const camera = ws._camera;
    ws._camera = null;
    if (camera) camera.stop();
}

/* True only while at least one browser is connected - lets the bot skip snapshot work. */
function hasClients() {
    if (!wss) return false;
    for (const ws of wss.clients) {
        if (ws.readyState === 1 /* OPEN */) return true;
    }
    return false;
}

/* Push a fresh snapshot for a guild to all connected browsers. */
function broadcast(guildId, snapshot) {
    latestByGuild[guildId] = snapshot;
    if (!wss) return;

    const payload = JSON.stringify({ type: 'update', ...snapshot });
    for (const ws of wss.clients) {
        if (ws.readyState === 1 /* OPEN */ && WebAuth.canSee(ws._access, guildId)) {
            try { ws.send(payload); } catch (e) { /* ignore */ }
        }
    }
}

/* Build a snapshot from a RustPlus instance + the raw poll responses. */
function buildSnapshot(rustplus, teamInfo, mapMarkers) {
    const map = rustplus.map;
    const info = rustplus.info;
    if (!map || !info) return null;

    const members = (teamInfo && teamInfo.members) ? teamInfo.members : [];
    const markers = (mapMarkers && mapMarkers.markers) ? mapMarkers.markers : [];
    const serverName = rustplus.serverName ||
        (rustplus.logger && rustplus.logger.serverName) || null;

    return {
        guildId: rustplus.guildId,
        serverName: serverName,
        meta: {
            width: map.width,
            height: map.height,
            oceanMargin: map.oceanMargin,
            mapSize: info.correctedMapSize || info.mapSize
        },
        players: members.map((m) => ({
            steamId: m.steamId.toString(),
            name: m.name,
            x: m.x,
            y: m.y,
            isOnline: m.isOnline,
            isAlive: m.isAlive,
            spawnTime: m.spawnTime,
            deathTime: m.deathTime
        })),
        markers: markers.map((mk) => ({
            id: mk.id,
            type: mk.type,
            x: mk.x,
            y: mk.y,
            steamId: mk.steamId ? mk.steamId.toString() : null,
            name: mk.name || null,
            rotation: mk.rotation
        }))
    };
}

module.exports = { start, broadcast, buildSnapshot, hasClients, dropSessions };
