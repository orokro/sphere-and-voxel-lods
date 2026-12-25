/**
 * @file extract.js
 * Pulls plain triangles and pixels out of a three.js model, for the worker.
 */
import * as THREE from 'three';

const pixels = new Map();
/** A texture's pixels, read back through a canvas. */
function read(map) {
	if (pixels.has(map)) return pixels.get(map);
	const img = map.image, k = Math.min(1, 2048 / Math.max(img.width, img.height)), w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
	let data;
	if (img.data) return { w: img.width, h: img.height, data: Uint8Array.from(img.data), repeat: true };
	const c = document.createElement('canvas');
	c.width = w;
	c.height = h;
	const x = c.getContext('2d', { willReadFrequently: true });
	x.drawImage(img, 0, 0, w, h);
	data = new Uint8Array(x.getImageData(0, 0, w, h).data.buffer);
	const out = { w, h, data, repeat: map.wrapS !== THREE.ClampToEdgeWrapping };
	pixels.set(map, out);
	return out;
}

/**
 * @param {THREE.Object3D} root already scaled into the cube from -1 to 1
 * @returns triangles in the cube from 0 to 1, with materials
 */
export function extract(root) {
	pixels.clear();
	const pos = [], uv = [], col = [], mat = [], mats = [], ids = new Map(), v = new THREE.Vector3(), t = new THREE.Vector2(), c = new THREE.Color();
	let coloured = false;
	root.updateMatrixWorld(true);
	root.traverse(o => {
		if (!o.isMesh) return;
		const g = o.geometry, ix = g.index, count = (ix ?? g.attributes.position).count, list = [o.material].flat();
		const groups = Array.isArray(o.material) && g.groups.length ? g.groups : [{ start: 0, count, materialIndex: 0 }];
		const world = new Float32Array(g.attributes.position.count * 3);
		for (let i = 0; i < g.attributes.position.count; i++) o.getVertexPosition(i, v).applyMatrix4(o.matrixWorld).multiplyScalar(0.5).addScalar(0.5).toArray(world, i * 3);
		for (const gr of groups) {
			const m = list[gr.materialIndex ?? 0];
			// Clear glass would hide what is behind it, so leave it out.
			if (!m || (m.transparent && m.opacity < 0.35)) continue;
			if (!ids.has(m)) {
				c.copy(m.color ?? new THREE.Color(1, 1, 1)).convertLinearToSRGB();
				const tex = m.map?.image ? read(m.map) : null;
				const pbr = m.isMeshStandardMaterial;
				ids.set(m, mats.push({
					rgb: c.toArray(), tex, cut: m.transparent ? 0.35 : m.alphaTest || 0,
					// Older materials have no metalness; call them a dull plastic.
					metal: pbr ? m.metalness : 0, rough: pbr ? m.roughness : 0.7,
					metalTex: m.metalnessMap?.image ? read(m.metalnessMap) : null, roughTex: m.roughnessMap?.image ? read(m.roughnessMap) : null,
				}) - 1);
			}
			const map = m.map ?? m.roughnessMap ?? m.metalnessMap, U = map ? g.attributes[map.channel ? 'uv' + map.channel : 'uv'] : null, K = m.vertexColors ? g.attributes.color : null;
			if (map) map.updateMatrix();
			if (K) coloured = true;
			for (let i = gr.start; i + 2 < Math.min(count, gr.start + gr.count); i += 3) {
				for (let j = 0; j < 3; j++) {
					const a = ix ? ix.getX(i + j) : i + j;
					pos.push(world[a * 3], world[a * 3 + 1], world[a * 3 + 2]);
					if (U) {
						t.set(U.getX(a), U.getY(a)).applyMatrix3(map.matrix);
						uv.push(t.x, map.flipY ? 1 - t.y : t.y);
					} else uv.push(0, 0);
					if (K) c.setRGB(K.getX(a), K.getY(a), K.getZ(a)).convertLinearToSRGB(); else c.setRGB(1, 1, 1);
					col.push(c.r, c.g, c.b);
				}
				mat.push(ids.get(m));
			}
		}
	});
	pixels.clear();
	return { pos: Float32Array.from(pos), uv: Float32Array.from(uv), col: coloured ? Float32Array.from(col) : null, mat: Uint16Array.from(mat), mats };
}
