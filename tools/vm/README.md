# reproduzierbare vm-build-rezepte

hier liegen nur quellen, pins und rezepte. `unkernel.wasm`, erofs-images, apks,
npm-tarballs und native test-binaries werden nicht committed. Betriebs- und abnahme-hinweise
stehen in `NETWORK.md` und `ASSETS.md`.

## start

```bash
# kurze prüfung ohne toolchain-downloads
VM_SOURCE_CHECK_ONLY=1 VM_WORK_DIR=/tmp/vm-check tools/vm/build.sh /tmp/vm-out

# syntax-, python- und native transfer-tests
tools/vm/test.sh

# vollständiger build; output muss leer sein
VM_WORK_DIR=/tmp/vm-build tools/vm/build.sh assets/vm

# alles noch einmal aus leerem cache und leerem output vergleichen
VM_CLEAN=1 VM_WORK_DIR=/tmp/vm-build-2 tools/vm/build.sh /tmp/vm-out-2
python3 tools/vm/manifest.py --verify /tmp/vm-out-2/manifest.json
```

`VM_SOURCE_CHECK_ONLY=1` prüft codeload-sha256, den unabhängig nachgerechneten git-tree
`ecc1c4fcebf955ad15b9db58897444e82f6dc545` und die js- sowie kernel-patch-quellen des
sync-fixes. Der vollständige build verwendet commit
`6a1d57d906d10a1d6b4e31a3ecdf89b8e0e6640e` (`js: make sync() wait until the guest's
sync has ended (#340)`), nicht das ältere release `0.3.0-261211-8c60aa6`.

voraussetzungen: linux x86_64 oder aarch64, netz und viel platz/Zeit (allein der
LLVM-download ist etwa 2 GB; kernel-, LLVM- und quellarchive kommen dazu). Das script
prüft die übrigen host-tools und lädt zig 0.16.0, node 24.20.0, pnpm 12.14.0,
LLVM 22.1.8, Binaryen 133 und Emscripten 6.0.13 mit festem sha256. `bc` kommt aus
einem gepinnten statischen busybox. die LLVM-binärdatei benötigt zur laufzeit
`libxml2.so.2` und dessen abhängigkeiten; auf systemen mit nur `libxml2.so.16`
muss eine passende compat-laufzeit etwa per `LD_LIBRARY_PATH` bereitgestellt
werden, ein symlink auf die andere ABI ist ungültig. Versionen der nicht zentral
gepinnten host-tools (etwa meson, ninja und e2fsprogs) stehen in
`manifest.build_host`; für einen bytevergleich müssen sie ebenfalls gleich sein.
upstream-`git am` läuft im build mit `commit.gpgsign=false`; geerbte
`GIT_CONFIG_PARAMETERS` sowie globale/systemweite git-config werden neutralisiert,
die globale konfiguration selbst bleibt unverändert. home-, npm-/pnpm- und
zig-caches sowie sämtliche XDG-verzeichnisse liegen im work-verzeichnis statt im
user-home oder unter `/run/user`; geerbte npm-/pnpm-config wird entfernt.

## build-ablauf

1. alle downloads gegen `inputs.env` und `packages.lock` prüfen;
2. unkernel-archiv entpacken und dessen git-tree nachrechnen; danach wird der
   versionierte `patches/read-ahead-test-sync.patch` angewendet, der nur die
   race-anfällige test-assertion synchronisiert und keinen produktcode ändert;
3. gepinnte toolchain bereitstellen und `setup.sh --check` ausführen;
4. UP- und SMP-kernel mit JIT, datadisk und base-bundle bauen (`KW_SMP=1`, `KW_VK=0`, `KW_VA=0`);
5. `test/block.test.ts`, den von obuild verlangten virgl-renderer und `kwroot.erofs` bauen;
6. sdk mit Version `0.3.0-261213-6a1d57d` bauen und typen prüfen (diese build-version
   ist kein upstream-release; kernel, image und template kommen ausschließlich aus dem manifest);
7. echten vm-smoke-test mit datadisk, ohne netz und mit reboot ausführen;
8. nach `npm pack` den content-hash über alle dateien in `dist/` berechnen und das
   komplette verzeichnis unverändert nach `assets/vm/sdk/<content-sha256>/` kopieren;
9. notices, corresponding source und manifest erzeugen und alles nachprüfen.

Der smoke-test verlangt die wasm-imports `wasm_sync_begin` und `wasm_sync_end`,
`sync() === true` und einen positiven JS-sync-zähler. Er prüft außerdem echte
`python3`/`bash`/`jq`/`curl`/`pip3`/`virtualenv`/`nano`, eine echte virtualenv mit pip,
`/workspace`, binäre transfers, symlink-abwehr, fehlendes eth0, persistenz einschließlich
unveränderter dateimodi und einen zweiten boot mit nachgewiesenen 2 CPUs und 4096 MiB.

## custom-image

`image/build.sh` wird als `guest/distro/kwroot/build.sh` in den extrahierten
upstream-baum kopiert. Es verwendet das gepinnte Alpine-3.24.4-aarch64-minirootfs und
installiert 53 apks offline aus `packages.lock`; apk führt dabei die paketskripte aus
und schreibt die paketdatenbank. Die direkte auswahl ist python3 3.14.11, bash 5.3.9,
jq 1.8.2, curl 8.23.0, py3-pip 26.1.2, py3-virtualenv 21.3.3, nano 9.4 sowie
doas/sudo-shim; alle abhängigigkeiten sind ebenfalls mit version, sha256, origin und
aports-commit gepinntert.

- `/workspace` ist ein symlink auf `/data/workspace`.
- `llmchat-vm-init` läuft aus `/etc/inittab` vor `kwbox tty login` und `kwbox tty serve`.
  Es verlangt einen echten /data-mount, legt fehlende workspace-verzeichnisse als
  `1000:1000` an und testet schreiben als uid 1000. Bei falschem typ, falschem owner
  oder fehlender schreibberechtigung stoppt es die VM. Bestehende dateien und ihre
  rechte werden nie rekursiv verändert.
- Der upstream-curl-shim wird entfernt; `/usr/bin/curl` ist das echte paket.
- `KW_DISTRO_HINT=0` ist absichtlich gesetzt: ohne einen trace mit persistenter
  datadisk wird kein ungemessener boot-prefetch-hint erfunden. Das image ist damit
  funktional, aber nicht nachträglich als layout-optimiert zu bezeichnen.

## transfer-helper

```text
llmchat-vm-file import RELATIVER_PFAD 0|1 ERWARTETE_BYTES < stdin   # als root; neue datei 1000:1000, mode 600
llmchat-vm-file export RELATIVER_PFAD > stdout
llmchat-vm-file stat RELATIVER_PFAD > metadata       # SIZE MTIME_SEC MTIME_NSEC, keine dateibytes
```

der worker übergibt den pfad relativ zum workspace, ohne führendes `/workspace/`.
0 veröffentlicht exklusiv per `linkat`+`unlinkat`, 1 erst nach vollem empfang per
`renameat`. Zielverzeichnisse müssen existieren. Jede komponente wird mit `openat`
und `O_NOFOLLOW` über dirfds aufgelöst; absolute pfade, `.`/`..`, leere komponenten,
symlinks und nicht reguläre dateien werden abgelehnt. Limit sind 50 MiB pro datei.

exit-codes: 0 ok, 1 pfad/ein-ausgabe-fehler, 2 usage, 3 zu groß, 4 ziel vorhanden,
5 erwartete bytegröße nicht erreicht oder überschritten. Import veröffentlicht erst nach
exakt `ERWARTETE_BYTES` plus EOF; frühzeitiges EOF und überschuss werden verworfen.
Import gibt nichts aus, export ausschließlich rohe bytes, stat ausschließlich die
metadaten-zeile. Bei einem export-fehler verwirft der worker teilausgabe. sha-256 und
generation errichtet der worker.
Signal-handler entfernen eine nicht veröffentlichte temporärdatei. Wie in `vm.md`
beschrieben, ist dies keine sandbox gegen bereits gleichzeitig laufenden gast-code.

## manifest, migration und quellen

`manifest.json` enthält dateinamen, bytegrößen und sha256 für sdk, kernel, image,
datadisk-template, notices und corresponding source sowie sdk-/kernel-/base-versionen,
ABI, fingerprints, `kw-distro`, `kw-image`, `diskformat`/`disk_format: r4` und die
migrationsart. die ABI ist auf `KW_ABI_VERSION 7` des gepinnten upstream-stands
festgelegt; abweichende header-/distro-versionen brechen schon den build ab.
`sdk_module` zeigt auf `sdk/<content-sha256>/web.mjs`; `sdk_files` listet
jede datei genau dieses baums mit bytes und sha256, einschließlich relativer chunks und
`new URL`-assets. Der volle 64-stellige verzeichnis-hash ist ein fortlaufender sha256
über die sortierten einträge `relativer-pfad + NUL + roher datei-sha256`. Er ändert sich
mit jeder sdk-datei, aber nicht mit mtimes oder kopier-reihenfolge. Genau ein
hash-verzeichnis ist erlaubt; das alte feste `sdk/web.mjs` und mehrere/stale versionen
werden abgelehnt.
Das sdk-tgz bleibt als build-metadatum erhalten, wird aber nicht deployet. Die flachen
client-felder (`manifest_version`, `sdk_version`, `kernel_version`, `base_version`,
`abi_version`, `kernel`, `image`, `data_disk_template`, `sdk_module`) und die ausführlichen
build-metadaten werden beide mit hashes abgeglichen. `--verify` rechnet alle asset-hashes,
den sdk-tree-hash und die vollständigkeit aller sdk-dateien nach, zusätzlich jede datei
im corresponding-source-archiv gegen `corresponding-source-manifest.json`. Mit
`python3 tools/vm/manifest.py --sdk-hash DIST` lässt sich der verzeichnis-hash einzeln
berechnen. `--verify` prüft weiterhin gegen den vollständigen rohen VM-output in `assets/vm/`.

## release-assets und prüfung

`corresponding-source.tar.gz` und `corresponding-source-manifest.json` werden weder per
rsync deployed noch in das app-tarball gepackt. `build-release.sh` kopiert sie stattdessen
als separate versionierte release-assets neben das tarball:

- `build/llmchat-<version>-corresponding-source.tar.gz`
- `build/llmchat-<version>-corresponding-source-manifest.json`

für version 4.0.0 lautet der vollständige check damit:

```bash
python3 tools/vm/release_check.py \
  build/llmchat-4.0.0.tar.gz llmchat 4.0.0 \
  build/llmchat-4.0.0-corresponding-source.tar.gz \
  build/llmchat-4.0.0-corresponding-source-manifest.json
```

die beiden sidecar-pfade sind ein optionales paar für eigenständige tarball-checks; der
release-build übergibt immer beide. Fehlt eine datei oder stimmen bytegröße/sha256 nicht
mit den rollen `corresponding-source` und `source-manifest` in `assets/vm/manifest.json`
überein, bricht der check ab. Er öffnet außerdem das externe quellarchiv und wendet die
nested-secret-regeln an. Dieselben dateinamen im app-tarball werden abgelehnt.

Das komprimierte app-tarball ist hart auf standardmäßig 134217728 bytes (128 MiB)
begrenzt. `TARBALL_MAX_BYTES` überschreibt das limit als nichtnegative ganze bytezahl;
die sidecars haben eigene größen-/hash-checks:

```bash
TARBALL_MAX_BYTES=134217728 ./build-release.sh --no-sign
sha256sum \
  build/llmchat-4.0.0.tar.gz \
  build/llmchat-4.0.0-corresponding-source.tar.gz \
  build/llmchat-4.0.0-corresponding-source-manifest.json
```

alle drei versionierten dateien zusammen veröffentlichen und die sha256-ausgabe des
builds als release-nachweis aufbewahren. `release_check.py` lässt unveränderte assets
(`migration: "none"`) sowie einen vollständig belegten kompatiblen image-update
(`migration: "compatible"`) zu. `kernel-update`, `new-root-overlay` und
`new-disk-format` bleiben release-blocker.

Ein rebuild mit vorhandenem `assets/vm/manifest.json` verlangt einen explizit angegebenen,
außerhalb von `assets/` gespeicherten vorgänger. Es wird nichts still aus dem checkout als
history kopiert:

```bash
VM_ALLOW_INITIAL_R4=1 make vm-assets       # nur initial
PREVIOUS_MANIFEST=/pfad/alte.json make vm-assets
PREVIOUS_MANIFEST=/pfad/alte.json ./build-release.sh --no-sign
```

`npm run vm:assets` delegiert ebenso an `make vm-assets`.

## migrationsplan

```bash
# migrationsplan ohne daten zu verändern
python3 tools/vm/migration.py altes-manifest.json neues-manifest.json

# beim build die art aus dem vorgänger ableiten
PREVIOUS_MANIFEST=altes-manifest.json VM_WORK_DIR=/tmp/vm-build tools/vm/build.sh assets/vm
```

Die regeln und fail-closed-grenzen stehen in `MIGRATION.md`. Das rezept löscht keine
alten disks, upper oder `discarded-*`-sicherungen.

`legal.py` erzeugt die paketnotices aus minirootfs und finalem apk-stand.
`corresponding-source.sh` enthält unkernel, linux, LLVM, zig, Emscripten,
virglrenderer, die rezepte und für jedes paket das verzeichnis am exakten aports-commit.
Es verwendet niemals bewegliches aports-`master`. `source_fetch.py` prüft lokale
patched und remote-quellen gegen die checksummen im jeweiligen `APKBUILD`; nicht
unterstützte quellen oder fehlgeschlagene prüfungen brechen den build ab, statt ein
unvollständiges archiv als `complete` zu markieren. bei HTTP 404 oder einem
netzwerkfehler darf zusätzlich der versionierte Alpine-distfiles-mirror liefern;
dabei gilt der APKBUILD-quellname einschließlich eines `::`-alias. dieselbe
APKBUILD-checksumme bleibt pflicht und die receipt nennt die tatsächlich verwendete
URL; remote-dateien werden bei wiederholung erneut geladen. `source_fetch.py --check-only`
prüft versionen, schemata, lokale dateien und checksummen-paare ohne remote-downloads.

`corresponding-source.sh` kopiert ausschließlich die explizite allowlist seiner build-rezepte,
`image/rootfs`, lizenzen und dokumentation; fehlende pflichtdateien oder symlinks in diesen
pfaden brechen vor downloads ab. Lokale caches, `.npmrc`, `.env`, `keys/`, `secrets/` und
andere arbeitsdateien werden nicht mitkopiert. `manifest.py --verify` wendet die secret-name-
regeln zusätzlich auf jeden member unter `tools-vm/` im nested archiv an; `release_check.py`
öffnet das externe archiv bei übergebenen sidecar-pfaden ebenfalls und prüft dieselben namen
unabhängig von den äußeren hashes.

## offene release-punkte

- `test.sh` und `build-release.sh` führen keinen echten browser-smoke aus. Unit-tests und
  synthetische tarballs sind kein browser-nachweis; die matrix in `ASSETS.md` bleibt ein
  manueller release-blocker.
- Das node-image ist per digest gepinnt, `PHP_IMAGE` und `PHP_PSALM_IMAGE` derzeit nur per
  tag. Meson, ninja, e2fsprogs und weitere host-tools werden in `manifest.build_host`
  protokolliert, aber nicht zentral gepinnt. Ein byteidentischer build auf beliebigen
  hosts ist damit nicht behauptet.
