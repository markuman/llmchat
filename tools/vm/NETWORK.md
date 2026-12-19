# wisp-betrieb und netzwerk-grenzen

die VM hat keine browser-seitige host/port-allowlist mehr. netzwerk ist standardmäßig aus.
wer einen `wss://`-endpunkt konfiguriert, schickt den guest-verkehr über diesen WISP-server;
die zielpolitik liegt damit vollständig beim server und nicht in der Nextcloud-app.

## vertrauen und pflicht für den endpunkt

der operator muss den endpunkt selbst härten. ein öffentlich erreichbarer open relay ist
nicht zulässig. insbesondere gehören dazu:

- nur die nextcloud-origin und die tatsächlich autorisierten benutzer zulassen; keine anonymen
  oder beliebigen origins, keine weitergabe von nextcloud-cookies/requesttoken an den guest;
- ausgehende verbindungen serverseitig auf die eigenen regeln für ziele, ports und protokolle
  beschränken. dns-aufösung, redirects und jede weitere verbindung ebenfalls prüfen;
- lokale/link-local/private netze und metadata-endpunkte sperren, sofern sie nicht ausdrücklich
  für einen eigenen betrieb freigegeben wurden; dns-rebinding und auflösungswechsel berücksichtigen;
- tls zum wisp-endpunkt mit gültigem zertifikat, verbindungslimits, timeouts, logging ohne
  guest-inhalte und missbrauchs-/ratenlimits betreiben;
- udp/quic nur weiterleiten, wenn das ausdrücklich gewollt und serverseitig abgesichert ist.

die app prüft weiterhin, dass die URL `wss:` verwendet, keine credentials oder fragments enthält
und dass bei aktivem WISP eine URL vorhanden ist. das ist eine konfigurationsprüfung, keine
ziel-filterung. der WISP-betreiber sieht zielnamen, ports und unverschlüsselte HTTP-inhalte;
TLS vom guest bleibt ende-zu-ende. nutze nur einen server, dem du diese sichtbarkeit und seine
zielpolitik vertraust.

## half-close und reset

mit den tatsächlich ausgelieferten `curl`-, `wget`-/python-versionen sind beide richtungen zu
testen: client-half-close nach request-body, server-half-close nach response-body, vorzeitiger
reset während upload/download und abbruch durch den browser. Ein reset darf nicht als erfolgreicher
vollständiger transfer gelten. Die erwarteten fehler und die behandlung von `EINTR`, `EPIPE`,
`ECONNRESET` und timeouts sind im deployment-runbook festzuhalten; ein automatischer retry ist
nicht Teil der dateibridge.

## grenzen der aussage

sni und http-host werden vom guest kontrolliert. der WISP-server muss seine regeln daher gegen
die tatsächlich ausgehenden verbindungen und nicht nur gegen eine browser-seitige liste prüfen.
ECH, guest-DoH oder ein kompromittierter endpunkt können weitere namen verbergen. der
WISP-betreiber löst namen selbst auf; browser und proxy können verschiedene adressen erhalten.
tls-zertifikatsprüfung bleibt aufgabe des guest-programms.
