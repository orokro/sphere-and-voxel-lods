/**
 * @file app.js
 * Scene, simulated download and interface of the progressive voxel lab.
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { LightProbeGenerator } from 'three/addons/lights/LightProbeGenerator.js';
import { sample, open } from '../models.js';
import { extract } from './extract.js';
import { Voxels, SplatRenderer, drawCubes, reflect, look } from './splats.js';
import { NUDGE, MATERIAL, VARY } from './octree.js';

const $ = id => document.getElementById(id), canvas = $('c'), stage = $('stage');
const num = n => Math.round(n).toLocaleString('en-US');
const size = b => b < 1e3 ? Math.round(b) + ' B' : b < 1e6 ? (b / 1e3).toFixed(b < 1e5 ? 1 : 0) + ' KB' : (b / 1e6).toFixed(2) + ' MB';
const css = v => { const s = document.createElement('i'); s.style.color = `var(${v})`; stage.append(s); const c = getComputedStyle(s).color; s.remove(); return c; };

/* ---------- Scene ---------- */

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
const dpr = Math.min(devicePixelRatio, 2);
renderer.setPixelRatio(dpr);
renderer.autoClear = false;
const splats = new SplatRenderer(renderer), room = new RoomEnvironment(), ENV = 0.75;
const scene = new THREE.Scene(), original = new THREE.Group(), sun = new THREE.DirectionalLight(0xffffff, 1.6);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(room, 0.04).texture;
scene.environmentIntensity = ENV;
reflect(scene.environment);
sun.position.set(3, 5, 4);
scene.add(sun, original);
look.uSun.value.copy(sun.position).normalize();
look.uSunPower.value = sun.intensity;
look.uEnvPower.value = ENV;
/** Sum up the room's light so splats match the original's lighting. */
async function measureRoom() {
	const rt = new THREE.WebGLCubeRenderTarget(64, { type: THREE.HalfFloatType });
	renderer.autoClear = true;
	new THREE.CubeCamera(0.1, 100, rt).update(renderer, room);
	renderer.autoClear = false;
	(await LightProbeGenerator.fromCubeRenderTarget(renderer, rt)).sh.coefficients.forEach((v, i) => look.uSH.value[i].copy(v));
	rt.dispose();
}
const camera = new THREE.PerspectiveCamera(40, 1, 0.02, 200);
camera.position.set(-2.35, 1.2, 2.75);
const orbit = new OrbitControls(camera, canvas);
orbit.enableDamping = true;
orbit.minDistance = 0.4;
orbit.maxDistance = 60;
orbit.autoRotateSpeed = 1.6;
let floor, floorY = -1;
function theme() {
	scene.background = new THREE.Color(css('--view'));
	floor?.removeFromParent();
	floor = new THREE.GridHelper(60, 60, css('--line'), css('--line'));
	floor.position.y = floorY;
	scene.add(floor);
}
theme();
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', theme);
const themeWatch = new MutationObserver(theme);
themeWatch.observe(document.documentElement, { attributeFilter: ['data-theme'] });

/* ---------- State ---------- */

const state = { view: 'splats' };
/** The source model (null for an opened voxel file) and the packed result. */
let model = null, pack = null, voxels = null, sharp = null;
/** Bytes that have "arrived", and whether the pretend download is running. */
let got = 0, playing = true, queued = null, busy = null;

function note(t) { $('note').textContent = t ?? ''; $('note').hidden = !t; }
const paint = () => new Promise(r => setTimeout(r, 30));
/** Run one job at a time; the newest waiting job replaces any other. */
async function job(fn) {
	if (busy) { queued = fn; return; }
	busy = fn;
	try { await fn(); note(); }
	catch (e) { console.error(e); note(e.message || String(e)); setTimeout(() => !busy && note(), 6000); }
	busy = null;
	if (queued) { const q = queued; queued = null; job(q); }
}

/* ---------- Worker ---------- */

/** Resolves to a worker, or null where the page may not start one. */
const worker = new Promise(done => {
	try {
		const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
		w.onmessage = () => done(w);
		w.onerror = () => done(null);
		setTimeout(() => done(null), 5000);
	} catch { done(null); }
});
async function work(data) {
	const w = await worker;
	if (!w) return (await import('./worker.js')).run(data);
	return new Promise((ok, no) => {
		w.onmessage = e => e.data.error ? no(new Error(e.data.error)) : ok(e.data.ok);
		w.onerror = () => no(new Error('Packing failed. The model may be too large at this detail.'));
		w.postMessage(data);
	});
}

/* ---------- Loading and packing ---------- */

/** Scale a model into the cube from -1 to 1. */
async function use(loaded) {
	const holder = new THREE.Group();
	holder.add(loaded.root);
	holder.updateMatrixWorld(true);
	const box = new THREE.Box3().setFromObject(loaded.root, true), dim = box.getSize(new THREE.Vector3()), k = 1.996 / Math.max(dim.x, dim.y, dim.z);
	if (!isFinite(k)) throw new Error('That model has no size.');
	holder.scale.setScalar(k);
	holder.position.copy(box.getCenter(new THREE.Vector3())).multiplyScalar(-k);
	holder.traverse(o => { if (o.isSkinnedMesh) o.frustumCulled = false; });
	forget();
	let verts = 0;
	holder.traverse(o => { if (o.isMesh) verts += o.geometry.attributes.position.count; });
	model = { holder, bytes: loaded.bytes, name: loaded.name, verts, floor: -dim.y * k / 2 };
	original.add(holder);
	await build();
	if (loaded.missing?.length) { note(`Not found in the drop: ${[...new Set(loaded.missing)].slice(0, 4).join(', ')}`); await new Promise(r => setTimeout(r, 2500)); }
}

/** Free the previous model. */
function forget() {
	original.clear();
	model?.holder.traverse(o => { if (o.isMesh) { o.geometry.dispose(); [o.material].flat().forEach(m => { for (const v of Object.values(m)) v?.isTexture && v.dispose(); m.dispose(); }); } });
	model = null;
}

/** Scan and pack the current model at the chosen detail. */
async function build() {
	if (!model) return;
	note('Scanning and packing');
	await paint();
	model.mesh ??= extract(model.holder);
	const flags = ($('x-nudge').checked ? NUDGE : 0) | ($('x-mat').checked ? MATERIAL : 0) | ($('x-vary').checked ? VARY : 0);
	show(await work({ mesh: model.mesh, options: { depth: +$('depth').value, step: +$('step').value, flags, loose: +$('loose').value } }));
}

/** Put a packed model on screen and start its download over. */
function show(result) {
	pack = result;
	voxels?.dispose();
	sharp?.dispose();
	const pbr = !!(result.flags & MATERIAL), last = result.plain.at(-1);
	voxels = new Voxels(result.plain, pbr);
	sharp = result.sharp && new Voxels(result.sharp, pbr);
	let low = 1;
	for (let i = 0; i < last.n; i++) low = Math.min(low, last.cells[i * 4 + 1] / last.size);
	floorY = model?.floor ?? low * 2 - 1;
	floor.position.y = floorY;
	for (const b of $('view').children) b.disabled = !model && b.dataset.v === 'original';
	for (const id of ['depth', 'step', 'loose', 'x-nudge', 'x-mat', 'x-vary']) $(id).disabled = !model;
	const { flags } = result;
	if (!model) { $('x-nudge').checked = flags & NUDGE; $('x-mat').checked = flags & MATERIAL; $('x-vary').checked = flags & VARY; labels(); }
	if (!model && state.view === 'original') setView('splats');
	chart();
	$('f-o').textContent = size(model?.bytes ?? result.file.length);
	$('f-p').textContent = size(result.file.length);
	const top = Math.max(model?.bytes ?? 0, result.file.length);
	$('b-o').style.width = (model?.bytes ?? result.file.length) / top * 100 + '%';
	$('b-p').style.width = result.file.length / top * 100 + '%';
	const { hidden, scanMs, packMs, unpackMs, fillMs, perLevel, scanned } = result.info, spent = perLevel?.at(-1);
	$('c-nudge').textContent = spent && flags & NUDGE ? size(spent[3]) : '';
	$('c-mat').textContent = spent && flags & MATERIAL ? size(spent[2]) : '';
	$('c-vary').textContent = spent && flags & VARY ? `${num(result.stored)} of ${num(scanned)} voxels` : '';
	$('b-o').parentElement.hidden = !model;
	$('times').textContent = (scanMs ? `Scanned in ${(scanMs / 1000).toFixed(1)} s, packed in ${(packMs / 1000).toFixed(1)} s, unpacked in ` : 'Unpacked in ') + `${((unpackMs + fillMs) / 1000).toFixed(1)} s.` + (hidden ? ` ${num(hidden)} voxels hidden inside the model were left out.` : '');
	got = 0;
	play(true);
}

/** A bar per level: how many bytes it adds, split into shape and colour. */
function chart() {
	const { info, file, flags } = pack, ends = [...pack.ends], rows = pack.plain.map((l, i) => ({ name: l.size, n: pack.counts[i] }));
	// Nudges come after all the levels.
	if (flags & NUDGE) { ends.push(file.length); rows.push({ name: 'Nudge' }); }
	pack.stages = ends;
	$('levels').replaceChildren(...rows.map((l, i) => {
		const row = document.createElement('div'), name = document.createElement('span'), bar = document.createElement('i'), val = document.createElement('b'), add = ends[i] - (ends[i - 1] ?? 0);
		name.textContent = l.name;
		val.textContent = size(ends[i]);
		bar.style.width = Math.max(0.5, add / file.length * 100) + '%';
		if (!l.n) bar.className = 'nudge';
		else if (info.perLevel) {
			const [s, c, m] = info.perLevel[i].map((v, k) => v - (info.perLevel[i - 1]?.[k] ?? 0)), p = document.createElement('u'), q = document.createElement('s');
			p.style.width = s / (s + c + m || 1) * 100 + '%';
			q.style.width = m / (s + c + m || 1) * 100 + '%';
			bar.append(p, q);
			row.title = `${num(l.n)} voxels. This level adds ${size(s)} of shape, ${size(c)} of colour${m ? ` and ${size(m)} of material` : ''}.`;
		}
		const track = document.createElement('div');
		track.append(bar);
		row.append(name, track, val);
		return row;
	}));
}

/* ---------- Pretend download ---------- */

/**
 * Work out what can be drawn from the bytes so far: the split half of the level
 * in progress, and the rest still at the size above.
 * @param {number} finest level to stop at, however much has arrived
 */
function arrived(finest) {
	const { plain, ends } = pack, whole = level => [{ level, from: 0, to: plain[level].n }];
	let l = 0;
	while (l < ends.length && ends[l] <= got) l++;
	if (l > finest || l === ends.length) return whole(Math.min(finest, ends.length - 1));
	if (!l) return [];
	const { at, from } = plain[l - 1].next;
	let lo = 0, hi = at.length;
	while (lo < hi) { const m = lo + hi >> 1; if (at[m] <= got) lo = m + 1; else hi = m; }
	return [{ level: l, from: 0, to: from[lo] }, { level: l - 1, from: lo, to: plain[l - 1].n }];
}

/** The finest level whose voxels are still about a pixel wide on screen. */
function worthwhile(h) {
	const levels = pack.plain;
	if (!$('fit').checked) return levels.length - 1;
	const px = 2 / Math.max(0.05, camera.position.length() - 0.8) * h / (2 * Math.tan(camera.fov * Math.PI / 360));
	const i = levels.findIndex(l => px / l.size < 1.1);
	return i < 0 ? levels.length - 1 : i;
}

function play(on) {
	playing = on;
	$('play').textContent = on ? 'Pause' : got >= (pack?.file.length ?? 1) ? 'Load again' : 'Play';
}
/** The scrubber is cubic, because the early bytes are the interesting ones. */
function scrub() { $('at').value = pack ? Math.cbrt(got / pack.file.length) * 1000 : 0; }
const speed = () => 1000 * 10 ** +$('speed').value;

/* ---------- Interface ---------- */

const text = {
	speed: () => size(speed()) + ' per second', step: v => v < 6 ? 'Fine' : v < 14 ? 'Medium' : 'Coarse',
	loose: v => v + ' of a voxel', radius: v => Math.round(v * 100) + '%', soft: v => Math.round(v * 100) + '%',
};
function labels() {
	for (const [id, f] of Object.entries(text)) $(id).closest('label').querySelector('output').textContent = f(+$(id).value);
	look.uRadius.value = +$('radius').value;
	look.uSoft.value = +$('soft').value;
	look.uAlbedo.value = $('flat').checked ? 1 : 0;
	orbit.autoRotate = $('spin').checked;
	$('r-loose').hidden = !$('x-vary').checked;
	$('r-nudge').hidden = !$('x-nudge').checked;
}
$('panel').addEventListener('input', labels);
function setView(v) {
	state.view = v;
	for (const b of $('view').children) b.setAttribute('aria-pressed', b.dataset.v === v);
}
$('view').addEventListener('click', e => { if (e.target.dataset.v) setView(e.target.dataset.v); });
$('play').addEventListener('click', () => {
	if (!pack) return;
	if (!playing && got >= pack.file.length) got = 0;
	play(!playing);
});
$('at').addEventListener('input', () => { if (pack) { got = ($('at').value / 1000) ** 3 * pack.file.length; if ($('at').value > 999) got = pack.file.length; play(false); } });
for (const id of ['depth', 'step', 'loose', 'x-nudge', 'x-mat', 'x-vary']) $(id).addEventListener('change', () => job(build));
$('sample').addEventListener('change', e => { const v = e.target.value; job(async () => { note('Building the sample'); await paint(); await use(await sample(v)); }); });

/** Open files: a .vxl is a packed model, anything else is a model to pack. */
function take(files) {
	if (!files.length) return;
	job(async () => {
		note('Reading files');
		await paint();
		const packed = files.find(f => /\.vxl$/i.test(f.name));
		if (packed) {
			const result = await work({ file: new Uint8Array(await packed.arrayBuffer()) });
			forget();
			show(result);
		} else await use(await open(files));
		$('sample').value = '';
	});
}
$('open').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', e => { take([...e.target.files]); e.target.value = ''; });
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
	if (!pack) return;
	const filename = (model?.name || 'model').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '_') + '.vxl', data = new Blob([pack.file]);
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

let last = performance.now(), frames = 0, since = last;
function frame(now) {
	const dt = Math.min((now - last) / 1000, 0.1), w = stage.clientWidth, h = stage.clientHeight, s = renderer.getSize(new THREE.Vector2());
	last = now;
	if (!w || !h) return;
	if (s.x !== w || s.y !== h) renderer.setSize(w, h, false);
	orbit.update(dt);
	camera.aspect = w / h;
	camera.zoom = Math.min(1, camera.aspect * 1.05);
	// Shift the picture up a little, clear of the load bar.
	camera.setViewOffset(w, h, 0, $('load').offsetHeight * 0.55, w, h);
	camera.updateMatrixWorld();
	renderer.clear();
	original.visible = state.view === 'original';
	let count = 0, l = 0, shown = null;
	if (pack && voxels) {
		if (playing) {
			got = Math.min(pack.file.length, got + speed() * dt);
			if (got >= pack.file.length) play(false);
			scrub();
		}
		l = worthwhile(h * dpr);
		// Nudges come last, so the surface settles once they are all in.
		shown = sharp && got >= pack.file.length && $('nudge').checked ? sharp : voxels;
		const parts = shown === sharp ? [{ level: l, from: 0, to: pack.sharp[l].n }] : arrived(l);
		count = shown.choose(parts);
		$('got').textContent = `${size(got)} of ${size(pack.file.length)}`;
		const lv = pack.plain, sizes = parts.filter(p => p.to > p.from).map(p => lv[p.level].size).sort((a, b) => a - b);
		$('s-l').textContent = state.view === 'original' ? 'full model' : `${[...new Set([sizes[0], sizes.at(-1)])].join(' to ')} per side`;
		[...$('levels').children].forEach((r, i) => { r.className = pack.stages[i] <= got ? 'in' : ''; });
	}
	renderer.render(scene, camera);
	if (count && state.view === 'splats') splats.draw(shown, camera, { x: 0, w: Math.floor(w * dpr), h: Math.floor(h * dpr) }, dpr >= 1.5 ? 1 : +$('fine').checked + 1);
	if (count && state.view === 'cubes') drawCubes(renderer, shown, camera);
	frames++;
	if (now - since > 400) {
		$('s-fps').textContent = num(frames * 1000 / (now - since));
		$('s-n').textContent = state.view === 'original' ? num(model?.verts ?? 0) : num(count);
		$('s-k').textContent = state.view === 'original' ? 'Vertices' : state.view === 'cubes' ? 'Cubes drawn' : 'Points drawn';
		frames = 0;
		since = now;
	}
}
if (dpr >= 1.5) $('fine').closest('label').hidden = true;
if (matchMedia('(prefers-reduced-motion:reduce)').matches) $('spin').checked = false;
labels();
setView('splats');
job(async () => { note('Building the sample'); await paint(); await measureRoom(); await use(await sample('car')); });
renderer.setAnimationLoop(frame);

/** Handles for poking at things from the console. */
window.lab = { renderer, camera, orbit, look, frame, take, get pack() { return pack; }, get busy() { return busy; }, set got(v) { got = Math.min(v, pack.file.length); play(false); scrub(); }, get got() { return got; } };
