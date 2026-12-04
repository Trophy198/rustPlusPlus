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
    Decoder for the Rust+ camera ray feed (AppCameraRays) as sent since the December 2026 update.

    Every message carries `sampleCount` samples, each a (distance, alignment, material) triple:
    distance 0..1023 (fraction of the far plane, 1023 = nothing hit), alignment 0..63 (how much the
    surface faces the camera), material 0..7.

    The image is cut into tiles of 4x5 pixels. One pass over the image delivers one pixel of every
    tile, so a full image takes 20 passes; `sampleOffset` says where in that sequence a message
    starts. The samples are compressed with an adaptive binary range coder that predicts each sample
    from the one to its left and the one above it (in tile coordinates of the same pass).

    Works in the browser (window.CameraRays) and in Node (module.exports).
*/
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.CameraRays = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const MAX_DISTANCE = 1023;
    const TILE_WIDTH = 4, TILE_HEIGHT = 5, TILE_PIXELS = TILE_WIDTH * TILE_HEIGHT;

    /* Order in which the 20 pixels of a tile are delivered. */
    const TILE_X = [0, 2, 2, 0, 1, 3, 1, 3, 1, 3, 0, 2, 1, 3, 0, 2, 0, 1, 2, 3];
    const TILE_Y = [0, 2, 0, 2, 1, 1, 3, 3, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 4, 4];

    const CLASS_SKY = 8, CLASS_ESCAPE = 9, CLASS_NONE = 10;
    const PROBABILITY_COUNT = 7593;

    function tilesAcross(width) { return Math.ceil(width / TILE_WIDTH); }
    function tileCount(width, height) { return tilesAcross(width) * Math.ceil(height / TILE_HEIGHT); }

    /* Pixel position of every sample of a full image, in delivery order: [x0, y0, x1, y1, ...],
       -1 for positions that fall outside the image. */
    function samplePositions(width, height) {
        const across = tilesAcross(width), tiles = tileCount(width, height);
        const positions = new Int16Array(TILE_PIXELS * tiles * 2);
        let index = 0;
        for (let pass = 0; pass < TILE_PIXELS; pass++) {
            for (let tile = 0; tile < tiles; tile++) {
                const x = (tile % across) * TILE_WIDTH + TILE_X[pass];
                const y = Math.floor(tile / across) * TILE_HEIGHT + TILE_Y[pass];
                const outside = x >= width || y >= height;
                positions[index++] = outside ? -1 : x;
                positions[index++] = outside ? -1 : y;
            }
        }
        return positions;
    }

    function differenceBucket(d) {
        return d <= 2 ? d : d <= 4 ? 3 : d <= 8 ? 4 : d <= 16 ? 5 : d <= 64 ? 6 : 7;
    }

    /*
        Decode one message. Returns { count, distance, alignment, material } (typed arrays, reused
        when `into` is given and large enough).
    */
    function decode(data, count, sampleOffset, width, height, into) {
        const out = into && into.distance.length >= count ? into : {
            distance: new Uint16Array(count), alignment: new Uint8Array(count), material: new Uint8Array(count)
        };
        const distance = out.distance, alignment = out.alignment, material = out.material;
        out.count = count;

        /* First byte 1: uncompressed, three bytes per sample. */
        if (data[0] === 1) {
            for (let i = 0; i < count; i++) {
                const a = data[1 + 3 * i] || 0, b = data[2 + 3 * i] || 0;
                distance[i] = a << 2 | b >> 6;
                alignment[i] = b & 63;
                material[i] = data[3 + 3 * i] || 0;
            }
            return out;
        }

        /* Range coder state. */
        const probabilities = new Uint16Array(PROBABILITY_COUNT).fill(2048);
        let position = 0, range = 4294967295, code = 0;
        const nextByte = () => position < data.length ? data[position++] : 0;
        const normalise = () => {
            while (range < 16777216) {
                range = (256 * range) >>> 0;
                code = (code << 8 | nextByte()) >>> 0;
            }
        };
        const bit = (context) => {
            const p = probabilities[context], bound = (range >>> 12) * p;
            let value;
            if (code < bound) { range = bound; probabilities[context] = p + (4096 - p >> 4); value = 0; }
            else { code -= bound; range -= bound; probabilities[context] = p - (p >> 4); value = 1; }
            normalise();
            return value;
        };
        const rawBits = (bits) => {
            let value = 0;
            for (let i = 0; i < bits; i++) {
                range >>>= 1;
                let b = 0;
                if (code >= range) { code -= range; b = 1; }
                normalise();
                value = value << 1 | b;
            }
            return value;
        };
        const tree = (context, bits) => {
            let node = 1;
            for (let i = 0; i < bits; i++) node = node << 1 | bit(context + node);
            return node - (1 << bits);
        };
        const magnitude = (context) => {
            let length = 0;
            while (bit(context + Math.min(length, 15))) length++;
            const base = context + 16 + 4 * Math.min(length, 15);
            let value = 1;
            for (let i = 0; i < length; i++) {
                value = value << 1 | (i === 0 ? bit(base) : i === 1 ? bit(base + 1 + (value & 1)) : rawBits(1));
            }
            return value - 1;
        };
        const classOf = (i) => {
            const m = material[i];
            return distance[i] === MAX_DISTANCE && alignment[i] === 0 && m === 0 ? CLASS_SKY : m < 8 ? m : CLASS_ESCAPE;
        };
        const copy = (to, from) => {
            distance[to] = distance[from]; alignment[to] = alignment[from]; material[to] = material[from];
        };
        const same = (a, b) => distance[a] === distance[b] && alignment[a] === alignment[b] && material[a] === material[b];

        for (let i = 0; i < 5; i++) code = (code << 8 | nextByte()) >>> 0;

        const across = tilesAcross(width), tiles = tileCount(width, height), cycle = TILE_PIXELS * tiles;

        for (let i = 0; i < count; i++) {
            let sequence = sampleOffset + i;
            while (sequence >= cycle) sequence -= cycle;
            const tile = sequence % tiles, column = tile % across;

            const left = i >= 1 && column > 0 ? i - 1 : -1;
            const up = i >= across && tile >= across ? i - across : -1;
            const upLeft = up >= 0 && column > 0 ? up - 1 : -1;
            const side = left >= 0 ? 2 : 3;
            const leftClass = left >= 0 ? classOf(left) : CLASS_NONE;
            const upClass = up >= 0 ? classOf(up) : CLASS_NONE;
            const neighbours = 11 * leftClass + upClass;

            if (left >= 0) {
                const equal = up >= 0 && same(left, up) ? 1 : 0;
                if (bit(2 * neighbours + equal)) { copy(i, left); continue; }
                if (up >= 0 && !equal && bit(242 + neighbours)) { copy(i, up); continue; }
            }

            const sampleClass = tree(363 + 16 * neighbours, 4);
            if (sampleClass === CLASS_ESCAPE) {
                distance[i] = rawBits(10); alignment[i] = rawBits(6); material[i] = rawBits(8);
                continue;
            }
            if (sampleClass === CLASS_SKY) {
                distance[i] = MAX_DISTANCE; alignment[i] = 0; material[i] = 0;
                continue;
            }

            const leftMatches = left >= 0 && leftClass === sampleClass;
            const upMatches = up >= 0 && upClass === sampleClass;
            const upLeftMatches = upLeft >= 0 && classOf(upLeft) === sampleClass;

            let predicted, bucket;
            if (leftMatches && upMatches) {
                const a = distance[left], b = distance[up];
                if (upLeftMatches) {
                    const c = distance[upLeft], high = Math.max(a, b), low = Math.min(a, b);
                    predicted = c >= high ? low : c <= low ? high : a + b - c;
                }
                else predicted = a + b >> 1;
                bucket = differenceBucket(Math.abs(a - b));
            }
            else if (leftMatches) { predicted = distance[left]; bucket = side === 3 ? 7 : Math.min(7, 1 + side); }
            else if (upMatches) { predicted = distance[up]; bucket = Math.min(7, 1 + side); }
            else { predicted = -1; bucket = 0; }

            let sampleDistance;
            if (predicted >= 0) {
                let delta = 0;
                if (bit(2299 + 4 * (8 * sampleClass + bucket) + side)) {
                    const negative = bit(2619 + 8 * sampleClass + bucket);
                    const amount = magnitude(2699 + 80 * (4 * bucket + side)) + 1;
                    delta = negative ? -amount : amount;
                }
                sampleDistance = predicted + delta;
            }
            else sampleDistance = magnitude(5259 + 80 * sampleClass);

            let sampleAlignment;
            if (leftMatches || upMatches) {
                const base = leftMatches && upMatches ? alignment[left] + alignment[up] + 1 >> 1 :
                    alignment[leftMatches ? left : up];
                let delta = 0;
                if (bit(6059 + 2 * sampleClass + (sampleDistance === predicted ? 1 : 0))) {
                    const negative = bit(6079 + sampleClass);
                    const amount = magnitude(6089 + 80 * sampleClass) + 1;
                    delta = negative ? -amount : amount;
                }
                sampleAlignment = base + delta;
            }
            else sampleAlignment = tree(6889 + 64 * sampleClass, 6);

            distance[i] = sampleDistance; alignment[i] = sampleAlignment; material[i] = sampleClass;
        }

        return out;
    }

    /* Colour per material, as fractions; index 0..7. */
    const MATERIAL_COLOURS = [
        [0.5, 0.5, 0.5], [0.8, 0.7, 0.7], [0.3, 0.7, 1], [0.6, 0.6, 0.6],
        [0.7, 0.7, 0.7], [0.8, 0.6, 0.4], [1, 0.4, 0.4], [1, 0.1, 0.1]
    ];

    /*
        Keeps the latest sample for every pixel and paints them into RGBA pixels.
        frame.pixels is a Uint8ClampedArray(width * height * 4), usable as ImageData.
    */
    class Frame {
        constructor(width, height) {
            this.width = width;
            this.height = height;
            this.positions = samplePositions(width, height);
            this.pixels = new Uint8ClampedArray(width * height * 4);
            this.depth = new Uint16Array(width * height).fill(MAX_DISTANCE);
            this.filled = 0;
            this.samples = null;
            for (let i = 3; i < this.pixels.length; i += 4) this.pixels[i] = 255;
        }

        /* Move the picture by whole pixels (the camera turned); what scrolls in stays dark until
           fresh samples arrive. */
        shift(dx, dy) {
            dx = Math.round(dx); dy = Math.round(dy);
            if (dx === 0 && dy === 0) return;
            const width = this.width, height = this.height;
            const source = new Uint8ClampedArray(this.pixels), pixels = this.pixels;
            for (let y = 0; y < height; y++) {
                const fromY = y - dy;
                for (let x = 0; x < width; x++) {
                    const fromX = x - dx, to = 4 * (y * width + x);
                    if (fromX < 0 || fromX >= width || fromY < 0 || fromY >= height) {
                        pixels[to] = 8; pixels[to + 1] = 10; pixels[to + 2] = 12;
                    }
                    else {
                        const from = 4 * (fromY * width + fromX);
                        pixels[to] = source[from]; pixels[to + 1] = source[from + 1]; pixels[to + 2] = source[from + 2];
                    }
                }
            }
        }

        /* rays: { rayData: Uint8Array, sampleCount, sampleOffset } */
        add(rays) {
            const count = rays.sampleCount || 0;
            if (count <= 0 || !rays.rayData) return 0;

            this.samples = decode(rays.rayData, count, rays.sampleOffset || 0, this.width, this.height, this.samples);
            const { distance, alignment, material } = this.samples;
            const positions = this.positions, pixels = this.pixels, depth = this.depth, width = this.width;

            let index = 2 * (rays.sampleOffset || 0), painted = 0;
            for (let i = 0; i < count; i++) {
                if (index >= positions.length) index -= positions.length;
                const x = positions[index++], y = positions[index++];
                if (x < 0) continue;

                /* Rows arrive bottom-up. */
                const pixel = (this.height - 1 - y) * width + x, offset = 4 * pixel;
                const d = distance[i], m = material[i];
                if (depth[pixel] === MAX_DISTANCE && this.filled < depth.length) this.filled++;
                depth[pixel] = d;

                if (d >= MAX_DISTANCE * 0.9) {
                    /* Nothing within reach: sky. */
                    pixels[offset] = 22; pixels[offset + 1] = 30; pixels[offset + 2] = 40;
                }
                else {
                    const colour = MATERIAL_COLOURS[m < 8 ? m : 0];
                    /* Lit by how much the surface faces the camera, dimmed with distance. */
                    const light = (0.35 + 0.65 * (alignment[i] / 63)) * (1 - 0.55 * (d / MAX_DISTANCE));
                    pixels[offset] = 255 * colour[0] * light;
                    pixels[offset + 1] = 255 * colour[1] * light;
                    pixels[offset + 2] = 255 * colour[2] * light;
                }
                painted++;
            }
            return painted;
        }
    }

    return { MAX_DISTANCE, MATERIAL_COLOURS, samplePositions, decode, Frame };
});
