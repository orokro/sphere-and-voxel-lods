/**
 * @file octree.js
 * The progressive voxel format.
 *
 * Each voxel can split into 2 × 2 × 2 children. Which of the eight exist is one
 * byte, and a voxel with nothing in it is never mentioned again. Colours are
 * stored as a coarse shift from the parent's colour. Levels are written coarse
 * to fine, and each voxel's mask is followed by its children's colours, so any
 * beginning of the file is already a complete, rougher model.
 *
 * Three extras are optional. A flags byte in the header says which are present,
 * and a file without them spends nothing on them:
 *   NUDGE     where the surface really sits inside each final voxel
 *   MATERIAL  metalness (4 levels) and roughness (8 levels)
 *   VARY      voxels may stop splitting early where nothing is gained; those that
 *             do always carry a nudge, since a large voxel says little by itself
 */
import { Encoder, Decoder } from './coder.js';
import { fineness, Lookup, bestAxis, predict } from './fit.js';

export const NUDGE = 1, MATERIAL = 2, VARY = 4;
const MAGIC = [86, 88, 80], KNOWN = NUDGE | MATERIAL | VARY;
/** Bytes before the compressed part: magic, version, depth, colour step, flags, spare, root colour, size. */
const HEAD = 18, HEAD1 = 16;
/** Voxels never stop splitting above this depth, so the outline is always sound. */
const SOONEST = 4;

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

/** Cell coordinates of sorted keys, four numbers each (the last is spare). */
function cellsOf(keys) {
	const out = new Uint16Array(keys.length * 4);
	for (let i = 0; i < keys.length; i++) {
		out[i * 4] = axis(keys[i], 2);
		out[i * 4 + 1] = axis(keys[i], 1);
		out[i * 4 + 2] = axis(keys[i], 0);
	}
	return out;
}

/** Yes/no grid of voxels. */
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

const LONG = 12, SPAN = LONG + 2;
const COLOUR = 64 * 256, SAME = COLOUR + 90 * SPAN, METAL = SAME + 4, ROUGH = METAL + 16, STOP = ROUGH + 64, MOVE = STOP + 32, CONTEXTS = MOVE + 24 * SPAN;
/** What each answer describes, for the size chart. */
const SHAPE = 0, TINT = 1, STUFF = 2, SHIFT = 3;

/** Which of a voxel's six neighbours exist: a strong hint about its children. */
const around = (g, x, y, z) => g.has(x - 1, y, z) | g.has(x + 1, y, z) << 1 | g.has(x, y - 1, z) << 2 | g.has(x, y + 1, z) << 3 | g.has(x, y, z - 1) << 4 | g.has(x, y, z + 1) << 5;

/**
 * Walk the tree, asking `bit(context, known, about)` for every yes/no answer.
 * The encoder passes the true answers in; the decoder gets them back. Sharing
 * the walk is what keeps the two in step.
 * @param {{depth:number, step:number, flags:number}} o
 * @param {Array|null} truth the pyramid, when encoding
 * @param {(stage:number, i:number) => void} done called after each voxel; the final
 *   stage is the nudges
 */
function walk({ depth, step, flags }, root, bit, truth, done) {
	/** A signed whole number: size in unary, then its sign. */
	const signed = (base, q, about) => {
		const size = Math.abs(q);
		let m = 0;
		while (bit(base + Math.min(m, LONG), m < size ? 1 : 0, about)) m++;
		return m && bit(base + LONG + 1, q < 0 ? 1 : 0, about) ? -m : m;
	};
	/** A small number, highest bit first. */
	const digits = (base, v, n) => {
		let t = 1;
		for (let b = n - 1; b >= 0; b--) t = t << 1 | bit(base + t, v >> b & 1, STUFF);
		return t - (1 << n);
	};
	let keys = new Int32Array([0]), col = Float32Array.from(root), stuff = new Uint8Array(1), ref = [0], cells = cellsOf(keys);
	const levels = [], steps = [step, step * 1.4, step * 1.4];
	for (let d = 0; d < depth; d++) {
		const n = 1 << d, grid = new Bits(n), P = keys.length, vary = flags & VARY && d >= SOONEST;
		for (let i = 0; i < P; i++) grid.add(cells[i * 4], cells[i * 4 + 1], cells[i * 4 + 2]);
		const next = [], nextCol = [], nextStuff = [], nextRef = [], from = new Uint32Array(P + 1), stop = new Uint8Array(P), last = [0, 0, 0], now = truth?.[d], want = truth?.[d + 1];
		const halted = vary ? new Bits(n) : null, shift = vary ? nudger(cells, d, depth, now, ref, signed) : null;
		let t = 0, was = 0, same = 0;
		for (let i = 0; i < P; i++) {
			const key = keys[i], x = cells[i * 4], y = cells[i * 4 + 1], z = cells[i * 4 + 2];
			if (vary) {
				const a = halted.has(x - 1, y, z) + halted.has(x, y - 1, z) + halted.has(x, y, z - 1), b = grid.has(x - 1, y, z) + grid.has(x, y - 1, z) + grid.has(x, y, z - 1);
				was = bit(STOP + (a * 4 + b) * 2 + was, now ? now.flat[ref[i]] : 0, SHAPE);
				if (was) {
					stop[i] = 1;
					halted.add(x, y, z);
					shift.put(i);
					from[i + 1] = t;
					done?.(d, i);
					continue;
				}
			}
			const nb = around(grid, x, y, z) * 256;
			let mask = 0, u = 0;
			if (want) {
				u = now.from[ref[i]];
				for (let k = u; k < now.from[ref[i] + 1]; k++) mask |= 1 << (want.keys[k] & 7);
			}
			let seen = 1, got = 0, count = 0;
			for (let b = 0; b < 8; b++) {
				// A voxel always has a child, so if seven are missing the last one is certain.
				const v = b === 7 && !got ? 1 : bit(nb + seen, mask >> b & 1, SHAPE);
				got |= v << b;
				seen = seen << 1 | v;
				count += v;
			}
			for (let b = 0; b < 8; b++) if (got >> b & 1) {
				next.push(key << 3 | b);
				let act = 0;
				for (let c = 0; c < 3; c++) {
					const base = col[i * 3 + c], kind = COLOUR + (((c * 5 + Math.min(act, 4)) * 3 + Math.min(last[c], 2)) * 2 + (count === 1 ? 1 : 0)) * SPAN;
					const m = signed(kind, want ? Math.round((want.col[u * 3 + c] - base) / steps[c]) : 0, TINT);
					nextCol.push(base + m * steps[c]);
					act += Math.abs(m);
					last[c] = Math.abs(m);
				}
				if (flags & MATERIAL) {
					const p = stuff[i], w = want ? want.stuff[u] : 0;
					same = bit(SAME + same + (count === 1 ? 2 : 0), w === p ? 1 : 0, STUFF);
					nextStuff.push(same ? p : digits(METAL + (p >> 3) * 4, w >> 3, 2) << 3 | digits(ROUGH + (p & 7) * 8, w & 7, 3));
				}
				if (want) nextRef.push(u++);
				t++;
			}
			from[i + 1] = t;
			done?.(d, i);
		}
		if (d) Object.assign(levels[d - 1], { stop, move: shift?.move, face: shift?.face });
		keys = Int32Array.from(next);
		col = Float32Array.from(nextCol);
		stuff = Uint8Array.from(nextStuff);
		ref = nextRef;
		cells = cellsOf(keys);
		levels.push({ keys, col, stuff, from, cells, ref, stop: new Uint8Array(keys.length).fill(1) });
	}
	if (flags & NUDGE) {
		const l = levels[depth - 1], shift = nudger(l.cells, depth, depth, truth?.[depth], l.ref, signed);
		Object.assign(l, { move: shift.move, face: shift.face });
		for (let i = 0; i < l.keys.length; i++) { shift.put(i); done?.(depth, i); }
	}
	return levels;
}

/**
 * Stores where the surface crosses a voxel, along whichever grid axis it faces
 * most. The value is guessed from the neighbours first, including any already
 * stored, and only the difference is written.
 *
 * Both sides must guess identically on any machine, so this uses nothing but
 * + - * / and whole-number weights. Those are exact everywhere; Math.exp and
 * friends are not.
 */
function nudger(cells, d, depth, truth, ref, signed) {
	const n = cells.length / 4, where = new Lookup(cells, 1 << d), move = new Int8Array(n), face = new Uint8Array(n), known = new Uint8Array(n), per = fineness(d, depth), most = per * 3 / 2;
	const limit = v => Math.max(-most, Math.min(most, v)), base = MOVE + (d === depth ? 0 : 12 * SPAN);
	let last = 0;
	return {
		move, face,
		put(i) {
			const a = face[i] = bestAxis(where, cells, i), g = predict(where, cells, i, a, move, face, known, per);
			const guess = limit(Math.floor(g.height * per + 0.5)), real = truth ? limit(Math.round(truth.height(ref[i], a) * per)) : 0;
			const e = signed(base + (Math.min(3, g.known >> 1) * 3 + Math.min(last, 2)) * SPAN, real - guess, SHIFT);
			move[i] = guess + e;
			known[i] = 1;
			last = Math.abs(e);
		},
	};
}

/* ---------- Packing ---------- */

/**
 * Merge the finest voxels upward. Scanning once and merging means a coarse level
 * can never miss something thin that a finer level has.
 * @param {object} finest from scan(): per voxel its colour, material, average
 *   surface point and normal
 * @param {number} loose detail that may be skipped, in finest voxels
 */
function pyramid(finest, depth, loose) {
	const out = [], n = finest.keys.length;
	// Running sums per voxel: count, point, point products, normal, brightness and colour squared.
	const sum = new Float64Array(n * 17);
	for (let i = 0; i < n; i++) {
		const [x, y, z] = finest.point.subarray(i * 3, i * 3 + 3), [r, g, b] = finest.col.subarray(i * 3, i * 3 + 3);
		sum.set([1, x, y, z, x * x, y * y, z * z, x * y, x * z, y * z, finest.normal[i * 3], finest.normal[i * 3 + 1], finest.normal[i * 3 + 2], r * r + g * g + b * b, finest.metal[i], finest.rough[i], 0], i * 17);
	}
	const level = (keys, col, sums, from, d) => {
		const scale = 1 << depth - d, stuff = new Uint8Array(keys.length), flat = new Uint8Array(keys.length);
		for (let i = 0; i < keys.length; i++) {
			const s = i * 17, w = sums[s];
			stuff[i] = Math.round(sums[s + 14] / w * 3) << 3 | Math.round(sums[s + 15] / w * 7);
			// Could one flat, evenly coloured disc stand in for everything below?
			const N = [sums[s + 10], sums[s + 11], sums[s + 12]], len = Math.sqrt(N[0] ** 2 + N[1] ** 2 + N[2] ** 2) || 1e-9, [a, b, c] = N.map(v => v / len);
			const m = (a * sums[s + 1] + b * sums[s + 2] + c * sums[s + 3]) / w;
			const bend = (a * a * sums[s + 4] + b * b * sums[s + 5] + c * c * sums[s + 6] + 2 * (a * b * sums[s + 7] + a * c * sums[s + 8] + b * c * sums[s + 9])) / w - m * m;
			const tint = sums[s + 13] / w - col[i * 3] ** 2 - col[i * 3 + 1] ** 2 - col[i * 3 + 2] ** 2;
			flat[i] = bend < loose * loose && tint < (loose * 24) ** 2 && len / w > 0.96 ? 1 : 0;
		}
		return {
			keys, col, from, stuff, flat, sums,
			/** Where the surface crosses the line through a voxel's middle, in voxels from that middle. */
			height(i, axisNo) {
				const s = i * 17, w = sums[s], k = keys[i], mid = [2, 1, 0].map(b => (axis(k, b) + 0.5) * scale);
				const N = [sums[s + 10], sums[s + 11], sums[s + 12]], d3 = [0, 1, 2].map(c => sums[s + 1 + c] / w - mid[c]);
				const dot = d3[0] * N[0] + d3[1] * N[1] + d3[2] * N[2], len = Math.sqrt(N[0] ** 2 + N[1] ** 2 + N[2] ** 2);
				// Nearly edge-on: the crossing is far away and useless, so use the average point.
				return (Math.abs(N[axisNo]) > 0.3 * len ? dot / N[axisNo] : d3[axisNo]) / scale;
			},
		};
	};
	out[depth] = level(finest.keys, finest.col, sum, null, depth);
	for (let d = depth - 1; d >= 0; d--) {
		const { keys: K, col: C, sums: S, stuff } = out[d + 1], keys = [], col = [], from = [0], sums = [], mixed = [];
		for (let i = 0; i < K.length;) {
			const p = K[i] >> 3, s = [0, 0, 0], t = new Array(17).fill(0), first = stuff[i];
			let c = 0, mix = 0;
			for (; i < K.length && K[i] >> 3 === p; i++, c++) {
				for (let k = 0; k < 3; k++) s[k] += C[i * 3 + k];
				const at = i * 17, turn = t[10] * S[at + 10] + t[11] * S[at + 11] + t[12] * S[at + 12] < 0 ? -1 : 1;
				for (let k = 0; k < 17; k++) t[k] += S[at + k] * (k > 9 && k < 13 ? turn : 1);
				if (stuff[i] !== first) mix = 1;
			}
			keys.push(p);
			// Colours average by voxel at the top of the pyramid too, or flat areas would drift.
			col.push(s[0] / c, s[1] / c, s[2] / c);
			from.push(i);
			for (const v of t) sums.push(v);
			mixed.push(mix);
		}
		out[d] = level(Int32Array.from(keys), Float32Array.from(col), Float64Array.from(sums), Uint32Array.from(from), d);
		mixed.forEach((m, i) => { if (m) out[d].flat[i] = 0; });
	}
	// The reader works out a voxel's tilt from its neighbours, so only stop where they all lie on nearly the same plane.
	for (let d = SOONEST; d < depth; d++) {
		const l = out[d], S = l.sums, scale = 1 << depth - d, cells = cellsOf(l.keys), where = new Lookup(cells, 1 << d), ok = l.flat.slice();
		for (let i = 0; i < l.keys.length; i++) {
			if (!l.flat[i]) continue;
			const a = i * 17, len = Math.sqrt(S[a + 10] ** 2 + S[a + 11] ** 2 + S[a + 12] ** 2), n = [S[a + 10] / len, S[a + 11] / len, S[a + 12] / len];
			let count = 0;
			for (let k = 0; k < 27 && ok[i]; k++) {
				const j = where.get(cells[i * 4] + k % 3 - 1, cells[i * 4 + 1] + Math.floor(k / 3) % 3 - 1, cells[i * 4 + 2] + Math.floor(k / 9) - 1);
				if (j < 0 || j === i) continue;
				const b = j * 17, m = Math.sqrt(S[b + 10] ** 2 + S[b + 11] ** 2 + S[b + 12] ** 2) || 1e-9;
				const off = [1, 2, 3].reduce((t, c) => t + (S[b + c] / S[b] - S[a + c] / S[a]) * n[c - 1], 0);
				if (Math.abs(n[0] * S[b + 10] + n[1] * S[b + 11] + n[2] * S[b + 12]) / m < 0.95 || Math.abs(off) > 0.3 * scale || m / S[b] < 0.9) ok[i] = 0;
				count++;
			}
			// A flat patch has about eight neighbours; far fewer means an edge or a thin strip.
			if (count < 7) ok[i] = 0;
		}
		l.flat = ok;
	}
	// The colour test needs true averages of squares, so it can pass by luck near a mixed child. Require flat children.
	for (let d = depth - 2; d >= 0; d--) for (let i = 0; i < out[d].keys.length; i++) if (out[d].flat[i]) for (let k = out[d].from[i]; k < out[d].from[i + 1]; k++) if (!out[d + 1].flat[k]) { out[d].flat[i] = 0; break; }
	return out;
}

/**
 * @param {object} finest voxels from scan()
 * @param {{depth:number, step:number, flags:number, loose:number}} o depth is the number of
 *   halvings from the whole box to the finest voxel, step is how coarse colour shifts are
 */
export function encode(finest, o) {
	const truth = pyramid(finest, o.depth, o.loose), root = Array.from(truth[0].col, Math.round), enc = new Encoder(CONTEXTS), kinds = [0, 0, 0, 0], perLevel = [];
	walk(o, root, (c, v, about) => {
		const b = enc.bits;
		enc.put(c, v);
		kinds[about] += enc.bits - b;
		return v;
	}, truth, d => { perLevel[d] = kinds.map(v => v / 8); });
	const body = enc.finish(), out = new Uint8Array(HEAD + body.length), dv = new DataView(out.buffer);
	out.set([...MAGIC, 50, o.depth, o.step, o.flags, 0]);
	root.forEach((v, i) => dv.setInt16(8 + i * 2, v));
	dv.setUint32(14, body.length);
	out.set(body, HEAD);
	// Running totals of shape, colour, material and nudge bytes after each level.
	return { bytes: out, perLevel };
}

/**
 * @param {Uint8Array} file
 * @returns {{depth:number, flags:number, levels:Array}} each level has cells, colours,
 *   materials, `stop` (voxels that are final), `from` (first child of each parent),
 *   `at` (how much of the file is needed to split each parent), and where voxels are
 *   nudged, `move` and `face`
 */
export function decode(file) {
	const v = file[3] - 48;
	if (MAGIC.some((b, i) => file[i] !== b) || (v !== 1 && v !== 2)) throw new Error('That is not a voxel file from this app.');
	const dv = new DataView(file.buffer, file.byteOffset, file.byteLength), head = v === 1 ? HEAD1 : HEAD, depth = file[4], step = file[5], flags = v === 1 ? 0 : file[6], root = [0, 1, 2].map(i => dv.getInt16((v === 1 ? 6 : 8) + i * 2));
	if (flags & ~KNOWN) throw new Error('That voxel file needs a newer version of this app.');
	if (depth < 1 || depth > 9 || !step || file.length < head + dv.getUint32(head - 4)) throw new Error('That voxel file is damaged or incomplete.');
	const dec = new Decoder(file.subarray(head), CONTEXTS), at = [];
	const levels = walk({ depth, step, flags }, root, c => {
		if (dec.at > file.length + 64) throw new Error('That voxel file is damaged.');
		return dec.take(c);
	}, null, (d, i) => { (at[d] ??= [])[i] = Math.min(file.length, head + dec.at); });
	return {
		depth, flags,
		levels: levels.map(({ keys, col, stuff, from, cells, stop, move, face }, d) => {
			const n = keys.length, rgb = new Uint8Array(n * 4), mat = new Uint8Array(n * 2);
			for (let i = 0; i < n; i++) {
				toRGB(col[i * 3], col[i * 3 + 1], col[i * 3 + 2], rgb, i * 4);
				rgb[i * 4 + 3] = 255;
				mat[i * 2] = (stuff[i] >> 3) * 85;
				mat[i * 2 + 1] = Math.round((stuff[i] & 7) / 7 * 255);
			}
			return { n, size: 2 << d, cells, rgb, mat, stop, from, at: Uint32Array.from(at[d]), move, face };
		}),
	};
}
