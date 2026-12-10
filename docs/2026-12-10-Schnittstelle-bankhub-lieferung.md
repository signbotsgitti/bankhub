# Schnittstelle `bankhub-lieferung` (Version 1)

Stand 10.12.2026. Für Apps, die beim Bank-Hub Kontoumsätze abholen, zum Beispiel signbot.

## Kurz gesagt

Der Bank-Hub holt jeden Morgen die Umsätze der eigenen Konten bei den Banken ab. Jede App, die im Bank-Hub als
**Empfänger** angelegt ist, kann die Umsätze der ihr zugeordneten Konten bei einer festen Adresse abholen. Sie braucht
dafür nur ihren **Zugangscode**. Die App holt selbst ab; der Bank-Hub schickt nichts von sich aus.

- Adresse: `https://onxycnqqpagczkeucfmn.supabase.co/functions/v1/bankhub-lieferung`
- Zugang: Kopfzeile `x-bankhub-code: bhl_…` (47 Zeichen, steht nur bei der App, nie im Bank-Hub)
- Antwort: JSON, Zeichensatz UTF-8
- Weiterblättern: über die Marke `nach` (Zahl), die jede Antwort als `weiter` zurückgibt

## Zugangscode

- Den Code erzeugt die Bank-Hub-App beim Anlegen des Empfängers und zeigt ihn **genau einmal** an.
- Er gehört **auf den Server** der App, zum Beispiel als Supabase-Secret `BANKHUB_CODE` einer Edge Function. Er darf nicht
  in Browser-Code, nicht in ein Repository und nicht in Protokolle.
- Abholen nur vom Server aus. Die Adresse erlaubt keine Aufrufe aus dem Browser (keine CORS-Freigabe).
- Geht der Code verloren oder soll er gewechselt werden: In der Bank-Hub-App den Empfänger löschen und neu anlegen.
  Der alte Code gilt dann sofort nicht mehr. Der neue Empfänger bekommt den bisherigen Verlauf noch einmal, mit denselben `id`s;
  Dubletten erkennt die App also über die `id` (siehe unten). Die Marke beginnt dann wieder bei `0`.

## Aufruf

```
GET https://onxycnqqpagczkeucfmn.supabase.co/functions/v1/bankhub-lieferung?nach=0&max=500
x-bankhub-code: bhl_…
```

Statt GET geht auch `POST` mit dem Rumpf `{"nach": 0, "max": 500}`.

| Parameter | Bedeutung | Standard |
|---|---|---|
| `nach` | Marke: nur Umsätze, die danach bereitgestellt wurden. Beim ersten Mal `0`. | `0` |
| `max` | höchstens so viele Umsätze in dieser Antwort (1–1000; größere Werte zählen als 1000) | `500` |

## Antwort

```json
{
  "schnittstelle": "bankhub-lieferung/1",
  "empfaenger": "signbot",
  "stand": "2026-12-11T05:30:00.000Z",
  "konten": [
    {
      "konto_id": "WwpbCiJhY2NvdW50Ii…",
      "iban": "DE89370400440532013000",
      "name": "Muster GbR",
      "produkt": null,
      "waehrung": "EUR",
      "bank": "Commerzbank",
      "saldo": {
        "betrag": "12345.67",
        "waehrung": "EUR",
        "art": "CLBD",
        "stichtag": "2026-12-10",
        "abgerufen_am": "2026-12-11T04:23:41.000Z",
        "roh": [ … Salden wie von der Bank geliefert … ]
      }
    }
  ],
  "umsaetze": [
    {
      "lfd": 1042,
      "id": "64bf8dbb9ed54fac1bc6533c61601390e07214fe4c84c66a400b9f193341c121-1",
      "konto_id": "WwpbCiJhY2NvdW50Ii…",
      "iban": "DE89370400440532013000",
      "buchungstag": "2026-12-10",
      "valuta": "2026-12-10",
      "betrag": "480.00",
      "waehrung": "EUR",
      "richtung": "eingang",
      "gegenpartei": { "name": "Hausverwaltung Muster", "iban": "DE02120300000000202051" },
      "verwendungszweck": "Rechnung 2026-117",
      "buchungsart": null,
      "roh": { … Buchung im Format von Enable Banking … }
    }
  ],
  "weiter": 1042,
  "mehr": false
}
```

### Felder

| Feld | Bedeutung |
|---|---|
| `konten[]` | alle Konten, die dem Empfänger zugeordnet sind, mit dem letzten Kontostand (`saldo` kann `null` sein, wenn die Bank keinen geliefert hat) |
| `konto_id` | feste Kennung des Kontos (von der Bank, bleibt über neue Freigaben gleich); die IBAN steht daneben |
| `saldo.betrag` | Text mit Punkt als Dezimaltrenner, Vorzeichen bei Minus; `art` nach ISO 20022 (`CLBD` = gebuchter Tagesendstand) |
| `umsaetze[]` | nur **gebuchte** Umsätze (keine vorgemerkten), aufsteigend nach `lfd` |
| `lfd` | laufende Nummer der Bereitstellung, steigt immer; Grundlage für `nach`/`weiter` |
| `id` | **feste Kennung des Umsatzes** – als eindeutigen Schlüssel speichern; derselbe Umsatz kommt immer mit derselben `id` |
| `betrag` | Text mit Vorzeichen: Eingang positiv (`"480.00"`), Ausgang negativ (`"-3.20"`) |
| `richtung` | `eingang` oder `ausgang` |
| `gegenpartei` | bei Eingang der Zahler, bei Ausgang der Zahlungsempfänger; `iban` kann `null` sein (bei der Commerzbank oft) |
| `verwendungszweck` | Verwendungszweck als eine Zeile, `null` wenn leer |
| `buchungsart` | Buchungstext der Bank, falls geliefert (z. B. „EURO-Überweisung“), sonst `null` |
| `roh` | der Umsatz unverändert, wie Enable Banking ihn liefert (für Sonderfälle) |
| `weiter` | Marke für den nächsten Aufruf (`nach=weiter`); ohne neue Umsätze bleibt sie gleich |
| `mehr` | `true`: Es liegen weitere Umsätze bereit – sofort mit `nach=weiter` nachholen |

### Fehler

| Status | Bedeutung |
|---|---|
| `401` | Code fehlt, hat das falsche Format, ist unbekannt oder der Empfänger wurde gelöscht |
| `400` | `nach` oder `max` ungültig |
| `405` | andere Methode als GET/POST |
| `500` | Fehler im Bank-Hub – später erneut versuchen |

Fehler kommen als `{"fehler": "…"}`.

## Zeitlicher Ablauf

- Der Bank-Hub ruft die Banken täglich um **04:23 UTC** ab (05:23 Uhr Winterzeit, 06:23 Uhr Sommerzeit).
- Neue Umsätze sind etwa **zwei Minuten** nach dem Abruf abholbar.
- Empfohlen: einmal täglich gegen 07:00 Uhr abholen, gern auch häufiger – Abholen kostet keine Bankabrufe.
- Banken buchen manchmal nach. Der Bank-Hub holt deshalb jeden Tag die letzten sieben Tage noch einmal; schon bekannte
  Umsätze kommen dabei **nicht** erneut.

## Empfohlener Ablauf beim Abholen

1. Gespeicherte Marke lesen (anfangs `0`).
2. Abholen mit `nach=Marke`.
3. Alle `umsaetze` mit `id` als eindeutigem Schlüssel speichern (vorhandene `id` überspringen).
4. Erst **nach** erfolgreichem Speichern `weiter` als neue Marke merken.
5. Solange `mehr` = `true`: zurück zu Schritt 2.
6. Kontostände aus `konten[].saldo` übernehmen.

Geht unterwegs etwas schief, einfach später mit der alten Marke erneut abholen: Doppelte Umsätze fängt Schritt 3 ab.

### Beispiel (Deno / Supabase Edge Function)

```ts
const ADRESSE = "https://onxycnqqpagczkeucfmn.supabase.co/functions/v1/bankhub-lieferung";

export async function abholen(marke: number, speichern: (umsaetze: any[], konten: any[]) => Promise<void>) {
  let nach = marke;
  for (;;) {
    const r = await fetch(`${ADRESSE}?nach=${nach}&max=500`, {
      headers: { "x-bankhub-code": Deno.env.get("BANKHUB_CODE")! },
    });
    if (!r.ok) throw new Error(`Bank-Hub ${r.status}: ${(await r.json()).fehler}`);
    const d = await r.json();
    await speichern(d.umsaetze, d.konten);   // id als eindeutiger Schlüssel (upsert / on conflict do nothing)
    nach = d.weiter;                         // erst nach dem Speichern weiterzählen
    if (!d.mehr) return nach;                // neue Marke merken
  }
}
```

## Grenzen und Hinweise

- Die `id` entsteht aus Buchungstag, Betrag, Richtung, Verwendungszweck und Gegenpartei, weil die Banken keine eigene
  Kennung liefern. Ändert eine Bank eine schon gebuchte Buchung nachträglich (sehr selten), kommt sie mit neuer `id`
  ein zweites Mal.
- Zwei völlig gleiche Buchungen am selben Tag unterscheiden sich in der Endung der `id` (`…-1`, `…-2`).
- Bei der Commerzbank fehlt die IBAN der Gegenpartei meist (Test Dezember 2026: in 6–11 % vorhanden); der Name ist
  fast immer da.
- Die Freigabe einer Bank gilt höchstens 180 Tage. Läuft sie ab, kommen bis zur Erneuerung im Bank-Hub keine neuen
  Umsätze; die Abholung selbst funktioniert weiter.
- Depots und vorgemerkte Umsätze liefert der Bank-Hub nicht.
