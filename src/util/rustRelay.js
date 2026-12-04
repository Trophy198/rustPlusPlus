/*
    Copyright (C) 2026 rustplusplus contributors

    Rust+ relay connection.

    Since the 2026-11-05 Rust update ("RustRelay - use Fleck instead of websocket-sharp") game
    servers drop direct ws://<ip>:<app.port> connections. Clients connect through the
    Facepunch relay instead:

        wss://companion-rust.facepunch.com/socket/<relayServerId>?v=<ms>
        subprotocols: ["rustplus.auth.v1", base64url(<Rust+ auth token>)]
        origin:       https://app.playrust.com

    - relayServerId is the "id" field of the in-game pairing notification. It is stored on the
      server entry when pairing and stays the same across wipes.
    - The auth token is the Rust+ (Steam login) token from the credentials app. It is stored per
      steamId in the credentials file and is valid for ~14 days.

    connect() mirrors @liamcottle/rustplus.js connect() (same events and seq callback handling),
    only the address and handshake differ.
*/

const Fs = require('fs');
const Path = require('path');

const InstanceUtils = require('./instanceUtils.js');

/* Resolve ws/protobufjs from the library's own location so versions always match it. */
const LIB_DIR = Path.dirname(require.resolve('@liamcottle/rustplus.js'));
const WebSocket = require(require.resolve('ws', { paths: [LIB_DIR] }));
const protobuf = require(require.resolve('protobufjs', { paths: [LIB_DIR] }));
const PROTO_PATH = Path.join(LIB_DIR, 'rustplus.proto');

const RELAY_HOST = 'companion-rust.facepunch.com';
const RELAY_ORIGIN = 'https://app.playrust.com';
const RELAY_SUBPROTOCOL = 'rustplus.auth.v1';

/*
    Entity ids (smart switches, alarms, storage monitors) are 64-bit on the server, but the library's
    proto still declares them as uint32. Ids above 4294967295 were then truncated when sent, so the
    server answered not_found, and broadcasts for them carried the wrong id. Read them as uint64.
*/
function loadProto() {
    return Fs.promises.readFile(PROTO_PATH, 'utf8').then((source) => {
        source = source.replace(/\buint32(\s+entityId\s*=)/g, 'uint64$1');
        return protobuf.parse(addCameraView(source)).root;
    });
}

/*
    Camera feed as of the December 2026 update. A subscribe request has to carry a version (without
    one the server answers update_app): 1 is the ray feed only, 2 adds a description of what the
    camera sees (AppCameraView: every entity with its prefab, position, building grade, skin, and for
    players what they wear and hold). Trees come in their own message. The ray data itself is
    compressed differently too, see src/web/public/cameraRays.js.

    Each addition is skipped when the library's proto does not look as expected (or already has it).
*/
const CAMERA_PROTO_ADDITIONS = [
    /* Server info: where the map file is and which build of the game it runs. */
    ['message AppInfo {', /message AppInfo \{[^}]*\blevelUrl\b/,
        '\n\toptional bool camerasEnabled = 16;\n\toptional string levelUrl = 17;\n\toptional string mapImageUrl = 18;' +
        '\n\toptional string changeset = 19;\n\toptional string branch = 20;\n\toptional int64 buildDate = 21;'],
    ['message AppCameraSubscribe {', /message AppCameraSubscribe \{[^}]*\bversion\b/,
        '\n\toptional uint32 version = 2;\n\trepeated uint64 knownTreeCells = 3;\n\toptional bool skipRays = 4;'],
    ['message AppCameraInfo {', /message AppCameraInfo \{[^}]*\bversion\b/,
        '\n\toptional uint32 version = 6;'],
    ['message AppBroadcast {', /message AppBroadcast \{[^}]*\bcameraView\b/,
        '\n\toptional AppTreeCells cameraTrees = 11;\n\toptional AppCameraView cameraView = 12;'],
    ['message AppCameraRays {', /message AppCameraRays \{[^}]*\bsampleCount\b/,
        '\n\toptional float timeOfDay = 6;\n\toptional Vector3 cameraPosition = 7;\n\toptional Vector3 cameraRotation = 8;' +
        '\n\toptional Vector3 sampleRotation = 9;\n\toptional int32 sampleCount = 10;\n\toptional float sampleJitter = 11;' +
        '\n\toptional uint32 jitterSeed = 12;\n\toptional double time = 13;']
];

const CAMERA_PROTO_MESSAGES = `
message AppTreeCells {
	optional float cellSize = 1;
	optional int32 gridSize = 2;
	optional float radius = 3;
	repeated Cell cells = 4;

	message Cell {
		optional uint32 index = 1;
		optional uint32 version = 2;
		repeated uint32 prefabIds = 3;
		repeated uint64 netIds = 4;
		optional bytes trees = 5;
		repeated Vector3 sizes = 6;
	}
}

message AppCameraView {
	optional float verticalFov = 1;
	optional Vector3 cameraPosition = 2;
	optional Vector3 cameraRotation = 3;
	optional float hour = 4;
	repeated VisibleEntity visibleEntities = 5;
	repeated uint64 removedEntities = 6;
	optional bool allEntities = 7;
	optional double time = 8;

	message VisibleEntity {
		optional uint64 entityId = 1;
		optional uint32 prefabId = 2;
		optional Vector3 position = 3;
		optional Vector3 rotation = 4;
		optional float scale = 5;
		optional int32 flags = 6;
		optional int32 grade = 7;
		optional uint64 skin = 8;
		optional uint64 modelState = 9;
		optional uint32 color = 10;
		optional string name = 11;
		optional VisiblePlayer player = 12;
		optional Vector3 spin = 13;
		optional Vector3 aim = 14;
		optional float windSpeed = 15;
		optional float windAim = 16;
		optional uint32 model = 17;
		optional float growth = 18;
		optional float fruitScale = 19;
		optional float health = 20;
		optional int32 variant = 21;
		optional VisiblePlayer figure = 22;
		optional int32 figurePose = 23;
		optional int32 coatSeed = 24;
		optional uint64 wallpaperSkin = 25;
		optional uint64 wallpaperSkin2 = 26;
		optional float wallpaperRotation = 27;
		optional float wallpaperRotation2 = 28;
	}

	message VisiblePlayer {
		optional int32 pose = 1;
		repeated int32 wearing = 2;
		optional int32 modelFlags = 3;
		optional int32 mountPose = 4;
		optional float waterLevel = 5;
		repeated uint32 bodyParts = 6;
		optional uint32 skinSet = 7;
		optional float lookPitch = 8;
		optional uint32 gesture = 9;
		optional HeldItem held = 10;
		optional int32 heldAction = 11;
		optional uint32 heldActionCount = 12;
		repeated HeldItem carried = 13;
		repeated uint32 wearingParts = 14;
		optional uint32 mountPrefabId = 15;
	}

	message HeldItem {
		optional uint32 prefabId = 1;
		optional int32 flags = 2;
		repeated HeldAttachment attachments = 3;
		optional bool holstered = 4;
	}

	message HeldAttachment {
		optional uint32 prefabId = 1;
		optional Vector3 position = 2;
		optional Vector3 rotation = 3;
		optional int32 flags = 4;
	}
}
`;

function addCameraView(source) {
    for (const [anchor, present, fields] of CAMERA_PROTO_ADDITIONS) {
        if (!source.includes(anchor) || present.test(source)) continue;
        source = source.replace(anchor, anchor + fields);
    }
    if (!/message AppCameraView\b/.test(source) && /cameraView = 12/.test(source)) source += CAMERA_PROTO_MESSAGES;
    return source;
}

/* A websocket to the relay for one server and player, as RustPlus.connect() opens it. */
function openSocket(relayServerId, authToken) {
    const address = `wss://${RELAY_HOST}/socket/${relayServerId}?v=${Date.now()}`;
    return new WebSocket(address, [RELAY_SUBPROTOCOL, b64url(authToken)], { origin: RELAY_ORIGIN });
}

/* A decoded uint64 is a Long object. The rest of the bot expects a plain number, as before; ids too
   large for one become a decimal string (they are only used as keys and in template strings). */
function plainId(id) {
    if (id === null || typeof id !== 'object' || typeof id.toString !== 'function') return id;
    const str = id.toString();
    return Number.isSafeInteger(Number(str)) ? Number(str) : str;
}

function normaliseMessage(message) {
    const changed = message.broadcast ? message.broadcast.entityChanged : null;
    if (changed && changed.entityId !== undefined) changed.entityId = plainId(changed.entityId);
    return message;
}

function b64url(str) {
    return Buffer.from(str, 'utf8').toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/* Accept the token as pasted from the credentials callback URL (it may still be URL-encoded). */
function normaliseAuthToken(token) {
    if (typeof token !== 'string') return null;
    let normalised = token.trim();
    if (normalised.includes('%')) {
        try { normalised = decodeURIComponent(normalised); } catch (e) { /* keep as is */ }
    }
    return normalised.length > 0 ? normalised : null;
}

/* Token format: base64(json payload).signature, payload = { steamId, version, iss, exp } */
function parseAuthToken(token) {
    try {
        const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64').toString('utf8'));
        return {
            steamId: payload.steamId ? `${payload.steamId}` : null,
            issuedAt: Number(payload.iss) || null,
            expiresAt: Number(payload.exp) || null
        };
    }
    catch (e) {
        return null;
    }
}

/* Relay details for a server/player, or null when the server has no relay id or the player has
   no auth token (caller then falls back to a direct connection). */
function resolve(guildId, serverIp, appPort, steamId) {
    const Client = require('../../index.ts');
    const instance = Client.client.getInstance(guildId);
    if (!instance) return null;

    const serverKey = `${serverIp}-${appPort}`;
    let relayServerId = null;

    const server = instance.serverList ? instance.serverList[serverKey] : null;
    if (server && server.relayServerId) relayServerId = server.relayServerId;

    if (!relayServerId && instance.serverListLite && instance.serverListLite[serverKey]) {
        for (const lite of Object.values(instance.serverListLite[serverKey])) {
            if (lite && lite.relayServerId) {
                relayServerId = lite.relayServerId;
                break;
            }
        }
    }
    if (!relayServerId) return null;

    const credentials = InstanceUtils.readCredentialsFile(guildId);
    const credential = credentials ? credentials[`${steamId}`] : null;
    const authToken = credential ? normaliseAuthToken(credential.rustplus_auth_token) : null;
    if (!authToken) return null;

    const parsed = parseAuthToken(authToken);
    return {
        relayServerId: relayServerId,
        authToken: authToken,
        expiresAt: parsed ? parsed.expiresAt : null
    };
}

function connect(rustplus, relay) {
    loadProto().then((root) => {
        /* make sure existing connection is disconnected before connecting again */
        if (rustplus.websocket) rustplus.disconnect();

        rustplus.AppRequest = root.lookupType('rustplus.AppRequest');
        rustplus.AppMessage = root.lookupType('rustplus.AppMessage');

        rustplus.emit('connecting');

        rustplus.websocket = openSocket(relay.relayServerId, relay.authToken);

        rustplus.websocket.on('open', () => {
            rustplus.emit('connected');
        });

        rustplus.websocket.on('error', (e) => {
            rustplus.emit('error', e);
        });

        rustplus.websocket.on('message', (data, isBinary) => {
            /* The relay may send text frames; only binary frames are protobuf AppMessages. */
            if (!isBinary) return;

            const message = rustplus.AppMessage.decode(data);

            if (message.response && message.response.seq && rustplus.seqCallbacks[message.response.seq]) {
                const callback = rustplus.seqCallbacks[message.response.seq];
                const result = callback(message);
                delete rustplus.seqCallbacks[message.response.seq];
                if (result) return;
            }

            rustplus.emit('message', normaliseMessage(rustplus.AppMessage.decode(data)));
        });

        rustplus.websocket.on('close', () => {
            rustplus.emit('disconnected');
        });
    }).catch((e) => {
        rustplus.emit('error', e);
    });
}

/*
    Since the relay change, pairing notifications may no longer carry ip/port, only the relay
    server id ("id"). ip/port are only used as the server's key in the instance file, so when they
    are missing we reuse the entry already paired with the same relay id, or key it by the relay id.
*/
function pairingAddress(instance, body) {
    if (body.ip && body.port) {
        return { serverIp: `${body.ip}`, appPort: `${body.port}`, serverId: `${body.ip}-${body.port}` };
    }
    if (!body.id) return null;

    for (const [serverId, server] of Object.entries(instance.serverList || {})) {
        if (server && server.serverIp && server.relayServerId === body.id) {
            return { serverIp: server.serverIp, appPort: server.appPort, serverId: serverId };
        }
    }
    for (const [serverId, lites] of Object.entries(instance.serverListLite || {})) {
        for (const lite of Object.values(lites || {})) {
            if (lite && lite.serverIp && lite.relayServerId === body.id) {
                return { serverIp: lite.serverIp, appPort: lite.appPort, serverId: serverId };
            }
        }
    }
    return { serverIp: 'relay', appPort: `${body.id}`, serverId: `relay-${body.id}` };
}

module.exports = {
    resolve, connect, pairingAddress, normaliseAuthToken, parseAuthToken, loadProto, plainId, openSocket
};
