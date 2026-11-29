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

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 5;

/* `${guildId}|${serverId}` -> { wipeTime, wipeId, members: Map<steamId, lastState>, names: Map<steamId, name> } */
const sessions = new Map();

let lastPruneMs = 0;
let consecutiveFailures = 0;
let disabled = false;

/*
    Decide which points to store for one poll. A point is stored when a member is seen for the first
    time, changes alive/online state, or (while alive and online) moves at least minDistance.

    Because standing still stores nothing, the last stored point can be much older than the previous
    poll. Before storing a change we therefore repeat the old position at the previous poll time
    (the "anchor"), so a replay shows the member waiting there instead of drifting slowly.

    Mutates session.members / session.names. Exported for tests.
*/
function collect(session, members, ts, minDistance) {
    const points = [];
    const renamed = [];
    const present = new Set();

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
            points.push({ ts: ts, steamId: steamId, ...current });
            session.members.set(steamId, { ...current, ts: ts, seenTs: ts });
            continue;
        }

        const stateChanged = last.alive !== current.alive || last.online !== current.online;
        const moved = current.alive && current.online &&
            Math.hypot(current.x - last.x, current.y - last.y) >= minDistance;

        if (stateChanged || moved) {
            if (last.seenTs > last.ts) {
                points.push({
                    ts: last.seenTs, steamId: steamId, x: last.x, y: last.y, alive: last.alive, online: last.online
                });
            }
            points.push({ ts: ts, steamId: steamId, ...current });
            session.members.set(steamId, { ...current, ts: ts, seenTs: ts });
        }
        else {
            last.seenTs = ts;
        }
    }

    /* Members that left the team: close their track with an offline point. */
    for (const [steamId, last] of session.members) {
        if (present.has(steamId)) continue;

        if (last.online) {
            points.push({ ts: ts, steamId: steamId, x: last.x, y: last.y, alive: last.alive, online: false });
        }
        session.members.delete(steamId);
    }

    return { points: points, renamed: renamed };
}

function record(rustplus, info, teamInfo) {
    if (disabled || !Config.general.teamHistoryEnabled) return;
    if (!info || !teamInfo || !Array.isArray(teamInfo.members)) return;

    try {
        const storage = getTeamHistoryStorage();
        const ts = Math.floor(Date.now() / 1000);
        const wipeTime = Number(info.wipeTime) || 0;
        const key = `${rustplus.guildId}|${rustplus.serverId}`;

        let session = sessions.get(key);
        if (session === undefined || session.wipeTime !== wipeTime) {
            session = {
                wipeTime: wipeTime,
                wipeId: storage.ensureWipe(rustplus.guildId, rustplus.serverId, wipeTime, info.name, info.mapSize, ts),
                members: new Map(),
                names: new Map()
            };
            sessions.set(key, session);
        }

        const { points, renamed } = collect(session, teamInfo.members, ts, Config.general.teamHistoryMinDistance);
        storage.write(session.wipeId, ts, points, renamed);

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

module.exports = { record, collect };
