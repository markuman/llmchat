#!/usr/bin/env node
// echter sdk/kernel/image-smoke-test; keine browser- oder netzwerkannahmen.
// aufruf: node tools/vm/smoke.mjs DIST_VERZEICHNIS IMAGE.erofs AUSGABE.json
// DIST_VERZEICHNIS enthält node.mjs und unkernel.wasm aus demselben build.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv.length !== 5) {
    console.error("usage: node smoke.mjs DIST_DIR IMAGE.erofs OUTPUT.json");
    process.exit(2);
}
const [sdkDir, imageFile, outputFile] = process.argv.slice(2);
rmSync(outputFile, { force: true });
const sdk = await import(pathToFileURL(path.resolve(sdkDir, "node.mjs")).href);
const module = await WebAssembly.compile(readFileSync(path.resolve(sdkDir, "unkernel.wasm")));
const wasmImports = WebAssembly.Module.imports(module)
    .filter(i => i.module === "unkernel")
    .map(i => i.name)
    .sort();
for (const name of ["wasm_sync_begin", "wasm_sync_end"]) {
    assert.ok(wasmImports.includes(name), `kernel wasm lacks ${name}`);
}
const template = sdk.bundledBoot(module).datadisk;
assert.ok(template, "kernel bundle has no data disk template");
const temporary = mkdtempSync(path.join(tmpdir(), "llmchat-vm-smoke-"));
const dataFile = path.join(temporary, "data.img");
await sdk.createImageFromKwsparse(dataFile, template);
let vm;
let running = false;
let smokeCpus = 1;
let smokeMemoryMiB = 512;

async function boot() {
    vm = await sdk.createKernel({
        // A precompiled UP module cannot gain SMP later. Let the SDK load the
        // bundle for the second boot so it applies the bundled SMP patch.
        kernel: smokeCpus > 1 ? path.resolve(sdkDir, "unkernel.wasm") : module,
        distro: path.resolve(imageFile),
        disks: [{ kind: "file", path: dataFile }],
        memoryMiB: smokeMemoryMiB,
        memoryFallbackMiB: [],
        cpus: smokeCpus,
        worker: false,
        jit: true,
        log: message => console.error(message),
    });
    running = true;
}

async function exec(file, args = [], options = {}) {
    const result = await vm.exec(file, args, { timeout: 120000, ...options });
    assert.equal(result.exitCode, 0, `${file} ${args.join(" ")}: exit ${result.exitCode}, ${result.stderr}`);
    return result;
}

async function poweroff() {
    vm.write("\npoweroff\n");
    const result = await vm.exited;
    running = false;
    assert.equal(result.code, 0, result.reason);
}

const checks = {};
const commands = {};
let sync;
let identities;
try {
    await boot();
    assert.equal(vm.distro?.label, "kwroot");
    for (const tool of ["python3", "bash", "jq", "curl", "pip3", "virtualenv", "nano"]) {
        const result = await exec(tool, ["--version"]);
        commands[tool] = result.stdout.trim().split("\n")[0];
    }
    await exec("python3", ["-m", "venv", "--help"]);
    await exec("virtualenv", ["/workspace/test-venv"]);
    await exec("/workspace/test-venv/bin/python", ["-m", "pip", "--version"]);
    assert.equal((await exec("sh", ["-c", "command -v curl"])).stdout.trim(), "/usr/bin/curl");
    assert.equal((await exec("sh", ["-c", "command -v bash"])).stdout.trim(), "/bin/bash");
    await exec("sh", ["-c", "test ! -e /usr/local/bin/curl && test ! -e /sys/class/net/eth0"]);
    checks.real_tools = true;
    checks.no_network = true;

    assert.equal((await exec("readlink", ["/workspace"])).stdout.trim(), "/data/workspace");
    assert.equal((await exec("stat", ["-c", "%u:%g", "/data/workspace"])).stdout.trim(), "1000:1000");
    await exec("sh", ["-c", "printf persistent > /workspace/user.txt && chmod 640 /workspace/user.txt && mkdir -p /workspace/nested"]);
    checks.workspace = true;

    const helper = "/usr/local/sbin/llmchat-vm-file";
    const first = Uint8Array.from({ length: 256 }, (_, i) => i);
    let result = await exec(helper, ["import", "nested/bin.dat", "0", String(first.length)], {
        input: first, encoding: "buffer", maxBuffer: 1024, user: "root",
    });
    assert.equal(result.stdout.length, 0);
    assert.equal((await exec("stat", ["-c", "%u:%g:%a", "/data/workspace/nested/bin.dat"])).stdout.trim(), "1000:1000:600");
    result = await vm.exec(helper, ["export", "nested/bin.dat"], {
        encoding: "buffer", maxBuffer: first.length + 1, user: "root",
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(Buffer.from(result.stdout).equals(Buffer.from(first)));
    result = await vm.exec(helper, ["import", "nested/bin.dat", "0", "1"], {
        input: new Uint8Array([9]), encoding: "buffer", maxBuffer: 1024, user: "root",
    });
    assert.equal(result.exitCode, 4, "overwrite:false must return 4");

    const second = Uint8Array.from([0, 255, 17, 0, 42, 99]);
    await exec(helper, ["import", "nested/bin.dat", "1", String(second.length)], {
        input: second, encoding: "buffer", maxBuffer: 1024, user: "root",
    });
    result = await vm.exec(helper, ["export", "nested/bin.dat"], {
        encoding: "buffer", maxBuffer: second.length + 1, user: "root",
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(Buffer.from(result.stdout).equals(Buffer.from(second)));

    await exec("ln", ["-s", "/etc/passwd", "/data/workspace/link"]);
    await exec("ln", ["-s", "/etc", "/data/workspace/dirlink"]);
    for (const args of [
        ["export", "link"],
        ["export", "../escape"],
        ["import", "dirlink/pwn", "1", "1"],
        ["import", "link", "1", "1"],
    ]) {
        result = await vm.exec(helper, args, {
            input: new Uint8Array([1]), encoding: "buffer", maxBuffer: 1024, user: "root",
        });
        assert.notEqual(result.exitCode, 0, `unsafe transfer accepted: ${args.join(" ")}`);
    }
    await exec("sh", ["-c", "test ! -e /etc/pwn"]);
    checks.transfer = true;

    await exec("sh", ["-c", "echo 360000 > /proc/sys/vm/dirty_expire_centisecs; " +
        "echo 360000 > /proc/sys/vm/dirty_writeback_centisecs; " +
        "mount -o remount,commit=600 /data && printf sync42 > /data/sync-proof"], { user: "root" });
    const returned = await vm.sync({ timeout: 10000 });
    const reported = vm instanceof sdk.KernelInstance && vm.kernel.syncs.flushedSeq > 0;
    assert.equal(returned, true, "sync() did not confirm guest writeback");
    assert.equal(reported, true, "wasm_sync_end was not reported to javascript");
    sync = { returned, reported, flushed_seq: vm.kernel.syncs.flushedSeq };

    identities = {
        kw_distro: (await exec("cat", ["/usr/lib/kw-distro"])).stdout.trim(),
        kw_image: (await exec("cat", ["/usr/lib/kw-image"])).stdout.trim(),
    };
    const kernel = {
        release: (await exec("uname", ["-r"])).stdout.trim(),
        fingerprint: (await exec("uname", ["-v"])).stdout.trim(),
    };
    await poweroff();

    await boot();
    assert.equal((await exec("cat", ["/workspace/user.txt"])).stdout, "persistent");
    assert.equal((await exec("stat", ["-c", "%a", "/workspace/user.txt"])).stdout.trim(), "640");
    assert.equal((await exec("cat", ["/data/sync-proof"])).stdout, "sync42");
    result = await vm.exec(helper, ["export", "nested/bin.dat"], {
        encoding: "buffer", maxBuffer: second.length + 1, user: "root",
    });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.ok(Buffer.from(result.stdout).equals(Buffer.from(second)));
    checks.persistence = true;
    await poweroff();

    smokeCpus = 2;
    smokeMemoryMiB = 4096;
    await boot();
    assert.equal(vm.stats().cpus, 2, "SMP kernel fell back to one CPU");
    assert.equal(vm.memoryMiB, 4096);
    assert.equal((await exec("nproc")).stdout.trim(), "2");
    checks.smp = true;
    checks.large_memory = true;
    await poweroff();

    const output = {
        commands,
        kernel,
        identities,
        wasm_imports: wasmImports,
        sync,
        smp_cpus: smokeCpus,
        memory_mib: smokeMemoryMiB,
        checks,
    };
    mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
    writeFileSync(outputFile, JSON.stringify(output, null, 2) + "\n");
    console.log(`ok: ${outputFile}`);
} finally {
    if (running && vm) {
        try { await vm.stop({ reason: "smoke cleanup" }); } catch {}
    }
    rmSync(temporary, { recursive: true, force: true });
}
