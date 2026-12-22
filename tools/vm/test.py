#!/usr/bin/env python3
# stdlib-tests für migration, legal, manifest, release-check und build-metadaten.
# aufruf: python3 tools/vm/test.py (tempdateien werden automatisch entfernt).
import contextlib
import functools
import gzip
import hashlib
import http.server
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
TOOLS = Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS))
import legal
import manifest
import migration
import release_check
import source_fetch


PROJECT = TOOLS.parent.parent
CORRESPONDING_SOURCE_FILES = (
    "ASSETS.md",
    "LICENSE-MIT",
    "MIGRATION.md",
    "NETWORK.md",
    "README.md",
    "base-packages.tsv",
    "build.sh",
    "corresponding-source.sh",
    "image/build.sh",
    "image/llmchat-vm-file.c",
    "image/pins.sh",
    "image/rootfs/etc/inittab",
    "image/rootfs/usr/local/sbin/llmchat-vm-init",
    "inputs.env",
    "legal.py",
    "manifest.py",
    "migration.py",
    "packages.lock",
    "patches/read-ahead-test-sync.patch",
    "release_check.py",
    "smoke.mjs",
    "source_fetch.py",
    "test.py",
    "test.sh",
)


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


SDK_CONTENT = {
    "web.mjs": (
        b'import "./_chunks/core.mjs";\n'
        b'export const asset = new URL("./asset.txt", import.meta.url);\n'
    ),
    "_chunks/core.mjs": b"export const chunk = true;\n",
    "asset.txt": b"sdk asset\n",
}


def content_hash(contents):
    digest = hashlib.sha256()
    for name, data in sorted(contents.items()):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(hashlib.sha256(data).digest())
    return digest.hexdigest()


def file_entry(name, data):
    return {"file": name, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def nested_source(contents):
    raw = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for name, data in sorted(contents.items()):
                info = tarfile.TarInfo(name)
                info.mtime = 0
                info.mode = 0o644
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    source_manifest = {
        "complete": True,
        "files": [file_entry(name, data) for name, data in sorted(contents.items())],
        "symlinks": [],
    }
    return raw.getvalue(), json.dumps(source_manifest).encode()


def sdk_fixture(root):
    version = content_hash(SDK_CONTENT)
    sdk = root / "sdk" / version
    for name, data in SDK_CONTENT.items():
        path = sdk / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    names = [f"sdk/{version}/{name}" for name in sorted(SDK_CONTENT)]
    return [manifest.file_asset(root, name) for name in names]


def sdk_module_asset(sdk_files):
    return next(item for item in sdk_files if item["file"].count("/") == 2 and item["file"].endswith("/web.mjs"))


def identity(distro="kwroot", image="kwroot-1", disk="r4", kernel="a"):
    return {
        "diskformat": disk,
        "kw-distro": distro,
        "kw-image": image,
        "kernel": {"sha256": kernel},
        "assets": [{"role": "kernel", "sha256": kernel}],
    }


class MigrationTests(unittest.TestCase):
    def test_update_classes(self):
        old = identity()
        compatible = migration.migration_for(old, identity(image="kwroot-2"))
        overlay = migration.migration_for(old, identity(distro="other"))
        kernel = migration.migration_for(old, identity(kernel="b"))
        unchanged = migration.migration_for(old, identity())
        initial = migration.migration_for(None, old)
        self.assertEqual(compatible["type"], "compatible-image-update")
        self.assertEqual(migration.client_migration(compatible), "compatible")
        self.assertEqual(overlay["type"], "new-root-overlay")
        self.assertEqual(migration.client_migration(overlay), "new-root-overlay")
        self.assertEqual(migration.migration_for(old, identity(disk="r5"))["type"], "manual-export-import-required")
        self.assertEqual(kernel["type"], "kernel-update")
        self.assertEqual(migration.client_migration(kernel), "kernel-update")
        self.assertTrue(kernel["invalidate_snapshots"])
        self.assertEqual(unchanged["type"], "none")
        self.assertEqual(migration.client_migration(unchanged), "none")
        self.assertFalse(unchanged["invalidate_snapshots"])
        self.assertEqual(initial["type"], "new-root-overlay")
        self.assertTrue(initial["invalidate_snapshots"])
        self.assertEqual(migration.client_migration(initial, initial_r4=True), "none")
        with self.assertRaisesRegex(ValueError, "previous manifest"):
            migration.client_migration(initial)
        with self.assertRaisesRegex(ValueError, "cannot map to migration none"):
            migration.client_migration({**unchanged, "kernel_changed": True, "invalidate_snapshots": True})


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        (self.source / "dir").mkdir(parents=True)
        (self.source / "file.txt").write_bytes(b"source\x00bytes\n")
        (self.source / "dir/data.bin").write_bytes(bytes(range(64)))
        os.link(self.source / "file.txt", self.source / "dir/hardlink")
        os.symlink("../file.txt", self.source / "dir/link")

    def tearDown(self):
        self.temp.cleanup()

    def make_archive(self, name="source.tar.gz"):
        archive = self.root / name
        subprocess.run([sys.executable, str(TOOLS / "legal.py"), "source-archive",
                        str(self.source), "1797201181", str(archive)], check=True)
        return archive

    def source_manifest(self, archive):
        files = []
        for path in sorted(self.source.rglob("*")):
            if path.is_file() and not path.is_symlink():
                files.append({"file": path.relative_to(self.source).as_posix(),
                              "bytes": path.stat().st_size, "sha256": sha(path)})
        value = {
            "complete": True,
            "files": files,
            "symlinks": [{"file": "dir/link", "target": "../file.txt"}],
        }
        path = self.root / "source-manifest.json"
        path.write_text(json.dumps(value))
        return value

    def test_deterministic_archive_and_internal_hashes(self):
        first = self.make_archive("first.tar.gz")
        second = self.make_archive("second.tar.gz")
        self.assertEqual(first.read_bytes(), second.read_bytes())
        source_manifest = self.source_manifest(first)
        manifest.verify_source_archive(self.root, {"corresponding_source": first.name}, source_manifest)
        source_manifest["files"][0]["sha256"] = "0" * 64
        with self.assertRaises(ValueError):
            manifest.verify_source_archive(self.root, {"corresponding_source": first.name}, source_manifest)

    def test_nested_tools_vm_secret_names_are_rejected(self):
        for index, name in enumerate((".npmrc", "keys/id_rsa", "config/.env")):
            with self.subTest(name=name):
                path = self.source / "tools-vm" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"synthetic fixture, not a credential\n")
                archive = self.make_archive(f"nested-secret-{index}.tar.gz")
                source_manifest = self.source_manifest(archive)
                with self.assertRaisesRegex(ValueError, "secret file in corresponding source"):
                    manifest.verify_source_archive(
                        self.root, {"corresponding_source": archive.name}, source_manifest
                    )
                path.unlink()

    def test_nested_tools_vm_secret_rule_exceptions_remain_valid(self):
        for name in (".env.example", "keys/id_rsa.pub"):
            path = self.source / "tools-vm" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"synthetic public/template fixture\n")
        archive = self.make_archive("nested-public.tar.gz")
        source_manifest = self.source_manifest(archive)
        manifest.verify_source_archive(self.root, {"corresponding_source": archive.name}, source_manifest)

    def test_full_manifest_verify(self):
        archive = self.make_archive()
        source_manifest = self.source_manifest(archive)
        out = self.root / "out"
        (out / "notices").mkdir(parents=True)
        for name in ("sdk.tgz", "kernel.wasm", "image.erofs", "data-template.kwsparse.gz",
                     "source.tar.gz", "source-manifest.json"):
            (out / name).write_bytes((name + "\n").encode())
        (out / "source.tar.gz").write_bytes(archive.read_bytes())
        (out / "source-manifest.json").write_text(json.dumps(source_manifest))
        (out / "notices/NOTICES.md").write_text("notices\n")
        (out / "notices/packages.tsv").write_text("packages\n")
        sdk_files = sdk_fixture(out)
        roles = [("sdk", "sdk.tgz"), ("kernel", "kernel.wasm"), ("image", "image.erofs"),
                 ("data-disk-template", "data-template.kwsparse.gz"),
                 ("notices", "notices/NOTICES.md"), ("corresponding-source", "source.tar.gz"),
                 ("source-manifest", "source-manifest.json")]
        assets = {role: manifest.asset(role, out, name) for role, name in roles}
        value = {
            "manifest_version": 1, "diskformat": "r4", "disk_format": "r4",
            "kw-distro": "kwroot", "kw-image": "kwroot-1",
            "migration": "none", "abi": 7, "abi_version": 7,
            "sdk_version": "sdk", "kernel_version": "kernel", "base_version": "base",
            "kernel": {**assets["kernel"], "sync_fix": {"js": True, "wasm": True, "smoke": True}},
            "image": {**assets["image"], "version": "1", "kw_distro": "kwroot", "kw_image": "kwroot-1"},
            "data_disk_template": assets["data-disk-template"],
            "sdk_module": sdk_module_asset(sdk_files),
            "sdk_files": sdk_files,
            "assets": list(assets.values()),
            "licenses": {
                "source_manifest": "source-manifest.json",
                "corresponding_source": "source.tar.gz",
                "files": [manifest.asset("license", out, "notices/NOTICES.md"),
                          manifest.asset("license", out, "notices/packages.tsv")],
            },
        }
        value["initial_r4"] = True
        value["migration_policy"] = migration.migration_for(
            None, identity(kernel=assets["kernel"]["sha256"]),
        )
        path = out / "manifest.json"
        path.write_text(json.dumps(value))
        manifest.verify_manifest(path)
        without_history = json.loads(json.dumps(value))
        del without_history["initial_r4"]
        path.write_text(json.dumps(without_history))
        with self.assertRaisesRegex(ValueError, "initial_r4"):
            manifest.verify_manifest(path)
        path.write_text(json.dumps(value))
        broken = json.loads(path.read_text())
        broken["abi"] = broken["abi_version"] = 6
        path.write_text(json.dumps(broken))
        with self.assertRaisesRegex(ValueError, "unsupported abi"):
            manifest.verify_manifest(path)
        path.write_text(json.dumps(value))
        broken = json.loads(path.read_text())
        broken["sdk_module"]["sha256"] = "0" * 64
        path.write_text(json.dumps(broken))
        with self.assertRaises(ValueError):
            manifest.verify_manifest(path)
        path.write_text(json.dumps(value))
        chunk_name = next(item["file"] for item in sdk_files if item["file"].endswith("/_chunks/core.mjs"))
        chunk = out / chunk_name
        chunk.write_text("tampered\n")
        with self.assertRaises(ValueError):
            manifest.verify_manifest(path)
        chunk.write_bytes(SDK_CONTENT["_chunks/core.mjs"])
        extra = (out / sdk_module_asset(sdk_files)["file"]).parent / "unlisted.mjs"
        extra.write_text("export const unlisted = true;\n")
        with self.assertRaises(ValueError):
            manifest.verify_manifest(path)
        extra.unlink()
        (out / "sdk.tgz").write_bytes(b"tampered")
        with self.assertRaises(ValueError):
            manifest.verify_manifest(path)

    def test_sdk_content_addressing(self):
        root = self.root / "addressing"
        first_root = root / "first"
        second_root = root / "second"
        first = sdk_fixture(first_root)
        second = sdk_fixture(second_root)
        self.assertEqual(first, second)
        module = sdk_module_asset(first)
        version = Path(module["file"]).parts[1]
        self.assertEqual(version, content_hash(SDK_CONTENT))
        self.assertEqual(manifest.sdk_content_hash(first_root / "sdk" / version), version)
        self.assertEqual(manifest.sdk_file_names(first_root), [item["file"] for item in first])
        result = subprocess.run(
            [sys.executable, str(TOOLS / "manifest.py"), "--sdk-hash", str(first_root / "sdk" / version)],
            check=True, text=True, capture_output=True,
        )
        self.assertEqual(result.stdout.strip(), version)
        changed = dict(SDK_CONTENT)
        changed["asset.txt"] = b"changed\n"
        self.assertNotEqual(content_hash(changed), version)

        old_root = root / "old"
        (old_root / "sdk").mkdir(parents=True)
        (old_root / "sdk/web.mjs").write_bytes(SDK_CONTENT["web.mjs"])
        with self.assertRaises(ValueError):
            manifest.sdk_file_names(old_root)
        stale = first_root / "sdk" / ("0" * 64)
        stale.mkdir()
        (stale / "web.mjs").write_bytes(SDK_CONTENT["web.mjs"])
        with self.assertRaises(ValueError):
            manifest.sdk_file_names(first_root)

    def test_manifest_generator(self):
        archive = self.make_archive()
        source_manifest = self.source_manifest(archive)
        root = self.root / "generator"
        source = root / "src"
        work = root / "work"
        out = root / "out"
        (source / "dist").mkdir(parents=True)
        (source / "include").mkdir()
        (source / "vendor/build/distro").mkdir(parents=True)
        (source / "vendor/build/disk").mkdir(parents=True)
        work.mkdir(parents=True)
        (out / "notices").mkdir(parents=True)
        pin = manifest.inputs(TOOLS / "inputs.env")
        (source / "package.json").write_text(json.dumps({"version": pin["UNKERNEL_VERSION"]}))
        (source / "include/kw_emu.h").write_text("#define KW_ABI_VERSION 7\n")
        (source / "dist/unkernel.wasm").write_bytes(b"kernel")
        image = b"image"
        image_hash = hashlib.sha256(image).hexdigest()
        image_id = "kwroot-3.24.4-llmchat.2-deadbeef"
        (source / "vendor/build/distro/kwroot.erofs").write_bytes(image)
        (source / "vendor/build/distro/kwroot.id").write_text(image_id + "\n")
        (source / "vendor/build/distro/distros.json").write_text(json.dumps({
            "abi": 7, "base": "base-test",
            "distros": [{"name": "kwroot", "file": "kwroot.erofs", "size": len(image),
                         "sha256": image_hash, "image": image_id}],
        }))
        (source / "vendor/build/disk/kwdata.kwsparse.gz").write_bytes(b"template")
        (work / "host-tools.json").write_text(json.dumps({"arch": "test", "tools": {}}))
        (work / "smoke-versions.json").write_text(json.dumps({
            "commands": {"python3": "Python 3", "bash": "bash 5", "jq": "jq 1", "curl": "curl 8"},
            "kernel": {"release": "7.3.8", "fingerprint": "fingerprint"},
            "identities": {"kw_distro": "kwroot", "kw_image": image_id},
            "wasm_imports": ["wasm_sync_begin", "wasm_sync_end"],
            "sync": {"returned": True, "reported": True},
            "smp_cpus": 2,
            "memory_mib": 4096,
            "checks": {"real_tools": True, "workspace": True, "transfer": True,
                       "no_network": True, "persistence": True, "smp": True, "large_memory": True},
        }))
        (out / f"unkernel-sdk-{pin['UNKERNEL_VERSION']}.tgz").write_bytes(b"sdk")
        (out / "notices/NOTICES.md").write_text("notices\n")
        (out / "notices/packages.tsv").write_text("packages\n")
        sdk_fixture(out)
        (out / "corresponding-source.tar.gz").write_bytes(archive.read_bytes())
        (out / "corresponding-source-manifest.json").write_text(json.dumps(source_manifest))
        command = [sys.executable, str(TOOLS / "manifest.py"), "--source-dir", str(source),
                   "--tools-dir", str(TOOLS), "--work-dir", str(work), "--output-dir", str(out)]
        env = dict(os.environ)
        env.pop("VM_ALLOW_INITIAL_R4", None)
        abi_command = command.copy()
        abi_command[abi_command.index("--output-dir") + 1] = str(root / "abi-out")
        distros_path = source / "vendor/build/distro/distros.json"
        distros_value = json.loads(distros_path.read_text())
        distros_value["abi"] = 6
        distros_path.write_text(json.dumps(distros_value))
        (source / "include/kw_emu.h").write_text("#define KW_ABI_VERSION 6\n")
        abi = subprocess.run(abi_command, env=dict(env, VM_ALLOW_INITIAL_R4="1"),
                             text=True, capture_output=True)
        self.assertNotEqual(abi.returncode, 0)
        self.assertIn("unsupported kw abi 6", abi.stderr)
        self.assertFalse((root / "abi-out/manifest.json").exists())
        distros_value["abi"] = 7
        distros_path.write_text(json.dumps(distros_value))
        (source / "include/kw_emu.h").write_text("#define KW_ABI_VERSION 7\n")
        denied = subprocess.run(command, env=env, text=True, capture_output=True)
        self.assertEqual(denied.returncode, 1)
        self.assertIn("VM_ALLOW_INITIAL_R4=1", denied.stderr)
        self.assertFalse((out / "manifest.json").exists())
        subprocess.run(command, check=True, env=dict(env, VM_ALLOW_INITIAL_R4="1"))
        value = json.loads((out / "manifest.json").read_text())
        self.assertEqual(value["manifest_version"], 1)
        self.assertEqual(value["disk_format"], "r4")
        module = sdk_module_asset(value["sdk_files"])
        module_parts = Path(module["file"]).parts
        self.assertEqual(len(module_parts), 3)
        self.assertEqual(len(module_parts[1]), 64)
        self.assertEqual(module_parts[2], "web.mjs")
        self.assertEqual(module_parts[1], content_hash(SDK_CONTENT))
        self.assertEqual(value["sdk_module"], module)
        self.assertEqual(set(value["sdk_module"]), {"file", "bytes", "sha256"})
        prefix = module["file"].removesuffix("web.mjs")
        self.assertEqual({item["file"] for item in value["sdk_files"]},
                         {prefix + "_chunks/core.mjs", prefix + "asset.txt", prefix + "web.mjs"})
        for item in value["sdk_files"]:
            self.assertEqual(item["bytes"], (out / item["file"]).stat().st_size)
            self.assertEqual(item["sha256"], sha(out / item["file"]))
        self.assertEqual(value["migration"], "none")
        self.assertIs(value["initial_r4"], True)
        self.assertEqual(value["migration_policy"]["type"], "new-root-overlay")
        self.assertTrue(value["migration_policy"]["invalidate_snapshots"])
        self.assertEqual(value["image"]["kw_distro"], "kwroot")
        self.assertTrue((out / value["data_disk_template"]["file"]).is_file())
        manifest.verify_manifest(out / "manifest.json")

        previous = root / "previous.json"
        previous.write_text(json.dumps(value))
        image = b"image-2"
        image_hash = hashlib.sha256(image).hexdigest()
        image_id = "kwroot-3.24.4-llmchat.2-cafebabe"
        smoke_path = work / "smoke-versions.json"
        smoke = json.loads(smoke_path.read_text())
        smoke["identities"]["kw_image"] = image_id
        smoke_path.write_text(json.dumps(smoke))
        (source / "vendor/build/distro/kwroot.erofs").write_bytes(image)
        (source / "vendor/build/distro/kwroot.id").write_text(image_id + "\n")
        distros_path = source / "vendor/build/distro/distros.json"
        distros = json.loads(distros_path.read_text())
        distros["distros"][0].update(size=len(image), sha256=image_hash, image=image_id)
        distros_path.write_text(json.dumps(distros))
        denied_update = subprocess.run(command, env=dict(env, VM_ALLOW_INITIAL_R4="1"),
                                       text=True, capture_output=True)
        self.assertEqual(denied_update.returncode, 1)
        self.assertIn("--previous", denied_update.stderr)
        self.assertEqual(json.loads((out / "manifest.json").read_text()), value)
        update_command = command + ["--previous", str(previous)]
        subprocess.run(update_command, check=True, env=env)
        updated = json.loads((out / "manifest.json").read_text())
        self.assertEqual(updated["migration"], "compatible")
        self.assertEqual(updated["migration_policy"]["type"], "compatible-image-update")
        self.assertNotIn("initial_r4", updated)

        previous.write_text(json.dumps(updated))
        (source / "dist/unkernel.wasm").write_bytes(b"kernel-2")
        subprocess.run(update_command, check=True, env=env)
        kernel_updated = json.loads((out / "manifest.json").read_text())
        self.assertEqual(kernel_updated["migration"], "kernel-update")
        self.assertEqual(kernel_updated["migration_policy"]["type"], "kernel-update")
        self.assertTrue(kernel_updated["migration_policy"]["kernel_changed"])
        self.assertTrue(kernel_updated["migration_policy"]["invalidate_snapshots"])

        previous.write_text(json.dumps(kernel_updated))
        subprocess.run(update_command, check=True, env=env)
        unchanged = json.loads((out / "manifest.json").read_text())
        self.assertEqual(unchanged["migration"], "none")
        self.assertEqual(unchanged["migration_policy"]["type"], "none")
        self.assertFalse(unchanged["migration_policy"]["invalidate_snapshots"])
        self.assertNotIn("initial_r4", unchanged)


class CorrespondingSourceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def tools_fixture(self):
        tools = self.root / "tools"
        for name in CORRESPONDING_SOURCE_FILES:
            source = TOOLS / name
            self.assertTrue(source.is_file(), name)
            target = tools / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
        return tools

    def run_source_script(self, tools):
        pin = manifest.inputs(tools / "inputs.env")
        downloads = self.root / "downloads"
        downloads.mkdir()
        for name in (
            f"unkernel-{pin['UNKERNEL_COMMIT']}.tar.gz",
            f"linux-{pin['LINUX_VERSION']}.tar.xz",
            f"zig-{pin['ZIG_VERSION']}-source.tar.xz",
            f"llvm-project-{pin['LLVM_VERSION']}.src.tar.xz",
            f"emscripten-{pin['EMSCRIPTEN_VERSION']}-source.tar.gz",
            f"alpine-minirootfs-{pin['ALPINE_VERSION']}-aarch64.tar.gz",
        ):
            (downloads / name).write_bytes(b"")
        packages = self.root / "packages.tsv"
        packages.write_text("")
        stub = self.root / "bin"
        stub.mkdir()
        git = stub / "git"
        git.write_text("#!/bin/sh\nexit 97\n")
        git.chmod(0o755)
        out = self.root / "out"
        env = dict(os.environ, PATH=str(stub) + os.pathsep + os.environ["PATH"])
        result = subprocess.run(
            ["bash", str(TOOLS / "corresponding-source.sh"), str(self.root / "unkernel"),
             str(packages), str(tools), str(downloads), str(out), str(self.root / "source.tar.gz"),
             str(self.root / "source-manifest.json")],
            text=True, capture_output=True, env=env,
        )
        return result, out

    def test_allowlist_excludes_local_files_and_preserves_required_files(self):
        tools = self.tools_fixture()
        excluded = (
            ".npmrc", ".env", ".env.production", "keys/id_rsa", "secrets/token",
            ".cache/junk", "__pycache__/test.pyc", "image/rootfs/etc/.npmrc",
        )
        for name in excluded:
            path = tools / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"synthetic local fixture\n")
        result, out = self.run_source_script(tools)
        self.assertEqual(result.returncode, 97, result.stdout + result.stderr)
        copied = out / "tools-vm"
        actual = sorted(path.relative_to(copied).as_posix() for path in copied.rglob("*") if path.is_file())
        self.assertEqual(actual, sorted(CORRESPONDING_SOURCE_FILES))
        for name in excluded:
            self.assertFalse((copied / name).exists(), name)
        self.assertEqual((copied / "build.sh").stat().st_mode & 0o111,
                         (tools / "build.sh").stat().st_mode & 0o111)

    def test_missing_required_file_aborts_before_build(self):
        tools = self.tools_fixture()
        missing = "image/rootfs/usr/local/sbin/llmchat-vm-init"
        (tools / missing).unlink()
        result, out = self.run_source_script(tools)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(f"missing required source file: {missing}", result.stderr)
        self.assertFalse(out.exists())


def release_fixture(source_contents=None):
    version = content_hash(SDK_CONTENT)
    worker = "vmWorker-a1B2_c3.js"
    files = {
        "appinfo/info.xml": b"<info><version>4.0.0</version></info>\n",
        "LICENSE": b"license\n",
        "LICENSE-MIT": b"license mit\n",
        "THIRD-PARTY.md": b"third party\n",
        "js/llmchat-main.mjs": (
            f'const url = window.OC.filePath("llmchat", "", "js/{worker}");\n'.encode()
        ),
        "css/llmchat-style.css": b"body{}\n",
        f"js/{worker}": b"export {}\n",
        ".env.example": b"TOKEN=\n",
        "keys/id_rsa.pub": b"public key\n",
        "lib/Service/CredentialsService.php": b"<?php\n",
        "docs/credentials.md": b"documentation, not credentials\n",
    }
    sdk_files = []
    for name, data in sorted(SDK_CONTENT.items()):
        relative = f"sdk/{version}/{name}"
        files[f"assets/vm/{relative}"] = data
        sdk_files.append(file_entry(relative, data))

    kernel_data = b"kernel\n"
    image_data = b"image\n"
    template_data = b"template\n"
    notices_data = b"notices\n"
    if source_contents is None:
        source_contents = {
            "tools-vm/build.sh": b"#!/bin/sh\n",
            "tools-vm/image/rootfs/etc/inittab": b"synthetic rootfs fixture\n",
        }
    source_data, source_manifest_data = nested_source(source_contents)
    kernel = file_entry("kernel.wasm", kernel_data)
    image = file_entry("image.erofs", image_data)
    template = file_entry("data-template.kwsparse.gz", template_data)
    notices = file_entry("notices/NOTICES.md", notices_data)
    source = file_entry("corresponding-source.tar.gz", source_data)
    source_manifest = file_entry("corresponding-source-manifest.json", source_manifest_data)
    for item, data in ((kernel, kernel_data), (image, image_data), (template, template_data),
                       (notices, notices_data)):
        files[f"assets/vm/{item['file']}"] = data
    sidecars = {
        "corresponding-source.tar.gz": source_data,
        "corresponding-source-manifest.json": source_manifest_data,
    }

    value = {
        "manifest_version": 1,
        "disk_format": "r4",
        "migration": "none",
        "sdk_module": sdk_module_asset(sdk_files),
        "sdk_files": sdk_files,
        "kernel": kernel,
        "image": image,
        "data_disk_template": template,
        "assets": [
            {"role": "sdk", **file_entry("unkernel-sdk-test.tgz", b"build input only")},
            {"role": "kernel", **kernel},
            {"role": "image", **image},
            {"role": "data-disk-template", **template},
            {"role": "notices", **notices},
            {"role": "corresponding-source", **source},
            {"role": "source-manifest", **source_manifest},
        ],
        "licenses": {
            "files": [notices],
            "corresponding_source": source["file"],
            "source_manifest": source_manifest["file"],
        },
    }
    files["assets/vm/manifest.json"] = json.dumps(value).encode()
    return files, sidecars


def release_files(source_contents=None):
    return release_fixture(source_contents)[0]


def write_release_archive(path, files, root="dir"):
    with tarfile.open(path, "w:gz") as tar:
        if root is not None:
            info = tarfile.TarInfo("llmchat")
            info.mtime = 0
            if root == "dir":
                info.type = tarfile.DIRTYPE
                info.mode = 0o755
                tar.addfile(info)
            else:
                info.mode = 0o644
                info.size = 0
                tar.addfile(info, io.BytesIO(b""))
        for name, data in sorted(files.items()):
            info = tarfile.TarInfo(f"llmchat/{name}")
            info.mtime = 0
            info.mode = 0o644
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))


class ReleaseCheckTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.archive = self.root / "release.tar.gz"

    def tearDown(self):
        self.temp.cleanup()

    def run_check(self, files, root="dir", sidecars=None):
        write_release_archive(self.archive, files, root)
        argv = ["release_check.py", str(self.archive), "llmchat", "4.0.0"]
        if sidecars is None:
            sidecars = release_fixture()[1]
        for name in ("corresponding-source.tar.gz", "corresponding-source-manifest.json"):
            path = self.root / f"llmchat-4.0.0-{name}"
            path.write_bytes(sidecars[name])
            argv.append(str(path))
        with contextlib.redirect_stdout(io.StringIO()):
            release_check.main(argv)

    def assert_invalid(self, files, match, root="dir", sidecars=None):
        with self.assertRaises(ValueError) as caught:
            self.run_check(files, root, sidecars)
        self.assertRegex(str(caught.exception), match)

    def test_positive_archive_with_top_level_directory(self):
        files, sidecars = release_fixture()
        self.run_check(files, sidecars=sidecars)
        # Archives without an explicit directory entry remain valid too.
        self.run_check(files, root=None, sidecars=sidecars)

    def test_sidecar_arguments_are_mandatory(self):
        with self.assertRaisesRegex(ValueError, "usage:"):
            release_check.main(["release_check.py", str(self.archive), "llmchat", "4.0.0"])

    def test_top_level_regular_file_is_rejected(self):
        self.assert_invalid(release_files(), "must be a directory", root="file")

    def test_nested_corresponding_source_secrets_are_rejected(self):
        for name in ("tools-vm/.npmrc", "tools-vm/keys/id_rsa", "tools-vm/config/.env"):
            with self.subTest(name=name):
                files, sidecars = release_fixture({
                    "tools-vm/build.sh": b"#!/bin/sh\n",
                    name: b"synthetic fixture with consistent outer hashes\n",
                })
                self.assert_invalid(files, "secret file in corresponding source", sidecars=sidecars)

    def test_external_sidecars_are_required_by_build_and_hash_checked(self):
        files, sidecars = release_fixture()
        for name in sidecars:
            files[f"assets/vm/{name}"] = sidecars[name]
        self.assert_invalid(files, "sidecar must be external", sidecars=sidecars)

        files, sidecars = release_fixture()
        sidecars["corresponding-source.tar.gz"] += b"tampered\n"
        self.assert_invalid(files, "external sidecar (size|sha256) mismatch", sidecars=sidecars)

        files, sidecars = release_fixture()
        sidecars["corresponding-source-manifest.json"] = b'{"complete": true}\n'
        self.assert_invalid(files, "external sidecar (size|sha256) mismatch", sidecars=sidecars)

    def test_unsupported_runtime_migrations_are_release_blockers(self):
        for value in ("kernel-update", "new-root-overlay", "new-disk-format"):
            with self.subTest(migration=value):
                files = release_files()
                manifest = json.loads(files["assets/vm/manifest.json"])
                manifest["migration"] = value
                files["assets/vm/manifest.json"] = json.dumps(manifest).encode()
                self.assert_invalid(files, "unsupported runtime migration")

    def test_compatible_migration_requires_a_complete_consistent_plan(self):
        files = release_files()
        manifest = json.loads(files["assets/vm/manifest.json"])
        manifest["migration"] = "compatible"
        files["assets/vm/manifest.json"] = json.dumps(manifest).encode()
        self.assert_invalid(files, "compatible-image-update")

        manifest.update(diskformat="r4", **{"kw-distro": "kwroot", "kw-image": "kwroot-new"})
        manifest["migration_policy"] = {
            "type": "compatible-image-update",
            "previous_diskformat": "r4",
            "new_diskformat": "r4",
            "previous_kw-distro": "kwroot",
            "new_kw-distro": "kwroot",
            "previous_kw-image": "kwroot-old",
            "new_kw-image": "kwroot-new",
            "previous_kernel_sha256": "0" * 64,
            "new_kernel_sha256": manifest["kernel"]["sha256"],
            "kernel_changed": True,
            "invalidate_snapshots": True,
        }
        files["assets/vm/manifest.json"] = json.dumps(manifest).encode()
        self.run_check(files)

        manifest["migration_policy"]["new_kw-image"] = "different-image"
        files["assets/vm/manifest.json"] = json.dumps(manifest).encode()
        self.assert_invalid(files, "invalid kw-image history")

    def test_tarball_size_limit_is_hard_and_configurable(self):
        self.assertEqual(release_check.DEFAULT_TARBALL_MAX_BYTES, 128 * 1024 * 1024)
        files = release_files()
        with mock.patch.dict(os.environ, {"TARBALL_MAX_BYTES": "1"}):
            self.assert_invalid(files, "app tarball is .* limit is 1 bytes")
        for value in ("", "-1", "many"):
            with self.subTest(limit=value), mock.patch.dict(os.environ, {"TARBALL_MAX_BYTES": value}):
                self.assert_invalid(files, "TARBALL_MAX_BYTES must be a non-negative integer")

    def test_secret_files_are_rejected(self):
        secrets = (
            ".env",
            ".env.production",
            "config/.npmrc",
            ".netrc",
            "keys/id_rsa",
            "keys/id_ed25519",
            "certs/app.key",
            "certs/app.pem",
            "config/credentials.json",
            "config/my-credentials.yaml",
            "config/secrets.json",
            "config/client-secret.yml",
            "config/service-account.json",
        )
        for name in secrets:
            with self.subTest(name=name):
                files = release_files()
                files[name] = b"secret\n"
                self.assert_invalid(files, "secret file")

    def test_frontend_bundle_css_and_worker_are_exact(self):
        files = release_files()
        del files["js/llmchat-main.mjs"]
        self.assert_invalid(files, "missing regular file")

        files = release_files()
        del files["css/llmchat-style.css"]
        self.assert_invalid(files, "missing regular file")

        files = release_files()
        del files["js/vmWorker-a1B2_c3.js"]
        self.assert_invalid(files, "workers in tarball differ")

        files = release_files()
        files["js/vmWorker-stale.js"] = b"stale\n"
        self.assert_invalid(files, "workers in tarball differ")

        files = release_files()
        files["assets/vmWorker-stale.js"] = b"stale\n"
        self.assert_invalid(files, "stale generated asset")

        files = release_files()
        files["assets/old/worker.js"] = b"stale\n"
        self.assert_invalid(files, "stale generated asset")

        files = release_files()
        files["js/llmchat-main.mjs"] = files["js/llmchat-main.mjs"].replace(b"js/vmWorker", b"assets/vmWorker")
        self.assert_invalid(files, "from js/")

        files = release_files()
        files["js/llmchat-main.mjs"] += b'"js/vmWorker-other.js";\n'
        self.assert_invalid(files, "exactly one")

        files = release_files()
        files["js/llmchat-main-stale.mjs"] = b"stale\n"
        self.assert_invalid(files, "stale or duplicate")

    def test_sdk_old_layout_tgz_and_tree_tampering_are_rejected(self):
        files = release_files()
        value = json.loads(files["assets/vm/manifest.json"])
        old_files = []
        for item in value["sdk_files"]:
            data = files.pop(f"assets/vm/{item['file']}")
            name = "sdk/" + item["file"].split("/", 2)[2]
            files[f"assets/vm/{name}"] = data
            old_files.append({**item, "file": name})
        value["sdk_files"] = old_files
        value["sdk_module"] = next(item for item in old_files if item["file"] == "sdk/web.mjs")
        files["assets/vm/manifest.json"] = json.dumps(value).encode()
        self.assert_invalid(files, "unsafe or duplicate sdk file")

        files = release_files()
        files["assets/vm/unkernel-sdk-test.tgz"] = b"not deployable"
        self.assert_invalid(files, "forbidden release artifact")

        files = release_files()
        value = json.loads(files["assets/vm/manifest.json"])
        item = next(item for item in value["sdk_files"] if item["file"].endswith("/_chunks/core.mjs"))
        data = b"tampered but listed with a fresh hash\n"
        files[f"assets/vm/{item['file']}"] = data
        item.update(file_entry(item["file"], data))
        files["assets/vm/manifest.json"] = json.dumps(value).encode()
        self.assert_invalid(files, "sdk content hash does not match")

    def test_nested_root_names_stay_valid_but_deep_artifact_rules_do_not(self):
        files = release_files()
        files.update({
            "nested/src/keep.txt": b"fixture\n",
            "nested/node_modules/keep.js": b"fixture\n",
            "nested/tools/vm/keep.txt": b"fixture\n",
            "nested/dist/keep.txt": b"fixture\n",
        })
        self.run_check(files)
        for name in ("nested/deep/bundle.map", "nested/deep/archive.tgz"):
            with self.subTest(name=name):
                files = release_files()
                files[name] = b"forbidden at any depth\n"
                self.assert_invalid(files, "forbidden release artifact")

    def test_deployignore_filters_secrets_and_stale_assets(self):
        if shutil.which("rsync") is None:
            self.skipTest("rsync is not installed")
        source = self.root / "source"
        destination = self.root / "destination"
        files, sidecars = release_fixture()
        for name, data in sidecars.items():
            files[f"assets/vm/{name}"] = data
        excluded = [
            ".env", ".env.production", "config/.npmrc", "keys/id_rsa", "certs/app.key",
            "certs/app.pem", "config/credentials.json", "config/secrets.json",
            "nested/deep/.env", "nested/deep/id_rsa", "nested/deep/bundle.map",
            "nested/deep/archive.tgz", "assets/vmWorker-stale.js", "assets/old/worker.js",
            "assets/vm/unkernel-sdk-test.tgz", "assets/vm/corresponding-source.tar.gz",
            "assets/vm/corresponding-source-manifest.json", "src/.env.example",
        ]
        for name in excluded:
            files[name] = b"excluded synthetic fixture\n"
        nested_allowed = {
            "nested/src/keep.txt": b"nested names are not root build inputs\n",
            "nested/node_modules/keep.js": b"nested fixture\n",
            "nested/package.json": b"{}\n",
            "nested/build-release.sh": b"documentation fixture\n",
            "nested/tools/vm/keep.txt": b"documentation fixture\n",
            "nested/assets/vm/keep.txt": b"documentation fixture\n",
            "nested/img/1-shot.png": b"documentation fixture\n",
            "nested/dist/keep.txt": b"documentation fixture\n",
            "nested/deep/.env.example": b"TOKEN=\n",
            "nested/deep/id_rsa.pub": b"public fixture\n",
        }
        files.update(nested_allowed)
        for name, data in files.items():
            path = source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        destination.mkdir()
        subprocess.run([
            "rsync", "-a", f"--exclude-from={PROJECT / '.deployignore'}",
            f"{source}/", f"{destination}/",
        ], check=True)
        for name in (*release_files(), *nested_allowed):
            with self.subTest(legitimate=name):
                self.assertTrue((destination / name).is_file(), name)
        for name in excluded:
            with self.subTest(excluded=name):
                self.assertFalse((destination / name).exists(), name)


class MakefileTests(unittest.TestCase):
    def test_npm_vm_assets_delegates_to_make(self):
        package = json.loads((PROJECT / "package.json").read_text())
        self.assertEqual(package["scripts"]["vm:assets"], "make vm-assets")

    def test_dry_run_dependencies_do_not_execute_or_pull_vm_into_normal_build(self):
        for target in ("build", "test", "vm-assets", "deploy", "release"):
            with self.subTest(target=target):
                result = subprocess.run(
                    ["make", "--no-print-directory", "-n", target, "PODMAN=false"],
                    cwd=PROJECT, text=True, capture_output=True,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                if target in ("build", "test"):
                    self.assertNotIn("tools/vm/build.sh", result.stdout)
        result = subprocess.run(["make", "--no-print-directory", "-n", "clean"],
                                cwd=PROJECT, text=True, capture_output=True, check=True)
        self.assertIn("rm -rf js css build dist assets", result.stdout)

    def vm_make_fixture(self, existing=False, verify=0):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        shutil.copy(PROJECT / "Makefile", root / "Makefile")
        (root / "appinfo").mkdir()
        (root / "appinfo/info.xml").write_text("<info><version>4.0.0</version></info>\n")
        (root / "src").mkdir()
        tools = root / "tools/vm"
        tools.mkdir(parents=True)
        (tools / "manifest.py").write_text(f"import sys\nsys.exit({verify})\n")
        build = tools / "build.sh"
        build.write_text("""#!/bin/sh
set -eu
printf 'previous=%s\\ninitial=%s\\n' "${PREVIOUS_MANIFEST:-}" "${VM_ALLOW_INITIAL_R4:-}" > build-env
if [ -n "${PREVIOUS_MANIFEST:-}" ]; then
    cp "$PREVIOUS_MANIFEST" previous-seen.json
fi
mkdir -p "$1"
printf '{}\\n' > "$1/manifest.json"
: > "$1/unkernel-sdk-0.3.0-261213-6a1d57d.tgz"
""")
        build.chmod(0o755)
        if existing:
            (root / "assets/vm").mkdir(parents=True)
            (root / "assets/vm/manifest.json").write_text('{"old": true}\n')
        return root

    def run_vm_make(self, root, extra_env=None):
        env = dict(os.environ)
        env.pop("PREVIOUS_MANIFEST", None)
        env.pop("VM_ALLOW_INITIAL_R4", None)
        env.update(extra_env or {})
        return subprocess.run(["make", "--no-print-directory", "vm-assets"], cwd=root,
                              env=env, text=True, capture_output=True)

    def test_vm_assets_initial_opt_in_and_explicit_update_history(self):
        root = self.vm_make_fixture()
        denied = self.run_vm_make(root)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("VM_ALLOW_INITIAL_R4=1", denied.stderr)
        self.assertFalse((root / "build-env").exists())
        initial = self.run_vm_make(root, {"VM_ALLOW_INITIAL_R4": "1"})
        self.assertEqual(initial.returncode, 0, initial.stdout + initial.stderr)
        self.assertEqual((root / "build-env").read_text(), "previous=\ninitial=1\n")

        for reason in ("verify", "tools-newer"):
            with self.subTest(reason=reason):
                root = self.vm_make_fixture(existing=True, verify=1 if reason == "verify" else 0)
                if reason == "tools-newer":
                    os.utime(root / "assets/vm/manifest.json", (1, 1))
                denied = self.run_vm_make(root, {"VM_ALLOW_INITIAL_R4": "1"})
                self.assertNotEqual(denied.returncode, 0)
                self.assertIn("PREVIOUS_MANIFEST", denied.stderr)
                self.assertTrue((root / "assets/vm/manifest.json").is_file())
                self.assertFalse((root / "build-env").exists())

                previous = root / "saved-previous.json"
                previous.write_text('{"explicit": true}\n')
                result = self.run_vm_make(root, {"PREVIOUS_MANIFEST": str(previous)})
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertEqual((root / "previous-seen.json").read_text(), '{"explicit": true}\n')
                build_env = (root / "build-env").read_text()
                copied_text = build_env.strip().split("previous=", 1)[1].splitlines()[0]
                self.assertNotEqual(copied_text, str(previous))
                self.assertIn("vm-previous-input-", copied_text)
                copied = Path(copied_text.replace("$$", str(os.getpid())))
                self.assertEqual((root / "previous-seen.json").read_text(), '{"explicit": true}\n')
                self.assertFalse(copied.exists(), "temporary history copy was not cleaned up")
                self.assertFalse((root / ".cache/vm-previous-manifest.json").exists())

        root = self.vm_make_fixture(existing=True, verify=1)
        missing = self.run_vm_make(root, {"PREVIOUS_MANIFEST": str(root / "missing.json")})
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("previous manifest not found", missing.stderr)
        self.assertTrue((root / "assets/vm/manifest.json").is_file())
        inside = self.run_vm_make(root, {"PREVIOUS_MANIFEST": str(root / "assets/vm/manifest.json")})
        self.assertNotEqual(inside.returncode, 0)
        self.assertIn("outside assets/vm", inside.stderr)
        self.assertTrue((root / "assets/vm/manifest.json").is_file())

    def release_fixture(self, existing=False):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        shutil.copy(PROJECT / "build-release.sh", root / "build-release.sh")
        (root / "appinfo").mkdir()
        (root / "appinfo/info.xml").write_text("<info><version>4.0.0</version></info>\n")
        (root / "package.json").write_text('{"version": "4.0.0"}\n')
        (root / "package-lock.json").write_text(
            '{"version": "4.0.0", "packages": {"": {"version": "4.0.0"}}}\n',
        )
        (root / "CHANGELOG.md").write_text("# changes\n\n## 4.0.0 - test\n")
        for name in ("LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"):
            (root / name).write_text(name + "\n")
        if existing:
            (root / "assets/vm").mkdir(parents=True)
            (root / "assets/vm/manifest.json").write_text('{"release-old": true}\n')
        binary = root / "bin"
        binary.mkdir()
        make = binary / "make"
        make.write_text("""#!/bin/sh
set -eu
printf 'args=%s previous=%s initial=%s\\n' "$*" "${PREVIOUS_MANIFEST:-}" "${VM_ALLOW_INITIAL_R4:-}" >> make-calls
case " $* " in
    *" clean "*) rm -rf assets ;;
    *" vm-assets "*)
        if [ -n "${PREVIOUS_MANIFEST:-}" ]; then
            cp "$PREVIOUS_MANIFEST" previous-seen.json
        fi
        exit 42
        ;;
esac
""")
        make.chmod(0o755)
        return root

    def run_release(self, root, extra_env=None):
        env = dict(os.environ)
        env.pop("PREVIOUS_MANIFEST", None)
        env.pop("VM_ALLOW_INITIAL_R4", None)
        env.pop("VM_ASSETS_FROM", None)
        env.update(extra_env or {})
        env["PATH"] = str(root / "bin") + os.pathsep + env["PATH"]
        return subprocess.run(["bash", "build-release.sh", "--no-sign"], cwd=root,
                              env=env, text=True, capture_output=True)

    def test_release_reuses_previous_vm_assets_without_rebuild(self):
        root = self.release_fixture(existing=True)
        previous = root.parent / (root.name + "-previous")
        self.addCleanup(shutil.rmtree, previous, True)
        staging = previous / "stage/llmchat/assets/vm"
        staging.mkdir(parents=True)

        def pack(migration):
            (staging / "manifest.json").write_text(json.dumps({"migration": migration}) + "\n")
            (staging / "kernel.wasm").write_bytes(b"kernel")
            with tarfile.open(previous / "llmchat-3.9.9.tar.gz", "w:gz") as tar:
                tar.add(previous / "stage/llmchat", arcname="llmchat")

        pack("none")
        (previous / "llmchat-3.9.9-corresponding-source.tar.gz").write_bytes(b"source")
        (previous / "llmchat-3.9.9-corresponding-source-manifest.json").write_text("{}\n")
        result = self.run_release(root, {"VM_ASSETS_FROM": str(previous)})
        calls = (root / "make-calls").read_text()
        self.assertNotIn("vm-assets", calls, result.stderr)
        self.assertIn("reusing VM assets from llmchat-3.9.9.tar.gz", result.stdout)
        self.assertEqual((root / "assets/vm/kernel.wasm").read_bytes(), b"kernel")
        self.assertEqual((root / "assets/vm/corresponding-source.tar.gz").read_bytes(), b"source")

        pack("compatible")
        denied = self.run_release(root, {"VM_ASSETS_FROM": str(previous)})
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("manifest", denied.stderr)

    def test_release_requires_explicit_history_and_initial_opt_in(self):
        root = self.release_fixture()
        denied = self.run_release(root)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("VM_ALLOW_INITIAL_R4=1", denied.stderr)
        self.assertFalse((root / "make-calls").exists())
        initial = self.run_release(root, {"VM_ALLOW_INITIAL_R4": "1"})
        self.assertEqual(initial.returncode, 42, initial.stdout + initial.stderr)
        self.assertIn("vm-assets previous= initial=1", (root / "make-calls").read_text())

        root = self.release_fixture(existing=True)
        denied = self.run_release(root, {"VM_ALLOW_INITIAL_R4": "1"})
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("PREVIOUS_MANIFEST", denied.stderr)
        self.assertFalse((root / "make-calls").exists())
        self.assertTrue((root / "assets/vm/manifest.json").is_file())

        previous = root / "saved-previous.json"
        previous.write_text('{"explicit-release": true}\n')
        updated = self.run_release(root, {"PREVIOUS_MANIFEST": str(previous)})
        self.assertEqual(updated.returncode, 42, updated.stdout + updated.stderr)
        self.assertEqual((root / "previous-seen.json").read_text(), '{"explicit-release": true}\n')
        self.assertFalse((root / "assets/vm/manifest.json").exists())
        self.assertIn(str(previous), (root / "make-calls").read_text())
        self.assertNotIn("vm-release-previous-manifest.json", (root / "make-calls").read_text())

        root = self.release_fixture(existing=True)
        missing = self.run_release(root, {"PREVIOUS_MANIFEST": str(root / "missing.json")})
        self.assertNotEqual(missing.returncode, 0)
        self.assertIn("previous manifest not found", missing.stderr)
        self.assertFalse((root / "make-calls").exists())
        self.assertTrue((root / "assets/vm/manifest.json").is_file())

    def test_release_builds_versioned_external_sidecars_and_enforces_size(self):
        if shutil.which("rsync") is None:
            self.skipTest("rsync is not installed")
        root = self.release_fixture()
        shutil.copy(PROJECT / ".deployignore", root / ".deployignore")
        with (root / ".deployignore").open("a") as ignore:
            ignore.write("/bin/\n")
        (root / "tools/vm").mkdir(parents=True)
        shutil.copy(TOOLS / "release_check.py", root / "tools/vm/release_check.py")
        files, sidecars = release_fixture()
        payload = root / ".cache/payload"
        for name, data in files.items():
            if name.startswith(("assets/vm/", "js/", "css/")):
                path = payload / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
        for name, data in sidecars.items():
            path = payload / "assets/vm" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        make = root / "bin/make"
        make.write_text("""#!/bin/sh
set -eu
case " $* " in
    *" test "*) exit 0 ;;
    *" clean "*) rm -rf assets js css build dist ;;
    *" vm-assets "*) cp -a .cache/payload/assets . ;;
    *" build "*) cp -a .cache/payload/js .cache/payload/css . ;;
    *) echo "unexpected make target: $*" >&2; exit 97 ;;
esac
""")
        make.chmod(0o755)
        python = root / "bin/python3"
        python.write_text("""#!/bin/bash
set -euo pipefail
if [[ " $* " == *" tools/vm/manifest.py --verify "* ]]; then
    exit 0
fi
exec "${REAL_PYTHON:?}" "$@"
""")
        python.chmod(0o755)
        env = {"VM_ALLOW_INITIAL_R4": "1", "REAL_PYTHON": sys.executable}
        result = self.run_release(root, env)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        tarball = root / "build/llmchat-4.0.0.tar.gz"
        source = root / "build/llmchat-4.0.0-corresponding-source.tar.gz"
        source_manifest = root / "build/llmchat-4.0.0-corresponding-source-manifest.json"
        self.assertTrue(tarball.is_file())
        self.assertEqual(source.read_bytes(), sidecars["corresponding-source.tar.gz"])
        self.assertEqual(source_manifest.read_bytes(), sidecars["corresponding-source-manifest.json"])
        self.assertIn(hashlib.sha256(source.read_bytes()).hexdigest(), result.stdout)
        with tarfile.open(tarball, "r:gz") as archive:
            names = archive.getnames()
        self.assertFalse(any(name.endswith(tuple(sidecars)) for name in names))

        shutil.rmtree(root / "assets")
        limited = self.run_release(root, {**env, "TARBALL_MAX_BYTES": "1"})
        self.assertNotEqual(limited.returncode, 0)
        self.assertIn("limit is 1 bytes", limited.stderr)


class ImageBuildRecipeTests(unittest.TestCase):
    # nur die echten rezept-bausteine; kein kernel- oder image-build.
    def run_bash(self, script, *args):
        command = ["bash", "-euo", "pipefail", "-c", script, "image-recipe-test"]
        command.extend(str(arg) for arg in args)
        return subprocess.run(command, text=True, capture_output=True)

    def test_build_history_guards_run_before_inputs_or_downloads(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            tools = root / "tools/vm"
            tools.mkdir(parents=True)
            script = tools / "build.sh"
            shutil.copy(TOOLS / "build.sh", script)
            env = dict(os.environ, VM_WORK_DIR=str(root / "work"))
            env.pop("PREVIOUS_MANIFEST", None)
            env.pop("VM_ALLOW_INITIAL_R4", None)

            def run(extra=None):
                return subprocess.run(["bash", str(script), str(root / "out")], cwd=root,
                                      env=dict(env, **(extra or {})), text=True, capture_output=True)

            initial = run()
            self.assertEqual(initial.returncode, 1)
            self.assertIn("VM_ALLOW_INITIAL_R4=1", initial.stderr)
            self.assertFalse((root / "out").exists())
            (root / "assets/vm").mkdir(parents=True)
            (root / "assets/vm/manifest.json").write_text("{}\n")
            update = run({"VM_ALLOW_INITIAL_R4": "1"})
            self.assertEqual(update.returncode, 1)
            self.assertIn("PREVIOUS_MANIFEST", update.stderr)
            missing = run({"PREVIOUS_MANIFEST": str(root / "missing.json")})
            self.assertEqual(missing.returncode, 1)
            self.assertIn("previous manifest not found", missing.stderr)

    def test_build_state_stays_inside_work_dir(self):
        script = (TOOLS / "build.sh").read_text()
        start = script.index('mkdir -p "$work/home"')
        end = script.index('rm -rf "$work/src"', start)
        block = script[start:end]
        self.assertIn('--store-dir "$work/pnpm-store"', script)
        with tempfile.TemporaryDirectory() as temporary:
            work = Path(temporary) / "work"
            env = dict(os.environ, NPM_CONFIG_USERCONFIG="/tmp/external-npmrc",
                       PNPM_CONFIG_STORE_DIR="/tmp/external-store",
                       npm_config_userconfig="/tmp/external-npmrc")
            result = subprocess.run(
                ["bash", "-euo", "pipefail", "-c",
                 f'work="$1"\n{block}\n'
                 'printf "%s\\n" "$HOME" "$CURL_HOME" "$XDG_CACHE_HOME" '
                 '"$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" '
                 '"$XDG_RUNTIME_DIR" "$PNPM_HOME" "$ZIG_GLOBAL_CACHE_DIR" "$npm_config_cache"\n'
                 'printf "npm=%s pnpm=%s lower=%s\\n" '
                 '"${NPM_CONFIG_USERCONFIG+set}" "${PNPM_CONFIG_STORE_DIR+set}" '
                 '"${npm_config_userconfig+set}"',
                 "cache-test", str(work)],
                env=env, text=True, capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(result.stdout.splitlines(), [
                str(work / "home"), str(work / "home"), str(work / "xdg-cache"),
                str(work / "xdg-config"), str(work / "xdg-data"), str(work / "xdg-state"),
                str(work / "runtime"), str(work / "pnpm-home"),
                str(work / "zig-global-cache"), str(work / "npm-cache"),
                "npm= pnpm= lower=",
            ])
            for name in ("home", "xdg-cache", "xdg-config", "xdg-data", "xdg-state",
                         "runtime", "pnpm-home", "pnpm-store", "zig-global-cache", "npm-cache"):
                self.assertTrue((work / name).is_dir())

    def test_upstream_git_ignores_user_commit_signing(self):
        script = (TOOLS / "build.sh").read_text()
        isolation = "\n".join(line for line in script.splitlines()
                              if line.startswith(("export GIT_CONFIG_", "unset GIT_CONFIG_")))
        self.assertIn("GIT_CONFIG_KEY_0=commit.gpgsign", isolation)
        self.assertIn("GIT_CONFIG_VALUE_0=false", isolation)
        self.assertIn("GIT_CONFIG_GLOBAL=/dev/null", isolation)
        self.assertLess(script.index("unset GIT_CONFIG_PARAMETERS"), script.index("git init"))
        with tempfile.TemporaryDirectory() as temporary:
            home = Path(temporary)
            (home / ".gitconfig").write_text("[commit]\n\tgpgsign = true\n")
            env = dict(os.environ, HOME=str(home), GIT_CONFIG_NOSYSTEM="0",
                       GIT_CONFIG_GLOBAL=str(home / ".gitconfig"),
                       GIT_CONFIG_PARAMETERS="'commit.gpgsign=true'",
                       GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="commit.gpgsign",
                       GIT_CONFIG_VALUE_0="true")
            result = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", isolation + "\ngit config --get commit.gpgsign"],
                env=env, text=True, capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(result.stdout.strip(), "false")

    def test_read_ahead_patch_is_applied_after_tree_check(self):
        script = (TOOLS / "build.sh").read_text()
        apply = 'patch -d "$src" -p1 --no-backup-if-mismatch < "$tools/patches/read-ahead-test-sync.patch"'
        self.assertLess(script.index("tree=$("), script.index(apply))
        self.assertLess(script.index(apply), script.index("node --test test/block.test.ts"))
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "test").mkdir()
            (root / "test/block.test.ts").write_text(
                "\t\tconst b = await HttpBase.open(s.url, { prefetch: false });\n"
                "\t\tawait b.read(4 * CS, 4096);   // chunk 4: lazy (chunk 3 is not here)\n"
                "\t\tawait b.read(5 * CS, 4096);   // chunk 5: lazy, after chunk 4: read-ahead of chunks 6-9, held after chunk 6\n"
                "\t\tassert.deepEqual(s.ranges.at(-1), [6 * CS, 10 * CS]);\n"
                "\t\tconst r6 = await Promise.race([Promise.resolve(b.read(6 * CS, 4096)), new Promise((r) => setTimeout(() => r(\"timeout\"), 2000))]);\n"
                "\t\tassert.deepEqual(r6, s.img.subarray(6 * CS, 6 * CS + 4096));\n"
                "\t\tconst r7 = b.read(7 * CS, 4096);\n"
            )
            result = subprocess.run(
                ["patch", "-d", str(root), "-p1", "--no-backup-if-mismatch",
                 "-i", str(TOOLS / "patches/read-ahead-test-sync.patch")],
                text=True, capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            patched = (root / "test/block.test.ts").read_text()
            self.assertIn("const deadline = Date.now() + 2000", patched)
            self.assertNotIn("assert.deepEqual(s.ranges.at(-1)", patched)

    def test_packages_lock_is_copied_with_image(self):
        script = (TOOLS / "build.sh").read_text()
        match = re.search(
            r'(?m)^cp -a "\$tools/image" "\$src/guest/distro/kwroot"\n'
            r'cp "\$tools/packages\.lock" "\$src/guest/distro/kwroot/packages\.lock"$',
            script,
        )
        self.assertIsNotNone(match, "packages.lock fehlt direkt nach dem image-copy")
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "source"
            (source / "guest/distro").mkdir(parents=True)
            env = dict(os.environ, tools=str(TOOLS), src=str(source))
            result = subprocess.run(
                ["bash", "-euo", "pipefail", "-c", match.group(0)],
                env=env, text=True, capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            copied = source / "guest/distro/kwroot"
            self.assertEqual((copied / "build.sh").read_bytes(), (TOOLS / "image/build.sh").read_bytes())
            self.assertEqual((copied / "packages.lock").read_bytes(), (TOOLS / "packages.lock").read_bytes())

    def test_lock_validation_accepts_alpine_names_and_rejects_unsafe_values(self):
        script = (TOOLS / "image/build.sh").read_text()
        match = re.search(
            r'(?ms)^[ \t]*(?P<condition>\[\[ -z \$\{extra:-\}.*?^[ \t]*-n \$license \]\])',
            script,
        )
        self.assertIsNotNone(match, "packages.lock-validierung nicht gefunden")
        harness = (
            "repo=$1\nname=$2\nversion=$3\nfile=$4\nsum=$5\n"
            "origin=$6\ncommit=$7\nlicense=$8\nextra=$9\n"
            f"if {match.group('condition')}; then\n"
            "    exit 0\nfi\nexit 1\n"
        )

        def validate(row):
            return self.run_bash(harness, *row, "")

        rows = []
        for line in (TOOLS / "packages.lock").read_text().splitlines():
            if line and not line.startswith("#"):
                row = line.split("\t")
                self.assertEqual(len(row), 8)
                rows.append(row)
        valid_row = [
            "main", "libfoo_bar+baz-qux.qux", "1.2.3_p4-r12+hotfix",
            "libfoo_bar+baz-qux.qux-1.2.3_p4-r12+hotfix.apk",
            "a" * 64, "origin", "b" * 40, "MIT",
        ]
        rows.append(valid_row)
        for row in rows:
            with self.subTest(package=row[1], version=row[2]):
                result = validate(row)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        unsafe_values = (
            (1, "../escape"), (1, "bad;name"), (1, "bad name"),
            (1, "-leading"), (1, "_leading"), (1, "Upper"),
            (2, "../1.0"), (2, "1.0-r0;id"), (2, "1.0 r0"),
            (2, "$(id)"), (2, ""),
            (3, "../../escape.apk"),
        )
        for index, value in unsafe_values:
            row = list(valid_row)
            row[index] = value
            with self.subTest(field=index, value=value):
                result = validate(row)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)

    def test_rootfs_headers_with_pinned_upstream_install_tree(self):
        # package.json pinnt denselben upstream-commit wie tools/vm/inputs.env.
        stage_script = PROJECT / "node_modules/unkernel/guest/lib/stage.sh"
        self.assertTrue(stage_script.is_file(), "gepinntes upstream fehlt; bitte npm install ausführen")
        init = TOOLS / "image/rootfs/usr/local/sbin/llmchat-vm-init"
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            installed = root / "installed"
            result = self.run_bash(
                '. "$1"\ninstall_tree "$2" "$3"',
                stage_script, TOOLS / "image/rootfs", installed,
            )
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            installed_init = installed / "usr/local/sbin/llmchat-vm-init"
            self.assertTrue(installed_init.read_text().startswith("#!/bin/bash\nset -euo pipefail\n"))
            self.assertNotIn("SPDX-License-Identifier", installed_init.read_text())

            original = init.read_text()
            broken = root / "broken-init"
            broken.write_text(original.replace("\n\nset -euo pipefail", "\nset -euo pipefail", 1))
            self.assertNotEqual(broken.read_text(), original, "negative kontrolle wurde nicht verändert")
            result = self.run_bash('. "$1"\nstrip_header "$2" >/dev/null', stage_script, broken)
            self.assertEqual(result.returncode, 1, result.stdout + result.stderr)


class MetadataTests(unittest.TestCase):
    def test_notices_merge_base_and_added(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            unkernel = root / "unkernel"
            unkernel.mkdir()
            for name in ("LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"):
                (unkernel / name).write_text(name)
            (root / "base").mkdir()
            (root / "image").mkdir()
            out = root / "notices"
            subprocess.run([sys.executable, str(TOOLS / "legal.py"), "notices",
                            "--tools-dir", str(TOOLS), "--unkernel-src", str(unkernel),
                            "--base-root", str(root / "base"), "--image-root", str(root / "image"),
                            "--output-dir", str(out)], check=True)
            rows = legal.rows(out / "packages.tsv", 8)
            packages = {row[0]: row for row in rows}
            self.assertEqual(packages["busybox"][1], "1.37.0-r32")
            self.assertEqual(packages["zlib"][1], "1.4-r0")
            for name in ("python3", "bash", "jq", "curl", "py3-pip", "py3-virtualenv", "nano", "apk-tools", "alpine-baselayout"):
                self.assertIn(name, packages)
            notices = (out / "NOTICES.md").read_text()
            self.assertIn("pr #340", notices)
            self.assertIn("llmchat-4.0.0-corresponding-source.tar.gz", notices)
            self.assertIn("llmchat-4.0.0-corresponding-source-manifest.json", notices)
            self.assertNotIn("../corresponding-source", notices)

    def test_apkbuild_local_sources_and_version(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "patches").mkdir()
            (root / "hello.txt").write_bytes(b"hello\n")
            (root / "patches/fix.patch").write_bytes(b"patch\n")
            sums = [sha(root / "hello.txt"), sha(root / "patches/fix.patch")]
            (root / "APKBUILD").write_text(
                "pkgver=1.2.3\npkgrel=4\n"
                "if [ -z \"$BOOTSTRAP\" ]; then export CFLAGS=\"$CFLAGS -DDEMO\"; fi\n"
                "source=\"$source hello.txt patches/fix.patch\"\n"
                f"sha256sums=\"{sums[0]}  hello.txt\n{sums[1]}  patches/fix.patch\"\n"
            )
            out = root / "out"
            subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                            str(out), "--origin", "demo", "--commit", "a" * 40,
                            "--expect-version", "1.2.3-r4", "--check-only"], check=True)
            self.assertFalse(out.exists())
            subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                            str(out), "--origin", "demo", "--commit", "a" * 40,
                            "--expect-version", "1.2.3-r4"], check=True)
            receipt = json.loads((out / "receipt.json").read_text())
            self.assertTrue(receipt["complete"])
            self.assertEqual((out / "patches/fix.patch").read_bytes(), b"patch\n")
            with self.assertRaises(subprocess.CalledProcessError):
                subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                                str(root / "other"), "--origin", "demo", "--commit", "a" * 40,
                                "--expect-version", "9.9-r0"], check=True,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def test_remote_fetch_and_checksum_failure_cleanup(self):
        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                pass

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            www = root / "www"
            www.mkdir()
            payload = b"remote\x00bytes\n"
            (www / "remote.txt").write_bytes(payload)
            handler = functools.partial(QuietHandler, directory=str(www))
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/remote.txt"
                good = hashlib.sha256(payload).hexdigest()
                (root / "APKBUILD").write_text(
                    "pkgver=1.0\npkgrel=0\n"
                    f"source=\"remote.txt::{url}\"\n"
                    f"sha256sums=\"{good}  remote.txt\"\n"
                )
                env = dict(os.environ, NO_PROXY="127.0.0.1,localhost")
                out = root / "out"
                subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                                str(out), "--origin", "demo", "--commit", "c" * 40,
                                "--expect-version", "1.0-r0"], check=True, env=env)
                self.assertEqual((out / "remote.txt").read_bytes(), payload)
                (root / "APKBUILD").write_text(
                    "pkgver=1.0\npkgrel=0\n"
                    f"source=\"remote.txt::{url}\"\n"
                    f"sha256sums=\"{'0' * 64}  remote.txt\"\n"
                )
                bad = root / "bad"
                with self.assertRaises(subprocess.CalledProcessError):
                    subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                                    str(bad), "--origin", "demo", "--commit", "c" * 40,
                                    "--expect-version", "1.0-r0"], check=True, env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.assertFalse((bad / "remote.txt").exists())
                self.assertFalse((bad / "remote.txt.part").exists())
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    def test_remote_fetch_uses_checksummed_distfiles_fallback(self):
        class QuietHandler(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *args):
                pass

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            www = root / "www"
            (www / "distfiles").mkdir(parents=True)
            payload = b"archived snapshot\x00\n"
            (www / "distfiles/alias.txt").write_bytes(payload)
            handler = functools.partial(QuietHandler, directory=str(www))
            server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                base = f"http://127.0.0.1:{server.server_port}"
                original = f"{base}/current/v1.2.1.tar.gz"
                fallback = f"{base}/distfiles"
                good = hashlib.sha256(payload).hexdigest()
                (root / "APKBUILD").write_text(
                    "pkgver=1.0\npkgrel=0\n"
                    f"source=\"alias.txt::{original}\"\n"
                    f"sha256sums=\"{good}  alias.txt\"\n"
                )
                env = dict(os.environ, NO_PROXY="127.0.0.1,localhost")
                out = root / "out"
                command = [sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                           str(out), "--origin", "demo", "--commit", "d" * 40,
                           "--expect-version", "1.0-r0", "--distfiles-base", fallback]
                subprocess.run(command, check=True, env=env)
                self.assertEqual((out / "alias.txt").read_bytes(), payload)
                receipt = json.loads((out / "receipt.json").read_text())
                self.assertEqual(receipt["sources"][0]["origin"], f"{fallback}/alias.txt")
                self.assertEqual(receipt["sources"][0]["entry"], f"alias.txt::{original}")
                subprocess.run(command, check=True, env=env)
                rerun_receipt = json.loads((out / "receipt.json").read_text())
                self.assertEqual(rerun_receipt["sources"][0]["origin"], f"{fallback}/alias.txt")

                real_urlopen = urllib.request.urlopen

                def timeout_original(request, timeout):
                    if request.full_url == original:
                        raise urllib.error.URLError("timed out")
                    return real_urlopen(request, timeout=timeout)

                direct = root / "direct.txt"
                with mock.patch("urllib.request.urlopen", side_effect=timeout_original):
                    actual = source_fetch.fetch(original, direct, "sha256", good, fallback, "alias.txt")
                self.assertEqual(actual, f"{fallback}/alias.txt")
                self.assertEqual(direct.read_bytes(), payload)

                # bot wall: upstream answers 200 with wrong bytes
                (www / "current").mkdir()
                (www / "current/v1.2.1.tar.gz").write_bytes(b"")
                walled = root / "walled.txt"
                actual = source_fetch.fetch(original, walled, "sha256", good, fallback, "alias.txt")
                self.assertEqual(actual, f"{fallback}/alias.txt")
                self.assertEqual(walled.read_bytes(), payload)
                with self.assertRaises(ValueError):
                    source_fetch.fetch(original, root / "nofallback.txt", "sha256", good)
                (www / "current/v1.2.1.tar.gz").unlink()

                (root / "APKBUILD").write_text(
                    "pkgver=1.0\npkgrel=0\n"
                    f"source=\"alias.txt::{original}\"\n"
                    f"sha256sums=\"{'0' * 64}  alias.txt\"\n"
                )
                bad = root / "bad"
                command[3] = str(bad)
                with self.assertRaises(subprocess.CalledProcessError):
                    subprocess.run(command, check=True, env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                self.assertFalse((bad / "alias.txt").exists())
                self.assertFalse((bad / "alias.txt.part").exists())
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    def test_apkbuild_meta_package(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "APKBUILD").write_text(
                "pkgver=3.24.4\npkgrel=0\n"
                "package() { mkdir -p \"$pkgdir\"; }\n"
            )
            out = root / "out"
            subprocess.run([sys.executable, str(TOOLS / "source_fetch.py"), str(root / "APKBUILD"),
                            str(out), "--origin", "alpine-base", "--commit", "b" * 40,
                            "--expect-version", "3.24.4-r0"], check=True)
            receipt = json.loads((out / "receipt.json").read_text())
            self.assertTrue(receipt["complete"])
            self.assertEqual(receipt["sources"], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
