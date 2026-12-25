/**
 * @file worker.js
 * Scans, packs and unpacks off the main thread, so the page keeps moving.
 */
import { scan } from './scan.js';
import { encode, decode, NUDGE } from './octree.js';
import { rebuild } from './fit.js';

/**
 * @param {{mesh?:object, options?:object, file?:Uint8Array}} job
 *   either a model to pack or a file to open
 */
export function run({ mesh, options, file }) {
	const now = () => performance.now();
	let info = {};
	if (mesh) {
		const t = now(), voxels = scan(mesh, options.depth), t1 = now(), e = encode(voxels, options);
		file = e.bytes;
		info = { perLevel: e.perLevel, hidden: voxels.hidden, scanned: voxels.keys.length, scanMs: t1 - t, packMs: now() - t1 };
	}
	const t = now(), tree = decode(file);
	info.unpackMs = now() - t;
	const ends = tree.levels.map(l => l.at.at(-1)), stored = tree.levels.reduce((s, l) => s + l.stop.reduce((a, b) => a + b, 0), 0), counts = tree.levels.map(l => l.n);
	const t2 = now(), plain = rebuild(tree.levels, false), sharp = tree.flags & NUDGE ? rebuild(tree.levels, true) : null;
	info.fillMs = now() - t2;
	return { file, info, flags: tree.flags, ends, stored, counts, plain, sharp };
}

// Also imported directly, where a page can't start workers.
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
	self.onmessage = e => {
		try { self.postMessage({ ok: run(e.data) }); } catch (x) { self.postMessage({ error: x.message || String(x) }); }
	};
	self.postMessage({ ready: true });
}
