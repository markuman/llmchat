#!/usr/bin/env python3
# migrationsplan aus zwei vm-manifesten; verändert keine disks.
# aufruf: python3 tools/vm/migration.py ALTES_MANIFEST.json NEUES_MANIFEST.json
# als modul: migration_for(previous, current) für tools/vm/manifest.py.
import json
import sys


CLIENT_MIGRATIONS = {
    "none": "none",
    "kernel-update": "kernel-update",
    "compatible-image-update": "compatible",
    "new-root-overlay": "new-root-overlay",
    "manual-export-import-required": "new-disk-format",
}


def load_manifest(path):
    with open(path, encoding="utf-8") as f:
        value = json.load(f)
    if not isinstance(value, dict):
        raise ValueError(f"{path}: manifest is not an object")
    image = value.get("image") if isinstance(value.get("image"), dict) else {}
    aliases = {
        "diskformat": value.get("diskformat", value.get("disk_format")),
        "kw-distro": value.get("kw-distro", image.get("kw_distro")),
        "kw-image": value.get("kw-image", image.get("kw_image")),
    }
    for key, item in aliases.items():
        if not isinstance(item, str) or not item:
            raise ValueError(f"{path}: missing or invalid {key}")
        value[key] = item
    return value


def kernel_hash(manifest):
    kernel = manifest.get("kernel")
    if isinstance(kernel, dict) and isinstance(kernel.get("sha256"), str):
        return kernel["sha256"]
    for asset in manifest.get("assets", []):
        if isinstance(asset, dict) and asset.get("role") == "kernel":
            return asset.get("sha256", "")
    return ""


def client_migration(plan, initial_r4=False):
    has_previous = "previous_diskformat" in plan
    if initial_r4:
        if has_previous or plan.get("type") != "new-root-overlay" \
                or plan.get("kernel_changed") is not False \
                or plan.get("invalidate_snapshots") is not True:
            raise ValueError("initial_r4 requires an initial new-root-overlay plan")
        return "none"
    if not has_previous:
        raise ValueError("migration history requires a previous manifest")
    plan_type = plan.get("type")
    if plan_type not in CLIENT_MIGRATIONS:
        raise ValueError(f"unknown migration plan type: {plan_type!r}")
    kernel_changed = plan.get("kernel_changed")
    invalidate = plan.get("invalidate_snapshots")
    if plan_type == "none" and (kernel_changed is not False or invalidate is not False):
        raise ValueError("kernel or snapshot changes cannot map to migration none")
    if plan_type == "kernel-update" and (kernel_changed is not True or invalidate is not True):
        raise ValueError("kernel-update requires kernel_changed and snapshot invalidation")
    if plan_type not in ("none", "kernel-update") and invalidate is not True:
        raise ValueError("image and disk migrations require snapshot invalidation")
    return CLIENT_MIGRATIONS[plan_type]


def migration_for(previous, current):
    old_kernel = kernel_hash(previous) if previous else ""
    new_kernel = kernel_hash(current)
    if not new_kernel:
        raise ValueError("current manifest has no kernel sha256")
    if previous and not old_kernel:
        raise ValueError("previous manifest has no kernel sha256")
    kernel_changed = bool(previous and old_kernel != new_kernel)
    result = {
        "kernel_changed": kernel_changed,
        "invalidate_snapshots": not previous or kernel_changed,
        "preserve": ["/data/workspace"],
        "required_actions": [],
    }
    if not previous:
        result["type"] = "new-root-overlay"
        result["required_actions"] = [
            "initial release: explicit VM_ALLOW_INITIAL_R4=1 opt-in required",
            "boot without a user disk first",
            "create a new upper; never reseed an existing unknown disk",
        ]
        return result

    for key in ("diskformat", "kw-distro", "kw-image"):
        result[f"previous_{key}"] = previous[key]
        result[f"new_{key}"] = current[key]
    result["previous_kernel_sha256"] = old_kernel
    result["new_kernel_sha256"] = new_kernel
    common = [
        "stop jobs and transfers and require sync() === true",
        "smoke-test the new kernel/image pair without the user disk",
        "never delete the old disk, upper or discarded-* backups",
    ]
    if previous["diskformat"] != current["diskformat"]:
        result["type"] = "manual-export-import-required"
        result["invalidate_snapshots"] = True
        result["preserve"] = ["old disk unchanged until confirmed export/import"]
        result["required_actions"] = common + [
            "check free space and integrity",
            "perform an explicit tested export/import; fail closed on unknown formats",
        ]
    elif previous["kw-distro"] != current["kw-distro"]:
        result["type"] = "new-root-overlay"
        result["invalidate_snapshots"] = True
        result["required_actions"] = common + [
            "create a fresh upper/work and retain the old upper for rollback",
            "do not copy root changes outside /data/workspace",
        ]
    elif previous["kw-image"] != current["kw-image"]:
        result["type"] = "compatible-image-update"
        result["invalidate_snapshots"] = True
        result["required_actions"] = common + [
            "retain upper/work and /data/workspace",
            "reconcile any copied apk database in upper explicitly; a new lower alone is insufficient",
        ]
    elif kernel_changed:
        result["type"] = "kernel-update"
        result["required_actions"] = common + [
            "restart through an explicit kernel migration; old ram snapshots are incompatible",
        ]
    else:
        result["type"] = "none"
    return result


def main(argv):
    if len(argv) != 3:
        print(f"usage: {argv[0]} OLD_MANIFEST.json NEW_MANIFEST.json", file=sys.stderr)
        return 2
    try:
        previous = load_manifest(argv[1])
        current = load_manifest(argv[2])
        plan = migration_for(previous, current)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f"migration.py: {e}", file=sys.stderr)
        return 2
    print(json.dumps(plan, indent=2, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
