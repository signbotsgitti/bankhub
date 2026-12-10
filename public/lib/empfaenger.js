// Bank-Hub – Empfänger anlegen und mit dem bisherigen Verlauf versorgen. Läuft im Browser (App) und in Node (Tests).
//
// Die App erzeugt für einen Empfänger (z. B. signbot) Zugangscode und Schlüsselpaar. In die Datenbank gehen nur der
// öffentliche Schlüssel, der mit dem Code verschlüsselte private Schlüssel und der Hash des Codes. Den Code sieht
// Kai genau einmal und hinterlegt ihn beim Empfänger.
// Die bisherigen Umsätze kann nur die App umschlüsseln, weil nur sie mit dem Kennwort die eigenen Daten lesen kann.
import { schluesselpaar, importiereOeffentlich, stapel, neuerCode, codeHash, mitCodeVerschluesseln } from "./hybrid.js";

export const ZEILEN_JE_PAKET = 250;

/** Kontodaten, die ein Empfänger zu seinen Konten bekommt. */
function kontoFuerEmpfaenger(k) {
  return { konto: k.konto, iban: k.iban ?? null, name: k.name ?? null, produkt: k.produkt ?? null,
    waehrung: k.waehrung ?? null, art: k.art ?? null, bank: k.bank ?? null };
}

/**
 * Neuen Empfänger vorbereiten.
 * @param {string} name
 * @param {Array<{konto:string, iban?:string, name?:string, produkt?:string, waehrung?:string, art?:string, bank?:string}>} konten
 * @returns {{ code: string, schluessel: CryptoKey, anlegen: object }}  anlegen = Parameter p für bh_empfaenger_anlegen
 */
export async function empfaengerVorbereiten(name, konten) {
  const code = neuerCode();
  const paar = await schluesselpaar();
  const schluessel = await importiereOeffentlich(paar.oeffentlich);
  const v = await stapel(schluessel);
  return {
    code,
    schluessel,
    anlegen: {
      name: String(name).trim(),
      code_hash: await codeHash(code),
      oeffentlich: paar.oeffentlich,
      privat_enc: await mitCodeVerschluesseln(code, paar.privat),
      konten: konten.map((k) => k.konto),
      konten_enc: await v("bh-konten", JSON.stringify(konten.map(kontoFuerEmpfaenger))),
    },
  };
}

/**
 * Bisherige Salden und Umsätze der zugeordneten Konten für den Empfänger neu verschlüsseln.
 * @param {number} empfaengerId
 * @param {CryptoKey} schluessel   öffentlicher Schlüssel des Empfängers
 * @param {Set<string>} konten     zugeordnete Konten
 * @param {{salden: Array, umsaetze: Array}} daten   Ergebnis von bh_daten (verschlüsselt für Kai)
 * @param {(kontext: string, blob: string) => Promise<string>} lies   Entschlüssler mit Kais Schlüssel
 * @returns {Promise<Array<object>>}  Pakete, je eines für bh_lieferung_nachreichen (älteste Umsätze zuerst)
 */
export async function nachreichPakete(empfaengerId, schluessel, konten, daten, lies, groesse = ZEILEN_JE_PAKET) {
  const v = await stapel(schluessel);
  const salden = [];
  for (const s of daten.salden ?? []) {
    if (konten.has(s.konto)) salden.push({ konto: s.konto, daten: await v("bh-saldo", await lies("bh-saldo", s.daten)) });
  }
  const auswahl = (daten.umsaetze ?? []).filter((u) => konten.has(u.konto))
    .sort((a, b) => String(a.datum ?? "").localeCompare(String(b.datum ?? "")) || a.konto.localeCompare(b.konto)
      || a.abdruck.localeCompare(b.abdruck) || a.nr - b.nr);
  const zeilen = [];
  for (const u of auswahl) {
    zeilen.push({ konto: u.konto, abdruck: u.abdruck, nr: u.nr, datum: u.datum, daten: await v("bh-umsatz", await lies("bh-umsatz", u.daten)) });
  }
  const pakete = [];
  for (let i = 0; i === 0 || i < zeilen.length; i += groesse) {
    pakete.push({ empfaenger: empfaengerId, zeilen: zeilen.slice(i, i + groesse), salden: i === 0 ? salden : [] });
  }
  return pakete;
}
