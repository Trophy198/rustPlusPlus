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

const MAPS_DIRECTORY_NAME = 'teamHistoryMaps';

const STATE_ALIVE = 1;
const STATE_ONLINE = 2;
const STATE_BREAK = 4; /* Nothing is known between the previous point and this one */

/*
    Team member positions over time, one "wipe" (guild + server + wipe time) at a time.

    Timestamps are unix seconds. Positions are world coordinates as reported by Rust+ (0..mapSize).
    Only changes are stored (see teamHistoryHandler.js), plus a heartbeat for online members. A point
    flagged "brk" starts a new track segment: the bot was not watching this member before it (bot
    restart, lost connection, or the member was not in the team).

    The clean map image of each wipe is copied to data/teamHistoryMaps/<wipeId>.png, because the bot
    only keeps the map of the server it is currently connected to.
*/
class TeamHistoryStorage {
    constructor(options = {}) {
        this.dataPath = options.dataPath ?? process.env.RPP_TEAM_HISTORY_DIR ??
            Path.join(__dirname, '..', '..', 'data');
        this.databasePath = options.databasePath ?? Path.join(this.dataPath, DATABASE_FILE_NAME);
        this.mapsPath = Path.join(this.dataPath, MAPS_DIRECTORY_NAME);

        if (DatabaseSync === null) {
            throw new Error('node:sqlite is unavailable. Team history requires Node.js 22+.');
        }

        Fs.mkdirSync(this.mapsPath, { recursive: true });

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
                map_width INTEGER,
                map_height INTEGER,
                ocean_margin INTEGER,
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
                avatar TEXT,
                PRIMARY KEY (wipe_id, steam_id)
            );
        `);

        /* Named parts of a wipe that somebody chose to keep. A wipe with one is never pruned. */
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS team_saved (
                id INTEGER PRIMARY KEY,
                wipe_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                from_ts INTEGER NOT NULL,
                to_ts INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
        `);

        /* Columns added after the first release. */
        const wipeColumns = this.db.prepare('PRAGMA table_info(team_wipe)').all().map((column) => column.name);
        if (!wipeColumns.includes('monuments')) {
            this.db.exec('ALTER TABLE team_wipe ADD COLUMN monuments TEXT');     /* JSON: [{ name, x, y }] */
        }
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
            setWipeMap: this.db.prepare(`
                UPDATE team_wipe SET map_width = ?, map_height = ?, ocean_margin = ?, map_size = ?, monuments = ?
                WHERE id = ?
            `),
            setAvatar: this.db.prepare(`UPDATE team_member SET avatar = ? WHERE wipe_id = ? AND steam_id = ?`),
            findAvatar: this.db.prepare(`
                SELECT avatar FROM team_member WHERE steam_id = ? AND avatar IS NOT NULL LIMIT 1
            `),
            insertPosition: this.db.prepare(`
                INSERT INTO team_position (wipe_id, ts, steam_id, x, y, state) VALUES (?, ?, ?, ?, ?, ?)
            `),
            upsertMember: this.db.prepare(`
                INSERT INTO team_member (wipe_id, steam_id, name) VALUES (?, ?, ?)
                ON CONFLICT(wipe_id, steam_id) DO UPDATE SET name = excluded.name
            `),
            listWipes: this.db.prepare(`
                SELECT w.id, w.guild_id AS guildId, w.server_id AS serverId, w.wipe_time AS wipeTime,
                    w.server_name AS serverName, w.map_size AS mapSize, w.map_width AS mapWidth,
                    w.map_height AS mapHeight, w.ocean_margin AS oceanMargin,
                    w.first_ts AS firstTs, w.last_ts AS lastTs,
                    (SELECT COUNT(*) FROM team_position p WHERE p.wipe_id = w.id) AS points
                FROM team_wipe w ORDER BY w.last_ts DESC
            `),
            getWipe: this.db.prepare(`
                SELECT id, guild_id AS guildId, server_id AS serverId, wipe_time AS wipeTime,
                    server_name AS serverName, map_size AS mapSize, map_width AS mapWidth,
                    map_height AS mapHeight, ocean_margin AS oceanMargin, monuments,
                    first_ts AS firstTs, last_ts AS lastTs
                FROM team_wipe WHERE id = ?
            `),
            listMembers: this.db.prepare(`
                SELECT steam_id AS steamId, name, avatar FROM team_member WHERE wipe_id = ?
            `),
            listPositions: this.db.prepare(`
                SELECT ts, steam_id AS steamId, x, y, state FROM team_position
                WHERE wipe_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC
            `),
            listSaved: this.db.prepare(`
                SELECT s.id, s.wipe_id AS wipeId, s.name, s.from_ts AS fromTs, s.to_ts AS toTs,
                    s.created_at AS createdAt, w.guild_id AS guildId, w.server_name AS serverName
                FROM team_saved s JOIN team_wipe w ON w.id = s.wipe_id ORDER BY s.created_at DESC
            `),
            getSaved: this.db.prepare(`
                SELECT s.id, s.wipe_id AS wipeId, s.name, s.from_ts AS fromTs, s.to_ts AS toTs,
                    s.created_at AS createdAt, w.guild_id AS guildId
                FROM team_saved s JOIN team_wipe w ON w.id = s.wipe_id WHERE s.id = ?
            `),
            countSaved: this.db.prepare(`
                SELECT COUNT(*) AS n FROM team_saved s JOIN team_wipe w ON w.id = s.wipe_id WHERE w.guild_id = ?
            `),
            insertSaved: this.db.prepare(`
                INSERT INTO team_saved (wipe_id, name, from_ts, to_ts, created_at) VALUES (?, ?, ?, ?, ?)
            `),
            deleteSaved: this.db.prepare(`DELETE FROM team_saved WHERE id = ?`),
            listOldWipes: this.db.prepare(`
                SELECT id FROM team_wipe WHERE last_ts < ? AND id NOT IN (SELECT wipe_id FROM team_saved)
            `),
            deleteWipePositions: this.db.prepare(`DELETE FROM team_position WHERE wipe_id = ?`),
            deleteWipeMembers: this.db.prepare(`DELETE FROM team_member WHERE wipe_id = ?`),
            deleteWipe: this.db.prepare(`DELETE FROM team_wipe WHERE id = ?`)
        };
    }

    /* Returns the wipe id, creating the wipe row on first use. */
    ensureWipe(guildId, serverId, wipeTime, serverName, mapSize, ts) {
        this.statements.upsertWipe.run(`${guildId}`, `${serverId}`, wipeTime, serverName ?? null,
            mapSize ?? null, ts, ts);
        return this.statements.getWipeId.get(`${guildId}`, `${serverId}`, wipeTime).id;
    }

    mapPath(wipeId) {
        return Path.join(this.mapsPath, `${Number(wipeId)}.png`);
    }

    hasMap(wipeId) {
        return Fs.existsSync(this.mapPath(wipeId));
    }

    /* True when the wipe has its map copy and its monument list. */
    hasMapDetails(wipeId) {
        const wipe = this.statements.getWipe.get(wipeId);
        return this.hasMap(wipeId) && wipe !== undefined && wipe.monuments !== null;
    }

    /*
        Keep a copy of the wipe's clean map image together with what is needed to place points on it,
        and the monuments ([{ name, x, y }], world coordinates) to label it.
    */
    saveMap(wipeId, sourceImagePath, width, height, oceanMargin, mapSize, monuments = []) {
        Fs.copyFileSync(sourceImagePath, this.mapPath(wipeId));
        this.statements.setWipeMap.run(width, height, oceanMargin, mapSize, JSON.stringify(monuments), wipeId);
    }

    touch(wipeId, ts) {
        this.statements.touchWipe.run(ts, wipeId);
    }

    /* points: [{ ts, steamId, x, y, alive, online, brk }], members: [{ steamId, name }] (only new/renamed ones). */
    write(wipeId, ts, points, members = []) {
        if (points.length === 0 && members.length === 0) return;

        this.db.exec('BEGIN');
        try {
            for (const point of points) {
                const state = (point.alive ? STATE_ALIVE : 0) | (point.online ? STATE_ONLINE : 0) |
                    (point.brk ? STATE_BREAK : 0);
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

    listWipes() {
        return this.statements.listWipes.all().map((wipe) => ({ ...wipe, hasMap: this.hasMap(wipe.id) }));
    }

    getWipe(wipeId) {
        const wipe = this.statements.getWipe.get(wipeId);
        if (wipe === undefined) return null;

        let monuments = [];
        try { monuments = JSON.parse(wipe.monuments) || []; } catch (e) { /* none stored */ }
        return { ...wipe, monuments: monuments, hasMap: this.hasMap(wipe.id) };
    }

    listMembers(wipeId) {
        return this.statements.listMembers.all(wipeId).map((member) => ({ ...member }));
    }

    /* Avatar already known for this steamId in any wipe, or null. */
    findAvatar(steamId) {
        const row = this.statements.findAvatar.get(`${steamId}`);
        return row === undefined ? null : row.avatar;
    }

    setAvatar(wipeId, steamId, avatar) {
        this.statements.setAvatar.run(avatar, wipeId, `${steamId}`);
    }

    /*
        Whole wipe as parallel arrays per member, sorted by time: { steamId: { ts, x, y, state } }.
        state bits: 1 alive, 2 online, 4 break. Positions are rounded to 0.1 m to keep the payload small.
    */
    loadTracks(wipeId) {
        const tracks = {};
        for (const row of this.statements.listPositions.iterate(wipeId, 0, Number.MAX_SAFE_INTEGER)) {
            let track = tracks[row.steamId];
            if (track === undefined) {
                track = tracks[row.steamId] = { ts: [], x: [], y: [], state: [] };
            }
            track.ts.push(row.ts);
            track.x.push(Math.round(row.x * 10) / 10);
            track.y.push(Math.round(row.y * 10) / 10);
            track.state.push(row.state);
        }
        return tracks;
    }

    listPositions(wipeId, fromTs = 0, toTs = Number.MAX_SAFE_INTEGER) {
        return this.statements.listPositions.all(wipeId, fromTs, toTs).map((row) => ({
            ts: row.ts,
            steamId: row.steamId,
            x: row.x,
            y: row.y,
            alive: (row.state & STATE_ALIVE) !== 0,
            online: (row.state & STATE_ONLINE) !== 0,
            brk: (row.state & STATE_BREAK) !== 0
        }));
    }

    listSaved() {
        return this.statements.listSaved.all().map((saved) => ({ ...saved }));
    }

    getSaved(savedId) {
        const saved = this.statements.getSaved.get(savedId);
        return saved === undefined ? null : { ...saved };
    }

    countSaved(guildId) {
        return Number(this.statements.countSaved.get(`${guildId}`).n);
    }

    /* Keep [fromTs, toTs] of a wipe under a name. Returns the new id. */
    addSaved(wipeId, name, fromTs, toTs) {
        const result = this.statements.insertSaved.run(wipeId, name, fromTs, toTs, Math.floor(Date.now() / 1000));
        return Number(result.lastInsertRowid);
    }

    deleteSaved(savedId) {
        this.statements.deleteSaved.run(savedId);
    }

    /*
        Removes wipes that have had no activity since olderThanTs, except the ones something was saved
        from. Returns the number of wipes removed.
    */
    prune(olderThanTs) {
        const wipes = this.statements.listOldWipes.all(olderThanTs);
        for (const wipe of wipes) {
            Fs.rmSync(this.mapPath(wipe.id), { force: true });
            this.statements.deleteWipePositions.run(wipe.id);
            this.statements.deleteWipeMembers.run(wipe.id);
            this.statements.deleteWipe.run(wipe.id);
        }
        return wipes.length;
    }
}

module.exports = TeamHistoryStorage;
