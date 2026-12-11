# Anbindung Tragweite an den Bank-Hub (Version 1)

Stand 11.12.2026. Für das Projekt Tragweite (Repository `portfolio`).

## Kurz gesagt

Tragweite liest die Bankdaten **direkt aus dem Bank-Hub**: gleiche Supabase-Datenbank, gleiches App-Kennwort. Ein kleines
Modul des Bank-Hubs lädt Konten, Kontostände und Umsätze und entschlüsselt sie im Browser. Tragweite braucht dafür nur die
Schlüssel, die es aus dem Kennwort ohnehin hat (`token` und `aes`). Am Bank-Hub ist nichts weiter einzustellen, und die
Datenbank sieht weiterhin nur Unlesbares.

- Modul: `https://signbotsgitti.github.io/bankhub/lib/anbindung-v1.js`
- Aufruf: `bankhubLaden({ token, aes })` liefert alles; `fuerTragweite(daten, { konten })` bringt es in die Form des
  Tragweite-Datenstands (`konten`, `tage`, `zaehlung`, `bankdaten`).
- Bank-Hub-App (Freigaben, Konten ansehen): https://signbotsgitti.github.io/bankhub/

## Voraussetzungen

- Der Bank-Hub ist in der Bank-Hub-App mit **demselben Kennwort** eingerichtet (ist er seit 10.12.2026).
- Tragweite läuft unter derselben Adresse `https://signbotsgitti.github.io/`. Damit erlaubt die vorhandene
  Sicherheitsrichtlinie das Modul (`script-src 'self'`), und `connect-src https://*.supabase.co` deckt die Abfragen ab.
  An der Richtlinie muss nichts geändert werden.
- Depots liefert der Bank-Hub nicht (PSD2 umfasst nur Zahlungskonten). Depotbestände kommen weiter über Hibiscus.

## Einbinden

Dynamisch laden, damit Tragweite ohne Netz weiterläuft (der Service Worker von Tragweite speichert nur Dateien unter
`/portfolio/`; das Modul liegt unter `/bankhub/`):

```js
async function bankhubDaten(keys) {
  let hub;
  try { hub = await import("/bankhub/lib/anbindung-v1.js"); }
  catch { return null; }                                   // offline: ohne Bankdaten aus dem Hub weiter
  return hub.bankhubLaden({ token: keys.token, aes: keys.aes, seit: "2026-01-01" });
}
```

`keys` ist das Ergebnis von `keysFromMaster(master)` aus `public/lib/crypto.js`, also dasselbe, was Tragweite für
`pf_get`/`pf_put` nutzt. Getestet ist genau dieser Weg: eine Seite unter `/portfolio/` mit der Sicherheitsrichtlinie und
der `crypto.js` von Tragweite (Fassung 2.1.0) lädt das Modul und entschlüsselt die Daten.

## `bankhubLaden(optionen)`

| Option | Bedeutung |
|---|---|
| `token` | Geräte-Token aus dem Kennwort (Pflicht) |
| `aes` | AES-Schlüssel aus dem Kennwort (Pflicht) |
| `seit` | nur Umsätze ab diesem Buchungstag, `"JJJJ-MM-TT"`; ohne Angabe alle (der Hub hat Umsätze ab 2. Januar 2026) |
| `fortschritt` | `(n, gesamt) => …` – wird beim Entschlüsseln der Umsätze aufgerufen, für eine Fortschrittsanzeige |

Antwort:

```js
{
  schnittstelle: "bankhub-anbindung/1",
  stand: "2026-12-11T07:30:00.000Z",
  eingerichtet: true,               // false: Bank-Hub noch nicht eingerichtet – dann sind die Listen leer
  freigaben: [ { bank: "Consorsbank", kontoart: "privat", status: "AUTHORIZED", gueltig_bis: "2027-06-07T…",
                 letzter_abruf: "2026-12-11T04:23:41…", letzter_fehler: null, konten: 9 } ],
  konten: [ {
    konto_id: "WwpbCiJhY2NvdW50Ii…",   // feste Kennung, bleibt über neue Freigaben gleich – zum Merken der Auswahl
    iban: "DE11500105170000001234", name: null, produkt: "Girokonto", waehrung: "EUR", art: "CACC",
    bank: "Consorsbank", kontoart: "privat",
    freigabe: { bank, kontoart, status, gueltig_bis, letzter_abruf, letzter_fehler },
    saldo: { betrag: "1234.56", waehrung: "EUR", art: "CLBD", stichtag: null, abgerufen_am: "2026-12-11T04:23:41.000Z", roh: [ … ] }
  } ],
  umsaetze: [ {
    id: "64bf8dbb…c121-1",              // feste Kennung des Umsatzes
    konto_id: "WwpbCiJhY2NvdW50Ii…", iban: "DE11500105170000001234",
    buchungstag: "2026-12-08", valuta: "2026-12-08",
    betrag: "480.00", waehrung: "EUR", richtung: "eingang",   // Betrag als Text, Ausgang mit Minus
    gegenpartei: { name: "Hausverwaltung Muster", iban: "DE02120300000000202051" },
    verwendungszweck: "Rechnung 2026-117", buchungsart: null,
    eigenes_gegenkonto: false,          // true: Gegenkonto ist eines der Konten im Bank-Hub
    roh: { … }                          // Buchung im Format von Enable Banking
  } ],
  uebersprungen: 0                      // Einträge, die sich nicht entschlüsseln ließen (sollte 0 sein)
}
```

Die Felder der Umsätze sind dieselben wie bei der Abholstelle für signbot (`bankhub-lieferung`), dazu
`eigenes_gegenkonto`. Nur gebuchte Umsätze; aufsteigend nach Buchungstag.

Fehler:

| Fehler | Bedeutung |
|---|---|
| `e.code === "PT401"` | Kennwort passt nicht zur Datenbank |
| `e.name === "OperationError"` | Daten lassen sich mit diesem Kennwort nicht entschlüsseln |
| `TypeError` ohne `e.status` | keine Verbindung |
| `e.name === "AbortError"` | keine Antwort innerhalb von 60 Sekunden |

## `fuerTragweite(daten, optionen)` – Form des Datenstands

Bringt das Ergebnis in die Form, die der Datenstand von Tragweite für Konten und Entnahmen nutzt:

```js
const teil = hub.fuerTragweite(daten, { konten: plan.bankhubKonten });  // Liste von konto_id
// teil = {
//   konten: [ { name: "Girokonto", bank: "Consorsbank", nr: "…1234", saldo: 1234.56, saldoDatum: "2026-12-11 05:23:41" } ],
//   tage:   [ { d: "2026-12-01", raus: 50, rein: 0 }, … ],
//   zaehlung: { buchungen: 3, dubletten: 0, umbuchungen: 1, wertpapiere: 1 },
//   bankdaten: "2026-12-11T05:23:41"
// }
```

| Option | Bedeutung |
|---|---|
| `konten` | `konto_id` der Konten, die in Tragweite zum Vermögen zählen (Pflicht) |
| `seit` | Tagessummen erst ab diesem Tag |
| `wertpapier` | regulärer Ausdruck für Wertpapiergeschäfte; Standard `/\b(effekten|wertpapier)/i` auf Buchungsart und Verwendungszweck |

Gezählt wird je Tag, was die gewählten Konten verlässt (`raus`) und was hereinkommt (`rein`):

- **Nicht gezählt:** Überweisungen zwischen den gewählten Konten (erkannt an der IBAN der Gegenpartei) und
  Wertpapiergeschäfte.
- **Gezählt:** Überweisungen an eigene Konten **außerhalb** der Auswahl. Das Geld verlässt dann das Vermögen in Tragweite,
  zum Beispiel vom Consors-Verrechnungskonto auf das Girokonto für den Haushalt.
- Doppelte Buchungen erkennt schon der Bank-Hub; `dubletten` ist deshalb immer 0.
- Zeiten in deutscher Ortszeit (`saldoDatum` wie `"2026-12-07 18:00:00"`), Beträge in Euro als Zahl.

Die Ausgabe enthält, wie der Datenstand von Tragweite, keine IBANs, keine Empfänger und keine Verwendungszwecke. Das volle
Ergebnis von `bankhubLaden` (mit IBANs und Buchungstexten) sollte Tragweite nur im Speicher halten und nicht ablegen.

## Vor dem Umstellen prüfen

Diese Punkte sind nicht abgesichert und gehören ins Tragweite-Projekt, bevor die Tagessummen aus dem Hub die aus Hibiscus
ersetzen:

1. **Regeln abgleichen.** `fuerTragweite` folgt dem, was Tragweite anzeigt („ohne Überweisungen zwischen eigenen Konten,
   Wertpapiergeschäfte und doppelte Buchungen“). Die genauen Regeln des Programms auf dem Surface (welche Konten, woran
   es Wertpapiergeschäfte und Umbuchungen erkennt) waren beim Bau nicht einsehbar. Am besten beide Quellen einen Monat
   nebeneinander vergleichen.
2. **Commerzbank:** Bei der Commerzbank fehlt die IBAN der Gegenpartei meistens (Test Dezember 2026: in 6–11 % vorhanden).
   Umbuchungen von oder zu Commerzbank-Konten werden dann nicht als Umbuchung erkannt und zählen als Entnahme oder Zufluss.
   Das signbot-Konto gehört nicht ins Vermögen von Tragweite.
3. **Wertpapiergeschäfte bei Consors:** Ob „Effekten“ und „Wertpapier“ alle Wertpapierbuchungen treffen, an echten
   Daten prüfen; sonst eigenes Muster über `wertpapier` mitgeben.

## Leistung

Entschlüsselt wird beim Laden alles, was `seit` umfasst. Gemessen: 2.000 Umsätze aus 400 täglichen Abrufen in etwa
0,6 Sekunden auf einem Rechner; auf dem iPhone ist mit einem Mehrfachen zu rechnen. Für die Entnahmen des Jahres reicht
`seit: "<Jahr>-01-01"`.

## Zeitlicher Ablauf

Der Bank-Hub holt die Banken täglich um 04:23 UTC ab (05:23 Uhr Winterzeit). Tragweite kann beim Öffnen laden. Das Feld
`freigaben[].gueltig_bis` zeigt, wann eine Bank neu freigegeben werden muss. Der Bank-Hub erinnert selbst per ntfy
14 Tage vorher.

## Version

`anbindung-v1.js` bleibt in Aufruf und Feldern stabil. Neue Felder können dazukommen. Was Aufrufer anpassen müssten,
kommt als `anbindung-v2.js`; die Version 1 bleibt dann bestehen.
