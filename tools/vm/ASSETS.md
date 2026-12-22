# asset-auslieferung und abnahme

`assets/vm/` wird vom reproduzierbaren rezept erzeugt und nicht committed. Der webserver muss
die dateien unter der nextcloud-app-origin direkt ausliefern; ein php-proxy ist nicht vorgesehen.

## http-anforderungen

- `manifest.json`, `sdk/<content-hash>/...`, `kernel-<hash>.wasm`,
  `alpine-<version>-<hash>.erofs` und das data-template müssen mit `200` sowie bei range-requests
  mit korrektem `206` und `Content-Range` antworten.
- starke, stabile etags und die tatsächliche bytegröße müssen auch mit `?kwb=<n>` stimmen. Die
  query verändert den inhalt nicht. `erofs`, `wasm` und sdk-dateien dürfen nicht content-encoded
  werden; range-requests dürfen nicht auf eine html-fehlerseite umgeleitet werden.
- content-adressierte dateien können mit langen immutable-cache-headern ausgeliefert werden.
  `manifest.json` und html brauchen dagegen eine revalidation, damit ein update nicht am cache
  hängen bleibt. Same-origin benötigt kein cors; externe image-hosts sind nicht Teil des designs.
- vor dem release sind diese header mit dem tatsächlich verwendeten webserver zu prüfen. Der
  `PageController` kontrolliert nur die html-response und kann range-/cache-header nicht ersetzen.

## release- und browser-abnahme

`make test` und `make build` ersetzen keine echte vm-abnahme. Vor einem produktiven release
sind mit dem erzeugten tarball und echten assets mindestens durchzuführen:

1. app-start und normaler chat mit vm aus, ohne manifest, mit blockiertem zweit-tab und in einem
   nicht unterstützten browser;
2. chrome/edge 137+, firefox 153+ und safari 27+ (inkl. ios/ipados 27) auf nextcloud 34–36:
   jspi/memory64, opfs, navigator.locks, csp, coop/coep, boot mit 1/2 cpus, exec, pty,
   resize, strg-c und focus;
3. zwei benutzer und zwei browser-profile: getrennte disk-/lock-/snapshot-namen; reload erhält
   den workspace, ein anderes gerät erhält keine kopie;
4. echte programme ohne netz inklusive pip/virtualenv/nano, `/workspace → /data/workspace`,
   opfs-quota/lock/formatfehler ohne ram-fallback, zehn parallele boots mit genau einem kernel;
5. snapshot/commit-fehler, restore mit verändertem kernel/disk/device, 2048/4096-mib-verhalten,
   kompatible image-updates mit erhaltenem workspace und kontrollierte neustarts ohne datenverlust;
6. echte WISP-verbindungen: server-seitige zielpolitik, csp-reload und half-close/reset gemäß
   `NETWORK.md`; es gibt keine browser-seitige host/port-allowlist mehr;
7. binär identische import/export-dateien, etag-konflikte, symlinks, `..`, nicht reguläre dateien,
   50-mib-grenze und abort ohne temporärdatei;
8. boot-, exec-, snapshot- und restore-zeiten auf referenzhardware protokollieren. Zielwerte sind
   boot möglichst unter 5 s und einfacher befehl nach bereitschaft im sub-sekunden-bereich;
   abweichungen werden gemessen und dokumentiert, nicht als garantie umformuliert.

Der große kernel-/image-build und diese browser-/netzwerk-tests sind in der aktuellen
arbeitsumgebung nicht allein durch unit-tests oder synthetische tarballs ersetzt.

**offener release-blocker:** `tools/vm/test.sh` und `build-release.sh` führen keinen
echten browser-smoke aus und behaupten auch keinen. Die obige browser-matrix muss vor
einem produktiven release manuell auf der Ziel-hardware abgearbeitet und protokolliert
werden.
