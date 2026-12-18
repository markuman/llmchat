#!/usr/bin/env bash
# syntax-, python- und native-transfer-helper-tests; erzeugt nichts im repository.
# aufruf: tools/vm/test.sh
set -euo pipefail

tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/llmchat-vm-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
fail() { echo "test.sh: $*" >&2; exit 1; }
expect_rc() {
    local want=$1 rc=0
    shift
    "$@" || rc=$?
    [[ $rc -eq $want ]] || fail "expected exit $want, got $rc: $*"
}

find "$tools" -type f -name '*.sh' -print0 | while IFS= read -r -d '' file; do
    bash -n "$file"
done
bash -n "$tools/image/rootfs/usr/local/sbin/llmchat-vm-init"
PYTHONPYCACHEPREFIX="$tmp/pycache" python3 -m py_compile \
    "$tools/migration.py" "$tools/manifest.py" "$tools/legal.py" \
    "$tools/source_fetch.py" "$tools/release_check.py" "$tools/test.py"
node --check "$tools/smoke.mjs"
python3 "$tools/test.py"

cc -std=c11 -Wall -Wextra -Werror -fsyntax-only "$tools/image/llmchat-vm-file.c"
workspace="$tmp/workspace"
mkdir -p "$workspace/nested"
binary="$tmp/llmchat-vm-file"
cc -std=c11 -O2 -Wall -Wextra -Werror \
    "-DWORKSPACE_ROOT=\"$workspace\"" \
    -DKW_VM_UID="$(id -u)" -DKW_VM_GID="$(id -g)" \
    -o "$binary" "$tools/image/llmchat-vm-file.c"
python3 - "$tmp" <<'PY'
from pathlib import Path
import sys
root = Path(sys.argv[1])
root.joinpath('first.bin').write_bytes(bytes(range(256)))
root.joinpath('second.bin').write_bytes(bytes([0, 255, 17, 0, 42, 99]))
root.joinpath('short.bin').write_bytes(bytes([0, 255]))
PY

expect_rc 1 "$binary" import missing/a.bin 0 256 < "$tmp/first.bin"
"$binary" import nested/a.bin 0 256 < "$tmp/first.bin"
"$binary" export nested/a.bin > "$tmp/export.bin"
cmp "$tmp/first.bin" "$tmp/export.bin"
[[ $(stat -c %u:%g:%a "$workspace/nested/a.bin") == "$(id -u):$(id -g):600" ]]
expect_rc 4 "$binary" import nested/a.bin 0 6 < "$tmp/second.bin"
"$binary" export nested/a.bin > "$tmp/export.bin"
cmp "$tmp/first.bin" "$tmp/export.bin"
"$binary" import nested/a.bin 1 6 < "$tmp/second.bin"
"$binary" export nested/a.bin > "$tmp/export.bin"
cmp "$tmp/second.bin" "$tmp/export.bin"
expect_rc 5 "$binary" import short.bin 0 4 < "$tmp/short.bin"
[[ ! -e $workspace/short.bin ]] || fail 'short import left a target'
expect_rc 5 "$binary" import nested/a.bin 1 4 < "$tmp/first.bin"
"$binary" export nested/a.bin > "$tmp/export.bin"
cmp "$tmp/second.bin" "$tmp/export.bin"
expect_rc 2 "$binary" import invalid-size.bin 0 52428801 < "$tmp/second.bin"
[[ ! -e $workspace/invalid-size.bin ]] || fail 'invalid expected size left a target'
python3 - "$workspace/nested/a.bin" > "$tmp/stat.expected" <<'PY'
import os
import sys
path = sys.argv[1]
mtime_ns = 1_700_000_000_123_456_789
os.utime(path, ns=(mtime_ns, mtime_ns))
st = os.stat(path, follow_symlinks=False)
print(st.st_size, st.st_mtime_ns // 1_000_000_000, st.st_mtime_ns % 1_000_000_000)
PY
"$binary" stat nested/a.bin > "$tmp/stat.actual"
cmp "$tmp/stat.expected" "$tmp/stat.actual"

ln -s /etc/passwd "$workspace/link"
ln -s /etc "$workspace/dirlink"
expect_rc 1 "$binary" export link > /dev/null
expect_rc 1 "$binary" stat link > /dev/null
expect_rc 1 "$binary" import link 1 256 < "$tmp/first.bin"
expect_rc 1 "$binary" import dirlink/pwn 1 256 < "$tmp/first.bin"
expect_rc 1 "$binary" stat dirlink/pwn > /dev/null
[[ ! -e /etc/pwn ]] || fail 'parent symlink was followed'
for path in ../escape /absolute 'a//b' ./a a/./b a/../b; do
    expect_rc 1 "$binary" export "$path" > /dev/null
    expect_rc 1 "$binary" stat "$path" > /dev/null
done
mkdir "$workspace/directory"
expect_rc 1 "$binary" export directory > /dev/null
expect_rc 1 "$binary" stat directory > /dev/null
expect_rc 1 "$binary" import directory 1 256 < "$tmp/first.bin"
mkfifo "$workspace/pipe"
expect_rc 1 "$binary" export pipe > /dev/null
expect_rc 1 "$binary" stat pipe > /dev/null

if head -c 52428801 /dev/zero | "$binary" import huge.bin 0 52428800; then
    fail '50 MiB + 1 import was accepted'
else
    rc=${PIPESTATUS[1]}
fi
[[ $rc -eq 3 ]] || fail "large import returned $rc instead of 3"
[[ ! -e $workspace/huge.bin ]] || fail 'large import left a target'
truncate -s 52428801 "$workspace/huge"
expect_rc 3 "$binary" export huge > /dev/null
expect_rc 3 "$binary" stat huge > /dev/null
rm "$workspace/huge"

mkfifo "$tmp/input"
"$binary" import abort.bin 0 2 < "$tmp/input" > "$tmp/abort.out" 2> "$tmp/abort.err" &
pid=$!
exec 3> "$tmp/input"
printf x >&3
sleep 0.2
kill -TERM "$pid"
rc=0
wait "$pid" || rc=$?
exec 3>&-
rm "$tmp/input"
[[ $rc -eq 143 ]] || fail "abort returned $rc instead of 143"
[[ ! -e $workspace/abort.bin ]] || fail 'abort left a target'
if find "$workspace" -name '.llmchat-vm-import-*' -print -quit | grep -q .; then
    fail 'temporary import file left behind'
fi
printf 'ok: syntax, python und native import/export/stat-tests\n'
