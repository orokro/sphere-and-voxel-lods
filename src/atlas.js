/**
 * @file atlas.js
 * The many-part map: how a tile maps to directions, how tiles are packed, and
 * how the part list is written into the image's own pixels.
 *
 * A tile covers a cone of directions around the part's axis. Its square is
 * folded onto a disc and then onto the cone, both without changing relative
 * area, so detail is even across the tile. Only the window of the square that
 * holds something is stored, so tiles are rectangles.
 */

/** Two axes perpendicular to a direction. The shader is given the same ones. */
export function frame([x, y, z]) {
	const s = z < 0 ? -1 : 1, a = -1 / (s + z), b = x * y * a;
	return { right: [1 + s * x * x * a, s * b, -s * x], up: [b, s + y * y * a, -y] };
}

/** GLSL: tile coordinate 0..1 to a direction. */
export const TILE_DIR = `
	vec3 tileDir(vec2 uv, vec3 axis, vec3 right, vec3 up, float reach) {
		vec2 q = uv * 2.0 - 1.0;
		float r = 0.0, a = 0.0;
		if (abs(q.x) > abs(q.y)) { r = q.x; a = 0.78539816 * q.y / q.x; }
		else if (q.y != 0.0) { r = q.y; a = 1.57079633 - 0.78539816 * q.x / q.y; }
		float s = abs(r) * sin(reach * 0.5), t = 2.0 * asin(min(s, 1.0));
		vec2 d = vec2(cos(a), sin(a)) * (r < 0.0 ? -1.0 : 1.0);
		return axis * cos(t) + (right * d.x + up * d.y) * sin(t);
	}`;

/** Direction (length r) to a coordinate 0..1 within a tile's window; the inverse of tileDir. */
export function toTile(d, r, { axis, reach, win }, { right, up }, out) {
	const dot = v => (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / r, Q = Math.PI / 4;
	const rho = Math.sin(Math.acos(Math.max(-1, Math.min(1, dot(axis)))) / 2) / Math.sin(reach / 2);
	let f = Math.atan2(dot(up), dot(right)), x, y;
	if (f < -Q) f += 2 * Math.PI;
	if (f < Q) { x = rho; y = f * x / Q; }
	else if (f < 3 * Q) { y = rho; x = -(f - 2 * Q) * y / Q; }
	else if (f < 5 * Q) { x = -rho; y = (f - 4 * Q) * x / Q; }
	else { y = -rho; x = -(f - 6 * Q) * y / Q; }
	out[0] = (x / 2 + 0.5 - win[0]) / (win[2] - win[0]);
	out[1] = (y / 2 + 0.5 - win[1]) / (win[3] - win[1]);
	return out;
}

/* ---------- Data pixels ---------- */

const MAGIC = [83, 80, 80], VERSION = 1, HEAD = 5, PER = 12;
/** Data pixels needed for a number of parts. */
const dataRows = (parts, w) => Math.ceil((HEAD + parts * PER) / w);

/** Every stored number, as [read, write, lowest, highest]. Each takes two bytes. */
const FIELDS = [
	...['x', 'y', 'w', 'h'].map(k => [p => p[k], (p, v) => { p[k] = Math.round(v); }, 0, 65535]),
	...[0, 1, 2].map(i => [p => p.centre[i], (p, v) => { p.centre[i] = v; }, -4, 4]),
	...[0, 1, 2].map(i => [p => p.axis[i], (p, v) => { p.axis[i] = v; }, -1, 1]),
	[p => p.reach, (p, v) => { p.reach = v; }, 0, Math.PI],
	...['rMin', 'rMax'].map(k => [p => p[k], (p, v) => { p[k] = v; }, 0, 8]),
	[p => p.cover, (p, v) => { p.cover = v; }, 0, 1],
	...[0, 1, 2, 3].map(i => [p => p.win[i], (p, v) => { p.win[i] = v; }, 0, 1]),
];

/** Write bytes into RGB, keeping alpha opaque so that no tool alters them. */
function putBytes(px, bytes) {
	for (let i = 0; i < bytes.length; i++) px[Math.floor(i / 3) * 4 + i % 3] = bytes[i];
	for (let i = 0; i < Math.ceil(bytes.length / 3); i++) px[i * 4 + 3] = 255;
}
const sum = b => b.reduce((s, v) => (s * 31 + v) & 0xffff, 7);

/** Store the part list in the first rows, and round the parts to what was stored. */
export function writeParts(px, w, h, parts, floor) {
	const body = [], u16 = (v, lo, hi) => { const n = Math.round(Math.max(0, Math.min(1, (v - lo) / (hi - lo))) * 65535); return [n >> 8, n & 255]; };
	body.push(...u16(floor, -4, 4), ...u16(w, 0, 65535), ...u16(h, 0, 65535));
	for (const p of parts) {
		for (const [get, , lo, hi] of FIELDS) body.push(...u16(get(p), lo, hi));
	}
	const s = sum(body);
	putBytes(px, [...MAGIC, VERSION, parts.length >> 8, parts.length & 255, s >> 8, s & 255, 0, ...body]);
	return readParts(px, w, h).parts;
}

/** @returns {boolean} whether an image starts with a part list */
export const hasParts = px => MAGIC.every((v, i) => px[i] === v) && px[3] === 255 && px[4] === VERSION;

/** Read the part list back. Throws if the image was resized or recompressed. */
export function readParts(px, w, h) {
	const count = px[5] << 8 | px[6], n = 9 + 6 + count * PER * 3, at = i => px[Math.floor(i / 3) * 4 + i % 3];
	const damaged = () => new Error('The data pixels in that map are damaged. It may have been resized or saved in a lossy format.');
	if (!count || Math.ceil(n / 3) > w * h) throw damaged();
	const body = Array.from({ length: n - 9 }, (_, i) => at(9 + i));
	if (sum(body) !== (px[8] << 8 | px[9])) throw damaged();
	const u16 = (i, lo, hi) => lo + (body[i] << 8 | body[i + 1]) / 65535 * (hi - lo), floor = u16(0, -4, 4);
	if (u16(2, 0, 65535) !== w || u16(4, 0, 65535) !== h) throw damaged();
	const parts = Array.from({ length: count }, (_, j) => {
		const p = { centre: [], axis: [], win: [] };
		FIELDS.forEach(([, set, lo, hi], i) => set(p, u16(6 + j * PER * 3 + i * 2, lo, hi)));
		const l = Math.hypot(...p.axis) || 1;
		p.axis = p.axis.map(v => v / l);
		if (!p.w || !p.h || p.x + p.w > w || p.y + p.h > h || !p.reach || !(p.win[2] > p.win[0] && p.win[3] > p.win[1])) throw damaged();
		return p;
	});
	return { parts, floor };
}

/* ---------- Packing ---------- */

/**
 * Pack tiles into a square image below the data rows, as large as they
 * will go while keeping their relative sizes.
 * @param {{weight:number,win:number[]}[]} parts each gets x, y, w and h
 */
export function pack(parts, w) {
	const top = dataRows(parts.length, w), tall = p => p.weight * (p.win[3] - p.win[1]), wide = p => p.weight * (p.win[2] - p.win[0]), order = [...parts].sort((a, b) => tall(b) - tall(a));
	const lay = scale => {
		let x = 0, y = top, shelf = 0;
		for (const p of order) {
			p.w = Math.max(4, Math.floor(wide(p) * scale));
			p.h = Math.max(4, Math.floor(tall(p) * scale));
			if (x + p.w > w) { x = 0; y += shelf; shelf = 0; }
			if (p.w > w || y + p.h > w) return false;
			shelf = Math.max(shelf, p.h);
			p.x = x;
			p.y = y;
			x += p.w;
		}
		return true;
	};
	let lo = 0, hi = w / Math.max(...parts.map(p => Math.max(wide(p), tall(p))));
	for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (lay(m)) lo = m; else hi = m; }
	if (!lay(lo)) throw new Error(`${parts.length} parts do not fit in a map ${w} pixels wide.`);
}
