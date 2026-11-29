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

const getTeamHistoryStorage = require('./getTeamHistoryStorage');
const Scrape = require('./scrape.js');

const PUBLIC_DIR = Path.join(__dirname, '..', 'web', 'public');
const MAPS_DIR = Path.join(__dirname, '..', '..', 'maps');

let httpServer = null;
let wss = null;
let theClient = null;

/* Latest snapshot per guildId, so newly-connected browsers immediately get current state. */
const latestByGuild = new Object();

function start(client, port) {
    if (httpServer) return; /* already started */

    theClient = client;
    httpServer = Http.createServer(handleRequest);
    wss = new WebSocketServer({ server: httpServer });

    wss.on('connection', (ws) => {
        ws._camera = null;

        try {
            ws.send(JSON.stringify({ type: 'init', guilds: Object.values(latestByGuild) }));
        }
        catch (e) { /* ignore */ }

        ws.on('message', (raw) => {
            let msg;
            try { msg = JSON.parse(raw); } catch (e) { return; }
            if (msg.type === 'camera:subscribe') startCamera(ws, msg.guildId, msg.identifier);
            else if (msg.type === 'camera:unsubscribe') stopCamera(ws);
        });

        /* Always release the camera (stops its resubscribe interval + rendering) when a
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

    if (url === '/' || url === '/index.html') {
        return streamFile(res, Path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
    }

    /* Clean (marker-less) map image per guild - used as the canvas background. */
    const mapMatch = url.match(/^\/map\/(\d+)$/);
    if (mapMatch) {
        return streamFile(res, Path.join(MAPS_DIR, `${mapMatch[1]}_map_clean.png`), 'image/png');
    }

    if (url === '/timeline' || url === '/timeline.html') {
        return streamFile(res, Path.join(PUBLIC_DIR, 'timeline.html'), 'text/html; charset=utf-8');
    }

    if (url.startsWith('/api/history/') || url.startsWith('/map/history/')) {
        return handleHistoryRequest(req, res, url);
    }

    if (url === '/api/guilds') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(Object.values(latestByGuild).map((d) => ({
            guildId: d.guildId,
            serverName: d.serverName
        }))));
    }

    res.writeHead(404);
    res.end();
}

/* Team timeline: recorded team member positions (see teamHistoryHandler.js). */
function handleHistoryRequest(req, res, url) {
    let storage = null;
    try {
        storage = getTeamHistoryStorage();
    }
    catch (e) {
        return sendJson(req, res, 503, { error: 'Team history is unavailable.' });
    }

    try {
        if (url === '/api/history/wipes') {
            return sendJson(req, res, 200, storage.listWipes());
        }

        const mapMatch = url.match(/^\/map\/history\/(\d+)$/);
        if (mapMatch) {
            return streamFile(res, storage.mapPath(mapMatch[1]), 'image/png', 'public, max-age=86400');
        }

        const match = url.match(/^\/api\/history\/wipe\/(\d+)(\/avatars)?$/);
        const wipe = match ? storage.getWipe(Number(match[1])) : null;
        if (!wipe) return sendJson(req, res, 404, { error: 'Not found.' });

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

/* Subscribe a viewer to a CCTV camera. The library renders the ray data into PNG frames
   (via jimp) and emits 'render'; we stream each frame to this viewer. On-demand only, so it
   costs nothing until someone actually watches a camera. */
async function startCamera(ws, guildId, identifier) {
    await stopCamera(ws); /* one camera per viewer */

    const rp = theClient && theClient.rustplusInstances && theClient.rustplusInstances[guildId];
    if (!rp || typeof rp.getCamera !== 'function' || !rp.isOperational) {
        try { ws.send(JSON.stringify({ type: 'camera:error', error: 'no active server connection' })); } catch (e) { /**/ }
        return;
    }

    try {
        const cam = rp.getCamera(identifier);
        const onRender = (png) => {
            if (ws.readyState !== 1) return;
            try { ws.send(JSON.stringify({ type: 'camera:frame', identifier, data: png.toString('base64') })); }
            catch (e) { /* ignore */ }
        };
        cam.on('render', onRender);
        ws._camera = cam;
        await cam.subscribe();
        try { ws.send(JSON.stringify({ type: 'camera:subscribed', identifier })); } catch (e) { /**/ }
    }
    catch (e) {
        ws._camera = null;
        const errMsg = errToString(e);
        if (theClient) theClient.log('WEB', `camera subscribe failed [${identifier}]: ${errMsg}`, 'error');
        try { ws.send(JSON.stringify({ type: 'camera:error', error: errMsg })); } catch (_e) { /**/ }
    }
}

function errToString(e) {
    if (!e) return 'unknown error';
    if (e.message) return e.message;
    if (typeof e === 'string') return e;
    try { return JSON.stringify(e); } catch (_) { return String(e); }
}

async function stopCamera(ws) {
    const cam = ws._camera;
    ws._camera = null;
    if (cam) {
        try { await cam.unsubscribe(); } catch (e) { /* ignore */ }
        try { cam.removeAllListeners('render'); } catch (e) { /* ignore */ }
    }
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
        if (ws.readyState === 1 /* OPEN */) {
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

module.exports = { start, broadcast, buildSnapshot, hasClients };
