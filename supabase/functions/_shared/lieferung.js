// Bank-Hub – Abholstelle für Empfänger (Edge Function "bankhub-lieferung"). Läuft in Deno (Supabase) und in Node (Tests).
//
// Ein Empfänger (z. B. signbot) ruft mit seinem Zugangscode ab:
//   GET  …/functions/v1/bankhub-lieferung?nach=<Marke>&max=<Anzahl>
//   Kopfzeile  x-bankhub-code: bhl_…
// Antwort: lesbares JSON mit Konten, Salden und den Umsätzen nach der Marke. Die nächste Abholung beginnt bei "weiter".
// Der Hub selbst kann die Kopien eines Empfängers nur mit dessen Code lesen: Der private Schlüssel des Empfängers
// liegt mit dem Code verschlüsselt in der Datenbank, die Datenbank kennt vom Code nur den Hash.
// Absichtlich ohne CORS-Freigabe: Abholen nur von einem Server aus, nicht aus einem Browser.
import { importierePrivat, entschluessler, istCode, codeHash, mitCodeEntschluesseln } from "./hybrid.js";
import { umsatzAus, saldoAus } from "./format.js";

export { betragMitVorzeichen, umsatzAus, saldoAus } from "./format.js";

export const SCHNITTSTELLE = "bankhub-lieferung/1";
const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

export function lieferungHandler(deps) {
  return async (req) => {
    if (req.method !== "GET" && req.method !== "POST") return json(405, { fehler: "Nur GET oder POST" });
    const code = (req.headers.get("x-bankhub-code") ?? "").trim();
    if (!istCode(code)) return json(401, { fehler: "Zugangscode fehlt oder hat das falsche Format (Kopfzeile x-bankhub-code)" });

    const q = new URL(req.url).searchParams;
    let nach = q.get("nach") ?? "0";
    let max = q.get("max") ?? "500";
    if (req.method === "POST") {
      try {
        const b = await req.json();
        if (b?.nach !== undefined) nach = String(b.nach);
        if (b?.max !== undefined) max = String(b.max);
      } catch { /* leerer Rumpf: Werte aus der Adresse */ }
    }
    if (!/^\d{1,15}$/.test(nach) || !/^\d{1,4}$/.test(max) || Number(max) < 1) {
      return json(400, { fehler: "nach und max müssen ganze Zahlen sein (max 1–1000)" });
    }

    let r;
    try {
      r = await deps.db.call("bh_abholung", { code_hash: await codeHash(code), nach: Number(nach), max: Number(max) });
    } catch (e) {
      return json(500, { fehler: `Datenbank: ${e.message}` });
    }
    if (!r) return json(401, { fehler: "Zugangscode unbekannt oder gesperrt" });

    try {
      const lies = entschluessler(await importierePrivat(await mitCodeEntschluesseln(code, r.privat_enc)));
      const info = r.konten_enc ? JSON.parse(await lies("bh-konten", r.konten_enc)) : [];
      const kontoInfo = new Map(info.map((k) => [k.konto, k]));
      const salden = new Map();
      for (const s of r.salden ?? []) salden.set(s.konto, JSON.parse(await lies("bh-saldo", s.daten)));
      const konten = (r.konten ?? []).map((konto) => {
        const k = kontoInfo.get(konto) ?? {};
        return { konto_id: konto, iban: k.iban ?? null, name: k.name ?? null, produkt: k.produkt ?? null,
          waehrung: k.waehrung ?? null, bank: k.bank ?? null, saldo: saldoAus(salden.get(konto)) };
      });
      const umsaetze = [];
      for (const z of r.umsaetze ?? []) umsaetze.push(umsatzAus(z, JSON.parse(await lies("bh-umsatz", z.daten)), kontoInfo.get(z.konto)));
      return json(200, {
        schnittstelle: SCHNITTSTELLE,
        empfaenger: r.name,
        stand: (deps.jetzt ?? new Date()).toISOString(),
        konten,
        umsaetze,
        weiter: umsaetze.length ? umsaetze[umsaetze.length - 1].lfd : Number(nach),
        mehr: !!r.mehr,
      });
    } catch (e) {
      return json(500, { fehler: `Entschlüsseln fehlgeschlagen: ${e.message}` });
    }
  };
}
