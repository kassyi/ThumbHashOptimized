/**
 * Compiles src/wasm/thumbhash-kernel.c and embeds it in src/thumbhash-simd.ts.
 * Only needed after editing the kernel. Requires clang and wasm-ld (LLVM).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kernelSource = "src/wasm/thumbhash-kernel.c";
const dir = mkdtempSync(join(tmpdir(), "thumbhash-"));
try {
    const wasm = join(dir, "kernel.wasm");
    execFileSync(
        "clang",
        [
            "--target=wasm32", "-msimd128", "-mbulk-memory", "-Os", "-nostdlib",
            "-Wl,--no-entry", "-Wl,-z,stack-size=4096", "-Wl,--strip-all",
            "-o", wasm, kernelSource,
        ],
        { stdio: "inherit" },
    );
    const target = "src/thumbhash-simd.ts";
    const bytes = readFileSync(wasm);
    const source = readFileSync(target, "utf8");
    // Line endings are normalised so that a CRLF checkout gives the same hash.
    const sha = createHash("sha256").update(readFileSync(kernelSource, "utf8").replace(/\r\n/g, "\n")).digest("hex");
    const set = (text: string, name: string, value: string) => {
        const pattern = new RegExp(`const ${name} = "[^"]*"`);
        if (!pattern.test(text)) throw new Error(`${name} constant not found in ${target}`);
        return text.replace(pattern, `const ${name} = "${value}"`);
    };
    writeFileSync(target, set(set(source, "WASM", bytes.toString("base64")), "KERNEL_SOURCE_SHA256", sha));
    console.log(`Embedded ${bytes.length} bytes in ${target}`);
} finally {
    rmSync(dir, { recursive: true, force: true });
}
