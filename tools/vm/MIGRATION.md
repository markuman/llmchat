# disk- und image-migration

`manifest.py` leitet den migrationsplan aus `--previous` ab; `migration.py ALT NEU`
zeigt denselben plan lesbar. das rezept migriert keine benutzerdaten selbst und
löscht niemals eine disk, ein upper oder `discarded-*`.

## historie ist pflicht

- ein update mit vorhandenem `assets/vm/manifest.json` braucht das vorherige
  manifest ausdrücklich als `PREVIOUS_MANIFEST` außerhalb von `assets/`.
  `make vm-assets` kopiert es vor dem löschen in eine temporäre cache-datei.
  das gilt auch, wenn tools neuer sind oder `--verify` fehlschlägt.
- `build-release.sh` verlangt denselben expliziten pfad und sichert die datei
  vor `make clean` in eine temporäre datei.
- ein direkter generator-aufruf für ein update braucht `--previous ALT.json`;
  `build.sh` nimmt dafür `PREVIOUS_MANIFEST=ALT.json`. fehlt die historie,
  bricht der build ab, statt ein initial-release vorzutäuschen.
- ein initialer r4-build ohne previous manifest braucht ausdrücklich
  `VM_ALLOW_INITIAL_R4=1`. der generator schreibt dann `initial_r4: true`.
  ohne opt-in oder ohne diesen nachweis ist das manifest ungültig.

```sh
# nur wenn noch kein assets/vm/manifest.json existiert:
VM_ALLOW_INITIAL_R4=1 make vm-assets
VM_ALLOW_INITIAL_R4=1 ./build-release.sh --no-sign

# direkter build in ein leeres ausgabeverzeichnis:
PREVIOUS_MANIFEST=/sicheren/ort/alt.json tools/vm/build.sh /leeres/ausgabe
VM_ALLOW_INITIAL_R4=1 tools/vm/build.sh /leeres/ausgabe   # nur initial
```

## plan- und client-werte

| alt → neu | plan-`type` | flaches client-`migration` | verbindliches verhalten |
| --- | --- | --- | --- |
| alle identitäten einschließlich kernel gleich, previous vorhanden | `none` | `none` | kein migrationsbedarf, keine snapshot-invalidierung. |
| nur kernel-hash anders | `kernel-update` | `kernel-update` | alter ram-snapshot ist inkompatibel; expliziter kernel-migrationspfad nötig. |
| gleiches `diskformat` und `kw-distro`, anderes `kw-image` | `compatible-image-update` | `compatible` | upper/work und `/data/workspace` bleiben; snapshots werden invalidiert und frisch gebootet. `upper=data` und neue lower-identität sind pflicht; safe-mode oder eine nicht abgeglichene apk-datenbank im upper bricht ab. |
| gleiches `diskformat`, anderes `kw-distro` | `new-root-overlay` | `new-root-overlay` | frisches upper/work, `/data/workspace` bleibt; altes upper bleibt als rollback. snapshots werden invalidiert. |
| anderes `diskformat` | `manual-export-import-required` | `new-disk-format` | fail-closed: platz und integrität prüfen, export/import ausdrücklich bestätigen; alte disk bleibt unverändert. |
| kein previous, explizites initial opt-in | `new-root-overlay` | `none` | nur mit `initial_r4: true`; snapshots werden invalidiert und ein neues upper wird ausdrücklich erzeugt. |

bei einem kernel- und image-wechsel zugleich gilt die jeweilige image-/overlay-regel;
`invalidate_snapshots` bleibt dabei wahr. `none` wird niemals aus einem plan mit
`kernel_changed: true` oder `invalidate_snapshots: true` abgeleitet. die einzige
initial-ausnahme ist der oben genannte, explizite `initial_r4`-fall.

`verify_manifest()` rechnet update-pläne aus den gespeicherten previous/new-identitäten
und kernel-hashes nach. fehlende, widersprüchliche oder unbekannte history wird
abgelehnt. vor jedem wechsel: jobs/transfers stoppen, `sync() === true` verlangen,
snapshots invalidieren und das neue kernel/image-paar zuerst ohne benutzerdisk testen.

## aktueller runtime-stand

der service akzeptiert `migration: "none"` und den einen fall `migration: "compatible"`:

- initial nur mit `initial_r4: true` und passender initial-`new-root-overlay`-policy;
- unveränderte updates mit previous-history, deren identitäten exakt zum manifest passen;
- kompatible image-updates mit vollständiger previous/new-history für diskformat, distro,
  image und kernel. workspace und root-overlay bleiben erhalten, alte ram-snapshots werden
  verworfen und der nächste zugang bootet frisch. der guest muss `upper=data` und die
  neue lower-identität melden; upstream-safe-mode bricht ab. eine vorhandene, nicht
  abgeglichene apk-datenbank im upper stoppt den start ebenfalls, statt paketstände
  still zu mischen.

`kernel-update`, `new-root-overlay`, `new-disk-format`, unbekannte werte und inkonsistente
compatible-historien werden vor worker-/disk-zugriff abgelehnt. das ist eine
fail-closed-grenze. diese fälle brauchen einen eigenen geprüften migrationspfad und eine
explizite benutzerbestätigung; ein neuer lower darf nicht still über eine unbekannte
upper-paketdatenbank gelegt werden.
