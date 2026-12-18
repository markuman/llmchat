# wisp-betrieb und netzwerk-grenzen

die browser-allowlist ist nur die eine hälfte der egress-kontrolle. der wisp-endpunkt muss
ebenfalls gehärtet werden; ein öffentlich erreichbarer open relay ist nicht zulässig. die
browser-policy und die server-policy müssen gemeinsam fail-closed sein.

## pflicht für den endpunkt

- nur die nextcloud-origin und die tatsächlich autorisierten benutzer zulassen; keine anonymen
  oder beliebigen origins, keine weitergabe von nextcloud-cookies/requesttoken an den guest;
- ausgehende verbindungen serverseitig auf die konfigurierten ziele, ports 80/443 und tcp
  beschränken. dns-aufösung, redirects und jede weitere verbindung ebenfalls prüfen;
- lokale/link-local/private netze und metadata-endpunkte sperren, sofern sie nicht ausdrücklich
  für einen eigenen betrieb freigegeben wurden; dns-rebinding und auflösungswechsel berücksichtigen;
- tls zum wisp-endpunkt mit gültigem zertifikat, verbindungslimits, timeouts, logging ohne
  guest-inhalte und missbrauchs-/ratenlimits betreiben;
- keine udp-/quic-weiterleitung für dieses release. die browser-policy verlangt tcp und exakt
  `hostname:80` oder `hostname:443`; sie ist keine inhaltskontrolle.

## half-close und reset

mit den tatsächlich ausgelieferten `curl`-, `wget`-/python-versionen sind beide richtungen zu
testen: client-half-close nach request-body, server-half-close nach response-body, vorzeitiger
reset während upload/download und abbruch durch den browser. Ein reset darf nicht als erfolgreicher
vollständiger transfer gelten. Die erwarteten fehler und die behandlung von `EINTR`, `EPIPE`,
`ECONNRESET` und timeouts sind im deployment-runbook festzuhalten; ein automatischer retry ist
nicht Teil der dateibridge.

## grenzen der aussage

sni und http-host werden vom guest kontrolliert. `connectByName` verhindert das verbinden zu
einem anderen, nicht freigegebenen namen, aber keine inhaltsprüfung oder vollständige verschleierungs-
erkennung. ech, guest-doh oder ein kompromittierter erlaubter endpunkt können weitere namen
verbergen. der wisp-betreiber löst namen selbst auf; browser und proxy können verschiedene adressen
erhalten. die allowlist ist daher keine garantie gegen jede verschleierung. tls-zertifikatsprüfung
bleibt aufgabe des guest-programms.
