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

const Config = require('../../config');
const getTeamHistoryStorage = require('../util/getTeamHistoryStorage');

const Fs = require('fs');
const Path = require('path');

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 5;
const HEARTBEAT_SECONDS = 5 * 60;   /* Online members get a point at least this often, even when standing still */
const GAP_SECONDS = 2 * 60;         /* No poll for this long: the bot was not watching, start new track segments */
const TOUCH_SECONDS = 60;
const MIN_SPARE_TOKENS = 8;         /* Skip a position poll rather than slow down commands when requests run low */

/* `${guildId}|${serverId}` -> { wipeTime, wipeId, lastPollTs, lastTouchTs, mapSaved, members, names } */
const sessions = new Map();

let lastPruneMs = 0;
let consecutiveFailures = 0;
let disabled = false;

function anchorOf(steamId, last) {
    return { ts: last.seenTs, steamId: steamId, x: last.x, y: last.y, alive: last.alive, online: last.online };
}

/*
    Decide which points to store for one poll. A point is stored when a member
    - is seen for the first time (flagged brk: nothing is known about the time before it),
    - changes alive/online state,
    - moves at least minDistance while alive and online,
    - is online and has not had a point for HEARTBEAT_SECONDS.

    Because standing still stores nothing, the last stored point can be older than the previous poll.
    Before storing a change we therefore repeat the old position at the previous poll time (the
    "anchor"), so a replay shows the member waiting there instead of drifting slowly.

    When polling stopped for a while (lost connection) every track is closed with its anchor and
    members start over as first sightings, so a replay does not connect points across the outage.

    Mutates session. Exported for tests.
*/
function collect(session, members, ts, minDistance) {
    const points = [];
    const renamed = [];
    const present = new Set();

    if (session.lastPollTs !== undefined && ts - session.lastPollTs > GAP_SECONDS) {
        for (const [steamId, last] of session.members) {
            if (last.seenTs > last.ts) points.push(anchorOf(steamId, last));
        }
        session.members.clear();
    }
    session.lastPollTs = ts;

    for (const member of members) {
        const steamId = member.steamId.toString();
        present.add(steamId);

        const current = { x: member.x, y: member.y, alive: !!member.isAlive, online: !!member.isOnline };
        const last = session.members.get(steamId);

        if (session.names.get(steamId) !== member.name) {
            session.names.set(steamId, member.name);
            renamed.push({ steamId: steamId, name: member.name });
        }

        if (last === undefined) {
            points.push({ ts: ts, steamId: steamId, ...current, brk: true });
            session.members.set(steamId, { ...current, ts: ts, seenTs: ts });
            continue;
        }

        const stateChanged = last.alive !== current.alive || last.online !== current.online;
        const moved = current.alive && current.online &&
            Math.hypot(current.x - last.x, current.y - last.y) >= minDistance;

        if (stateChanged || moved) {
            if (last.seenTs > last.ts) points.push(anchorOf(steamId, last));
            points.push({ ts: ts, steamId: steamId, ...current });
            session.members.set(steamId, { ...current, ts: ts, seenTs: ts });
        }
        else if (current.online && ts - last.ts >= HEARTBEAT_SECONDS) {
            points.push({ ts: ts, steamId: steamId, x: last.x, y: last.y, alive: last.alive, online: last.online });
            last.ts = ts;
            last.seenTs = ts;
        }
        else {
            last.seenTs = ts;
        }
    }

    /* Members that left the team: close their track with an offline point. */
    for (const [steamId, last] of session.members) {
        if (present.has(steamId)) continue;

        if (last.online) {
            if (last.seenTs > last.ts) points.push(anchorOf(steamId, last));
            points.push({ ts: ts, steamId: steamId, x: last.x, y: last.y, alive: last.alive, online: false });
        }
        session.members.delete(steamId);
    }

    return { points: points, renamed: renamed };
}

/* Named places of the map: [{ name, x, y }]. Train tunnel entrances are left out, there are too many. */
function monumentLabels(map) {
    const labels = [];
    for (const monument of map.monuments || []) {
        const token = `${monument.token}`;
        if (token === 'DungeonBase' || token.startsWith('train_tunnel')) continue;

        const info = map.monumentInfo ? map.monumentInfo[token] : null;
        const name = info && info.clean ? info.clean : token.replace(/_display_name$/, '').replace(/_/g, ' ');
        labels.push({ name: name, x: Math.round(monument.x), y: Math.round(monument.y) });
    }
    return labels;
}

/* Copy the clean map of this wipe once, so old wipes can still be replayed on the right map. */
function saveMapOnce(storage, session, rustplus, mapSize) {
    if (session.mapSaved || !rustplus.map) return;

    const image = Path.join(__dirname, '..', '..', 'maps', `${rustplus.guildId}_map_clean.png`);
    if (!Fs.existsSync(image)) return;

    storage.saveMap(session.wipeId, image, rustplus.map.width, rustplus.map.height, rustplus.map.oceanMargin,
        mapSize, monumentLabels(rustplus.map));
    session.mapSaved = true;
}

function record(rustplus, info, teamInfo) {
    if (disabled || !Config.general.teamHistoryEnabled) return;
    if (!info || !teamInfo || !Array.isArray(teamInfo.members)) return;

    try {
        const storage = getTeamHistoryStorage();
        const ts = Math.floor(Date.now() / 1000);
        const wipeTime = Number(info.wipeTime) || 0;
        const mapSize = (rustplus.info && rustplus.info.correctedMapSize) || info.mapSize;
        const key = `${rustplus.guildId}|${rustplus.serverId}`;

        let session = sessions.get(key);
        if (session === undefined || session.wipeTime !== wipeTime) {
            const wipeId = storage.ensureWipe(rustplus.guildId, rustplus.serverId, wipeTime, info.name, mapSize, ts);
            session = {
                wipeTime: wipeTime,
                wipeId: wipeId,
                lastTouchTs: ts,
                mapSaved: storage.hasMapDetails(wipeId),
                members: new Map(),
                names: new Map(storage.listMembers(wipeId).map((member) => [member.steamId, member.name]))
            };
            sessions.set(key, session);
        }

        saveMapOnce(storage, session, rustplus, mapSize);

        const { points, renamed } = collect(session, teamInfo.members, ts, Config.general.teamHistoryMinDistance);
        if (points.length > 0 || renamed.length > 0) {
            storage.write(session.wipeId, ts, points, renamed);
            session.lastTouchTs = ts;
        }
        else if (ts - session.lastTouchTs >= TOUCH_SECONDS) {
            storage.touch(session.wipeId, ts);
            session.lastTouchTs = ts;
        }

        const retentionDays = Config.general.teamHistoryRetentionDays;
        if (retentionDays > 0 && Date.now() - lastPruneMs > PRUNE_INTERVAL_MS) {
            lastPruneMs = Date.now();
            storage.prune(ts - retentionDays * 24 * 60 * 60);
        }

        consecutiveFailures = 0;
    }
    catch (e) {
        /* History is a nice-to-have: never let it break polling. */
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) disabled = true;
        rustplus.log('WARNING', `Team history not recorded: ${e.message}` +
            (disabled ? ' Disabled until restart.' : ''), 'warn');
    }
}

/*
    Position-only polling between the main polls (which also record), for smoother tracks. One
    getTeamInfo request per interval; skipped while the previous one is still running, while the
    connection is not ready, or when the request budget is low.
*/
async function pollPositions(rustplus) {
    if (rustplus.teamHistoryBusy || !rustplus.isOperational || !rustplus.info) return;
    if (rustplus.tokens < MIN_SPARE_TOKENS) return;

    rustplus.teamHistoryBusy = true;
    try {
        const response = await rustplus.getTeamInfoAsync(5000);
        if (response && response.teamInfo) record(rustplus, rustplus.info, response.teamInfo);
    }
    catch (e) { /* the main poll reports connection problems */ }
    finally {
        rustplus.teamHistoryBusy = false;
    }
}

function start(rustplus) {
    stop(rustplus);

    const interval = Number(Config.general.teamHistoryIntervalMs);
    if (!Config.general.teamHistoryEnabled || !(interval >= 500)) return;
    if (interval >= Number(Config.general.pollingIntervalMs)) return;       /* the main poll is already as fast */

    rustplus.teamHistoryTaskId = setInterval(pollPositions, interval, rustplus);
}

function stop(rustplus) {
    if (rustplus.teamHistoryTaskId) clearInterval(rustplus.teamHistoryTaskId);
    rustplus.teamHistoryTaskId = 0;
    rustplus.teamHistoryBusy = false;
}

module.exports = { record, collect, monumentLabels, start, stop, pollPositions, HEARTBEAT_SECONDS, GAP_SECONDS };
