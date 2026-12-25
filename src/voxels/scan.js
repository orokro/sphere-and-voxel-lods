/**
 * @file scan.js
 * Turns triangles into surface voxels, and works out how a voxel's surface lies.
 *
 * The original idea was to sweep a plane through the model and collect where
 * edges cross it. This visits each triangle instead and marks every voxel it
 * passes through. The result is the same cross sections, without gaps inside big
 * triangles or on faces that lie flat between two planes.
 */
import { Bits, morton, toY } from './octree.js';

/** Open-addressed table from voxel to running colour total. */
class Totals {
	constructor(bits = 18) { this.make(bits); this.used = 0; }
	make(bits) {
		this.mask = (1 << bits) - 1;
		this.bits = bits;
		this.key = new Int32Array(1 << bits).fill(-1);
		this.sum = new Float32Array(4 << bits);
	}
	slot(k) {
		let i = Math.imul(k, 0x9e3779b1) >>> 32 - this.bits;
		while (this.key[i] !== k && this.key[i] !== -1) i = i + 1 & this.mask;
		return i;
	}
	add(k, r, g, b, w) {
		let i = this.slot(k);
		if (this.key[i] === -1) {
			if (this.used > this.mask * 0.6) { this.grow(); i = this.slot(k); }
			this.key[i] = k;
			this.used++;
		}
		const s = this.sum;
		s[i * 4] += r * w;
		s[i * 4 + 1] += g * w;
		s[i * 4 + 2] += b * w;
		s[i * 4 + 3] += w;
	}
	grow() {
		const { key, sum } = this;
		this.make(this.bits + 1);
		for (let i = 0; i < key.length; i++) if (key[i] !== -1) {
			const j = this.slot(key[i]);
			this.key[j] = key[i];
			for (let c = 0; c < 4; c++) this.sum[j * 4 + c] = sum[i * 4 + c];
		}
	}
}

/**
 * Mark every voxel the surface passes through, with its average colour.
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
		const area = Math.hypot(e[1] * f[2] - e[2] * f[1], e[2] * f[0] - e[0] * f[2], e[0] * f[1] - e[1] * f[0]);
		// Samples half a voxel apart, so none can be stepped over.
		const k = Math.max(1, Math.ceil(long * n * 2)), w = area / (k * k) + 1e-12;
		for (let i = 0; i < k; i++) for (let j = 0; j < k - i; j++) {
			const a = (i + 1 / 3) / k, b = (j + 1 / 3) / k, c = 1 - a - b;
			let r = M.rgb[0], g = M.rgb[1], bl = M.rgb[2];
			if (tex) {
				const u = uv[q] * c + uv[q + 2] * a + uv[q + 4] * b, v = uv[q + 1] * c + uv[q + 3] * a + uv[q + 5] * b;
				const o = (wrap(v, tex.h, tex.repeat) * tex.w + wrap(u, tex.w, tex.repeat)) * 4;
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
			const at = s => Math.min(n - 1, Math.max(0, Math.floor((pos[p + s] + e[s] * a + f[s] * b) * n)));
			totals.add(at(0) << 18 | at(1) << 9 | at(2), r, g, bl, w);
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
	const keys = new Int32Array(list.length), col = new Float32Array(list.length * 3);
	list.forEach(([k, i], j) => {
		const w = totals.sum[i * 4 + 3];
		keys[j] = k;
		col.set(toY(totals.sum[i * 4] / w, totals.sum[i * 4 + 1] / w, totals.sum[i * 4 + 2] / w), j * 3);
	});
	return { keys, col, hidden: totals.used - list.length };
}

/** Neighbour offsets used to fit a surface, with their weights. */
const NEAR = [];
for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) for (let z = -3; z <= 3; z++) {
	const d = x * x + y * y + z * z;
	if (d <= 12) NEAR.push([x, y, z, Math.exp(-d / 4)]);
}

/**
 * Fit a small plane to each voxel and its neighbours. The plane gives the way
 * the surface faces, and sliding the voxel onto it removes the stair steps.
 * None of this is stored: it all follows from which voxels exist.
 * @returns {{pos:Float32Array, normal:Int8Array}} positions in voxel units
 */
export function surface({ cells, n, size }) {
	const grid = new Bits(size), pos = new Float32Array(n * 3), normal = new Int8Array(n * 4);
	for (let i = 0; i < n; i++) grid.add(cells[i * 4], cells[i * 4 + 1], cells[i * 4 + 2]);
	for (let i = 0; i < n; i++) {
		const X = cells[i * 4], Y = cells[i * 4 + 1], Z = cells[i * 4 + 2];
		let W = 0, mx = 0, my = 0, mz = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
		for (let k = 0; k < NEAR.length; k++) {
			const o = NEAR[k], x = o[0], y = o[1], z = o[2];
			if (!grid.has(X + x, Y + y, Z + z)) continue;
			const w = o[3];
			W += w; mx += w * x; my += w * y; mz += w * z;
			xx += w * x * x; yy += w * y * y; zz += w * z * z; xy += w * x * y; xz += w * x * z; yz += w * y * z;
		}
		mx /= W; my /= W; mz /= W;
		const [a, b, c] = flattest(xx / W - mx * mx, yy / W - my * my, zz / W - mz * mz, xy / W - mx * my, xz / W - mx * mz, yz / W - my * mz);
		const s = Math.max(-0.6, Math.min(0.6, mx * a + my * b + mz * c));
		pos[i * 3] = X + 0.5 + a * s;
		pos[i * 3 + 1] = Y + 0.5 + b * s;
		pos[i * 3 + 2] = Z + 0.5 + c * s;
		normal[i * 4] = a * 127;
		normal[i * 4 + 1] = b * 127;
		normal[i * 4 + 2] = c * 127;
	}
	return { pos, normal };
}

/** Direction in which a symmetric 3 × 3 spread is thinnest (its smallest eigenvector). */
function flattest(a, b, c, d, e, f) {
	const q = (a + b + c) / 3, p1 = d * d + e * e + f * f, p = Math.sqrt(((a - q) ** 2 + (b - q) ** 2 + (c - q) ** 2 + 2 * p1) / 6);
	if (p < 1e-6) return [0, 1, 0];
	const A = (a - q) / p, B = (b - q) / p, C = (c - q) / p, D = d / p, E = e / p, F = f / p;
	const r = Math.max(-1, Math.min(1, (A * (B * C - F * F) - D * (D * C - F * E) + E * (D * F - B * E)) / 2));
	const l = q + 2 * p * Math.cos(Math.acos(r) / 3 + 2 * Math.PI / 3);
	// The eigenvector is perpendicular to every row of (M - l), so any two rows give it.
	const u = [a - l, d, e], v = [d, b - l, f], w = [e, f, c - l];
	let best = [0, 1, 0], top = 1e-12;
	for (const [s, t] of [[u, v], [u, w], [v, w]]) {
		const n = [s[1] * t[2] - s[2] * t[1], s[2] * t[0] - s[0] * t[2], s[0] * t[1] - s[1] * t[0]], m = n[0] * n[0] + n[1] * n[1] + n[2] * n[2];
		if (m > top) { top = m; best = n; }
	}
	const m = Math.hypot(...best);
	return best.map(x => x / m);
}
