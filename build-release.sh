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

# Save migration history before clean removes assets/vm. An initial release
# without any previous manifest needs the same explicit opt-in as make vm-assets.
previous="${PREVIOUS_MANIFEST:-}"
if [[ -f assets/vm/manifest.json ]]; then
	previous="${PWD}/.cache/vm-release-previous-manifest.json"
	mkdir -p .cache
	cp assets/vm/manifest.json "$previous"
elif [[ -z "$previous" && "${VM_ALLOW_INITIAL_R4:-0}" != 1 ]]; then
	echo "initial release requires VM_ALLOW_INITIAL_R4=1; updates require PREVIOUS_MANIFEST" >&2
	exit 1
fi

# A release is always tested and rebuilt from clean generated directories.
# The VM recipe is intentionally separate from the quick `make build` path.
echo "==> testing"
make --no-print-directory test
echo "==> cleaning generated assets"
make --no-print-directory clean
echo "==> building pinned VM assets"
if [[ -n "$previous" ]]; then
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
tar -czf "${TARBALL}" -C "${BUILD_DIR}" "${APP_ID}"

echo "==> verifying archive layout, VM assets and licenses"
python3 tools/vm/release_check.py "${TARBALL}" "${APP_ID}" "${VERSION}"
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
echo "    upload it somewhere stable (a GitHub release asset works) and"
echo "    submit the URL at https://apps.nextcloud.com/developer/apps/releases/new"
