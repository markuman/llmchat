#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# custom-distro für unkernel: tools/vm/build.sh kopiert dieses verzeichnis nach
# guest/distro/kwroot und ruft dann guest/build.sh distro kwroot. nicht direkt starten.
# das image bekommt echte, offline aus packages.lock installierte programme, den
# workspace-symlink sowie init-/transfer-helper; die ausgabe ist reproduzierbares erofs.
set -euo pipefail

. "$(dirname "$0")/../../lib/env.sh"
. "$guest/lib/stage.sh"
. "$guest/lib/image.sh"
. "$guest/distro/kwroot/pins.sh"
umask 022
here="$guest/distro/kwroot"

distro_unpack kwroot KWROOT
# wie im upstream-alpine: main aktiv, community nur lazy.
r="$stage/etc/apk/repositories"
grep '/community$' "$r" > "$stage/etc/kw-apk-lazy" || {
    echo 'kwroot: no community line in minirootfs' >&2
    exit 1
}
grep -v '/community$' "$r" > "$r.kw"
cat "$r.kw" > "$r"
rm "$r.kw"

# die upstream-alpine-konfiguration kommt vor der paketinstallation; ihre inittab
# startet für diesen zwischenbau noch keinen persistenz-helper.
install_tree "$guest/distro/alpine/rootfs" "$stage"
chmod 400 "$stage/etc/doas.d/kw-user.conf"
install_common "$stage"
echo hvc0 >> "$stage/etc/securetty"

mkdir "$stage/kw-apks"
count=0
while IFS=$'\t' read -r repo name version file sum origin commit license extra; do
    [[ -z $repo || $repo == \#* ]] && continue
    [[ -z ${extra:-} && $repo =~ ^(main|community)$ &&
       $name =~ ^[a-z0-9][a-z0-9+._-]*$ && $version =~ ^[a-zA-Z0-9._+-]+$ &&
       $file =~ ^[a-z0-9][a-z0-9+._-]*\.apk$ && $sum =~ ^[0-9a-f]{64}$ &&
       $origin =~ ^[a-z0-9][a-z0-9+.-]*$ && $commit =~ ^[0-9a-f]{40}$ &&
       -n $license ]] || {
        echo "kwroot: invalid packages.lock line: $repo $name $version $file" >&2
        exit 1
    }
    [[ $file == "$name-$version.apk" ]] || {
        echo "kwroot: package filename mismatch: $file != $name-$version.apk" >&2
        exit 1
    }
    fetch_verified "$KWROOT_APKS_URL/$repo/aarch64/$file" \
        "$dl/kwroot-apks/$file" "$sum"
    cp "$dl/kwroot-apks/$file" "$stage/kw-apks/$file"
    count=$((count + 1))
done < "$here/packages.lock"
[[ $count -gt 0 ]] || { echo 'kwroot: empty packages.lock' >&2; exit 1; }

# apk selbst installiert die gepinnten pakete im guest, inklusive skripten und
# paketdatenbank. nur die änderungen im oberen overlay kommen zurück in den stage.
gen=kwroot-apkgen
(KW_DISTRO_FORMATS=erofs KW_EROFS_COMPRESS=none KW_DISTRO_HINT=0 \
    distro_images "$gen" "$stage" "$KWROOT_TARBALL" "kwroot-$KWROOT_VERSION-apkgen") >/dev/null
u=/run/kw-lower/kw/tmp/upper
node "$guest/tools/vm-run.ts" "$base_bundle" "$distro_out/$gen.erofs" --timeout 600 \
    --get /tmp/kw-pkgs.tar="$distro_out/$gen.pkgs.tar" \
    --get /tmp/kw-gone="$distro_out/$gen.gone" "
    set -e
    [ -d $u ]
    t=\$(date +%s)
    sleep 1
    apk add -q --no-network --no-cache --force-non-repository /kw-apks/*.apk
    sed -i 's/><.*//' /etc/apk/world
    cd $u
    : > /tmp/kw-list
    : > /tmp/kw-gone
    find . -mindepth 1 ! -path './kw-apks*' | sort | while IFS= read -r p; do
        [ \$(stat -c %Z \"\$p\") -ge \$t ] || continue
        if [ -c \"\$p\" ]; then echo \"\$p\" >> /tmp/kw-gone; else echo \"\$p\" >> /tmp/kw-list; fi
    done
    tar -cf /tmp/kw-pkgs.tar --no-recursion --numeric-owner -T /tmp/kw-list" || {
    echo 'kwroot: offline package installation failed' >&2
    exit 1
}
rm -rf "$stage/kw-apks"
while read -r p; do rm -rf "${stage:?}/${p#./}"; done < "$distro_out/$gen.gone"
tar -xpf "$distro_out/$gen.pkgs.tar" -C "$stage" --no-same-owner
rm -f "$distro_out/$gen".{erofs,tar,id,pkgs.tar,gone}

# der upstream-curl-shim darf nicht über dem echten curl liegen.
rm -f "$stage/usr/local/bin/curl"
for tool in python3 jq curl pip3 virtualenv nano; do
    [[ -x $stage/usr/bin/$tool ]] || {
        echo "kwroot: real /usr/bin/$tool is missing after offline apk installation" >&2
        exit 1
    }
done
[[ -x $stage/bin/bash ]] || {
    echo 'kwroot: real /bin/bash is missing after offline apk installation' >&2
    exit 1
}

# erst jetzt kommt die inittab mit dem fail-closed persistenz-helper dazu.
install_tree "$here/rootfs" "$stage"
ln -s /data/workspace "$stage/workspace"
"${cc_guest[@]}" -o "$stage/usr/local/sbin/llmchat-vm-file" "$here/llmchat-vm-file.c"
chmod 755 "$stage/usr/local/sbin/llmchat-vm-file" "$stage/usr/local/sbin/llmchat-vm-init"
[[ $(readlink "$stage/workspace") == /data/workspace ]] || {
    echo 'kwroot: wrong /workspace symlink' >&2
    exit 1
}
install_user "$stage" /bin/bash wheel audio video input users
install_readme "$stage" alpine NAME='Alpine Linux (llmchat kwroot)' \
    USERLAND='musl, busybox, bash' PKG='apk add' MIRROR='Alpine' \
    AUTO=KW_AUTO_APK DISTRO=alpine REPO=https://github.com/markuman/llmchat

distro_images kwroot "$stage" "$KWROOT_TARBALL" \
    "kwroot-$KWROOT_VERSION-llmchat.2" "${user_owner[@]}"
