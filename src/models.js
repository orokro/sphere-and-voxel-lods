/**
 * @file models.js
 * Built-in sample models, and loading of dropped files.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { ImprovedNoise } from 'three/addons/math/ImprovedNoise.js';

const mat = (color, roughness = 0.6, metalness = 0) => new THREE.MeshStandardMaterial({ color, roughness, metalness });

/** Colour a geometry per vertex. */
function paint(geo, fn) {
	const p = geo.attributes.position, c = new THREE.Color(), out = new Float32Array(p.count * 3);
	for (let i = 0; i < p.count; i++) { fn(c, i); c.toArray(out, i * 3); }
	geo.setAttribute('color', new THREE.BufferAttribute(out, 3));
	return geo;
}

const samples = {
	boulder() {
		const noise = new ImprovedNoise(), v = new THREE.Vector3(), hs = [];
		let g = new THREE.IcosahedronGeometry(1, 70);
		g.deleteAttribute('normal');
		g.deleteAttribute('uv');
		g = mergeVertices(g);
		const p = g.attributes.position;
		for (let i = 0; i < p.count; i++) {
			v.fromBufferAttribute(p, i).normalize();
			let h = 0;
			for (let o = 0, f = 1.6, a = 0.34; o < 6; o++, f *= 2.1, a *= 0.48) h += (0.5 - Math.abs(noise.noise(v.x * f + 9, v.y * f + 4, v.z * f))) * a;
			hs.push(h);
			v.multiplyScalar(0.8 + h);
			p.setXYZ(i, v.x * 1.15, v.y * 0.85, v.z);
		}
		g.computeVertexNormals();
		const lo = new THREE.Color('#4a4038'), hi = new THREE.Color('#c9b69a'), moss = new THREE.Color('#5f7d32'), nor = g.attributes.normal;
		paint(g, (c, i) => c.copy(lo).lerp(hi, THREE.MathUtils.smoothstep(hs[i], 0.1, 0.32)).lerp(moss, THREE.MathUtils.smoothstep(nor.getY(i), 0.6, 0.85)));
		return new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }));
	},
	knot() {
		const g = new THREE.TorusKnotGeometry(0.7, 0.24, 300, 40), uv = g.attributes.uv, red = new THREE.Color('#d9002a'), pale = new THREE.Color('#f3efe6');
		paint(g, (c, i) => c.copy(Math.floor(uv.getX(i) * 40) % 2 ? red : pale));
		return new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.35 }));
	},
	chair() {
		const g = new THREE.Group(), wood = mat('#a8622f', 0.55), seat = mat('#1f5fa8', 0.8);
		const add = (w, h, d, x, y, z, m = wood) => { const o = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 6, Math.min(w, h, d) * 0.3), m); o.position.set(x, y, z); g.add(o); };
		for (const x of [-0.42, 0.42]) { add(0.1, 0.9, 0.1, x, 0.45, 0.42); add(0.1, 2, 0.1, x, 1, -0.42); add(0.06, 0.06, 0.8, x, 0.35, 0); }
		add(0.96, 0.08, 0.96, 0, 0.92, 0);
		add(0.88, 0.1, 0.84, 0, 1, 0.03, seat);
		for (const y of [1.35, 1.6, 1.85]) add(0.8, 0.12, 0.05, 0, y, -0.42);
		return g;
	},
	car() {
		const g = new THREE.Group(), body = mat('#d9002a', 0.3, 0.1), glass = mat('#16222b', 0.1, 0.3), tyre = mat('#1b1b1b', 0.9), rim = mat('#c9c9c9', 0.3, 0.7), lamp = mat('#fff2c4', 0.3), dark = mat('#2b2b2b', 0.7);
		const add = (geo, m, x, y, z) => { const o = new THREE.Mesh(geo, m); o.position.set(x, y, z); g.add(o); return o; };
		const slab = (pts, depth, bevel) => {
			const s = new THREE.Shape(pts.map(p => new THREE.Vector2(...p)));
			return new THREE.ExtrudeGeometry(s, { depth, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 8, steps: 1 }).translate(0, 0, -depth / 2);
		};
		const arch = cx => Array.from({ length: 17 }, (_, i) => [cx - Math.cos(i / 16 * Math.PI) * 0.37, 0.3 + Math.sin(i / 16 * Math.PI) * 0.37]).reverse();
		add(slab([[-1.65, 0.3], [-1.7, 0.78], [-0.95, 0.9], [0.85, 0.92], [1.6, 0.85], [1.65, 0.3], ...arch(1.02), ...arch(-1.02)], 1.3, 0.07), body, 0, 0, 0);
		add(slab([[-0.7, 0.9], [-0.3, 1.32], [0.6, 1.34], [1.1, 0.92]], 1.02, 0.08), glass, 0, 0, 0);
		add(new RoundedBoxGeometry(0.98, 0.08, 1.14, 5, 0.04), body, 0.16, 1.42, 0);
		const wheel = new THREE.CylinderGeometry(0.31, 0.31, 0.26, 48).rotateX(Math.PI / 2), hub = new THREE.CylinderGeometry(0.18, 0.18, 0.28, 6).rotateX(Math.PI / 2);
		for (const x of [-1.02, 1.02]) for (const z of [-0.62, 0.62]) { add(wheel, tyre, x, 0.3, z); add(hub, rim, x, 0.3, z); }
		for (const z of [-0.48, 0.48]) {
			add(new THREE.SphereGeometry(0.13, 24, 16), lamp, -1.71, 0.66, z).scale.x = 0.5;
			add(new RoundedBoxGeometry(0.12, 0.12, 0.2, 4, 0.03), glass, -0.5, 1, z * 1.72);
		}
		add(new RoundedBoxGeometry(0.16, 0.14, 1.5, 4, 0.05), dark, -1.72, 0.4, 0);
		add(new RoundedBoxGeometry(0.16, 0.14, 1.5, 4, 0.05), dark, 1.7, 0.4, 0);
		// Roof spoiler on posts, so rays have something to get wrong.
		add(new RoundedBoxGeometry(0.3, 0.05, 1.3, 4, 0.02), dark, 1.5, 1.22, 0);
		for (const z of [-0.45, 0.45]) add(new THREE.BoxGeometry(0.08, 0.3, 0.05), dark, 1.5, 1.05, z);
		return g;
	},
};

/** Build a sample. Its size is that of the same model exported as GLB. */
export async function sample(name) {
	const root = samples[name]();
	const glb = await new GLTFExporter().parseAsync(root, { binary: true });
	return { root, bytes: glb.byteLength, name };
}

/** Files being loaded, by the blob URL handed to three's loaders. */
const blobs = new Map();
const load = THREE.FileLoader.prototype.load;
/**
 * Serve blob: and data: URLs without fetch(), which a page's security policy
 * may refuse. Everything else goes through three's normal loader.
 */
THREE.FileLoader.prototype.load = function (url, ok, progress, fail) {
	const real = this.manager.resolveURL((this.path || '') + url);
	const done = blob => (this.responseType === 'arraybuffer' ? blob.arrayBuffer() : blob.text().then(t => this.responseType === 'json' ? JSON.parse(t) : t)).then(ok, fail);
	if (blobs.has(real)) return done(blobs.get(real));
	const m = /^data:([^,]*),(.*)$/s.exec(url);
	if (m) return done(new Blob([m[1].endsWith('base64') ? Uint8Array.from(atob(m[2]), c => c.charCodeAt(0)) : decodeURIComponent(m[2])]));
	return load.call(this, url, ok, progress, fail);
};

const ext = f => f.name.split('.').pop().toLowerCase();
const FORMATS = ['glb', 'gltf', 'fbx', 'obj', 'stl', 'ply'];

/**
 * Load whichever model is among the files; the rest are its textures and buffers.
 * @param {File[]} files
 */
export async function open(files) {
	const main = files.find(f => FORMATS.includes(ext(f)));
	if (!main) throw new Error('No GLB, GLTF, FBX, OBJ, STL or PLY file found in that drop.');
	const urls = new Map(), missing = [], manager = new THREE.LoadingManager();
	for (const f of files) {
		const u = URL.createObjectURL(f);
		urls.set(f.name.toLowerCase(), u);
		blobs.set(u, f);
	}
	// Models refer to files by path; match on the file name alone.
	manager.setURLModifier(u => {
		if (/^(blob|data):/.test(u) || u.endsWith('draco_decoder.js')) return u;
		const n = decodeURIComponent(u).split(/[\\/]/).pop().toLowerCase();
		if (!urls.has(n) && n) missing.push(n);
		return urls.get(n) ?? 'data:,';
	});
	// Textures finish after the parse, so wait until the manager goes quiet.
	const idle = new Promise(r => { manager.onLoad = r; });
	manager.itemStart('main');
	const kind = ext(main), buf = await main.arrayBuffer(), text = () => new TextDecoder().decode(buf);
	let root;
	if (kind === 'glb' || kind === 'gltf') {
		const draco = new DRACOLoader(manager).setDecoderPath('./draco/').setDecoderConfig({ type: 'js' });
		const loader = new GLTFLoader(manager).setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
		loader.register(p => { p.textureLoader = new THREE.TextureLoader(manager); return { name: 'image-textures' }; });
		root = (await loader.parseAsync(buf, '')).scene;
		draco.dispose();
	} else if (kind === 'fbx') root = new FBXLoader(manager).parse(buf, '');
	else if (kind === 'obj') {
		const loader = new OBJLoader(manager), mtl = files.find(f => ext(f) === 'mtl');
		if (mtl) {
			const m = new MTLLoader(manager).parse(await mtl.text(), '');
			m.preload();
			loader.setMaterials(m);
		}
		root = loader.parse(text());
	} else {
		const g = kind === 'stl' ? new STLLoader().parse(buf) : new PLYLoader().parse(buf);
		if (!g.attributes.normal) g.computeVertexNormals();
		root = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: g.attributes.color ? 0xffffff : 0xb9b9b9, vertexColors: !!g.attributes.color, roughness: 0.6 }));
	}
	manager.itemEnd('main');
	await Promise.race([idle, new Promise(r => setTimeout(r, 8000))]);
	for (const u of urls.values()) { URL.revokeObjectURL(u); blobs.delete(u); }
	// Lights inside a model would light the original but not the baked map's neighbours.
	const drop = [];
	let meshes = 0;
	root.traverse(o => {
		if (o.isLight || o.isLine || o.isPoints || o.isSprite) drop.push(o);
		else if (o.isMesh) {
			meshes++;
			if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals();
		}
	});
	drop.forEach(o => o.removeFromParent());
	if (!meshes) throw new Error('That file has no mesh in it.');
	return { root, bytes: files.reduce((s, f) => s + f.size, 0), name: main.name, missing };
}
