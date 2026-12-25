/**
 * @file split.js
 * Divides a model's surface into parts that each suit one sphere map.
 *
 * Triangles are grouped by position AND by which way they face, so the inside
 * and outside of a thin wall end up in different parts. Every visible triangle
 * joins its best-matching part, so nothing can fall between parts.
 */
import * as THREE from 'three';
import { frame, toTile } from './atlas.js';

/** Small repeatable random generator, so the same settings give the same parts. */
function random(seed) {
	return () => {
		seed = seed + 0x6d2b79f5 | 0;
		let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
		t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
		return ((t ^ t >>> 14) >>> 0) / 4294967296;
	};
}

/** Longest triangle edge allowed, where the model's bounding sphere has a radius of 1. */
const LONGEST = 0.12;

/**
 * Collect every triangle that can be seen from outside, in world space,
 * cutting up large ones.
 * @param {Array} meshes [mesh, material] pairs
 * @param {(p:THREE.Vector3, n:THREE.Vector3, oneSided:boolean) => number} side
 *   above 0 if p is seen from the side n points to, below 0 if from behind, 0 if hidden
 */
export function collect(meshes, side) {
	const tris = { source: [], first: [], flip: [], pos: [], normal: [], area: [], sources: [] };
	const e = new THREE.Vector3(), g = new THREE.Vector3(), n = new THREE.Vector3(), p = new THREE.Vector3();
	for (const [mesh, material] of meshes) {
		const geo = mesh.geometry, ix = geo.index, count = (ix ?? geo.attributes.position).count, mats = [material].flat();
		const groups = Array.isArray(material) && geo.groups.length ? geo.groups : [{ start: 0, count, materialIndex: 0 }];
		const n0 = geo.attributes.position.count, world = [], halves = new Map(), added = [];
		// Skinned and morphed vertices can't simply be averaged, so leave those triangles whole.
		const whole = mesh.isSkinnedMesh || Object.keys(geo.morphAttributes).length > 0;
		const at = k => world[k] ??= mesh.getVertexPosition(k, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
		/** The vertex halfway between two others, made once and shared. */
		const half = (k, l) => {
			const key = Math.min(k, l) * 1e8 + Math.max(k, l);
			if (!halves.has(key)) {
				const id = n0 + added.push(k, l) / 2 - 1;
				world[id] = at(k).clone().lerp(at(l), 0.5);
				halves.set(key, id);
			}
			return halves.get(key);
		};
		for (const gr of groups) {
			const mat = mats[gr.materialIndex ?? 0];
			if (!mat) continue;
			const mirrored = (mesh.matrixWorld.determinant() < 0) !== (mat.side === THREE.BackSide), source = tris.sources.push({ mesh, material: mat, added }) - 1;
			for (let i = gr.start; i + 2 < Math.min(count, gr.start + gr.count); i += 3) {
				const stack = [[0, 1, 2].map(j => ix ? ix.getX(i + j) : i + j)];
				while (stack.length) {
					const ids = stack.pop(), [a, b, c] = ids.map(at), long = [a.distanceTo(b), b.distanceTo(c), c.distanceTo(a)], top = Math.max(...long);
					// Halve the longest edge until the triangle is small enough to belong to one place.
					if (top > LONGEST && !whole) {
						const k = long.indexOf(top), p0 = ids[k], p1 = ids[(k + 1) % 3], p2 = ids[(k + 2) % 3], mid = half(p0, p1);
						stack.push([p0, mid, p2], [mid, p1, p2]);
						continue;
					}
					n.crossVectors(e.subVectors(b, a), g.subVectors(c, a));
					const area = n.length() / 2;
					if (!(area > 1e-12)) continue;
					n.normalize();
					if (mirrored) n.negate();
					// Test more points on bigger triangles, which may be only partly covered.
					const m = Math.min(8, 1 + Math.ceil(top / 0.05));
					let score = 0;
					for (let u = 0; u < m; u++) for (let v = 0; v < m - u; v++) {
						p.copy(a).addScaledVector(e, (u + 1 / 3) / m).addScaledVector(g, (v + 1 / 3) / m);
						score += side(p, n, mat.side !== THREE.DoubleSide);
					}
					if (!score) continue;
					// Seen mostly from behind: the winding is backwards, or it is the back of a sheet.
					const flip = score < 0 ? 1 : 0;
					if (flip) n.negate();
					tris.source.push(source);
					tris.first.push(...ids);
					tris.flip.push(flip);
					tris.pos.push(...a, ...b, ...c);
					tris.normal.push(...n);
					tris.area.push(area);
				}
			}
		}
	}
	if (!tris.area.length) throw new Error('Nothing on this model can be seen from outside.');
	return tris;
}

/**
 * Find which triangles share an edge, matching vertices by position because
 * models split them along texture seams and hard edges.
 */
function neighbours(tris) {
	const T = tris.area.length, ids = new Map(), at = new Uint32Array(T * 3), next = new Int32Array(T * 3).fill(-1), len = new Float32Array(T * 3), edges = new Map(), P = tris.pos;
	for (let v = 0; v < T * 3; v++) {
		const key = `${Math.round(P[v * 3] * 2e4)},${Math.round(P[v * 3 + 1] * 2e4)},${Math.round(P[v * 3 + 2] * 2e4)}`;
		if (!ids.has(key)) ids.set(key, ids.size);
		at[v] = ids.get(key);
	}
	for (let t = 0; t < T; t++) for (let e = 0; e < 3; e++) {
		const i = t * 3 + e, j = t * 3 + (e + 1) % 3, a = Math.min(at[i], at[j]), b = Math.max(at[i], at[j]), key = a * ids.size + b;
		len[i] = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 1] - P[j * 3 + 1], P[i * 3 + 2] - P[j * 3 + 2]);
		const o = edges.get(key);
		if (o === undefined) edges.set(key, i);
		else if (next[o] < 0) { next[o] = t; next[i] = (o / 3) | 0; }
	}
	return { next, len, at };
}

/**
 * Hand small islands of a part to whichever part surrounds them. Crumbs waste
 * room in the tile and leave edges all over the model.
 */
function tidy(tris, label) {
	const { next, len } = tris.near ??= neighbours(tris), T = label.length;
	for (let pass = 0; pass < 4; pass++) {
		const seen = new Uint8Array(T), islands = [], biggest = new Map();
		for (let s = 0; s < T; s++) {
			if (seen[s]) continue;
			const own = label[s], list = [s], border = new Map();
			let area = 0;
			seen[s] = 1;
			for (let i = 0; i < list.length; i++) {
				const t = list[i];
				area += tris.area[t];
				for (let e = t * 3; e < t * 3 + 3; e++) {
					const o = next[e];
					if (o < 0) continue;
					if (label[o] === own) { if (!seen[o]) { seen[o] = 1; list.push(o); } }
					else border.set(label[o], (border.get(label[o]) ?? 0) + len[e]);
				}
			}
			islands.push({ own, list, area, border });
			biggest.set(own, Math.max(biggest.get(own) ?? 0, area));
		}
		let moved = false;
		for (const { own, list, area, border } of islands) {
			if (!border.size || area > biggest.get(own) * 0.3) continue;
			const to = [...border].sort((a, b) => b[1] - a[1])[0][0];
			for (const t of list) label[t] = to;
			moved = true;
		}
		if (!moved) break;
	}
}

/**
 * Lend each part the small triangles just past its border, so neighbours
 * overlap on the real surface instead of meeting at a crack.
 */
function overlap(tris, parts, label) {
	const { at, len } = tris.near, users = new Map(), N = tris.normal, P = tris.pos;
	label.forEach((l, t) => {
		for (let v = 0; v < 3; v++) {
			const id = at[t * 3 + v];
			if (!users.has(id)) users.set(id, new Set());
			users.get(id).add(l);
		}
	});
	parts.forEach(p => { p.extra = []; });
	label.forEach((l, t) => {
		if (Math.max(len[t * 3], len[t * 3 + 1], len[t * 3 + 2]) > LONGEST) return;
		const to = new Set();
		for (let v = 0; v < 3; v++) for (const o of users.get(at[t * 3 + v])) if (o !== l) to.add(o);
		for (const o of to) {
			// Not if this part's rays would only skim it.
			const d = [0, 1, 2].map(c => P[t * 9 + c] - parts[o].centre[c]);
			if ((d[0] * N[t * 3] + d[1] * N[t * 3 + 1] + d[2] * N[t * 3 + 2]) / Math.hypot(...d) > 0.35) parts[o].extra.push(t);
		}
	});
}

/** Scatter points evenly over the collected triangles. */
function scatter(tris, count) {
	const T = tris.area.length, tri = new Uint32Array(count), pos = new Float32Array(count * 3), rnd = random(7), P = tris.pos;
	let total = 0;
	for (const a of tris.area) total += a;
	for (let i = 0, t = 0, sum = tris.area[0]; i < count; i++) {
		while (t < T - 1 && sum < (i + 0.5) / count * total) sum += tris.area[++t];
		let u = rnd(), v = rnd();
		if (u + v > 1) { u = 1 - u; v = 1 - v; }
		tri[i] = t;
		for (let c = 0; c < 3; c++) {
			const a = P[t * 9 + c];
			pos[i * 3 + c] = a + (P[t * 9 + 3 + c] - a) * u + (P[t * 9 + 6 + c] - a) * v;
		}
	}
	return { tri, pos, total };
}

/**
 * k-means over rows of six numbers (position, scaled facing).
 * @param {number[]|Uint32Array} rows which rows to use
 * @returns {Float32Array} k centres of six numbers
 */
function kmeans(F, rows, k, rnd, rounds) {
	const n = rows.length, C = new Float32Array(k * 6), near = new Float32Array(n).fill(Infinity);
	const dist = (r, c) => { let s = 0; for (let j = 0; j < 6; j++) { const d = F[r * 6 + j] - C[c * 6 + j]; s += d * d; } return s; };
	// Spread the starting centres out (k-means++).
	for (let c = 0, pick = Math.floor(rnd() * n); c < k; c++) {
		for (let j = 0; j < 6; j++) C[c * 6 + j] = F[rows[pick] * 6 + j];
		let sum = 0;
		for (let i = 0; i < n; i++) sum += near[i] = Math.min(near[i], dist(rows[i], c));
		let goal = rnd() * sum;
		for (pick = 0; pick < n - 1 && (goal -= near[pick]) > 0;) pick++;
	}
	const S = new Float64Array(k * 6), N = new Uint32Array(k);
	for (let round = 0; round < rounds; round++) {
		S.fill(0);
		N.fill(0);
		for (let i = 0; i < n; i++) {
			const c = nearest(F, rows[i], C, k);
			N[c]++;
			for (let j = 0; j < 6; j++) S[c * 6 + j] += F[rows[i] * 6 + j];
		}
		for (let c = 0; c < k; c++) if (N[c]) for (let j = 0; j < 6; j++) C[c * 6 + j] = S[c * 6 + j] / N[c];
	}
	return C;
}

/** Index of the centre closest to a row. */
function nearest(F, r, C, k) {
	let best = 0, top = Infinity;
	for (let c = 0; c < k; c++) {
		let s = 0;
		for (let j = 0; j < 6; j++) { const d = F[r * 6 + j] - C[c * 6 + j]; s += d * d; }
		if (s < top) { top = s; best = c; }
	}
	return best;
}

/**
 * Choose where a part's rays should aim. The average of an open patch lies
 * almost on the patch, where rays only skim it, so also try points behind it.
 * @returns {{centre:number[],good:number}} good = share of points stored and hit fairly head-on
 */
function aim(tris, pts, ids, share) {
	const n = ids.length, m = [0, 0, 0], f = [0, 0, 0], N = tris.normal, P = pts.pos;
	for (const i of ids) for (let c = 0; c < 3; c++) { m[c] += P[i * 3 + c] / n; f[c] += N[pts.tri[i] * 3 + c] / n; }
	let R = 0;
	for (const i of ids) R = Math.max(R, Math.hypot(P[i * 3] - m[0], P[i * 3 + 1] - m[1], P[i * 3 + 2] - m[2]));
	const w = Math.max(12, Math.round(150 * Math.sqrt(share)) & ~1), h = w / 2, far = new Float32Array(w * h), bin = new Uint32Array(n), rad = new Float32Array(n), cos = new Float32Array(n);
	let best = { centre: m, good: -1 };
	for (const t of [0, 0.3, 0.6, 1, 1.5, 2.5]) {
		const c = m.map((v, j) => v - f[j] * R * t);
		far.fill(0);
		for (let i = 0; i < n; i++) {
			const q = ids[i], x = P[q * 3] - c[0], y = P[q * 3 + 1] - c[1], z = P[q * 3 + 2] - c[2], r = Math.hypot(x, y, z) + 1e-9, k = pts.tri[q] * 3;
			cos[i] = (x * N[k] + y * N[k + 1] + z * N[k + 2]) / r;
			rad[i] = r;
			bin[i] = Math.min(h - 1, Math.floor(Math.acos(Math.max(-1, Math.min(1, y / r))) / Math.PI * h)) * w + Math.floor((Math.atan2(z, x) / (2 * Math.PI) + 0.5) * w) % w;
			if (r > far[bin[i]]) far[bin[i]] = r;
		}
		let good = 0;
		for (let i = 0; i < n; i++) if (rad[i] > far[bin[i]] - 0.025 && cos[i] > 0.3) good++;
		if (good / n > best.good + 0.005) best = { centre: c, good: good / n };
	}
	return best;
}

/**
 * Split the model into parts. Half are placed at once; the rest go one by one
 * to whichever part is losing the most surface, by cutting it in two.
 * @param {object} tris from collect()
 * @param {number} want number of parts
 * @param {number} facing how strongly direction counts against position
 */
export function split(tris, want, facing) {
	const T = tris.area.length, F = new Float32Array(T * 6), rnd = random(3);
	for (let t = 0; t < T; t++) for (let c = 0; c < 3; c++) {
		F[t * 6 + c] = (tris.pos[t * 9 + c] + tris.pos[t * 9 + 3 + c] + tris.pos[t * 9 + 6 + c]) / 3;
		F[t * 6 + 3 + c] = tris.normal[t * 3 + c] * facing;
	}
	const pts = scatter(tris, 160000), total = pts.tri.length;
	const make = (T0, P0) => ({ tris: T0, pts: P0, ...aim(tris, pts, P0, P0.length / total) });
	/** Deal triangles and points out to the nearest of k centres. */
	const deal = (T0, P0, C, k) => {
		const label = new Map(), out = Array.from({ length: k }, () => [[], []]);
		for (const t of T0) { const c = nearest(F, t, C, k); label.set(t, c); out[c][0].push(t); }
		for (const p of P0) out[label.get(pts.tri[p])][1].push(p);
		return out;
	};
	const thin = (ids, n) => { const s = Math.max(1, Math.floor(ids.length / n)), o = []; for (let i = 0; i < ids.length; i += s) o.push(pts.tri[ids[i]]); return o; };
	const allT = Array.from({ length: T }, (_, i) => i), allP = Array.from({ length: total }, (_, i) => i), k0 = Math.min(T, Math.max(1, Math.ceil(want / 2)));
	// Triangles too small to catch a point still ride along with their part.
	let parts = deal(allT, allP, kmeans(F, thin(allP, 20000), k0, rnd, 20), k0).filter(d => d[0].length), stray = parts.filter(d => !d[1].length);
	parts = parts.filter(d => d[1].length).map(d => make(...d));
	for (const s of stray) parts[0].tris.push(...s[0]);
	while (parts.length < want) {
		let at = -1, lost = 0;
		// Lost surface, plus a little for sheer size so perfect parts still shrink.
		parts.forEach((p, i) => { const l = p.pts.length * (1.03 - p.good); if (!p.whole && l > lost) { lost = l; at = i; } });
		if (at < 0) break;
		const p = parts[at], two = deal(p.tris, p.pts, kmeans(F, thin(p.pts, 4000), 2, rnd, 12), 2);
		if (two.some(d => !d[1].length)) p.whole = true;
		else parts.splice(at, 1, make(...two[0]), make(...two[1]));
	}
	const label = new Int32Array(T);
	parts.forEach((p, i) => { for (const t of p.tris) label[t] = i; });
	tidy(tris, label);
	const lists = parts.map(() => [[], []]), order = new Map();
	label.forEach((l, t) => lists[l][0].push(t));
	pts.tri.forEach((t, i) => lists[label[t]][1].push(i));
	parts = [];
	lists.forEach((d, i) => { if (d[1].length) { order.set(i, parts.length); parts.push(make(...d)); } });
	label.forEach((l, t) => {
		if (!order.has(l)) parts[0].tris.push(t);
		label[t] = order.get(l) ?? 0;
	});
	overlap(tris, parts, label);
	for (const p of parts) measure(tris, pts, p, total);
	return { parts, pts, tris };
}

/** Work out the cone of directions a part fills and how big its tile should be. */
function measure(tris, pts, p, total) {
	const [cx, cy, cz] = p.centre, axis = new THREE.Vector3(), d = new THREE.Vector3(), P = pts.pos;
	let rr = 0;
	for (const i of p.pts) {
		d.set(P[i * 3] - cx, P[i * 3 + 1] - cy, P[i * 3 + 2] - cz);
		rr += d.lengthSq();
		axis.add(d.normalize());
	}
	if (axis.lengthSq() < 1e-6) axis.set(0, 1, 0);
	axis.normalize();
	let low = 1;
	const corners = fn => { for (const list of [p.tris, p.extra]) for (const t of list) for (let v = 0; v < 9; v += 3) fn(d.set(tris.pos[t * 9 + v] - cx, tris.pos[t * 9 + v + 1] - cy, tris.pos[t * 9 + v + 2] - cz)); };
	corners(d => { low = Math.min(low, d.normalize().dot(axis)); });
	const reach = Math.acos(Math.max(-1, low)) * 1.03 + 0.01;
	p.axis = axis.toArray();
	p.reach = reach > 2.4 ? Math.PI : reach;
	p.cover = p.pts.length / total;
	// Only the part of the tile that holds something gets pixels.
	const fr = frame(p.axis), q = [0, 0], box = [1, 1, 0, 0], full = { axis: p.axis, reach: p.reach, win: [0, 0, 1, 1] };
	const hold = d => {
		toTile([d.x, d.y, d.z], d.length() || 1e-9, full, fr, q);
		for (let c = 0; c < 2; c++) { box[c] = Math.min(box[c], q[c]); box[c + 2] = Math.max(box[c + 2], q[c]); }
	};
	corners(hold);
	for (const i of p.pts) hold(d.set(P[i * 3] - cx, P[i * 3 + 1] - cy, P[i * 3 + 2] - cz));
	p.win = box.map((v, i) => Math.max(0, Math.min(1, v + (i < 2 ? -0.012 : 0.012))));
	// Solid angle times distance squared: equal detail per area of model in every tile.
	p.weight = Math.sqrt(2 * Math.PI * (1 - Math.cos(p.reach)) * rr / p.pts.length);
}

/** Share of the visible surface that a finished atlas holds. */
export function seenInAtlas({ parts, pts }, map) {
	let hit = 0, n = 0;
	const q = [0, 0], d = [0, 0, 0];
	parts.forEach((p, j) => {
		const t = map.parts[j], fr = frame(t.axis), P = pts.pos;
		for (let i = 0; i < p.pts.length; i += 6) {
			const k = p.pts[i] * 3;
			for (let c = 0; c < 3; c++) d[c] = P[k + c] - t.centre[c];
			const r = Math.hypot(...d);
			toTile(d, r, t, fr, q);
			const x = Math.min(t.w - 1, Math.max(0, Math.floor(q[0] * t.w))), y = Math.min(t.h - 1, Math.max(0, Math.floor(q[1] * t.h)));
			const a = map.px[((t.y + y) * map.w + t.x + x) * 4 + 3];
			n++;
			if (a && Math.abs(t.rMin + (a - 1) / 254 * (t.rMax - t.rMin) - r) < 0.025) hit++;
		}
	});
	return hit / n;
}

/**
 * A mesh's vertices plus the ones added by cutting up its large triangles.
 * @param {THREE.BufferGeometry} geo
 * @param {number[]} added pairs of vertices to average, in order
 */
export function extend(geo, added) {
	const g = new THREE.BufferGeometry(), n = geo.attributes.position.count;
	Object.assign(g.morphAttributes, geo.morphAttributes);
	g.morphTargetsRelative = geo.morphTargetsRelative;
	for (const [name, a] of Object.entries(geo.attributes)) {
		if (!added.length) { g.setAttribute(name, a); continue; }
		const s = a.itemSize, out = new Float32Array((n + added.length / 2) * s);
		for (let i = 0; i < n; i++) for (let c = 0; c < s; c++) out[i * s + c] = a.getComponent(i, c);
		for (let i = 0; i < added.length; i += 2) for (let c = 0; c < s; c++) out[(n + i / 2) * s + c] = (out[added[i] * s + c] + out[added[i + 1] * s + c]) / 2;
		g.setAttribute(name, new THREE.BufferAttribute(out, s));
	}
	return g;
}
