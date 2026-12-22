#!/usr/bin/env bash
#
# Builds the tarball the Nextcloud app store expects and signs it.
#
# The store is picky in ways GitHub's own release tarballs are not: exactly
# one top level folder named after the app id, appinfo/info.xml inside it, and
# no .git anywhere. A github.com/.../archive/v1.6.0.tar.gz has the version in
# the folder name and is rejected — hence this script.
#
# Usage:
#   ./build-release.sh            build and sign
#   ./build-release.sh --no-sign  build only (no certificate needed)

set -euo pipefail

APP_ID="llmchat"
CERT_DIR="${HOME}/.nextcloud/certificates"
BUILD_DIR="build"
SIGN=1

[[ "${1:-}" == "--no-sign" ]] && SIGN=0

cd "$(dirname "$0")"

VERSION="$(sed -n 's:.*<version>\(.*\)</version>.*:\1:p' appinfo/info.xml)"
if [[ -z "$VERSION" ]]; then
	echo "could not read <version> from appinfo/info.xml" >&2
	exit 1
fi

echo "==> ${APP_ID} ${VERSION}"

# Keep every release version source in sync before doing expensive builds.
python3 - "$VERSION" <<'PY'
import json
import sys
from pathlib import Path
version = sys.argv[1]
package = json.loads(Path('package.json').read_text())
lock = json.loads(Path('package-lock.json').read_text())
versions = {
    'package.json': package.get('version'),
    'package-lock.json': lock.get('version'),
    'package-lock root': lock.get('packages', {}).get('', {}).get('version'),
}
for name, actual in versions.items():
    if actual != version:
        raise SystemExit(f'{name} version {actual!r} does not match {version!r}')
PY
if ! grep -qE "^## ${VERSION//./\\.} " CHANGELOG.md; then
	echo "CHANGELOG.md has no '## ${VERSION}' entry" >&2
	exit 1
fi
for file in LICENSE LICENSE-MIT THIRD-PARTY.md; do
	[[ -f "$file" ]] || { echo "missing license file: $file" >&2; exit 1; }
done

# VM_ASSETS_FROM=DIR reuses the VM assets of a published release byte for byte
# (including its migration history). DIR holds that release's three files:
# llmchat-X.tar.gz, llmchat-X-corresponding-source.tar.gz and
# llmchat-X-corresponding-source-manifest.json, plus the unkernel-sdk-*.tgz that
# the manifest lists (not part of the app tarball). No VM rebuild happens.
reuse="${VM_ASSETS_FROM:-}"
if [[ -n "$reuse" ]]; then
	reuse="$(realpath -m "$reuse")"
	reuse_app=( "$reuse"/"${APP_ID}"-*[0-9].tar.gz )
	[[ ${#reuse_app[@]} -eq 1 && -f "${reuse_app[0]}" ]] || {
		echo "VM_ASSETS_FROM needs exactly one ${APP_ID}-X.tar.gz in $reuse" >&2
		exit 1
	}
	reuse_base="${reuse_app[0]%.tar.gz}"
	for file in "$reuse_base-corresponding-source.tar.gz" "$reuse_base-corresponding-source-manifest.json"; do
		[[ -f "$file" ]] || { echo "missing sidecar: $file" >&2; exit 1; }
	done
	case "$reuse" in
		"${PWD}/assets"|"${PWD}/assets"/*|"${PWD}/${BUILD_DIR}"|"${PWD}/${BUILD_DIR}"/*)
			echo "VM_ASSETS_FROM must be outside assets/ and ${BUILD_DIR}/; the release clean removes them" >&2
			exit 1
			;;
	esac
fi

# Never invent migration history from the checkout. Clean removes assets/, so an
# explicit previous manifest must be a saved file outside that generated tree.
previous="${PREVIOUS_MANIFEST:-}"
if [[ -n "$reuse" ]]; then
	:
elif [[ -f assets/vm/manifest.json && -z "$previous" ]]; then
	echo "release rebuild with an existing VM manifest requires explicit PREVIOUS_MANIFEST=/path/to/saved-previous.json" >&2
	exit 1
fi
if [[ -n "$previous" ]]; then
	if [[ ! -f "$previous" ]]; then
		echo "previous manifest not found: $previous" >&2
		exit 1
	fi
	previous="$(realpath -m "$previous")"
	case "$previous" in
		"${PWD}/assets"|"${PWD}/assets"/*)
			echo "PREVIOUS_MANIFEST must be outside assets; the release clean removes that directory" >&2
			exit 1
			;;
	esac
elif [[ -z "$reuse" && "${VM_ALLOW_INITIAL_R4:-0}" != 1 ]]; then
	echo "initial release requires VM_ALLOW_INITIAL_R4=1; updates require PREVIOUS_MANIFEST" >&2
	exit 1
fi

previous_copy=''
if [[ -n "$previous" ]]; then
	previous_copy="$(mktemp "${TMPDIR:-/tmp}/llmchat-previous.XXXXXX")"
	cp "$previous" "$previous_copy"
	previous="$previous_copy"
fi
trap '[[ -z "$previous_copy" ]] || rm -f "$previous_copy"' EXIT

# A release is always tested and rebuilt from clean generated directories.
# The VM recipe is intentionally separate from the quick `make build` path.
echo "==> testing"
make --no-print-directory test
echo "==> cleaning generated assets"
make --no-print-directory clean
if [[ -n "$reuse" ]]; then
	echo "==> reusing VM assets from $(basename "${reuse_app[0]}")"
	mkdir -p assets
	tar -xzf "${reuse_app[0]}" -C assets --strip-components=2 "${APP_ID}/assets/vm"
	cp "$reuse_base-corresponding-source.tar.gz" assets/vm/corresponding-source.tar.gz
	cp "$reuse_base-corresponding-source-manifest.json" assets/vm/corresponding-source-manifest.json
	# The SDK tgz is build metadata outside the app tarball (.deployignore), but
	# manifest --verify hashes it, so it must be supplied alongside.
	for file in "$reuse"/unkernel-sdk-*.tgz; do
		[[ -f "$file" ]] && cp "$file" assets/vm/
	done
	[[ "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["migration"])' assets/vm/manifest.json)" =~ ^(none|compatible)$ ]] || {
		echo "reused VM manifest has an unsupported migration" >&2
		exit 1
	}
elif [[ -n "$previous" ]]; then
	echo "==> building pinned VM assets"
	PREVIOUS_MANIFEST="$previous" make --no-print-directory vm-assets
else
	make --no-print-directory vm-assets
fi
echo "==> building frontend"
make --no-print-directory build >/dev/null
python3 tools/vm/manifest.py --verify assets/vm/manifest.json

rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}/${APP_ID}"

# Exactly the same exclusions as a server deploy — .deployignore is the one
# list, so the tarball and an rsync deploy cannot drift apart.
rsync -a \
	--exclude-from=.deployignore \
	./ "${BUILD_DIR}/${APP_ID}/"

TARBALL="${BUILD_DIR}/${APP_ID}-${VERSION}.tar.gz"
SOURCE_SIDECAR="${BUILD_DIR}/${APP_ID}-${VERSION}-corresponding-source.tar.gz"
SOURCE_MANIFEST_SIDECAR="${BUILD_DIR}/${APP_ID}-${VERSION}-corresponding-source-manifest.json"
tar -czf "${TARBALL}" -C "${BUILD_DIR}" "${APP_ID}"
cp assets/vm/corresponding-source.tar.gz "${SOURCE_SIDECAR}"
cp assets/vm/corresponding-source-manifest.json "${SOURCE_MANIFEST_SIDECAR}"

echo "==> verifying archive layout, size limit, VM assets, external sidecars and licenses"
python3 tools/vm/release_check.py "${TARBALL}" "${APP_ID}" "${VERSION}" \
	"${SOURCE_SIDECAR}" "${SOURCE_MANIFEST_SIDECAR}"
sha256sum "${TARBALL}" "${SOURCE_SIDECAR}" "${SOURCE_MANIFEST_SIDECAR}"
LISTING="$(tar -tzf "${TARBALL}")"
echo "    $(du -h "${TARBALL}" | cut -f1)  $(wc -l <<<"${LISTING}") entries"

if [[ "${SIGN}" -eq 1 ]]; then
	KEY="${CERT_DIR}/${APP_ID}.key"
	if [[ ! -f "${KEY}" ]]; then
		echo
		echo "no signing key at ${KEY}" >&2
		echo "run with --no-sign, or see README for how to obtain a certificate" >&2
		exit 1
	fi

	echo "==> signature (paste into the app store upload form)"
	openssl dgst -sha512 -sign "${KEY}" "${TARBALL}" | openssl base64 -A
	echo
fi

echo
echo "==> done: ${TARBALL}"
echo "    sidecars: ${SOURCE_SIDECAR}"
echo "             ${SOURCE_MANIFEST_SIDECAR}"
echo "    publish all three versioned assets together and keep the sha256 output above."
echo "    submit the app tarball URL at https://apps.nextcloud.com/developer/apps/releases/new"
