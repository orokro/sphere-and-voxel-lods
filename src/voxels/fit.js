/**
 * @file fit.js
 * Works out how a voxel's surface lies from the voxels around it.
 *
 * bestAxis and predict are part of the file format: packer and reader must get
 * the same answer on any machine, so they stick to + - * / and whole-number
 * weights. surface is only for drawing and may use anything.
 */

/**
 * Steps per voxel that nudges are counted in. Large voxels need finer ones, or
 * their steps would show. This is part of the format.
 * @param {number} d depth of the voxel
 * @param {number} depth depth of the finest voxels
 */
export const fineness = (d, depth) => 4 << Math.min(2, depth - d);

/** Finds a voxel's number from its cell. */
export class Lookup {
	constructor(cells, size) {
		const n = cells.length / 4;
		let bits = 4;
		while (1 << bits < n * 2) bits++;
		Object.assign(this, { size, bits, mask: (1 << bits) - 1, key: new Int32Array(1 << bits).fill(-1), val: new Int32Array(1 << bits), grid: new Uint32Array(Math.ceil(size ** 3 / 32)) });
		for (let i = 0; i < n; i++) {
			const k = (cells[i * 4] * size + cells[i * 4 + 1]) * size + cells[i * 4 + 2];
			this.grid[k >>> 5] |= 1 << (k & 31);
			let h = Math.imul(k, 0x9e3779b1) >>> 32 - bits;
			while (this.key[h] !== -1) h = h + 1 & this.mask;
			this.key[h] = k;
			this.val[h] = i;
		}
	}
	/** @returns {number} the voxel's number, or -1 */
	get(x, y, z) {
		const n = this.size;
		if (x < 0 || y < 0 || z < 0 || x >= n || y >= n || z >= n) return -1;
		const k = (x * n + y) * n + z;
		if (!(this.grid[k >>> 5] >>> (k & 31) & 1)) return -1;
		let h = Math.imul(k, 0x9e3779b1) >>> 32 - this.bits;
		while (this.key[h] !== k) h = h + 1 & this.mask;
		return this.val[h];
	}
}

/** Offsets within a distance, nearest first. */
function ball(limit) {
	const out = [];
	for (let x = -3; x <= 3; x++) for (let y = -3; y <= 3; y++) for (let z = -3; z <= 3; z++) if (x * x + y * y + z * z <= limit) out.push([x, y, z, x * x + y * y + z * z]);
	return out.sort((a, b) => a[3] - b[3]);
}

/** Whole-number weights by squared distance. Changing these changes the format. */
const FALL = [16, 12, 9, 7, 5, 4, 3], CLOSE = ball(6).map(o => [o[0], o[1], o[2], FALL[o[3]]]);

/** The grid axis the surface faces most: the one its neighbours spread along least. */
export function bestAxis(where, cells, i) {
	const X = cells[i * 4], Y = cells[i * 4 + 1], Z = cells[i * 4 + 2];
	let W = 0, mx = 0, my = 0, mz = 0, xx = 0, yy = 0, zz = 0;
	for (let k = 0; k < CLOSE.length; k++) {
		const [x, y, z, w] = CLOSE[k];
		if (where.get(X + x, Y + y, Z + z) < 0) continue;
		W += w; mx += w * x; my += w * y; mz += w * z; xx += w * x * x; yy += w * y * y; zz += w * z * z;
	}
	const a = W * xx - mx * mx, b = W * yy - my * my, c = W * zz - mz * mz;
	return a <= b && a <= c ? 0 : b <= c ? 1 : 2;
}

/**
 * Guess a voxel's nudge: lay a plane through its neighbours, trusting those whose
 * nudge is already known more, and read off its height at the middle.
 * @returns {{height:number, known:number}} height in voxels, and how many known neighbours helped
 */
export function predict(where, cells, i, axis, move, face, known, per) {
	const c = [cells[i * 4], cells[i * 4 + 1], cells[i * 4 + 2]], u = (axis + 1) % 3, v = (axis + 2) % 3;
	let W = 0, su = 0, sv = 0, uu = 0, vv = 0, uv = 0, h = 0, uh = 0, vh = 0, near = 0;
	for (let k = 1; k < CLOSE.length; k++) {
		const o = CLOSE[k], j = where.get(c[0] + o[0], c[1] + o[1], c[2] + o[2]);
		if (j < 0) continue;
		let w = o[3], t = o[axis];
		if (known[j] && face[j] === axis) { t += move[j] / per; w *= 6; near++; }
		const a = o[u], b = o[v];
		W += w; su += w * a; sv += w * b; uu += w * a * a; vv += w * b * b; uv += w * a * b; h += w * t; uh += w * a * t; vh += w * b * t;
	}
	if (!W) return { height: 0, known: 0 };
	// Least squares by Cramer's rule, slightly stiffened so sparse neighbourhoods stay calm.
	uu += 4; vv += 4;
	const A = uu * vv - uv * uv, B = su * vv - uv * sv, C = su * uv - uu * sv, det = W * A - su * B + sv * C;
	const height = det > 1 ? (h * A - su * (uh * vv - uv * vh) + sv * (uh * uv - uu * vh)) / det : h / W;
	return { height, known: near };
}

/* ---------- For drawing ---------- */

const WIDE = ball(12).map(o => [...o.slice(0, 3), Math.exp(-o[3] / 4)]), TIGHT = ball(8).map(o => [...o.slice(0, 3), Math.exp(-o[3] / 3)]), SIDES = ball(3);

/**
 * Fit a small plane to each voxel and its neighbours. The plane gives the way the
 * surface faces, and sliding the voxel onto it removes the stair steps.
 * @param {Lookup} where
 * @param {Uint16Array} cells
 * @param {Float32Array} at best known point on the surface in each voxel, in voxels
 * @param {Uint8Array} sure 1 where that point is measured, 0 where it is just the middle
 * @param {boolean} exact whether all are measured. If not, it has to average widely; if
 *   so, it can look closer and keep edges crisp
 */
function surface(where, cells, at, sure, exact) {
	const n = at.length / 3, pos = new Float32Array(n * 3), normal = new Float32Array(n * 3), ring = exact ? TIGHT : WIDE;
	for (let i = 0; i < n; i++) {
		const X = cells[i * 4], Y = cells[i * 4 + 1], Z = cells[i * 4 + 2], px = at[i * 3], py = at[i * 3 + 1], pz = at[i * 3 + 2];
		let W = 0, mx = 0, my = 0, mz = 0, xx = 0, yy = 0, zz = 0, xy = 0, xz = 0, yz = 0;
		for (let k = 0; k < ring.length; k++) {
			const o = ring[k], j = where.get(X + o[0], Y + o[1], Z + o[2]);
			if (j < 0) continue;
			const w = sure[j] ? o[3] * 4 : o[3], x = at[j * 3] - px, y = at[j * 3 + 1] - py, z = at[j * 3 + 2] - pz;
			W += w; mx += w * x; my += w * y; mz += w * z;
			xx += w * x * x; yy += w * y * y; zz += w * z * z; xy += w * x * y; xz += w * x * z; yz += w * y * z;
		}
		mx /= W; my /= W; mz /= W;
		const [a, b, c] = flattest(xx / W - mx * mx, yy / W - my * my, zz / W - mz * mz, xy / W - mx * my, xz / W - mx * mz, yz / W - my * mz);
		const most = sure[i] ? 0.25 : 0.6, s = Math.max(-most, Math.min(most, mx * a + my * b + mz * c));
		pos[i * 3] = px + a * s;
		pos[i * 3 + 1] = py + b * s;
		pos[i * 3 + 2] = pz + c * s;
		normal[i * 3] = a;
		normal[i * 3 + 1] = b;
		normal[i * 3 + 2] = c;
	}
	return { pos, normal };
}

/** A list of voxels being put together. */
const blank = () => ({ cells: [], rgb: [], mat: [], at: [], sure: [], real: [] });

/**
 * Turn decoded levels into evenly detailed surfaces, one per level. A voxel that
 * stopped splitting early is refilled with small ones along its own surface, so
 * large and small never have to be drawn side by side.
 *
 * Each level lists voxels in the order of their parents, so while the next level
 * loads, a simple split point tells which to draw from each.
 * @param {Array} levels from decode()
 * @param {boolean} nudged use the stored nudges
 */
export function rebuild(levels, nudged) {
	const last = levels.length - 1, points = [], trust = [];
	// Best known surface point per stored voxel. Without nudges that is its middle.
	for (let k = last; k >= 0; k--) {
		const { n, cells, move, face, stop } = levels[k], at = points[k] = new Float32Array(n * 3), sure = trust[k] = new Uint8Array(n), below = levels[k + 1], per = fineness(k + 1, last + 1);
		for (let i = 0; i < n; i++) {
			for (let c = 0; c < 3; c++) at[i * 3 + c] = cells[i * 4 + c] + 0.5;
			if (stop[i] && (nudged || k < last) && move) {
				at[i * 3 + face[i]] += move[i] / per;
				sure[i] = 1;
			} else if (nudged && !stop[i]) {
				// A voxel that was split lies where its children do.
				const a = below.from[i], b = below.from[i + 1];
				for (let c = 0; c < 3; c++) {
					let s = 0;
					for (let j = a; j < b; j++) s += points[k + 1][j * 3 + c];
					at[i * 3 + c] = s / (b - a) / 2;
				}
				sure[i] = 1;
			}
		}
	}
	const L = levels[0];
	let now = { cells: L.cells, rgb: L.rgb, mat: L.mat, at: points[0], sure: trust[0], real: Int32Array.from({ length: L.n }, (_, i) => i) };
	const out = [];
	for (let k = 0; k <= last; k++) {
		const n = now.real.length, { cells, rgb, mat, at, sure, real } = now, size = levels[k].size, where = new Lookup(cells, size), { pos, normal } = surface(where, cells, at, sure, nudged), bytes = new Int8Array(n * 4);
		for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) bytes[i * 4 + c] = normal[i * 3 + c] * 127;
		const level = { n, size, cells, rgb, mat, pos, normal: bytes };
		out.push(level);
		if (k === last) break;
		const S = levels[k], T = levels[k + 1], next = blank(), from = new Uint32Array(n + 1), need = new Uint32Array(n);
		let seen = 0;
		const extra = new Set();
		for (let i = 0; i < n; i++) {
			const r = real[i];
			if (r >= 0) seen = T.at[r];
			need[i] = seen;
			if (r >= 0 && !S.stop[r]) {
				for (let j = T.from[r]; j < T.from[r + 1]; j++) {
					for (let c = 0; c < 4; c++) { next.cells.push(T.cells[j * 4 + c]); next.rgb.push(T.rgb[j * 4 + c]); }
					next.mat.push(T.mat[j * 2], T.mat[j * 2 + 1]);
					for (let c = 0; c < 3; c++) next.at.push(points[k + 1][j * 3 + c]);
					next.sure.push(trust[k + 1][j]);
					next.real.push(j);
				}
			} else refill(i, cells, rgb, mat, at, normal, where, next, extra, size * 2);
			from[i + 1] = next.real.length;
		}
		out[k].next = { from, at: need };
		now = { cells: Uint16Array.from(next.cells), rgb: Uint8Array.from(next.rgb), mat: Uint8Array.from(next.mat), at: Float32Array.from(next.at), sure: Uint8Array.from(next.sure), real: Int32Array.from(next.real) };
	}
	return out;
}

/**
 * Add half-size voxels where a voxel's plane passes through it. The plane goes
 * through its measured point, not the smoothed one: smoothing pulls curves inward,
 * which would leave a step beside voxels of another size.
 */
function refill(i, cells, rgb, mat, pos, normal, where, next, extra, size) {
	const N = [normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2]], A = N.map(Math.abs), most = Math.max(...A);
	const lo = [cells[i * 4], cells[i * 4 + 1], cells[i * 4 + 2]], p = [0, 0, 0], cell = [0, 0, 0], start = next.real.length;
	const put = (a, slack) => {
		const u = (a + 1) % 3, v = (a + 2) % 3;
		for (let s = 0; s < 4; s++) {
			p[u] = lo[u] + 0.25 + (s & 1) * 0.5;
			p[v] = lo[v] + 0.25 + (s >> 1) * 0.5;
			p[a] = pos[i * 3 + a] - ((p[u] - pos[i * 3 + u]) * N[u] + (p[v] - pos[i * 3 + v]) * N[v]) / N[a];
			// Outside this voxel, the surface belongs to a neighbour.
			if (p[a] < lo[a] - slack || p[a] > lo[a] + 1 + slack) continue;
			for (let c = 0; c < 3; c++) cell[c] = Math.max(0, Math.min(size - 1, Math.floor(p[c] * 2)));
			const key = (cell[0] * size + cell[1]) * size + cell[2];
			if (extra.has(key)) continue;
			extra.add(key);
			next.cells.push(cell[0], cell[1], cell[2], 0);
			next.at.push(p[0] * 2, p[1] * 2, p[2] * 2);
			next.mat.push(mat[i * 2], mat[i * 2 + 1]);
			// Blend colour from the voxels around, but not across a sharp change.
			let W = 0, R = 0, G = 0, B = 0;
			for (const o of SIDES) {
				const j = where.get(lo[0] + o[0], lo[1] + o[1], lo[2] + o[2]);
				if (j < 0) continue;
				const dr = rgb[j * 4] - rgb[i * 4], dg = rgb[j * 4 + 1] - rgb[i * 4 + 1], db = rgb[j * 4 + 2] - rgb[i * 4 + 2];
				const d = (pos[j * 3] - p[0]) ** 2 + (pos[j * 3 + 1] - p[1]) ** 2 + (pos[j * 3 + 2] - p[2]) ** 2, w = Math.exp(-d / 0.7 - (dr * dr + dg * dg + db * db) / 1800);
				W += w; R += w * rgb[j * 4]; G += w * rgb[j * 4 + 1]; B += w * rgb[j * 4 + 2];
			}
			next.rgb.push(R / W, G / W, B / W, 255);
			next.sure.push(1);
			next.real.push(-1);
		}
	};
	// Measured along one axis only, a surface facing diagonally would be too sparse.
	for (let a = 0; a < 3; a++) if (A[a] > most * 0.6) put(a, 0.35);
	if (next.real.length === start) put(A.indexOf(most), 1);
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
