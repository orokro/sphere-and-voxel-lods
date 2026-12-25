/**
 * @file octree.js
 * The progressive voxel format.
 *
 * Each voxel can split into 2 × 2 × 2 children. Which of the eight exist is one
 * byte, and a voxel with nothing in it is never mentioned again. Colours are
 * stored as a coarse shift from the parent's colour. Levels are written coarse
 * to fine, and each voxel's mask is followed by its children's colours, so any
 * beginning of the file is already a complete, rougher model.
 */
import { Encoder, Decoder } from './coder.js';

const MAGIC = [86, 88, 80, 49];
/** Bytes before the compressed part: magic, depth, colour step, root colour, size. */
const HEAD = 4 + 1 + 1 + 6 + 4;

/** Interleave the bits of x, y and z, so that a voxel's children sit next to each other. */
export function morton(x, y, z) {
	let m = 0;
	for (let i = 0; i < 9; i++) m |= (x >> i & 1) << 3 * i + 2 | (y >> i & 1) << 3 * i + 1 | (z >> i & 1) << 3 * i;
	return m;
}

/** One axis of a Morton code. @param {number} s 2 for x, 1 for y, 0 for z */
const axis = (m, s) => {
	let v = 0;
	for (let i = 0; i < 9; i++) v |= (m >> 3 * i + s & 1) << i;
	return v;
};

/** Yes/no grid of occupied voxels. */
export class Bits {
	constructor(n) {
		this.n = n;
		this.b = new Uint32Array(Math.ceil(n * n * n / 32));
	}
	add(x, y, z) { const i = (x * this.n + y) * this.n + z; this.b[i >>> 5] |= 1 << (i & 31); }
	has(x, y, z) {
		const n = this.n;
		if (x < 0 || y < 0 || z < 0 || x >= n || y >= n || z >= n) return 0;
		const i = (x * n + y) * n + z;
		return this.b[i >>> 5] >>> (i & 31) & 1;
	}
}

/** RGB to brightness and two colour differences, which behave better than hue on greys. */
export const toY = (r, g, b) => [(r + 2 * g + b) / 4, (r - b) / 2, (2 * g - r - b) / 4];
const clamp = v => v < 0 ? 0 : v > 255 ? 255 : v;
const toRGB = (y, o, g, out, i) => {
	const t = y - g;
	out[i] = clamp(t + o + 0.5);
	out[i + 1] = clamp(y + g + 0.5);
	out[i + 2] = clamp(t - o + 0.5);
};

/* ---------- Contexts ---------- */

const MASKS = 64 * 256, KINDS = 3 * 5 * 3 * 2, LONG = 12, CONTEXTS = MASKS + KINDS * (LONG + 2) + 32;

/** Which of a voxel's six neighbours exist: a strong hint about its children. */
const around = (g, x, y, z) => g.has(x - 1, y, z) | g.has(x + 1, y, z) << 1 | g.has(x, y - 1, z) << 2 | g.has(x, y + 1, z) << 3 | g.has(x, y, z - 1) << 4 | g.has(x, y, z + 1) << 5;

/**
 * Walk the tree, asking `bit(context, known)` for every yes/no answer. The
 * encoder passes the true answers in; the decoder gets them back. Sharing the
 * walk is what keeps the two in step.
 */
function walk(depth, step, root, bit, truth, onNode) {
	let keys = new Int32Array([0]), col = Float32Array.from(root);
	const levels = [], steps = [step, step * 1.4, step * 1.4];
	for (let d = 0; d < depth; d++) {
		const n = 1 << d, grid = new Bits(n), P = keys.length;
		for (const k of keys) grid.add(axis(k, 2), axis(k, 1), axis(k, 0));
		const next = [], nextCol = [], from = new Uint32Array(P + 1), last = [0, 0, 0], want = truth?.[d + 1];
		let t = 0;
		for (let i = 0; i < P; i++) {
			const key = keys[i], nb = around(grid, axis(key, 2), axis(key, 1), axis(key, 0)) * 256;
			let mask = 0, u = t;
			if (want) for (; u < want.keys.length && want.keys[u] >> 3 === key; u++) mask |= 1 << (want.keys[u] & 7);
			let seen = 1, got = 0, count = 0;
			for (let b = 0; b < 8; b++) {
				// A voxel always has a child, so if seven are missing the last one is certain.
				const v = b === 7 && !got ? 1 : bit(nb + seen, mask >> b & 1, 0);
				got |= v << b;
				seen = seen << 1 | v;
				count += v;
			}
			for (let b = 0; b < 8; b++) if (got >> b & 1) {
				next.push(key << 3 | b);
				let act = 0;
				for (let c = 0; c < 3; c++) {
					const base = col[i * 3 + c], kind = MASKS + (((c * 5 + Math.min(act, 4)) * 3 + Math.min(last[c], 2)) * 2 + (count === 1 ? 1 : 0)) * (LONG + 2);
					const q = want ? Math.round((want.col[t * 3 + c] - base) / steps[c]) : 0, size = Math.abs(q);
					let m = 0, neg = 0;
					while (bit(kind + Math.min(m, LONG), m < size ? 1 : 0, 1)) m++;
					if (m) neg = bit(kind + LONG + 1, q < 0 ? 1 : 0, 1);
					nextCol.push(base + (neg ? -m : m) * steps[c]);
					act += m;
					last[c] = m;
				}
				t++;
			}
			from[i + 1] = t;
			onNode?.(d, i);
		}
		keys = Int32Array.from(next);
		col = Float32Array.from(nextCol);
		levels.push({ keys, col, from });
	}
	return levels;
}

/**
 * Merge the finest voxels upward. Scanning once and merging means a coarse level
 * can never miss something thin that a finer level has.
 * @param {{keys:Int32Array,col:Float32Array}} finest sorted by key
 */
function pyramid(finest, depth) {
	const out = [];
	out[depth] = finest;
	for (let d = depth - 1; d >= 0; d--) {
		const { keys: K, col: C } = out[d + 1], keys = [], col = [];
		for (let i = 0; i < K.length;) {
			const p = K[i] >> 3, s = [0, 0, 0];
			let n = 0;
			for (; i < K.length && K[i] >> 3 === p; i++, n++) for (let c = 0; c < 3; c++) s[c] += C[i * 3 + c];
			keys.push(p);
			col.push(s[0] / n, s[1] / n, s[2] / n);
		}
		out[d] = { keys: Int32Array.from(keys), col: Float32Array.from(col) };
	}
	return out;
}

/**
 * @param {{keys:Int32Array,col:Float32Array}} finest voxels sorted by key, colours from toY
 * @param {number} depth halvings from the whole box to the finest voxel
 * @param {number} step coarseness of the colour shifts
 */
export function encode(finest, depth, step) {
	const truth = pyramid(finest, depth), root = Array.from(truth[0].col, Math.round), enc = new Encoder(CONTEXTS);
	const split = [0, 0], perLevel = [];
	walk(depth, step, root, (c, v, kind) => {
		const b = enc.bits;
		enc.put(c, v);
		split[kind] += enc.bits - b;
		return v;
	}, truth, (d, i) => { if (i === truth[d].keys.length - 1) perLevel.push(split.map(v => v / 8)); });
	const body = enc.finish(), out = new Uint8Array(HEAD + body.length), dv = new DataView(out.buffer);
	out.set(MAGIC);
	out[4] = depth;
	out[5] = step;
	root.forEach((v, i) => dv.setInt16(6 + i * 2, v));
	dv.setUint32(12, body.length);
	out.set(body, HEAD);
	// Running totals of shape and colour bytes per level, for the size chart.
	return { bytes: out, perLevel };
}

/**
 * @param {Uint8Array} file
 * @returns {{depth:number, levels:Array}} each level has cells, colours, `from` (first child of
 *   each parent) and `at` (how much of the file is needed to split each parent)
 */
export function decode(file) {
	if (MAGIC.some((v, i) => file[i] !== v)) throw new Error('That is not a voxel file from this app.');
	const dv = new DataView(file.buffer, file.byteOffset, file.byteLength), depth = file[4], step = file[5], root = [0, 1, 2].map(i => dv.getInt16(6 + i * 2));
	if (depth < 1 || depth > 9 || !step || file.length < HEAD + dv.getUint32(12)) throw new Error('That voxel file is damaged or incomplete.');
	const dec = new Decoder(file.subarray(HEAD), CONTEXTS), at = [];
	let total = 0;
	const levels = walk(depth, step, root, c => {
		if (dec.at > file.length + 64) throw new Error('That voxel file is damaged.');
		return dec.take(c);
	}, null, (d, i) => { (at[d] ??= [])[i] = Math.min(file.length, HEAD + dec.at); total++; });
	return {
		depth, nodes: total,
		levels: levels.map(({ keys, col, from }, d) => {
			const n = keys.length, cells = new Uint16Array(n * 4), rgb = new Uint8Array(n * 4);
			for (let i = 0; i < n; i++) {
				cells.set([axis(keys[i], 2), axis(keys[i], 1), axis(keys[i], 0)], i * 4);
				toRGB(col[i * 3], col[i * 3 + 1], col[i * 3 + 2], rgb, i * 4);
				rgb[i * 4 + 3] = 255;
			}
			return { n, size: 2 << d, cells, rgb, from, at: Uint32Array.from(at[d]) };
		}),
	};
}
