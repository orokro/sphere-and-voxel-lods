/**
 * @file bake.js
 * Turns a model into an equirectangular RGB + depth map.
 *
 * Conceptually: put an inverted sphere around the model and fire a ray inward
 * from every point on it. The first surface each ray meets is also the
 * OUTERMOST surface along that direction as seen from the centre. So rather
 * than tracing rays, we render a cube map from the centre with the depth test
 * reversed (farthest wins), which gives the same answer on the GPU.
 *
 * Surfaces that can't be seen from outside the model are skipped throughout.
 *
 * One surface per ray misses anything facing the centre, such as the back of a
 * head that sits off to one side. So rays can continue: each further layer
 * repeats the render, ignoring everything at or beyond the layer before it.
 */
import * as THREE from 'three';

/** Nearest two surfaces along a ray that still count as separate layers. */
const GAP = 0.004;

/** Views from outside used to decide what can be seen: an 8 × 8 atlas of depth images. */
const VIEWS = 64, TILE = 256, SPAN = 1.04, REACH = 1.5;
/** How far below the seen surface a point may be and still count as seen. */
const SLACK = 0.014;

/** Evenly spread view directions, each with its image axes. */
const views = Array.from({ length: VIEWS }, (_, i) => {
	const y = 1 - (i + 0.5) / VIEWS * 2, a = i * 2.399963, q = Math.sqrt(1 - y * y), dir = new THREE.Vector3(q * Math.cos(a), y, q * Math.sin(a));
	const right = new THREE.Vector3(0, 1, 0).cross(dir).normalize();
	return { dir, right, up: dir.clone().cross(right) };
});

/**
 * Photograph the model's depth from every outside view.
 * Each texel stores how far toward the viewer the first surface is.
 */
function lookFromOutside(renderer, scene, meshes) {
	const rt = new THREE.WebGLRenderTarget(TILE * 8, TILE * 8, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
	const cam = new THREE.OrthographicCamera(-SPAN, SPAN, SPAN, -SPAN, 0, REACH * 2), made = new Map();
	const conv = m => {
		if (!made.has(m)) {
			const d = new THREE.MeshBasicMaterial({ map: m.map ?? null, alphaMap: m.alphaMap ?? null, opacity: m.opacity, side: m.side, blending: THREE.NoBlending });
			d.alphaTest = m.transparent ? Math.max(m.alphaTest, 0.35) : m.alphaTest;
			d.onBeforeCompile = s => {
				s.fragmentShader = s.fragmentShader.replace('#include <dithering_fragment>', `gl_FragColor = vec4(${REACH.toFixed(1)} - ${(REACH * 2).toFixed(1)} * gl_FragCoord.z);`);
			};
			d.customProgramCacheKey = () => 'outside';
			made.set(m, d);
		}
		return made.get(m);
	};
	for (const [o, m] of meshes) o.material = Array.isArray(m) ? m.map(conv) : conv(m);
	const col = renderer.getClearColor(new THREE.Color()), a = renderer.getClearAlpha(), auto = renderer.autoClear;
	renderer.setClearColor(0, 0);
	renderer.setRenderTarget(rt);
	renderer.clear();
	renderer.autoClear = false;
	views.forEach(({ dir, up }, i) => {
		cam.position.copy(dir).multiplyScalar(REACH);
		cam.up.copy(up);
		cam.lookAt(0, 0, 0);
		rt.viewport.set(i % 8 * TILE, Math.floor(i / 8) * TILE, TILE, TILE);
		renderer.setRenderTarget(rt);
		renderer.render(scene, cam);
	});
	renderer.autoClear = auto;
	renderer.setClearColor(col, a);
	const data = new Float32Array(rt.width * rt.height * 4);
	renderer.readRenderTargetPixels(rt, 0, 0, rt.width, rt.height, data);
	renderer.setRenderTarget(null);
	for (const [o, m] of meshes) o.material = m;
	for (const m of made.values()) m.dispose();
	/** CPU version of the shader's test. */
	const visible = p => views.some(({ dir, right, up }, i) => {
		const x = Math.floor((p.dot(right) / SPAN * 0.5 + 0.5) * TILE), y = Math.floor((p.dot(up) / SPAN * 0.5 + 0.5) * TILE);
		return p.dot(dir) > data[((Math.floor(i / 8) * TILE + y) * rt.width + i % 8 * TILE + x) * 4] - SLACK;
	});
	return { rt, visible };
}

/** Uniforms shared by every bake material: the outside views, which layer, and the layer before it. */
const peel = {
	uSeen: { value: null }, uDirs: { value: views.map(v => v.dir) }, uRights: { value: views.map(v => v.right) }, uUps: { value: views.map(v => v.up) },
	uLayer: { value: 0 }, uKeep: { value: false }, uPrev: { value: null } };

/**
 * Clone a material so it can be drawn from the centre looking out, yet be lit
 * as if seen from the side its surface faces. Alpha carries the distance.
 * @param {THREE.Material} m
 */
function bakeMaterial(m) {
	const b = m.clone(), oneSided = m.side === THREE.FrontSide;
	b.side = THREE.DoubleSide;
	b.depthFunc = THREE.GreaterDepth;
	b.depthTest = b.depthWrite = true;
	b.blending = THREE.NoBlending;
	if (m.transparent) b.alphaTest = Math.max(m.alphaTest, 0.35);
	b.transparent = false;
	if (b.transmission) b.transmission = 0;
	b.onBeforeCompile = s => {
		Object.assign(s.uniforms, peel);
		s.vertexShader = s.vertexShader
			.replace('void main() {', 'varying vec3 vBake;\nvoid main() {')
			.replace('#include <project_vertex>', '#include <project_vertex>\nvBake = mvPosition.xyz;');
		const normals = THREE.ShaderChunk.normal_fragment_begin
			.replace('gl_FrontFacing ? 1.0 : - 1.0', 'bakeFace')
			.replace('normalize( cross( fdx, fdy ) )', 'bakeView * normalize( cross( fdx, fdy ) )');
		s.fragmentShader = s.fragmentShader
			.replace('void main() {', `
				varying vec3 vBake;
				uniform int uLayer;
				uniform bool uKeep;
				uniform samplerCube uPrev;
				uniform sampler2D uSeen;
				uniform vec3 uDirs[${VIEWS}], uRights[${VIEWS}], uUps[${VIEWS}];
				bool seenFromOutside(vec3 p) {
					for (int i = 0; i < ${VIEWS}; i++) {
						vec2 q = vec2(dot(p, uRights[i]), dot(p, uUps[i])) / ${SPAN} * 0.5 + 0.5;
						float d = texelFetch(uSeen, ivec2(i % 8, i / 8) * ${TILE} + ivec2(q * ${TILE}.0), 0).r;
						if (dot(p, uDirs[i]) > d - ${SLACK}) return true;
					}
					return false;
				}
				#define vViewPosition (vViewPosition * bakeView)
				void main() {
					mat3 toWorld = transpose(mat3(viewMatrix));
					// Peel: from the second layer on, only accept surfaces nearer the centre than the last one.
					if (uLayer > 0 && length(vBake) > textureLod(uPrev, toWorld * vBake, 0.0).a - ${GAP}) discard;
					// Parts nobody can see from outside would only waste layers.
					if (!seenFromOutside(cameraPosition + toWorld * vBake)) discard;
					// The outermost hit is seen from outside. Deeper hits are lit from whichever side they face.
					bool outer = uLayer == 0 && ${!oneSided};
					${oneSided ? 'if (gl_FrontFacing && !uKeep) discard;' : ''}
					float bakeView = gl_FrontFacing && !outer ? 1.0 : -1.0;
					float bakeFace = gl_FrontFacing && outer ? -1.0 : 1.0;`)
			.replace('#include <normal_fragment_begin>', normals)
			.replace('#include <dithering_fragment>', '#include <dithering_fragment>\ngl_FragColor = vec4(min(gl_FragColor.rgb, 1.0), length(vBake));');
	};
	b.customProgramCacheKey = () => 'bake' + oneSided;
	return b;
}

/** Fullscreen pass that unwraps the cube map into an equirectangular image. */
const unwrap = new THREE.ShaderMaterial({
	uniforms: { cube: { value: null }, size: { value: new THREE.Vector2() } },
	vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
	fragmentShader: `
		uniform samplerCube cube;
		uniform vec2 size;
		vec4 at(vec2 px) {
			float lon = (px.x / size.x - 0.5) * 6.28318530718;
			float t = px.y / size.y * 3.14159265359;
			return textureLod(cube, vec3(sin(t) * cos(lon), cos(t), sin(t) * sin(lon)), 0.0);
		}
		void main() {
			vec4 mid = at(gl_FragCoord.xy);
			vec4 sum = vec4(mid.rgb, 1.0);
			// 16 colour samples per texel, skipping any that hit a different surface.
			if (mid.a > 0.0) for (int i = 0; i < 16; i++) {
				vec4 s = at(floor(gl_FragCoord.xy) + (vec2(float(i % 4), float(i / 4)) + 0.5) / 4.0);
				if (s.a > 0.0 && abs(s.a - mid.a) < 0.03) sum += vec4(s.rgb, 1.0);
			}
			gl_FragColor = vec4(sRGBTransferOETF(vec4(sum.rgb / sum.a, 1.0)).rgb, mid.a);
		}`,
	depthTest: false, depthWrite: false,
});
const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), unwrap);
quad.frustumCulled = false;
const flatCam = new THREE.Camera();

/**
 * Bakes maps of one model. Keeps its materials and targets between bakes,
 * because recompiling shaders is by far the slowest part.
 */
export class Baker {
	/**
	 * @param {THREE.WebGLRenderer} renderer
	 * @param {THREE.Scene} scene holds the lights, environment and the model
	 * @param {THREE.Object3D} root the model
	 */
	constructor(renderer, scene, root) {
		Object.assign(this, { renderer, scene, root, meshes: [], made: new Map(), cubes: [], face: 0 });
		const conv = m => {
			if (!this.made.has(m)) this.made.set(m, bakeMaterial(m));
			return this.made.get(m);
		};
		root.traverse(o => {
			if (o.isMesh) this.meshes.push([o, o.material, Array.isArray(o.material) ? o.material.map(conv) : conv(o.material)]);
		});
		this.outside = lookFromOutside(renderer, scene, this.meshes);
		this.points = samplePoints(root, this.outside.visible);
	}

	/** Two cube targets are enough: each layer only needs the one before it. */
	resize(face) {
		if (face === this.face) return;
		this.cubes.forEach(c => c.dispose());
		this.face = face;
		this.cubes = [0, 1].map(() => new THREE.WebGLCubeRenderTarget(face, {
			type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false,
		}));
	}

	/**
	 * Bake RGBA8 layers, stacked top to bottom, outermost first. Colour is sRGB;
	 * alpha 0 = nothing hit, 1..255 = distance from the centre.
	 * @param {THREE.Vector3} centre point that all rays aim at
	 * @param {number} w width of the map
	 * @param {number} layers surfaces to store per ray
	 * @param {number} face cube face size in pixels
	 * @returns {{px:Uint8Array,w:number,h:number,layers:number,rMin:number,rMax:number}} h is the height of one layer
	 */
	bake(centre, w, layers, face) {
		const { renderer, scene } = this, h = w >> 1, n = w * h * 4, all = new Float32Array(n * layers);
		this.resize(face);
		const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType, depthBuffer: false });
		const col = renderer.getClearColor(new THREE.Color()), a = renderer.getClearAlpha(), depth = renderer.state.buffers.depth;
		for (const [o, , m] of this.meshes) o.material = m;
		renderer.setClearColor(0, 0);
		peel.uKeep.value = layers > 1;
		peel.uSeen.value = this.outside.rt.texture;
		for (let i = 0; i < layers; i++) {
			const cube = this.cubes[i % 2], cam = new THREE.CubeCamera(0.002, 10, cube);
			cam.position.copy(centre);
			peel.uLayer.value = i;
			peel.uPrev.value = this.cubes[(i + 1) % 2].texture;
			depth.setClear(0);
			cam.update(renderer, scene);
			depth.setClear(1);
			unwrap.uniforms.cube.value = cube.texture;
			unwrap.uniforms.size.value.set(w, h);
			renderer.setRenderTarget(target);
			renderer.render(quad, flatCam);
			renderer.readRenderTargetPixels(target, 0, 0, w, h, all.subarray(i * n, i * n + n));
			renderer.setRenderTarget(null);
		}
		peel.uPrev.value = peel.uSeen.value = null;
		renderer.setClearColor(col, a);
		for (const [o, m] of this.meshes) o.material = m;
		target.dispose();
		return pack(all, w, h, layers);
	}

	/**
	 * Search for the aim point whose map holds the most surface: a coarse grid
	 * through the model's box, then smaller steps around the best so far.
	 * @param {THREE.Vector3} half half the size of the model's box
	 * @param {number} layers
	 * @param {() => Promise<void>} pause lets the page breathe between tries
	 */
	async findCentre(half, layers, pause) {
		let best = new THREE.Vector3(), top = -1, middle;
		const tried = new Set(), test = p => {
			const key = p.toArray().map(v => v.toFixed(3)).join();
			if (tried.has(key)) return;
			tried.add(key);
			let s = 0;
			try { s = this.seen(this.bake(p, 256, layers, 128), p, 3, true); } catch { /* nothing hit from here */ }
			if (s > top + 0.01) { top = s; best = p.clone(); }
		};
		test(best);
		middle = top;
		for (const step of [0.5, 0.2]) {
			const from = best.clone();
			for (let i = 0; i < 27; i++) test(new THREE.Vector3(i % 3 - 1, Math.floor(i / 3) % 3 - 1, Math.floor(i / 9) - 1).multiply(half).multiplyScalar(step).add(from));
			await pause();
		}
		// Off-centre points sample the far side more coarsely, so only move for a clear gain.
		return top - middle > 0.04 ? best : new THREE.Vector3();
	}

	/**
	 * Share of the model's visible surface that made it into a map, from random points
	 * on the surface compared with the stored distances.
	 * @param {number} skip test every skip-th point only
	 * @param {boolean} grazing count surfaces nearly parallel to their ray for less, since they rebuild badly
	 * @returns {number} 0..1
	 */
	seen(map, centre, skip = 1, grazing = false) {
		const { px, w, h, layers, rMin, rMax } = map, P = this.points;
		let hit = 0, n = 0;
		for (let i = 0; i < P.length; i += 6 * skip) {
			const x = P[i] - centre.x, y = P[i + 1] - centre.y, z = P[i + 2] - centre.z, r = Math.hypot(x, y, z);
			const u = Math.floor((Math.atan2(z, x) / (2 * Math.PI) + 0.5) * w) % w;
			const v = Math.min(h - 1, Math.floor(Math.acos(THREE.MathUtils.clamp(y / r, -1, 1)) / Math.PI * h));
			const worth = grazing ? Math.min(1, Math.abs(x * P[i + 3] + y * P[i + 4] + z * P[i + 5]) / r * 2.5) : 1;
			n++;
			for (let l = 0; l < layers; l++) {
				const a = px[((l * h + v) * w + u) * 4 + 3];
				if (a && Math.abs(rMin + (a - 1) / 254 * (rMax - rMin) - r) < 0.025) { hit += worth; break; }
			}
		}
		return hit / n;
	}

	dispose() {
		this.outside.rt.dispose();
		this.cubes.forEach(c => c.dispose());
		for (const m of this.made.values()) m.dispose();
	}
}

/** Quantise float layers to bytes, spreading depth over the range actually used. */
function pack(f, w, h, layers) {
	let rMin = Infinity, rMax = 0;
	for (let i = 3; i < f.length; i += 4) if (f[i] > 0) {
		if (f[i] < rMin) rMin = f[i];
		if (f[i] > rMax) rMax = f[i];
	}
	if (!rMax) throw new Error('No ray hit the model. Try moving the ray centre.');
	const px = new Uint8Array(f.length), k = 254 / Math.max(rMax - rMin, 1e-6);
	for (let i = 0; i < f.length; i += 4) if (f[i + 3] > 0) {
		px[i] = f[i] * 255 + 0.5;
		px[i + 1] = f[i + 1] * 255 + 0.5;
		px[i + 2] = f[i + 2] * 255 + 0.5;
		px[i + 3] = 1 + Math.round((f[i + 3] - rMin) * k);
	}
	return { px, w, h, layers, rMin, rMax };
}

/** Spread points evenly over the part of the model's surface that passes a test. @returns {Float32Array} position and normal, six numbers each */
function samplePoints(root, visible, count = 24000) {
	const tris = [], a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
	root.updateWorldMatrix(true, true);
	let total = 0, all = 0;
	root.traverse(o => { if (o.isMesh) all += (o.geometry.index ?? o.geometry.attributes.position).count / 3; });
	const step = Math.max(1, Math.ceil(all / 200000));
	root.traverse(o => {
		if (!o.isMesh) return;
		const ix = o.geometry.index, n = (ix ?? o.geometry.attributes.position).count;
		for (let i = 0; i + 2 < n; i += 3 * step) {
			[a, b, c].forEach((v, j) => o.getVertexPosition(ix ? ix.getX(i + j) : i + j, v).applyMatrix4(o.matrixWorld));
			const e = b.clone().sub(a), g = c.clone().sub(a);
			total += e.clone().cross(g).length();
			tris.push([total, a.clone(), e, g]);
		}
	});
	const out = [], p = new THREE.Vector3();
	for (let i = 0, t = 0; i < count && tris.length; i++) {
		while (t < tris.length - 1 && tris[t][0] < (i + 0.5) / count * total) t++;
		let u = Math.random(), v = Math.random();
		if (u + v > 1) { u = 1 - u; v = 1 - v; }
		p.copy(tris[t][1]).addScaledVector(tris[t][2], u).addScaledVector(tris[t][3], v);
		if (!visible(p)) continue;
		out.push(...p);
		p.copy(tris[t][2]).cross(tris[t][3]).normalize();
		out.push(...p);
	}
	return new Float32Array(out);
}
