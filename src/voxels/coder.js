/**
 * @file coder.js
 * Adaptive binary range coder. It writes yes/no answers, and an answer it
 * already expected costs a small fraction of a bit.
 *
 * Every question has a context: a number naming the situation it is asked in.
 * The coder learns the odds for each context as it goes, and the decoder learns
 * the same odds from the same answers, so no tables are stored.
 */

const TOP = 2 ** 24, ONE = 4096;
/** How fast odds adapt: quick for a new context, steadier once it has history. */
const RATE = Float32Array.from({ length: 64 }, (_, n) => 1 / (Math.min(n, 60) + 1.6));

/** Learned odds, one per context. */
class Odds {
	/** @param {number} size number of contexts */
	constructor(size) {
		this.p = new Float32Array(size).fill(0.5);
		this.n = new Uint8Array(size);
	}
	/** Chance of a 1 as an integer from 1 to 4095. */
	get(c) { return Math.min(ONE - 24, Math.max(24, Math.round(this.p[c] * ONE))); }
	learn(c, bit) {
		this.p[c] += (bit - this.p[c]) * RATE[this.n[c]];
		if (this.n[c] < 63) this.n[c]++;
	}
}

export class Encoder {
	constructor(contexts) {
		Object.assign(this, { odds: new Odds(contexts), low: 0, range: 0xffffffff, cache: 0, pending: 0, started: false, out: [], bits: 0 });
	}
	/** Push out the top byte, carrying into bytes still held back. */
	shift() {
		if (this.low < 0xff000000 || this.low > 0xffffffff) {
			const carry = this.low > 0xffffffff ? 1 : 0;
			if (this.started) this.out.push(this.cache + carry & 255);
			for (; this.pending; this.pending--) this.out.push(255 + carry & 255);
			this.cache = Math.floor(this.low / TOP) & 255;
			this.started = true;
		} else this.pending++;
		this.low = (this.low % TOP) * 256;
	}
	/** @param {number} c context @param {number} bit 0 or 1 */
	put(c, bit) {
		const p = this.odds.get(c), part = Math.floor(this.range / ONE) * p;
		this.bits -= Math.log2((bit ? p : ONE - p) / ONE);
		if (bit) this.range = part;
		else { this.low += part; this.range -= part; }
		this.odds.learn(c, bit);
		while (this.range < TOP) { this.range *= 256; this.shift(); }
	}
	finish() {
		for (let i = 0; i < 5; i++) this.shift();
		return Uint8Array.from(this.out);
	}
}

export class Decoder {
	/** @param {Uint8Array} bytes */
	constructor(bytes, contexts) {
		Object.assign(this, { odds: new Odds(contexts), bytes, at: 0, range: 0xffffffff, code: 0 });
		for (let i = 0; i < 4; i++) this.code = this.code * 256 + this.next();
	}
	next() { return this.bytes[this.at++] ?? 0; }
	/** @returns {number} the bit that was put with this context */
	take(c) {
		const part = Math.floor(this.range / ONE) * this.odds.get(c), bit = this.code < part ? 1 : 0;
		if (bit) this.range = part;
		else { this.code -= part; this.range -= part; }
		this.odds.learn(c, bit);
		while (this.range < TOP) { this.range *= 256; this.code = this.code * 256 + this.next(); }
		return bit;
	}
}
