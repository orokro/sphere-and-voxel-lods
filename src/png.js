/**
 * @file png.js
 * Minimal RGBA8 PNG reader/writer.
 *
 * The browser's canvas can't be used for this: it premultiplies alpha, so
 * any texel with a low depth value would lose most of its colour.
 */

/** Keyword of the tEXt chunk that carries the proxy's metadata. */
const KEY = 'SphereProxy';
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];

const CRC = new Uint32Array(256).map((_, n) => {
	for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
	return n;
});

/** @param {Uint8Array} b @returns {number} CRC-32 of the bytes */
function crc(b) {
	let c = 0xffffffff;
	for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

/** Run bytes through a (de)compression stream. */
async function pipe(bytes, stream) {
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}

/** Build one PNG chunk. */
function chunk(type, data) {
	const out = new Uint8Array(12 + data.length), dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
	return out;
}

/** PNG's Paeth predictor. */
function paeth(a, b, c) {
	const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Encode RGBA pixels, picking the best filter for each row.
 * @param {Uint8Array} px RGBA, row 0 at the top
 * @param {number} w
 * @param {number} h
 * @param {object} meta stored as JSON in a tEXt chunk
 * @returns {Promise<Uint8Array>}
 */
export async function encodePNG(px, w, h, meta) {
	const s = w * 4, raw = new Uint8Array((s + 1) * h), zero = new Uint8Array(s);
	const tries = [0, 1, 2, 3, 4].map(() => new Uint8Array(s));
	for (let y = 0; y < h; y++) {
		const row = px.subarray(y * s, y * s + s), up = y ? px.subarray((y - 1) * s, y * s) : zero;
		const sum = [0, 0, 0, 0, 0];
		for (let i = 0; i < s; i++) {
			const v = row[i], a = i > 3 ? row[i - 4] : 0, b = up[i], c = i > 3 ? up[i - 4] : 0;
			for (let f = 0; f < 5; f++) {
				const e = (v - (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c))) & 255;
				tries[f][i] = e;
				sum[f] += e < 128 ? e : 256 - e;
			}
		}
		const best = sum.indexOf(Math.min(...sum));
		raw[y * (s + 1)] = best;
		raw.set(tries[best], y * (s + 1) + 1);
	}
	const head = new Uint8Array(13), dv = new DataView(head.buffer);
	dv.setUint32(0, w);
	dv.setUint32(4, h);
	head.set([8, 6, 0, 0, 0], 8);
	// JSON is escaped to ASCII, because tEXt is Latin-1.
	const json = JSON.stringify(meta).replace(/[^\x20-\x7e]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
	const parts = [
		new Uint8Array(SIG), chunk('IHDR', head),
		chunk('tEXt', new TextEncoder().encode(KEY + '\0' + json)),
		chunk('IDAT', await pipe(raw, new CompressionStream('deflate'))),
		chunk('IEND', new Uint8Array(0)),
	];
	return new Uint8Array(await new Blob(parts).arrayBuffer());
}

/**
 * Decode an 8-bit RGBA PNG without touching its colour values.
 * @param {Uint8Array} b
 * @returns {Promise<{px:Uint8Array,w:number,h:number,meta:object|null}>}
 */
export async function decodePNG(b) {
	if (SIG.some((v, i) => b[i] !== v)) throw new Error('That file is not a PNG.');
	const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), idat = [];
	let w = 0, h = 0, meta = null;
	for (let o = 8; o + 12 <= b.length;) {
		const n = dv.getUint32(o), t = String.fromCharCode(...b.subarray(o + 4, o + 8)), d = b.subarray(o + 8, o + 8 + n);
		if (t === 'IHDR') {
			w = dv.getUint32(o + 8);
			h = dv.getUint32(o + 12);
			if (d[8] !== 8 || d[9] !== 6 || d[12]) throw new Error('A map must be an 8-bit RGBA PNG. This one has no usable alpha channel.');
			if (w > 8192 || h > 4096) throw new Error('That image is too large to be a map (limit 8192 × 4096).');
		} else if (t === 'IDAT') idat.push(d);
		else if (t === 'tEXt') {
			const s = new TextDecoder().decode(d), i = s.indexOf('\0');
			if (s.slice(0, i) === KEY) try { meta = JSON.parse(s.slice(i + 1)); } catch { /* fall back to defaults */ }
		}
		o += 12 + n;
	}
	const raw = await pipe(new Uint8Array(await new Blob(idat).arrayBuffer()), new DecompressionStream('deflate'));
	const s = w * 4, px = new Uint8Array(s * h);
	if (raw.length < (s + 1) * h) throw new Error('That PNG is incomplete.');
	for (let y = 0; y < h; y++) {
		const f = raw[y * (s + 1)], r = y * (s + 1) + 1, o = y * s;
		for (let i = 0; i < s; i++) {
			const a = i > 3 ? px[o + i - 4] : 0, u = y ? px[o + i - s] : 0, c = i > 3 && y ? px[o + i - s - 4] : 0;
			px[o + i] = raw[r + i] + (f === 0 ? 0 : f === 1 ? a : f === 2 ? u : f === 3 ? (a + u) >> 1 : paeth(a, u, c));
		}
	}
	return { px, w, h, meta };
}
