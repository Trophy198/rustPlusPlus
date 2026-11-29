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

const Builder = require('@discordjs/builders');

const Config = require('../../config');
const DiscordEmbeds = require('../discordTools/discordEmbeds.js');
const WebAuth = require('../util/webAuth.js');
const WebServer = require('../util/webServer.js');

function loginUrl(guildId) {
    const base = (Config.web.publicUrl || `http://localhost:${Config.web.port}`).replace(/\/+$/, '');
    return `${base}/login?g=${guildId}`;
}

module.exports = {
    name: 'web',

    getData(client, guildId) {
        return new Builder.SlashCommandBuilder()
            .setName('web')
            .setDescription('Web UI (live map and team timeline) access for this Discord server.')
            .addSubcommand(subcommand => subcommand
                .setName('password')
                .setDescription('Set the code people need to open the Web UI for this Discord server.')
                .addStringOption(option => option
                    .setName('password')
                    .setDescription(`The new code, like a code lock: ${WebAuth.MIN_PASSWORD_LENGTH} digits (longer and letters work too).`)
                    .setMinLength(WebAuth.MIN_PASSWORD_LENGTH)
                    .setMaxLength(WebAuth.MAX_PASSWORD_LENGTH)
                    .setRequired(true)))
            .addSubcommand(subcommand => subcommand
                .setName('link')
                .setDescription('Show the Web UI link for this Discord server.'))
            .addSubcommand(subcommand => subcommand
                .setName('disable')
                .setDescription('Remove the code, so the Web UI can no longer be opened for this Discord server.'));
    },

    async execute(client, interaction) {
        const guildId = interaction.guildId;
        const verifyId = Math.floor(100000 + Math.random() * 900000);
        client.logInteraction(interaction, verifyId, 'slashCommand');

        if (!await client.validatePermissions(interaction)) return;
        await interaction.deferReply({ ephemeral: true });

        const reply = (color, str) => client.interactionEditReply(interaction, DiscordEmbeds.getActionInfoEmbed(color, str));
        const subcommand = interaction.options.getSubcommand();

        if (!Config.web.enabled) {
            return reply(1, 'The Web UI is turned off on this bot.');
        }

        if (subcommand === 'link') {
            const hasPassword = WebAuth.passwordRecord(client, guildId) !== null;
            return reply(hasPassword ? 0 : 1, hasPassword ?
                `Web UI: ${loginUrl(guildId)}` :
                'No code is set yet. Set one with /web password first.');
        }

        /* Changing access is for administrators when the bot is configured that way. */
        if (Config.discord.needAdminPrivileges && !client.isAdministrator(interaction)) {
            const str = client.intlGet(guildId, 'missingPermission');
            client.log(client.intlGet(null, 'warningCap'), str);
            return reply(1, str);
        }

        if (subcommand === 'password') {
            const password = interaction.options.getString('password');
            if (password.length < WebAuth.MIN_PASSWORD_LENGTH) {
                return reply(1, `The code needs at least ${WebAuth.MIN_PASSWORD_LENGTH} characters.`);
            }

            WebAuth.setPassword(client, guildId, password, interaction.user.id);
            WebServer.dropSessions(guildId);

            client.log(client.intlGet(null, 'infoCap'), client.intlGet(null, 'slashCommandValueChange', {
                id: `${verifyId}`,
                value: 'web password set'
            }));
            return reply(0, `Web UI code set. Everyone has to log in again.\n+ Link: ${loginUrl(guildId)}\n` +
                `+ After ${WebAuth.MAX_FAILED_ATTEMPTS} wrong attempts the code is locked and you get a message to set a new one.`);
        }

        if (subcommand === 'disable') {
            WebAuth.clearPassword(client, guildId);
            WebServer.dropSessions(guildId);

            client.log(client.intlGet(null, 'infoCap'), client.intlGet(null, 'slashCommandValueChange', {
                id: `${verifyId}`,
                value: 'web password removed'
            }));
            return reply(0, 'Web UI code removed. Nobody can open the Web UI for this Discord server now.');
        }
    },
};
