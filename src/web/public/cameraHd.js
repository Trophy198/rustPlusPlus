/*
    The 3D camera view.

    The game server does not send video. With a camera subscription of version 2 it sends where the
    camera is and what it can see: a list of entities with their prefab, position and rotation.
    Facepunch publishes the models of those prefabs (glTF files with meshopt geometry and KTX2
    textures) on files.facepunch.com, where the Rust+ app gets them. This module loads the models
    it needs straight from there and draws the scene with three.js.

    It draws on a transparent canvas that lies over the ray picture, so everything there is no
    model for yet (the ground, rocks, trees) still shows in the coarse picture underneath.

    Coordinates: the feed uses Unity's (left-handed, z forward). The models are stored the glTF way,
    which is Unity with z negated. So a position (x, y, z) becomes (x, y, -z) and a rotation
    quaternion (x, y, z, w) becomes (-x, -y, z, w).
*/

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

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

/* Unity rotation in degrees (applied z, then x, then y) -> quaternion in the models' space. */
function rotationFromUnity(x, y, z, scale = DEGREES) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x * scale, y * scale, z * scale, 'YXZ'));
    return q.set(-q.x, -q.y, q.z, q.w);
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
                gltf.scene.traverse((node) => { if (node.isMesh) { node.frustumCulled = true; } });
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
        const lods = prefab.lods || (prefab.animated && prefab.animated.lods) || [];
        if (lods.length > 0) {
            const lod = lods.find((l) => l.maxDistance === null || l.maxDistance === undefined || options.distance < l.maxDistance) || lods[lods.length - 1];
            const scene = await this.model(lod.url);
            if (scene) group.add(scene.clone());
        }

        if (depth < MAX_DEPTH) {
            const parts = [...(prefab.children || [])];
            /* Optional parts (the steps of a foundation, ...): one bit of the model state each. */
            (prefab.conditionalModels || []).forEach((part, bit) => {
                if (options.modelState === undefined || (options.modelState >> bit) & 1) parts.push(part);
            });

            const built = await Promise.all(parts.map((part) => this.instantiate(part.id, { distance: options.distance }, depth + 1)));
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

/* A person-sized figure, until players get their real models. */
function standIn() {
    const material = new THREE.MeshStandardMaterial({ color: 0xb98466, roughness: 0.85, metalness: 0 });
    const cloth = new THREE.MeshStandardMaterial({ color: 0x4b4a3f, roughness: 0.95, metalness: 0 });
    const group = new THREE.Group();
    const legs = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.62, 4, 10), cloth); legs.position.y = 0.48;
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.2, 0.42, 4, 10), material); torso.position.y = 1.18;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.115, 14, 10), material); head.position.y = 1.66;
    group.add(legs, torso, head);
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

        this.assets = new Assets(this.renderer);
        this.scene = new THREE.Scene();
        this.camera = new THREE.PerspectiveCamera(REFERENCE_FOV, 16 / 9, 0.1, 1200);
        this.camera.rotation.order = 'YXZ';

        this.sun = new THREE.DirectionalLight(0xffffff, 3);
        this.sky = new THREE.HemisphereLight(0xbcd4ff, 0x6b5a45, 1);
        this.scene.add(this.sun, this.sun.target, this.sky);
        this.scene.environment = this.skyReflection();

        this.entities = new Map();      /* entity id -> { data, group, key, build } */
        this.pose = null;               /* where the camera should be */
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

    /* Another camera: forget what the last one saw. Loaded models stay in memory. */
    reset() {
        for (const entry of this.entities.values()) this.scene.remove(entry.group);
        this.entities.clear();
        this.pose = null;
        this.placed = false;
        this.report();
    }

    /* A 'camera:view' message, or the same thing made up from what the page already knows. */
    view(message) {
        this.pose = {
            position: new THREE.Vector3(message.position[0], message.position[1], -message.position[2]),
            quaternion: rotationFromUnity(message.rotation[0], message.rotation[1], message.rotation[2], 1),
            fov: message.fov || REFERENCE_FOV
        };
        if (message.hour !== undefined) this.light(message.hour);

        if (message.all) {
            const keep = new Set(message.entities.map((e) => e.id));
            for (const id of [...this.entities.keys()]) if (!keep.has(id)) this.remove(id);
        }
        for (const entity of message.entities || []) this.upsert(entity);
        for (const id of message.removed || []) this.remove(id);
        this.report();
    }

    remove(id) {
        const entry = this.entities.get(id);
        if (!entry) return;
        entry.build++;
        this.scene.remove(entry.group);
        this.entities.delete(id);
    }

    upsert(data) {
        let entry = this.entities.get(data.id);
        if (!entry) {
            entry = { data: data, group: new THREE.Group(), key: '', build: 0, placed: false };
            this.entities.set(data.id, entry);
            this.scene.add(entry.group);
        }
        entry.data = data;

        entry.target = new THREE.Vector3(data.p[0], data.p[1], -data.p[2]);
        const rotation = data.r || [0, 0, 0];
        entry.group.quaternion.copy(rotationFromUnity(rotation[0], rotation[1], rotation[2]));
        entry.group.scale.setScalar(data.s || 1);
        if (!entry.placed) { entry.group.position.copy(entry.target); entry.placed = true; }

        const key = data.player ? 'player' : `${data.prefab}|${data.grade}|${data.skin}|${data.ms}|${this.detail(entry.target)}`;
        if (key !== entry.key) { entry.key = key; this.build(entry); }
    }

    /* How far away something counts as for choosing a level of detail: zooming in brings it closer. */
    distance(position) {
        if (!this.pose) return 0;
        const zoom = Math.tan(this.pose.fov * DEGREES / 2) / Math.tan(REFERENCE_FOV * DEGREES / 2);
        return position.distanceTo(this.pose.position) * zoom;
    }

    /* Coarse steps, so a model is rebuilt only when it would really change. */
    detail(position) {
        const distance = this.distance(position);
        return distance < 20 ? 0 : distance < 60 ? 1 : distance < 120 ? 2 : 3;
    }

    async build(entry) {
        const build = ++entry.build, data = entry.data;
        let model = null;
        try {
            if (data.player) model = standIn();
            else {
                model = await this.assets.instantiate(data.prefab, {
                    grade: data.grade, skin: data.skin, distance: this.distance(entry.target),
                    modelState: data.ms !== undefined ? Number(BigInt(data.ms) & 0xffffffffn) : undefined
                });
            }
        }
        catch (e) { model = null; }

        if (entry.build !== build) return;      /* removed or changed while loading */
        entry.group.clear();
        if (model) entry.group.add(model);
        entry.missing = !model;
        this.report();
    }

    light(hour) {
        if (Math.abs(hour - this.hour) < 0.02) return;
        this.hour = hour;
        const day = daylight(hour), angle = Math.PI * (hour - 6.5) / 13;

        this.sun.position.set(Math.cos(angle), Math.max(0.15, Math.sin(angle)), 0.35).normalize().multiplyScalar(100);
        this.sun.color.setHSL(0.09 + 0.03 * day, 0.55 - 0.45 * Math.min(1, day * 1.8), 0.5 + 0.45 * Math.min(1, day * 1.8));
        this.sun.intensity = day > 0 ? 0.6 + 2.6 * Math.pow(day, 0.6) : 0.25;
        if (day <= 0) this.sun.color.set(0x8fa6d8);
        this.sky.intensity = 0.45 + 0.9 * day;
        this.sky.color.set(day > 0 ? 0xbcd4ff : 0x5a6f9c);
        this.scene.environmentIntensity = 0.2 + 0.8 * day;
    }

    report() {
        let shown = 0, waiting = 0;
        for (const entry of this.entities.values()) {
            if (entry.group.children.length > 0) shown++;
            else if (!entry.missing) waiting++;
        }
        const status = waiting > 0 || this.assets.loading > 0 ? `loading models ${shown}/${shown + waiting}` : `${shown} models`;
        if (status !== this.lastStatus) { this.lastStatus = status; this.onStatus(status); }
    }

    tick() {
        this.frame = requestAnimationFrame(() => this.tick());
        const now = performance.now(), dt = Math.min(0.1, (now - this.last) / 1000);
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
            if (entry.target && entry.group.position.distanceToSquared(entry.target) > 1e-6) entry.group.position.lerp(entry.target, ease);
        }
        this.sun.target.position.copy(this.camera.position);
        this.sun.position.add(this.camera.position);
        this.renderer.render(this.scene, this.camera);
        this.sun.position.sub(this.camera.position);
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
