/**
 * @file worker.js
 * Scans, packs and unpacks off the main thread, so the page keeps moving.
 */
import { scan, surface } from './scan.js';
import { encode, decode } from './octree.js';

/**
 * @param {{mesh?:object, depth?:number, step?:number, file?:Uint8Array}} job
 *   either a model to pack or a file to open
 */
export function run({ mesh, depth, step, file }) {
	const now = () => performance.now();
	let info = {};
	if (mesh) {
		const t = now(), voxels = scan(mesh, depth), t1 = now(), e = encode(voxels, depth, step);
		file = e.bytes;
		info = { perLevel: e.perLevel, hidden: voxels.hidden, scanMs: t1 - t, packMs: now() - t1 };
	}
	const t = now(), tree = decode(file);
	info.unpackMs = now() - t;
	for (const l of tree.levels) Object.assign(l, surface(l));
	return { file, tree, info };
}

// Also imported directly, where a page can't start workers.
if (typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope) {
	self.onmessage = e => {
		try { self.postMessage({ ok: run(e.data) }); } catch (x) { self.postMessage({ error: x.message || String(x) }); }
	};
	self.postMessage({ ready: true });
}
