// Bank-Hub – einheitliche Form für Umsätze und Salden, wie Apps sie bekommen. Rein, ohne Abhängigkeiten.
// Zwei gleiche Kopien: supabase/functions/_shared/format.js (Abholstelle) und public/lib/format.js (Anbindung im Browser).
// Ein Test prüft, dass beide gleich sind.

/** Verwendungszweck als eine Zeile (Enable Banking liefert eine Liste). */
export const textVon = (w) => (Array.isArray(w) ? w.filter(Boolean).join(" ") : String(w ?? ""));

/** Gegenpartei einer Buchung: bei Belastung der Empfänger, bei Gutschrift der Zahler. [Name-Objekt, Konto-Objekt] */
export function gegenpartei(t) {
  if (t.credit_debit_indicator === "DBIT") return [t.creditor ?? {}, t.creditor_account ?? {}];
  if (t.credit_debit_indicator === "CRDT") return [t.debtor ?? {}, t.debtor_account ?? {}];
  if (t.creditor || t.creditor_account) return [t.creditor ?? {}, t.creditor_account ?? {}];
  return [t.debtor ?? {}, t.debtor_account ?? {}];
}

/** IBAN ohne Leerzeichen, Großbuchstaben; null wenn leer. */
export const ibanNormal = (iban) => (iban ? String(iban).replace(/\s+/g, "").toUpperCase() : null);

/** Betrag mit Vorzeichen als Text: Ausgang negativ ("-12.34"), Eingang positiv ("12.34"). */
export function betragMitVorzeichen(t) {
  const roh = String(t.transaction_amount?.amount ?? "").trim().replace(/^[+-]/, "");
  if (!roh) return null;
  return t.credit_debit_indicator === "DBIT" ? `-${roh}` : roh;
}

/**
 * Ein Umsatz in der Form der Schnittstellen.
 * @param {{abdruck: string, nr: number, konto: string, lfd?: number}} zeile  Verwaltungsdaten aus der Datenbank
 * @param {object} t      Buchung im Format von Enable Banking
 * @param {object} konto  Kontodaten ({iban, …}) oder leer
 */
export function umsatzAus(zeile, t, konto = {}) {
  const [name, gegenkonto] = gegenpartei(t);
  const u = {};
  if (zeile.lfd !== undefined && zeile.lfd !== null) u.lfd = Number(zeile.lfd);
  return Object.assign(u, {
    id: `${zeile.abdruck}-${zeile.nr}`,
    konto_id: zeile.konto,
    iban: konto?.iban ?? null,
    buchungstag: t.booking_date ?? null,
    valuta: t.value_date ?? null,
    betrag: betragMitVorzeichen(t),
    waehrung: t.transaction_amount?.currency ?? null,
    richtung: t.credit_debit_indicator === "CRDT" ? "eingang" : t.credit_debit_indicator === "DBIT" ? "ausgang" : null,
    gegenpartei: { name: name?.name || null, iban: ibanNormal(gegenkonto?.iban) },
    verwendungszweck: textVon(t.remittance_information) || null,
    buchungsart: t.bank_transaction_code?.description ?? null,
    roh: t,
  });
}

export const SALDO_ARTEN = ["CLBD", "ITBD", "XPCD", "ITAV", "CLAV", "OPBD"];

/** Kontostand: gebuchter Stand bevorzugt. s = Antwort von /balances plus abgerufen_am. */
export function saldoAus(s) {
  if (!s) return null;
  const liste = s.balances ?? [];
  const b = SALDO_ARTEN.map((art) => liste.find((x) => x.balance_type === art && x.balance_amount)).find(Boolean)
    ?? liste.find((x) => x.balance_amount);
  return {
    betrag: b?.balance_amount?.amount ?? null,
    waehrung: b?.balance_amount?.currency ?? null,
    art: b?.balance_type ?? null,
    stichtag: b?.reference_date ?? null,
    abgerufen_am: s.abgerufen_am ?? null,
    roh: liste,
  };
}
