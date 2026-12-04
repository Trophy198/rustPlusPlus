/*
    Copyright (C) 2026 Trophy198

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
    Reads a Rust map file: the terrain (heights, ground types, biomes) and every prefab the world
    was built from (monuments, rocks, cliffs, ...). The game server names the file in its info
    (levelUrl), the same file a game client downloads when it joins.

    File layout:
        uint32 version, 8 bytes (time stamp), then an LZ4 stream: chunks of
            varint flags (bit 0: compressed), varint original length, [varint compressed length], data
        each chunk an independent LZ4 block. Unpacked, it is one protobuf message:
            1: uint32 size                      world size in metres
            2: repeated { 1: name, 2: bytes }   maps: terrain, height, splat, biome, topology, alpha, water
            3: repeated { 1: category, 2: uint32 id, 3: position, 4: rotation, 5: scale }   prefabs
            4: repeated paths                   roads, rivers, rails (not used here)

    The host this runs on is small, so nothing large is held in memory: the file is unpacked
    chunk by chunk into a file on disk, and an index says where each map lies in it. Reading a
    piece of terrain later is a handful of small file reads.
*/

const Crypto = require('crypto');
const Fs = require('fs');
const Https = require('https');
const Path = require('path');

const MAPS_DIR = Path.join(__dirname, '..', '..', 'data', 'cameraMaps');
const INDEX_VERSION = 1;
const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_WORLD_BYTES = 1536 * 1024 * 1024;
const PREFAB_RECORD_BYTES = 40;     /* uint32 id, then position, rotation and scale as 3 floats each */
const HEADER_BYTES = 12;

const opened = new Map();           /* address -> Promise<WorldMap> */

const pause = () => new Promise((resolve) => setImmediate(resolve));

/* One LZ4 block. Returns the number of bytes written to output. */
function lz4Block(input, output) {
    let i = 0, o = 0;
    const n = input.length;
    while (i < n) {
        const token = input[i++];

        let literals = token >> 4;
        if (literals === 15) { let b; do { b = input[i++]; literals += b; } while (b === 255); }
        if (o + literals > output.length || i + literals > n) throw new Error('damaged LZ4 block');
        input.copy(output, o, i, i + literals);
        i += literals; o += literals;
        if (i >= n) break;

        const offset = input[i] | (input[i + 1] << 8);
        i += 2;
        let length = token & 15;
        if (length === 15) { let b; do { b = input[i++]; length += b; } while (b === 255); }
        length += 4;
        if (offset === 0 || offset > o || o + length > output.length) throw new Error('damaged LZ4 block');

        if (offset >= length) output.copy(output, o, o - offset, o - offset + length);
        else for (let k = 0; k < length; k++) output[o + k] = output[o - offset + k];
        o += length;
    }
    return o;
}

function download(address, file) {
    return new Promise((resolve, reject) => {
        const fail = (error) => { Fs.rm(file, { force: true }, () => reject(error)); };
        const get = (url, redirects) => {
            const request = Https.get(url, { headers: { 'User-Agent': 'rustplusplus' }, timeout: 30000 }, (response) => {
                if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location && redirects > 0) {
                    response.resume();
                    let next;
                    try { next = new URL(response.headers.location, url); } catch (e) { return fail(new Error('bad redirect')); }
                    if (next.protocol !== 'https:') return fail(new Error('bad redirect'));
                    return get(next, redirects - 1);
                }
                if (response.statusCode !== 200) { response.resume(); return fail(new Error(`map file: HTTP ${response.statusCode}`)); }

                let bytes = 0;
                const out = Fs.createWriteStream(file);
                response.on('data', (chunk) => {
                    bytes += chunk.length;
                    if (bytes > MAX_DOWNLOAD_BYTES) { request.destroy(new Error('map file too large')); }
                });
                response.on('error', fail);
                out.on('error', fail);
                out.on('finish', () => resolve(bytes));
                response.pipe(out);
            });
            request.on('timeout', () => request.destroy(new Error('map file: timed out')));
            request.on('error', fail);
        };
        get(new URL(address), 3);
    });
}

/* Reads a file front to back in small pieces. */
class FileReader {
    constructor(handle, position = 0) {
        this.handle = handle;
        this.position = position;
    }

    async bytes(length) {
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await this.handle.read(buffer, 0, length, this.position);
        if (bytesRead !== length) throw new Error('map file ends early');
        this.position += length;
        return buffer;
    }

    /* A varint, or null at the end of the file. */
    async varint() {
        const buffer = Buffer.allocUnsafe(10);
        const { bytesRead } = await this.handle.read(buffer, 0, 10, this.position);
        if (bytesRead === 0) return null;
        let value = 0, scale = 1;
        for (let i = 0; i < bytesRead; i++) {
            value += (buffer[i] & 127) * scale;
            scale *= 128;
            if (buffer[i] < 128) { this.position += i + 1; return value; }
        }
        throw new Error('damaged map file');
    }
}

/* Unpack the LZ4 stream of a map file into a plain file. */
async function unpack(source, target) {
    const input = await Fs.promises.open(source, 'r');
    const output = await Fs.promises.open(target, 'w');
    try {
        const reader = new FileReader(input, HEADER_BYTES);
        let written = 0;
        for (;;) {
            const flags = await reader.varint();
            if (flags === null) break;
            const originalLength = await reader.varint();
            const compressed = (flags & 1) !== 0;
            const storedLength = compressed ? await reader.varint() : originalLength;
            if (originalLength > MAX_CHUNK_BYTES || storedLength > MAX_CHUNK_BYTES) throw new Error('damaged map file');

            let chunk = await reader.bytes(storedLength);
            if (compressed) {
                const plain = Buffer.allocUnsafe(originalLength);
                if (lz4Block(chunk, plain) !== originalLength) throw new Error('damaged map file');
                chunk = plain;
            }
            if (written + chunk.length > MAX_WORLD_BYTES) throw new Error('map file too large');
            await output.write(chunk, 0, chunk.length, written);
            written += chunk.length;
            await pause();      /* the bot keeps answering while this runs */
        }
        return written;
    }
    finally {
        await input.close();
        await output.close();
    }
}

function vector(buffer) {
    const out = [0, 0, 0];
    let i = 0;
    while (i < buffer.length) {
        const tag = buffer[i++];
        if ((tag & 7) !== 5) break;
        const field = tag >> 3;
        if (field >= 1 && field <= 3) out[field - 1] = buffer.readFloatLE(i);
        i += 4;
    }
    return out;
}

/* One prefab message -> a fixed-size record. */
function prefabRecord(message, record) {
    let id = 0, position = [0, 0, 0], rotation = [0, 0, 0], scale = [1, 1, 1];
    let i = 0;
    const varint = () => { let value = 0, scale = 1, b; do { b = message[i++]; value += (b & 127) * scale; scale *= 128; } while (b >= 128); return value; };
    while (i < message.length) {
        const tag = varint(), field = Math.floor(tag / 8), wire = tag & 7;
        if (wire === 0) { const value = varint(); if (field === 2) id = value >>> 0; }
        else if (wire === 2) {
            const length = varint(), body = message.subarray(i, i + length);
            i += length;
            if (field === 3) position = vector(body);
            else if (field === 4) rotation = vector(body);
            else if (field === 5) scale = vector(body);
        }
        else if (wire === 5) i += 4;
        else if (wire === 1) i += 8;
        else break;
    }
    record.writeUInt32LE(id, 0);
    [...position, ...rotation, ...scale].forEach((value, k) => record.writeFloatLE(value, 4 + 4 * k));
}

/* Walk the unpacked world: note where each map lies and copy the prefabs into their own file. */
async function index(worldFile, prefabFile) {
    const world = await Fs.promises.open(worldFile, 'r');
    const prefabs = await Fs.promises.open(prefabFile, 'w');
    try {
        const { size: total } = await world.stat();
        const reader = new FileReader(world);
        const result = { version: INDEX_VERSION, size: 0, maps: {}, prefabs: 0 };

        let batch = [], steps = 0;
        const flush = async () => { if (batch.length > 0) { await prefabs.write(Buffer.concat(batch)); batch = []; } };

        while (reader.position < total) {
            const tag = await reader.varint();
            if (tag === null) break;
            const field = Math.floor(tag / 8), wire = tag & 7;

            if (wire === 0) { const value = await reader.varint(); if (field === 1) result.size = value; }
            else if (wire === 5) reader.position += 4;
            else if (wire === 1) reader.position += 8;
            else if (wire === 2) {
                const length = await reader.varint(), end = reader.position + length;
                if (field === 2) {
                    /* a map: its name, then the data, which stays where it is */
                    let name = null;
                    while (reader.position < end) {
                        const inner = await reader.varint(), innerLength = await reader.varint();
                        if ((inner & 7) !== 2) throw new Error('unexpected map layout');
                        if (inner >> 3 === 1) name = (await reader.bytes(innerLength)).toString('utf8');
                        else {
                            if (inner >> 3 === 2 && name) result.maps[name] = { offset: reader.position, length: innerLength };
                            reader.position += innerLength;
                        }
                    }
                }
                else if (field === 3 && length <= 4096) {
                    const record = Buffer.alloc(PREFAB_RECORD_BYTES);
                    prefabRecord(await reader.bytes(length), record);
                    batch.push(record);
                    result.prefabs++;
                    if (batch.length >= 4096) await flush();
                }
                reader.position = end;
            }
            else throw new Error('unexpected map layout');

            if (++steps % 2000 === 0) await pause();
        }
        await flush();
        if (!result.size || !result.maps.terrain) throw new Error('the map file has no terrain');
        return result;
    }
    finally {
        await world.close();
        await prefabs.close();
    }
}

class WorldMap {
    constructor(directory, info) {
        this.directory = directory;
        this.size = info.size;
        this.maps = info.maps;
        this.prefabCount = info.prefabs;
        this.prefabs = null;        /* loaded on first use: 40 bytes each */
    }

    /* Side length of a square map with the given number of bytes per cell (and layers). */
    resolution(name, bytesPerCell = 1, layers = 1) {
        const map = this.maps[name];
        return map ? Math.round(Math.sqrt(map.length / bytesPerCell / layers)) : 0;
    }

    /*
        A rectangle out of a map with `layers` layers of `bytesPerCell`-byte cells, each layer
        stored row by row. Cells outside the map are left as zero. `step` skips cells.
    */
    async window(name, bytesPerCell, layers, x0, z0, width, height, step = 1) {
        const map = this.maps[name];
        const resolution = this.resolution(name, bytesPerCell, layers);
        const out = Buffer.alloc(width * height * bytesPerCell * layers);
        if (!map || resolution === 0) return out;

        const handle = await Fs.promises.open(Path.join(this.directory, 'world.bin'), 'r');
        try {
            const fromX = Math.max(0, Math.ceil(-x0 / step)), toX = Math.min(width, Math.ceil((resolution - x0) / step));
            if (toX <= fromX) return out;
            const span = (toX - fromX - 1) * step + 1;
            const row = Buffer.allocUnsafe(span * bytesPerCell);

            for (let layer = 0; layer < layers; layer++) {
                for (let j = 0; j < height; j++) {
                    const z = z0 + j * step;
                    if (z < 0 || z >= resolution) continue;
                    const position = map.offset + ((layer * resolution + z) * resolution + x0 + fromX * step) * bytesPerCell;
                    await handle.read(row, 0, row.length, position);
                    const target = ((layer * height + j) * width + fromX) * bytesPerCell;
                    if (step === 1) row.copy(out, target, 0, (toX - fromX) * bytesPerCell);
                    else for (let i = 0; i < toX - fromX; i++) row.copy(out, target + i * bytesPerCell, i * step * bytesPerCell, (i * step + 1) * bytesPerCell);
                }
                await pause();
            }
            return out;
        }
        finally { await handle.close(); }
    }

    /*
        Everything the 3D camera view needs around a point: the terrain close by at full detail,
        the whole map coarsely for the horizon, and the prefabs standing nearby. One buffer:
            uint32 length of the description, the description (JSON), then the data it points into.
        Heights are uint16 (metres = value / scale * range + offset). Ground types (8 layers) and
        biomes (5 layers) are one byte per cell, layer after layer.
    */
    async patch(x, z, radius = 320, nearStep = 2, farStep = 16, farGroundStep = 8) {
        const size = this.size;
        const heightRes = this.resolution('terrain', 2), splatRes = this.resolution('splat', 1, 8), biomeRes = this.resolution('biome', 1, 5);
        if (heightRes < 2 || splatRes < 2) throw new Error('the map file has no usable terrain');

        /* `cells` samples, `step` apart, centred on a cell and kept inside the map: [first, count]. */
        const span = (centre, resolution, cells, step = 1) => {
            const count = Math.min(Math.floor((resolution - 1) / step) + 1, cells);
            const reach = (count - 1) * step;
            return [Math.max(0, Math.min(resolution - 1 - reach, Math.round(centre - reach / 2))), count];
        };
        const blobs = [];
        let offset = 0;
        const add = (buffer) => { const at = { offset: offset, length: buffer.length }; blobs.push(buffer); offset += buffer.length; return at; };

        const heightScale = (heightRes - 1) / size, splatScale = splatRes / size;
        const [hx, hn] = span((x + size / 2) * heightScale, heightRes, Math.ceil(2 * radius * heightScale / nearStep) + 1, nearStep);
        const [hz] = span((z + size / 2) * heightScale, heightRes, hn, nearStep);
        const [sx, sn] = span((x + size / 2) * splatScale, splatRes, Math.ceil(2 * radius * splatScale) + 4);
        const [sz] = span((z + size / 2) * splatScale, splatRes, sn);
        const sameBiome = biomeRes === splatRes;

        const near = { x: hx, z: hz, count: hn, step: nearStep, heights: add(await this.window('terrain', 2, 1, hx, hz, hn, hn, nearStep)) };
        near.ground = { x: sx, z: sz, count: sn, step: 1, splat: add(await this.window('splat', 1, 8, sx, sz, sn, sn)) };
        if (sameBiome) near.ground.biome = add(await this.window('biome', 1, 5, sx, sz, sn, sn));

        const farCount = Math.floor((heightRes - 1) / farStep) + 1, groundCount = Math.floor(splatRes / farGroundStep);
        const far = { x: 0, z: 0, count: farCount, step: farStep, heights: add(await this.window('terrain', 2, 1, 0, 0, farCount, farCount, farStep)) };
        far.ground = { x: 0, z: 0, count: groundCount, step: farGroundStep, splat: add(await this.window('splat', 1, 8, 0, 0, groundCount, groundCount, farGroundStep)) };
        if (sameBiome) far.ground.biome = add(await this.window('biome', 1, 5, 0, 0, groundCount, groundCount, farGroundStep));

        const prefabs = await this.prefabsNear(x, z, radius + 80, 2500);
        const description = Buffer.from(JSON.stringify({
            size: size, heightRes: heightRes, splatRes: splatRes,
            encoding: { offset: -500, range: 1000, scale: 32766 },
            near: near, far: far,
            prefabs: { ...add(prefabs), count: prefabs.length / PREFAB_RECORD_BYTES, bytes: PREFAB_RECORD_BYTES }
        }), 'utf8');
        const head = Buffer.alloc(4);
        head.writeUInt32LE(description.length, 0);
        return Buffer.concat([head, description, ...blobs]);
    }

    async loadPrefabs() {
        if (!this.prefabs) this.prefabs = await Fs.promises.readFile(Path.join(this.directory, 'prefabs.bin'));
        return this.prefabs;
    }

    /* The records of the prefabs within `radius` metres (measured on the ground) of a point. */
    async prefabsNear(x, z, radius, limit = 6000) {
        const all = await this.loadPrefabs();
        const found = [];
        for (let offset = 0; offset + PREFAB_RECORD_BYTES <= all.length; offset += PREFAB_RECORD_BYTES) {
            const dx = all.readFloatLE(offset + 4) - x, dz = all.readFloatLE(offset + 12) - z;
            const distance = dx * dx + dz * dz;
            if (distance <= radius * radius) found.push({ offset: offset, distance: distance });
        }
        found.sort((a, b) => a.distance - b.distance);
        return Buffer.concat(found.slice(0, limit).map((f) => all.subarray(f.offset, f.offset + PREFAB_RECORD_BYTES)));
    }
}

/* Only https addresses of real hosts: the address comes from the game server. */
function acceptable(address) {
    try {
        const url = new URL(address);
        if (url.protocol !== 'https:' || !url.pathname.endsWith('.map')) return false;
        return !/^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(url.hostname) && url.hostname.includes('.');
    }
    catch (e) { return false; }
}

async function prepare(address) {
    const name = Crypto.createHash('sha1').update(address).digest('hex').slice(0, 16);
    const directory = Path.join(MAPS_DIR, name);
    const indexFile = Path.join(directory, 'index.json');

    try {
        const info = JSON.parse(await Fs.promises.readFile(indexFile, 'utf8'));
        if (info.version === INDEX_VERSION) return new WorldMap(directory, info);
    }
    catch (e) { /* not prepared yet */ }

    /* One map at a time is kept: a server changes its map only when it wipes. */
    await Fs.promises.mkdir(MAPS_DIR, { recursive: true });
    for (const entry of await Fs.promises.readdir(MAPS_DIR)) {
        if (entry !== name && !opening.has(entry)) await Fs.promises.rm(Path.join(MAPS_DIR, entry), { recursive: true, force: true });
    }
    await Fs.promises.rm(directory, { recursive: true, force: true });
    await Fs.promises.mkdir(directory, { recursive: true });

    opening.add(name);
    try {
        const packed = Path.join(directory, 'level.map');
        await download(address, packed);
        await unpack(packed, Path.join(directory, 'world.bin'));
        await Fs.promises.rm(packed, { force: true });
        const info = await index(Path.join(directory, 'world.bin'), Path.join(directory, 'prefabs.bin'));
        await Fs.promises.writeFile(indexFile, JSON.stringify(info));
        return new WorldMap(directory, info);
    }
    catch (e) {
        await Fs.promises.rm(directory, { recursive: true, force: true });
        throw e;
    }
    finally { opening.delete(name); }
}

const opening = new Set();

/* The map behind a levelUrl, downloaded and unpacked on first use. */
function open(address) {
    if (!acceptable(address)) return Promise.reject(new Error('no usable map address'));
    let map = opened.get(address);
    if (!map) {
        map = prepare(address);
        map.catch(() => opened.delete(address));
        opened.set(address, map);
        if (opened.size > 4) opened.delete(opened.keys().next().value);
    }
    return map;
}

module.exports = { open, acceptable, lz4Block, unpack, index, WorldMap, PREFAB_RECORD_BYTES };
