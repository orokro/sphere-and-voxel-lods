/**
 * @file scan.js
 * Turns triangles into surface voxels.
 *
 * The original idea was to sweep a plane through the model and collect where
 * edges cross it. This visits each triangle instead and marks every voxel it
 * passes through. The result is the same cross sections, without gaps inside big
 * triangles or on faces that lie flat between two planes.
 */
import { morton, toY } from './octree.js';

/** Numbers kept per voxel: colour, weight, point, normal, metalness, roughness. */
const KEEP = 12;

/** Open-addressed table from voxel to running totals. */
class Totals {
	constructor(bits = 18) { this.make(bits); this.used = 0; }
	make(bits) {
		this.mask = (1 << bits) - 1;
		this.bits = bits;
		this.key = new Int32Array(1 << bits).fill(-1);
		this.sum = new Float32Array(KEEP << bits);
	}
	slot(k) {
		let i = Math.imul(k, 0x9e3779b1) >>> 32 - this.bits;
		while (this.key[i] !== k && this.key[i] !== -1) i = i + 1 & this.mask;
		return i;
	}
	/** @returns {number} where this voxel's totals start in `sum`, adding it if new */
	at(k) {
		let i = this.slot(k);
		if (this.key[i] === -1) {
			if (this.used > this.mask * 0.6) { this.grow(); i = this.slot(k); }
			this.key[i] = k;
			this.used++;
		}
		return i * KEEP;
	}
	grow() {
		const { key, sum } = this;
		this.make(this.bits + 1);
		for (let i = 0; i < key.length; i++) if (key[i] !== -1) {
			const j = this.slot(key[i]);
			this.key[j] = key[i];
			for (let c = 0; c < KEEP; c++) this.sum[j * KEEP + c] = sum[i * KEEP + c];
		}
	}
}

/**
 * Mark every voxel the surface passes through, with its average colour and
 * material, and where in the voxel the surface lies.
 * @param {{pos:Float32Array, uv:Float32Array, col:Float32Array, mat:Uint16Array, mats:Array}} m
 *   triangles inside the unit cube
 * @param {number} depth
 */
export function scan({ pos, uv, col, mat, mats }, depth) {
	const n = 1 << depth, totals = new Totals(), T = mat.length;
	const wrap = (v, size, repeat) => {
		if (repeat) v -= Math.floor(v);
		return Math.min(size - 1, Math.max(0, Math.floor(v * size)));
	};
	for (let t = 0; t < T; t++) {
		const p = t * 9, q = t * 6, M = mats[mat[t]], tex = M.tex;
		const e = [0, 1, 2].map(c => pos[p + 3 + c] - pos[p + c]), f = [0, 1, 2].map(c => pos[p + 6 + c] - pos[p + c]);
		const long = Math.max(Math.hypot(...e), Math.hypot(...f), Math.hypot(e[0] - f[0], e[1] - f[1], e[2] - f[2]));
		const N = [e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]], area = Math.hypot(...N) || 1e-20;
		// Samples half a voxel apart, so none can be stepped over.
		const k = Math.max(1, Math.ceil(long * n * 2)), w = area / (k * k) + 1e-12;
		for (let i = 0; i < k; i++) for (let j = 0; j < k - i; j++) {
			const a = (i + 1 / 3) / k, b = (j + 1 / 3) / k, c = 1 - a - b;
			let r = M.rgb[0], g = M.rgb[1], bl = M.rgb[2], metal = M.metal, rough = M.rough, u = 0, v = 0;
			if (tex || M.metalTex || M.roughTex) {
				u = uv[q] * c + uv[q + 2] * a + uv[q + 4] * b;
				v = uv[q + 1] * c + uv[q + 3] * a + uv[q + 5] * b;
			}
			const pick = t => (wrap(v, t.h, t.repeat) * t.w + wrap(u, t.w, t.repeat)) * 4;
			if (tex) {
				const o = pick(tex);
				if (M.cut && tex.data[o + 3] < M.cut * 255) continue;
				r *= tex.data[o];
				g *= tex.data[o + 1];
				bl *= tex.data[o + 2];
			} else { r *= 255; g *= 255; bl *= 255; }
			if (col) {
				r *= col[p] * c + col[p + 3] * a + col[p + 6] * b;
				g *= col[p + 1] * c + col[p + 4] * a + col[p + 7] * b;
				bl *= col[p + 2] * c + col[p + 5] * a + col[p + 8] * b;
			}
			// As glTF stores them: metalness in blue, roughness in green.
			if (M.metalTex) metal *= M.metalTex.data[pick(M.metalTex) + 2] / 255;
			if (M.roughTex) rough *= M.roughTex.data[pick(M.roughTex) + 1] / 255;
			const x = (pos[p] + e[0] * a + f[0] * b) * n, y = (pos[p + 1] + e[1] * a + f[1] * b) * n, z = (pos[p + 2] + e[2] * a + f[2] * b) * n;
			const at = s => Math.min(n - 1, Math.max(0, Math.floor(s))), S = totals.at(at(x) << 18 | at(y) << 9 | at(z)), sum = totals.sum;
			// Triangles may face either way, so keep a voxel's normals on one side.
			const turn = (sum[S + 7] * N[0] + sum[S + 8] * N[1] + sum[S + 9] * N[2] < 0 ? -w : w) / area;
			sum[S] += r * w;
			sum[S + 1] += g * w;
			sum[S + 2] += bl * w;
			sum[S + 3] += w;
			sum[S + 4] += x * w;
			sum[S + 5] += y * w;
			sum[S + 6] += z * w;
			sum[S + 7] += N[0] * turn;
			sum[S + 8] += N[1] * turn;
			sum[S + 9] += N[2] * turn;
			sum[S + 10] += metal * w;
			sum[S + 11] += rough * w;
		}
	}
	if (!totals.used) throw new Error('Nothing in that model has a visible surface.');
	return outside(totals, depth);
}

/**
 * Keep only voxels that touch the outside, found by flooding the empty space
 * round the model. Hidden innards would only cost bytes.
 */
function outside(totals, depth) {
	const d = Math.min(depth, 8), s = depth - d, n = (1 << d) + 2, at = (x, y, z) => (x * n + y) * n + z, grid = new Uint8Array(n * n * n);
	const each = fn => { for (let i = 0; i < totals.key.length; i++) if (totals.key[i] !== -1) { const k = totals.key[i]; fn(i, k >> 18, k >> 9 & 511, k & 511); } };
	each((_, x, y, z) => { grid[at((x >> s) + 1, (y >> s) + 1, (z >> s) + 1)] = 1; });
	const queue = new Int32Array(n * n * n), hop = [n * n, -n * n, n, -n, 1, -1];
	let head = 0, tail = 1;
	grid[0] = 2;
	while (head < tail) {
		const i = queue[head++], x = Math.floor(i / (n * n)), y = Math.floor(i / n) % n, z = i % n, ok = [x < n - 1, x > 0, y < n - 1, y > 0, z < n - 1, z > 0];
		for (let k = 0; k < 6; k++) if (ok[k] && !grid[i + hop[k]]) { grid[i + hop[k]] = 2; queue[tail++] = i + hop[k]; }
	}
	const list = [], coarse = (x, y, z) => at((x >> s) + 1, (y >> s) + 1, (z >> s) + 1), top = (1 << depth) - 1;
	const open = j => hop.some(h => grid[j + h] === 2);
	const filled = (x, y, z) => x >= 0 && y >= 0 && z >= 0 && x <= top && y <= top && z <= top && totals.key[totals.slot(x << 18 | y << 9 | z)] !== -1;
	const STEPS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
	each((i, x, y, z) => {
		// At 512 the flood runs at half size, so a gap beside this voxel counts as outside if its larger cell is, or borders it.
		const seen = !s ? open(coarse(x, y, z)) : STEPS.some(([a, b, c]) => {
			if (filled(x + a, y + b, z + c)) return false;
			const j = coarse(x + a, y + b, z + c);
			return grid[j] === 2 || (grid[j] === 1 && open(j));
		});
		if (seen) list.push([morton(x, y, z), i]);
	});
	list.sort((a, b) => a[0] - b[0]);
	const count = list.length, keys = new Int32Array(count), out = { keys, col: new Float32Array(count * 3), point: new Float32Array(count * 3), normal: new Float32Array(count * 3), metal: new Float32Array(count), rough: new Float32Array(count), hidden: totals.used - count };
	list.forEach(([k, i], j) => {
		const S = totals.sum.subarray(i * KEEP, (i + 1) * KEEP), w = S[3], len = Math.hypot(S[7], S[8], S[9]) || 1;
		keys[j] = k;
		out.col.set(toY(S[0] / w, S[1] / w, S[2] / w), j * 3);
		out.point.set([S[4] / w, S[5] / w, S[6] / w], j * 3);
		out.normal.set([S[7] / len, S[8] / len, S[9] / len], j * 3);
		out.metal[j] = S[10] / w;
		out.rough[j] = S[11] / w;
	});
	return out;
}
