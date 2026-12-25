/**
 * @file app.js
 * Scene, controls and interface of the sphere-map proxy lab.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { Baker } from './bake.js';
import { encodePNG, decodePNG } from './png.js';
import * as proxy from './proxy.js';
import { hasParts, readParts } from './atlas.js';
import { sample, open } from './models.js';

const $ = id => document.getElementById(id);
const canvas = $('c'), stage = $('stage'), U = proxy.uniforms;
const num = n => Math.round(n).toLocaleString('en-US');
const size = b => b < 1e3 ? b + ' B' : b < 1e6 ? (b / 1e3).toFixed(b < 1e4 ? 1 : 0) + ' KB' : (b / 1e6).toFixed(2) + ' MB';
const css = v => { const s = document.createElement('i'); s.style.color = `var(${v})`; stage.append(s); const c = getComputedStyle(s).color; s.remove(); return c; };

/* ---------- Renderer and scenes ---------- */

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.info.autoReset = false;
const env = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

/** Same lighting for the bake and the live view, so the two should match. */
function litScene() {
	const s = new THREE.Scene(), key = new THREE.DirectionalLight(0xffffff, 1.6);
	s.environment = env;
	s.environmentIntensity = 0.75;
	key.position.set(3, 5, 4);
	s.add(key);
	return s;
}
const scene = litScene(), bakeScene = litScene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 200);
camera.position.set(-1.75, 0.95, 2.1);
const originals = new THREE.Group(), proxies = new THREE.Group();
let floor;
scene.add(originals, proxies);

/** Follow the page's light or dark theme. */
function theme() {
	scene.background = new THREE.Color(css('--view'));
	floor?.removeFromParent();
	floor = new THREE.GridHelper(60, 60, css('--line'), css('--line'));
	floor.position.y = floorY;
	scene.add(floor);
}
let floorY = -1;
theme();
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', theme);
const themeWatch = new MutationObserver(theme);
themeWatch.observe(document.documentElement, { attributeFilter: ['data-theme'] });

/* ---------- State ---------- */

/** Current model (null when only a map is loaded), its baked map, and view state. */
let model = null, map = null, baker = null, png = null;
const state = { view: 'split', cam: 'orbit', chan: 'rgb', mode: 'px', centre: 'best', method: 'parts' };
let fade = 1, busy = null;

function note(text) { $('note').textContent = text ?? ''; $('note').hidden = !text; }
/** Let the browser paint a status message before blocking work. */
const paint = () => new Promise(r => setTimeout(r, 30));

/** Run one job at a time; the newest waiting job replaces any other. */
let queued = null;
async function job(fn) {
	if (busy) { queued = fn; return; }
	busy = fn;
	try { await fn(); note(); }
	catch (e) { console.error(e); note(e.message || String(e)); setTimeout(() => !busy && note(), 6000); }
	busy = null;
	if (queued) { const q = queued; queued = null; job(q); }
}

/* ---------- Model and bake ---------- */

/** Make a displayed material fade out in the exact pixels where the proxy fades in. */
function fadeable(m) {
	if (m.userData.fade) return;
	m.userData.fade = true;
	m.onBeforeCompile = s => {
		s.uniforms.uFade = U.uFade;
		s.fragmentShader = s.fragmentShader
			.replace('void main() {', `uniform float uFade;\n${proxy.DITHER}\nvoid main() {\nif (ign(gl_FragCoord.xy) < uFade) discard;`);
	};
	m.customProgramCacheKey = () => 'fade';
}

/** Take a loaded model, scale it into a unit sphere and bake it. */
async function use(loaded) {
	const holder = new THREE.Group();
	holder.add(loaded.root);
	holder.updateMatrixWorld(true);
	const box = new THREE.Box3().setFromObject(loaded.root, true), mid = box.getCenter(new THREE.Vector3()), dim = box.getSize(new THREE.Vector3());
	const k = 2 / dim.length();
	if (!isFinite(k)) throw new Error('That model has no size.');
	holder.scale.setScalar(k);
	holder.position.copy(mid).multiplyScalar(-k);
	let verts = 0;
	holder.traverse(o => {
		if (!o.isMesh) return;
		verts += o.geometry.attributes.position.count;
		o.frustumCulled = !o.isSkinnedMesh;
		[o.material].flat().forEach(fadeable);
	});
	baker?.dispose();
	if (model) {
		model.holder.removeFromParent();
		model.holder.traverse(o => { if (o.isMesh) { o.geometry.dispose(); [o.material].flat().forEach(m => { for (const v of Object.values(m)) v?.isTexture && v.dispose(); m.dispose(); }); } });
	}
	model = { holder, bytes: loaded.bytes, name: loaded.name, verts, half: dim.multiplyScalar(k / 2), centres: {} };
	bakeScene.add(holder);
	holder.updateMatrixWorld(true);
	baker = new Baker(renderer, bakeScene, holder);
	$('aim').value = 0;
	labels();
	await bake();
	if (loaded.missing?.length) note(`Not found in the drop: ${[...new Set(loaded.missing)].slice(0, 4).join(', ')}`), await new Promise(r => setTimeout(r, 2500));
}

/** Bake a map with the chosen centre, layers and size. */
async function bake() {
	if (!model) return;
	note('Baking the map');
	await paint();
	const many = state.method === 'parts', layers = many ? 1 : +$('layers').value, pct = state.mode === 'pct', aim = new THREE.Vector3();
	let division;
	if (many) {
		note('Splitting the model into parts');
		await paint();
		division = baker.partition(+$('parts').value, +$('facing').value);
		note(`Baking ${division.parts.length} parts`);
		await paint();
	} else if (state.centre === 'best') {
		if (!model.centres[layers]) {
			note('Finding the best ray centre');
			await paint();
			model.centres[layers] = await baker.findCentre(model.half, layers, paint);
			note('Baking the map');
			await paint();
		}
		aim.copy(model.centres[layers]);
	}
	aim.y += +$('aim').value * model.half.y;
	let w = +$('width').value;
	const at = async width => {
		const m = many ? baker.bakeParts(division, width, -model.half.y) : baker.bake(aim, width, layers, width <= 1024 ? 512 : width <= 2048 ? 1024 : 2048);
		// Everything needed to draw a many-part map is in its pixels; this only adds the model's name and size.
		m.meta = { ...(many ? { v: 3 } : { v: 2, layers, rMin: m.rMin, rMax: m.rMax, centre: aim.toArray() }), floor: -model.half.y, model: model.name, modelBytes: model.bytes };
		m.png = await encodePNG(m.px, m.w, m.h * layers, m.meta);
		return m;
	};
	let best;
	if (!pct) best = await at(w);
	else {
		// File size grows roughly with pixel count, so a few corrections land close to the target.
		const goal = model.bytes * $('pct').value / 100, snap = x => Math.min(4096, Math.max(many ? 128 : 32, Math.round(x / 8) * 8));
		w = snap(Math.sqrt(goal / layers));
		for (let i = 0, seen = new Set(); i < 6 && !seen.has(w); i++) {
			seen.add(w);
			note(`Fitting the map to ${size(Math.round(goal))}: trying ${w} pixels wide`);
			await paint();
			const m = await at(w), n = m.png.length;
			if (!best || (n <= goal ? best.png.length > goal || n > best.png.length : n < best.png.length)) best = m;
			if (n <= goal && n > goal * 0.94) break;
			w = snap(w * Math.sqrt(goal * 0.97 / n));
		}
	}
	best.seen ??= baker.seen(best, aim);
	show(best);
}

/** Put a map on screen: proxy material, preview, scene copies and figures. */
function show(m) {
	map = m;
	png = m.png;
	proxy.setMap(m);
	floorY = m.meta.floor ?? -1;
	floor.position.y = floorY;
	preview();
	populate();
	const has = !!model, src = m.meta.modelBytes;
	$('f-n').textContent = has ? 'Model file' : 'Model file it came from';
	$('f-o').textContent = src ? size(src) : 'unknown';
	$('f-m').textContent = `Map PNG, ${m.w} × ${m.h * m.layers}`;
	$('f-p').textContent = size(png.length);
	const top = Math.max(src || 0, png.length);
	$('b-o').style.width = (src || 0) / top * 100 + '%';
	$('b-p').style.width = png.length / top * 100 + '%';
	const p = png.length / src * 100;
	$('f-r').textContent = !src ? '' : `The map is ${p < 10 ? p.toFixed(1) : num(p)}% of the model's size.` + (has && state.mode === 'pct' && p > +$('pct').value * 1.02 ? ' That is the smallest map this tool makes.' : '');
	$('seen').textContent = m.seen === undefined ? 'Unknown share' : Math.round(m.seen * 100) + '%';
	for (const b of $('view').children) b.disabled = !has && b.dataset.v !== 'proxy';
	for (const id of ['width', 'pct', 'aim', 'layers', 'parts', 'facing']) $(id).disabled = !has;
	for (const b of [...$('centre').children, ...$('method').children]) b.disabled = !has;
	// A loaded map decides which kind of proxy it is.
	if (!has) setSeg('method', m.parts ? 'parts' : 'one');
	if (!has) setSeg('view', 'proxy');
}

/** Draw the colour or depth half of the map, ignoring the alpha/depth mix-up a normal viewer would show. */
function preview() {
	if (!map) return;
	const { px, w } = map, h = map.h * map.layers, c = $('map'), d = new ImageData(w, h);
	for (let i = 0; i < px.length; i += 4) {
		const a = px[i + 3];
		for (let j = 0; j < 3; j++) d.data[i + j] = state.chan === 'a' ? a : px[i + j];
		d.data[i + 3] = a ? 255 : 0;
	}
	// Data pixels are not depth; show them as they are.
	if (map.parts) d.data.set(px.subarray(0, Math.min(...map.parts.map(p => p.y)) * w * 4));
	c.width = w;
	c.height = h;
	c.style.aspectRatio = `${w} / ${h}`;
	c.getContext('2d').putImageData(d, 0, 0);
}

/** Lay out the chosen number of copies of both versions. */
function populate() {
	originals.clear();
	proxies.clear();
	labels();
	const n = Math.sqrt(+$('copies').value), c = new THREE.Vector3().fromArray(map.meta.centre ?? [0, 0, 0]);
	for (let i = 0; i < n * n; i++) {
		const x = (i % n - (n - 1) / 2) * 2.3, z = (Math.floor(i / n) - (n - 1) / 2) * 2.3;
		if (model) {
			const o = clone(model.holder);
			o.position.x += x;
			o.position.z += z;
			originals.add(o);
		}
		const p = new THREE.Group();
		for (const m of proxy.materials) p.add(new THREE.Mesh(proxy.grid(8), m));
		p.position.set(x, 0, z).add(c);
		proxies.add(p);
	}
}

/* ---------- Cameras ---------- */

const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 0.3;
orbit.maxDistance = 90;
orbit.autoRotateSpeed = 1.6;
const keys = new Set(), look = new THREE.Euler(0, 0, 0, 'YXZ');
let speed = 2.5, drag = null;
const typing = () => /^(SELECT|INPUT)$/.test(document.activeElement?.tagName) && !/range|checkbox/.test(document.activeElement.type);
addEventListener('keydown', e => {
	if (state.cam !== 'fly' || typing() || e.ctrlKey || e.metaKey || e.altKey) return;
	if (/^(Key[WASD]|Space|ShiftLeft|ShiftRight)$/.test(e.code) && (e.code !== 'Space' || document.activeElement === canvas || document.activeElement === document.body)) {
		keys.add(e.code.replace(/Left|Right/, ''));
		e.preventDefault();
	}
});
addEventListener('keyup', e => keys.delete(e.code.replace(/Left|Right/, '')));
addEventListener('blur', () => keys.clear());
canvas.addEventListener('pointerdown', e => {
	canvas.focus({ preventScroll: true });
	if (state.cam === 'fly') { drag = [e.clientX, e.clientY]; canvas.setPointerCapture(e.pointerId); }
});
canvas.addEventListener('pointermove', e => {
	if (!drag || state.cam !== 'fly') return;
	look.setFromQuaternion(camera.quaternion);
	look.y -= (e.clientX - drag[0]) * 0.004;
	look.x = THREE.MathUtils.clamp(look.x - (e.clientY - drag[1]) * 0.004, -1.55, 1.55);
	look.z = 0;
	camera.quaternion.setFromEuler(look);
	drag = [e.clientX, e.clientY];
});
for (const t of ['pointerup', 'pointercancel']) canvas.addEventListener(t, () => { drag = null; });
canvas.addEventListener('wheel', e => {
	if (state.cam !== 'fly') return;
	e.preventDefault();
	speed = THREE.MathUtils.clamp(speed * (e.deltaY < 0 ? 1.15 : 0.87), 0.2, 40);
}, { passive: false });

function fly(dt) {
	const k = c => keys.has(c) ? 1 : 0, v = new THREE.Vector3(k('KeyD') - k('KeyA'), 0, k('KeyS') - k('KeyW')).applyQuaternion(camera.quaternion);
	v.y += k('Space') - k('Shift');
	if (v.lengthSq()) camera.position.addScaledVector(v.normalize(), speed * dt);
}

/* ---------- Interface ---------- */

const text = {
	fade: v => v + ' s', grid: v => `${v} × ${v}`, place: v => Math.round(v * 100) + '%', wrap: v => v + '°',
	tear: v => +v ? Math.round(v * 100) + '%' : 'Off', pct: v => v + '% of model', parts: v => v, facing: v => +v ? Math.round(v * 100) + '%' : 'Position only', aim: v => (v > 0 ? '+' : '') + Math.round(v * 100) + '%',
};
/** Refresh the value shown beside each slider and push it to the shader. */
function labels() {
	for (const [id, f] of Object.entries(text)) $(id).closest('label').querySelector('output').textContent = f($(id).value);
	U.uPlace.value = +$('place').value;
	U.uWrap.value = $('wrap').value * Math.PI / 180;
	const t = +$('tear').value;
	U.uTear.value = t ? 0.3 * Math.pow(0.02, t) : 1e3;
	for (const m of proxy.materials) m.wireframe = $('wire').checked;
	U.uTint.value = $('tint').checked ? 0.8 : 0;
	orbit.autoRotate = $('spin').checked;
}
$('panel').addEventListener('input', labels);

function setSeg(id, v) {
	state[id] = v;
	for (const b of $(id).children) b.setAttribute('aria-pressed', b.dataset.v === v);
	if (id === 'view') {
		$('split').hidden = v !== 'split';
		$('h-l').hidden = v === 'proxy';
		$('h-r').hidden = v === 'orig';
	}
	if (id === 'chan') preview();
	if (id === 'method') for (const e of document.querySelectorAll('[data-for]')) e.hidden = e.dataset.for !== v;
	if (id === 'mode') { $('r-px').hidden = v !== 'px'; $('r-pct').hidden = v !== 'pct'; }
	if (id === 'cam') {
		orbit.enabled = v === 'orbit';
		$('spin').disabled = v !== 'orbit';
		$('hint').textContent = v === 'orbit' ? 'Drag to orbit, scroll to zoom' : 'W A S D to move, Space up, Shift down. Drag to look, scroll to change speed.';
		if (v === 'orbit') orbit.target.set(0, 0, 0);
	}
}
for (const id of ['view', 'cam', 'chan', 'mode', 'centre', 'method']) {
	setSeg(id, state[id]);
	$(id).addEventListener('click', e => {
		const v = e.target.dataset.v;
		if (!v || v === state[id]) return;
		setSeg(id, v);
		if (id === 'mode' || id === 'centre' || id === 'method') job(bake);
		if (id === 'cam') canvas.focus({ preventScroll: true });
	});
}
$('sample').addEventListener('change', e => { const v = e.target.value; job(async () => { note('Building the sample'); await paint(); await use(await sample(v)); }); });
$('copies').addEventListener('change', () => map && populate());
for (const id of ['width', 'pct', 'aim', 'layers', 'parts', 'facing']) $(id).addEventListener('change', () => job(bake));

/** Open dropped or picked files: a lone PNG is a map, anything else is a model. */
function take(files) {
	if (!files.length) return;
	job(async () => {
		note('Reading files');
		await paint();
		if (files.every(f => /\.png$/i.test(f.name))) {
			const bytes = new Uint8Array(await files[0].arrayBuffer()), m = await decodePNG(bytes), ok = v => Number.isFinite(v);
			const meta = m.meta && ok(m.meta.rMin) && ok(m.meta.rMax) && m.meta.rMax > 0 ? m.meta : { rMin: 0, rMax: 1 };
			if (!Array.isArray(meta.centre) || meta.centre.length !== 3 || !meta.centre.every(ok)) meta.centre = [0, 0, 0];
			if (!ok(meta.floor)) meta.floor = -1;
			if (!ok(meta.modelBytes)) meta.modelBytes = 0;
			model?.holder.removeFromParent();
			model = null;
			if (hasParts(m.px)) {
				if (m.w !== m.h) throw new Error('A many-part map should be square.');
				const { parts, floor } = readParts(m.px, m.w, m.h);
				show({ ...m, layers: 1, parts, meta: { ...meta, centre: [0, 0, 0], floor }, png: bytes });
				$('sample').value = '';
				return;
			}
			// Layers are stacked, each half as tall as it is wide.
			const layers = Number.isInteger(meta.layers) ? meta.layers : Math.round(m.h / (m.w / 2));
			if (!(layers >= 1 && layers <= 8) || m.h % layers) throw new Error('That image is not shaped like a map. Each layer should be twice as wide as it is tall.');
			m.h /= layers;
			m.layers = layers;
			show({ ...m, rMin: meta.rMin, rMax: meta.rMax, meta, png: bytes });
		} else await use(await open(files));
		$('sample').value = '';
	});
}
$('open').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', e => { take([...e.target.files]); e.target.value = ''; });

/** Flatten a drop, walking into folders. */
async function dropped(dt) {
	const entries = [...dt.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean), loose = [...dt.files], out = [];
	if (!entries.length) return loose;
	const walk = async e => {
		if (e.isFile) return out.push(await new Promise((r, x) => e.file(r, x)));
		const rd = e.createReader();
		for (let l; (l = await new Promise((r, x) => rd.readEntries(r, x))).length;) for (const c of l) await walk(c);
	};
	try { for (const e of entries) await walk(e); } catch { return loose; }
	return out;
}
addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('drag'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) stage.classList.remove('drag'); });
addEventListener('drop', async e => { e.preventDefault(); stage.classList.remove('drag'); take(await dropped(e.dataTransfer)); });

const downloads = window.claude?.use ? window.claude.use('downloads') : Promise.resolve(null);
$('save').addEventListener('click', async () => {
	if (!png) return;
	const filename = (map.meta.model || 'model').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_') + `_map_${map.w}.png`, data = new Blob([png], { type: 'image/png' });
	try {
		const d = await downloads;
		if (d) return await d.save({ filename, data });
		const a = document.createElement('a');
		a.href = URL.createObjectURL(data);
		a.download = filename;
		a.click();
		setTimeout(() => URL.revokeObjectURL(a.href), 1000);
	} catch (e) { console.warn('Download not completed', e); }
});

/* ---------- Frame loop ---------- */

/** Pick a grid for each copy from its size on screen (about 1.5 px per cell). */
function lod(h) {
	const max = +$('grid').value, auto = $('auto').checked, v = new THREE.Vector3();
	let lo = Infinity, hi = 0;
	for (const p of proxies.children) {
		let n = max;
		if (auto) {
			const px = 2 * U.uR.value / Math.max(p.getWorldPosition(v).distanceTo(camera.position), 0.01) * h / (2 * Math.tan(camera.fov * Math.PI / 360));
			while (n > 8 && n * 1.5 > px) n = Math.max(8, Math.round(n / 2 / 4) * 4);
		}
		for (const c of p.children) c.geometry = proxy.grid(n);
		lo = Math.min(lo, n);
		hi = Math.max(hi, n);
	}
	$('s-g').textContent = state.view === 'orig' ? 'not drawn' : lo === hi ? `${hi} × ${hi}` + (map.parts ? ` over ${map.parts.length} parts` : proxy.materials.length > 1 ? ` × ${proxy.materials.length}` : '') : `${lo} to ${hi} per side`;
}

/** Draw one version, or both during a fade, into part of the canvas. */
function pass(x, w, h, mix) {
	U.uFade.value = mix;
	originals.visible = mix < 1;
	proxies.visible = mix > 0;
	camera.aspect = w / h;
	// Keep the model in view in narrow panes.
	camera.zoom = Math.min(1, camera.aspect * 1.15);
	camera.updateProjectionMatrix();
	renderer.setViewport(x, 0, w, h);
	renderer.setScissor(x, 0, w, h);
	renderer.render(scene, camera);
	return (mix < 1 && model ? model.verts * originals.children.length : 0) + (mix > 0 ? proxies.children.reduce((s, p) => s + p.children.length * p.children[0].geometry.attributes.position.count, 0) : 0);
}

let last = performance.now(), frames = 0, since = last;
function frame(now) {
	const dt = Math.min((now - last) / 1000, 0.1);
	last = now;
	const w = stage.clientWidth, h = stage.clientHeight, s = renderer.getSize(new THREE.Vector2());
	if (s.x !== w || s.y !== h) renderer.setSize(w, h, false);
	if (state.cam === 'orbit') orbit.update(dt); else fly(dt);
	camera.updateMatrixWorld();
	if (!$('freeze').checked) {
		U.uCam.value.copy(camera.position);
		U.uRight.value.setFromMatrixColumn(camera.matrixWorld, 0);
	}
	renderer.info.reset();
	let verts = 0;
	if (map && w && h) {
		lod(h);
		renderer.setScissorTest(true);
		const goal = state.view === 'orig' ? 0 : 1, t = +$('fade').value;
		if (state.view === 'split') {
			verts = pass(0, w / 2, h, 0) + pass(w / 2, w / 2, h, 1);
			fade = 1;
		} else {
			fade = t ? fade + THREE.MathUtils.clamp(goal - fade, -dt / t, dt / t) : goal;
			verts = pass(0, w, h, fade);
		}
		renderer.setScissorTest(false);
	}
	frames++;
	if (now - since > 400) {
		$('s-fps').textContent = num(frames * 1000 / (now - since));
		$('s-v').textContent = num(verts);
		$('s-t').textContent = num(renderer.info.render.triangles);
		frames = 0;
		since = now;
	}
}
if (matchMedia('(prefers-reduced-motion:reduce)').matches) $('spin').checked = false;
labels();
renderer.setAnimationLoop(frame);
job(async () => { note('Building the sample'); await paint(); await use(await sample('car')); });

/** Handles for poking at things from the console. */
window.lab = { renderer, camera, scene, orbit, uniforms: U, frame, take, get map() { return map; }, get busy() { return busy; } };
