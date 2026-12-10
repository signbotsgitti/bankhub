// Bank-Hub – Logik der drei Edge Functions. Läuft in Deno (Supabase) und in Node (Tests).
// Die Edge Functions (index.ts) sind nur dünne Hüllen: Datenbank, fetch und Schlüssel werden hineingereicht.
//
//   bankhub           App-Aufrufe (Token des App-Kennworts): Bankliste, Freigabe starten, Freigabe übernehmen, jetzt abrufen
//   bankhub-callback  Rücksprung der Bank nach der Freigabe: Sitzung anlegen, Konten speichern, erster Abruf im Hintergrund
//   bankhub-abruf     täglicher Abruf (pg_cron), Erinnerungen per ntfy
//   bankhub-lieferung Abholung durch Empfänger wie signbot (Zugangscode) – Logik in lieferung.js
//
// Empfänger: Bei jedem Abruf bekommt jeder Empfänger, dem ein Konto zugeordnet ist, eine eigene Kopie der
// Salden und Umsätze dieses Kontos, verschlüsselt mit seinem öffentlichen Schlüssel.
import { importiereOeffentlich, stapel } from "./hybrid.js";

export const ENABLE_API = "https://api.enablebanking.com";
export const APP_ID = "dcec5244-ba89-463a-8747-d6e27fee88b6";
export const PROJEKT_URL = "https://onxycnqqpagczkeucfmn.supabase.co";
export const CALLBACK_URL = `${PROJEKT_URL}/functions/v1/bankhub-callback`;
export const LIEFERUNG_URL = `${PROJEKT_URL}/functions/v1/bankhub-lieferung`;
export const PAGES_URL = "https://signbotsgitti.github.io/bankhub/";
export const NTFY_URL = "https://ntfy.sh";
export const LAND = "DE";
export const TAGE_OHNE_ANMELDUNG = 89;   // ohne frische Anmeldung liefern Banken höchstens 90 Tage
export const UEBERLAPPUNG_TAGE = 7;      // jeder Abruf holt die letzten Tage noch einmal (Nachbuchungen)
export const ERINNERN_TAGE = 14;         // so viele Tage vor Ablauf einer Freigabe kommt die Erinnerung
const MAX_SEITEN = 50;
const ZEILEN_JE_SPEICHERUNG = 400;

const enc = new TextEncoder();

export class ApiFehler extends Error {
  constructor(status, text) {
    super(`Enable Banking ${status}: ${String(text).slice(0, 300)}`);
    this.status = status;
  }
}

// ---------------------------------------------------------------- Hilfen

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const tag = (d) => d.toISOString().slice(0, 10);
const minusTage = (d, n) => new Date(d.getTime() - n * 86400000);

export function normal(text) {
  return String(text ?? "").toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss");
}
export const textVon = (w) => (Array.isArray(w) ? w.filter(Boolean).join(" ") : String(w ?? ""));

/** Gegenpartei einer Buchung: bei Belastung der Empfänger, bei Gutschrift der Zahler. */
export function gegenpartei(t) {
  if (t.credit_debit_indicator === "DBIT") return [t.creditor ?? {}, t.creditor_account ?? {}];
  if (t.credit_debit_indicator === "CRDT") return [t.debtor ?? {}, t.debtor_account ?? {}];
  if (t.creditor || t.creditor_account) return [t.creditor ?? {}, t.creditor_account ?? {}];
  return [t.debtor ?? {}, t.debtor_account ?? {}];
}

/** Fingerabdruck einer Buchung – die Banken liefern keine eigene Kennung (Test vom 09./10.12.2026). */
export function fingerabdruck(t) {
  const [name, konto] = gegenpartei(t);
  const betrag = t.transaction_amount ?? {};
  return [
    t.booking_date ?? t.value_date ?? t.transaction_date ?? null,
    String(betrag.amount ?? ""), betrag.currency ?? "",
    t.credit_debit_indicator ?? "",
    normal(textVon(t.remittance_information)).split(/\s+/).filter(Boolean).join(" "),
    normal(name.name ?? ""),
    String(konto.iban ?? "").replace(/\s+/g, ""),
  ];
}

/** HMAC-Schlüssel für die Fingerabdrücke (Geheimnis aus bh_konfig, verlässt die Datenbank nur zur Edge Function). */
export function abdruckSchluessel(geheim) {
  return crypto.subtle.importKey("raw", enc.encode(String(geheim)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
async function abdruck(schluessel, t) {
  return hex(new Uint8Array(await crypto.subtle.sign("HMAC", schluessel, enc.encode(JSON.stringify(fingerabdruck(t))))));
}

/** Buchungen mit Fingerabdruck und laufender Nummer (gleicher Abdruck am selben Tag = 1, 2, …). */
export async function nummerieren(schluessel, umsaetze) {
  const zaehler = new Map();
  const out = [];
  for (const t of umsaetze) {
    const a = await abdruck(schluessel, t);
    const nr = (zaehler.get(a) ?? 0) + 1;
    zaehler.set(a, nr);
    out.push({ t, abdruck: a, nr, datum: t.booking_date ?? t.value_date ?? t.transaction_date ?? null });
  }
  return out;
}

/** Gültigkeit einer neuen Freigabe: so lange die Bank erlaubt, höchstens 180 Tage, mit einem Tag Puffer. */
export function gueltigBis(aspsp, jetzt) {
  const max = Number(aspsp?.maximum_consent_validity);
  let ms = 89 * 86400000;
  if (Number.isFinite(max) && max > 0) {
    ms = Math.min(max * 1000, 180 * 86400000);
    ms = ms > 2 * 86400000 ? ms - 86400000 : ms * 0.9;
  }
  return new Date(jetzt.getTime() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// ---------------------------------------------------------------- Enable Banking

function pemZuDer(pem) {
  const b64 = String(pem).replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function enableClient({ pem, appId = APP_ID, api = ENABLE_API, fetchFn = fetch }) {
  if (!pem || !/PRIVATE KEY/.test(pem)) throw new Error("Schlüssel für Enable Banking fehlt (Secret ENABLE_PRIVATE_KEY)");
  let schluessel = null;
  async function token() {
    schluessel ??= await crypto.subtle.importKey("pkcs8", pemZuDer(pem),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const iat = Math.floor(Date.now() / 1000);
    const kopf = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "RS256", kid: appId })));
    const inhalt = b64url(enc.encode(JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat, exp: iat + 3600 })));
    const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", schluessel, enc.encode(`${kopf}.${inhalt}`)));
    return `${kopf}.${inhalt}.${b64url(sig)}`;
  }
  async function anfrage(methode, pfad, { params, body } = {}) {
    const url = new URL(api + pfad);
    for (const [k, v] of Object.entries(params ?? {})) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    let res;
    try {
      res = await fetchFn(url.toString(), {
        method: methode,
        headers: { Authorization: `Bearer ${await token()}`, Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiFehler(0, `keine Verbindung (${e.message})`);
    }
    const text = await res.text();
    if (!res.ok) throw new ApiFehler(res.status, text);
    try { return JSON.parse(text); } catch { throw new ApiFehler(res.status, "Antwort ist kein JSON"); }
  }
  return {
    get: (pfad, params) => anfrage("GET", pfad, { params }),
    post: (pfad, body) => anfrage("POST", pfad, { body }),
  };
}

async function alleUmsaetze(enable, uid, params) {
  const alle = [];
  let weiter = null;
  for (let seite = 0; seite < MAX_SEITEN; seite++) {
    const r = await enable.get(`/accounts/${encodeURIComponent(uid)}/transactions`,
      { ...params, continuation_key: weiter ?? undefined });
    alle.push(...(r.transactions ?? []));
    weiter = r.continuation_key;
    if (!weiter) break;
  }
  return alle;
}

// ---------------------------------------------------------------- Konten einer Freigabe

/** Kontenliste [{uid, konto}] und Kontodaten (für die verschlüsselte Ablage) aus einer Sitzung. */
export function kontenAus(sitzung, zusatz = []) {
  const daten = Array.isArray(sitzung.accounts_data) ? sitzung.accounts_data : [];
  const liste = [];
  const details = [];
  for (const a of sitzung.accounts ?? []) {
    const obj = typeof a === "string" ? { uid: a } : a;
    if (!obj?.uid) continue;
    const extra = zusatz.find((z) => z?.uid === obj.uid) ?? {};
    const hash = obj.identification_hash ?? daten.find((d) => d.uid === obj.uid)?.identification_hash
      ?? extra.identification_hash ?? obj.uid;
    liste.push({ uid: obj.uid, konto: hash });
    const q = { ...extra, ...obj };
    details.push({
      uid: obj.uid, konto: hash,
      iban: q.account_id?.iban ?? null, name: q.name ?? null, produkt: q.product ?? null,
      waehrung: q.currency ?? null, art: q.cash_account_type ?? null,
    });
  }
  return { liste, details };
}

// ---------------------------------------------------------------- Abruf

/** Holt Salden und Umsätze einer Freigabe und speichert sie verschlüsselt. Wirft nicht; gibt ein Ergebnis zurück. */
export async function freigabeAbrufen(deps, freigabe, { erstabruf = false } = {}) {
  const { db, enable, oeffentlich, abdruckKey, empfaenger, jetzt = new Date() } = deps;
  const ergebnis = { bank: freigabe.bank, psu_type: freigabe.psu_type, ergebnis: "ok", neu: 0, konten: 0, fehler: [] };
  let sitzung;
  try {
    sitzung = await enable.get(`/sessions/${encodeURIComponent(freigabe.session_id)}`);
  } catch (e) {
    ergebnis.ergebnis = "fehler";
    ergebnis.fehler.push(`Sitzung: ${e.message}`);
    await protokoll(db, freigabe, ergebnis);
    return ergebnis;
  }
  if (sitzung.status && sitzung.status !== "AUTHORIZED") {
    ergebnis.ergebnis = "ungueltig";
    ergebnis.fehler.push(`Freigabe nicht mehr gültig (${sitzung.status}) – bitte erneuern`);
    await db.call("bh_freigabe_status", { session_id: freigabe.session_id, status: sitzung.status, fehler: ergebnis.fehler[0] });
    await protokoll(db, freigabe, ergebnis);
    return ergebnis;
  }

  const gespeichert = Array.isArray(freigabe.konten) ? freigabe.konten : [];
  const uids = (sitzung.accounts ?? []).map((a) => (typeof a === "string" ? a : a?.uid)).filter(Boolean);
  const konten = (uids.length ? uids : gespeichert.map((k) => k.uid)).map((uid) => ({
    uid, konto: gespeichert.find((k) => k.uid === uid)?.konto
      ?? (sitzung.accounts_data ?? []).find((d) => d.uid === uid)?.identification_hash ?? uid,
  }));

  const heute = new Date(Date.UTC(jetzt.getUTCFullYear(), jetzt.getUTCMonth(), jetzt.getUTCDate()));
  const fruehestens = minusTage(heute, TAGE_OHNE_ANMELDUNG);
  let ab = fruehestens;
  if (freigabe.letzter_abruf) {
    const letzt = minusTage(new Date(freigabe.letzter_abruf), UEBERLAPPUNG_TAGE);
    if (letzt > ab) ab = letzt;
  }

  for (const { uid, konto } of konten) {
    ergebnis.konten++;
    const verschl = await stapel(oeffentlich);
    // Empfänger dieses Kontos: je einer eigener Stapel mit seinem Schlüssel
    const abnehmer = [];
    for (const e of empfaenger ?? []) {
      if (e.konten.has(konto)) abnehmer.push({ id: e.id, verschl: await stapel(e.schluessel), salden: [], zeilen: [] });
    }
    try {
      const salden = await enable.get(`/accounts/${encodeURIComponent(uid)}/balances`);
      const text = JSON.stringify({ ...salden, abgerufen_am: jetzt.toISOString() });
      await db.call("bh_saldo_speichern", { konto, daten: await verschl("bh-saldo", text) });
      for (const a of abnehmer) a.salden.push({ konto, daten: await a.verschl("bh-saldo", text) });
    } catch (e) {
      ergebnis.fehler.push(`Saldo …${konto.slice(-4)}: ${e.message}`);
    }
    try {
      let umsaetze;
      if (erstabruf) {
        try {
          umsaetze = await alleUmsaetze(enable, uid, { date_from: `${heute.getUTCFullYear()}-01-01`, strategy: "longest" });
        } catch (e) {
          if (!(e instanceof ApiFehler) || e.status < 400 || e.status >= 500) throw e;
          umsaetze = await alleUmsaetze(enable, uid, { date_from: tag(fruehestens) });
        }
      } else {
        umsaetze = await alleUmsaetze(enable, uid, { date_from: tag(ab) });
      }
      const gebucht = umsaetze.filter((t) => !t.status || t.status === "BOOK");
      const zeilen = [];
      for (const z of await nummerieren(abdruckKey, gebucht)) {
        const text = JSON.stringify(z.t);
        zeilen.push({ abdruck: z.abdruck, nr: z.nr, datum: z.datum, daten: await verschl("bh-umsatz", text) });
        for (const a of abnehmer) {
          a.zeilen.push({ konto, abdruck: z.abdruck, nr: z.nr, datum: z.datum, daten: await a.verschl("bh-umsatz", text) });
        }
      }
      for (let i = 0; i < zeilen.length; i += ZEILEN_JE_SPEICHERUNG) {
        const r = await db.call("bh_umsaetze_speichern", { konto, zeilen: zeilen.slice(i, i + ZEILEN_JE_SPEICHERUNG) });
        ergebnis.neu += Number(r?.neu ?? 0);
      }
    } catch (e) {
      ergebnis.fehler.push(`Umsätze …${konto.slice(-4)}: ${e.message}`);
    }
    for (const a of abnehmer) {
      try {
        let i = 0;
        do {
          await db.call("bh_lieferung_speichern", {
            empfaenger: a.id, zeilen: a.zeilen.slice(i, i + ZEILEN_JE_SPEICHERUNG), salden: i === 0 ? a.salden : [] });
          i += ZEILEN_JE_SPEICHERUNG;
        } while (i < a.zeilen.length);
      } catch (e) {
        ergebnis.fehler.push(`Lieferung …${konto.slice(-4)}: ${e.message}`);
      }
    }
  }
  if (ergebnis.fehler.length) ergebnis.ergebnis = ergebnis.fehler.length >= 2 * Math.max(konten.length, 1) ? "fehler" : "teilweise";
  await protokoll(db, freigabe, ergebnis);
  return ergebnis;
}

function protokoll(db, freigabe, e) {
  return db.call("bh_lauf_protokollieren", {
    session_id: freigabe.session_id, bank: `${freigabe.bank} (${freigabe.psu_type})`,
    ergebnis: e.ergebnis, neu: e.neu, fehler: e.fehler.join("; ").slice(0, 2000),
  });
}

async function ntfy(deps, thema, titel, text) {
  if (!thema) return;
  try {
    await (deps.fetchFn ?? fetch)(deps.ntfyUrl ?? NTFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: thema, title: titel, message: text, click: PAGES_URL, tags: ["bank"] }),
    });
  } catch { /* Erinnerung ist nicht kritisch */ }
}

/** Alle aktiven Freigaben abrufen, danach Erinnerungen und Fehlermeldungen per ntfy. */
export async function alleAbrufen(deps, konfig) {
  const jetzt = deps.jetzt ?? new Date();
  const freigaben = (await deps.db.call("bh_freigaben_aktiv", {})) ?? [];
  const ergebnisse = [];
  for (const f of freigaben) ergebnisse.push(await freigabeAbrufen({ ...deps, jetzt }, f));

  const probleme = ergebnisse.filter((e) => e.ergebnis !== "ok");
  if (probleme.length) {
    await ntfy(deps, konfig.ntfy_thema, "Bank-Hub: Abruf mit Fehlern",
      probleme.map((e) => `${e.bank}: ${e.fehler[0] ?? e.ergebnis}`).join("\n"));
  }
  for (const f of freigaben) {
    if (!f.gueltig_bis) continue;
    const rest = (new Date(f.gueltig_bis) - jetzt) / 86400000;
    const zuletzt = f.erinnert_am ? (jetzt - new Date(f.erinnert_am)) / 86400000 : Infinity;
    if (rest <= ERINNERN_TAGE && zuletzt >= 3) {
      await ntfy(deps, konfig.ntfy_thema, `Bank-Hub: Freigabe ${f.bank} läuft ab`,
        `Die Freigabe für ${f.bank} gilt noch bis ${String(f.gueltig_bis).slice(0, 10)}. Zum Erneuern antippen.`);
      await deps.db.call("bh_erinnert", { session_id: f.session_id });
    }
  }
  return ergebnisse;
}

// ---------------------------------------------------------------- HTTP

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const weiter = (ziel) => new Response(null, { status: 302, headers: { Location: ziel } });

function gleichZeitkonstant(a, b) {
  a = String(a ?? ""); b = String(b ?? "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}

async function vorbereiten(deps) {
  const konfig = await deps.db.call("bh_konfig_lesen", {});
  if (!konfig?.oeffentlich) {
    const e = new Error("Der Hub ist noch nicht eingerichtet – zuerst in der App einrichten.");
    e.status = 412;
    throw e;
  }
  const pem = deps.enablePem ?? (deps.enablePemB64 ? atob(deps.enablePemB64) : "");
  return {
    konfig,
    deps: {
      ...deps,
      enable: deps.enable ?? enableClient({ pem, fetchFn: deps.fetchFn ?? fetch, api: deps.enableApi ?? ENABLE_API }),
      oeffentlich: await importiereOeffentlich(konfig.oeffentlich),
      abdruckKey: await abdruckSchluessel(konfig.abdruck_geheim),
      empfaenger: await Promise.all((konfig.empfaenger ?? []).map(async (e) => ({
        id: e.id, konten: new Set(e.konten ?? []), schluessel: await importiereOeffentlich(e.oeffentlich) }))),
    },
  };
}

/** Edge Function "bankhub": Aufrufe der App. Rumpf {aktion, token, …}. */
export function bankhubHandler(deps) {
  return async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    if (req.method !== "POST") return json(405, { fehler: "Nur POST" });
    let body;
    try { body = await req.json(); } catch { return json(400, { fehler: "Rumpf ist kein JSON" }); }
    const token = String(body?.token ?? "");
    if (!/^[0-9a-f]{64}$/.test(token)) return json(401, { fehler: "Kennwort passt nicht" });
    try {
      await deps.db.pruefeToken(token);
    } catch {
      return json(401, { fehler: "Kennwort passt nicht" });
    }
    try {
      const { konfig, deps: d } = await vorbereiten(deps);
      const jetzt = deps.jetzt ?? new Date();
      switch (body.aktion) {
        case "banken": {
          const r = await d.enable.get("/aspsps", { country: LAND });
          return json(200, { banken: (r.aspsps ?? []).map((a) => ({
            name: a.name, land: a.country, psu_types: a.psu_types ?? [], beta: !!a.beta,
            maximum_consent_validity: a.maximum_consent_validity ?? null })) });
        }
        case "starten": {
          const psu = body.psu_type === "business" ? "business" : "personal";
          const r = await d.enable.get("/aspsps", { country: LAND });
          const aspsp = (r.aspsps ?? []).find((a) => a.name === body.bank);
          if (!aspsp) return json(400, { fehler: "Bank nicht gefunden" });
          if (aspsp.psu_types?.length && !aspsp.psu_types.includes(psu)) return json(400, { fehler: "Kontoart wird von der Bank nicht angeboten" });
          const state = crypto.randomUUID();
          await d.db.call("bh_anfrage_anlegen", { state, bank: aspsp.name, land: aspsp.country ?? LAND, psu_type: psu });
          const auth = await d.enable.post("/auth", {
            access: { valid_until: gueltigBis(aspsp, jetzt) },
            aspsp: { name: aspsp.name, country: aspsp.country ?? LAND },
            state, redirect_url: deps.callbackUrl ?? CALLBACK_URL, psu_type: psu,
          });
          if (!auth.url) return json(502, { fehler: "Enable Banking hat keine Anmeldeadresse geliefert" });
          return json(200, { url: auth.url });
        }
        case "uebernehmen": {
          const sid = String(body.session_id ?? "");
          if (!/^[0-9a-zA-Z-]{8,80}$/.test(sid)) return json(400, { fehler: "session_id ungültig" });
          const s = await d.enable.get(`/sessions/${encodeURIComponent(sid)}`);
          if (s.status !== "AUTHORIZED") return json(409, { fehler: `Freigabe nicht nutzbar (${s.status})` });
          const { liste, details } = kontenAus(s, Array.isArray(body.konten) ? body.konten : []);
          const verschl = await stapel(d.oeffentlich);
          const freigabe = {
            session_id: sid, bank: s.aspsp?.name ?? body.bank ?? "?", land: s.aspsp?.country ?? LAND,
            psu_type: s.psu_type ?? "personal", status: "AUTHORIZED",
            gueltig_bis: s.access?.valid_until ?? null, konten: liste,
            konten_enc: await verschl("bh-konten", JSON.stringify(details)),
          };
          await d.db.call("bh_freigabe_speichern", freigabe);
          const e = await freigabeAbrufen({ ...d, jetzt }, freigabe);
          return json(200, { bank: freigabe.bank, psu_type: freigabe.psu_type, gueltig_bis: freigabe.gueltig_bis, ...e });
        }
        case "abrufen":
          return json(200, { ergebnisse: await alleAbrufen({ ...d, jetzt }, konfig) });
        default:
          return json(400, { fehler: "Unbekannte Aktion" });
      }
    } catch (e) {
      return json(e.status === 412 ? 412 : 502, { fehler: e.message });
    }
  };
}

/** Edge Function "bankhub-callback": Rücksprung der Bank (GET ?code&state oder ?error). Antwortet mit Weiterleitung zur App. */
export function callbackHandler(deps) {
  const zurueck = (werte) => {
    const u = new URL(deps.pagesUrl ?? PAGES_URL);
    for (const [k, v] of Object.entries(werte)) u.searchParams.set(k, String(v));
    return weiter(u.toString());
  };
  return async (req) => {
    const q = new URL(req.url).searchParams;
    const state = q.get("state") ?? "";
    let anfrage = null;
    try {
      anfrage = state ? await deps.db.call("bh_anfrage_holen", { state }) : null;
    } catch { /* unten als abgelaufen behandelt */ }
    if (!anfrage) return zurueck({ freigabe: "fehler", grund: "Anmeldung unbekannt oder abgelaufen – bitte neu starten" });
    if (q.get("error")) return zurueck({ freigabe: "fehler", bank: anfrage.bank, grund: q.get("error_description") || q.get("error") });
    const code = q.get("code");
    if (!code) return zurueck({ freigabe: "fehler", bank: anfrage.bank, grund: "Die Bank hat keinen Code zurückgegeben" });
    try {
      const { deps: d } = await vorbereiten(deps);
      const s = await d.enable.post("/sessions", { code });
      const { liste, details } = kontenAus(s);
      const verschl = await stapel(d.oeffentlich);
      const freigabe = {
        session_id: s.session_id, bank: s.aspsp?.name ?? anfrage.bank, land: s.aspsp?.country ?? anfrage.land,
        psu_type: s.psu_type ?? anfrage.psu_type, status: "AUTHORIZED",
        gueltig_bis: s.access?.valid_until ?? null, konten: liste,
        konten_enc: await verschl("bh-konten", JSON.stringify(details)),
      };
      await d.db.call("bh_freigabe_speichern", freigabe);
      const erster = freigabeAbrufen({ ...d, jetzt: deps.jetzt ?? new Date() }, freigabe, { erstabruf: true });
      if (deps.hintergrund) deps.hintergrund(erster); else await erster;
      return zurueck({ freigabe: "ok", bank: freigabe.bank, konten: liste.length });
    } catch (e) {
      return zurueck({ freigabe: "fehler", bank: anfrage.bank, grund: e.message.slice(0, 200) });
    }
  };
}

/** Edge Function "bankhub-abruf": täglicher Lauf, geschützt durch das Geheimnis aus bh_konfig (Kopfzeile x-bankhub-cron). */
export function abrufHandler(deps) {
  return async (req) => {
    if (req.method !== "POST") return json(405, { fehler: "Nur POST" });
    let konfig;
    try { konfig = await deps.db.call("bh_konfig_lesen", {}); } catch (e) { return json(500, { fehler: e.message }); }
    if (!konfig || !gleichZeitkonstant(req.headers.get("x-bankhub-cron"), konfig.cron_geheim)) {
      return json(401, { fehler: "nicht berechtigt" });
    }
    try {
      const { deps: d } = await vorbereiten(deps);
      const ergebnisse = await alleAbrufen({ ...d, jetzt: deps.jetzt ?? new Date() }, konfig);
      return json(200, { ergebnisse });
    } catch (e) {
      if (e.status === 412) return json(200, { ergebnisse: [], hinweis: e.message });
      return json(500, { fehler: e.message });
    }
  };
}
