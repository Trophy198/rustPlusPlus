/*
    Copyright (C) 2022 Alexander Emanuelsson (alexemanuelol)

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

module.exports = {
    general: {
        language: process.env.RPP_LANGUAGE || 'en',
        pollingIntervalMs: process.env.RPP_POLLING_INTERVAL || 10000,
        showCallStackError: process.env.RPP_LOG_CALL_STACK || false,
        reconnectIntervalMs: process.env.RPP_RECONNECT_INTERVAL || 15000,
        teamHistoryEnabled: process.env.RPP_TEAM_HISTORY !== 'false', /* Record team member positions (data/teamHistory.sqlite) */
        teamHistoryMinDistance: Number(process.env.RPP_TEAM_HISTORY_MIN_DISTANCE) || 3, /* Meters a member must move before a new point is stored */
        teamHistoryRetentionDays: process.env.RPP_TEAM_HISTORY_RETENTION_DAYS !== undefined ?
            Number(process.env.RPP_TEAM_HISTORY_RETENTION_DAYS) : 30, /* Wipes idle for longer are deleted (saved ones are kept), 0 keeps everything */
        teamHistoryIntervalMs: process.env.RPP_TEAM_HISTORY_INTERVAL !== undefined ?
            Number(process.env.RPP_TEAM_HISTORY_INTERVAL) : 2000, /* Extra position-only poll between the main polls, 0 turns it off */
    },
    web: {
        enabled: process.env.RPP_WEB_ENABLED !== 'false', /* Live map Web UI (default on) */
        port: parseInt(process.env.RPP_WEB_PORT) || 3000,
        auth: process.env.RPP_WEB_AUTH === 'always' ? 'always' : 'auto', /* auto: requests from this machine need no password */
        publicUrl: process.env.RPP_WEB_PUBLIC_URL || '', /* Address other people open, e.g. http://203.0.113.5:3000 */
    },
    discord: {
        username: process.env.RPP_DISCORD_USERNAME || 'localrustplusjs_version',
        clientId: process.env.RPP_DISCORD_CLIENT_ID || '',
        token: process.env.RPP_DISCORD_TOKEN || '', /* set in .env (see .env.example) */
        needAdminPrivileges: process.env.RPP_NEED_ADMIN_PRIVILEGES || false, /* If true, only admins can delete (server, switch..), manage credentials and reset a channel */
    },
    battlemetrics: {
        token: process.env.RPP_BATTLEMETRICS_TOKEN || '',
        get enabled() {
            return typeof this.token === 'string' && this.token.trim().length > 0;
        },
    }
};
