#!/usr/bin/env python3
# lizenztexte, paketnotices und deterministische corresponding-source-archive.
# notices: legal.py notices --tools-dir tools/vm --unkernel-src SRC \
#            --base-root BASE --image-root IMAGE --output-dir assets/vm/notices
# archiv:  legal.py source-archive QUELLVERZEICHNIS EPOCH ARCHIV.tar.gz
import gzip
import os
from pathlib import Path, PurePosixPath
import posixpath
import re
import shutil
import sys
import tarfile


def rows(path, fields):
    result = []
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) != fields:
            raise ValueError(f"{path}: expected {fields} fields, got {len(parts)}: {line}")
        result.append(parts)
    return result


def pin_values(path):
    result = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            result[key] = value
    return result


def copy_file(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)


def license_texts(root, label, out):
    root = root.resolve()
    patterns = (
        "usr/share/doc/*/copyright", "usr/share/doc/*/COPYING*",
        "usr/share/doc/*/LICENSE*", "usr/share/doc/*/license*",
        "usr/share/doc/*/NOTICE*", "usr/share/licenses/**/*",
        "kw/layer/usr/share/licenses/**/*",
    )
    found = set()
    for pattern in patterns:
        for path in root.glob(pattern):
            if not path.is_file() or path.is_symlink() or path.stat().st_size > 4 * 1024 * 1024:
                continue
            try:
                path.resolve().relative_to(root)
            except ValueError:
                continue
            found.add(path)
    for path in sorted(found):
        relative = path.relative_to(root)
        copy_file(path, out / "texts" / label / relative)


def notices(args):
    tools = Path(args.tools_dir).resolve()
    out = Path(args.output_dir).resolve()
    out.mkdir(parents=True, exist_ok=True)
    pin = pin_values(tools / "inputs.env")
    app_version = os.environ.get("LLMCHAT_VERSION", "4.0.0")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", app_version):
        raise ValueError(f"invalid LLMCHAT_VERSION: {app_version}")
    source_sidecar = f"llmchat-{app_version}-corresponding-source.tar.gz"
    manifest_sidecar = f"llmchat-{app_version}-corresponding-source-manifest.json"
    base = rows(tools / "base-packages.tsv", 5)
    added = rows(tools / "packages.lock", 8)
    merged = {parts[0]: parts for parts in base}
    for repo, name, version, filename, digest, origin, commit, license_name in added:
        merged[name] = [name, version, origin, commit, license_name, repo, filename, digest]
    packages = []
    for name in sorted(merged):
        parts = merged[name]
        if len(parts) == 5:
            parts = parts + ["minirootfs", "alpine-minirootfs-3.24.4-aarch64.tar.gz", pin["ALPINE_ARCHIVE_SHA256"]]
        packages.append(parts)
    for required in ("python3", "bash", "jq", "curl", "py3-pip", "py3-virtualenv", "nano"):
        if required not in merged:
            raise ValueError(f"required package missing: {required}")

    package_text = ["# name\tversion\torigin\taports-commit\tlizenz\trepo\tdatei\tsha256"]
    package_text += ["\t".join(parts) for parts in packages]
    (out / "packages.tsv").write_text("\n".join(package_text) + "\n", encoding="utf-8")
    for source, name in (
        (Path(args.unkernel_src) / "LICENSE", "unkernel-LICENSE"),
        (Path(args.unkernel_src) / "LICENSE-MIT", "unkernel-LICENSE-MIT"),
        (Path(args.unkernel_src) / "THIRD-PARTY.md", "unkernel-THIRD-PARTY.md"),
        (tools / "LICENSE-MIT", "llmchat-vm-LICENSE-MIT"),
    ):
        copy_file(source, out / name)
    license_texts(Path(args.base_root), "base-root", out)
    license_texts(Path(args.image_root), "image-root", out)

    lines = [
        "# llmchat vm: lizenz- und quellennachweise",
        "",
        f"unkernel sdk/kernel: `{pin['UNKERNEL_VERSION']}`, commit",
        f"`{pin['UNKERNEL_COMMIT']}` (tree `{pin['UNKERNEL_TREE']}`), einschließlich js- und wasm-sync-fix aus pr #340.",
        "unkernel steht unter GPL-2.0-only, das javascript-sdk unter MIT; linux und busybox haben eigene GPL-notices.",
        "die unveränderten texte stehen in `unkernel-LICENSE`, `unkernel-LICENSE-MIT` und `unkernel-THIRD-PARTY.md`.",
        "virglrenderer/emscripten und ihre notices sind in der upstream-`THIRD-PARTY.md` aufgeführt; vk/va sind in diesem rezept deaktiviert.",
        "",
        "`llmchat-vm-init`, `llmchat-vm-file.c` und die build-rezepte unter `tools/vm/` stehen unter MIT",
        "(Copyright 2026 llmchat contributors, siehe `llmchat-vm-LICENSE-MIT`). Statisch gelinkte runtime-bibliotheken",
        "behalten ihre eigenen lizenzen; die verwendeten quellstände sind im corresponding-source-archiv enthalten.",
        "",
        "## alpine-pakete",
        "",
        "die tabelle bildet den finalen paketstand: das gepinnte minirootfs plus die offline installierten pakete aus `packages.lock`.",
        "je paket steht der exakte aports-commit dabei. `master` oder ein beweglicher release-tag wird nicht als quelle verwendet.",
        "maschinenlesbar: `packages.tsv`; vollständige quellen und prüfsummen liegen als separate",
        f"release-assets `{source_sidecar}` und `{manifest_sidecar}` neben dem app-tarball.",
        "",
        "| paket | version | lizenz | origin | aports-commit |",
        "| --- | --- | --- | --- | --- |",
    ]
    for name, version, origin, commit, license_name, *_ in packages:
        lines.append(f"| {name} | {version} | {license_name} | {origin} | `{commit}` |")
    lines += [
        "",
        "## mitgelieferte lizenztexte",
        "",
        "Zusätzliche copyright-/license-/notice-dateien aus base- und image-root liegen unter `texts/`.",
        "Das manifest enthält für jede dieser dateien bytegröße und sha-256.",
        "",
    ]
    (out / "NOTICES.md").write_text("\n".join(lines), encoding="utf-8")
    print(f"{len(packages)} pakete, notices: {out / 'NOTICES.md'}")


def source_archive(args):
    root = Path(args.source_dir).resolve()
    epoch = int(args.epoch)
    output = Path(args.archive).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_name(output.name + ".tmp")
    paths = sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix())
    with open(temporary, "wb") as raw:
        with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
            with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
                for path in paths:
                    relative = path.relative_to(root)
                    arcname = relative.as_posix()
                    if not path.is_symlink() and not path.is_file() and not path.is_dir():
                        raise ValueError(f"unsupported source file type: {relative}")
                    if path.is_symlink():
                        target = PurePosixPath(os.readlink(path))
                        resolved = posixpath.normpath(posixpath.join(relative.parent.as_posix(), str(target)))
                        if target.is_absolute() or resolved == ".." or resolved.startswith("../"):
                            raise ValueError(f"unsafe source symlink: {relative} -> {target}")
                    info = tar.gettarinfo(str(path), arcname=arcname)
                    info.uid = info.gid = 0
                    info.uname = info.gname = ""
                    info.mtime = epoch
                    info.pax_headers = {}
                    if info.islnk() and path.is_file() and not path.is_symlink():
                        info.type = tarfile.REGTYPE
                        info.linkname = ""
                        info.size = path.stat().st_size
                    if info.isreg():
                        info.mode = 0o755 if info.mode & 0o111 else 0o644
                        with open(path, "rb") as f:
                            tar.addfile(info, f)
                    else:
                        info.mode = 0o777 if info.issym() else 0o755
                        tar.addfile(info)
    os.replace(temporary, output)
    print(output)


def main(argv):
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    notice = sub.add_parser("notices")
    notice.add_argument("--tools-dir", required=True)
    notice.add_argument("--unkernel-src", required=True)
    notice.add_argument("--base-root", required=True)
    notice.add_argument("--image-root", required=True)
    notice.add_argument("--output-dir", required=True)
    archive = sub.add_parser("source-archive")
    archive.add_argument("source_dir")
    archive.add_argument("epoch")
    archive.add_argument("archive")
    args = parser.parse_args(argv[1:])
    try:
        if args.command == "notices":
            notices(args)
        else:
            source_archive(args)
        return 0
    except (OSError, ValueError) as e:
        print(f"legal.py: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
