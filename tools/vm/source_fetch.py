#!/usr/bin/env python3
# quellen genau eines gepinnten alpine-APKBUILD holen und deren checksummen prüfen.
# aufruf: python3 source_fetch.py APKBUILD ZIELVERZEICHNIS \
#           --origin NAME --commit 40HEX --expect-version VERSION
# APKBUILD wird wie von abuild als shell-metadaten gelesen; build/package-funktionen
# werden nicht aufgerufen. nur http(s) und lokale source-einträge werden akzeptiert.
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request


def apkbuild_variable(apkbuild, name):
    script = r'''
set -euo pipefail
CARCH=aarch64
CTARCH=aarch64
CTARGET=aarch64
CTARGET_ARCH=aarch64
CBUILD=aarch64
CBUILD_ARCH=aarch64
CHOST=aarch64
BOOTSTRAP=""
APORTS_BOOTSTRAP=""
CROSS_COMPILE=""
CBUILDROOT=""
CFLAGS=""
CXXFLAGS=""
CPPFLAGS=""
LDFLAGS=""
source=""
sha512sums=""
sha256sums=""
md5sums=""
startdir=$(cd "$(dirname "$1")" && pwd)
srcdir="$startdir/src"
pkgdir="$startdir/pkg"
pkgbasedir="$startdir"
options=""
install=""
subpackages=""
makedepends=""
makedepends_build=""
makedepends_host=""
checkdepends=""
depends=""
depends_dev=""
provides=""
replaces=""
backup=""
triggers=""
pkgusers=""
pkggroups=""
msg() { :; }
warning() { :; }
error() { printf 'APKBUILD: %s\n' "$*" >&2; exit 1; }
source "$1"
case "$2" in
    source) if [[ -n ${source-} ]]; then printf '%s\n' $source; fi ;;
    sha512sums) if [[ -n ${sha512sums-} ]]; then printf '%s\n' "${sha512sums}"; fi ;;
    sha256sums) if [[ -n ${sha256sums-} ]]; then printf '%s\n' "${sha256sums}"; fi ;;
    md5sums) if [[ -n ${md5sums-} ]]; then printf '%s\n' "${md5sums}"; fi ;;
    pkgver) printf '%s\n' "${pkgver-}" ;;
    pkgrel) printf '%s\n' "${pkgrel-}" ;;
    *) exit 2 ;;
esac
true
'''
    result = subprocess.run(
        ["bash", "-c", script, "apkbuild", str(apkbuild), name],
        text=True, capture_output=True,
    )
    if result.returncode:
        raise ValueError(f"{apkbuild}: cannot read {name}: {result.stderr.strip()}")
    return [line for line in result.stdout.splitlines() if line]


def digest(path, algorithm):
    h = hashlib.new(algorithm)
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def source_name(entry, url):
    if "::" in entry:
        name = entry.split("::", 1)[0]
    else:
        name = Path(urllib.parse.unquote(urllib.parse.urlsplit(url).path)).name
    if not name or name in (".", "..") or Path(name).name != name:
        raise ValueError(f"unsafe source filename: {entry}")
    return name


def local_source_name(entry):
    path = PurePosixPath(entry)
    if not entry or path.is_absolute() or ".." in path.parts or entry == ".":
        raise ValueError(f"unsafe local source path: {entry}")
    return str(path)


def fetch(url, target, algorithm, expected, distfiles_base=None, filename=None):
    candidates = [url]
    if distfiles_base:
        if filename is None:
            filename = urllib.parse.unquote(urllib.parse.urlsplit(url).path.rsplit("/", 1)[-1])
        if filename:
            fallback = f"{distfiles_base.rstrip('/')}/{urllib.parse.quote(filename, safe='')}"
            if fallback != url:
                candidates.append(fallback)
    for index, candidate in enumerate(candidates):
        temporary = target.with_name(target.name + ".part")
        request = urllib.request.Request(candidate, headers={"User-Agent": "llmchat-vm-source-fetch/1"})
        try:
            with urllib.request.urlopen(request, timeout=120) as response, open(temporary, "wb") as f:
                if response.status != 200:
                    raise ValueError(f"{candidate}: http {response.status}")
                shutil_copy(response, f)
            actual = digest(temporary, algorithm)
            if actual != expected.lower():
                raise ValueError(f"{candidate}: {algorithm} mismatch: got {actual}, expected {expected}")
            os.replace(temporary, target)
            return candidate
        except urllib.error.HTTPError as error:
            # Alpine's distfiles mirror retains snapshots whose upstream
            # ``current`` URL has moved on. The APKBUILD hash still decides.
            if error.code != 404 or index + 1 == len(candidates):
                raise
        except (urllib.error.URLError, TimeoutError):
            # An unreachable upstream must not make an otherwise pinned
            # source unreproducible; the fallback is verified identically.
            if index + 1 == len(candidates):
                raise
        except ValueError:
            # Bot walls (e.g. git.kernel.org) answer 200 with an empty or HTML
            # body. Wrong bytes never pass; the fallback is verified identically.
            if index + 1 == len(candidates):
                raise
        finally:
            temporary.unlink(missing_ok=True)
    raise AssertionError("source fetch had no candidate")


def shutil_copy(response, output):
    while True:
        block = response.read(1024 * 1024)
        if not block:
            return
        output.write(block)


def main(argv):
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("apkbuild")
    parser.add_argument("output_dir")
    parser.add_argument("--origin", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--expect-version", required=True)
    parser.add_argument("--distfiles-base",
                        help="Alpine distfiles base URL for checksummed HTTP/network fallbacks")
    parser.add_argument("--check-only", action="store_true",
                        help="metadaten und lokale quellen prüfen, nichts herunterladen")
    args = parser.parse_args(argv[1:])
    apkbuild = Path(args.apkbuild).resolve()
    out = Path(args.output_dir).resolve()
    try:
        if len(args.commit) != 40 or any(c not in "0123456789abcdef" for c in args.commit):
            raise ValueError("invalid aports commit")
        pkgver = apkbuild_variable(apkbuild, "pkgver")[0]
        pkgrel = apkbuild_variable(apkbuild, "pkgrel")[0]
        version = f"{pkgver}-r{pkgrel}"
        if version != args.expect_version:
            raise ValueError(f"APKBUILD version {version} != expected {args.expect_version}")
        entries = apkbuild_variable(apkbuild, "source")
        if not entries:
            for candidate in ("sha512", "sha256", "md5"):
                if apkbuild_variable(apkbuild, candidate + "sums"):
                    raise ValueError("checksums without sources")
            if args.check_only:
                print(f"{args.origin} {version}: meta-package, keine externen quellen")
                return 0
            out.mkdir(parents=True, exist_ok=True)
            receipt = {
                "complete": True, "origin": args.origin, "aports_commit": args.commit,
                "version": version, "apkbuild_sha256": digest(apkbuild, "sha256"), "sources": [],
            }
            temporary = out / "receipt.json.tmp"
            temporary.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            os.replace(temporary, out / "receipt.json")
            print(f"{args.origin} {version}: meta-package ohne externe quellen")
            return 0
        algorithm = None
        raw_sums = []
        for candidate in ("sha512", "sha256", "md5"):
            raw_sums = apkbuild_variable(apkbuild, candidate + "sums")
            if raw_sums:
                algorithm = candidate
                break
        if not algorithm:
            raise ValueError("APKBUILD has no supported checksums")
        length = {"sha512": 128, "sha256": 64, "md5": 32}[algorithm]

        def is_hash(value):
            return len(value) == length and all(c in "0123456789abcdefABCDEF" for c in value)

        sums, sum_names = [], []
        for line in raw_sums:
            tokens = line.split()
            if len(tokens) == 2 and is_hash(tokens[0]) and not is_hash(tokens[1]):
                sums.append(tokens[0])
                sum_names.append(tokens[1])
            else:
                for token in tokens:
                    sums.append(token)
                    sum_names.append(None)
        if len(sums) != len(entries):
            raise ValueError(f"source/checksum count mismatch ({len(entries)} sources, {len(sums)} sums)")
        if any(not is_hash(value) for value in sums):
            raise ValueError(f"invalid {algorithm} checksum list")

        if args.check_only:
            seen_names = set()
            for entry, expected, expected_name in zip(entries, sums, sum_names):
                url = entry.split("::", 1)[1] if "::" in entry else entry
                parsed = urllib.parse.urlsplit(url)
                if parsed.scheme in ("http", "https"):
                    name = source_name(entry, url)
                elif parsed.scheme:
                    raise ValueError(f"unsupported source scheme: {entry}")
                else:
                    name = local_source_name(entry)
                    local = apkbuild.parent / entry
                    try:
                        local.resolve().relative_to(apkbuild.parent.resolve())
                    except ValueError:
                        raise ValueError(f"local source escapes APKBUILD directory: {local}")
                    if not local.is_file() or digest(local, algorithm) != expected.lower():
                        raise ValueError(f"local source missing or checksum mismatch: {entry}")
                if expected_name and PurePosixPath(expected_name).name != PurePosixPath(name).name:
                    raise ValueError(f"{entry}: checksum filename {expected_name} != {name}")
                if name in seen_names:
                    raise ValueError(f"duplicate source filename: {name}")
                seen_names.add(name)
            print(f"{args.origin} {version}: {len(entries)} quellen-metadaten geprüft")
            return 0

        out.mkdir(parents=True, exist_ok=True)
        receipt_sources = []
        seen_names = set()
        for entry, expected, expected_name in zip(entries, sums, sum_names):
            expected = expected.lower()
            if "::" in entry:
                name, url = entry.split("::", 1)
            else:
                url = entry
                name = ""
            parsed = urllib.parse.urlsplit(url)
            if parsed.scheme in ("http", "https"):
                name = source_name(entry, url)
                target = out / name
                # Refresh remote files so the receipt always records the URL
                # whose bytes were actually verified, including on reruns.
                origin = fetch(url, target, algorithm, expected, args.distfiles_base, name)
            elif parsed.scheme:
                raise ValueError(f"unsupported source scheme: {entry}")
            else:
                name = local_source_name(entry)
                target = out / name
                local = apkbuild.parent / entry
                if not local.is_file():
                    raise ValueError(f"missing local source: {local}")
                try:
                    local.resolve().relative_to(apkbuild.parent.resolve())
                except ValueError:
                    raise ValueError(f"local source escapes APKBUILD directory: {local}")
                if not target.exists():
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(local.read_bytes())
                origin = f"local:{entry}"
            if expected_name and PurePosixPath(expected_name).name != PurePosixPath(name).name:
                raise ValueError(f"{entry}: checksum filename {expected_name} != {name}")
            if name in seen_names:
                raise ValueError(f"duplicate source filename: {name}")
            seen_names.add(name)
            actual = digest(target, algorithm)
            if actual != expected:
                raise ValueError(f"{entry}: {algorithm} mismatch: got {actual}, expected {expected}")
            receipt_sources.append({
                "entry": entry,
                "file": name,
                "origin": origin,
                "algorithm": algorithm,
                "expected": expected,
                "sha256": digest(target, "sha256"),
                "bytes": target.stat().st_size,
            })
        receipt = {
            "complete": True,
            "origin": args.origin,
            "aports_commit": args.commit,
            "version": version,
            "apkbuild_sha256": digest(apkbuild, "sha256"),
            "sources": receipt_sources,
        }
        temporary = out / "receipt.json.tmp"
        temporary.write_text(json.dumps(receipt, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        os.replace(temporary, out / "receipt.json")
        print(f"{args.origin} {version}: {len(entries)} quellen geprüft")
        return 0
    except (OSError, ValueError, IndexError) as e:
        print(f"source_fetch.py: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
