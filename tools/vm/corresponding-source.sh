#!/usr/bin/env bash
# vollständiges corresponding-source-paket aus den gepinnten inputs erzeugen.
# aufruf: tools/vm/corresponding-source.sh UNKERNEL_SRC PACKAGES.tsv TOOLS_DIR \
#           DOWNLOADS SOURCE_WORK_DIR ARCHIV.tar.gz MANIFEST.json
# benötigt bash, git, python3, tar und netz für git/upstream-quellen; alle dateien
# werden gegen commits bzw. die checksummen im jeweiligen APKBUILD geprüft.
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1

[[ $# -eq 7 ]] || {
    echo "usage: $0 UNKERNEL_SRC PACKAGES.tsv TOOLS_DIR DOWNLOADS SOURCE_WORK_DIR ARCHIV.tar.gz MANIFEST.json" >&2
    exit 2
}
unkernel_src=$(realpath -m "$1")
packages=$(realpath -m "$2")
tools=$(realpath -m "$3")
dl=$(realpath -m "$4")
out=$(realpath -m "$5")
archive=$(realpath -m "$6")
manifest_out=$(realpath -m "$7")
[[ $out != / && $out != "$tools" && $out != "$tools"/* && $archive != "$manifest_out" &&
   $archive != "$out"/* && $manifest_out != "$out"/* ]] || {
    echo 'refusing unsafe source output directory' >&2
    exit 2
}
# nur diese rezepte und dokumentationen gehören zum corresponding source. lokale
# caches, credentials und sonstige arbeitsdateien werden nicht pauschal mitkopiert.
source_files=(
    ASSETS.md
    LICENSE-MIT
    MIGRATION.md
    NETWORK.md
    README.md
    base-packages.tsv
    build.sh
    corresponding-source.sh
    image/build.sh
    image/llmchat-vm-file.c
    image/pins.sh
    image/rootfs/etc/inittab
    image/rootfs/usr/local/sbin/llmchat-vm-init
    inputs.env
    legal.py
    manifest.py
    migration.py
    packages.lock
    patches/read-ahead-test-sync.patch
    release_check.py
    smoke.mjs
    source_fetch.py
    test.py
    test.sh
)
for relative in "${source_files[@]}"; do
    source="$tools/$relative"
    [[ -f $source ]] || {
        echo "missing required source file: $relative" >&2
        exit 1
    }
    [[ ! -L $source && $(realpath -m "$source") == "$source" ]] || {
        echo "unsafe required source path: $relative" >&2
        exit 1
    }
done
# shellcheck source=inputs.env
. "$tools/inputs.env"
work="$out.work"
for directory in "$out" "$work"; do
    if [[ -d $directory ]] && find "$directory" -mindepth 1 -print -quit | grep -q .; then
        echo "source output is not empty: $directory" >&2
        exit 1
    fi
done
cleanup() { rm -rf "$work"; }
trap cleanup EXIT
rm -rf "$out" "$work"
mkdir -p "$out" "$work" "$(dirname "$archive")" "$(dirname "$manifest_out")"

# unveränderte quellarchive und die tatsächlich verwendeten build-rezepte.
mkdir -p "$out"/{unkernel,linux,zig,llvm,emscripten,alpine,virglrenderer,tools-vm}
cp "$dl/unkernel-$UNKERNEL_COMMIT.tar.gz" "$out/unkernel/"
cp "$dl/linux-$LINUX_VERSION.tar.xz" "$out/linux/"
cp "$dl/zig-$ZIG_VERSION-source.tar.xz" "$out/zig/"
cp "$dl/llvm-project-$LLVM_VERSION.src.tar.xz" "$out/llvm/"
cp "$dl/emscripten-$EMSCRIPTEN_VERSION-source.tar.gz" "$out/emscripten/"
cp "$dl/alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz" "$out/alpine/"
for relative in "${source_files[@]}"; do
    target="$out/tools-vm/$relative"
    mkdir -p "$(dirname "$target")"
    cp --preserve=mode -- "$tools/$relative" "$target"
done
cat > "$out/README.md" <<EOF
# corresponding source

unkernel: $UNKERNEL_COMMIT (tree $UNKERNEL_TREE), archive sha256 $UNKERNEL_ARCHIVE_SHA256.
linux: $LINUX_VERSION, commit $LINUX_COMMIT; unkernel's kernel/patches/linux steht im unkernel-archiv.
llvm: $LLVM_VERSION, commit $LLVM_COMMIT; unkernel's kernel/patches/llvm steht im unkernel-archiv.
zig: $ZIG_VERSION (auch für die statisch gelinkten guest-helper).
emscripten: $EMSCRIPTEN_VERSION; virglrenderer: $VIRGLRENDERER_COMMIT,
zusammen mit unkernel's gl/patches/virglrenderer im unkernel-archiv.
alpine: minirootfs $ALPINE_VERSION plus jede finale paketquelle aus packages.tsv.
tools-vm: die vollständigen build-, image-, migrations- und prüfrezepte.

Die aports-verzeichnisse stehen unter aports/, die davon heruntergeladenen und
gegen APKBUILD-checksummen geprüften upstream-quellen unter upstream/. Jedes
upstream/<origin>/receipt.json bindet version, aports-commit und alle datei-hashes.
source-manifest.json außerhalb dieses verzeichnisses listet alle archivdateien.
EOF

# virglrenderer exakt am upstream-commit; die unkernel-patches sind oben dabei.
git init -q "$work/virgl.git"
git -C "$work/virgl.git" remote add origin https://gitlab.freedesktop.org/virgl/virglrenderer.git
git -C "$work/virgl.git" fetch -q --depth=1 --filter=blob:none origin "$VIRGLRENDERER_COMMIT"
git -C "$work/virgl.git" archive "$VIRGLRENDERER_COMMIT" | tar -x -C "$out/virglrenderer"
rm -rf "$work/virgl.git"

# ein partieller aports-clone liefert genau die paketverzeichnisse der commits aus
# minirootfs/APKINDEX. kein checkout von master und keine bewegliche quelle.
git init -q "$work/aports.git"
git -C "$work/aports.git" remote add origin https://gitlab.alpinelinux.org/alpine/aports.git
declare -A seen=()
while IFS=$'\t' read -r name version origin commit license repo file sum extra; do
    [[ -z $name || $name == \#* ]] && continue
    [[ -z ${extra:-} && $commit =~ ^[0-9a-f]{40}$ ]] || {
        echo "invalid package row: $name" >&2
        exit 1
    }
    if [[ -n ${seen[$origin]+x} ]]; then
        [[ ${seen[$origin]} == "$commit $version" ]] || {
            echo "conflicting versions for origin $origin" >&2
            exit 1
        }
        continue
    fi
    seen[$origin]="$commit $version"
    case $repo in main|community) aports_repo=$repo ;; *) aports_repo=main ;; esac
    echo "source $origin $version @$commit"
    git -C "$work/aports.git" fetch -q --depth=1 --filter=blob:none origin "$commit"
    mkdir -p "$out/aports"
    git -C "$work/aports.git" archive "$commit" "$aports_repo/$origin" | tar -x -C "$out/aports"
    python3 "$tools/source_fetch.py" "$out/aports/$aports_repo/$origin/APKBUILD" \
        "$out/upstream/$origin" --origin "$origin" --commit "$commit" \
        --expect-version "$version" \
        --distfiles-base "https://distfiles.alpinelinux.org/distfiles/v${ALPINE_VERSION%.*}"
done < "$packages"
rm -rf "$work/aports.git"

# globale hashes entstehen erst nach allen erfolgreichen prüfungen; complete:true
# wird deshalb nie für einen abgebrochenen oder ungeprüften quellstand geschrieben.
python3 - "$out" "$manifest_out" "$unkernel_src" "$tools" <<'PY'
import hashlib, json, os, pathlib, sys
out, manifest_out, unkernel_src, tools = map(pathlib.Path, sys.argv[1:])

def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()

pin = {}
for line in (tools/'inputs.env').read_text().splitlines():
    if line and not line.startswith('#') and '=' in line:
        k, v = line.split('=', 1)
        pin[k] = v
receipts = []
for path in sorted(out.glob('upstream/*/receipt.json')):
    receipt = json.loads(path.read_text())
    if receipt.get('complete') is not True:
        raise SystemExit(f'incomplete receipt: {path}')
    receipts.append(receipt)
if not receipts:
    raise SystemExit('no package source receipts')
files, symlinks = [], []
for path in sorted(out.rglob('*')):
    rel = path.relative_to(out).as_posix()
    if path.is_symlink():
        symlinks.append({'file': rel, 'target': os.readlink(path)})
    elif path.is_file():
        files.append({'file': rel, 'bytes': path.stat().st_size, 'sha256': sha(path)})
manifest = {
    'complete': True,
    'unkernel': {
        'commit': pin['UNKERNEL_COMMIT'], 'tree': pin['UNKERNEL_TREE'],
        'archive_sha256': pin['UNKERNEL_ARCHIVE_SHA256'],
    },
    'linux': {'version': pin['LINUX_VERSION'], 'commit': pin['LINUX_COMMIT'],
              'archive_sha256': pin['LINUX_SOURCE_SHA256']},
    'packages': receipts,
    'files': files,
    'symlinks': symlinks,
}
temporary = manifest_out.with_name(manifest_out.name + '.tmp')
temporary.write_text(json.dumps(manifest, indent=2, sort_keys=True) + '\n')
os.replace(temporary, manifest_out)
print(f'{len(receipts)} packet-quellen, {len(files)} dateien')
PY

python3 "$tools/legal.py" source-archive "$out" "$SOURCE_DATE_EPOCH" "$archive"
printf '%s\n' "$archive" "$manifest_out"
