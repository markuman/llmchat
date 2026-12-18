#!/usr/bin/env python3
# Prüfe das tatsächliche llmchat-release-tarball inklusive frontend und VM-assets.
# Aufruf: python3 tools/vm/release_check.py build/llmchat-4.0.0.tar.gz llmchat 4.0.0
import fnmatch
import hashlib
import json
from pathlib import PurePosixPath
import re
import sys
import tarfile


# Same basename rules as .deployignore. Includes come first because rsync and
# this check both act on the first matching rule. Templates, documentation and
# public keys therefore remain deployable while real credentials fail closed.
SECRET_RULES = (
    (".env.example", False),
    (".env.sample", False),
    (".env.template", False),
    (".env.dist", False),
    ("id_rsa.pub", False),
    ("id_dsa.pub", False),
    ("id_ecdsa.pub", False),
    ("id_ed25519.pub", False),
    (".env", True),
    (".env.*", True),
    (".npmrc", True),
    (".netrc", True),
    (".htpasswd", True),
    (".pgpass", True),
    ("id_rsa", True),
    ("id_rsa.*", True),
    ("id_dsa", True),
    ("id_dsa.*", True),
    ("id_ecdsa", True),
    ("id_ecdsa.*", True),
    ("id_ed25519", True),
    ("id_ed25519.*", True),
    ("*.key", True),
    ("*.pem", True),
    ("*.p12", True),
    ("*.pfx", True),
    ("*credentials", True),
    ("*credentials.json", True),
    ("*credentials.yaml", True),
    ("*credentials.yml", True),
    ("*credentials.ini", True),
    ("*credentials.xml", True),
    ("*credentials.conf", True),
    ("*credentials.config", True),
    ("*secrets", True),
    ("*secrets.json", True),
    ("*secrets.yaml", True),
    ("*secrets.yml", True),
    ("*secret", True),
    ("*secret.json", True),
    ("*secret.yaml", True),
    ("*secret.yml", True),
    ("*service-account.json", True),
    ("*service_account.json", True),
)


def fail(message):
    raise ValueError(message)


def secret_name(name):
    for pattern, blocked in SECRET_RULES:
        if fnmatch.fnmatchcase(name, pattern):
            return blocked
    return False


def tools_vm_secret(name):
    prefix = "tools-vm/"
    if not name.startswith(prefix):
        return False
    relative = name.removeprefix(prefix)
    return any(secret_name(part) for part in PurePosixPath(relative).parts)


def safe_name(name):
    path = PurePosixPath(name)
    return (
        bool(name)
        and not path.is_absolute()
        and ".." not in path.parts
        and "." not in path.parts
        and "\\" not in name
        and path.as_posix() == name
    )


def valid_sdk_name(name):
    if not isinstance(name, str) or not safe_name(name):
        return False
    parts = PurePosixPath(name).parts
    return len(parts) >= 3 and parts[0] == "sdk" and re.fullmatch(r"[0-9a-f]{64}", parts[1]) is not None


def read_member(tar, members, name):
    member = members.get(name)
    if member is None or not member.isfile():
        fail(f"missing regular file in tarball: {name}")
    extracted = tar.extractfile(member)
    if extracted is None:
        fail(f"cannot read tarball member: {name}")
    return extracted


def check_nested_source_secrets(fileobj):
    with tarfile.open(fileobj=fileobj, mode="r|gz") as tar:
        for member in tar:
            name = member.name.removeprefix("./")
            if tools_vm_secret(name):
                fail(f"secret file in corresponding source: {name}")


def check_hash(tar, members, name, expected):
    if not isinstance(expected, dict) or not safe_name(expected.get("file", "")):
        fail(f"unsafe manifest asset: {name}")
    filename = expected["file"]
    member = members.get(filename)
    if member is None or not member.isfile():
        fail(f"manifest asset missing from tarball: {filename}")
    if type(expected.get("bytes")) is not int or expected["bytes"] < 0 or member.size != expected["bytes"]:
        fail(f"manifest asset size mismatch: {filename}")
    digest = hashlib.sha256()
    extracted = read_member(tar, members, filename)
    for block in iter(lambda: extracted.read(1024 * 1024), b""):
        digest.update(block)
    hexdigest = digest.hexdigest()
    if hexdigest != expected.get("sha256"):
        fail(f"manifest asset sha256 mismatch: {filename}")
    return hexdigest


def check_vm_asset(tar, members, prefix, item):
    if not isinstance(item, dict):
        fail("invalid asset entry in VM manifest")
    name = item.get("file", "")
    if not isinstance(name, str) or not safe_name(name):
        fail(f"unsafe manifest asset: {name}")
    filename = prefix + "assets/vm/" + name
    return check_hash(tar, members, filename, {**item, "file": filename})


def check_frontend(tar, members, prefix, app_id):
    main_name = f"js/{app_id}-main.mjs"
    css_name = f"css/{app_id}-style.css"
    main = read_member(tar, members, prefix + main_name).read().decode("utf-8")
    read_member(tar, members, prefix + css_name).close()

    referenced_names = set(re.findall(r"(?<![A-Za-z0-9_-])vmWorker-[A-Za-z0-9_-]+\.js", main))
    referenced_paths = set(re.findall(r"(?<![A-Za-z0-9_.-])((?:js|assets)/vmWorker-[A-Za-z0-9_-]+\.js)", main))
    if len(referenced_names) != 1:
        fail("main bundle must reference exactly one hashed VM worker")
    worker_name = next(iter(referenced_names))
    worker = f"js/{worker_name}"
    if referenced_paths != {worker}:
        fail("main bundle must reference its VM worker from js/")

    relative = {
        name.removeprefix(prefix): member
        for name, member in members.items()
        if name.startswith(prefix)
    }
    workers = {
        name for name, member in relative.items()
        if member.isfile()
        and (name.startswith("js/") or (name.startswith("assets/") and not name.startswith("assets/vm/")))
        and re.fullmatch(r"vmWorker(?:-[A-Za-z0-9_-]+)?\.js", PurePosixPath(name).name)
    }
    if workers != {worker}:
        fail(f"VM workers in tarball differ from main reference: {sorted(workers)}")

    main_files = {
        name for name, member in relative.items()
        if member.isfile() and re.fullmatch(rf"js/{re.escape(app_id)}-main(?:-[A-Za-z0-9_-]+)?\.mjs", name)
    }
    css_files = {
        name for name, member in relative.items()
        if member.isfile() and re.fullmatch(rf"css/{re.escape(app_id)}-style(?:-[A-Za-z0-9_-]+)?\.css", name)
    }
    if main_files != {main_name} or css_files != {css_name}:
        fail("stale or duplicate main bundle/css in tarball")


def main(argv):
    if len(argv) != 4:
        fail("usage: release_check.py TARBALL APP_ID VERSION")
    archive, app_id, version = argv[1:]
    prefix = app_id + "/"
    with tarfile.open(archive, "r:gz") as tar:
        members = {}
        for member in tar:
            name = member.name.removeprefix("./")
            if name.endswith("/"):
                if not member.isdir():
                    fail(f"regular file has a directory name: {member.name}")
                name = name.rstrip("/")
            if not name:
                fail("empty tarball path")
            if name in members:
                fail(f"duplicate tarball member: {name}")
            members[name] = member
            if name == app_id:
                if not member.isdir():
                    fail(f"top-level {app_id} must be a directory, not a regular file")
                continue
            if not name.startswith(prefix):
                fail(f"unsafe tarball path: {name}")
            relative = name.removeprefix(prefix)
            if not safe_name(relative):
                fail(f"unsafe tarball path: {name}")
            parts = PurePosixPath(relative).parts
            if any(part in {".git", ".github", ".worktrees", "node_modules", ".cache", "dist", "build"} for part in parts):
                fail(f"forbidden tarball path: {name}")
            if any(secret_name(part) for part in parts):
                fail(f"secret file in tarball: {name}")
            if relative == "vm.md" or relative.startswith("tools/vm/") or relative.startswith("src/"):
                fail(f"build input shipped in tarball: {name}")
            if relative.endswith(".map") or relative.endswith(".tgz"):
                fail(f"forbidden release artifact: {name}")
            if relative.startswith("assets/") and relative != "assets/vm" and not relative.startswith("assets/vm/"):
                fail(f"stale generated asset outside assets/vm: {name}")
            if member.issym() or member.islnk() or member.isdev():
                fail(f"links/devices are not allowed in release tarball: {name}")
            if not member.isfile() and not member.isdir():
                fail(f"unsupported tarball member: {name}")

        top_levels = {name.split("/", 1)[0] for name in members if name}
        if top_levels != {app_id}:
            fail(f"expected one top-level {app_id}, got {sorted(top_levels)}")
        for required in ("appinfo/info.xml", "LICENSE", "LICENSE-MIT", "THIRD-PARTY.md", "assets/vm/manifest.json"):
            read_member(tar, members, prefix + required).close()
        check_frontend(tar, members, prefix, app_id)
        info = read_member(tar, members, prefix + "appinfo/info.xml").read().decode("utf-8")
        match = re.search(r"<version>([^<]+)</version>", info)
        if not match or match.group(1) != version:
            fail("appinfo/info.xml version does not match release version")

        manifest = json.loads(read_member(tar, members, prefix + "assets/vm/manifest.json").read())
        if manifest.get("manifest_version") != 1 or manifest.get("disk_format") != "r4":
            fail("unsupported VM manifest in tarball")
        assets = [manifest.get("sdk_module"), manifest.get("kernel"), manifest.get("image"), manifest.get("data_disk_template")]
        for item in manifest.get("assets", []):
            if not isinstance(item, dict):
                fail("invalid asset entry in VM manifest")
            # The npm sdk tarball is a build input and is never deployed.
            if item.get("role") != "sdk":
                assets.append(item)
        for item in manifest.get("licenses", {}).get("files", []):
            assets.append(item)
        for item in assets:
            check_vm_asset(tar, members, prefix, item)

        sdk_files = manifest.get("sdk_files")
        if not isinstance(sdk_files, list) or not sdk_files:
            fail("VM manifest has no sdk_files")
        expected_sdk = set()
        sdk_hashes = {}
        for item in sdk_files:
            if not isinstance(item, dict):
                fail("invalid sdk file entry in VM manifest")
            name = item.get("file", "")
            if not valid_sdk_name(name) or name in expected_sdk:
                fail(f"unsafe or duplicate sdk file: {name}")
            expected_sdk.add(name)
            sdk_hashes[name] = check_vm_asset(tar, members, prefix, item)
        actual_sdk = {
            name.removeprefix(prefix + "assets/vm/")
            for name, member in members.items()
            if name.startswith(prefix + "assets/vm/sdk/") and member.isfile()
        }
        if actual_sdk != expected_sdk:
            fail("sdk files in tarball differ from sdk_files")

        versions = {PurePosixPath(name).parts[1] for name in expected_sdk}
        if len(versions) != 1:
            fail("sdk must contain exactly one content-hash directory")
        version_hash = next(iter(versions))
        module = manifest.get("sdk_module", {})
        module_name = module.get("file") if isinstance(module, dict) else None
        module_parts = PurePosixPath(module_name).parts if isinstance(module_name, str) else ()
        if len(module_parts) != 3 or module_parts[2] != "web.mjs" or module_name not in expected_sdk \
                or module_parts[1] != version_hash:
            fail("sdk_module is not the top-level web.mjs in sdk_files")

        tree_hash = hashlib.sha256()
        for name in sorted(expected_sdk):
            relative_name = "/".join(PurePosixPath(name).parts[2:])
            tree_hash.update(relative_name.encode("utf-8"))
            tree_hash.update(b"\0")
            tree_hash.update(bytes.fromhex(sdk_hashes[name]))
        if tree_hash.hexdigest() != version_hash:
            fail("sdk content hash does not match its directory")

        source_manifest = json.loads(read_member(tar, members, prefix + "assets/vm/corresponding-source-manifest.json").read())
        if source_manifest.get("complete") is not True:
            fail("corresponding source is incomplete")
        with read_member(tar, members, prefix + "assets/vm/corresponding-source.tar.gz") as source_archive:
            check_nested_source_secrets(source_archive)
    print(f"ok: {archive} ({len(members)} entries, frontend, VM hashes and release layout verified)")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except (ValueError, KeyError, TypeError, json.JSONDecodeError, tarfile.TarError) as error:
        print(f"release check failed: {error}", file=sys.stderr)
        raise SystemExit(1)
