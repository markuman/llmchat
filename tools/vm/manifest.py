#!/usr/bin/env python3
# reproduzierbares vm-manifest aus echten build-ausgaben erzeugen oder prüfen.
# build:  python3 tools/vm/manifest.py --source-dir SRC --tools-dir tools/vm \
#           --work-dir WORK --output-dir assets/vm [--previous ALT.json]
# prüfe:  python3 tools/vm/manifest.py --verify assets/vm/manifest.json
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile

sys.dont_write_bytecode = True

from migration import CLIENT_MIGRATIONS, client_migration, load_manifest, migration_for
from release_check import tools_vm_secret


# KW_ABI_VERSION of the pinned unkernel commit; never widen this implicitly.
SUPPORTED_KW_ABI = 7


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def read_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def inputs(path):
    result = {}
    for line in Path(path).read_text(encoding="utf-8").splitlines():
        match = re.match(r"^([A-Z0-9_]+)=(.*)$", line)
        if match:
            value = match.group(2)
            if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                value = value[1:-1]
            result[match.group(1)] = value
    return result


def file_asset(root, name):
    path = root / name
    if not path.is_file():
        raise ValueError(f"missing asset: {path}")
    return {
        "file": name,
        "bytes": path.stat().st_size,
        "sha256": sha256(path),
    }


def asset(role, root, name):
    return {"role": role, **file_asset(root, name)}


def copy_hashed(source, root, name):
    digest = sha256(source)
    target = root / name
    temporary = root / (name + ".tmp")
    shutil.copyfile(source, temporary)
    if sha256(temporary) != digest:
        temporary.unlink(missing_ok=True)
        raise ValueError(f"copy hash mismatch: {source}")
    os.replace(temporary, target)
    return digest


def safe_relative(name):
    path = Path(name)
    return bool(name) and not path.is_absolute() and ".." not in path.parts and name != "."


def valid_sdk_name(name):
    if not isinstance(name, str) or not safe_relative(name) or Path(name).as_posix() != name or "\\" in name:
        return False
    parts = Path(name).parts
    return len(parts) >= 3 and parts[0] == "sdk" and re.fullmatch(r"[0-9a-f]{64}", parts[1]) is not None


def sdk_tree(root):
    root = Path(root)
    if root.is_symlink() or not root.is_dir():
        raise ValueError(f"missing or unsafe sdk directory: {root}")
    files = {}
    for path in sorted(root.rglob("*")):
        name = path.relative_to(root).as_posix()
        if not safe_relative(name) or Path(name).as_posix() != name or "\\" in name:
            raise ValueError(f"unsafe sdk path: {name}")
        if path.is_symlink():
            raise ValueError(f"sdk symlink is not deployable: {name}")
        if path.is_file():
            files[name] = path
        elif not path.is_dir():
            raise ValueError(f"unsupported sdk entry: {name}")
    if not files:
        raise ValueError("sdk directory has no files")
    return files


def sdk_hash_files(files):
    # Paths and fixed-width content hashes make the tree hash unambiguous and
    # independent of mtimes, file order and the content-addressed parent name.
    digest = hashlib.sha256()
    for name, path in sorted(files.items()):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(bytes.fromhex(sha256(path)))
    return digest.hexdigest()


def sdk_content_hash(root):
    return sdk_hash_files(sdk_tree(root))


def sdk_file_names(root):
    sdk_root = root / "sdk"
    if sdk_root.is_symlink() or not sdk_root.is_dir():
        raise ValueError(f"missing or unsafe sdk directory: {sdk_root}")
    versions = list(sdk_root.iterdir())
    if len(versions) != 1 or versions[0].is_symlink() or not versions[0].is_dir() \
            or re.fullmatch(r"[0-9a-f]{64}", versions[0].name) is None:
        raise ValueError("sdk must contain exactly one content-hash directory")
    version = versions[0]
    files = sdk_tree(version)
    if sdk_hash_files(files) != version.name:
        raise ValueError(f"sdk content hash does not match directory: {version.name}")
    names = [f"sdk/{version.name}/{name}" for name in sorted(files)]
    if any(not valid_sdk_name(name) for name in names):
        raise ValueError("unsafe sdk path")
    return names


def sdk_module_name(names):
    modules = [name for name in names if len(Path(name).parts) == 3 and name.endswith("/web.mjs")]
    if len(modules) != 1:
        raise ValueError("sdk must contain exactly one top-level web.mjs")
    return modules[0]


def verify_source_archive(root, legal, source_manifest):
    expected_files = {item["file"]: item for item in source_manifest.get("files", [])}
    expected_links = {item["file"]: item["target"] for item in source_manifest.get("symlinks", [])}
    if not expected_files:
        raise ValueError("source manifest has no files")
    seen_files, seen_links = set(), set()
    archive = root / legal["corresponding_source"]
    with tarfile.open(archive, "r|gz") as tar:
        for member in tar:
            name = member.name.removeprefix("./")
            if not safe_relative(name):
                raise ValueError(f"unsafe path in corresponding source: {member.name}")
            if tools_vm_secret(name):
                raise ValueError(f"secret file in corresponding source: {name}")
            if member.isfile():
                if name in seen_files:
                    raise ValueError(f"duplicate source file: {name}")
                seen_files.add(name)
                item = expected_files.get(name)
                if item is None or member.size != item.get("bytes"):
                    raise ValueError(f"unexpected source file or size: {name}")
                h = hashlib.sha256()
                extracted = tar.extractfile(member)
                if extracted is None:
                    raise ValueError(f"cannot read source file: {name}")
                for block in iter(lambda: extracted.read(1024 * 1024), b""):
                    h.update(block)
                if h.hexdigest() != item.get("sha256"):
                    raise ValueError(f"source hash mismatch: {name}")
            elif member.issym():
                if name in seen_links:
                    raise ValueError(f"duplicate source symlink: {name}")
                seen_links.add(name)
                if expected_links.get(name) != member.linkname:
                    raise ValueError(f"source symlink mismatch: {name}")
    if seen_files != set(expected_files) or seen_links != set(expected_links):
        raise ValueError("corresponding source archive and source manifest differ")


def verify_sdk(root, manifest):
    actual_names = set(sdk_file_names(root))
    expected_module = sdk_module_name(actual_names)
    module = manifest.get("sdk_module")
    if not isinstance(module, dict) or module.get("file") != expected_module:
        raise ValueError(f"manifest: sdk_module must name {expected_module}")
    current_module = file_asset(root, expected_module)
    if (
        type(module.get("bytes")) is not int
        or module.get("bytes") != current_module["bytes"]
        or module.get("sha256") != current_module["sha256"]
    ):
        raise ValueError(f"manifest: size/hash mismatch for {expected_module}")

    listed = manifest.get("sdk_files")
    if not isinstance(listed, list) or not listed:
        raise ValueError("manifest: missing sdk_files")
    seen = set()
    listed_module = None
    for item in listed:
        if not isinstance(item, dict):
            raise ValueError("manifest: invalid sdk file entry")
        name = item.get("file")
        if not valid_sdk_name(name) or name in seen:
            raise ValueError(f"manifest: unsafe or duplicate sdk file {name}")
        seen.add(name)
        current = file_asset(root, name)
        if (
            type(item.get("bytes")) is not int
            or item.get("bytes") != current["bytes"]
            or item.get("sha256") != current["sha256"]
        ):
            raise ValueError(f"manifest: size/hash mismatch for {name}")
        if name == expected_module:
            listed_module = item
    if seen != actual_names:
        raise ValueError("manifest: sdk_files and sdk directory differ")
    if listed_module is None or any(module.get(key) != listed_module.get(key)
                                    for key in ("file", "bytes", "sha256")):
        raise ValueError("manifest: sdk_module and sdk_files differ")


def verify_migration(manifest):
    policy = manifest.get("migration_policy")
    initial = manifest.get("initial_r4", False)
    if type(initial) is not bool:
        raise ValueError("manifest: initial_r4 must be a boolean")
    if not isinstance(policy, dict) or not isinstance(policy.get("type"), str):
        raise ValueError("manifest: missing migration_policy")
    if type(policy.get("kernel_changed")) is not bool \
            or type(policy.get("invalidate_snapshots")) is not bool:
        raise ValueError("manifest: invalid migration snapshot policy")
    if "previous_diskformat" not in policy:
        if not initial or any(key.startswith("previous_") for key in policy) \
                or policy["type"] != "new-root-overlay" or policy["kernel_changed"] \
                or not policy["invalidate_snapshots"]:
            raise ValueError("manifest: initial migration requires explicit initial_r4 and new-root-overlay policy")
        expected = client_migration(policy, initial_r4=True)
    else:
        if initial:
            raise ValueError("manifest: initial_r4 cannot be combined with previous manifest history")
        for key in ("diskformat", "kw-distro", "kw-image"):
            for prefix in ("previous_", "new_"):
                value = policy.get(prefix + key)
                if not isinstance(value, str) or not value:
                    raise ValueError(f"manifest: missing migration_policy {prefix}{key}")
            if policy["new_" + key] != manifest[key]:
                raise ValueError(f"manifest: migration_policy new_{key} differs from manifest")
        old_kernel = policy.get("previous_kernel_sha256")
        new_kernel = policy.get("new_kernel_sha256")
        if not isinstance(old_kernel, str) or re.fullmatch(r"[0-9a-f]{64}", old_kernel) is None \
                or new_kernel != manifest["kernel"].get("sha256"):
            raise ValueError("manifest: invalid migration kernel history")
        previous = {key: policy["previous_" + key] for key in ("diskformat", "kw-distro", "kw-image")}
        previous["kernel"] = {"sha256": old_kernel}
        current = {key: manifest[key] for key in ("diskformat", "kw-distro", "kw-image")}
        current["kernel"] = {"sha256": new_kernel}
        expected_plan = migration_for(previous, current)
        for key in ("type", "kernel_changed", "invalidate_snapshots"):
            if policy.get(key) != expected_plan[key]:
                raise ValueError(f"manifest: migration_policy {key} is inconsistent")
        expected = client_migration(expected_plan)
    if manifest["migration"] != expected:
        raise ValueError("manifest: migration and migration_policy differ")


def verify_manifest(path):
    path = Path(path).resolve()
    root = path.parent
    manifest = read_json(path)
    for key in ("diskformat", "kw-distro", "kw-image", "migration"):
        if not isinstance(manifest.get(key), str) or not manifest[key]:
            raise ValueError(f"manifest: missing {key}")
    if manifest.get("abi") != SUPPORTED_KW_ABI:
        raise ValueError(f"manifest: unsupported abi {manifest.get('abi')!r}")
    if manifest.get("manifest_version") != 1 or manifest.get("disk_format") != manifest["diskformat"] \
            or manifest.get("abi_version") != manifest["abi"]:
        raise ValueError("manifest: inconsistent client compatibility fields")
    for key in ("sdk_version", "kernel_version", "base_version"):
        if not isinstance(manifest.get(key), str) or not manifest[key]:
            raise ValueError(f"manifest: missing {key}")
    if manifest["migration"] not in CLIENT_MIGRATIONS.values():
        raise ValueError("manifest: invalid client migration")
    sync = manifest.get("kernel", {}).get("sync_fix", {})
    for key in ("js", "wasm", "smoke"):
        if sync.get(key) is not True:
            raise ValueError(f"manifest: sync fix {key} is not proven")
    roles = {}
    for item in manifest.get("assets", []):
        role, name = item.get("role"), item.get("file")
        if not safe_relative(name) or role in roles:
            raise ValueError(f"manifest: unsafe or duplicate asset {role} {name}")
        roles[role] = item
        current = asset(role, root, name)
        if current["bytes"] != item.get("bytes") or current["sha256"] != item.get("sha256"):
            raise ValueError(f"manifest: size/hash mismatch for {name}")
    for role in ("sdk", "kernel", "image", "data-disk-template", "notices", "corresponding-source", "source-manifest"):
        if role not in roles:
            raise ValueError(f"manifest: missing asset role {role}")
    for key, role in (("kernel", "kernel"), ("image", "image"), ("data_disk_template", "data-disk-template")):
        direct = manifest.get(key, {})
        listed = roles[role]
        if direct.get("file") != listed.get("file") or direct.get("bytes") != listed.get("bytes") \
                or direct.get("sha256") != listed.get("sha256"):
            raise ValueError(f"manifest: {key} and asset list differ")
    verify_sdk(root, manifest)
    if manifest["image"].get("kw_distro") != manifest["kw-distro"] \
            or manifest["image"].get("kw_image") != manifest["kw-image"]:
        raise ValueError("manifest: image identities differ")
    verify_migration(manifest)
    legal = manifest.get("licenses", {})
    for item in legal.get("files", []):
        name = item.get("file", "")
        if not safe_relative(name):
            raise ValueError(f"manifest: unsafe license path {name}")
        current = asset("license", root, name)
        if current["bytes"] != item.get("bytes") or current["sha256"] != item.get("sha256"):
            raise ValueError(f"manifest: license hash mismatch for {name}")
    source_manifest = read_json(root / legal["source_manifest"])
    if source_manifest.get("complete") is not True:
        raise ValueError("manifest: corresponding source is incomplete")
    verify_source_archive(root, legal, source_manifest)
    return manifest


def build(args):
    source = Path(args.source_dir).resolve()
    tools = Path(args.tools_dir).resolve()
    work = Path(args.work_dir).resolve()
    out = Path(args.output_dir).resolve()
    if (out / "manifest.json").exists() and not args.previous:
        raise ValueError("manifest update requires --previous ALT.json (PREVIOUS_MANIFEST for build.sh)")
    if not args.previous and os.environ.get("VM_ALLOW_INITIAL_R4") != "1":
        raise ValueError("initial r4 build requires explicit VM_ALLOW_INITIAL_R4=1; updates require --previous")
    out.mkdir(parents=True, exist_ok=True)
    pin = inputs(tools / "inputs.env")
    package = read_json(source / "package.json")
    if package.get("version") != pin["UNKERNEL_VERSION"]:
        raise ValueError("package.json version does not match UNKERNEL_VERSION")
    distros = read_json(source / "vendor/build/distro/distros.json")
    entries = [d for d in distros.get("distros", []) if d.get("name") == pin["KW_DISTRO"]]
    if len(entries) != 1:
        raise ValueError("distros.json has no unique kwroot entry")
    entry = entries[0]
    image_source = source / "vendor/build/distro" / entry["file"]
    image_id = (source / "vendor/build/distro/kwroot.id").read_text().strip()
    if entry.get("image") != image_id or not image_id.startswith(pin["KW_IMAGE_PREFIX"] + "-"):
        raise ValueError("kw-image id mismatch")
    header = (source / "include/kw_emu.h").read_text(encoding="utf-8")
    match = re.search(r"^#define KW_ABI_VERSION (\d+)$", header, re.M)
    if not match or int(match.group(1)) != distros.get("abi"):
        raise ValueError("kw abi mismatch")
    abi = int(match.group(1))
    if abi != SUPPORTED_KW_ABI:
        raise ValueError(f"unsupported kw abi {abi}; expected {SUPPORTED_KW_ABI}")

    kernel_source = source / "dist/unkernel.wasm"
    kernel_hash = sha256(kernel_source)
    kernel_name = f"kernel-{kernel_hash}.wasm"
    if copy_hashed(kernel_source, out, kernel_name) != kernel_hash:
        raise ValueError("kernel copy failed")
    image_hash = sha256(image_source)
    if image_hash != entry.get("sha256") or image_source.stat().st_size != entry.get("size"):
        raise ValueError("image does not match distros.json")
    image_version = pin["KW_IMAGE_PREFIX"].removeprefix("kwroot-")
    image_name = f"alpine-{image_version}-{image_hash}.erofs"
    copy_hashed(image_source, out, image_name)
    template_source = source / "vendor/build/disk/kwdata.kwsparse.gz"
    template_hash = sha256(template_source)
    template_name = f"data-template-{template_hash}.kwsparse.gz"
    copy_hashed(template_source, out, template_name)
    sdk_name = f"unkernel-sdk-{pin['UNKERNEL_VERSION']}.tgz"
    kernel_asset = asset("kernel", out, kernel_name)
    image_asset = asset("image", out, image_name)
    template_asset = asset("data-disk-template", out, template_name)
    sdk_names = sdk_file_names(out)
    sdk_files = [file_asset(out, name) for name in sdk_names]
    module_name = sdk_module_name(sdk_names)
    sdk_module = next(item for item in sdk_files if item["file"] == module_name)

    smoke = read_json(work / "smoke-versions.json")
    host_tools = read_json(work / "host-tools.json")
    checks = smoke.get("checks", {})
    for name in ("real_tools", "workspace", "transfer", "no_network", "persistence", "smp", "large_memory"):
        if checks.get(name) is not True:
            raise ValueError(f"smoke check failed or missing: {name}")
    if smoke.get("smp_cpus") != 2 or smoke.get("memory_mib") != 4096:
        raise ValueError("smoke test did not prove 2 CPUs with 4096 MiB")
    identities = smoke.get("identities", {})
    if identities.get("kw_distro") != pin["KW_DISTRO"] or identities.get("kw_image") != image_id:
        raise ValueError("guest distro identity files do not match the build pins")
    if smoke.get("sync", {}).get("returned") is not True or smoke.get("sync", {}).get("reported") is not True:
        raise ValueError("smoke test did not prove the js+wasm sync fix")
    imports = set(smoke.get("wasm_imports", []))
    if not {"wasm_sync_begin", "wasm_sync_end"}.issubset(imports):
        raise ValueError("kernel wasm imports lack the sync fix")

    legal_root = out / "notices"
    legal_files = []
    for path in sorted(p for p in legal_root.rglob("*") if p.is_file()):
        name = path.relative_to(out).as_posix()
        legal_files.append({"file": name, "bytes": path.stat().st_size, "sha256": sha256(path)})
    if not legal_files:
        raise ValueError("no license/notices files")
    source_manifest_name = "corresponding-source-manifest.json"
    source_manifest = read_json(out / source_manifest_name)
    if source_manifest.get("complete") is not True:
        raise ValueError("corresponding source is incomplete")

    manifest = {
        "format": 1,
        "manifest_version": 1,
        "source_date_epoch": int(pin["SOURCE_DATE_EPOCH"]),
        "sdk_version": pin["UNKERNEL_VERSION"],
        "kernel_version": smoke["kernel"]["release"],
        "base_version": distros["base"],
        "abi_version": abi,
        "sdk": {
            "version": pin["UNKERNEL_VERSION"],
            "commit": pin["UNKERNEL_COMMIT"],
            "tree": pin["UNKERNEL_TREE"],
            "archive_sha256": pin["UNKERNEL_ARCHIVE_SHA256"],
        },
        "sdk_module": sdk_module,
        "sdk_files": sdk_files,
        "kernel": {
            **kernel_asset,
            "version": smoke["kernel"]["release"],
            "fingerprint": smoke["kernel"]["fingerprint"],
            "sync_fix": {"pr": 340, "js": True, "wasm": True, "smoke": True},
        },
        "base": {"id": distros["base"]},
        "abi": abi,
        "build_host": host_tools,
        "versions": {
            "alpine": pin["ALPINE_VERSION"],
            "zig": pin["ZIG_VERSION"],
            "node": pin["NODE_VERSION"],
            "pnpm": pin["PNPM_VERSION"],
            "llvm": pin["LLVM_VERSION"],
            "binaryen": pin["BINARYEN_VERSION"],
            "emscripten": pin["EMSCRIPTEN_VERSION"],
            "virglrenderer": pin["VIRGLRENDERER_VERSION"],
            "programs": smoke["commands"],
        },
        "kw-distro": pin["KW_DISTRO"],
        "kw-image": image_id,
        "diskformat": pin["DISK_FORMAT"],
        "disk_format": pin["DISK_FORMAT"],
        "image": {
            **image_asset,
            "version": image_version,
            "kw_distro": pin["KW_DISTRO"],
            "kw_image": image_id,
            "format": "erofs",
            "label": "kwroot",
            "arch": "aarch64",
            "read_only": True,
        },
        "data_disk_template": template_asset,
        "workspace": {"symlink": "/workspace", "target": "/data/workspace", "uid": 1000, "gid": 1000},
        "assets": [
            asset("sdk", out, sdk_name),
            kernel_asset,
            image_asset,
            template_asset,
            asset("notices", out, "notices/NOTICES.md"),
            asset("corresponding-source", out, "corresponding-source.tar.gz"),
            asset("source-manifest", out, source_manifest_name),
        ],
        "licenses": {
            "notices": "notices/NOTICES.md",
            "packages": "notices/packages.tsv",
            "corresponding_source": "corresponding-source.tar.gz",
            "source_manifest": source_manifest_name,
            "files": legal_files,
        },
    }
    previous = load_manifest(args.previous) if args.previous else None
    plan = migration_for(previous, manifest)
    initial_r4 = previous is None
    if initial_r4:
        manifest["initial_r4"] = True
    manifest["migration"] = client_migration(plan, initial_r4=initial_r4)
    manifest["migration_policy"] = plan
    temporary = out / "manifest.json.tmp"
    temporary.write_text(json.dumps(manifest, indent=2, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(temporary, out / "manifest.json")
    verify_manifest(out / "manifest.json")
    print(out / "manifest.json")


def main(argv):
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", metavar="MANIFEST")
    parser.add_argument("--sdk-hash", metavar="DIST_DIR", help="print the deterministic content hash of an sdk dist tree")
    parser.add_argument("--source-dir")
    parser.add_argument("--tools-dir")
    parser.add_argument("--work-dir")
    parser.add_argument("--output-dir")
    parser.add_argument("--previous")
    args = parser.parse_args(argv[1:])
    try:
        if args.sdk_hash:
            print(sdk_content_hash(args.sdk_hash))
            return 0
        if args.verify:
            verify_manifest(args.verify)
            print(f"ok: {args.verify}")
            return 0
        missing = [name for name in ("source_dir", "tools_dir", "work_dir", "output_dir") if not getattr(args, name)]
        if missing:
            parser.error("missing: " + ", ".join("--" + name.replace("_", "-") for name in missing))
        build(args)
        return 0
    except (OSError, ValueError, KeyError, json.JSONDecodeError) as e:
        print(f"manifest.py: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
