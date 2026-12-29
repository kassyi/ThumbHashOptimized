/** Compares every implementation in this repo with the official `thumbhash` package. */
import test from "node:test";
import assert from "node:assert/strict";
import * as reference from "thumbhash";

// Normally injected by webpack's DefinePlugin; must be set before the modules load.
(globalThis as any).__PROFILE__ = false;

let seed = 1;
const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;

type Alpha = "opaque" | "noise" | "gradient";
function image(w: number, h: number, alpha: Alpha, smooth: boolean): Uint8Array {
    const d = new Uint8Array(w * h * 4);
    const s = Array.from({ length: 9 }, () => rnd() * 6);
    for (let y = 0, i = 0; y < h; y++)
        for (let x = 0; x < w; x++, i += 4) {
            for (let c = 0; c < 3; c++)
                d[i + c] = smooth
                    ? 120 + 90 * Math.sin(s[c] + (x / w) * s[c + 3] + (y / h) * s[c + 6]) + 30 * rnd()
                    : rnd() * 256;
            d[i + 3] = alpha === "opaque" ? 255 : alpha === "noise" ? rnd() * 256 : (200 * x) / w + (30 * y) / h + 20 * rnd();
        }
    return d;
}

// Includes odd sizes and narrow images (fewer than 3 frequencies on one axis).
// Flat or perfectly symmetric images are left out of the hash comparison: their coefficients
// are exactly zero, so the reference's own rounding noise decides the stored nibble.
const sizes = [[100, 100], [99, 99], [100, 75], [75, 100], [51, 90], [100, 25], [20, 100], [100, 10], [33, 32], [7, 9]];

const { ThumbHashOptimized } = await import("../src/generated/thumbhash-optimized");
const { ThumbHashOriginal } = await import("../src/thumbhash-original");

for (const [name, impl] of [["optimized", new ThumbHashOptimized()], ["original", new ThumbHashOriginal()]] as const) {
    for (const alpha of ["opaque", "noise", "gradient"] as const)
        test(`${name}: ${alpha} images match the reference`, () => {
            for (const [w, h] of sizes)
                for (let k = 0; k < 20; k++) {
                    const px = image(w, h, alpha, k % 2 === 0);
                    const expected = reference.rgbaToThumbHash(w, h, px);
                    assert.deepEqual([...impl.rgbaToThumbHash(w, h, px)], [...expected], `encode ${w}x${h}`);
                    const a = reference.thumbHashToRGBA(expected), b = impl.thumbHashToRGBA(expected);
                    assert.deepEqual([b.w, b.h], [a.w, a.h], `size ${w}x${h}`);
                    let diff = 0;
                    for (let i = 0; i < a.rgba.length; i++) diff = Math.max(diff, Math.abs(a.rgba[i] - b.rgba[i]));
                    assert.ok(diff <= 1, `decode ${w}x${h} differs by ${diff}`);
                }
        });
}

test("optimized: unaligned input works", () => {
    const px = image(40, 30, "opaque", false);
    const buf = new Uint8Array(px.length + 1);
    buf.set(px, 1);
    assert.deepEqual([...new ThumbHashOptimized().rgbaToThumbHash(40, 30, buf.subarray(1))], [...reference.rgbaToThumbHash(40, 30, px)]);
});

test("optimized: images over 100px are rejected", () => {
    assert.throws(() => new ThumbHashOptimized().rgbaToThumbHash(101, 10, new Uint8Array(101 * 10 * 4)));
});
