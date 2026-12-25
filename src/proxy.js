/**
 * @file proxy.js
 * Rebuilds a model from its sphere map on a camera-facing, displaced grid.
 */
import * as THREE from 'three';
import { patchMaterial, patchGrid, loadPatches } from './patches.js';

/** Screen-door noise, shared with the original's materials so a fade is an exact swap. */
export const DITHER = 'float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }';

/**
 * Fill empty texels from their neighbours (push-pull), so that filtering and
 * displacement near an edge never blend toward black or toward the centre.
 * @param {Float32Array} v interleaved values, n channels each
 * @param {Float32Array} k weight per texel, 0 = empty
 */
export function fill(v, k, w, h, n) {
	if (w <= 1 && h <= 1) return;
	const W = Math.max(1, (w + 1) >> 1), H = Math.max(1, (h + 1) >> 1), V = new Float32Array(W * H * n), K = new Float32Array(W * H);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const i = y * w + x, j = (y >> 1) * W + (x >> 1);
		if (!k[i]) continue;
		K[j]++;
		for (let c = 0; c < n; c++) V[j * n + c] += v[i * n + c];
	}
	for (let j = 0; j < K.length; j++) if (K[j]) {
		for (let c = 0; c < n; c++) V[j * n + c] /= K[j];
		K[j] = 1;
	}
	fill(V, K, W, H, n);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const i = y * w + x, j = (y >> 1) * W + (x >> 1);
		if (!k[i]) for (let c = 0; c < n; c++) v[i * n + c] = V[j * n + c];
	}
}

/** Average depth with neighbours that differ by one step at most: hides 8-bit terraces. */
export function deband(r, a, w, h, step, wrap = true) {
	const out = new Float32Array(r.length);
	for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
		const i = y * w + x;
		let s = r[i], n = 1;
		if (a[i]) for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
			const yy = y + dy;
			if (yy < 0 || yy >= h || (!wrap && (x + dx < 0 || x + dx >= w))) continue;
			const j = yy * w + (x + dx + w) % w;
			if (a[j] && Math.abs(r[j] - r[i]) <= step * 1.5) { s += r[j]; n++; }
		}
		out[i] = s / n;
	}
	return out;
}

/** Uniforms shared by all layers and copies. */
export const uniforms = {
	uR: { value: 1 }, uWrap: { value: 2.8 }, uPlace: { value: 1 },
	uTear: { value: 0.1 }, uCam: { value: new THREE.Vector3() }, uRight: { value: new THREE.Vector3(1, 0, 0) }, uFade: { value: 1 }, uTint: { value: 0 },
};

/** Materials for the current map, outermost layer first. */
export const materials = [];

/** One layer has its own textures and shares everything else. */
const layerMaterial = (color, depth) => new THREE.ShaderMaterial({
	uniforms: { ...uniforms, uColor: { value: color }, uDepth: { value: depth } }, side: THREE.DoubleSide,
	vertexShader: `
		uniform sampler2D uDepth;
		uniform float uR, uWrap, uPlace;
		uniform vec3 uCam, uRight;
		varying vec3 vDir, vPos;
		varying float vR, vCell;
		const float PI = 3.14159265359;
		void main() {
			// Billboard axes in the proxy's own space, so its transform is respected.
			vec3 fwd = normalize((inverse(modelMatrix) * vec4(uCam, 1.0)).xyz);
			vec3 up = normalize(cross(fwd, transpose(mat3(modelMatrix)) * uRight));
			vec3 right = cross(up, fwd);

			// Square grid to disc, then disc to a direction around the camera axis.
			vec2 q = position.xy, d = q * sqrt(1.0 - 0.5 * q.yx * q.yx);
			float rho = min(length(d), 1.0);
			float ang = mix(asin(rho), rho * uWrap, uPlace);
			vec2 side = rho > 1e-5 ? d / rho : vec2(0.0);
			vec3 dir = fwd * cos(ang) + (right * side.x + up * side.y) * sin(ang);

			float r = textureLod(uDepth, vec2(atan(dir.z, dir.x) / (2.0 * PI) + 0.5, acos(clamp(dir.y, -1.0, 1.0)) / PI), 0.0).r;
			vec3 hit = dir * r;                                                         // where the ray really landed
			vec3 flatPos = (right * d.x + up * d.y) * uR + fwd * dot(hit, fwd);         // quad pushed along the view axis only
			vPos = mix(flatPos, hit, uPlace);
			vDir = dir;
			vR = r;
			vCell = position.z;
			gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(vPos, 1.0);
		}`,
	fragmentShader: `
		uniform sampler2D uColor, uDepth;
		uniform float uR, uPlace, uTear, uFade;
		varying vec3 vDir, vPos;
		varying float vR, vCell;
		const float PI = 3.14159265359;
		${DITHER}
		float depthAt(ivec2 t, ivec2 size) {
			return texelFetch(uDepth, ivec2((t.x + size.x) % size.x, clamp(t.y, 0, size.y - 1)), 0).r;
		}
		void main() {
			if (ign(gl_FragCoord.xy) >= uFade) discard;
			vec3 dir = normalize(mix(vDir, normalize(vPos), uPlace));
			vec2 uv = vec2(atan(dir.z, dir.x) / (2.0 * PI) + 0.5, acos(clamp(dir.y, -1.0, 1.0)) / PI);
			// atan jumps from 1 to 0 at the seam; unwrap the derivatives so mips stay correct.
			vec2 gx = dFdx(uv), gy = dFdy(uv);
			gx.x -= round(gx.x);
			gy.x -= round(gy.x);
			vec4 c = textureGrad(uColor, uv, gx, gy);
			if (c.a < 0.5) discard;
			// If the interpolated surface is not where the map says it should be, this is stretched skin.
			ivec2 sz = textureSize(uDepth, 0);
			ivec2 t = min(ivec2(uv * vec2(sz)), sz - 1);
			float r = depthAt(t, sz);
			// A steep but unbroken slope changes on both sides of a texel, a gap only on one. Forgive slopes.
			float sx = min(abs(depthAt(t + ivec2(1, 0), sz) - r), abs(depthAt(t - ivec2(1, 0), sz) - r));
			float sy = min(abs(depthAt(t + ivec2(0, 1), sz) - r), abs(depthAt(t - ivec2(0, 1), sz) - r));
			if (abs(r - vR) > (uTear + vCell) * uR + min(3.0 * (sx + sy), 0.05 * uR)) discard;
			gl_FragColor = vec4(c.rgb, 1.0);
			#include <colorspace_fragment>
		}`,
});

/** Turn one layer's bytes into a filtered colour texture and a depth texture. */
function layerTextures(px, w, h, rMin, rMax) {
	const n = w * h, step = (rMax - rMin) / 254, a = new Float32Array(n), col = new Float32Array(n * 3);
	let r = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		a[i] = px[i * 4 + 3] ? 1 : 0;
		r[i] = rMin + (px[i * 4 + 3] - 1) * step;
		for (let c = 0; c < 3; c++) col[i * 3 + c] = px[i * 4 + c];
	}
	r = deband(r, a, w, h, step);
	fill(r, a, w, h, 1);
	fill(col, a, w, h, 3);
	const rgba = new Uint8Array(n * 4), half = new Uint16Array(n);
	for (let i = 0; i < n; i++) {
		for (let c = 0; c < 3; c++) rgba[i * 4 + c] = col[i * 3 + c];
		rgba[i * 4 + 3] = a[i] * 255;
		half[i] = THREE.DataUtils.toHalfFloat(r[i]);
	}
	const make = (data, fmt, type, min) => {
		const t = new THREE.DataTexture(data, w, h, fmt, type);
		t.wrapS = THREE.RepeatWrapping;
		t.magFilter = THREE.LinearFilter;
		t.minFilter = min;
		t.generateMipmaps = min !== THREE.LinearFilter;
		t.needsUpdate = true;
		return t;
	};
	const color = make(rgba, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearMipmapLinearFilter);
	color.colorSpace = THREE.SRGBColorSpace;
	color.anisotropy = 4;
	return [color, make(half, THREE.RedFormat, THREE.HalfFloatType, THREE.LinearFilter)];
}

/** Load a decoded map: one material per layer. */
export function setMap(map) {
	const { px, w, h, layers, rMin, rMax } = map;
	for (const m of materials) {
		m.uniforms.uColor.value.dispose();
		m.uniforms.uDepth.value.dispose();
		m.dispose();
	}
	loadPatches(null);
	const n = w * h * 4;
	materials.length = 0;
	if (map.parts) {
		const tex = loadPatches(map);
		materials.push(patchMaterial(uniforms, tex));
		uniforms.uR.value = tex.radius;
		return;
	}
	for (let i = 0; i < layers; i++) materials.push(layerMaterial(...layerTextures(px.subarray(i * n, i * n + n), w, h, rMin, rMax)));
	uniforms.uR.value = rMax;
	for (const g of grids.values()) g.boundingSphere.radius = rMax * 1.5;
}

/** Grid geometries by subdivision count. */
const grids = new Map();

/**
 * @param {number} n quads per side; for a many-part map, the side of a grid shared out among its parts
 */
export function grid(n) {
	const patches = patchGrid(n);
	if (patches) return patches;
	if (!grids.has(n)) {
		const g = new THREE.PlaneGeometry(2, 2, n, n), p = g.attributes.position;
		// z is unused by the flat grid, so it carries a tolerance for coarse cells.
		for (let i = 0; i < p.count; i++) p.setZ(i, 1 / n);
		g.deleteAttribute('normal');
		g.deleteAttribute('uv');
		g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), uniforms.uR.value * 1.5);
		grids.set(n, g);
	}
	return grids.get(n);
}
