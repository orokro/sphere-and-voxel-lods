/**
 * @file splats.js
 * Draws voxels as one smooth, solid surface. Each voxel is a single point.
 *
 *   1. Front: every voxel is a small solid disc, written as depth only. This
 *      finds the nearest surface and decides which pixels the model covers.
 *   2. Blend: every voxel is a larger soft disc, added up only where it lies on
 *      that front surface. So colours mix with neighbours, but never with the
 *      background or with a surface further back.
 *   3. Finish: divide by the total weight, light it, and put it on screen.
 *
 * Nothing is see-through, so nothing has to be sorted.
 */
import * as THREE from 'three';

/** Uniforms shared by the passes and the cubes. */
export const look = {
	uRadius: { value: 1 }, uSoft: { value: 1 }, uHeight: { value: 1 }, uSH: { value: Array.from({ length: 9 }, () => new THREE.Vector3()) },
	uSun: { value: new THREE.Vector3(0, 1, 0) }, uSunPower: { value: 1 }, uEnvPower: { value: 1 }, uAlbedo: { value: 0 }, uRoom: { value: null },
};

/** Shader switches: PBR turns on stored metalness and roughness. */
const room = {};
/**
 * Tell the shaders about the reflection map three.js made of the room.
 * @param {THREE.Texture} texture from PMREMGenerator
 */
export function reflect(texture) {
	const h = texture.image.height, most = Math.log2(h) - 2;
	look.uRoom.value = texture;
	Object.assign(room, { ENVMAP_TYPE_CUBE_UV: '', CUBEUV_TEXEL_WIDTH: 1 / (3 * Math.max(2 ** most, 7 * 16)), CUBEUV_TEXEL_HEIGHT: 1 / h, CUBEUV_MAX_MIP: most.toFixed(1) });
}

/**
 * Light a surface as three.js lights the original. Files without materials get
 * diffuse light plus the faint white sheen that any non-metal surface has. Files
 * with them get reflections too.
 */
const LIGHT = `
	uniform vec3 uSH[9], uSun;
	uniform float uSunPower, uEnvPower, uAlbedo;
	#ifdef PBR
		uniform sampler2D uRoom;
		#include <common>
		#include <cube_uv_reflection_fragment>
	#endif
	vec3 lit(vec3 c, vec3 n, vec3 v, float metal, float rough) {
		vec3 e = uSH[0] * 0.886227 + 2.0 * 0.511664 * (uSH[1] * n.y + uSH[2] * n.z + uSH[3] * n.x)
			+ 2.0 * 0.429043 * (uSH[4] * n.x * n.y + uSH[5] * n.y * n.z + uSH[7] * n.x * n.z)
			+ uSH[6] * (0.743125 * n.z * n.z - 0.247708) + uSH[8] * 0.429043 * (n.x * n.x - n.y * n.y);
		float nl = max(dot(n, uSun), 0.0);
		vec3 light = max(e, 0.0) * uEnvPower + nl * uSunPower, o;
		#ifdef PBR
			rough = max(rough, 0.0525);
			float nv = clamp(dot(n, v), 0.001, 1.0), a = rough * rough, a2 = a * a;
			vec3 f0 = mix(vec3(0.04), c, metal), h = normalize(v + uSun), way = normalize(mix(reflect(-v, n), n, a));
			// Room reflections, with the usual approximation for how they fade at an angle.
			vec4 k = rough * vec4(-1.0, -0.0275, -0.572, 0.022) + vec4(1.0, 0.0425, 1.04, -0.04);
			float g = min(k.x * k.x, exp2(-9.28 * nv)) * k.x + k.y;
			vec3 shine = textureCubeUV(uRoom, way, rough).rgb * uEnvPower * (f0 * (-1.04 * g + k.z) + 1.04 * g + k.w);
			// The sun's highlight.
			float nh = max(dot(n, h), 0.0), d = nh * nh * (a2 - 1.0) + 1.0, vis = 0.5 / max(nl * sqrt(nv * nv * (1.0 - a2) + a2) + nv * sqrt(nl * nl * (1.0 - a2) + a2), 1e-4);
			shine += (f0 + (1.0 - f0) * pow(1.0 - max(dot(v, h), 0.0), 5.0)) * (a2 / (3.14159265 * d * d)) * vis * nl * uSunPower;
			o = c * (1.0 - metal) * light / 3.14159265 + shine;
		#else
			o = (c * 0.96 + 0.045) * light / 3.14159265;
		#endif
		return mix(o, c, uAlbedo);
	}`;

/** Stored colours are sRGB; mixing and lighting need linear light. */
const LINEAR = 'vec3 linear(vec3 c) { return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(0.04045, c)); }';

const VERTEX = `
	${LINEAR}
	uniform float uVoxel, uGrow, uRadius, uHeight;
	in vec3 normalAt;
	in vec3 tint;
	in vec2 stuff;
	out vec2 vStuff;
	out vec3 vC, vN, vFace, vTint;
	out float vR, vHalf;
	void main() {
		vec4 mv = modelViewMatrix * vec4(position, 1.0);
		vC = mv.xyz;
		vN = normalize(normalMatrix * normalAt);
		vec3 toEye = normalize(-mv.xyz);
		if (dot(vN, toEye) < 0.0) vN = -vN;
		// Tilt edge-on discs a little toward the viewer, so they never vanish or smear.
		float c = dot(vN, toEye);
		vFace = c < 0.3 ? normalize(vN + toEye * (0.3 - c)) : vN;
		vTint = linear(tint);
		vStuff = stuff;
		vR = uVoxel * uGrow * uRadius;
		vHalf = vR * 1.08;
		gl_Position = projectionMatrix * mv;
		gl_PointSize = max(1.0, 2.0 * vHalf * projectionMatrix[1][1] * 0.5 * uHeight / max(-mv.z, 1e-4));
	}`;

/** Where the eye ray through this pixel meets the voxel's disc. */
const DISC = `
	in vec3 vC, vN, vFace, vTint;
	in float vR, vHalf;
	vec3 onDisc() {
		vec3 ray = vec3(vC.xy + (gl_PointCoord * 2.0 - 1.0) * vec2(vHalf, -vHalf), vC.z);
		return ray * (dot(vFace, vC) / dot(vFace, ray));
	}`;

/** Points drawn at one size; uVoxel is set per level through onBeforeRender. */
function pointMaterial(grow, fragment, extra) {
	return new THREE.ShaderMaterial({
		glslVersion: THREE.GLSL3, vertexShader: VERTEX, fragmentShader: fragment,
		uniforms: { ...look, uVoxel: { value: 1 }, uGrow: { value: grow }, uFront: { value: null } }, ...extra,
	});
}

const front = pointMaterial(0.95, `
	uniform mat4 projectionMatrix;
	layout(location = 0) out vec4 far;
	${DISC}
	void main() {
		vec3 p = onDisc(), d = p - vC;
		if (dot(d, d) > vR * vR) discard;
		far = vec4(-p.z);
		gl_FragDepth = clamp(((projectionMatrix[2][2] * p.z + projectionMatrix[3][2]) / -p.z) * 0.5 + 0.5, 0.0, 1.0);
	}`, {});

const blend = pointMaterial(1.7, `
	uniform sampler2D uFront;
	uniform float uVoxel, uSoft;
	layout(location = 0) out vec4 colour;
	layout(location = 1) out vec4 facing;
	#ifdef PBR
		layout(location = 2) out vec4 material;
		in vec2 vStuff;
	#endif
	${DISC}
	void main() {
		float z = texelFetch(uFront, ivec2(gl_FragCoord.xy), 0).r;
		vec3 p = onDisc(), d = p - vC;
		float r = dot(d, d);
		if (z == 0.0 || r > vR * vR || -p.z > z + 1.6 * uVoxel) discard;
		float s = 0.75 * uSoft * uVoxel, w = exp(-r / (2.0 * s * s));
		colour = vec4(vTint * w, w);
		facing = vec4(vN * w, 1.0);
		#ifdef PBR
			material = vec4(vStuff * w, 0.0, 1.0);
		#endif
	}`, { depthTest: false, depthWrite: false, transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor });

const finish = new THREE.ShaderMaterial({
	glslVersion: THREE.GLSL3, transparent: true, depthTest: true, depthWrite: true,
	uniforms: { ...look, uFront: { value: null }, uColour: { value: null }, uFacing: { value: null }, uMaterial: { value: null }, uEye: { value: new THREE.Vector2() }, uView: { value: new THREE.Matrix3() }, uProj: { value: new THREE.Matrix4() }, uFine: { value: 1 }, uOrigin: { value: new THREE.Vector2() } },
	vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
	fragmentShader: `
		uniform sampler2D uFront, uColour, uFacing;
		#ifdef PBR
			uniform sampler2D uMaterial;
		#endif
		uniform mat3 uView;
		uniform mat4 uProj;
		uniform int uFine;
		uniform vec2 uOrigin, uEye;
		layout(location = 0) out vec4 result;
		${LIGHT}
		void main() {
			ivec2 base = ivec2(gl_FragCoord.xy - uOrigin) * uFine;
			vec3 sum = vec3(0.0);
			float hit = 0.0, near = 1e9;
			// Several buffer pixels per screen pixel give a clean, anti-aliased outline.
			for (int y = 0; y < uFine; y++) for (int x = 0; x < uFine; x++) {
				ivec2 t = base + ivec2(x, y);
				vec4 c = texelFetch(uColour, t, 0);
				float z = texelFetch(uFront, t, 0).r;
				if (z == 0.0 || c.a <= 0.0) continue;
				vec3 n = normalize(texelFetch(uFacing, t, 0).xyz + 1e-6);
				vec2 s = vec2(0.0, 1.0);
				#ifdef PBR
					s = texelFetch(uMaterial, t, 0).xy / c.a;
				#endif
				// Back from pixel to eye ray, allowing for an off-centre picture.
				vec2 ndc = (gl_FragCoord.xy - uOrigin) / uEye * 2.0 - 1.0;
				vec3 v = normalize(-vec3((ndc.x + uProj[2][0]) / uProj[0][0], (ndc.y + uProj[2][1]) / uProj[1][1], -1.0));
				sum += lit(c.rgb / c.a, uView * n, uView * v, s.x, s.y);
				near = min(near, z);
				hit += 1.0;
			}
			if (hit == 0.0) discard;
			result = sRGBTransferOETF(vec4(sum / hit, hit / float(uFine * uFine)));
			gl_FragDepth = clamp(((-uProj[2][2] * near + uProj[3][2]) / near) * 0.5 + 0.5, 0.0, 1.0);
		}`,
});

/** One little cube per voxel, for comparison. */
const cubes = new THREE.ShaderMaterial({
	glslVersion: THREE.GLSL3, uniforms: { ...look, uVoxel: { value: 1 }, uFrom: { value: 0 } },
	vertexShader: `
		uniform float uVoxel;
		uniform int uFrom;
		in vec3 cell;
		in vec3 tint;
		in vec2 stuff;
		out vec3 vTint, vN, vV;
		out vec2 vStuff;
		${LINEAR}
		void main() {
			vTint = linear(tint);
			vN = normalize(mat3(modelMatrix) * normal);
			vStuff = stuff;
			vec4 w = modelMatrix * vec4((cell + 0.5 + position) * uVoxel - 1.0, 1.0);
			vV = cameraPosition - w.xyz;
			gl_Position = gl_InstanceID < uFrom ? vec4(2.0, 2.0, 2.0, 0.0) : projectionMatrix * viewMatrix * w;
		}`,
	fragmentShader: `
		in vec3 vTint, vN, vV;
		in vec2 vStuff;
		layout(location = 0) out vec4 result;
		${LIGHT}
		void main() { result = sRGBTransferOETF(vec4(lit(vTint, normalize(vN), normalize(vV), vStuff.x, vStuff.y), 1.0)); }`,
});

/** Holds one model's levels on the GPU and draws any part of them. */
export class Voxels {
	/**
	 * @param {Array} levels from the worker
	 * @param {boolean} pbr whether materials are stored
	 */
	constructor(levels, pbr) {
		this.pbr = pbr;
		this.scene = new THREE.Scene();
		this.boxes = new THREE.Scene();
		const box = new THREE.BoxGeometry(1, 1, 1);
		this.levels = levels.map(l => {
			const voxel = 2 / l.size, pos = new Float32Array(l.n * 3), g = new THREE.BufferGeometry(), b = new THREE.InstancedBufferGeometry();
			for (let i = 0; i < pos.length; i++) pos[i] = l.pos[i] * voxel - 1;
			g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
			g.setAttribute('normalAt', new THREE.BufferAttribute(l.normal, 4, true));
			g.setAttribute('tint', new THREE.BufferAttribute(l.rgb, 4, true));
			g.setAttribute('stuff', new THREE.BufferAttribute(l.mat, 2, true));
			b.setIndex(box.index);
			b.setAttribute('position', box.attributes.position);
			b.setAttribute('normal', box.attributes.normal);
			b.setAttribute('cell', new THREE.InstancedBufferAttribute(l.cells, 4));
			b.setAttribute('tint', new THREE.InstancedBufferAttribute(l.rgb, 4, true));
			b.setAttribute('stuff', new THREE.InstancedBufferAttribute(l.mat, 2, true));
			const points = new THREE.Points(g, front), cube = new THREE.Mesh(b, cubes);
			points.frustumCulled = cube.frustumCulled = false;
			points.onBeforeRender = (r, s, c, geo, m) => { m.uniforms.uVoxel.value = voxel; m.uniformsNeedUpdate = true; };
			cube.onBeforeRender = (r, s, c, geo, m) => { m.uniforms.uVoxel.value = voxel; m.uniforms.uFrom.value = cube.userData.from; m.uniformsNeedUpdate = true; };
			this.scene.add(points);
			this.boxes.add(cube);
			return { points, cube };
		});
		box.dispose();
	}

	/**
	 * Choose what to draw: ranges of voxels, by level.
	 * @param {Array<{level:number, from:number, to:number}>} parts
	 * @returns {number} voxels chosen
	 */
	choose(parts) {
		let total = 0;
		this.levels.forEach(l => { l.points.visible = l.cube.visible = false; });
		for (const { level, from, to } of parts) {
			if (to <= from) continue;
			const { points, cube } = this.levels[level];
			points.visible = cube.visible = true;
			points.geometry.setDrawRange(from, to - from);
			cube.geometry.instanceCount = to;
			cube.userData.from = from;
			total += to - from;
		}
		return total;
	}

	dispose() {
		for (const { points, cube } of this.levels) { points.geometry.dispose(); cube.geometry.dispose(); }
	}
}

/** Switch a shader between plain and stored materials. */
function mode(material, pbr) {
	if (material.userData.pbr === pbr) return;
	material.userData.pbr = pbr;
	material.defines = pbr ? { PBR: '', ...room } : {};
	material.needsUpdate = true;
}

/** Draw the voxels as plain cubes. */
export function drawCubes(renderer, voxels, camera) {
	mode(cubes, voxels.pbr);
	renderer.render(voxels.boxes, camera);
}

/** Runs the three splat passes. */
export class SplatRenderer {
	constructor(renderer) {
		this.renderer = renderer;
		this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), finish);
		this.quad.frustumCulled = false;
		this.flat = new THREE.Camera();
		const near = { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter };
		this.front = new THREE.WebGLRenderTarget(1, 1, { ...near, type: THREE.FloatType, format: THREE.RedFormat });
		this.near = near;
		blend.uniforms.uFront.value = finish.uniforms.uFront.value = this.front.texture;
		this.targets(2);
	}

	/** Colour and normal, plus material when it is stored. */
	targets(count) {
		if (this.mix?.textures.length === count) return;
		this.mix?.dispose();
		this.mix = new THREE.WebGLRenderTarget(this.front.width, this.front.height, { ...this.near, type: THREE.HalfFloatType, count, depthBuffer: false });
		finish.uniforms.uColour.value = this.mix.textures[0];
		finish.uniforms.uFacing.value = this.mix.textures[1];
		finish.uniforms.uMaterial.value = this.mix.textures[2] ?? null;
	}

	/**
	 * @param {Voxels} voxels
	 * @param {THREE.PerspectiveCamera} camera
	 * @param {{x:number,w:number,h:number}} view part of the canvas, in device pixels
	 * @param {number} fine buffer pixels per screen pixel, each way
	 */
	draw(voxels, camera, { x, w, h }, fine) {
		mode(blend, voxels.pbr);
		mode(finish, voxels.pbr);
		this.targets(voxels.pbr ? 3 : 2);
		const { renderer: r, front: a, mix: b } = this, W = Math.max(1, w * fine), H = Math.max(1, h * fine);
		if (a.width !== W || a.height !== H) { a.setSize(W, H); b.setSize(W, H); }
		look.uHeight.value = H;
		const auto = r.autoClear, col = r.getClearColor(new THREE.Color()), alpha = r.getClearAlpha();
		r.setClearColor(0, 0);
		r.autoClear = true;
		for (const [target, material] of [[a, front], [b, blend]]) {
			voxels.levels.forEach(l => { l.points.material = material; });
			r.setRenderTarget(target);
			r.render(voxels.scene, camera);
		}
		r.setRenderTarget(null);
		r.autoClear = false;
		r.setClearColor(col, alpha);
		finish.uniforms.uView.value.setFromMatrix4(camera.matrixWorld);
		finish.uniforms.uProj.value.copy(camera.projectionMatrix);
		finish.uniforms.uFine.value = fine;
		finish.uniforms.uOrigin.value.set(x, 0);
		finish.uniforms.uEye.value.set(w, h);
		r.render(this.quad, this.flat);
		r.autoClear = auto;
	}
}
