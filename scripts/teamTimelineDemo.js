/*
    Team timeline demo: fills a throw-away history database with simulated team movement and serves
    the Web UI, so the timeline can be tried without a Discord bot or a Rust server.

        node scripts/teamTimelineDemo.js            ->  http://localhost:3111/timeline

    Nothing in data/ is touched; the demo database lives in the OS temp directory and is rebuilt on
    every start. Uses the first maps/*_map_clean.png it finds as the map (grid when there is none).
    DEMO_STEAM_IDS=id1,id2,... replaces the made-up steam ids (real ids get their Steam avatar).
*/

const Fs = require('fs');
const Os = require('os');
const Path = require('path');

const ROOT = Path.join(__dirname, '..');
const DEMO_DIR = Path.join(Os.tmpdir(), 'rpp-team-timeline-demo');
const PORT = parseInt(process.env.DEMO_PORT) || 3111;

Fs.rmSync(DEMO_DIR, { recursive: true, force: true });
process.env.RPP_TEAM_HISTORY_DIR = DEMO_DIR;

const getTeamHistoryStorage = require(Path.join(ROOT, 'src/util/getTeamHistoryStorage'));
const { collect } = require(Path.join(ROOT, 'src/handlers/teamHistoryHandler.js'));
const WebServer = require(Path.join(ROOT, 'src/util/webServer.js'));

const MAP_SIZE = 4500, POLL = 10, DAYS = 3, RUN_SPEED = 5.5;
const PLACES = [[3894, 1060], [1976, 2899], [3534, 3173], [2899, 1832], [1255, 627], [2394, 2322], [1096, 2755],
    [844, 4053], [2394, 1399], [3822, 4197]];
const BASE = [1601, 3692];
const NAMES = ['Helen', 'EKAWA', 'Smeq', 'Bogar', 'Kim'];
const realIds = (process.env.DEMO_STEAM_IDS || '').split(',').map((id) => id.trim()).filter(Boolean);

let seed = 20261129;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const between = (a, b) => a + rnd() * (b - a);

/* One member's scripted life: a list of { until, kind, from, to } steps, advanced by the poll clock. */
function createAgent(index, startTs, endTs) {
    const agent = {
        steamId: realIds[index] || `7656119900000000${index}`,
        name: NAMES[index], x: BASE[0], y: BASE[1], alive: true, online: false, inTeam: true,
        plan: [], sessions: []
    };
    for (let day = 0; day < DAYS; day++) {
        const dayStart = startTs + day * 86400;
        const begin = dayStart + between(1, 5) * 3600 + index * 900;
        agent.sessions.push([begin, Math.min(endTs, begin + between(2.5, 6) * 3600)]);
        if (rnd() < 0.5) {
            const late = dayStart + between(13, 17) * 3600;
            agent.sessions.push([late, Math.min(endTs, late + between(1, 3) * 3600)]);
        }
    }
    return agent;
}

function planNext(agent, ts) {
    const home = Math.hypot(agent.x - BASE[0], agent.y - BASE[1]) < 30;
    if (!home) return agent.plan.push({ kind: 'go', to: BASE });
    const place = PLACES[Math.floor(rnd() * PLACES.length)];
    agent.plan.push({ kind: 'wait', until: ts + between(3, 14) * 60 });
    agent.plan.push({ kind: 'go', to: [place[0] + between(-60, 60), place[1] + between(-60, 60)] });
    agent.plan.push({ kind: 'roam', until: 0, minutes: between(2, 9) });
    if (rnd() < 0.22) agent.plan.push({ kind: 'die' });
}

function stepAgent(agent, ts) {
    const wasOnline = agent.online;
    agent.online = agent.sessions.some(([from, to]) => ts >= from && ts < to);
    if (!agent.online) { agent.plan = []; return; }
    if (!wasOnline && !agent.alive) { agent.alive = true; agent.x = BASE[0]; agent.y = BASE[1]; }
    if (agent.plan.length === 0) planNext(agent, ts);

    const step = agent.plan[0];
    if (step.kind === 'wait') {
        if (ts >= step.until) agent.plan.shift();
    }
    else if (step.kind === 'go') {
        const dx = step.to[0] - agent.x, dy = step.to[1] - agent.y, d = Math.hypot(dx, dy), stride = RUN_SPEED * POLL;
        if (d <= stride) { agent.x = step.to[0]; agent.y = step.to[1]; agent.plan.shift(); }
        else {
            const wobble = between(-0.35, 0.35), a = Math.atan2(dy, dx) + wobble;
            agent.x += Math.cos(a) * stride; agent.y += Math.sin(a) * stride;
        }
    }
    else if (step.kind === 'roam') {
        if (!step.until) step.until = ts + step.minutes * 60;
        if (rnd() < 0.5) { agent.x += between(-25, 25); agent.y += between(-25, 25); }
        if (ts >= step.until) agent.plan.shift();
    }
    else if (step.kind === 'die') {
        agent.alive = false;
        agent.plan = [{ kind: 'respawn', until: ts + between(20, 70) }];
    }
    else if (step.kind === 'respawn' && ts >= step.until) {
        agent.alive = true; agent.x = BASE[0]; agent.y = BASE[1]; agent.plan = [];
    }
}

function findMap() {
    const dir = Path.join(ROOT, 'maps');
    if (!Fs.existsSync(dir)) return null;
    const file = Fs.readdirSync(dir).find((name) => name.endsWith('_map_clean.png'));
    return file ? Path.join(dir, file) : null;
}

function seedDemo() {
    const storage = getTeamHistoryStorage();
    const now = Math.floor(Date.now() / 1000);
    const startTs = now - DAYS * 86400;
    const wipeId = storage.ensureWipe('demo', 'relay-demo', startTs - 3600, 'Demo Server · simulated team', MAP_SIZE, startTs);

    const map = findMap();
    const names = ['Launch Site', 'Airfield', 'Power Plant', 'Outpost', 'Harbor', 'Bandit Camp', 'The Dome',
        'Lighthouse', 'Train Yard', 'Ferry Terminal'];
    const monuments = PLACES.map(([x, y], index) => ({ name: names[index], x: x, y: y }));
    if (map) storage.saveMap(wipeId, map, MAP_SIZE / 2 + 1000, MAP_SIZE / 2 + 1000, 500, MAP_SIZE, monuments);

    const agents = NAMES.map((_, index) => createAgent(index, startTs, now));
    const session = { members: new Map(), names: new Map() };
    const leaveFrom = startTs + 1.2 * 86400, leaveTo = startTs + 1.6 * 86400;        /* Bogar leaves and rejoins */
    const outageFrom = startTs + 2.15 * 86400, outageTo = outageFrom + 25 * 60;       /* the bot loses its connection */

    let stored = 0;
    for (let ts = startTs; ts <= now; ts += POLL) {
        for (const agent of agents) stepAgent(agent, ts);
        if (ts >= outageFrom && ts < outageTo) continue;

        const members = agents.filter((agent, index) => !(index === 3 && ts >= leaveFrom && ts < leaveTo)).map((agent) => ({
            steamId: agent.steamId, name: agent.name, x: agent.x, y: agent.y, isAlive: agent.alive, isOnline: agent.online
        }));
        const { points, renamed } = collect(session, members, ts, 3);
        if (points.length > 0 || renamed.length > 0) storage.write(wipeId, ts, points, renamed);
        stored += points.length;
    }
    storage.touch(wipeId, now);
    return { polls: Math.floor((now - startTs) / POLL), stored: stored, map: !!map };
}

const result = seedDemo();
console.log(`[demo] ${result.polls} simulated polls -> ${result.stored} stored points` +
    ` (${(100 * result.stored / (result.polls * NAMES.length)).toFixed(1)}% of raw), map: ${result.map ? 'yes' : 'none (grid)'}`);

const client = {
    log: (title, text) => console.log(`[${title}] ${text}`),
    intlGet: (guildId, key) => key
};
WebServer.start(client, PORT);
console.log(`[demo] open http://localhost:${PORT}/timeline`);
