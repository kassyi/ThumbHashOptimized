/**
 * Compiles src/wasm/thumbhash-kernel.c and embeds it in src/thumbhash-simd.ts.
 * Only needed after editing the kernel. Requires clang and wasm-ld (LLVM).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "thumbhash-"));
try {
    const wasm = join(dir, "kernel.wasm");
    execFileSync(
        "clang",
        [
            "--target=wasm32", "-msimd128", "-mbulk-memory", "-Os", "-nostdlib",
            "-Wl,--no-entry", "-Wl,-z,stack-size=4096", "-Wl,--strip-all",
            "-o", wasm, "src/wasm/thumbhash-kernel.c",
        ],
        { stdio: "inherit" },
    );
    const target = "src/thumbhash-simd.ts";
    const bytes = readFileSync(wasm);
    const source = readFileSync(target, "utf8");
    const pattern = /const WASM = "[^"]*"/;
    if (!pattern.test(source)) throw new Error(`WASM constant not found in ${target}`);
    writeFileSync(target, source.replace(pattern, `const WASM = "${bytes.toString("base64")}"`));
    console.log(`Embedded ${bytes.length} bytes in ${target}`);
} finally {
    rmSync(dir, { recursive: true, force: true });
}
