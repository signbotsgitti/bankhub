// Bank-Hub – Anbindung für Apps derselben Datenbank mit demselben Kennwort (Tragweite). Schnittstelle Version 1.
//
// Einbinden (gleiche Adresse wie Tragweite, also erlaubt mit script-src 'self'):
//   const hub = await import("https://signbotsgitti.github.io/bankhub/lib/anbindung-v1.js");
//   const daten = await hub.bankhubLaden({ token, aes });          // token, aes: aus dem App-Kennwort (keysFromMaster)
//   const fuerStand = hub.fuerTragweite(daten, { konten: [...] }); // optional: Form des Tragweite-Datenstands
//
// Alles wird hier im Browser entschlüsselt; die Datenbank sieht nur Unlesbares. Version 1 bleibt in Aufruf und Feldern
// stabil. Was Aufrufer anpassen müssten, kommt als anbindung-v2.js; diese Datei bleibt dann bestehen.
// Beschreibung: docs/2026-12-11-Schnittstelle-Tragweite.md im Repository bankhub.
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "../config.js";
import { decrypt } from "./kennwort.js";
import { importierePrivat, entschluessler } from "./hybrid.js";
import { umsatzAus, saldoAus, ibanNormal } from "./format.js";

export const SCHNITTSTELLE = "bankhub-anbindung/1";
const GLEICHZEITIG = 32;

/** Aufruf einer Datenbankfunktion (wie in der Bank-Hub-App). Fehler tragen status und code (PT401 = Kennwort passt nicht). */
async function rpcStandard(fn, params = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify(params), signal: ctl.signal, cache: "no-store",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.message ?? `Bank-Hub: Fehler ${res.status}`); e.status = res.status; e.code = body.code; throw e; }
    return body;
  } finally { clearTimeout(timer); }
}

const kontoartText = (psu) => (psu === "business" ? "geschäftlich" : "privat");

/**
 * Lädt alle Konten, Salden und Umsätze des Bank-Hubs und entschlüsselt sie.
 * @param {object} o
 * @param {string} o.token       Geräte-Token aus dem App-Kennwort
 * @param {CryptoKey} o.aes      AES-Schlüssel aus dem App-Kennwort
 * @param {string|null} [o.seit] nur Umsätze ab diesem Buchungstag ("2026-01-01"); ohne Angabe alle
 * @param {(n:number, gesamt:number) => void} [o.fortschritt]  wird beim Entschlüsseln der Umsätze aufgerufen
 * @param {(fn:string, params:object) => Promise<any>} [o.rpc]  nur für Tests
 */
export async function bankhubLaden({ token, aes, seit = null, fortschritt = null, rpc = rpcStandard } = {}) {
  if (!token || !aes) throw new Error("Bank-Hub: token und aes aus dem App-Kennwort fehlen");
  if (seit !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(seit))) throw new Error("Bank-Hub: seit als JJJJ-MM-TT angeben");
  const status = await rpc("bh_status", { p_token: token });
  const ergebnis = { schnittstelle: SCHNITTSTELLE, stand: new Date().toISOString(), eingerichtet: !!status.eingerichtet,
    freigaben: [], konten: [], umsaetze: [], uebersprungen: 0 };
  if (!status.eingerichtet) return ergebnis;

  const lies = entschluessler(await importierePrivat(await decrypt(aes, "bh-privat", status.privat_enc)));
  const daten = await rpc("bh_daten", { p_token: token, p_seit: seit });

  // Freigaben und Konten; gilt ein Konto in mehreren Freigaben, zählt die aktive
  const freigaben = [...(status.freigaben ?? [])].sort((a, b) => (a.status === "AUTHORIZED" ? 0 : 1) - (b.status === "AUTHORIZED" ? 0 : 1));
  const konten = new Map();
  for (const f of freigaben) {
    const freigabe = { bank: f.bank, kontoart: kontoartText(f.psu_type), status: f.status, gueltig_bis: f.gueltig_bis ?? null,
      letzter_abruf: f.letzter_abruf ?? null, letzter_fehler: f.letzter_fehler ?? null };
    let liste = [];
    try { liste = f.konten_enc ? JSON.parse(await lies("bh-konten", f.konten_enc)) : []; } catch { ergebnis.uebersprungen++; }
    ergebnis.freigaben.push({ ...freigabe, konten: liste.length });
    for (const k of liste) {
      if (konten.has(k.konto)) continue;
      konten.set(k.konto, { konto_id: k.konto, iban: ibanNormal(k.iban), name: k.name ?? null, produkt: k.produkt ?? null,
        waehrung: k.waehrung ?? null, art: k.art ?? null, bank: f.bank, kontoart: freigabe.kontoart, freigabe, saldo: null });
    }
  }
  for (const s of daten.salden ?? []) {
    const k = konten.get(s.konto);
    if (!k) continue;
    try { k.saldo = saldoAus(JSON.parse(await lies("bh-saldo", s.daten))); } catch { ergebnis.uebersprungen++; }
  }
  ergebnis.konten = [...konten.values()];

  // Umsätze: in Blöcken gleichzeitig entschlüsseln
  const eigene = new Set(ergebnis.konten.map((k) => k.iban).filter(Boolean));
  const zeilen = daten.umsaetze ?? [];
  let fertig = 0;
  for (let i = 0; i < zeilen.length; i += GLEICHZEITIG) {
    const block = await Promise.all(zeilen.slice(i, i + GLEICHZEITIG).map(async (z) => {
      try {
        const u = umsatzAus(z, JSON.parse(await lies("bh-umsatz", z.daten)), konten.get(z.konto));
        u.eigenes_gegenkonto = !!(u.gegenpartei.iban && eigene.has(u.gegenpartei.iban));
        return u;
      } catch { ergebnis.uebersprungen++; return null; }
    }));
    for (const u of block) if (u) ergebnis.umsaetze.push(u);
    fertig += block.length;
    if (fortschritt) fortschritt(fertig, zeilen.length);
  }
  ergebnis.umsaetze.sort((a, b) => String(a.buchungstag ?? "").localeCompare(String(b.buchungstag ?? ""))
    || a.konto_id.localeCompare(b.konto_id) || a.id.localeCompare(b.id));
  return ergebnis;
}

// ---------------------------------------------------------------- Form des Tragweite-Datenstands

export const WERTPAPIER_MUSTER = /\b(effekten|wertpapier)/i;

const ortszeit = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
/** ISO-Zeitpunkt -> "2026-12-07 18:00:00" in deutscher Ortszeit (wie im Datenstand von Tragweite). */
export function alsOrtszeit(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : ortszeit.format(d).replace("T", " ");
}
const cent = (x) => Math.round(x * 100) / 100;

/**
 * Bereitet die geladenen Daten in der Form auf, die der Datenstand von Tragweite für Konten und Entnahmen nutzt.
 * Gezählt wird je Tag, was die gewählten Konten verlässt (raus) und was hereinkommt (rein) – ohne Überweisungen zwischen
 * den gewählten Konten und ohne Wertpapiergeschäfte. Überweisungen an eigene Konten außerhalb der Auswahl zählen mit,
 * denn das Geld verlässt dann den gewählten Bestand.
 * @param {object} daten   Ergebnis von bankhubLaden
 * @param {object} o
 * @param {string[]} o.konten     konto_id der Konten, die zum Vermögen in Tragweite gehören
 * @param {string|null} [o.seit]  Tagessummen erst ab diesem Tag
 * @param {RegExp} [o.wertpapier] erkennt Wertpapiergeschäfte an Buchungsart oder Verwendungszweck
 */
export function fuerTragweite(daten, { konten: auswahl, seit = null, wertpapier = WERTPAPIER_MUSTER } = {}) {
  if (!Array.isArray(auswahl)) throw new Error("Bank-Hub: konten (Liste von konto_id) angeben");
  const gewaehlt = new Set(auswahl);
  const kontenListe = (daten.konten ?? []).filter((k) => gewaehlt.has(k.konto_id));
  const ibans = new Set(kontenListe.map((k) => k.iban).filter(Boolean));
  const zaehlung = { buchungen: 0, dubletten: 0, umbuchungen: 0, wertpapiere: 0 };
  const jeTag = new Map();
  for (const u of daten.umsaetze ?? []) {
    if (!gewaehlt.has(u.konto_id) || !u.buchungstag || (seit && u.buchungstag < seit)) continue;
    if (u.gegenpartei?.iban && ibans.has(u.gegenpartei.iban)) { zaehlung.umbuchungen++; continue; }
    if (wertpapier && (wertpapier.test(u.buchungsart ?? "") || wertpapier.test(u.verwendungszweck ?? ""))) { zaehlung.wertpapiere++; continue; }
    const wert = Math.abs(Number(u.betrag));
    if (!Number.isFinite(wert)) continue;
    const t = jeTag.get(u.buchungstag) ?? { d: u.buchungstag, raus: 0, rein: 0 };
    if (u.richtung === "ausgang") t.raus += wert; else t.rein += wert;
    jeTag.set(u.buchungstag, t);
    zaehlung.buchungen++;
  }
  const stand = kontenListe.map((k) => k.saldo?.abgerufen_am).filter(Boolean).sort().pop() ?? null;
  return {
    konten: kontenListe.map((k) => ({
      name: k.produkt || k.name || "Konto",
      bank: k.bank,
      nr: k.iban ? `…${k.iban.slice(-4)}` : "",
      saldo: k.saldo?.betrag !== null && k.saldo?.betrag !== undefined ? cent(Number(k.saldo.betrag)) : null,
      saldoDatum: alsOrtszeit(k.saldo?.abgerufen_am),
    })),
    tage: [...jeTag.values()].map((t) => ({ d: t.d, raus: cent(t.raus), rein: cent(t.rein) })).sort((a, b) => (a.d < b.d ? -1 : 1)),
    zaehlung,
    bankdaten: alsOrtszeit(stand)?.replace(" ", "T") ?? null,
  };
}
