/** Compares every implementation in this repo with the official `thumbhash` package. */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as reference from "thumbhash";

// Normally injected by webpack's DefinePlugin; must be set before the modules load.
(globalThis as any).__PROFILE__ = false;

// Count calls into the WASM kernel; simd creates its instance on first use.
const kernelCalls: Record<string, number> = {};
const RealInstance = WebAssembly.Instance;
(WebAssembly as any).Instance = function (module: WebAssembly.Module) {
    const exports: Record<string, any> = { ...new RealInstance(module).exports };
    for (const name of ["scan", "opaque", "alpha", "decode"]) {
        const f = exports[name];
        exports[name] = (...args: number[]) => { kernelCalls[name]++; return f(...args); };
    }
    return { exports };
};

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
const sourceEntry = await import("../src/thumbhash-optimized");
const fast = await import("../src/thumbhash-fast");
const simd = await import("../src/thumbhash-simd");

for (const [name, impl] of [["optimized", new ThumbHashOptimized()], ["original", new ThumbHashOriginal()], ["fast", fast], ["simd", simd]] as const) {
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

test("simd: calls really reach the kernel", () => {
    // Without this, a broken kernel would go unnoticed: the module falls back to plain JS.
    for (const name of ["scan", "opaque", "alpha", "decode"]) kernelCalls[name] = 0;
    simd.thumbHashToRGBA(simd.rgbaToThumbHash(40, 30, image(40, 30, "opaque", false)));
    simd.rgbaToThumbHash(40, 30, image(40, 30, "noise", false));
    assert.deepEqual(kernelCalls, { scan: 2, opaque: 1, alpha: 1, decode: 1 });
});

test("simd: the embedded kernel was built from the current C source", () => {
    const source = readFileSync(new URL("../src/wasm/thumbhash-kernel.c", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    assert.equal(simd.KERNEL_SOURCE_SHA256, createHash("sha256").update(source).digest("hex"), "run `npm run build:kernel`");
});

test("simd: decodes flat colours within 1 of the plain JS path", () => {
    for (const color of [[121, 121, 85], [0, 0, 0], [255, 255, 255], [17, 200, 93]]) {
        const px = new Uint8Array(32 * 32 * 4).map((_, i) => (i % 4 === 3 ? 255 : color[i % 4]));
        const hash = fast.rgbaToThumbHash(32, 32, px), a = fast.thumbHashToRGBA(hash).rgba, b = simd.thumbHashToRGBA(hash).rgba;
        assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= 1), String(color));
    }
});

test("src/thumbhash-optimized (imported by other projects) is the fixed implementation", () => {
    assert.equal(sourceEntry.ThumbHashOptimized, ThumbHashOptimized);
});

for (const [name, impl] of [["optimized", new ThumbHashOptimized()], ["fast", fast], ["simd", simd]] as const)
    test(`${name}: a view that is too short is rejected, whatever lies behind it`, () => {
        for (const offset of [0, 1, 4]) {
            const buf = new Uint8Array(5000).fill(200);
            assert.throws(() => impl.rgbaToThumbHash(30, 30, buf.subarray(offset, offset + 30 * 30 * 4 - 1)), RangeError);
        }
    });

for (const [name, impl] of [["fast", fast], ["simd", simd]] as const)
    test(`${name}: an output view that is too short is rejected and nothing is written`, () => {
        const hash = impl.rgbaToThumbHash(32, 32, image(32, 32, "opaque", false)), buf = new Uint8Array(5000).fill(7);
        assert.throws(() => impl.thumbHashToRGBA(hash, buf.subarray(0, 100)), RangeError);
        assert.ok(buf.every((v) => v === 7));
        // Types: the array type follows `into`; it cannot be chosen without one.
        const plain: Uint8Array = impl.thumbHashToRGBA(hash).rgba;
        const clamped: Uint8ClampedArray = impl.thumbHashToRGBA(hash, new Uint8ClampedArray(4096)).rgba;
        assert.ok(plain instanceof Uint8Array && clamped instanceof Uint8ClampedArray);
        // @ts-expect-error no destination, so no subtype
        impl.thumbHashToRGBA<Buffer>(hash);
    });

test("fast and simd return the same hash, also for flat and mirrored images", () => {
    for (let k = 0; k < 1000; k++) {
        const w = 1 + ((k * 7) % 100), h = 1 + ((k * 13) % 100), px = new Uint8Array(w * h * 4);
        for (let y = 0, i = 0; y < h; y++)
            for (let x = 0; x < w; x++, i += 4) {
                const v = [200, Math.abs(2 * x - w + 1) * 2, (x & 1) * 255, (y * 255) / h][k % 4];
                px[i] = v;
                px[i + 1] = v >> (k & 1);
                px[i + 2] = v * 3;
                px[i + 3] = k % 3 ? 255 : x + y;
            }
        assert.deepEqual([...simd.rgbaToThumbHash(w, h, px)], [...fast.rgbaToThumbHash(w, h, px)], `${w}x${h} #${k}`);
    }
});

for (const [name, impl] of [["fast", fast], ["simd", simd]] as const)
    test(`${name}: unaligned input, size limit and output buffer reuse`, () => {
        const px = image(40, 30, "gradient", false), buf = new Uint8Array(px.length + 1);
        buf.set(px, 1);
        const hash = impl.rgbaToThumbHash(40, 30, buf.subarray(1));
        assert.deepEqual([...hash], [...reference.rgbaToThumbHash(40, 30, px)]);
        assert.throws(() => impl.rgbaToThumbHash(101, 10, new Uint8Array(101 * 10 * 4)));
        const expected = impl.thumbHashToRGBA(hash).rgba, into = new Uint8ClampedArray(expected.length + 4).fill(7);
        assert.equal(impl.thumbHashToRGBA(hash, into).rgba, into);
        assert.deepEqual([...into], [...expected, 7, 7, 7, 7]);
    });
