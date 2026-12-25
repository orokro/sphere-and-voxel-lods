/**
 * @file patches.js
 * Draws a many-part map: every part is a small displaced grid, all in one mesh.
 *
 * These grids stay fixed to the model instead of turning with the camera. Each
 * part only spans a cone of directions, so no vertices need hiding round the
 * back, cells with nothing in them are left out, and the surface doesn't swim.
 */
import * as THREE from 'three';
import { TILE_DIR, frame } from './atlas.js';
import { DITHER, fill, deband } from './proxy.js';

/**
 * Continue a surface past its edge at the slope it had there. Grid corners
 * often land just outside a part, and need a sensible depth to keep the edge
 * cells from bending. The added depths are never drawn themselves.
 * @param {Float32Array} r depth
 * @param {Float32Array} known 1 where r is set; updated as it grows
 */
function extend(r, known, w, h, rounds) {
	let front = [];
	const empty = (x, y) => x >= 0 && y >= 0 && x < w && y < h && !known[y * w + x];
	const around = (i, out) => {
		const x = i % w, y = (i - x) / w;
		for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (empty(x + dx, y + dy)) out.add((y + dy) * w + x + dx);
	};
	let next = new Set();
	for (let i = 0; i < r.length; i++) if (known[i]) around(i, next);
	for (let k = 0; k < rounds && next.size; k++) {
		front = [...next];
		next = new Set();
		const values = front.map(i => {
			const x = i % w, y = (i - x) / w;
			let s = 0, n = 0;
			for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
				const x1 = x + dx, y1 = y + dy, x2 = x1 + dx, y2 = y1 + dy;
				if (x1 < 0 || y1 < 0 || x1 >= w || y1 >= h || !known[y1 * w + x1]) continue;
				const a = r[y1 * w + x1], inside = x2 >= 0 && y2 >= 0 && x2 < w && y2 < h && known[y2 * w + x2];
				s += a + (inside ? Math.max(-0.02, Math.min(0.02, a - r[y2 * w + x2])) : 0);
				n++;
			}
			return s / n;
		});
		front.forEach((i, j) => { r[i] = values[j]; known[i] = 1; });
		for (const i of front) around(i, next);
	}
}

/** The loaded map, its textures and its grids by density. */
let current = null;

/** Turn a map into textures. Pass null to release the current one. */
export function loadPatches(map) {
	if (current) {
		current.table.dispose();
		current.grids.forEach(g => g.dispose());
	}
	current = null;
	if (!map) return null;
	const { px, w, parts } = map, n = w * w, col = new Float32Array(n * 3), any = new Float32Array(n), half = new Uint16Array(n * 2), rgba = new Uint8Array(n * 4);
	const table = new Float32Array(parts.length * 16);
	let radius = 0;
	parts.forEach((p, j) => {
		const s = p.w, sh = p.h, r0 = new Float32Array(s * sh), a = new Float32Array(s * sh), step = (p.rMax - p.rMin) / 254;
		for (let y = 0; y < sh; y++) for (let x = 0; x < s; x++) {
			const i = (p.y + y) * w + p.x + x, k = y * s + x, d = px[i * 4 + 3];
			a[k] = d ? 1 : 0;
			r0[k] = p.rMin + (d - 1) * step;
			any[i] = a[k];
			for (let c = 0; c < 3; c++) col[i * 3 + c] = px[i * 4 + c];
		}
		const r = deband(r0, a, s, sh, step, false);
		const known = Float32Array.from(a);
		extend(r, known, s, sh, 10);
		fill(r, known, s, sh, 1);
		for (let y = 0; y < sh; y++) for (let x = 0; x < s; x++) {
			const i = ((p.y + y) * w + p.x + x) * 2;
			half[i] = THREE.DataUtils.toHalfFloat(r[y * s + x]);
			half[i + 1] = THREE.DataUtils.toHalfFloat(a[y * s + x]);
		}
		const { right, up } = frame(p.axis);
		table.set([...p.centre, p.reach, ...p.axis, 0, ...right, 0, ...up, 0], j * 16);
		radius = Math.max(radius, Math.min(1.2, Math.hypot(...p.centre) + p.rMax));
	});
	fill(col, any, w, w, 3);
	for (let i = 0; i < n; i++) {
		for (let c = 0; c < 3; c++) rgba[i * 4 + c] = col[i * 3 + c];
		rgba[i * 4 + 3] = 255;
	}
	const make = (data, tw, th, format, type, filter) => {
		const t = new THREE.DataTexture(data, tw, th, format, type);
		t.minFilter = t.magFilter = filter;
		t.needsUpdate = true;
		return t;
	};
	const color = make(rgba, w, w, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearFilter);
	color.minFilter = THREE.LinearMipmapLinearFilter;
	color.generateMipmaps = true;
	color.colorSpace = THREE.SRGBColorSpace;
	color.anisotropy = 4;
	current = {
		map, any, radius, color, grids: new Map(),
		depth: make(half, w, w, THREE.RGFormat, THREE.HalfFloatType, THREE.LinearFilter),
		table: make(table, 4, parts.length, THREE.RGBAFormat, THREE.FloatType, THREE.NearestFilter),
	};
	return current;
}

/** @param {object} shared the proxy's common uniforms */
export const patchMaterial = (shared, { color, depth, table }) => new THREE.ShaderMaterial({
	uniforms: { ...shared, uColor: { value: color }, uDepth: { value: depth }, uTable: { value: table } }, side: THREE.DoubleSide,
	vertexShader: `
		uniform sampler2D uDepth, uTable;
		attribute vec4 rect, win;
		attribute vec2 part;
		varying vec2 vUv;
		varying float vR, vCell, vTexel;
		flat varying vec4 vRect;
		flat varying float vPart;
		${TILE_DIR}
		void main() {
			int row = int(part.x + 0.5);
			vec4 c = texelFetch(uTable, ivec2(0, row), 0);
			vec3 dir = tileDir(mix(win.xy, win.zw, position.xy), texelFetch(uTable, ivec2(1, row), 0).xyz, texelFetch(uTable, ivec2(2, row), 0).xyz, texelFetch(uTable, ivec2(3, row), 0).xyz, c.w);
			// Half a texel in from the edge, so filtering never reaches the neighbouring tile.
			vec2 size = vec2(textureSize(uDepth, 0));
			vUv = (rect.xy + clamp(position.xy * rect.zw, vec2(0.5), rect.zw - 0.5)) / size;
			vR = textureLod(uDepth, vUv, 0.0).r;
			vCell = position.z * vR;
			vRect = rect;
			vPart = part.x;
			vTexel = part.y * vR;
			gl_Position = projectionMatrix * modelViewMatrix * vec4(c.xyz + dir * vR, 1.0);
		}`,
	fragmentShader: `
		uniform sampler2D uColor, uDepth;
		uniform float uR, uTear, uFade, uTint;
		varying vec2 vUv;
		varying float vR, vCell, vTexel;
		flat varying vec4 vRect;
		flat varying float vPart;
		${DITHER}
		vec2 depthAt(ivec2 t) {
			ivec2 lo = ivec2(vRect.xy);
			return texelFetch(uDepth, clamp(t, lo, lo + ivec2(vRect.zw) - 1), 0).rg;
		}
		/** Slope across a texel: the gentler side, or the only side that holds anything. */
		float slope(ivec2 t, ivec2 d, float r) {
			vec2 a = depthAt(t + d), b = depthAt(t - d);
			return min(a.g < 0.5 ? 1.0 : abs(a.r - r), b.g < 0.5 ? 1.0 : abs(b.r - r));
		}
		void main() {
			if (ign(gl_FragCoord.xy) >= uFade) discard;
			if (textureLod(uDepth, vUv, 0.0).g < 0.5) discard;
			ivec2 t = ivec2(vUv * vec2(textureSize(uDepth, 0)));
			float r = depthAt(t).r;
			// Forgive steep slopes, which change on both sides of a texel; cut gaps, which change on one.
			float sx = slope(t, ivec2(1, 0), r), sy = slope(t, ivec2(0, 1), r);
			if (abs(r - vR) > uTear * uR * 0.5 + vCell + min(2.0 * (sx + sy), 0.025 * uR)) discard;
			// Skin stretched between two surfaces is far steeper than either of them.
			vec2 at = vUv * vec2(textureSize(uDepth, 0)), ax = dFdx(at), ay = dFdy(at);
			float rx = dFdx(vR), ry = dFdy(vR), det = ax.x * ay.y - ax.y * ay.x;
			float steep = length(vec2(rx * ay.y - ry * ax.y, ry * ax.x - rx * ay.x)) / max(abs(det), 1e-9);
			if (uTear < 1.0 && steep > 4.0 * vTexel + 1.5 * (sx + sy)) discard;
			vec3 c = texture2D(uColor, vUv).rgb;
			vec3 hue = 0.5 + 0.5 * cos(6.2831853 * (vPart * 0.61803399 + vec3(0.0, 0.33, 0.67)));
			gl_FragColor = vec4(mix(c, hue * (0.35 + 0.65 * dot(c, vec3(0.333))), uTint), 1.0);
			#include <colorspace_fragment>
		}`,
});

/**
 * Grids for all parts, together about as dense as one n × n grid.
 * @returns {THREE.BufferGeometry|null} null when no many-part map is loaded
 */
export function patchGrid(n) {
	if (!current) return null;
	if (current.grids.has(n)) return current.grids.get(n);
	const { map: { parts, w }, any, radius, grids } = current, pos = [], rect = [], win = [], part = [], index = [];
	parts.forEach((p, j) => {
		const s = p.w, sh = p.h, m = Math.max(2, Math.min(s, Math.round(s / w * n))), mh = Math.max(2, Math.min(sh, Math.round(sh / w * n))), ids = new Map();
		const cell = 0.5 * Math.sqrt(2 * Math.PI * (1 - Math.cos(p.reach))) * (p.win[2] - p.win[0]) / m;
		const vertex = (x, y) => {
			const k = y * (m + 1) + x;
			if (!ids.has(k)) {
				ids.set(k, part.length / 2);
				pos.push(x / m, y / mh, cell);
				rect.push(p.x, p.y, s, sh);
				win.push(...p.win);
				part.push(j, cell * 2 * m / s);
			}
			return ids.get(k);
		};
		for (let y = 0; y < mh; y++) for (let x = 0; x < m; x++) {
			// Skip cells that hold nothing.
			let used = false;
			for (let v = Math.floor(y / mh * sh); v < Math.min(sh, Math.ceil((y + 1) / mh * sh)) && !used; v++) for (let u = Math.floor(x / m * s); u < Math.min(s, Math.ceil((x + 1) / m * s)); u++) if (any[(p.y + v) * w + p.x + u]) { used = true; break; }
			if (!used) continue;
			const a = vertex(x, y), b = vertex(x + 1, y), c = vertex(x, y + 1), d = vertex(x + 1, y + 1);
			index.push(a, b, d, a, d, c);
		}
	});
	const g = new THREE.BufferGeometry();
	g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
	g.setAttribute('rect', new THREE.Float32BufferAttribute(rect, 4));
	g.setAttribute('win', new THREE.Float32BufferAttribute(win, 4));
	g.setAttribute('part', new THREE.Float32BufferAttribute(part, 2));
	g.setIndex(index);
	g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius);
	grids.set(n, g);
	return g;
}
