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

/*
    Live camera feeds for the Web UI.

    A feed is one CCTV camera (or drone, or turret) of a guild's active server, watched through a
    connection of its own to the Rust+ relay, so the bot's main connection is left alone. The server
    refuses cameras to a player who is in the game (player_online), so the feed tries every account
    the guild has credentials and a pairing for until one is accepted. An account that already
    watches another camera can be used again: the server counts cameras per connection.

    Viewers of the same camera share a feed. It is closed when the last one leaves.

    What a viewer receives (plain objects, sent as JSON by the web server):
        { type: 'camera:state', state: 'connecting' | 'live' | 'error', ... }
        { type: 'camera:info',  width, height, farPlane, version }
        { type: 'camera:rays',  o: sampleOffset, n: sampleCount, d: base64 ray data }
        { type: 'camera:view',  fov, position, rotation, hour, all, entities: [...], removed: [...] }
        { type: 'camera:world', map: whether the terrain can be had (see world()), buildDate }
        { type: 'camera:trees', cellSize, gridSize, radius, cells: [{ i: index, p: prefab ids, d: base64 }] }

    Trees are not entities: the map is divided into square cells and the server sends, per cell,
    the trees standing in it, nine bytes each (which of the cell's prefabs, x and z within the
    cell, height, rotation, size). It sends a cell again only when its version changes, as long
    as the subscription says which versions are known.

    Cameras that can turn (PTZ cameras, drones, turrets) are steered with input(): the same
    buttons and mouse movement the Rust+ app sends. Everyone watching a camera shares its view.
*/

const InstanceUtils = require('./instanceUtils.js');
const RustAssets = require('./rustAssets.js');
const RustMap = require('./rustMap.js');
const RustRelay = require('./rustRelay.js');

const CAMERA_VERSION = 2;
const RESUBSCRIBE_MS = 10000;       /* the server drops a subscription after about 30 seconds */
const REQUEST_TIMEOUT_MS = 10000;
const RETRY_MS = 15000;
const MAX_FEEDS_PER_GUILD = 2;
const MAX_FEEDS = 6;
const MAX_IDENTIFIER_LENGTH = 64;
const INPUT_INTERVAL_MS = 90;       /* the Rust+ app sends input ten times a second */
const MAX_MOUSE_DELTA = 6;          /* one unit turns a camera about four degrees */

/* AppCameraInput buttons a viewer may press. */
const BUTTONS = { FORWARD: 2, BACKWARD: 4, LEFT: 8, RIGHT: 16, JUMP: 32, DUCK: 64, SPRINT: 128, FIRE_PRIMARY: 1024 };
const ALLOWED_BUTTONS = Object.values(BUTTONS).reduce((all, button) => all | button, 0);

/* Answers that say this account cannot watch right now, while another one might. */
const TRY_NEXT_ACCOUNT = new Set(['player_online', 'no_player', 'access_denied', 'no_team']);

const feeds = new Map();    /* `${guildId}|${identifier}` -> Feed */
let protoPromise = null;

function loadProto() {
    if (!protoPromise) {
        protoPromise = RustRelay.loadProto().catch((e) => { protoPromise = null; throw e; });
    }
    return protoPromise;
}

/* Accounts that could watch a camera on the guild's active server. */
function candidates(client, guildId) {
    const instance = client.getInstance(guildId);
    if (!instance || !instance.activeServer) return [];

    const serverId = instance.activeServer;
    const server = instance.serverList ? instance.serverList[serverId] : null;
    if (!server) return [];

    const credentials = InstanceUtils.readCredentialsFile(guildId) || {};
    const lites = (instance.serverListLite && instance.serverListLite[serverId]) || {};

    const pairings = new Map();
    if (server.steamId && server.playerToken) {
        pairings.set(`${server.steamId}`, { playerToken: server.playerToken, relayServerId: server.relayServerId });
    }
    for (const [steamId, lite] of Object.entries(lites)) {
        if (!lite || !lite.playerToken || pairings.has(`${steamId}`)) continue;
        pairings.set(`${steamId}`, { playerToken: lite.playerToken, relayServerId: lite.relayServerId || server.relayServerId });
    }

    const accounts = [];
    for (const [steamId, pairing] of pairings) {
        const credential = credentials[steamId];
        const authToken = credential ? RustRelay.normaliseAuthToken(credential.rustplus_auth_token) : null;
        if (!authToken || !pairing.relayServerId) continue;
        accounts.push({ steamId: steamId, playerToken: Number(pairing.playerToken), relayServerId: pairing.relayServerId, authToken: authToken });
    }
    return accounts;
}

function round(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round((Number(value) || 0) * factor) / factor;
}

function vector(v) {
    return v ? [round(v.x), round(v.y), round(v.z)] : [0, 0, 0];
}

class Feed {
    constructor(client, guildId, identifier) {
        this.client = client;
        this.guildId = `${guildId}`;
        this.identifier = identifier;
        this.key = `${this.guildId}|${identifier}`;

        this.viewers = new Set();
        this.socket = null;
        this.account = null;
        this.info = null;
        this.state = { type: 'camera:state', state: 'connecting', identifier: identifier };
        this.entities = new Map();      /* entity id -> entity as sent to viewers */
        this.lastView = null;           /* camera pose of the last view message */
        this.seq = 0;
        this.pending = new Map();
        this.resubscribeTimer = null;
        this.retryTimer = null;
        this.closed = false;
        this.generation = 0;
        this.request = null;            /* sends a request on the live connection */
        this.lastInputAt = 0;
        this.steer = { x: 0, y: 0, buttons: 0, held: 0, timer: null };
        this.treeCells = new Map();     /* cell index -> { i, v, p, d } as sent to viewers */
        this.treeGrid = null;
        this.world = null;              /* 'camera:world' message, once the server's info is known */
        this.levelUrl = null;
    }

    /*
        Steer the camera. Movement from every viewer is added up and sent at most once per
        INPUT_INTERVAL_MS, so nothing is lost when messages arrive in a burst. A pressed button is
        always followed by a release, even if the viewer goes away in between.
        Returns false when the camera cannot be steered right now.
    */
    input(buttons, x, y) {
        if (!this.request || !this.info || this.state.state !== 'live') return false;
        if (!(this.info.controlFlags > 0)) return false;

        const steer = this.steer;
        steer.x += Number(x) || 0;
        steer.y += Number(y) || 0;
        steer.buttons |= (Number(buttons) | 0) & ALLOWED_BUTTONS;
        this.scheduleInput();
        return true;
    }

    scheduleInput() {
        const steer = this.steer;
        if (steer.timer) return;
        const wait = Math.max(0, this.lastInputAt + INPUT_INTERVAL_MS - Date.now());
        steer.timer = setTimeout(() => { steer.timer = null; this.flushInput(); }, wait);
    }

    flushInput() {
        const steer = this.steer;
        if (!this.request) { steer.x = 0; steer.y = 0; steer.buttons = 0; steer.held = 0; return; }

        const clamp = (value) => Math.max(-MAX_MOUSE_DELTA, Math.min(MAX_MOUSE_DELTA, value));
        const x = clamp(steer.x), y = clamp(steer.y), buttons = steer.buttons;
        steer.x = 0; steer.y = 0; steer.buttons = 0;
        if (x === 0 && y === 0 && buttons === 0 && steer.held === 0) return;

        this.lastInputAt = Date.now();
        steer.held = buttons;
        this.request({ cameraInput: { buttons: buttons, mouseDelta: { x: x, y: y } } });
        if (buttons !== 0) this.scheduleInput();    /* the release */
    }

    send(message) {
        for (const viewer of this.viewers) {
            try { viewer(message); } catch (e) { /* a broken viewer must not stop the feed */ }
        }
    }

    setState(state, extra = {}) {
        this.state = { type: 'camera:state', state: state, identifier: this.identifier, ...extra };
        this.send(this.state);
    }

    /* Bring a viewer that joins a running feed up to date. */
    greet(viewer) {
        try {
            viewer(this.state);
            if (this.info) viewer(this.info);
            if (this.world) viewer(this.world);
            if (this.treeGrid && this.treeCells.size > 0) viewer({ type: 'camera:trees', ...this.treeGrid, cells: [...this.treeCells.values()] });
            if (this.lastView) {
                viewer({ ...this.lastView, all: true, entities: [...this.entities.values()], removed: [] });
            }
        }
        catch (e) { /* ignore */ }
    }

    log(text, level = 'info') {
        try { this.client.log('WEB', `camera [${this.identifier}] guild ${this.guildId}: ${text}`, level); }
        catch (e) { /* ignore */ }
    }

    async start() {
        const generation = ++this.generation;
        this.closeSocket();
        this.setState('connecting');

        let proto;
        try { proto = await loadProto(); }
        catch (e) { return this.fail('proto', {}, generation); }
        if (this.closed || generation !== this.generation) return;

        /* One account can watch several cameras at once, each over a connection of its own. */
        const accounts = candidates(this.client, this.guildId);
        if (accounts.length === 0) return this.fail('no_account', {}, generation);

        const refused = [];
        for (const account of accounts) {
            const result = await this.tryAccount(proto, account, generation);
            if (this.closed || generation !== this.generation) return;
            if (result.ok) return;

            refused.push({ account: account.steamId.slice(-4), error: result.error });
            if (!TRY_NEXT_ACCOUNT.has(result.error) && result.error !== 'relay' && result.error !== 'timeout') {
                return this.fail(result.error, { refused: refused }, generation);
            }
        }

        /* Every account was turned away; the usual reason is that all of them are in the game. */
        const errors = new Set(refused.map((r) => r.error));
        this.fail(errors.size === 1 ? [...errors][0] : 'no_account_accepted', { refused: refused }, generation);
    }

    fail(error, extra, generation) {
        if (this.closed || generation !== this.generation) return;
        this.closeSocket();
        this.account = null;
        this.setState('error', { error: error, ...extra });

        /* Someone may leave the game, or the camera may get power: look again while people watch. */
        const permanent = error === 'update_app' || error === 'proto' || error === 'no_account';
        if (!permanent && this.viewers.size > 0) {
            clearTimeout(this.retryTimer);
            this.retryTimer = setTimeout(() => { if (!this.closed && this.viewers.size > 0) this.start(); }, RETRY_MS);
        }
    }

    tryAccount(proto, account, generation) {
        const AppRequest = proto.lookupType('rustplus.AppRequest');
        const AppMessage = proto.lookupType('rustplus.AppMessage');

        return new Promise((resolve) => {
            let settled = false;
            const settle = (result) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (!result.ok) { try { socket.terminate(); } catch (e) { /* ignore */ } }
                resolve(result);
            };

            let socket;
            try { socket = RustRelay.openSocket(account.relayServerId, account.authToken); }
            catch (e) { return resolve({ ok: false, error: 'relay' }); }

            const timeout = setTimeout(() => settle({ ok: false, error: 'timeout' }), REQUEST_TIMEOUT_MS);
            const request = (payload) => new Promise((done) => {
                const seq = ++this.seq;
                const timer = setTimeout(() => { this.pending.delete(seq); done({ error: { error: 'timeout' } }); }, REQUEST_TIMEOUT_MS);
                this.pending.set(seq, (response) => { clearTimeout(timer); done(response); });
                try {
                    socket.send(AppRequest.encode(AppRequest.fromObject({
                        seq: seq, playerId: account.steamId, playerToken: account.playerToken, ...payload
                    })).finish());
                }
                catch (e) { this.pending.delete(seq); clearTimeout(timer); done({ error: { error: 'relay' } }); }
            });
            /* A known cell is named by its index (high 32 bits) and version (low 32 bits). */
            const subscribe = () => request({ cameraSubscribe: {
                cameraId: this.identifier, version: CAMERA_VERSION,
                knownTreeCells: [...this.treeCells.values()].map((cell) => cell.i * 4294967296 + cell.v)
            } });

            socket.on('unexpected-response', (req, res) => {
                settle({ ok: false, error: res && res.statusCode === 403 ? 'token_expired' : 'relay' });
            });
            socket.on('error', () => settle({ ok: false, error: 'relay' }));

            socket.on('open', async () => {
                const response = await subscribe();
                if (this.closed || generation !== this.generation) return settle({ ok: false, error: 'cancelled' });
                if (response.error) return settle({ ok: false, error: `${response.error.error || 'unknown'}` });

                this.socket = socket;
                this.account = account;
                this.request = request;
                this.entities.clear();
                this.lastView = null;

                const info = response.cameraSubscribeInfo || {};
                this.info = {
                    type: 'camera:info', identifier: this.identifier,
                    width: info.width || 0, height: info.height || 0, farPlane: info.farPlane || 0,
                    version: info.version || 0, controlFlags: info.controlFlags || 0
                };
                this.send(this.info);
                this.setState('live', { account: account.steamId.slice(-4), version: this.info.version });
                this.log(`live (account ...${account.steamId.slice(-4)}, version ${this.info.version})`);

                this.resubscribeTimer = setInterval(async () => {
                    if (this.socket !== socket) return;
                    const again = await subscribe();
                    if (this.socket !== socket || !again.error) return;
                    /* e.g. the account just joined the game: look for another one. */
                    this.log(`resubscribe refused: ${again.error.error}`);
                    this.start();
                }, RESUBSCRIBE_MS);

                /* For the 3D view: which map the server runs and which build of the game. */
                request({ getInfo: {} }).then((answer) => {
                    if (this.socket !== socket || !answer || !answer.info) return;
                    this.world = {
                        type: 'camera:world', identifier: this.identifier,
                        map: RustMap.acceptable(answer.info.levelUrl), buildDate: Number(`${answer.info.buildDate || 0}`) || 0
                    };
                    this.levelUrl = this.world.map ? answer.info.levelUrl : null;
                    this.send(this.world);
                });

                settle({ ok: true });
            });

            socket.on('message', (data, isBinary) => {
                if (!isBinary) return;
                let message;
                try { message = AppMessage.decode(data); } catch (e) { return; }

                if (message.response && this.pending.has(message.response.seq)) {
                    const callback = this.pending.get(message.response.seq);
                    this.pending.delete(message.response.seq);
                    return callback(message.response);
                }
                if (this.socket !== socket || !message.broadcast) return;
                if (message.broadcast.cameraRays) this.onRays(message.broadcast.cameraRays);
                if (message.broadcast.cameraView) this.onView(message.broadcast.cameraView);
                if (message.broadcast.cameraTrees) this.onTrees(message.broadcast.cameraTrees);
            });

            socket.on('close', () => {
                settle({ ok: false, error: 'relay' });
                if (this.socket !== socket || this.closed) return;
                this.socket = null;
                this.request = null;
                this.fail('relay', {}, this.generation);
            });
        });
    }

    onRays(rays) {
        if (this.viewers.size === 0 || !rays.rayData || !(rays.sampleCount > 0)) return;
        this.send({
            type: 'camera:rays',
            o: rays.sampleOffset || 0,
            n: rays.sampleCount,
            d: Buffer.from(rays.rayData).toString('base64')
        });
    }

    onTrees(trees) {
        this.treeGrid = { cellSize: trees.cellSize || 0, gridSize: trees.gridSize || 0, radius: trees.radius || 0 };
        if (!(this.treeGrid.cellSize > 0) || !(this.treeGrid.gridSize > 0)) return;

        const fresh = [];
        for (const cell of trees.cells || []) {
            const out = {
                i: cell.index || 0, v: cell.version || 0, p: (cell.prefabIds || []).map(Number),
                d: Buffer.from(cell.trees || []).toString('base64')
            };
            this.treeCells.set(out.i, out);
            fresh.push(out);
        }

        /* Cells the camera has left behind (a drone flies) are of no use any more. */
        if (this.lastView) {
            const { cellSize, gridSize, radius } = this.treeGrid, half = gridSize * cellSize / 2;
            const [x, , z] = this.lastView.position;
            for (const index of [...this.treeCells.keys()]) {
                const cx = (index % gridSize + 0.5) * cellSize - half, cz = (Math.floor(index / gridSize) + 0.5) * cellSize - half;
                if (Math.hypot(cx - x, cz - z) > 1.5 * radius + cellSize) this.treeCells.delete(index);
            }
        }
        if (fresh.length > 0) this.send({ type: 'camera:trees', ...this.treeGrid, cells: fresh });
    }

    onView(view) {
        const added = [];
        const unknown = new Set();

        for (const entity of view.visibleEntities || []) {
            const id = `${entity.entityId}`;
            const out = { id: id, prefab: entity.prefabId || 0, p: vector(entity.position) };

            if (entity.name) out.name = entity.name;
            if (entity.grade !== undefined && entity.grade !== null) out.grade = entity.grade;
            if (entity.health !== undefined && entity.health !== null) out.health = round(entity.health);

            /* What the 3D view needs to place the model: rotation in degrees (Unity order), size,
               building skin and which optional parts are shown. */
            if (entity.rotation) out.r = vector(entity.rotation);
            if (entity.scale && Math.abs(entity.scale - 1) > 0.001) out.s = round(entity.scale, 3);
            if (entity.skin && `${entity.skin}` !== '0') out.skin = `${entity.skin}`;
            if (entity.modelState && `${entity.modelState}` !== '0') out.ms = `${entity.modelState}`;
            if (entity.flags) out.flags = entity.flags;
            if (entity.color) out.color = entity.color;

            if (entity.player) {
                out.player = { pose: entity.player.pose || 0 };
                if (entity.player.skinSet) out.player.skinSet = entity.player.skinSet;
                /* For the player's model in the 3D view: body parts, what the body is doing
                   (bits: 1 ducked, 32 on a ladder, 128 aiming, 1024 relaxed, 4096 crawling),
                   the kind of seat, how deep in water, how far the head is tilted. */
                if ((entity.player.bodyParts || []).length > 0) out.player.parts = entity.player.bodyParts.map((part) => Number(part));
                if (entity.player.modelFlags) out.player.flags = entity.player.modelFlags;
                if (entity.player.mountPose) out.player.mount = entity.player.mountPose;
                if (entity.player.waterLevel) out.player.water = round(entity.player.waterLevel, 2);
                if (entity.player.lookPitch) out.player.look = round(entity.player.lookPitch, 1);
                if ((entity.player.wearing || []).length > 0) out.player.items = entity.player.wearing.map((itemId) => Number(itemId));
                const wearing = (entity.player.wearing || []).map((itemId) => this.itemName(itemId)).filter(Boolean);
                if (wearing.length > 0) out.player.wearing = wearing;
                if (entity.player.held && entity.player.held.prefabId) {
                    out.player.heldPrefab = entity.player.held.prefabId;
                    out.player.holstered = !!entity.player.held.holstered;
                    unknown.add(entity.player.held.prefabId);
                }
            }

            this.describe(out);
            if (!out.kind && out.prefab) unknown.add(out.prefab);

            this.entities.set(id, out);
            added.push(out);
        }

        const removed = (view.removedEntities || []).map((id) => `${id}`);
        for (const id of removed) this.entities.delete(id);

        if (view.allEntities) {
            const seen = new Set(added.map((e) => e.id));
            for (const id of [...this.entities.keys()]) if (!seen.has(id)) this.entities.delete(id);
        }

        this.lastView = {
            type: 'camera:view',
            fov: round(view.verticalFov), position: vector(view.cameraPosition),
            rotation: view.cameraRotation ? [round(view.cameraRotation.x, 4), round(view.cameraRotation.y, 4), round(view.cameraRotation.z, 4)] : [0, 0, 0],
            hour: round(view.hour)
        };
        this.send({ ...this.lastView, all: !!view.allEntities, entities: added, removed: removed });

        if (unknown.size > 0) this.resolveNames(unknown);
    }

    itemName(itemId) {
        try {
            const items = this.client.items;
            return items && items.itemExist(`${itemId}`) ? items.getName(`${itemId}`) : null;
        }
        catch (e) { return null; }
    }

    /* Fill in what is known about an entity's prefab (and what a player holds) without waiting. */
    describe(entity) {
        const prefab = entity.prefab ? RustAssets.peek(entity.prefab) : null;
        if (prefab) { entity.kind = prefab.name; entity.category = prefab.category; }

        if (entity.player && entity.player.heldPrefab && !entity.player.held) {
            const held = RustAssets.peek(entity.player.heldPrefab);
            const itemId = RustAssets.itemForPrefab(entity.player.heldPrefab);
            const name = (itemId && this.itemName(itemId)) || (held ? held.name : null);
            if (name) entity.player.held = name;
        }
        return entity;
    }

    resolveNames(prefabIds) {
        RustAssets.lookup(prefabIds).then(() => {
            if (this.closed) return;
            const updated = [];
            for (const entity of this.entities.values()) {
                const before = `${entity.kind}|${entity.player ? entity.player.held : ''}`;
                this.describe(entity);
                if (before !== `${entity.kind}|${entity.player ? entity.player.held : ''}`) updated.push(entity);
            }
            if (updated.length > 0 && this.lastView) {
                this.send({ ...this.lastView, all: false, entities: updated, removed: [] });
            }
        }).catch(() => { /* names are optional */ });
    }

    closeSocket() {
        clearInterval(this.resubscribeTimer);
        clearTimeout(this.retryTimer);
        this.resubscribeTimer = null;
        this.retryTimer = null;
        for (const callback of this.pending.values()) callback({ error: { error: 'cancelled' } });
        this.pending.clear();

        clearTimeout(this.steer.timer);
        this.steer = { x: 0, y: 0, buttons: 0, held: 0, timer: null };

        const socket = this.socket;
        this.socket = null;
        this.request = null;
        if (socket) {
            try { socket.removeAllListeners('close'); socket.on('error', () => { /* ignore */ }); socket.close(); }
            catch (e) { /* ignore */ }
        }
    }

    close() {
        this.closed = true;
        this.generation++;
        this.closeSocket();
        this.viewers.clear();
        feeds.delete(this.key);
    }
}

/*
    Watch a camera. `viewer` is called with every message; returns { stop() }.
    Throws an Error whose message is a short code when the feed cannot be opened at all.
*/
function watch(client, guildId, identifier, viewer) {
    identifier = typeof identifier === 'string' ? identifier.trim() : '';
    if (identifier.length === 0 || identifier.length > MAX_IDENTIFIER_LENGTH) throw new Error('bad_identifier');

    const key = `${guildId}|${identifier}`;
    let feed = feeds.get(key);
    if (!feed) {
        if (feeds.size >= MAX_FEEDS) throw new Error('too_many_feeds');
        if ([...feeds.values()].filter((f) => f.guildId === `${guildId}`).length >= MAX_FEEDS_PER_GUILD) {
            throw new Error('too_many_feeds');
        }
        feed = new Feed(client, guildId, identifier);
        feeds.set(key, feed);
        feed.viewers.add(viewer);
        feed.greet(viewer);
        feed.start();
    }
    else {
        feed.viewers.add(viewer);
        feed.greet(viewer);
        /* A feed waiting to retry starts right away for a new viewer. */
        if (feed.state.state === 'error') feed.start();
    }

    let stopped = false;
    return {
        input(buttons, x, y) {
            return !stopped && feed.input(buttons, x, y);
        },
        stop() {
            if (stopped) return;
            stopped = true;
            feed.viewers.delete(viewer);
            if (feed.viewers.size === 0) feed.close();
        }
    };
}

/* Close every feed of a guild (its server changed, or its web access was revoked). */
function closeGuild(guildId) {
    for (const feed of [...feeds.values()]) if (feed.guildId === `${guildId}`) feed.close();
}

function count() {
    return feeds.size;
}

/*
    The terrain and map prefabs around a camera that is being watched, as RustMap.patch() packs
    them. The position is the camera's own: a viewer cannot ask for another part of the map.
*/
async function world(guildId, identifier) {
    const feed = feeds.get(`${guildId}|${identifier}`);
    if (!feed || !feed.levelUrl || !feed.lastView) throw new Error('not_available');
    const map = await RustMap.open(feed.levelUrl);
    const [x, , z] = feed.lastView.position;
    return map.patch(x, z);
}

module.exports = { watch, closeGuild, count, candidates, world, Feed };
