# Bank-Hub

Holt jeden Morgen die Kontostände und Umsätze der eigenen Konten über **Enable Banking** (PSD2, nur lesend) und legt sie
**verschlüsselt** in Supabase ab. Die Apps (Tragweite, signbot und weitere) lesen nur noch hier, statt sich einzeln
an jede Bank anzubinden. Depots kommen über PSD2 nicht mit; die bleiben bei Hibiscus.

- **Tragweite** (gleiche Datenbank, gleiches Kennwort) lädt und entschlüsselt die Daten im Browser über das Modul
  `public/lib/anbindung-v1.js` – siehe [Anbindung Tragweite](docs/2026-12-11-Schnittstelle-Tragweite.md).
- **Empfänger** wie signbot (eigene Datenbank, ohne Kennwort) holen die Umsätze der ihnen zugeordneten Konten über die
  Abholstelle `bankhub-lieferung` mit eigenem Zugangscode ab – siehe
  [Schnittstellenbeschreibung](docs/2026-12-10-Schnittstelle-bankhub-lieferung.md).

## Sicherheit

- **Nur Unlesbares in der Datenbank.** Die Edge Function verschlüsselt jeden Abruf sofort mit dem öffentlichen Schlüssel des
  Hubs (Verfahren `h1`: RSA-OAEP 3072 + AES-256-GCM, `public/lib/hybrid.js`). Der private Schlüssel liegt in der Datenbank
  nur verschlüsselt mit dem **App-Kennwort der Portfolio-App** (Verfahren `v1`, `public/lib/kennwort.js`). Lesbar wird
  alles erst auf einem Gerät mit Kennwort.
- Im Klartext stehen nur Verwaltungsdaten: Bankname, Kontoart, Gültigkeit der Freigabe, Buchungsdatum und ein Fingerabdruck
  (HMAC mit Geheimnis aus der Datenbank) zum Erkennen doppelter Buchungen.
- Tabellen mit Row Level Security ohne Policies. Die App nutzt nur `bh_status`, `bh_setup`, `bh_daten` (Token des Kennworts
  wie in der Portfolio-App); alle anderen `bh_*`-Funktionen sind nur für die Edge Functions (Rolle `postgres`).
- Der Schlüssel für Enable Banking liegt nur als Supabase-Secret (`ENABLE_PRIVATE_KEY`, über GitHub gesetzt als `ENABLE_PRIVATE_KEY_B64`)
  und gegebenenfalls als GitHub-Secret – nie im Code.
- Die Edge Functions laufen ohne Supabase-JWT und prüfen selbst: `bankhub` das Token des Kennworts, `bankhub-abruf` ein
  Geheimnis aus `bh_konfig` (Kopfzeile `x-bankhub-cron`), `bankhub-callback` einen einmaligen `state` (2 Stunden gültig),
  `bankhub-lieferung` den Zugangscode eines Empfängers (Kopfzeile `x-bankhub-code`).
- **Empfänger** bekommen ein eigenes Schlüsselpaar, das die App erzeugt. Beim Abruf legt der Hub für jeden Empfänger eine
  zweite Kopie der Umsätze seiner Konten an, verschlüsselt mit dessen öffentlichem Schlüssel. Der private Schlüssel liegt nur
  mit dem Zugangscode verschlüsselt in der Datenbank (Verfahren `c1`, HKDF), vom Code kennt die Datenbank nur den Hash.
  Lesbar werden die Kopien also nur bei einer Abholung mit dem richtigen Code. Den Code zeigt die App genau einmal an.

## Aufbau

| Teil | Datei | Aufgabe |
|---|---|---|
| Datenbank | `supabase/2026-12-10-bankhub-schema.sql` | Tabellen und Funktionen `bh_*` (mehrfach ausführbar) |
| Zeitplan | `supabase/2026-12-10-bankhub-zeitplan.sql` | täglicher Aufruf 04:23 UTC über pg_cron und pg_net |
| Edge Function `bankhub` | `supabase/functions/bankhub` | App: Bankliste, Freigabe starten, bestehende Sitzung übernehmen, jetzt abrufen |
| Edge Function `bankhub-callback` | `supabase/functions/bankhub-callback` | Rücksprung der Bank: Sitzung anlegen, Konten speichern, erster Abruf im Hintergrund |
| Edge Function `bankhub-abruf` | `supabase/functions/bankhub-abruf` | täglicher Abruf aller Freigaben, Kopien für Empfänger, Erinnerungen per ntfy |
| Edge Function `bankhub-lieferung` | `supabase/functions/bankhub-lieferung` | Abholstelle für Empfänger (Zugangscode), lesbares JSON |
| Logik | `supabase/functions/_shared/kern.js`, `lieferung.js` | alles Fachliche, in Node getestet |
| App | `public/` | GitHub Pages: entsperren, einrichten, Banken freigeben, Konten und Umsätze ansehen, Empfänger anlegen |
| Empfänger in der App | `public/lib/empfaenger.js` | Code und Schlüsselpaar erzeugen, bisherigen Verlauf umschlüsseln |
| Anbindung für Tragweite | `public/lib/anbindung-v1.js` | Laden und Entschlüsseln im Browser, Form des Tragweite-Datenstands |
| Form der Umsätze | `public/lib/format.js` = `supabase/functions/_shared/format.js` | gemeinsame Felder für Abholstelle und Anbindung |

Abruf: Erstabruf nach einer Freigabe so weit zurück, wie die Bank erlaubt (ab 1. Januar, sonst 89 Tage). Danach täglich ab
dem letzten Abruf minus 7 Tage. Nur gebuchte Umsätze. Dubletten erkennt der Hub über den Fingerabdruck aus Datum, Betrag,
Richtung, Verwendungszweck und Gegenpartei; gleiche Buchungen am selben Tag werden durchgezählt. Konten werden über den
`identification_hash` der Bank geführt, der über neue Freigaben gleich bleibt.

## Einspielen

Jeder Push auf `main` testet und spielt ein (`.github/workflows/deploy.yml`): Datenbank über die Management-API, Secret,
Edge Functions, App auf GitHub Pages. Dafür braucht das Repository zwei Secrets:

- `SUPABASE_ACCESS_TOKEN` – persönlicher Zugangsschlüssel aus supabase.com/dashboard/account/tokens
- `ENABLE_PRIVATE_KEY` – Inhalt der `.pem`-Datei der Enable-Banking-Anwendung (mit BEGIN/END-Zeilen)

Ohne diese Secrets überspringt der Workflow Supabase; dann werden Datenbank und Edge Functions direkt eingespielt
(z. B. über den Supabase-Connector) und der Schlüssel im Dashboard unter *Edge Functions → Secrets* als
`ENABLE_PRIVATE_KEY` eingetragen (Inhalt der `.pem`-Datei; Zeilenumbrüche dürfen verloren gehen).

In Enable Banking muss bei der Anwendung die Rücksprung-Adresse
`https://onxycnqqpagczkeucfmn.supabase.co/functions/v1/bankhub-callback` eingetragen sein.

## Erste Schritte

1. App öffnen: https://signbotsgitti.github.io/bankhub/ – mit dem Kennwort der Portfolio-App entsperren.
2. „Einrichten“: erzeugt das Schlüsselpaar (einmalig).
3. „Bank hinzufügen“ je Bank: suchen, Kontoart wählen, bei der Bank anmelden. Vorher müssen die Konten im
   Kontrollzentrum von Enable Banking über „Link accounts“ verknüpft sein (eingeschränkter, kostenloser Modus).
4. In der App „ntfy“ das angezeigte Thema abonnieren.
5. Für eine andere App (z. B. signbot): „Empfänger anlegen“, Konten wählen, Abholadresse und Zugangscode bei der App als
   Geheimnis hinterlegen. Der bisherige Verlauf wird dabei mit bereitgestellt.

## Grenzen

- Ohne dass jemand dabei ist, erlauben Banken etwa vier Abrufe je Konto und Tag (PSD2). Der Zeitplan braucht einen.
- Freigaben gelten höchstens 180 Tage; 14 Tage vorher kommt eine Erinnerung.
- Kostenlose Supabase-Projekte: Edge Functions dürfen höchstens 150 Sekunden laufen. Bei sehr vielen Konten den Abruf
  später je Bank aufteilen.
- Der kostenlose Modus von Enable Banking ist für eigene, private Konten gedacht; Geschäftskonten nur zur Erprobung.

## Tests

`npm test` – Datenbank (PGlite), Verschlüsselung und der ganze Ablauf mit einem nachgebauten Enable Banking.
