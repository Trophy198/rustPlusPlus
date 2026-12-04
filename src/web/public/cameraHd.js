/*
    The 3D camera view.

    The game server does not send video. With a camera subscription of version 2 it sends where the
    camera is and what it can see: a list of entities with their prefab, position and rotation.
    Facepunch publishes the models of those prefabs (glTF files with meshopt geometry and KTX2
    textures) on files.facepunch.com, where the Rust+ app gets them. This module loads the models
    it needs straight from there and draws the scene with three.js.

    It draws on a transparent canvas that lies over the ray picture, so everything there is no
    model for yet (the ground, rocks, trees) still shows in the coarse picture underneath.

    Coordinates: the feed uses Unity's (left-handed, z forward). Here z is negated: a position
    (x, y, z) becomes (x, y, -z) and a rotation quaternion (x, y, z, w) becomes (-x, -y, z, w).
    The models are stored the glTF way, which is Unity with x negated instead (they look along
    +z), so a model is turned half a circle on top of its rotation (see modelRotation). Checked
    against the distances of the ray picture: triangle foundations and rocks only fit this way.

    Players are put together and animated in cameraPlayers.js. The sun casts shadows over the
    ground in front of the camera; the shadow map is drawn again only when something moved.
*/

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { PlayerAssets, PlayerFigure } from './cameraPlayers.js';

const ASSET_BASE = 'https://files.facepunch.com/rustplus/';
const ASSET_BRANCH = 'staging';             /* the only branch the asset store has an index for */
const BASIS_PATH = '/vendor/three/addons/libs/basis/';
const GRADES = ['twigs', 'wood', 'stone', 'metal', 'toptier'];
const DEGREES = Math.PI / 180;
const REFERENCE_FOV = 65;                   /* level-of-detail distances are meant for this field of view */
const MAX_PARALLEL_MODELS = 6;
const MAX_DEPTH = 6;                        /* prefabs made of prefabs made of prefabs ... */

const FILTERS = {
    9728: THREE.NearestFilter, 9729: THREE.LinearFilter,
    9984: THREE.NearestMipmapNearestFilter, 9985: THREE.LinearMipmapNearestFilter,
    9986: THREE.NearestMipmapLinearFilter, 9987: THREE.LinearMipmapLinearFilter
};
const WRAPPINGS = { 33071: THREE.ClampToEdgeWrapping, 33648: THREE.MirroredRepeatWrapping, 10497: THREE.RepeatWrapping };

async function fetchJson(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return response.json();
}

/* Unity rotation in degrees (applied z, then x, then y) -> quaternion in the view's space. */
function rotationFromUnity(x, y, z, scale = DEGREES) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x * scale, y * scale, z * scale, 'YXZ'));
    return q.set(-q.x, -q.y, q.z, q.w);
}

/* The same for placing a model, which looks the other way round (see the top of the file). */
const HALF_TURN = new THREE.Quaternion(0, 1, 0, 0);
function modelRotation(x, y, z) {
    return rotationFromUnity(x, y, z).multiply(HALF_TURN);
}

/* Loads prefab descriptions and models, each only once. */
class Assets {
    constructor(renderer) {
        this.ktx2 = new KTX2Loader().setTranscoderPath(BASIS_PATH).setWorkerLimit(2).detectSupport(renderer);
        this.loader = new GLTFLoader().setKTX2Loader(this.ktx2).setMeshoptDecoder(MeshoptDecoder);
        this.textures = new Map();      /* texture address and sampler -> Promise<Texture | null> */
        this.models = new Map();        /* model address -> Promise<Object3D | null> */
        this.shards = new Map();        /* shard number -> Promise<{ prefab id: description }> */
        this.manifest = null;
        this.opening = null;
        this.queue = [];
        this.running = 0;
        this.loading = 0;
        this.failed = 0;

        /* Many models use the same textures. Replace the loader's own handling, which would
           transcode and upload a texture once per model file, with one that shares them. */
        this.loader.register((parser) => ({
            name: 'KHR_texture_basisu',
            loadTexture: (index) => this.sharedTexture(parser, index)
        }));
    }

    sharedTexture(parser, index) {
        const json = parser.json, definition = json.textures[index];
        const extension = definition.extensions && definition.extensions.KHR_texture_basisu;
        if (!extension) return null;

        const source = json.images[extension.source];
        if (!source || typeof source.uri !== 'string' || source.uri.startsWith('data:')) {
            return parser.loadTextureImage(index, extension.source, this.ktx2);
        }

        const sampler = (json.samplers || [])[definition.sampler] || {};
        const address = new URL(source.uri, new URL(parser.options.path || '', location.href)).href;
        const key = `${address}|${sampler.magFilter}|${sampler.minFilter}|${sampler.wrapS}|${sampler.wrapT}`;

        let texture = this.textures.get(key);
        if (!texture) {
            texture = this.ktx2.loadAsync(address).then((loaded) => {
                loaded.flipY = false;
                loaded.name = source.uri;
                loaded.magFilter = FILTERS[sampler.magFilter] || THREE.LinearFilter;
                loaded.minFilter = FILTERS[sampler.minFilter] || THREE.LinearMipmapLinearFilter;
                if (loaded.mipmaps && loaded.mipmaps.length <= 1 && loaded.minFilter !== THREE.NearestFilter) loaded.minFilter = THREE.LinearFilter;
                loaded.wrapS = WRAPPINGS[sampler.wrapS] || THREE.RepeatWrapping;
                loaded.wrapT = WRAPPINGS[sampler.wrapT] || THREE.RepeatWrapping;
                loaded.anisotropy = 4;
                return loaded;
            }).catch(() => null);
            this.textures.set(key, texture);
        }
        return texture;
    }

    /* Pick the newest published set of models that is not newer than the game server's build. */
    open(buildDate = 0) {
        if (!this.opening) {
            this.opening = (async () => {
                const index = await fetchJson(`${ASSET_BASE}${ASSET_BRANCH}.json`, { cache: 'no-cache' });
                const build = (buildDate > 0 && index.builds.find((b) => b.date <= buildDate)) || index.builds[0];
                if (!build) throw new Error('The asset store lists no builds.');
                this.manifest = await fetchJson(ASSET_BASE + build.manifest);
            })();
            this.opening.catch(() => { this.opening = null; });
        }
        return this.opening;
    }

    async prefab(id) {
        await this.open();
        const shards = this.manifest.prefabShards || [];
        if (shards.length === 0) return null;
        const number = Number(id) % shards.length;

        let shard = this.shards.get(number);
        if (!shard) {
            shard = fetchJson(ASSET_BASE + shards[number]).then((json) => json.prefabs || {});
            shard.catch(() => this.shards.delete(number));
            this.shards.set(number, shard);
        }
        return (await shard)[id] || null;
    }

    /* A few downloads at a time, so that opening a camera does not start hundreds at once. */
    schedule(task) {
        return new Promise((resolve) => {
            const run = async () => {
                this.running++;
                try { resolve(await task()); }
                catch (e) { resolve(null); }
                finally { this.running--; const next = this.queue.shift(); if (next) next(); }
            };
            if (this.running < MAX_PARALLEL_MODELS) run(); else this.queue.push(run);
        });
    }

    model(url) {
        let model = this.models.get(url);
        if (!model) {
            this.loading++;
            model = this.schedule(async () => {
                const gltf = await this.loader.loadAsync(ASSET_BASE + url);
                /* Some meshes exist only to cast a shadow (a simpler shape than what is drawn),
                   and some materials say that they cast none. */
                gltf.scene.traverse((node) => {
                    if (!node.isMesh) return;
                    const materials = Array.isArray(node.material) ? node.material : [node.material];
                    const marked = (name) => materials.some((m) => m && m.userData && m.userData.gltfExtensions && m.userData.gltfExtensions[name]);
                    if (marked('RUST_shadowOnly')) {
                        node.material = SHADOW_ONLY;
                        node.userData.shadowOnly = true;
                        node.castShadow = true;
                    }
                    else {
                        node.castShadow = !marked('RUST_noShadow');
                        node.receiveShadow = true;
                    }
                });
                return gltf.scene;
            }).then((scene) => {
                this.loading--;
                if (!scene) this.failed++;
                return scene;
            });
            this.models.set(url, model);
        }
        return model;
    }

    /*
        Build the model of a prefab: its own mesh at the level of detail that suits the distance,
        plus the prefabs it is made of. A building block is listed once and names a different
        prefab for each grade and skin.
    */
    async instantiate(prefabId, options, depth = 0) {
        let prefab = await this.prefab(prefabId);
        if (!prefab) return null;

        if (prefab.variants && options.grade !== undefined && GRADES[options.grade]) {
            const grade = GRADES[options.grade];
            const variant = (options.skin && prefab.variants[`${grade}:${options.skin}`]) || prefab.variants[grade];
            const other = variant ? await this.prefab(variant) : null;
            if (other) prefab = other;
        }

        const group = new THREE.Group();
        const within = (l) => l.maxDistance === null || l.maxDistance === undefined || options.distance < l.maxDistance;
        const lods = prefab.lods || (prefab.animated && prefab.animated.lods) || [];
        if (lods.length > 0) {
            const lod = lods.find(within) || lods[lods.length - 1];
            const scene = await this.model(lod.url);
            if (scene) group.add(scene.clone());
        }

        /*
            Larger things (rocks, cliffs, monuments) come in parts. A part may exist once per biome
            (snowy rock in the arctic, red rock in the desert). From far away a monument is one
            merged model (kind 'hlod') that stands in for the parts that name it.
        */
        if (prefab.parts) {
            const biome = options.biome || 'temperate';
            const merged = new Set();
            for (const part of prefab.parts) {
                if (part.kind === 'hlod' && options.distance > (part.hlodDistance || 0)) merged.add(part.hlod);
            }
            const wanted = prefab.parts.filter((part) => {
                if (part.kind === 'hlod') return merged.has(part.hlod);
                if (part.hlod !== undefined && merged.has(part.hlod)) return false;
                if (part.kind === 'interior' && options.distance > 60) return false;
                if (part.biomes && !part.biomes.includes(biome)) return false;
                return (part.lods || []).some(within);
            });
            const scenes = await Promise.all(wanted.map((part) => this.model(part.lods.find(within).url)));
            for (const scene of scenes) if (scene) group.add(scene.clone());
        }

        if (depth < MAX_DEPTH) {
            const parts = [...(prefab.children || [])];
            /* Optional parts (the steps of a foundation, ...): one bit of the model state each. */
            (prefab.conditionalModels || []).forEach((part, bit) => {
                if (options.modelState === undefined || (options.modelState >> BigInt(bit)) & 1n) parts.push(part);
            });

            const built = await Promise.all(parts.map((part) => this.instantiate(part.id, { distance: options.distance, biome: options.biome }, depth + 1)));
            built.forEach((child, i) => {
                if (!child) return;
                const part = parts[i];
                if (part.p) child.position.fromArray(part.p);
                if (part.r) child.quaternion.fromArray(part.r);
                if (part.s) child.scale.fromArray(part.s);
                group.add(child);
            });
        }
        return group.children.length > 0 ? group : null;
    }
}

/*
    The ground. The map file gives, per cell, a height, how much of each of eight ground types
    (dirt, snow, sand, rock, grass, forest, stones, gravel) lies there, and the biome. Each ground
    type has a tiling texture and a tint per biome; the shader mixes them the way the cell says.
*/
const BIOMES = ['Arid', 'Temperate', 'Tundra', 'Arctic', 'Jungle'];

/*
    The material of meshes that only cast a shadow. They take part in a frame only when the shadow
    map is drawn again (`visible`), and in the picture itself they are then drawn with nothing in
    them: their geometry is emptied for the moment and filled again after the frame.
*/
const SHADOW_ONLY = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
const emptied = [];
SHADOW_ONLY.visible = false;
SHADOW_ONLY.onBeforeRender = (renderer, scene, camera, geometry) => {
    if (geometry.userData.kept) return;
    geometry.userData.kept = [geometry.drawRange.start, geometry.drawRange.count];
    geometry.setDrawRange(0, 0);
    emptied.push(geometry);
};
function refill() {
    for (const geometry of emptied) { geometry.setDrawRange(geometry.userData.kept[0], geometry.userData.kept[1]); geometry.userData.kept = null; }
    emptied.length = 0;
}
const SHADOW_SPAN = 90;             /* metres from the middle of the shadowed area to its edge */
const SHADOW_REACH = SHADOW_SPAN * 1.6; /* nothing farther from the camera than this lies in the shadowed area */
const SHADOW_SIZE = 2048;           /* shadow map, pixels across */
const SHADOW_INTERVAL = 100;        /* at most one new shadow map per this many ms */
const SUN_DISTANCE = 400;
const GROUND_LAYERS = 8;

class Landscape {
    constructor(assets) {
        this.assets = assets;
        this.group = new THREE.Group();
        this.layers = null;         /* Promise<{ textures, tints, tiling }> */
    }

    /* The ground textures and their settings, from the asset store's description of the world. */
    groundLayers() {
        if (!this.layers) {
            this.layers = (async () => {
                await this.assets.open();
                const environment = await fetchJson(ASSET_BASE + this.assets.manifest.environment);
                const terrain = environment.terrain[0], splats = terrain.config.Splats;
                const tints = [], tiling = [];
                for (let i = 0; i < GROUND_LAYERS; i++) {
                    for (const biome of BIOMES) {
                        const c = (splats[i] && splats[i][`${biome}Color`]) || [0.5, 0.5, 0.5];
                        tints.push(new THREE.Vector3(c[0], c[1], c[2]));
                    }
                    tiling.push((splats[i] && splats[i].SplatTiling) || 4.5);
                }
                const textures = await Promise.all(terrain.layers.slice(0, GROUND_LAYERS).map((layer) =>
                    this.assets.ktx2.loadAsync(ASSET_BASE + layer.albedoHeight).then((texture) => {
                        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
                        texture.anisotropy = 8;
                        return texture;
                    })));
                return { textures: textures, tints: tints, tiling: tiling };
            })();
            this.layers.catch(() => { this.layers = null; });
        }
        return this.layers;
    }

    /* Layer-after-layer bytes -> a texture with four of the layers in its channels. */
    static channels(bytes, count, first, layers) {
        const cells = count * count, data = new Uint8Array(cells * 4);
        for (let layer = 0; layer < 4; layer++) {
            if (first + layer >= layers) break;
            const from = (first + layer) * cells;
            for (let i = 0; i < cells; i++) data[4 * i + layer] = bytes[from + i];
        }
        const texture = new THREE.DataTexture(data, count, count, THREE.RGBAFormat);
        texture.magFilter = texture.minFilter = THREE.LinearFilter;
        texture.needsUpdate = true;
        return texture;
    }

    material(world, ground, layers) {
        const description = world.description;
        const splat = world.bytes(ground.splat);
        const biome = ground.biome
            ? Landscape.channels(world.bytes(ground.biome), ground.count, 0, 5)
            : new THREE.DataTexture(new Uint8Array([0, 255, 0, 0]), 1, 1, THREE.RGBAFormat);
        biome.needsUpdate = true;

        const uniforms = {
            uSplat0: { value: Landscape.channels(splat, ground.count, 0, 8) },
            uSplat1: { value: Landscape.channels(splat, ground.count, 4, 8) },
            uBiome: { value: biome },
            uTint: { value: layers.tints },
            uTiling: { value: layers.tiling },
            uMapSize: { value: description.size },
            uSplatRes: { value: description.splatRes },
            uWindow: { value: new THREE.Vector4(ground.x, ground.z, ground.step, ground.count) }
        };
        layers.textures.forEach((texture, i) => { uniforms[`uLayer${i}`] = { value: texture }; });

        const numbers = [...Array(GROUND_LAYERS).keys()];
        const declarations = `
            varying vec3 vGround;
            uniform sampler2D uSplat0; uniform sampler2D uSplat1; uniform sampler2D uBiome;
            ${numbers.map((i) => `uniform sampler2D uLayer${i};`).join(' ')}
            uniform vec3 uTint[${GROUND_LAYERS * BIOMES.length}]; uniform float uTiling[${GROUND_LAYERS}];
            uniform float uMapSize; uniform float uSplatRes; uniform vec4 uWindow;`;
        const blend = `{
            vec2 unity = vec2(vGround.x, -vGround.z);
            vec2 cell = (unity + uMapSize * 0.5) / uMapSize * uSplatRes;
            vec2 st = ((cell - 0.5 - uWindow.xy) / uWindow.z + 0.5) / uWindow.w;
            vec4 s0 = texture(uSplat0, st), s1 = texture(uSplat1, st), biome = texture(uBiome, st);
            float jungle = max(0.0, 1.0 - (biome.r + biome.g + biome.b + biome.a));
            float total = max(0.001, dot(s0, vec4(1.0)) + dot(s1, vec4(1.0)));
            float weights[8];
            weights[0] = s0.r; weights[1] = s0.g; weights[2] = s0.b; weights[3] = s0.a;
            weights[4] = s1.r; weights[5] = s1.g; weights[6] = s1.b; weights[7] = s1.a;
            /* Far away the tiling would show as a pattern: fade to the textures' broad look. */
            float far = smoothstep(60.0, 260.0, length(vGround - cameraPosition));
            vec3 ground = vec3(0.0);
            ${numbers.map((i) => `{
                vec3 tint = uTint[${i * 5}] * biome.r + uTint[${i * 5 + 1}] * biome.g + uTint[${i * 5 + 2}] * biome.b + uTint[${i * 5 + 3}] * biome.a + uTint[${i * 5 + 4}] * jungle;
                vec3 close = texture(uLayer${i}, unity / uTiling[${i}]).rgb;
                vec3 broad = texture(uLayer${i}, unity / (uTiling[${i}] * 9.0)).rgb;
                ground += weights[${i}] * tint * mix(close, broad, far);
            }`).join('\n')}
            diffuseColor.rgb = ground / total * 2.0;
        }`;

        const material = new THREE.MeshStandardMaterial({ roughness: 0.95, metalness: 0 });
        material.onBeforeCompile = (shader) => {
            Object.assign(shader.uniforms, uniforms);
            shader.vertexShader = shader.vertexShader
                .replace('#include <common>', '#include <common>\nvarying vec3 vGround;')
                .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGround = (modelMatrix * vec4(transformed, 1.0)).xyz;');
            shader.fragmentShader = shader.fragmentShader
                .replace('#include <common>', `#include <common>\n${declarations}`)
                .replace('#include <map_fragment>', blend);
        };
        return material;
    }

    /* A grid of heights -> a mesh. `skip(x0, z0, x1, z1)` leaves out cells (world metres). */
    geometry(world, part, lift, skip) {
        const { size, heightRes, encoding } = world.description;
        const count = part.count, heights = world.shorts(part.heights);
        const positions = new Float32Array(count * count * 3);
        const metres = (cell) => cell / (heightRes - 1) * size - size / 2;

        for (let j = 0, k = 0; j < count; j++) {
            const z = metres(part.z + j * part.step);
            for (let i = 0; i < count; i++, k++) {
                positions[3 * k] = metres(part.x + i * part.step);
                positions[3 * k + 1] = heights[k] / encoding.scale * encoding.range + encoding.offset + lift;
                positions[3 * k + 2] = -z;
            }
        }

        const indices = new Uint32Array((count - 1) * (count - 1) * 6);
        let n = 0;
        for (let j = 0; j < count - 1; j++) {
            for (let i = 0; i < count - 1; i++) {
                const a = j * count + i, b = a + 1, c = a + count, d = c + 1;
                if (skip && skip(positions[3 * a], -positions[3 * a + 2], positions[3 * d], -positions[3 * d + 2])) continue;
                indices[n++] = a; indices[n++] = b; indices[n++] = c;
                indices[n++] = b; indices[n++] = d; indices[n++] = c;
            }
        }

        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geometry.setIndex(new THREE.BufferAttribute(indices.subarray(0, n), 1));
        geometry.computeVertexNormals();
        return geometry;
    }

    async build(world) {
        const layers = await this.groundLayers();
        const { size, heightRes } = world.description, near = world.description.near, far = world.description.far;
        const metres = (cell) => cell / (heightRes - 1) * size - size / 2;

        /* The coarse map lies a little lower and has a hole where the detailed ground is. */
        const margin = far.step * size / (heightRes - 1);
        const x0 = metres(near.x) + margin, x1 = metres(near.x + near.count - 1) - margin;
        const z0 = metres(near.z) + margin, z1 = metres(near.z + near.count - 1) - margin;
        const inside = (ax, az, bx, bz) => ax >= x0 && bx <= x1 && az >= z0 && bz <= z1;

        const ground = new THREE.Mesh(this.geometry(world, near, 0, null), this.material(world, near.ground, layers));
        ground.receiveShadow = true;
        this.group.add(ground);
        this.group.add(new THREE.Mesh(this.geometry(world, far, -2, inside), this.material(world, far.ground, layers)));

        const water = new THREE.Mesh(new THREE.PlaneGeometry(size * 6, size * 6),
            new THREE.MeshStandardMaterial({ color: 0x1c5468, roughness: 0.12, metalness: 0, transparent: true, opacity: 0.9 }));
        water.rotation.x = -Math.PI / 2;
        this.group.add(water);
        return this.group;
    }
}

/* Unpack what /api/camera/world sends (see RustMap.patch in the bot). */
function parseWorld(buffer) {
    const length = new DataView(buffer).getUint32(0, true), base = 4 + length;
    return {
        description: JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length))),
        bytes: (at) => new Uint8Array(buffer, base + at.offset, at.length),
        shorts: (at) => new Uint16Array(buffer.slice(base + at.offset, base + at.offset + at.length)),
        view: (at) => new DataView(buffer, base + at.offset, at.length)
    };
}

/* The biome that dominates at a place (Unity x and z), from the coarse map: 'arctic', ... */
function biomeLookup(world) {
    const { size, splatRes, far } = world.description, ground = far.ground;
    if (!ground.biome) return () => 'temperate';
    const bytes = world.bytes(ground.biome), count = ground.count, cells = count * count;
    return (x, z) => {
        const i = Math.max(0, Math.min(count - 1, Math.round(((x + size / 2) / size * splatRes - 0.5) / ground.step)));
        const j = Math.max(0, Math.min(count - 1, Math.round(((z + size / 2) / size * splatRes - 0.5) / ground.step)));
        let best = 1, most = -1;
        for (let layer = 0; layer < BIOMES.length; layer++) {
            const amount = bytes[layer * cells + j * count + i];
            if (amount > most) { most = amount; best = layer; }
        }
        return BIOMES[best].toLowerCase();
    };
}

const SKY_VERTEX = `
    varying vec3 vDirection;
    void main() {
        vDirection = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`;
const SKY_FRAGMENT = `
    uniform vec3 uTop; uniform vec3 uHorizon;
    varying vec3 vDirection;
    void main() {
        float height = clamp(vDirection.y, 0.0, 1.0);
        gl_FragColor = vec4(mix(uHorizon, uTop, pow(height, 0.42)), 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
    }`;

/*
    Trees. There are thousands within sight, so each kind of tree is drawn as one instanced mesh
    per part of its model instead of one object per tree.
*/
const TREE_BYTES = 9;
const DETAIL_DISTANCE = [10, 40, 90, 180, 600]; /* a distance that stands for each step of detail() */

class Forest {
    constructor(view) {
        this.view = view;
        this.group = new THREE.Group();
        this.cells = new Map();     /* cell index -> [{ prefab, x, y, z, yaw, scale }] (Unity coordinates) */
        this.timer = null;
        this.build = 0;
    }

    add(message) {
        const half = message.gridSize * message.cellSize / 2;
        for (const cell of message.cells || []) {
            const binary = atob(cell.d || ''), bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const data = new DataView(bytes.buffer);
            const x0 = (cell.i % message.gridSize) * message.cellSize - half, z0 = Math.floor(cell.i / message.gridSize) * message.cellSize - half;

            const trees = [];
            for (let o = 0; o + TREE_BYTES <= bytes.length; o += TREE_BYTES) {
                const prefab = cell.p[data.getUint8(o)];
                if (!prefab) continue;
                trees.push({
                    prefab: prefab,
                    x: x0 + data.getUint16(o + 1, true) / 65535 * message.cellSize,
                    z: z0 + data.getUint16(o + 3, true) / 65535 * message.cellSize,
                    y: data.getUint16(o + 5, true) / 65535 * 1000 - 500,
                    yaw: data.getUint8(o + 7) / 256 * 360,
                    scale: data.getUint8(o + 8) / 255 * 4
                });
            }
            this.cells.set(cell.i, trees);
        }
        this.schedule();
    }

    schedule(delay = 400) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.rebuild(), delay);
    }

    clear() {
        clearTimeout(this.timer);
        this.build++;
        this.cells.clear();
        this.empty(this.group);
    }

    empty(group) {
        for (const mesh of group.children) mesh.dispose();
        group.clear();
    }

    async rebuild() {
        const build = ++this.build, view = this.view;
        if (!view.pose) return this.schedule(1000);

        /* Sort the trees by what they will be drawn with: prefab, level of detail, biome. */
        const kinds = new Map();
        const matrix = new THREE.Matrix4(), position = new THREE.Vector3(), scale = new THREE.Vector3();
        for (const trees of this.cells.values()) {
            for (const tree of trees) {
                position.set(tree.x, tree.y, -tree.z);
                const detail = view.detail(position), biome = view.biomeAt ? view.biomeAt(tree.x, tree.z) : 'temperate';
                /* Only trees that can stand in the shadowed area cast shadows. */
                const shade = position.distanceToSquared(view.pose.position) < SHADOW_REACH * SHADOW_REACH;
                const key = `${tree.prefab}|${detail}|${biome}|${shade}`;
                let kind = kinds.get(key);
                if (!kind) { kind = { prefab: tree.prefab, detail: detail, biome: biome, shade: shade, matrices: [] }; kinds.set(key, kind); }
                matrix.compose(position, modelRotation(0, tree.yaw, 0), scale.setScalar(tree.scale || 1));
                kind.matrices.push(matrix.clone());
            }
        }

        const next = new THREE.Group();
        const placed = new THREE.Matrix4();
        await Promise.all([...kinds.values()].map(async (kind) => {
            const template = await view.assets.instantiate(kind.prefab, { distance: DETAIL_DISTANCE[kind.detail], biome: kind.biome }).catch(() => null);
            if (!template || this.build !== build) return;
            template.updateMatrixWorld(true);
            template.traverse((node) => {
                if (!node.isMesh || !node.visible) return;
                if (node.userData.shadowOnly && !kind.shade) return;
                const mesh = new THREE.InstancedMesh(node.geometry, node.material, kind.matrices.length);
                mesh.castShadow = kind.shade && node.castShadow;
                mesh.receiveShadow = node.receiveShadow;
                kind.matrices.forEach((tree, i) => mesh.setMatrixAt(i, placed.multiplyMatrices(tree, node.matrixWorld)));
                mesh.instanceMatrix.needsUpdate = true;
                next.add(mesh);
            });
        }));
        if (this.build !== build) return this.empty(next);

        this.empty(this.group);
        this.group.add(...next.children);
        view.shadowsChanged = true;
        view.report();
    }

    count() {
        let count = 0;
        for (const trees of this.cells.values()) count += trees.length;
        return count;
    }
}

/* A person-sized figure, until players get their real models. */
function standIn() {
    const material = new THREE.MeshStandardMaterial({ color: 0xb98466, roughness: 0.85, metalness: 0 });
    const cloth = new THREE.MeshStandardMaterial({ color: 0x4b4a3f, roughness: 0.95, metalness: 0 });
    const group = new THREE.Group();
    const legs = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.62, 4, 10), cloth); legs.position.y = 0.48;
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.42, 4, 10), material); torso.position.y = 1.18;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 14, 10), material); head.position.y = 1.66;
    group.add(legs, torso, head);
    for (const part of group.children) part.castShadow = true;
    return group;
}

/* 0 at night, 1 at noon. */
function daylight(hour) {
    return Math.max(0, Math.sin(Math.PI * (hour - 6.5) / 13));
}

export class HdView {
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.onStatus = options.onStatus || (() => {});
        this.renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
        this.renderer.setClearColor(0x000000, 0);
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 1;

        /* Shadows are drawn again only when something that casts one has changed. */
        this.renderer.shadowMap.enabled = true;
        this.renderer.shadowMap.autoUpdate = false;
        this.shadowsChanged = true;
        this.shadowTime = 0;

        this.assets = new Assets(this.renderer);
        this.players = new PlayerAssets(this.assets, ASSET_BASE);
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(REFERENCE_FOV, 16 / 9, 0.1, 1200);
        this.camera.rotation.order = 'YXZ';

        this.sun = new THREE.DirectionalLight(0xffffff, 3);
        this.sunDirection = new THREE.Vector3(0.3, 0.9, 0.3).normalize();
        this.sun.castShadow = true;
        this.sun.shadow.mapSize.set(SHADOW_SIZE, SHADOW_SIZE);
        this.sun.shadow.bias = -0.00008;
        this.sun.shadow.normalBias = 0.1;
        Object.assign(this.sun.shadow.camera, { left: -SHADOW_SPAN, right: SHADOW_SPAN, top: SHADOW_SPAN, bottom: -SHADOW_SPAN, near: 1, far: SUN_DISTANCE * 2 });
        this.sun.shadow.camera.updateProjectionMatrix();
        this.sky = new THREE.HemisphereLight(0xbcd4ff, 0x6b5a45, 1);
        this.scene.add(this.sun, this.sun.target, this.sky);
        this.scene.environment = this.skyReflection();

        /* With the terrain loaded the view is a whole scene with its own sky; until then it is
           see-through and shows the ray picture underneath. */
        this.dome = new THREE.Mesh(new THREE.SphereGeometry(7000, 32, 16), new THREE.ShaderMaterial({
            side: THREE.BackSide, depthWrite: false, fog: false,
            uniforms: { uTop: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() } },
            vertexShader: SKY_VERTEX, fragmentShader: SKY_FRAGMENT
        }));
        this.dome.renderOrder = -1;
        this.dome.frustumCulled = false;
        this.worldGroup = null;         /* terrain, water and the map's own prefabs */
        this.biomeAt = null;            /* (x, z) -> biome name, once the terrain is loaded */
        this.worldKey = null;

        this.forest = new Forest(this);
        this.scene.add(this.forest.group);

        this.entities = new Map();      /* entity id -> { data, group, key, build } */
        this.pose = null;               /* where the camera should be */
        this.detailed = null;           /* the direction levels of detail were last chosen for */
        this.placed = false;
        this.enabled = true;
        this.hour = -1;
        this.lastStatus = '';
        this.last = performance.now();
        this.frame = requestAnimationFrame(() => this.tick());
    }

    /* Something for shiny surfaces to reflect: a plain sky over plain ground. */
    skyReflection() {
        const geometry = new THREE.SphereGeometry(50, 24, 12);
        const colours = [], position = geometry.attributes.position;
        const top = new THREE.Color(0x6f9fe8), horizon = new THREE.Color(0xdfe8f0), ground = new THREE.Color(0x5a4c3c), colour = new THREE.Color();
        for (let i = 0; i < position.count; i++) {
            const height = position.getY(i) / 50;
            if (height >= 0) colour.copy(horizon).lerp(top, Math.min(1, height * 1.6));
            else colour.copy(horizon).lerp(ground, Math.min(1, -height * 6));
            colours.push(colour.r, colour.g, colour.b);
        }
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
        const scene = new THREE.Scene();
        scene.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));
        const generator = new THREE.PMREMGenerator(this.renderer);
        const texture = generator.fromScene(scene, 0.04).texture;
        generator.dispose(); geometry.dispose();
        return texture;
    }

    resize(width, height, ratio = 1) {
        this.renderer.setPixelRatio(Math.min(2, ratio));
        this.renderer.setSize(width, height, false);
        this.camera.aspect = width / Math.max(1, height);
        this.camera.updateProjectionMatrix();
    }

    setEnabled(enabled) {
        this.enabled = enabled;
        this.canvas.style.display = enabled ? '' : 'none';
    }

    /*
        Load the terrain and the map's prefabs around the camera from the bot (`address` answers
        with what RustMap.patch packs). The camera may not have reported its position yet, so
        a failed attempt is repeated a few times.
    */
    async loadWorld(address, attempt = 0) {
        const key = this.worldKey = address;
        try {
            const response = await fetch(address);
            if (this.worldKey !== key) return;
            if (!response.ok) {
                if (attempt < 5) setTimeout(() => { if (this.worldKey === key) this.loadWorld(address, attempt + 1); }, 3000);
                return;
            }
            const world = parseWorld(await response.arrayBuffer());
            const landscape = new Landscape(this.assets);
            const group = await landscape.build(world);
            if (this.worldKey !== key) return;

            this.dropWorld();
            this.worldKey = key;
            this.worldGroup = group;
            this.scene.add(group, this.dome);
            this.scene.fog = new THREE.FogExp2(0xffffff, 0.00075);
            this.camera.far = 9000;
            this.camera.updateProjectionMatrix();
            const hour = this.hour; this.hour = -1; this.light(hour < 0 ? 12 : hour);
            this.biomeAt = biomeLookup(world);
            this.shadowsChanged = true;
            this.forest.schedule();
            this.mapPrefabs(world, group, key);
            /* Entities were built before the biome was known: rebuild the ones it matters for. */
            for (const entry of this.entities.values()) { entry.key = ''; this.upsert(entry.data); }
        }
        catch (e) { console.warn('camera terrain:', e); }
    }

    /* Rocks, cliffs, monuments: what the map itself places, nearest first. */
    async mapPrefabs(world, group, key) {
        const at = world.description.prefabs, view = world.view(at);
        const place = async (i) => {
            const o = i * at.bytes, float = (n) => view.getFloat32(o + 4 + 4 * n, true);
            const position = new THREE.Vector3(float(0), float(1), -float(2));
            const model = await this.assets.instantiate(view.getUint32(o, true), {
                distance: this.distance(position), biome: this.biomeAt(float(0), float(2))
            }).catch(() => null);
            if (!model || this.worldKey !== key) return;
            model.position.copy(position);
            model.quaternion.copy(modelRotation(float(3), float(4), float(5)));
            model.scale.set(float(6), float(7), float(8));
            group.add(model);
            this.shadowsChanged = true;
        };
        for (let i = 0; i < at.count && this.worldKey === key; i += 12) {
            await Promise.all([...Array(Math.min(12, at.count - i)).keys()].map((k) => place(i + k)));
        }
    }

    dropWorld() {
        this.worldKey = null;
        if (!this.worldGroup) return;
        this.worldGroup.traverse((node) => {
            if (node.isMesh && node.geometry && node.geometry.attributes.position.count > 20000) node.geometry.dispose();
        });
        this.scene.remove(this.worldGroup, this.dome);
        this.scene.fog = null;
        this.worldGroup = null;
        this.biomeAt = null;
    }

    /* Another camera: forget what the last one saw. Loaded models stay in memory. */
    reset() {
        this.dropWorld();
        this.forest.clear();
        for (const entry of this.entities.values()) { this.scene.remove(entry.group); if (entry.figure) entry.figure.dispose(); }
        this.entities.clear();
        this.shadowsChanged = true;
        this.pose = null;
        this.detailed = null;
        this.placed = false;
        this.report();
    }

    /* A 'camera:trees' message. */
    trees(message) {
        this.forest.add(message);
    }

    /* A 'camera:view' message, or the same thing made up from what the page already knows. */
    view(message) {
        /* Zooming changes how much detail things need. */
        const zoomed = this.pose && Math.abs((message.fov || REFERENCE_FOV) - this.pose.fov) > 0.5;
        this.pose = {
            position: new THREE.Vector3(message.position[0], message.position[1], -message.position[2]),
            quaternion: rotationFromUnity(message.rotation[0], message.rotation[1], message.rotation[2], 1),
            fov: message.fov || REFERENCE_FOV
        };
        this.pose.forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.pose.quaternion);
        /* Zoomed in, only what is in the picture needs more detail, so turning the camera changes what does. */
        const turned = this.pose.fov < REFERENCE_FOV - 1 && this.detailed && this.pose.forward.angleTo(this.detailed) > this.pose.fov * DEGREES * 0.4;
        if (!this.detailed || zoomed || turned) this.detailed = this.pose.forward.clone();
        if (message.hour !== undefined) this.light(message.hour);

        if (message.all) {
            const keep = new Set(message.entities.map((e) => e.id));
            for (const id of [...this.entities.keys()]) if (!keep.has(id)) this.remove(id);
        }
        for (const entity of message.entities || []) this.upsert(entity);
        for (const id of message.removed || []) this.remove(id);
        if (zoomed || turned) {
            for (const entry of this.entities.values()) this.upsert(entry.data);
            this.forest.schedule();
        }
        this.report();
    }

    remove(id) {
        const entry = this.entities.get(id);
        if (!entry) return;
        entry.build++;
        if (entry.figure) entry.figure.dispose();
        this.scene.remove(entry.group);
        this.entities.delete(id);
        this.shadowsChanged = true;
    }

    upsert(data) {
        let entry = this.entities.get(data.id);
        if (!entry) {
            entry = { data: data, group: new THREE.Group(), key: '', build: 0, placed: false };
            this.entities.set(data.id, entry);
            this.scene.add(entry.group);
        }
        /* A player's speed is not in the feed: take it from how far the player got since the last update. */
        if (data.player) {
            const now = performance.now(), seconds = (now - (entry.seen || 0)) / 1000;
            if (entry.seen && seconds > 0.02 && seconds < 1) {
                entry.velocity = [(data.p[0] - entry.data.p[0]) / seconds, (data.p[2] - entry.data.p[2]) / seconds];
            }
            entry.seen = now;
        }
        entry.data = data;

        const before = entry.target, turned = entry.group.quaternion.clone();
        entry.target = new THREE.Vector3(data.p[0], data.p[1], -data.p[2]);
        const rotation = data.r || [0, 0, 0];
        entry.group.quaternion.copy(modelRotation(rotation[0], rotation[1], rotation[2]));
        entry.group.scale.setScalar(data.s || 1);
        if (!before || before.distanceToSquared(entry.target) > 1e-6 || Math.abs(turned.dot(entry.group.quaternion)) < 0.999999) this.shadowsChanged = true;
        if (!entry.placed) { entry.group.position.copy(entry.target); entry.placed = true; }

        const key = data.player ? 'player' : `${data.prefab}|${data.grade}|${data.skin}|${data.ms}|${this.detail(entry.target)}`;
        if (key !== entry.key) { entry.key = key; this.build(entry); }
        else if (entry.figure) this.outfit(entry);
    }

    /* Keep a player's figure in step with the feed: clothes, level of detail, what is in hand. */
    outfit(entry) {
        const figure = entry.figure, player = entry.data.player || {};
        figure.state = entry.data;
        figure.dress(this.distance(entry.target));

        const held = player.heldPrefab || 0;
        if (held === entry.held) return;
        entry.held = held;
        if (!held) return figure.hold(0);
        this.assets.prefab(held).then((prefab) => {
            if (entry.held !== held || entry.figure !== figure) return;
            figure.hold(held, prefab, (id) => this.assets.instantiate(id, { distance: 0 }).catch(() => null));
        }).catch(() => {});
    }

    /* How far away something counts as for choosing a level of detail: zooming in brings it closer. */
    distance(position) {
        if (!this.pose) return 0;
        const distance = position.distanceTo(this.pose.position);
        const zoom = Math.tan(this.pose.fov * DEGREES / 2) / Math.tan(REFERENCE_FOV * DEGREES / 2);
        if (zoom > 0.97 || distance < 15) return distance * Math.min(1, zoom);

        /* Zoomed in: what is outside the picture (with a margin, for turning) stays as far as it is. */
        const forward = this.detailed || this.pose.forward;
        const along = (position.x - this.pose.position.x) * forward.x + (position.y - this.pose.position.y) * forward.y + (position.z - this.pose.position.z) * forward.z;
        const margin = Math.min(1.4, this.pose.fov * DEGREES * 1.6 + 0.1);
        return along > distance * Math.cos(margin) ? distance * zoom : distance;
    }

    /* Coarse steps, so a model is rebuilt only when it would really change. */
    detail(position) {
        const distance = this.distance(position);
        return distance < 20 ? 0 : distance < 60 ? 1 : distance < 120 ? 2 : distance < 250 ? 3 : 4;
    }

    async build(entry) {
        const build = ++entry.build, data = entry.data;
        let model = null;
        try {
            if (data.player) {
                try {
                    await this.players.open();
                    if (entry.build !== build) return;
                    if (entry.figure) entry.figure.dispose();
                    entry.figure = new PlayerFigure(this.players, data, this.distance(entry.target));
                    entry.held = 0;
                    this.outfit(entry);
                    model = entry.figure.object;
                }
                catch (e) { console.warn('camera player:', e); entry.figure = null; model = standIn(); }
            }
            else {
                model = await this.assets.instantiate(data.prefab, {
                    grade: data.grade, skin: data.skin, distance: this.distance(entry.target),
                    biome: this.biomeAt ? this.biomeAt(data.p[0], data.p[2]) : undefined,
                    modelState: data.ms !== undefined ? BigInt(data.ms) : (data.category === 'building' ? 0n : undefined)
                });
            }
        }
        catch (e) { model = null; }

        if (entry.build !== build) return;      /* removed or changed while loading */
        entry.group.clear();
        if (model) entry.group.add(model);
        entry.missing = !model;
        this.shadowsChanged = true;
        this.report();
    }

    light(hour) {
        if (Math.abs(hour - this.hour) < 0.02) return;
        this.hour = hour;
        const day = daylight(hour), angle = Math.PI * (hour - 6.5) / 13;

        this.sunDirection.set(Math.cos(angle), Math.max(0.15, Math.sin(angle)), 0.35).normalize();
        this.shadowsChanged = true;
        this.sun.color.setHSL(0.09 + 0.03 * day, 0.55 - 0.45 * Math.min(1, day * 1.8), 0.5 + 0.45 * Math.min(1, day * 1.8));
        this.sun.intensity = day > 0 ? 0.8 + 3.4 * Math.pow(day, 0.6) : 0.5;      /* moonlight */
        if (day <= 0) this.sun.color.set(0x8fa6d8);
        this.sky.intensity = 0.5 + 0.1 * day;                /* little light in the shade, so that shadows show */
        this.sky.color.set(day > 0 ? 0xbcd4ff : 0x5a6f9c);
        this.scene.environmentIntensity = 0.2 + 0.3 * day;

        /* Sky: deep blue over a pale horizon by day, orange at the edges of the day, dark at night. */
        const glow = Math.max(0, 1 - Math.abs(day - 0.12) / 0.2) * (day > 0 ? 1 : 0);
        const top = this.dome.material.uniforms.uTop.value, horizon = this.dome.material.uniforms.uHorizon.value;
        top.setRGB(0.012, 0.017, 0.035).lerp(new THREE.Color().setRGB(0.16, 0.34, 0.74), Math.min(1, day * 2.2));
        horizon.setRGB(0.03, 0.04, 0.07).lerp(new THREE.Color().setRGB(0.6, 0.74, 0.9), Math.min(1, day * 2.2));
        horizon.lerp(new THREE.Color().setRGB(0.95, 0.5, 0.22), glow * 0.7);
        if (this.scene.fog) this.scene.fog.color.copy(horizon);
    }

    report() {
        let shown = 0, waiting = 0;
        for (const entry of this.entities.values()) {
            if (entry.group.children.length > 0) shown++;
            else if (!entry.missing) waiting++;
        }
        const trees = this.forest.count();
        const status = waiting > 0 || this.assets.loading > 0
            ? `loading models ${shown}/${shown + waiting}`
            : `${shown} models` + (trees > 0 ? `, ${trees} trees` : '') + (this.worldGroup ? ', terrain' : '');
        if (status !== this.lastStatus) { this.lastStatus = status; this.onStatus(status); }
    }

    tick() {
        this.frame = requestAnimationFrame(() => this.tick());
        const now = performance.now(), dt = Math.min(1, (now - this.last) / 1000);
        this.last = now;
        if (!this.enabled || !this.pose) return;

        /* The feed updates ten times a second; glide between updates. */
        const ease = this.placed ? 1 - Math.exp(-dt * 14) : 1;
        this.camera.position.lerp(this.pose.position, ease);
        this.camera.quaternion.slerp(this.pose.quaternion, ease);
        if (Math.abs(this.camera.fov - this.pose.fov) > 0.01) {
            this.camera.fov += (this.pose.fov - this.camera.fov) * ease;
            this.camera.updateProjectionMatrix();
        }
        this.placed = true;

        for (const entry of this.entities.values()) {
            if (entry.target && entry.group.position.distanceToSquared(entry.target) > 1e-6) {
                entry.group.position.lerp(entry.target, ease);
                this.shadowsChanged = true;
            }
            if (entry.figure) {
                /* Which way the player moves, as the player sees it. A player who is not reported any more stands still. */
                const still = now - (entry.seen || 0) > 500, velocity = still || !entry.velocity ? [0, 0] : entry.velocity;
                const yaw = ((entry.data.r || [0, 0, 0])[1] || 0) * DEGREES, sin = Math.sin(yaw), cos = Math.cos(yaw);
                entry.figure.update(dt, {
                    forward: velocity[0] * sin + velocity[1] * cos,
                    right: velocity[0] * cos - velocity[1] * sin,
                    speed: Math.hypot(velocity[0], velocity[1])
                });
                if (!entry.figure.lying) this.shadowsChanged = true;
            }
        }
        this.dome.position.copy(this.camera.position);
        SHADOW_ONLY.visible = this.aimSun(now);
        this.renderer.render(this.scene, this.camera);
        refill();
    }

    /*
        The shadow map covers a square of ground in front of the camera. It moves in whole pixels of
        the map, so that shadows do not crawl when the camera turns, and it is drawn again only
        when something changed, and not more often than a few times a second. Says whether it will be.
    */
    aimSun(now) {
        const forward = this.camera.getWorldDirection(new THREE.Vector3());
        forward.y = 0;
        if (forward.lengthSq() > 1e-6) forward.normalize();
        const middle = this.camera.position.clone().addScaledVector(forward, SHADOW_SPAN * 0.6);

        const toSun = this.sunDirection;
        const right = new THREE.Vector3(0, 1, 0).cross(toSun).normalize(), up = toSun.clone().cross(right);
        const pixel = 2 * SHADOW_SPAN / SHADOW_SIZE;
        const a = Math.round(middle.dot(right) / pixel) * pixel, b = Math.round(middle.dot(up) / pixel) * pixel, c = Math.round(middle.dot(toSun) / 8) * 8;
        const target = new THREE.Vector3().addScaledVector(right, a).addScaledVector(up, b).addScaledVector(toSun, c);

        if (target.distanceToSquared(this.sun.target.position) > 1e-8 || this.sun.position.distanceToSquared(target.clone().addScaledVector(toSun, SUN_DISTANCE)) > 1e-6) {
            this.sun.target.position.copy(target);
            this.sun.position.copy(target).addScaledVector(toSun, SUN_DISTANCE);
            this.shadowsChanged = true;
        }
        if (!this.shadowsChanged || now - this.shadowTime < SHADOW_INTERVAL) return false;
        this.shadowsChanged = false;
        this.shadowTime = now;
        this.renderer.shadowMap.needsUpdate = true;
        return true;
    }

    dispose() {
        cancelAnimationFrame(this.frame);
        this.reset();
        this.renderer.dispose();
    }
}

/* The page's own script is not a module: hand the view over and say that it is ready. */
window.CameraHd = { HdView: HdView, supported: () => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; } } };
window.dispatchEvent(new Event('camerahd'));
