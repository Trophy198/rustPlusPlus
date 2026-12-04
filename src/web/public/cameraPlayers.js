/*
    Players in the 3D camera view.

    A player is put together from pieces that share one skeleton: the body parts the feed lists
    (head, torso, legs, hands, hair, each in the look of the player's skin set) and one model
    per worn item. Clothes say which body parts they cover, so those are left out.

    The asset store describes how players move the way the game does: a list of animation
    clips (kept in binary files), blend trees that mix clips by speed and direction, and "modes"
    that replace clips, for example with the ones for holding a rifle. This is a small animator on
    top of that description: it picks one body state from what the feed says about the player
    (standing, ducked, asleep, wounded, seated, swimming, crawling, on a ladder), mixes that
    state's clips, and lays the arms of a hold pose over it when the player has something in hand.
    There are no transitions between states and no gestures.

    Clip file ("RCLP", version 1), little endian:
        uint32 magic, uint32 version, uint32 length of a JSON text, the JSON { bones: [paths], clips: [names] },
        then per clip (4-byte aligned): float32 seconds per time unit, uint32 channel count, and per channel
            uint16 bone, uint8 kind (0 position, else rotation), uint32 key count,
            key times as uint16 (4-byte aligned after), then the values:
            positions as 3 float32 each, rotations as 4 int16 each (value / 32767, 4-byte aligned after).
*/

import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

const CLIP_MAGIC = 0x504c4352;
const LOD_BIAS = 2.5;               /* the listed distances are meant for a small picture */

export const Pose = { Standing: 0, Ducked: 1, Sleeping: 2, Wounded: 3, Mounted: 4, Swimming: 5 };
const Flag = { Ducked: 1, OnLadder: 32, Aiming: 128, Relaxed: 1024, Crawling: 4096 };
const Param = { Forward: 0, Right: 1, Aiming: 4, Speed: 5, WaterLevel: 7, Ducked: 8, MountPose: 23, RelaxFloat: 57 };
const BodyState = { Swim: 0, Crouch: 1, Walk: 2, Climbing: 3, Crawling: 4, Sitting: 14 };
const HandsState = { Idle: 21, IdleCrouched: 22 };

const align = (offset) => (offset + 3) & ~3;

function parseClips(buffer) {
    const view = new DataView(buffer);
    if (view.getUint32(0, true) !== CLIP_MAGIC || view.getUint32(4, true) !== 1) throw new Error('unknown clip file');
    const length = view.getUint32(8, true);
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 12, length)));

    let at = align(12 + length);
    const clips = header.clips.map(() => {
        const unit = view.getFloat32(at, true), count = view.getUint32(at + 4, true);
        at += 8;
        const channels = [];
        for (let c = 0; c < count; c++) {
            const bone = view.getUint16(at, true), rotation = view.getUint8(at + 2) !== 0, keys = view.getUint32(at + 4, true);
            at += 8;
            const times = new Float32Array(keys);
            for (let k = 0; k < keys; k++) times[k] = view.getUint16(at + 2 * k, true) * unit;
            at = align(at + 2 * keys);

            const values = new Float32Array(keys * (rotation ? 4 : 3));
            if (rotation) {
                for (let k = 0; k < values.length; k++) values[k] = view.getInt16(at + 2 * k, true) / 32767;
                at = align(at + 2 * values.length);
            }
            else {
                for (let k = 0; k < values.length; k++) values[k] = view.getFloat32(at + 4 * k, true);
                at += 4 * values.length;
            }
            channels.push({ bone: bone, rotation: rotation, times: times, values: values });
        }
        return channels;
    });
    return { bones: header.bones, clips: clips };
}

/* What every player shares: the manifest's description, the skeleton and the loaded clips. */
export class PlayerAssets {
    constructor(assets, base) {
        this.assets = assets;       /* the model loader of the 3D view */
        this.base = base;
        this.data = null;           /* manifest.player */
        this.rig = null;            /* { names, paths, index by name, rest positions and rotations } */
        this.files = new Map();     /* clip file number -> parsed file, or null while loading */
        this.slots = null;          /* clip number -> its place within its file */
        this.opening = null;
    }

    open() {
        if (!this.opening) {
            this.opening = (async () => {
                await this.assets.open();
                this.data = this.assets.manifest.player;
                if (!this.data || !this.data.rig) throw new Error('the asset store has no player');

                const scene = await this.assets.model(this.data.rig);
                if (!scene) throw new Error('no player skeleton');
                const names = [], paths = [], parents = [], positions = [], rotations = [];
                const walk = (node, path, parent) => {
                    const index = names.length;
                    names.push(node.name); paths.push(path); parents.push(parent);
                    positions.push(node.position.clone()); rotations.push(node.quaternion.clone());
                    for (const child of node.children) walk(child, `${path}/${child.name}`, index);
                };
                /* Bone paths start below the model's root node. */
                const root = scene.getObjectByName('player_model') || scene.children[0];
                for (const child of root.children) walk(child, child.name, -1);
                this.rig = { names: names, paths: paths, parents: parents, index: new Map(names.map((n, i) => [n, i])), positions: positions, rotations: rotations };

                const seen = new Map();
                this.slots = this.data.animator.clips.map((clip) => {
                    const slot = seen.get(clip.file) || 0;
                    seen.set(clip.file, slot + 1);
                    return slot;
                });
            })();
            this.opening.catch(() => { this.opening = null; });
        }
        return this.opening;
    }

    /* The channels of a clip as rig bone numbers, or null while its file is on the way. */
    clip(number) {
        const clip = this.data.animator.clips[number];
        if (!clip) return null;
        if (!this.files.has(clip.file)) {
            this.files.set(clip.file, null);
            fetch(this.base + this.data.animator.files[clip.file])
                .then((response) => { if (!response.ok) throw new Error('clip file'); return response.arrayBuffer(); })
                .then((buffer) => {
                    const file = parseClips(buffer);
                    const byPath = new Map(this.rig.paths.map((p, i) => [p, i]));
                    const bones = file.bones.map((path) => (byPath.has(path) ? byPath.get(path) : -1));
                    for (const channels of file.clips) for (const channel of channels) channel.bone = bones[channel.bone];
                    this.files.set(clip.file, file);
                })
                .catch(() => { /* stays null: the clip is simply not played */ });
        }
        const file = this.files.get(clip.file);
        const channels = file ? file.clips[this.slots[number]] : null;
        return channels ? { channels: channels, length: clip.length || 1 } : null;
    }

    wearable(itemId, female) {
        const key = `${itemId}`;
        return (female && this.data.femaleWearables && this.data.femaleWearables[key]) || this.data.wearables[key] || null;
    }
}

/* Weights of the children of a blend tree over one value. */
function blend1d(children, value, weights) {
    weights.fill(0, 0, children.length);
    if (children.length === 0) return;
    if (value <= children[0].at) { weights[0] = 1; return; }
    const last = children.length - 1;
    if (value >= children[last].at) { weights[last] = 1; return; }
    for (let i = 0; i < last; i++) {
        const a = children[i].at, b = children[i + 1].at;
        if (value >= a && value <= b) {
            const t = b > a ? (value - a) / (b - a) : 0;
            weights[i] += 1 - t; weights[i + 1] += t;
            return;
        }
    }
}

/* Weights over two values: every other child limits how much a child may count (gradient bands). */
function blend2d(children, x, y, weights) {
    const count = children.length;
    let total = 0;
    for (let i = 0; i < count; i++) {
        const [ax, ay] = children[i].at;
        let weight = 1;
        for (let j = 0; j < count && weight > 0; j++) {
            if (j === i) continue;
            const dx = children[j].at[0] - ax, dy = children[j].at[1] - ay, length = dx * dx + dy * dy;
            if (length <= 0) continue;
            weight = Math.min(weight, 1 - ((x - ax) * dx + (y - ay) * dy) / length);
        }
        weights[i] = Math.max(0, weight);
        total += weights[i];
    }
    if (total > 0) { for (let i = 0; i < count; i++) weights[i] /= total; return; }
    weights.fill(0, 0, count); weights[0] = 1;
}

const scratchQ = new THREE.Quaternion(), scratchQ2 = new THREE.Quaternion(), scratchQ3 = new THREE.Quaternion();
const AXIS_X = new THREE.Vector3(1, 0, 0);
const MAX_LOOK = 70;                /* degrees up or down */
const LOOK_SIGN = 1;                /* looking down is a positive pitch in the feed */

export class PlayerFigure {
    /* `state` is what the feed says about the player (the page keeps it up to date). */
    constructor(shared, state, distance) {
        this.shared = shared;
        this.state = state;
        this.object = new THREE.Group();
        /* The player's models look along +z; everything else in the view looks along -z. */
        this.object.rotation.y = Math.PI;
        this.skeletons = [];            /* per loaded piece: bones in rig order (or undefined) */
        this.params = new Float32Array(shared.data.animator.params.length);
        this.phase = [0, 0];            /* how far along the body and the hands animation are, 0..1 */
        this.held = null;               /* { prefab, object } */
        this.disposed = false;
        this.lying = false;             /* asleep or wounded: hardly moves */
        this.looks = '';

        const count = shared.rig.names.length;
        this.position = new Float32Array(count * 3);
        this.rotation = new Float32Array(count * 4);
        this.weightP = new Float32Array(count);
        this.weightR = new Float32Array(count);
        this.layerPosition = new Float32Array(count * 3);
        this.layerRotation = new Float32Array(count * 4);
        this.handsMask = this.mask(shared.data.animator.layers[1]);

        /* A bare skeleton to hang things in the hands on: pieces come and go with the distance. */
        this.ready = shared.assets.model(shared.data.rig).then((scene) => {
            if (!scene || this.disposed) return;
            this.frame = cloneSkinned(scene);
            this.object.add(this.frame);
            this.skeletons.push(this.bonesOf(this.frame));
        });
        this.dress(distance);
    }

    mask(layer) {
        if (!layer || !layer.mask) return null;
        const byPath = new Map(this.shared.rig.paths.map((p, i) => [p, i]));
        const mask = new Uint8Array(this.shared.rig.names.length);
        for (const path of layer.mask) if (byPath.has(path)) mask[byPath.get(path)] = 1;
        return mask;
    }

    bonesOf(object) {
        const bones = [];
        object.traverse((node) => {
            const index = this.shared.rig.index.get(node.name);
            if (index !== undefined && !node.isMesh && bones[index] === undefined) bones[index] = node;
        });
        return bones;
    }

    /* The models this player is made of, for the distance: body parts not covered by clothes, then the clothes. */
    pieces() {
        const data = this.shared.data, player = this.state.player || {};
        const set = data.body.skinSets[`${player.skinSet}`] || Object.values(data.body.skinSets)[0];
        const worn = (player.items || []).map((item) => this.shared.wearable(item, set && set.female)).filter(Boolean);
        const hideSkin = worn.reduce((mask, w) => mask | (w.removeSkin || 0), 0);
        const hideHair = worn.reduce((mask, w) => mask | (w.removeHair || 0), 0);

        /* Without a list of body parts: the ones made for this skin. */
        let parts = player.parts || [];
        if (parts.length === 0 && set) {
            parts = Object.keys(data.body.parts).filter((id) => {
                const part = data.body.parts[id];
                return part.slot !== 'hair' && part.looks[set[part.slot === 'head' ? 'head' : 'body']];
            });
        }

        const lods = [];
        for (const id of parts) {
            const part = data.body.parts[`${id}`];
            if (!part || (part.removedBy & (part.slot === 'hair' ? hideHair : hideSkin)) !== 0) continue;
            const look = set && set[part.slot === 'head' ? 'head' : 'body'];
            const models = (look && part.looks[look]) || Object.values(part.looks)[0];
            if (models) lods.push(models);
        }
        for (const wearable of worn) if (wearable.lods) lods.push(wearable.lods);
        return lods;
    }

    /* (Re)build the body and clothes. Called again when the clothes or the distance change. */
    dress(distance) {
        const urls = this.pieces().map((lods) => (lods.find((l) => l.max === undefined || l.max === null || distance < l.max * LOD_BIAS) || lods[lods.length - 1]).url);
        const looks = urls.join('|');
        if (looks === this.looks) return;
        this.looks = looks;
        const build = this.build = (this.build || 0) + 1;

        Promise.all(urls.map((url) => this.shared.assets.model(url))).then((scenes) => {
            if (this.disposed || this.build !== build) return;
            const pieces = scenes.filter(Boolean).map((scene) => {
                const piece = cloneSkinned(scene);
                piece.traverse((node) => { if (node.isSkinnedMesh) { node.frustumCulled = false; node.castShadow = true; node.receiveShadow = true; } });
                return piece;
            });
            for (const old of this.dressed || []) this.object.remove(old);
            this.dressed = pieces;
            this.skeletons = (this.frame ? [this.bonesOf(this.frame)] : []).concat(pieces.map((piece) => this.bonesOf(piece)));
            for (const piece of pieces) this.object.add(piece);
        });
    }

    /* Put what the player holds into the hand, or where it hangs when it is put away.
       `description` is the prefab's entry in the asset store, `load(prefabId)` builds its model. */
    hold(prefabId, description, load) {
        const wanted = prefabId && description && description.held ? prefabId : 0;
        if ((this.held ? this.held.prefab : 0) === wanted) return;
        if (this.held && this.held.object && this.held.object.parent) this.held.object.parent.remove(this.held.object);
        this.held = wanted ? { prefab: wanted, object: null, info: description.held, away: null } : null;
        if (!wanted) return;

        const held = this.held;
        Promise.all([load(wanted), this.ready]).then(([model]) => {
            if (!model || this.disposed || this.held !== held || !this.frame) return;
            held.object = model;
        });
    }

    /* Keep the held thing on the right bone. */
    carry(away, hidden) {
        const held = this.held;
        if (!held || !held.object || !this.frame) return;
        if (held.away !== away) {
            held.away = away;
            const place = away ? held.info.holster : { bone: held.info.bone || 'r_prop' };
            const bone = place && this.frame.getObjectByName(place.bone);
            if (held.object.parent) held.object.parent.remove(held.object);
            if (bone) {
                held.object.position.fromArray(place.p || [0, 0, 0]);
                held.object.quaternion.fromArray(place.r || [0, 0, 0, 1]);
                bone.add(held.object);
            }
        }
        held.object.visible = !hidden;
    }

    /* Bend the back so that the player looks up or down (`angle` in radians, around the model's x axis). */
    bend(angle) {
        const rig = this.shared.rig, chain = ['spine1', 'spine2', 'spine3', 'spine4'];
        const turn = scratchQ.setFromAxisAngle(AXIS_X, angle / chain.length);
        for (const name of chain) {
            const bone = rig.index.get(name);
            if (bone === undefined) continue;
            /* The rotation of everything above this bone, in the model's own space. */
            const above = scratchQ2.set(0, 0, 0, 1);
            for (let up = rig.parents[bone]; up >= 0; up = rig.parents[up]) above.premultiply(scratchQ3.fromArray(this.rotation, up * 4));
            const local = scratchQ3.fromArray(this.rotation, bone * 4);
            /* local' = above^-1 * turn * above * local */
            local.premultiply(above).premultiply(turn).premultiply(above.invert());
            local.toArray(this.rotation, bone * 4);
        }
    }

    /* Collect the clips of a motion (a clip number or a blend tree) with their weights. */
    collect(motion, weight, speed, replace, out) {
        if (weight <= 0.001 || motion === undefined || motion === null) return;
        if (typeof motion === 'number') {
            out.push({ clip: replace && replace.has(motion) ? replace.get(motion) : motion, weight: weight, speed: speed });
            return;
        }
        const children = motion.children || [];
        const weights = new Float32Array(children.length);
        if (motion.tree === '1d') blend1d(children, this.params[motion.param] || 0, weights);
        else blend2d(children, this.params[motion.param] || 0, this.params[motion.paramY] || 0, weights);
        children.forEach((child, i) => this.collect(child.motion, weight * weights[i], speed * (child.speed === undefined ? 1 : child.speed), replace, out));
    }

    /* Mix the clips of one layer into layerPosition / layerRotation. `slot` keeps the layer's place in time. */
    evaluate(motion, replace, slot, dt) {
        const list = [];
        this.collect(motion, 1, 1, replace, list);
        const playing = list.map((item) => ({ ...item, data: this.shared.clip(item.clip) })).filter((item) => item.data);
        this.weightP.fill(0); this.weightR.fill(0);
        if (playing.length === 0) return false;

        /* Clips of different lengths stay in step: all are at the same fraction of their length. */
        let rate = 0, total = 0;
        for (const item of playing) { rate += item.weight * Math.abs(item.speed) / item.data.length; total += item.weight; }
        this.phase[slot] = (this.phase[slot] + dt * (total > 0 ? rate / total : 0)) % 1;

        const lp = this.layerPosition, lr = this.layerRotation;
        for (const item of playing) {
            const time = (item.speed < 0 ? 1 - this.phase[slot] : this.phase[slot]) * item.data.length;
            for (const channel of item.data.channels) {
                const bone = channel.bone;
                if (bone < 0 || channel.times.length === 0) continue;

                const times = channel.times, values = channel.values;
                let hi = 1;
                if (times.length === 1 || time <= times[0]) hi = 0;
                else { while (hi < times.length - 1 && times[hi] < time) hi++; }
                const lo = Math.max(0, hi - 1);
                const t = hi === lo || times[hi] === times[lo] ? 0 : Math.min(1, Math.max(0, (time - times[lo]) / (times[hi] - times[lo])));

                if (channel.rotation) {
                    scratchQ.fromArray(values, lo * 4);
                    if (t > 0) scratchQ.slerp(scratchQ2.fromArray(values, hi * 4), t);
                    const first = this.weightR[bone] === 0;
                    /* q and -q are the same rotation: add them up on the same side. */
                    const sign = !first && (lr[bone * 4] * scratchQ.x + lr[bone * 4 + 1] * scratchQ.y + lr[bone * 4 + 2] * scratchQ.z + lr[bone * 4 + 3] * scratchQ.w) < 0 ? -1 : 1;
                    const w = item.weight * sign;
                    if (first) { lr[bone * 4] = 0; lr[bone * 4 + 1] = 0; lr[bone * 4 + 2] = 0; lr[bone * 4 + 3] = 0; }
                    lr[bone * 4] += scratchQ.x * w; lr[bone * 4 + 1] += scratchQ.y * w; lr[bone * 4 + 2] += scratchQ.z * w; lr[bone * 4 + 3] += scratchQ.w * w;
                    this.weightR[bone] += item.weight;
                }
                else {
                    if (this.weightP[bone] === 0) { lp[bone * 3] = 0; lp[bone * 3 + 1] = 0; lp[bone * 3 + 2] = 0; }
                    for (let k = 0; k < 3; k++) lp[bone * 3 + k] += (values[lo * 3 + k] + (values[hi * 3 + k] - values[lo * 3 + k]) * t) * item.weight;
                    this.weightP[bone] += item.weight;
                }
            }
        }
        return true;
    }

    /* Lay the evaluated layer over the pose, for the bones in the mask (all without one). */
    combine(mask) {
        for (let bone = 0; bone < this.weightP.length; bone++) {
            if (mask && !mask[bone]) continue;
            if (this.weightP[bone] > 0) {
                for (let k = 0; k < 3; k++) this.position[bone * 3 + k] = this.layerPosition[bone * 3 + k] / this.weightP[bone];
            }
            if (this.weightR[bone] > 0) {
                const x = this.layerRotation[bone * 4], y = this.layerRotation[bone * 4 + 1], z = this.layerRotation[bone * 4 + 2], w = this.layerRotation[bone * 4 + 3];
                const length = Math.hypot(x, y, z, w) || 1;
                this.rotation[bone * 4] = x / length; this.rotation[bone * 4 + 1] = y / length; this.rotation[bone * 4 + 2] = z / length; this.rotation[bone * 4 + 3] = w / length;
            }
        }
    }

    /* `motion`: { forward, right, speed } in metres per second, as seen from the player. */
    update(dt, motion) {
        const animator = this.shared.data.animator, player = this.state.player || {};
        const flags = player.flags || 0, pose = player.pose || 0;

        /* Ease the values the blend trees read, so a change of direction is not a jump. */
        const ease = (index, value, time) => { this.params[index] += (value - this.params[index]) * (time > 0 ? 1 - Math.exp(-dt / time) : 1); };
        ease(Param.Speed, motion.speed, 0.5); ease(Param.Forward, motion.forward, 0.2); ease(Param.Right, motion.right, 0.2);
        ease(Param.WaterLevel, player.water || 0, 0.05);
        ease(Param.Aiming, flags & Flag.Aiming ? 1 : 0, 0.3);
        ease(Param.RelaxFloat, flags & Flag.Relaxed ? 1 : 0, 0.05);
        this.params[Param.MountPose] = player.mount || 0;
        this.params[Param.Ducked] = pose === Pose.Ducked || (flags & Flag.Ducked) ? 1 : 0;

        const rig = this.shared.rig;
        for (let bone = 0; bone < rig.names.length; bone++) {
            rig.positions[bone].toArray(this.position, bone * 3);
            rig.rotations[bone].toArray(this.rotation, bone * 4);
        }

        /* Asleep or wounded replaces everything; otherwise one state of the body layer. */
        const lying = pose === Pose.Sleeping ? animator.modes.sleeping : pose === Pose.Wounded ? animator.modes.wounded : null;
        let state = BodyState.Walk;
        if (pose === Pose.Mounted) state = BodyState.Sitting;
        else if (pose === Pose.Swimming) state = BodyState.Swim;
        else if (flags & Flag.Crawling) state = BodyState.Crawling;
        else if (flags & Flag.OnLadder) state = BodyState.Climbing;
        else if (this.params[Param.Ducked]) state = BodyState.Crouch;

        if (lying) {
            const replace = new Map(lying.clips);
            const loop = animator.layers[2].states.find((s) => s.name === 'gesture_loop');
            if (loop && this.evaluate(loop.motion, replace, 0, dt)) this.combine(null);
        }
        else {
            if (this.evaluate(animator.layers[0].states[state].motion, null, 0, dt)) this.combine(null);

            /* The arms of the pose for what is in hand. */
            const mode = this.held && !player.holstered ? animator.modes[this.held.info.hold] : null;
            if (mode && mode.weights && mode.weights.Hands > 0) {
                const hands = animator.layers[1].states[this.params[Param.Ducked] ? HandsState.IdleCrouched : HandsState.Idle];
                if (hands && this.evaluate(hands.motion, new Map(mode.clips), 1, dt)) this.combine(this.handsMask);
            }
        }
        if (!lying && player.look) {
            const look = ((player.look + 180) % 360 + 360) % 360 - 180;      /* 350 means 10 up */
            this.bend(LOOK_SIGN * Math.max(-MAX_LOOK, Math.min(MAX_LOOK, look)) * Math.PI / 180);
        }
        this.lying = !!lying;
        if (this.held) this.carry(!!player.holstered, !!lying || (!!player.holstered && !this.held.info.holster));

        for (const bones of this.skeletons) {
            for (let bone = 0; bone < bones.length; bone++) {
                const node = bones[bone];
                if (!node) continue;
                node.position.fromArray(this.position, bone * 3);
                node.quaternion.fromArray(this.rotation, bone * 4);
            }
        }
    }

    dispose() {
        this.disposed = true;
        this.object.clear();
    }
}
