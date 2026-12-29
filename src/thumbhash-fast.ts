/**
 * ThumbHash – fast encoder/decoder, output-compatible with the reference `thumbhash` package.
 *
 * Encoder
 *  - One pass over the pixels in the usual case. There is no separate "is it opaque?" scan and no average pass:
 *    opacity is AND-accumulated while encoding, and the average is only needed for alpha images,
 *    where it falls out of the DC terms (see the alpha branch of `finish`).
 *    Pixels are read again in two cases: the transform restarts at the first row with transparency,
 *    and an image whose P or Q sums to exactly zero (e.g. grey) gets a check for all-zero chroma.
 *  - P and Q are linear in (S = R+G+B, B, G):  2P = S − 3B,  Q = S − B − 2G.
 *    So S is transformed at 7 frequencies, B and G at 3, and P/Q are derived afterwards.
 *    Pixel sums stay exact integers until they meet a cosine.
 *  - 4-way symmetry when the width is even: columns x, w-1-x, w/2-1-x and w/2+x share cosines,
 *    so even frequencies cost one multiply per 4 pixels and odd ones two.
 *  - The vertical transform runs on row coefficients (13 numbers per row), folded top/bottom.
 *  - A chroma channel that is zero in every pixel (grey images) comes out as exact zeros, as in the reference.
 *
 * Decoder
 *  - The vertical transform runs on coefficients (tiny), LPQ→RGB is done on row coefficients,
 *    and only then are pixels produced, two at a time (x and w-1-x).
 */

const MAX_DIM = 100;
const LF = 7; // luminance frequencies = stride of the cosine tables
const { PI, round, max, cos, abs } = Math;
const IS_LE = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** @internal cosTable(n)[x * 7 + c] = cos(π/n · c · (x + 0.5)). Cached per length, so mixed sizes stay fast. */
const cosTables: (Float64Array | undefined)[] = [];
export function cosTable(n: number): Float64Array {
    const hit = cosTables[n];
    if (hit) return hit;
    const t = new Float64Array(n * LF);
    for (let x = 0; x < n; x++) for (let c = 0; c < LF; c++) t[x * LF + c] = cos((PI / n) * c * (x + 0.5));
    return (cosTables[n] = t);
}

/** @internal Un-normalised 2-D DCT terms, [cy * 7 + cx]: S = R+G+B, P = R+G-2B (twice the reference's P), Q = R-G, A. */
export const accS = new Float64Array(49),
    accP = new Float64Array(49),
    accQ = new Float64Array(49),
    accA = new Float64Array(49);

// Row-transform outputs, one row of coefficients per image row.
// Layout: S0..S6, B0..B2, G0..G2  (opaque)  |  S0..S4, A0..A4, B0..B2, G0..G2  (alpha)
const STRIDE = 16;
const rows = new Float64Array(MAX_DIM * STRIDE);

const nib = new Uint8Array(64);
let nNib = 0;
const acTmp = new Float64Array(32);

/** @internal The views below are built on `rgba.buffer`, so a short `rgba` would read whatever lies behind it. */
export function checkInput(w: number, h: number, rgba: Uint8Array | Uint8ClampedArray): void {
    if (w > MAX_DIM || h > MAX_DIM) throw new Error(`${w}x${h} doesn't fit in ${MAX_DIM}x${MAX_DIM}`);
    if (rgba.byteLength < w * h * 4) throw new RangeError(`${w}x${h} needs ${w * h * 4} bytes of RGBA data, got ${rgba.byteLength}`);
}

/** @internal Same for the decoder: never write past the view the caller passed. */
export function checkOutput(into: Uint8Array | Uint8ClampedArray, n: number): void {
    if (into.byteLength < n) throw new RangeError(`the output buffer needs ${n} bytes, got ${into.byteLength}`);
}

let scratch: Uint32Array | undefined;
function asPixels(rgba: Uint8Array | Uint8ClampedArray, n: number): Uint32Array {
    if (IS_LE && (rgba.byteOffset & 3) === 0) return new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    // Unaligned view (or big-endian host): assemble the words once.
    const s = (scratch ??= new Uint32Array(MAX_DIM * MAX_DIM));
    for (let i = 0, j = 0; i < n; i++, j += 4) s[i] = rgba[j] | (rgba[j + 1] << 8) | (rgba[j + 2] << 16) | (rgba[j + 3] << 24);
    return s;
}

/** Row transform for opaque pixels. Returns false as soon as a row contains transparency. */
function rowsOpaque(px: Uint32Array, w: number, h: number): boolean {
    const T = cosTable(w),
        hw = w >> 1,
        quarter = w & 1 ? 0 : hw >> 1; // 4-way folding needs an even width
    for (let y = 0; y < h; y++) {
        let s0 = 0, b0 = 0, g0 = 0, and = -1;
        let s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, b1 = 0, b2 = 0, g1 = 0, g2 = 0;
        const base = y * w, end = base + w - 1, mid = base + hw;
        let x = 0, t = 0;
        for (let u = (hw - 1) * LF; x < quarter; x++, t += LF, u -= LF) {
            const p0 = px[base + x], p1 = px[end - x], p2 = px[mid - 1 - x], p3 = px[mid + x];
            and &= p0 & p1 & p2 & p3;
            // R and B travel together in one int32 (R + B·65536, lanes may go negative).
            const c0 = p0 & 0xff00ff, c1 = p1 & 0xff00ff, c2 = p2 & 0xff00ff, c3 = p3 & 0xff00ff;
            const d0 = (p0 >> 8) & 255, d1 = (p1 >> 8) & 255, d2 = (p2 >> 8) & 255, d3 = (p3 >> 8) & 255;
            const e0 = c0 + c1, e1 = c2 + c3, k0 = d0 + d1, k1 = d2 + d3;
            // even-even (freq 0, 4)
            const ee = e0 + e1, eeG = k0 + k1, eeB = ee >>> 16, eeS = (ee & 0xffff) + eeB + eeG;
            s0 += eeS; b0 += eeB; g0 += eeG;
            // even-odd (freq 2, 6)
            const eo = e0 - e1, eoG = k0 - k1, eoR = (eo << 16) >> 16, eoB = (eo - eoR) >> 16, eoS = eoR + eoB + eoG;
            // odd (freq 1, 3, 5) at x and at w/2-1-x
            const oa = c0 - c1, oaG = d0 - d1, oaR = (oa << 16) >> 16, oaB = (oa - oaR) >> 16, oaS = oaR + oaB + oaG;
            const ob = c2 - c3, obG = d2 - d3, obR = (ob << 16) >> 16, obB = (ob - obR) >> 16, obS = obR + obB + obG;
            const f1 = T[t + 1], v1 = T[u + 1], f2 = T[t + 2];
            s1 += oaS * f1 + obS * v1;
            b1 += oaB * f1 + obB * v1;
            g1 += oaG * f1 + obG * v1;
            s2 += eoS * f2;
            b2 += eoB * f2;
            g2 += eoG * f2;
            s3 += oaS * T[t + 3] + obS * T[u + 3];
            s4 += eeS * T[t + 4];
            s5 += oaS * T[t + 5] + obS * T[u + 5];
            s6 += eoS * T[t + 6];
        }
        // Columns the 4-way loop did not cover: everything if w is odd, else at most one pair.
        for (const stop = hw - quarter; x < stop; x++, t += LF) {
            const p0 = px[base + x], p1 = px[end - x];
            and &= p0 & p1;
            const R0 = p0 & 255, G0 = (p0 >> 8) & 255, B0 = (p0 >> 16) & 255;
            const R1 = p1 & 255, G1 = (p1 >> 8) & 255, B1 = (p1 >> 16) & 255;
            const S0 = R0 + G0 + B0, S1 = R1 + G1 + B1;
            const eS = S0 + S1, oS = S0 - S1, eB = B0 + B1, eG = G0 + G1;
            const f1 = T[t + 1], f2 = T[t + 2];
            s0 += eS; b0 += eB; g0 += eG;
            s1 += oS * f1; b1 += (B0 - B1) * f1; g1 += (G0 - G1) * f1;
            s2 += eS * f2; b2 += eB * f2; g2 += eG * f2;
            s3 += oS * T[t + 3]; s4 += eS * T[t + 4]; s5 += oS * T[t + 5]; s6 += eS * T[t + 6];
        }
        if (w & 1) {
            // Centre column: odd frequencies vanish there.
            const p = px[mid], G = (p >> 8) & 255, B = (p >> 16) & 255, S = (p & 255) + G + B, m = hw * LF;
            and &= p;
            s0 += S; b0 += B; g0 += G;
            s2 += S * T[m + 2]; b2 += B * T[m + 2]; g2 += G * T[m + 2];
            s4 += S * T[m + 4]; s6 += S * T[m + 6];
        }
        if (and >>> 24 !== 255) return false;
        const o = y * STRIDE;
        rows[o] = s0; rows[o + 1] = s1; rows[o + 2] = s2; rows[o + 3] = s3; rows[o + 4] = s4; rows[o + 5] = s5; rows[o + 6] = s6;
        rows[o + 7] = b0; rows[o + 8] = b1; rows[o + 9] = b2;
        rows[o + 10] = g0; rows[o + 11] = g1; rows[o + 12] = g2;
    }
    return true;
}

/** Row transform of alpha and of alpha-weighted colour; both are exact integers per pixel. */
function rowsAlpha(px: Uint32Array, w: number, h: number): void {
    const T = cosTable(w), hw = w >> 1;
    for (let y = 0; y < h; y++) {
        let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, a0 = 0, a1 = 0, a2 = 0, a3 = 0, a4 = 0;
        let b0 = 0, b1 = 0, b2 = 0, g0 = 0, g1 = 0, g2 = 0;
        const base = y * w, end = base + w - 1;
        for (let x = 0, t = 0; x < hw; x++, t += LF) {
            const p0 = px[base + x], p1 = px[end - x], A0 = p0 >>> 24, A1 = p1 >>> 24;
            const B0 = ((p0 >> 16) & 255) * A0, B1 = ((p1 >> 16) & 255) * A1;
            const G0 = ((p0 >> 8) & 255) * A0, G1 = ((p1 >> 8) & 255) * A1;
            const S0 = (p0 & 255) * A0 + G0 + B0, S1 = (p1 & 255) * A1 + G1 + B1;
            const eS = S0 + S1, oS = S0 - S1, eA = A0 + A1, oA = A0 - A1, eB = B0 + B1, eG = G0 + G1;
            const f1 = T[t + 1], f2 = T[t + 2], f3 = T[t + 3], f4 = T[t + 4];
            s0 += eS; a0 += eA; b0 += eB; g0 += eG;
            s1 += oS * f1; a1 += oA * f1; b1 += (B0 - B1) * f1; g1 += (G0 - G1) * f1;
            s2 += eS * f2; a2 += eA * f2; b2 += eB * f2; g2 += eG * f2;
            s3 += oS * f3; a3 += oA * f3;
            s4 += eS * f4; a4 += eA * f4;
        }
        if (w & 1) {
            const p = px[base + hw], A = p >>> 24, B = ((p >> 16) & 255) * A, G = ((p >> 8) & 255) * A;
            const S = (p & 255) * A + G + B, m = hw * LF, f2 = T[m + 2], f4 = T[m + 4];
            s0 += S; a0 += A; b0 += B; g0 += G;
            s2 += S * f2; a2 += A * f2; b2 += B * f2; g2 += G * f2;
            s4 += S * f4; a4 += A * f4;
        }
        const o = y * STRIDE;
        rows[o] = s0; rows[o + 1] = s1; rows[o + 2] = s2; rows[o + 3] = s3; rows[o + 4] = s4;
        rows[o + 5] = a0; rows[o + 6] = a1; rows[o + 7] = a2; rows[o + 8] = a3; rows[o + 9] = a4;
        rows[o + 10] = b0; rows[o + 11] = b1; rows[o + 12] = b2; rows[o + 13] = g0; rows[o + 14] = g1; rows[o + 15] = g2;
    }
}

/** Fold rows y and h-1-y in place: top half becomes sums, bottom half differences. */
function foldRows(h: number, n: number): void {
    for (let a = 0, b = (h - 1) * STRIDE; a < b; a += STRIDE, b -= STRIDE)
        for (let i = 0; i < n; i++) {
            const p = rows[a + i], q = rows[b + i];
            rows[a + i] = p + q;
            rows[b + i] = p - q;
        }
}

/** Vertical transform of the coefficients (cx, cy) kept by an nx × ny triangle. */
function columns(out: Float64Array, off: number, h: number, nx: number, ny: number): void {
    const T = cosTable(h), hh = h >> 1;
    for (let cy = 0; cy < ny; cy++)
        for (let cx = 0; cx * ny < nx * (ny - cy); cx++) {
            let f = 0;
            // Odd frequencies read the differences (stored bottom-up), even ones the sums.
            if (cy & 1) for (let y = 0, i = (h - 1) * STRIDE + off + cx, t = cy; y < hh; y++, i -= STRIDE, t += LF) f += rows[i] * T[t];
            else for (let y = 0, i = off + cx, t = cy, n = h - hh; y < n; y++, i += STRIDE, t += LF) f += rows[i] * T[t];
            out[cy * LF + cx] = f;
        }
}

/** Set when a guarded rounding (see `finish`) was too close to call. */
let unsafe = false;

/** round(x), flagging results that an error of `err` could change. */
function guarded(x: number, err: number): number {
    const r = round(x);
    if (err > 0 && abs(x - r + 0.5) < err) unsafe = true; // x - r lies in [-0.5, 0.5); the boundary is at -0.5
    if (err > 0 && abs(x - r - 0.5) < err) unsafe = true;
    return r;
}

/** Normalise and quantise one channel's AC terms into `nib`; returns its scale. DC is c[0]. */
function quantise(c: Float64Array, nx: number, ny: number, eps: number): number {
    let scale = 0, n = 0;
    for (let cy = 0; cy < ny; cy++)
        for (let cx = cy ? 0 : 1; cx * ny < nx * (ny - cy); cx++) {
            const v = c[cy * LF + cx];
            acTmp[n++] = v;
            if (v > scale) scale = v;
            else if (-v > scale) scale = -v;
        }
    const k = scale ? 7.5 / scale : 0, half = scale ? 8 : 0.5; // round(15·(0.5 + 0.5·v/scale))
    if (eps > 0) {
        // Each term is known to ±eps, so t below is known to ±15·eps/scale.
        if (!(scale > 64 * eps)) unsafe = true;
        const m = (16 * eps) / scale;
        for (let i = 0; i < n; i++) {
            const t = acTmp[i] * k + half, q = t | 0, f = t - q;
            if (f < m || f > 1 - m) unsafe = true;
            nib[nNib++] = q;
        }
    } else for (let i = 0; i < n; i++) nib[nNib++] = (acTmp[i] * k + half) | 0;
    return scale;
}

/**
 * @internal Turns accS/accP/accQ(/accA) into the hash.
 *
 * `eps` > 0 says the AC terms carry an absolute error of up to `eps` (the DC terms must be exact).
 * Then null is returned whenever that error could change a single bit of the hash, so that the
 * caller can redo the image with the plain JS transform. `exact` exempts channels that are known to be
 * exactly zero in both transforms: bit 0 for P, bit 1 for Q.
 */
export function finish(w: number, h: number, hasAlpha: boolean, eps = 0, exact = 0): Uint8Array | null {
    const n = w * h, m = max(w, h), limit = hasAlpha ? 5 : 7;
    const lx = max(1, round((limit * w) / m)), ly = max(1, round((limit * h) / m));
    let kS = 1 / (n * 255);
    nNib = 0;
    unsafe = false;
    if (hasAlpha) {
        // Compositing over the average is linear: DCT(αc + (1-α)·avg) = DCT(αc) + avg·(DCT(1) - DCT(α)).
        const sumA = accA[0], inv = sumA ? 1 / sumA : 0;
        const avgS = accS[0] * inv, avgP = accP[0] * inv, avgQ = accQ[0] * inv;
        const X = cosTable(w), Y = cosTable(h);
        for (let cy = 0; cy < 5; cy++)
            for (let cx = 0; cx < 5 - cy; cx++) {
                // DCT(1) is n at DC and 0 elsewhere, except when the frequency aliases (tiny images).
                let one = cx || cy ? 0 : n;
                if ((cx || cy) && (w < 5 || h < 5)) {
                    let ox = 0, oy = 0;
                    for (let x = 0; x < w; x++) ox += X[x * LF + cx];
                    for (let y = 0; y < h; y++) oy += Y[y * LF + cy];
                    one = ox * oy;
                }
                const i = cy * LF + cx, bg = 255 * one - accA[i];
                accS[i] += avgS * bg;
                if (cx + cy < 3) {
                    accP[i] += avgP * bg;
                    accQ[i] += avgQ * bg;
                }
            }
        kS = 1 / (n * 65025);
    }
    const epsP = exact & 1 ? 0 : eps, epsQ = exact & 2 ? 0 : eps;
    const sS = quantise(accS, max(3, lx), max(3, ly), eps), sP = quantise(accP, 3, 3, epsP), sQ = quantise(accQ, 3, 3, epsQ);
    // L = S/3, P = (R+G)/2 - B = accP/2, Q = accQ
    const kL = kS / 3, kP = kS * 0.5, landscape = w > h;
    const h24 = round(63 * accS[0] * kL) | (round(31.5 + 31.5 * accP[0] * kP) << 6) | (round(31.5 + 31.5 * accQ[0] * kS) << 12) |
        (guarded(31 * sS * kL, 31 * eps * kL) << 18) | (hasAlpha ? 1 << 23 : 0);
    const h16 = (landscape ? ly : lx) | (guarded(63 * sP * kP, 63 * epsP * kP) << 3) | (guarded(63 * sQ * kS, 63 * epsQ * kS) << 9) | (landscape ? 1 << 15 : 0);
    const start = hasAlpha ? 6 : 5, kA = 1 / (n * 255);
    const sA = hasAlpha ? quantise(accA, 5, 5, eps) : 0;
    const hash = new Uint8Array(start + ((nNib + 1) >> 1));
    hash[0] = h24; hash[1] = h24 >> 8; hash[2] = h24 >> 16; hash[3] = h16; hash[4] = h16 >> 8;
    if (hasAlpha) hash[5] = round(15 * accA[0] * kA) | (guarded(15 * sA * kA, 15 * eps * kA) << 4);
    for (let i = 0; i < nNib; i++) hash[start + (i >> 1)] |= nib[i] << ((i & 1) << 2);
    return unsafe ? null : hash;
}

/**
 * (S, B, G) → (S, P, Q) in place, for the six chroma terms. A chroma channel that is zero in every
 * pixel must come out as exact zeros, as it does in the reference, rather than as rounding noise.
 * Only an image whose chroma sums to exactly zero can be one, so the per-pixel check is almost never run.
 */
function toPQ(px: Uint32Array, n: number): void {
    for (let cy = 0; cy < 3; cy++)
        for (let cx = 0; cx < 3 - cy; cx++) {
            const i = cy * LF + cx, S = accS[i], B = accP[i], G = accQ[i];
            accP[i] = S - 3 * B;
            accQ[i] = S - B - 2 * G;
        }
    let noP = accP[0] === 0, noQ = accQ[0] === 0; // the DC terms are exact integers
    for (let i = 0; i < n && (noP || noQ); i++) {
        const p = px[i], R = p & 255, G = (p >> 8) & 255;
        if (p >>> 24 === 0) continue; // fully transparent: weight zero
        if (R + G !== 2 * ((p >> 16) & 255)) noP = false;
        if (R !== G) noQ = false;
    }
    if (noP) accP.fill(0);
    if (noQ) accQ.fill(0);
}

export function rgbaToThumbHash(w: number, h: number, rgba: Uint8Array | Uint8ClampedArray): Uint8Array {
    checkInput(w, h, rgba);
    const n = w * h, px = asPixels(rgba, n), m = max(w, h);
    const hasAlpha = !rowsOpaque(px, w, h);
    if (hasAlpha) {
        rowsAlpha(px, w, h);
        foldRows(h, 16);
        columns(accS, 0, h, 5, 5);
        columns(accA, 5, h, 5, 5);
        columns(accP, 10, h, 3, 3);
        columns(accQ, 13, h, 3, 3);
    } else {
        const nx = max(3, round((7 * w) / m)), ny = max(3, round((7 * h) / m));
        foldRows(h, 13);
        columns(accS, 0, h, nx, ny);
        // Chroma needs S at (2,0), (1,1), (0,2); a narrow luma triangle can lack them.
        if (nx + ny < 14) columns(accS, 0, h, 3, 3);
        columns(accP, 7, h, 3, 3);
        columns(accQ, 10, h, 3, 3);
    }
    toPQ(px, n);
    return finish(w, h, hasAlpha)!;
}

// ---------------------------------------------------------------- decoder

/** @internal Decoder coefficients in 0..255 units, AC terms already doubled: dL[cy*7+cx], dP/dQ[cy*3+cx], dA[cy*5+cx]. */
export const dL = new Float64Array(49), dP = new Float64Array(9), dQ = new Float64Array(9), dA = new Float64Array(25);

/**
 * @internal Unpacks a hash into dL/dP/dQ/dA and returns w | h << 8.
 * `bias` is added to the DC of L and A (the JS path rounds where the reference truncates).
 */
export function parse(hash: Uint8Array, bias: number): number {
    const h24 = hash[0] | (hash[1] << 8) | (hash[2] << 16), h16 = hash[3] | (hash[4] << 8);
    const hasAlpha = h24 >> 23, landscape = h16 >> 15, lim = hasAlpha ? 5 : 7;
    const rx = landscape ? lim : h16 & 7, ry = landscape ? h16 & 7 : lim;
    const lx = max(3, rx), ly = max(3, ry), ratio = rx / ry;
    let i = hasAlpha ? 12 : 10; // nibble index
    const kL = (((h24 >> 18) & 31) / 31) * 510, kP = (((h16 >> 3) & 63) / 63) * ((1.25 * 510) / 3), kQ = (((h16 >> 9) & 63) / 63) * ((1.25 * 510) / 2);
    dL.fill(0);
    for (let cy = 0; cy < ly; cy++)
        for (let cx = cy ? 0 : 1; cx * ly < lx * (ly - cy); cx++, i++) dL[cy * LF + cx] = (((hash[i >> 1] >> ((i & 1) << 2)) & 15) / 7.5 - 1) * kL;
    for (let cy = 0; cy < 3; cy++) for (let cx = cy ? 0 : 1; cx < 3 - cy; cx++, i++) dP[cy * 3 + cx] = (((hash[i >> 1] >> ((i & 1) << 2)) & 15) / 7.5 - 1) * kP;
    for (let cy = 0; cy < 3; cy++) for (let cx = cy ? 0 : 1; cx < 3 - cy; cx++, i++) dQ[cy * 3 + cx] = (((hash[i >> 1] >> ((i & 1) << 2)) & 15) / 7.5 - 1) * kQ;
    // r = l + p/3 + q/2,  g = l + p/3 - q/2,  b = l - 2p/3   (the 1/3 and 1/2 are folded into dP, dQ)
    dL[0] = ((h24 & 63) / 63) * 255 + bias;
    dP[0] = (((h24 >> 6) & 63) / 31.5 - 1) * 85;
    dQ[0] = (((h24 >> 12) & 63) / 31.5 - 1) * 127.5;
    dA.fill(0);
    dA[0] = 255 + bias;
    if (hasAlpha) {
        const kA = ((hash[5] >> 4) / 15) * 510;
        for (let cy = 0; cy < 5; cy++) for (let cx = cy ? 0 : 1; cx < 5 - cy; cx++, i++) dA[cy * 5 + cx] = (((hash[i >> 1] >> ((i & 1) << 2)) & 15) / 7.5 - 1) * kA;
        dA[0] = ((hash[5] & 15) / 15) * 255 + bias;
    }
    return round(ratio > 1 ? 32 : 32 * ratio) | (round(ratio > 1 ? 32 / ratio : 32) << 8);
}

/**
 * Decodes a hash to RGBA pixels, within ±1 per channel of the reference. Pass `into` (at least w·h·4 bytes, e.g. `imageData.data`) to reuse a
 * buffer: allocating the result costs about as much as computing it.
 */
export function thumbHashToRGBA(hash: Uint8Array): { w: number; h: number; rgba: Uint8Array };
export function thumbHashToRGBA<T extends Uint8Array | Uint8ClampedArray>(hash: Uint8Array, into: T): { w: number; h: number; rgba: T };
export function thumbHashToRGBA(hash: Uint8Array, into?: Uint8Array | Uint8ClampedArray): { w: number; h: number; rgba: Uint8Array | Uint8ClampedArray } {
    // Uint8ClampedArray rounds; the reference truncates. Bias the DC so that both agree.
    const d = parse(hash, -0.5 + 1e-9), w = d & 255, h = d >> 8, n = w * h * 4;
    const X = cosTable(w), Y = cosTable(h), hw = (w + 1) >> 1, hasAlpha = hash[2] >> 7;
    if (into) checkOutput(into, n);
    const out = into ? new Uint8ClampedArray(into.buffer, into.byteOffset, n) : new Uint8ClampedArray(n);
    for (let y = 0; y < h; y++) {
        const v = y * LF, f1 = Y[v + 1], f2 = Y[v + 2], f3 = Y[v + 3], f4 = Y[v + 4], f5 = Y[v + 5], f6 = Y[v + 6];
        const l0 = dL[0] + dL[7] * f1 + dL[14] * f2 + dL[21] * f3 + dL[28] * f4 + dL[35] * f5 + dL[42] * f6;
        const l1 = dL[1] + dL[8] * f1 + dL[15] * f2 + dL[22] * f3 + dL[29] * f4 + dL[36] * f5;
        const l2 = dL[2] + dL[9] * f1 + dL[16] * f2 + dL[23] * f3 + dL[30] * f4;
        const l3 = dL[3] + dL[10] * f1 + dL[17] * f2 + dL[24] * f3;
        const l4 = dL[4] + dL[11] * f1 + dL[18] * f2;
        const l5 = dL[5] + dL[12] * f1, l6 = dL[6];
        const p0 = dP[0] + dP[3] * f1 + dP[6] * f2, p1 = dP[1] + dP[4] * f1, p2 = dP[2];
        const q0 = dQ[0] + dQ[3] * f1 + dQ[6] * f2, q1 = dQ[1] + dQ[4] * f1, q2 = dQ[2];
        const r0 = l0 + p0 + q0, r1 = l1 + p1 + q1, r2 = l2 + p2 + q2;
        const g0 = l0 + p0 - q0, g1 = l1 + p1 - q1, g2 = l2 + p2 - q2;
        const b0 = l0 - 2 * p0, b1 = l1 - 2 * p1, b2 = l2 - 2 * p2;
        for (let x = 0, t = 0, i = y * w * 4, j = i + (w - 1) * 4; x < hw; x++, t += LF, i += 4, j -= 4) {
            const c1 = X[t + 1], c2 = X[t + 2];
            // Frequencies 3-6 exist only in luma, so they are shared by all three colours.
            const E = l4 * X[t + 4] + l6 * X[t + 6], O = l3 * X[t + 3] + l5 * X[t + 5];
            const rE = r0 + r2 * c2 + E, rO = r1 * c1 + O;
            const gE = g0 + g2 * c2 + E, gO = g1 * c1 + O;
            const bE = b0 + b2 * c2 + E, bO = b1 * c1 + O;
            out[i] = rE + rO; out[i + 1] = gE + gO; out[i + 2] = bE + bO; out[i + 3] = 255;
            out[j] = rE - rO; out[j + 1] = gE - gO; out[j + 2] = bE - bO; out[j + 3] = 255;
        }
        if (hasAlpha) {
            const a0 = dA[0] + dA[5] * f1 + dA[10] * f2 + dA[15] * f3 + dA[20] * f4, a1 = dA[1] + dA[6] * f1 + dA[11] * f2 + dA[16] * f3;
            const a2 = dA[2] + dA[7] * f1 + dA[12] * f2, a3 = dA[3] + dA[8] * f1, a4 = dA[4];
            for (let x = 0, t = 0, i = y * w * 4 + 3, j = i + (w - 1) * 4; x < hw; x++, t += LF, i += 4, j -= 4) {
                const E = a0 + a2 * X[t + 2] + a4 * X[t + 4], O = a1 * X[t + 1] + a3 * X[t + 3];
                out[i] = E + O;
                out[j] = E - O;
            }
        }
    }
    return { w, h, rgba: (into ?? new Uint8Array(out.buffer)) };
}
