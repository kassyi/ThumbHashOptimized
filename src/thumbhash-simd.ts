/**
 * ThumbHash with a WebAssembly SIMD kernel. Same API as ./thumbhash-fast, which it falls back to
 * when WebAssembly SIMD is unavailable (or blocked by CSP). Hashes are identical on both paths; decoded
 * pixels can differ by 1 per channel, because the kernel decodes in single precision.
 *
 * The kernel (wasm/thumbhash-kernel.c) does the transforms; rounding and packing stay in thumbhash-fast.
 * Opaque images are transformed with 30-bit integer cosines, which is exact up to a known bound.
 * `finish` gets that bound and refuses whenever it could change a bit of the hash; those rare images
 * (and ones whose coefficients cancel to nothing, e.g. a single flat colour) are redone in plain JS.
 * So both paths always return the same hash.
 */
import { accS, accP, accQ, accA, checkInput, checkOutput, cosTable, finish, parse, dL, dP, dQ, dA, rgbaToThumbHash as encodeJS, thumbHashToRGBA as decodeJS } from "./thumbhash-fast";

// SHA-256 of the C source that WASM was built from; written by `npm run build:kernel`, checked by the tests.
export const KERNEL_SOURCE_SHA256 = "cfcd915f0bad3f0b00f72ff7f362793007b407f9eb44be04bd7ed482f7082c42"; // @internal
const WASM = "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";
const KQ = 32767 * 32768; // scale of the integer cosines

interface Kernel {
    scan(n: number): number;
    opaque(w: number, h: number, ny: number): void;
    alpha(w: number, h: number): void;
    decode(w: number, h: number): void;
    mem: Uint8Array;
    pix: number;
    dout: number;
    tx: Int16Array;
    ty: Float64Array;
    txa: Float64Array;
    out: Float64Array;
    dco: Float32Array;
    dpq: Float32Array;
    dal: Float32Array;
    dx: Float32Array;
    dy: Float32Array;
    ready: Uint8Array; // widths whose integer cosine table is built
}
let K0: Kernel | null | undefined;
let lastH = 0, lastAlphaW = 0, lastDecW = 0, lastDecH = 0;

function setup(instance: WebAssembly.Instance): Kernel {
    const e = instance.exports as any, m: ArrayBuffer = e.memory.buffer;
    return {
        scan: e.scan, opaque: e.opaque, alpha: e.alpha, decode: e.decode,
        mem: new Uint8Array(m), pix: e.ptr(0), dout: e.ptr(10),
        tx: new Int16Array(m, e.ptr(1), 101 * 7 * 13 * 8),
        ty: new Float64Array(m, e.ptr(2), 100 * 8),
        txa: new Float64Array(m, e.ptr(3), 13 * 5 * 4),
        out: new Float64Array(m, e.ptr(4), 7 * 16),
        dco: new Float32Array(m, e.ptr(5), 7 * 8),
        dpq: new Float32Array(m, e.ptr(6), 3 * 8),
        dal: new Float32Array(m, e.ptr(7), 5 * 8),
        dx: new Float32Array(m, e.ptr(8), 4 * 6 * 4),
        dy: new Float32Array(m, e.ptr(9), 32 * 8),
        ready: new Uint8Array(101),
    };
}

function kernel(): Kernel | null {
    if (K0 !== undefined) return K0;
    K0 = null;
    try {
        if (new Uint8Array(new Uint32Array([1]).buffer)[0] !== 1) return K0; // the views below assume little-endian
        const bin = atob(WASM), code = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) code[i] = bin.charCodeAt(i);
        try {
            K0 = setup(new WebAssembly.Instance(new WebAssembly.Module(code)));
        } catch (e) {
            // Chrome up to 114 refuses to compile more than 4 KB synchronously on the main thread.
            // Compile in the background there; the JS path serves until the kernel is ready.
            if (e instanceof RangeError) WebAssembly.instantiate(code).then((r) => { K0 = setup(r.instance); }, () => {});
        }
    } catch { /* no WebAssembly, no SIMD, or blocked by CSP: keep the JS path */ }
    return K0;
}

/** Integer cosines for one width: per group of 8 pixel pairs a mask row, then hi/lo halves for c = 1..6. */
function buildWidth(K: Kernel, w: number): void {
    const T = cosTable(w), n = (w + 1) >> 1, tx = K.tx;
    for (let x = 0; x < n; x++) {
        // The centre column of an odd width is its own mirror image: it arrives doubled, so halve its weights.
        const half = (w & 1) === 1 && x === n - 1, o = ((w * 7 + (x >> 3)) * 13) * 8 + (x & 7);
        tx[o] = half ? 1 : 2;
        for (let c = 1; c < 7; c++) {
            const v = Math.round(T[x * 7 + c] * (half ? KQ / 2 : KQ)), hi = Math.round(v / 32768);
            tx[o + c * 16 - 8] = hi;
            tx[o + c * 16] = v - hi * 32768;
        }
    }
    K.ready[w] = 1;
}

export function rgbaToThumbHash(w: number, h: number, rgba: Uint8Array | Uint8ClampedArray): Uint8Array {
    checkInput(w, h, rgba);
    const K = kernel();
    if (!K || w < 1 || h < 1) return encodeJS(w, h, rgba);
    const n = w * h;
    K.mem.set(new Uint8Array(rgba.buffer, rgba.byteOffset, n * 4), K.pix);
    const flags = K.scan(n), hasAlpha = !(flags & 1), out = K.out;
    if (h !== lastH) {
        const T = cosTable(h), ty = K.ty;
        for (let y = 0; y < h; y++) for (let c = 0; c < 7; c++) ty[y * 8 + c] = T[y * 7 + c];
        lastH = h;
    }
    let eps: number;
    if (hasAlpha) {
        if (w !== lastAlphaW) {
            const T = cosTable(w), half = (w + 1) >> 1, txa = K.txa;
            txa.fill(0);
            for (let x = 0; x < half; x++) {
                const k = (w & 1) === 1 && x === half - 1 ? 0.5 : 1, o = (x >> 2) * 20 + (x & 3);
                for (let c = 0; c < 5; c++) txa[o + c * 4] = T[x * 7 + c] * k;
            }
            lastAlphaW = w;
        }
        K.alpha(w, h);
        for (let cy = 0; cy < 5; cy++)
            for (let cx = 0; cx < 5; cx++) {
                accS[cy * 7 + cx] = out[cy * 16 + cx];
                accA[cy * 7 + cx] = out[cy * 16 + 5 + cx];
                if (cx < 3) {
                    accP[cy * 7 + cx] = out[cy * 16 + 10 + cx];
                    accQ[cy * 7 + cx] = out[cy * 16 + 13 + cx];
                }
            }
        // Doubles, summed in a different order than the JS path: far below 2^-36 of the total.
        eps = (accS[0] + 765 * accA[0]) * 2 ** -36;
    } else {
        if (!K.ready[w]) buildWidth(K, w);
        const ny = Math.max(3, Math.round((7 * h) / Math.max(w, h)));
        K.opaque(w, h, ny);
        // Kernel layout per cy: S0 P0 | S1..S6 | Q0 0 | P1 P2 | Q1 Q2. A division keeps the (integer) DC terms exact.
        for (let cy = 0; cy < ny; cy++) {
            const o = cy * 16, i = cy * 7;
            accS[i] = out[o] / KQ;
            for (let cx = 1; cx < 7; cx++) accS[i + cx] = out[o + 1 + cx] / KQ;
            if (cy < 3) {
                accP[i] = out[o + 1] / KQ; accP[i + 1] = out[o + 10] / KQ; accP[i + 2] = out[o + 11] / KQ;
                accQ[i] = out[o + 8] / KQ; accQ[i + 1] = out[o + 12] / KQ; accQ[i + 2] = out[o + 13] / KQ;
            }
        }
        // Each cosine is off by at most 2^-31, so a term is off by at most 2^-31·ΣS (2^-30·ΣS for P).
        eps = accS[0] * 2 ** -29;
    }
    // Grey (flag bit 1) makes P and Q exact zeros in both transforms; R = G everywhere (bit 2) does so for Q.
    return finish(w, h, hasAlpha, eps, (flags & 2 ? 1 : 0) | (flags & 4 ? 2 : 0)) ?? encodeJS(w, h, rgba);
}

export function thumbHashToRGBA(hash: Uint8Array): { w: number; h: number; rgba: Uint8Array };
export function thumbHashToRGBA<T extends Uint8Array | Uint8ClampedArray>(hash: Uint8Array, into: T): { w: number; h: number; rgba: T };
export function thumbHashToRGBA(hash: Uint8Array, into?: Uint8Array | Uint8ClampedArray): { w: number; h: number; rgba: Uint8Array | Uint8ClampedArray } {
    const K = kernel();
    if (!K) return into ? decodeJS(hash, into) : decodeJS(hash);
    const d = parse(hash, 0), w = d & 255, h = d >> 8, n = w * h * 4;
    if (into) checkOutput(into, n);
    if (w < 8 || h < 1) return into ? decodeJS(hash, into) : decodeJS(hash); // the kernel writes 4 pixels at a time
    const { dco, dpq, dal } = K;
    for (let cy = 0; cy < 7; cy++) for (let cx = 0; cx < 7; cx++) dco[cy * 8 + cx] = dL[cy * 7 + cx];
    for (let cy = 0; cy < 3; cy++)
        for (let cx = 0; cx < 3; cx++) {
            dpq[cy * 8 + cx] = dP[cy * 3 + cx];
            dpq[cy * 8 + 4 + cx] = dQ[cy * 3 + cx];
        }
    for (let cy = 0; cy < 5; cy++) for (let cx = 0; cx < 5; cx++) dal[cy * 8 + cx] = dA[cy * 5 + cx];
    if (w !== lastDecW || h !== lastDecH) {
        const X = cosTable(w), Y = cosTable(h), groups = (((w + 1) >> 1) + 3) >> 2;
        for (let x = 0; x < groups * 4; x++) for (let c = 1; c < 7; c++) K.dx[(x >> 2) * 24 + (c - 1) * 4 + (x & 3)] = X[x * 7 + c];
        for (let y = 0; y < h; y++) for (let c = 0; c < 7; c++) K.dy[y * 8 + c] = Y[y * 7 + c];
        lastDecW = w;
        lastDecH = h;
    }
    K.decode(w, h);
    if (!into) return { w, h, rgba: K.mem.slice(K.dout, K.dout + n) };
    into.set(K.mem.subarray(K.dout, K.dout + n));
    return { w, h, rgba: into };
}
