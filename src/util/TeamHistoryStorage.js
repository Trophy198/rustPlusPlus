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

const Fs = require('fs');
const Path = require('path');

let DatabaseSync = null;
try {
    ({ DatabaseSync } = require('node:sqlite'));
}
catch (e) {
    /* node:sqlite unavailable in this runtime. */
}

const DATABASE_FILE_NAME = 'teamHistory.sqlite';

const STATE_ALIVE = 1;
const STATE_ONLINE = 2;

/*
    Team member positions over time, one "wipe" (guild + server + wipe time) at a time.

    Timestamps are unix seconds. Positions are world coordinates as reported by Rust+ (0..mapSize).
    Only changes are stored (see teamHistoryHandler.js), so consecutive points of the same player
    can be far apart in time: the player did not move, or was dead/offline, in between.
*/
class TeamHistoryStorage {
    constructor(options = {}) {
        this.dataPath = options.dataPath ?? Path.join(__dirname, '..', '..', 'data');
        this.databasePath = options.databasePath ?? Path.join(this.dataPath, DATABASE_FILE_NAME);

        if (DatabaseSync === null) {
            throw new Error('node:sqlite is unavailable. Team history requires Node.js 22+.');
        }

        if (!Fs.existsSync(this.dataPath)) {
            Fs.mkdirSync(this.dataPath, { recursive: true });
        }

        this.db = new DatabaseSync(this.databasePath);
        this.prepareDatabase();
        this.prepareStatements();
    }

    close() {
        if (this.db !== null) {
            this.db.close();
            this.db = null;
        }
    }

    prepareDatabase() {
        this.db.exec(`
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;

            CREATE TABLE IF NOT EXISTS team_wipe (
                id INTEGER PRIMARY KEY,
                guild_id TEXT NOT NULL,
                server_id TEXT NOT NULL,
                wipe_time INTEGER NOT NULL,
                server_name TEXT,
                map_size INTEGER,
                first_ts INTEGER NOT NULL,
                last_ts INTEGER NOT NULL,
                UNIQUE (guild_id, server_id, wipe_time)
            );

            CREATE TABLE IF NOT EXISTS team_position (
                wipe_id INTEGER NOT NULL,
                ts INTEGER NOT NULL,
                steam_id TEXT NOT NULL,
                x REAL NOT NULL,
                y REAL NOT NULL,
                state INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS team_position_wipe_ts ON team_position (wipe_id, ts);

            CREATE TABLE IF NOT EXISTS team_member (
                wipe_id INTEGER NOT NULL,
                steam_id TEXT NOT NULL,
                name TEXT NOT NULL,
                PRIMARY KEY (wipe_id, steam_id)
            );
        `);
    }

    prepareStatements() {
        this.statements = {
            upsertWipe: this.db.prepare(`
                INSERT INTO team_wipe (guild_id, server_id, wipe_time, server_name, map_size, first_ts, last_ts)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(guild_id, server_id, wipe_time)
                DO UPDATE SET server_name = excluded.server_name, map_size = excluded.map_size,
                    last_ts = excluded.last_ts
            `),
            getWipeId: this.db.prepare(`
                SELECT id FROM team_wipe WHERE guild_id = ? AND server_id = ? AND wipe_time = ?
            `),
            touchWipe: this.db.prepare(`UPDATE team_wipe SET last_ts = ? WHERE id = ?`),
            insertPosition: this.db.prepare(`
                INSERT INTO team_position (wipe_id, ts, steam_id, x, y, state) VALUES (?, ?, ?, ?, ?, ?)
            `),
            upsertMember: this.db.prepare(`
                INSERT INTO team_member (wipe_id, steam_id, name) VALUES (?, ?, ?)
                ON CONFLICT(wipe_id, steam_id) DO UPDATE SET name = excluded.name
            `),
            listWipes: this.db.prepare(`
                SELECT w.id, w.server_id AS serverId, w.wipe_time AS wipeTime, w.server_name AS serverName,
                    w.map_size AS mapSize, w.first_ts AS firstTs, w.last_ts AS lastTs,
                    (SELECT COUNT(*) FROM team_position p WHERE p.wipe_id = w.id) AS points
                FROM team_wipe w WHERE w.guild_id = ? ORDER BY w.last_ts DESC
            `),
            getWipe: this.db.prepare(`
                SELECT id, guild_id AS guildId, server_id AS serverId, wipe_time AS wipeTime,
                    server_name AS serverName, map_size AS mapSize, first_ts AS firstTs, last_ts AS lastTs
                FROM team_wipe WHERE id = ?
            `),
            listMembers: this.db.prepare(`
                SELECT steam_id AS steamId, name FROM team_member WHERE wipe_id = ?
            `),
            listPositions: this.db.prepare(`
                SELECT ts, steam_id AS steamId, x, y, state FROM team_position
                WHERE wipe_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC
            `),
            deleteOldPositions: this.db.prepare(`
                DELETE FROM team_position WHERE wipe_id IN (SELECT id FROM team_wipe WHERE last_ts < ?)
            `),
            deleteOldMembers: this.db.prepare(`
                DELETE FROM team_member WHERE wipe_id IN (SELECT id FROM team_wipe WHERE last_ts < ?)
            `),
            deleteOldWipes: this.db.prepare(`DELETE FROM team_wipe WHERE last_ts < ?`)
        };
    }

    /* Returns the wipe id, creating the wipe row on first use. */
    ensureWipe(guildId, serverId, wipeTime, serverName, mapSize, ts) {
        this.statements.upsertWipe.run(`${guildId}`, `${serverId}`, wipeTime, serverName ?? null,
            mapSize ?? null, ts, ts);
        return this.statements.getWipeId.get(`${guildId}`, `${serverId}`, wipeTime).id;
    }

    /* points: [{ ts, steamId, x, y, alive, online }], members: [{ steamId, name }] (only new/renamed ones). */
    write(wipeId, ts, points, members = []) {
        if (points.length === 0 && members.length === 0) return;

        this.db.exec('BEGIN');
        try {
            for (const point of points) {
                const state = (point.alive ? STATE_ALIVE : 0) | (point.online ? STATE_ONLINE : 0);
                this.statements.insertPosition.run(wipeId, point.ts, point.steamId, point.x, point.y, state);
            }
            for (const member of members) {
                this.statements.upsertMember.run(wipeId, member.steamId, member.name);
            }
            this.statements.touchWipe.run(ts, wipeId);
            this.db.exec('COMMIT');
        }
        catch (e) {
            this.db.exec('ROLLBACK');
            throw e;
        }
    }

    listWipes(guildId) {
        return this.statements.listWipes.all(`${guildId}`);
    }

    getWipe(wipeId) {
        const wipe = this.statements.getWipe.get(wipeId);
        return wipe === undefined ? null : wipe;
    }

    listMembers(wipeId) {
        return this.statements.listMembers.all(wipeId);
    }

    listPositions(wipeId, fromTs = 0, toTs = Number.MAX_SAFE_INTEGER) {
        return this.statements.listPositions.all(wipeId, fromTs, toTs).map((row) => ({
            ts: row.ts,
            steamId: row.steamId,
            x: row.x,
            y: row.y,
            alive: (row.state & STATE_ALIVE) !== 0,
            online: (row.state & STATE_ONLINE) !== 0
        }));
    }

    /* Removes wipes that have had no activity since olderThanTs. Returns the number of wipes removed. */
    prune(olderThanTs) {
        this.statements.deleteOldPositions.run(olderThanTs);
        this.statements.deleteOldMembers.run(olderThanTs);
        return Number(this.statements.deleteOldWipes.run(olderThanTs).changes);
    }
}

module.exports = TeamHistoryStorage;
