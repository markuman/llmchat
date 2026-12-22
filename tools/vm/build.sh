#!/usr/bin/env bash
# reproduzierbarer sdk+kernel+custom-image-build aus genau 6a1d57d (pr #340).
# start:   tools/vm/build.sh assets/vm
# clean:   VM_CLEAN=1 tools/vm/build.sh assets/vm
# config:  VM_WORK_DIR=/grosser/tmp-platz (standard: $TMPDIR/llmchat-vm-build),
#          PREVIOUS_MANIFEST=altes-manifest.json für updates, JOBS=n;
#          initial ohne previous ausdrücklich VM_ALLOW_INITIAL_R4=1.
# schnelcheck ohne große downloads: VM_SOURCE_CHECK_ONLY=1 tools/vm/build.sh OUT
# ausgaben entstehen nur in WORK und dem leeren OUTPUT; nichts wird committed.
set -euo pipefail

# Upstream wendet patches mit git am an. User-/system-config und besonders
# GIT_CONFIG_PARAMETERS dürfen den reproduzierbaren build nicht verändern.
unset GIT_CONFIG_PARAMETERS
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false

[[ $# -eq 1 ]] || { echo "usage: $0 OUTPUT_DIR" >&2; exit 2; }
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
project=$(cd "$tools/../.." && pwd)
out=$(realpath -m "$1")
work=$(realpath -m "${VM_WORK_DIR:-${TMPDIR:-/tmp}/llmchat-vm-build}")
[[ $out != / && $work != / && $out != "$work" && $out != "$work"/* && $work != "$out"/* ]] || {
    echo 'unsafe output/work directories' >&2
    exit 2
}
case "$out" in "$tools"|"$tools"/*) echo 'output must not be inside tools/vm' >&2; exit 2 ;; esac
case "$work" in "$tools"|"$tools"/*) echo 'work must not be inside tools/vm' >&2; exit 2 ;; esac
if [[ -d $out ]] && find "$out" -mindepth 1 -print -quit | grep -q .; then
    echo "output is not empty: $out" >&2
    exit 1
fi
previous=()
if [[ ${VM_SOURCE_CHECK_ONLY:-0} != 1 ]]; then
    if [[ -n ${PREVIOUS_MANIFEST:-} ]]; then
        previous_manifest=$(realpath -m "$PREVIOUS_MANIFEST")
        [[ -f $previous_manifest ]] || { echo "previous manifest not found: $previous_manifest" >&2; exit 1; }
        previous=(--previous "$previous_manifest")
    elif [[ -f $project/assets/vm/manifest.json ]]; then
        echo 'VM update requires PREVIOUS_MANIFEST pointing to the saved previous manifest' >&2
        exit 1
    elif [[ ${VM_ALLOW_INITIAL_R4:-0} != 1 ]]; then
        echo 'initial r4 build requires explicit VM_ALLOW_INITIAL_R4=1' >&2
        exit 1
    fi
fi
# shellcheck source=inputs.env
. "$tools/inputs.env"
if [[ -d $work ]] && find "$work" -mindepth 1 -print -quit | grep -q . &&
   [[ ! -f $work/.llmchat-vm-work ]]; then
    echo "work directory exists but has no llmchat marker: $work" >&2
    exit 1
fi
if [[ ${VM_CLEAN:-0} == 1 ]]; then
    rm -rf "$work"
fi
mkdir -p "$out" "$work"
: > "$work/.llmchat-vm-work"
mkdir -p "$work/home" "$work/xdg-cache" "$work/xdg-config" "$work/xdg-data" \
    "$work/xdg-state" "$work/zig-global-cache" "$work/pnpm-home" \
    "$work/pnpm-store" "$work/runtime" "$work/npm-cache"
chmod 700 "$work/runtime"
while IFS='=' read -r name _; do
    case "$name" in
        NPM_CONFIG_*|npm_config_*|PNPM_CONFIG_*|pnpm_config_*) unset "$name" ;;
    esac
done < <(env)
export HOME="$work/home" CURL_HOME="$work/home" PNPM_HOME="$work/pnpm-home"
export XDG_CACHE_HOME="$work/xdg-cache" XDG_CONFIG_HOME="$work/xdg-config"
export XDG_DATA_HOME="$work/xdg-data" XDG_STATE_HOME="$work/xdg-state"
export XDG_RUNTIME_DIR="$work/runtime" ZIG_GLOBAL_CACHE_DIR="$work/zig-global-cache"
export npm_config_cache="$work/npm-cache"
rm -rf "$work/src" "$work/toolchain" "$work/tree-check"
dl="$work/downloads"
src_root="$work/src"
src="$src_root/unkernel-$UNKERNEL_COMMIT"
tc="$work/toolchain"
mkdir -p "$dl" "$src_root" "$tc"

need() {
    local tool
    for tool in "$@"; do
        command -v "$tool" >/dev/null || { echo "missing host tool: $tool" >&2; exit 1; }
    done
}
need bash git curl python3 tar xz gzip bzip2 zstd sha256sum make gcc g++ \
    cmake ninja flex bison m4 perl patch meson pkg-config mke2fs debugfs e2fsck \
    realpath awk sed grep find sort xargs diff du stat truncate nproc

fetch() {
    local url=$1 file=$2 sum=$3
    [[ $url == https://* && $sum =~ ^[0-9a-f]{64}$ ]] || {
        echo "invalid pinned input: $url $sum" >&2
        exit 1
    }
    if [[ -f $file ]] && printf '%s  %s\n' "$sum" "$file" | sha256sum -c --status; then
        return 0
    fi
    rm -f "$file" "$file.part"
    mkdir -p "$(dirname "$file")"
    curl --proto '=https' --tlsv1.2 -fL --retry 3 --retry-all-errors -o "$file.part" "$url"
    if ! printf '%s  %s\n' "$sum" "$file.part" | sha256sum -c --status; then
        echo "sha256 mismatch: $url" >&2
        rm -f "$file.part"
        return 1
    fi
    mv "$file.part" "$file"
}

case $(uname -m) in
x86_64)
    zig_url=$ZIG_X86_64_URL; zig_sum=$ZIG_X86_64_SHA256; zig_file=zig-x86_64-linux-0.16.0.tar.xz
    node_url=$NODE_X64_URL; node_sum=$NODE_X64_SHA256; node_file=node-v24.20.0-linux-x64.tar.xz
    pnpm_url=$PNPM_X64_URL; pnpm_sum=$PNPM_X64_SHA256; pnpm_file=pnpm-linux-x64.tar.gz
    llvm_url=$LLVM_X64_URL; llvm_sum=$LLVM_X64_SHA256; llvm_file=LLVM-22.1.8-Linux-X64.tar.xz
    binaryen_url=$BINARYEN_X64_URL; binaryen_sum=$BINARYEN_X64_SHA256; binaryen_file=binaryen-version_133-x86_64-linux.tar.gz
    host_busybox_url=$BUSYBOX_HOST_X64_URL; host_busybox_sum=$BUSYBOX_HOST_X64_SHA256
    ;;
aarch64|arm64)
    zig_url=$ZIG_AARCH64_URL; zig_sum=$ZIG_AARCH64_SHA256; zig_file=zig-aarch64-linux-0.16.0.tar.xz
    node_url=$NODE_ARM64_URL; node_sum=$NODE_ARM64_SHA256; node_file=node-v24.20.0-linux-arm64.tar.xz
    pnpm_url=$PNPM_ARM64_URL; pnpm_sum=$PNPM_ARM64_SHA256; pnpm_file=pnpm-linux-arm64.tar.gz
    llvm_url=$LLVM_ARM64_URL; llvm_sum=$LLVM_ARM64_SHA256; llvm_file=LLVM-22.1.8-Linux-ARM64.tar.xz
    binaryen_url=$BINARYEN_ARM64_URL; binaryen_sum=$BINARYEN_ARM64_SHA256; binaryen_file=binaryen-version_133-aarch64-linux.tar.gz
    host_busybox_url=$BUSYBOX_HOST_ARM64_URL; host_busybox_sum=$BUSYBOX_HOST_ARM64_SHA256
    ;;
*) echo "unsupported build host: $(uname -m)" >&2; exit 1 ;;
esac

# build- und legal-inputs: jede datei wird vor der verwendung gegen inputs.env
# bzw. packages.lock geprüft. git-quellen pinnen zusätzlich ihre commits unten.
fetch "$UNKERNEL_ARCHIVE_URL" "$dl/unkernel-$UNKERNEL_COMMIT.tar.gz" "$UNKERNEL_ARCHIVE_SHA256"
# codeload-archiv sofort entpacken und den git-tree unabhängig nachrechnen, bevor
# die großen toolchain-downloads starten.
tar -xzf "$dl/unkernel-$UNKERNEL_COMMIT.tar.gz" -C "$src_root"
[[ -d $src ]] || { echo "source archive has wrong root: $src" >&2; exit 1; }
git init -q "$work/tree-check"
git --git-dir="$work/tree-check/.git" --work-tree="$src" add -f -A
tree=$(git --git-dir="$work/tree-check/.git" --work-tree="$src" write-tree)
[[ $tree == "$UNKERNEL_TREE" ]] || {
    echo "source tree mismatch: got $tree, expected $UNKERNEL_TREE" >&2
    exit 1
}
rm -rf "$work/tree-check"
# nur der versionierte test-sync-fix; der unveränderte upstream-tree wurde
# oben bereits nachgewiesen. produktcode und sdk-inhalte bleiben unverändert.
patch -d "$src" -p1 --no-backup-if-mismatch < "$tools/patches/read-ahead-test-sync.patch"
grep -q 'syncReports' "$src/js/core/kernel.ts"
grep -q 'wasm_sync_begin' "$src/js/core/kernel.ts"
grep -q 'wasm_sync_end' "$src/js/core/kernel.ts"
grep -q 'wasm_sync_begin' "$src/kernel/patches/linux/wasm-add-the-Wasm-WebAssembly-architecture.patch"
grep -q 'wasm_sync_end' "$src/kernel/patches/linux/wasm-add-the-Wasm-WebAssembly-architecture.patch"
grep -q 'ksys_sync' "$src/kernel/patches/linux/wasm-add-the-Wasm-WebAssembly-architecture.patch"
[[ ! -e $src/guest/distro/kwroot ]] || { echo 'kwroot already exists in upstream' >&2; exit 1; }
cp -a "$tools/image" "$src/guest/distro/kwroot"
cp "$tools/packages.lock" "$src/guest/distro/kwroot/packages.lock"
if [[ ${VM_SOURCE_CHECK_ONLY:-0} == 1 ]]; then
    printf 'ok: source archive, tree %s and js+wasm sync-fix sources\n' "$tree"
    exit 0
fi

fetch "$zig_url" "$dl/$zig_file" "$zig_sum"
fetch "$node_url" "$dl/$node_file" "$node_sum"
fetch "$pnpm_url" "$dl/$pnpm_file" "$pnpm_sum"
fetch "$llvm_url" "$dl/$llvm_file" "$llvm_sum"
fetch "$binaryen_url" "$dl/$binaryen_file" "$binaryen_sum"
fetch "$host_busybox_url" "$dl/busybox-host.apk" "$host_busybox_sum"
fetch "$BUSYBOX_STATIC_URL" "$dl/busybox-static-$BUSYBOX_STATIC_VERSION.apk" "$BUSYBOX_STATIC_SHA256"
fetch "$ALPINE_ARCHIVE_URL" "$dl/alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz" "$ALPINE_ARCHIVE_SHA256"
fetch "$EROFS_UTILS_URL" "$dl/erofs-utils-$EROFS_UTILS_VERSION.tar.gz" "$EROFS_UTILS_SHA256"
fetch "$LZ4_URL" "$dl/lz4-$LZ4_VERSION.tar.gz" "$LZ4_SHA256"
fetch "$ZSTD_URL" "$dl/zstd-$ZSTD_VERSION.tar.gz" "$ZSTD_SHA256"
fetch "$EMSCRIPTEN_URL" "$dl/emscripten-$EMSCRIPTEN_VERSION-linux.tar.xz" "$EMSCRIPTEN_SHA256"
fetch "$LINUX_SOURCE_URL" "$dl/linux-$LINUX_VERSION.tar.xz" "$LINUX_SOURCE_SHA256"
fetch "$ZIG_SOURCE_URL" "$dl/zig-$ZIG_VERSION-source.tar.xz" "$ZIG_SOURCE_SHA256"
fetch "$LLVM_SOURCE_URL" "$dl/llvm-project-$LLVM_VERSION.src.tar.xz" "$LLVM_SOURCE_SHA256"
fetch "$EMSCRIPTEN_SOURCE_URL" "$dl/emscripten-$EMSCRIPTEN_VERSION-source.tar.gz" "$EMSCRIPTEN_SOURCE_SHA256"
while IFS=$'\t' read -r repo name version file sum origin commit license extra; do
    [[ -z $repo || $repo == \#* ]] && continue
    fetch "https://dl-cdn.alpinelinux.org/alpine/v3.24/$repo/aarch64/$file" "$dl/kwroot-apks/$file" "$sum"
done < "$tools/packages.lock"

# gepinnte host-toolchain entpacken; bc kommt als applet aus statischem busybox,
# clang/lld kommen vollständig aus LLVM 22.1.8 statt vom wechselnden host.
mkdir -p "$tc"/{zig,node,llvm,pnpm,host-bin,host-apk}
tar -xJf "$dl/$zig_file" -C "$tc/zig" --strip-components=1
tar -xJf "$dl/$node_file" -C "$tc/node" --strip-components=1
tar -xJf "$dl/$llvm_file" -C "$tc/llvm" --strip-components=1
tar -xzf "$dl/$pnpm_file" -C "$tc/pnpm"
tar -xzf "$dl/busybox-host.apk" -C "$tc/host-apk" bin/busybox.static 2>/dev/null
install -m 755 "$tc/host-apk/bin/busybox.static" "$tc/host-bin/busybox"
ln -sf busybox "$tc/host-bin/bc"
export PATH="$tc/llvm/bin:$tc/node/bin:$tc/zig:$tc/pnpm:$tc/host-bin:$PATH"
export ZIG="$tc/zig/zig"
[[ $("$ZIG" version) == "$ZIG_VERSION" ]]
[[ $(node --version) == "v$NODE_VERSION" ]]
[[ $(pnpm --version) == "$PNPM_VERSION" ]]
[[ $(clang --version) == *"$LLVM_VERSION"* ]]
[[ $(ld.lld --version) == *"$LLVM_VERSION"* ]]
node -e 'if (typeof WebAssembly.Suspending !== "function") process.exit(1)'
# nur die versionsangabe wird im extrahierten build-baum gestempelt; der geprüfte
# tree oben bleibt der nachweis für den unveränderten upstream-stand.
npm --prefix "$src" pkg set version="$UNKERNEL_VERSION"

# upstream-downloads aus dem zentralen, bereits geprüften cache bereitstellen.
mkdir -p "$src/vendor/downloads/kwroot-apks"
cp "$dl/$binaryen_file" "$src/vendor/downloads/"
cp "$dl/busybox-static-$BUSYBOX_STATIC_VERSION.apk" "$src/vendor/downloads/"
cp "$dl/alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz" "$src/vendor/downloads/"
cp "$dl/erofs-utils-$EROFS_UTILS_VERSION.tar.gz" "$dl/lz4-$LZ4_VERSION.tar.gz" "$dl/zstd-$ZSTD_VERSION.tar.gz" "$src/vendor/downloads/"
cp "$dl/emscripten-$EMSCRIPTEN_VERSION-linux.tar.xz" "$src/vendor/downloads/"
cp "$dl"/kwroot-apks/*.apk "$src/vendor/downloads/kwroot-apks/"

export LC_ALL=C LANG=C TZ=UTC PYTHONHASHSEED=0 ZERO_AR_DATE=1 PYTHONDONTWRITEBYTECODE=1
export SOURCE_DATE_EPOCH KBUILD_BUILD_USER=unkernel KBUILD_BUILD_HOST=unkernel
export KW_RELEASE=1 KW_SMP=1 KW_VK=0 KW_VA=0 KWEMU_JIT=1
export KW_DISTRO_FORMATS=erofs KW_DISTRO_HINT=0
umask 022
cd "$src"
./setup.sh --check
python3 - "$work/host-tools.json" <<'PY'
import json, platform, subprocess, sys
commands = {
    'python3': ['python3', '--version'], 'git': ['git', '--version'],
    'curl': ['curl', '--version'], 'cmake': ['cmake', '--version'],
    'ninja': ['ninja', '--version'], 'make': ['make', '--version'],
    'gcc': ['gcc', '--version'], 'flex': ['flex', '--version'],
    'bison': ['bison', '--version'], 'm4': ['m4', '--version'],
    'perl': ['perl', '-e', 'print $^V'], 'meson': ['meson', '--version'],
    'pkg-config': ['pkg-config', '--version'], 'mke2fs': ['mke2fs', '-V'],
    'debugfs': ['debugfs', '-V'], 'e2fsck': ['e2fsck', '-V'],
}
versions = {}
for name, command in commands.items():
    result = subprocess.run(command, text=True, capture_output=True)
    if result.returncode:
        raise SystemExit(f'host tool failed: {command}: {result.stderr}')
    lines = (result.stdout + result.stderr).splitlines()
    versions[name] = lines[0] if lines else ''
with open(sys.argv[1], 'w') as f:
    json.dump({'arch': platform.machine(), 'tools': versions}, f, indent=2, sort_keys=True)
    f.write('\n')
PY

# UP- und SMP-kernel für die wählbaren 1/2 CPUs; weiterhin kein vk oder va.
kernel/build.sh toolchain
kernel/build.sh binaryen
zig build -Dkwemu-jit=true -Dcpu=baseline
kernel/build.sh kernel
kernel/build.sh smp
kernel/build.sh datadisk
kernel/build.sh base
pnpm install --frozen-lockfile --filter unkernel --store-dir "$work/pnpm-store"
node --test test/block.test.ts

# virgl wird vom obuild-config zwingend verlangt, auch wenn die app kein gl nutzt.
gl/wasm/build.sh
guest/build.sh distro kwroot
guest/build.sh index
rm -rf dist
pnpm build
pnpm typecheck
cmp dist/unkernel.wasm vendor/build/bundle/unkernel.wasm
cmp dist/virgl.wasm vendor/build/gl-wasm/virgl.wasm

node "$tools/smoke.mjs" "$src/dist" "$src/vendor/build/distro/kwroot.erofs" "$work/smoke-versions.json"
package_file=$(npm pack --ignore-scripts --pack-destination "$out" --silent | tail -1)
[[ $package_file == "unkernel-$UNKERNEL_VERSION.tgz" ]] || {
    echo "unexpected npm pack output: $package_file" >&2
    exit 1
}
mv "$out/$package_file" "$out/unkernel-sdk-$UNKERNEL_VERSION.tgz"
# das komplette dist unverändert unter seinem deterministischen content-hash
# ablegen: relative imports, chunks und new URL-assets bleiben dadurch relativ
# zum jeweiligen web.mjs auflösbar. das tgz ist nur build-metadatum.
sdk_hash=$(python3 "$tools/manifest.py" --sdk-hash "$src/dist")
[[ $sdk_hash =~ ^[0-9a-f]{64}$ ]]
mkdir -p "$out/sdk/$sdk_hash"
cp -a dist/. "$out/sdk/$sdk_hash/"
printf 'sdk content hash: %s\n' "$sdk_hash"

LLMCHAT_VERSION="$(sed -n 's:.*<version>\(.*\)</version>.*:\1:p' "$project/appinfo/info.xml")" \
    python3 "$tools/legal.py" notices --tools-dir "$tools" --unkernel-src "$src" \
    --base-root "$src/vendor/build/initramfs/base-root" \
    --image-root "$src/vendor/build/distro/kwroot-root" \
    --output-dir "$out/notices"
cp "$project/LICENSE-MIT" "$out/notices/llmchat-LICENSE-MIT"
cp "$project/THIRD-PARTY.md" "$out/notices/llmchat-THIRD-PARTY.md"
"$tools/corresponding-source.sh" "$src" "$out/notices/packages.tsv" "$tools" "$dl" \
    "$work/corresponding-source" "$out/corresponding-source.tar.gz" \
    "$out/corresponding-source-manifest.json"
python3 "$tools/manifest.py" --source-dir "$src" --tools-dir "$tools" \
    --work-dir "$work" --output-dir "$out" "${previous[@]}"
python3 "$tools/manifest.py" --verify "$out/manifest.json"
printf '\nbuild complete:\n'
find "$out" -maxdepth 1 -type f -print0 | sort -z | xargs -0 sha256sum
