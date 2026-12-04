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
    Names for the prefab ids in the camera feed (AppCameraView).

    A prefab id is a hash of the prefab's path. Facepunch publishes the table the Rust+ app uses to
    draw the camera view: an index per branch, a manifest per game build, and the prefabs split over
    shards (prefab id modulo the number of shards). Only path and category are kept here.

    Everything is fetched on demand and kept in memory; a failed download is retried later and the
    feed simply shows prefab ids until then.
*/

const BASE_URL = 'https://files.facepunch.com/rustplus/';
const BRANCH = 'staging';   /* the branch the Rust+ web app itself falls back to */
const MANIFEST_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const RETRY_AFTER_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20000;

let manifest = null;            /* { loadedAt, shardUrls: [], itemByPrefab: Map<prefabId, itemId> } */
let manifestPromise = null;
let manifestFailedAt = 0;
const shards = new Map();       /* shard index -> Promise<Map<prefabId, { name, category }>> | Map */
const prefabs = new Map();      /* prefabId -> { name, category } | null (unknown) */

async function fetchJson(path) {
    const response = await fetch(new URL(path, BASE_URL), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
}

/* "assets/prefabs/weapons/ak47u/ak47u.entity.prefab" -> "ak47u" */
function nameFromPath(path) {
    const file = `${path}`.split('/').pop().replace(/\.prefab$/i, '');
    return file.replace(/\.(entity|deployed|worldmodel|item)$/i, '').replace(/[_.](deployed|entity)$/i, '') || file;
}

function loadManifest() {
    const now = Date.now();
    if (manifest && now - manifest.loadedAt < MANIFEST_MAX_AGE_MS) return Promise.resolve(manifest);
    if (manifestPromise) return manifestPromise;
    if (now - manifestFailedAt < RETRY_AFTER_MS) return Promise.resolve(manifest);

    manifestPromise = (async () => {
        try {
            const index = await fetchJson(`${BRANCH}.json`);
            const build = index && Array.isArray(index.builds) ? index.builds[0] : null;
            if (!build || !build.manifest) throw new Error('asset index has no builds');

            if (!manifest || manifest.source !== build.manifest) {
                const data = await fetchJson(build.manifest);
                const itemByPrefab = new Map();
                for (const [itemId, prefabId] of Object.entries(data.items || {})) itemByPrefab.set(Number(prefabId), itemId);

                manifest = {
                    source: build.manifest,
                    loadedAt: now,
                    shardUrls: Array.isArray(data.prefabShards) ? data.prefabShards : [],
                    itemByPrefab: itemByPrefab
                };
                shards.clear();
                prefabs.clear();
            }
            else manifest.loadedAt = now;
        }
        catch (e) {
            manifestFailedAt = Date.now();
        }
        manifestPromise = null;
        return manifest;
    })();
    return manifestPromise;
}

function loadShard(current, index) {
    if (shards.has(index)) return Promise.resolve(shards.get(index));

    const promise = fetchJson(current.shardUrls[index]).then((data) => {
        const entries = new Map();
        for (const [id, prefab] of Object.entries((data && data.prefabs) || {})) {
            if (!prefab || !prefab.path) continue;
            entries.set(Number(id), { name: nameFromPath(prefab.path), category: prefab.category || 'other' });
        }
        if (manifest === current) shards.set(index, entries);
        return entries;
    }).catch(() => {
        /* Try again on a later lookup. */
        if (shards.get(index) === promise) shards.delete(index);
        return null;
    });

    shards.set(index, promise);
    return promise;
}

/* Known right now, without waiting: { name, category }, null (not in the table) or undefined. */
function peek(prefabId) {
    return prefabs.get(Number(prefabId));
}

/* Resolve prefab ids. Returns Map<prefabId, { name, category }> with the ones that have a name. */
async function lookup(prefabIds) {
    const found = new Map();
    const current = await loadManifest();
    if (!current || current.shardUrls.length === 0) return found;

    const wanted = [...new Set([...prefabIds].map(Number))].filter((id) => Number.isFinite(id) && id > 0);
    const needed = new Set(wanted.filter((id) => !prefabs.has(id)).map((id) => id % current.shardUrls.length));
    const loaded = new Map();
    await Promise.all([...needed].map(async (index) => loaded.set(index, await loadShard(current, index))));

    for (const id of wanted) {
        if (!prefabs.has(id)) {
            const shard = loaded.get(id % current.shardUrls.length);
            if (!shard) continue;                       /* shard failed to load: unknown for now */
            prefabs.set(id, shard.get(id) || null);
        }
        const prefab = prefabs.get(id);
        if (prefab) found.set(id, prefab);
    }
    return found;
}

/* Item id (as a string) whose model is this prefab, or null. Needs the manifest to be loaded. */
function itemForPrefab(prefabId) {
    return manifest ? (manifest.itemByPrefab.get(Number(prefabId)) || null) : null;
}

module.exports = { lookup, peek, itemForPrefab, nameFromPath };
