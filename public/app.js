// Bank-Hub – App: Freigaben verwalten, Konten und Umsätze ansehen. Entschlüsselt wird nur hier auf dem Gerät.
// Kennwort: dasselbe wie in der Portfolio-App (lib/kennwort.js). Bankdaten: Verfahren "h1" (lib/hybrid.js).
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";
import { normalizeKennwort, isKennwort, masterFromKennwort, keysFromMaster, encrypt, decrypt, toB64, fromB64, KENNWORT_LEN } from "./lib/kennwort.js";
import { schluesselpaar, importierePrivat, entschluessler } from "./lib/hybrid.js";

const VERSION = "1.0.0";
const TAGE_ANZEIGE = 120;
const ZEIT_MS = 120000;
const P = "bankhub:";
const LS = {
  get(k, d = null) { try { const v = localStorage.getItem(P + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(P + k, JSON.stringify(v)); return true; } catch { return false; } },
  del(k) { try { localStorage.removeItem(P + k); } catch { /* egal */ } },
};
const app = document.getElementById("app");

const S = {
  phase: "start",          // start | gesperrt | einrichten | bereit
  keys: null,              // { aes, token } aus dem Kennwort
  status: null,            // bh_status
  konten: [],              // entschlüsselte Kontodaten je Freigabe
  salden: new Map(),       // konto -> Salden
  umsaetze: new Map(),     // konto -> Buchungen (neueste zuerst)
  meldung: null,           // { art: "gut"|"schlecht"|"", text }
  sperrText: null,
  beschaeftigt: false,
  hinzufuegen: false, banken: null, suche: "", gewaehlt: null,
  offen: new Set(), alle: new Set(),
};

// ---------------------------------------------------------------- Hilfen

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const eurFmt = new Map();
function betrag(wert, waehrung = "EUR") {
  const n = Number(wert);
  if (!Number.isFinite(n)) return "–";
  if (!eurFmt.has(waehrung)) {
    try { eurFmt.set(waehrung, new Intl.NumberFormat("de-DE", { style: "currency", currency: waehrung })); }
    catch { eurFmt.set(waehrung, new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })); }
  }
  return eurFmt.get(waehrung).format(n);
}
function datum(iso) {
  if (!iso) return "–";
  const d = new Date(String(iso).length === 10 ? `${iso}T12:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return "–";
  return new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric" }).format(d);
}
function zeitpunkt(iso) {
  if (!iso) return "noch nie";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "–";
  return new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).format(d);
}
const tageBis = (iso) => Math.floor((new Date(iso) - Date.now()) / 86400000);
const iso = (d) => d.toISOString().slice(0, 10);
const artText = (psu) => (psu === "business" ? "geschäftlich" : "privat");

function gegenpartei(t) {
  const seite = t.credit_debit_indicator === "CRDT" ? "debtor" : "creditor";
  return t[seite]?.name || t[seite === "debtor" ? "creditor" : "debtor"]?.name || "";
}
const zweck = (t) => (Array.isArray(t.remittance_information) ? t.remittance_information.filter(Boolean).join(" ") : String(t.remittance_information ?? ""));
const vorzeichen = (t) => (t.credit_debit_indicator === "DBIT" ? -1 : 1) * Math.abs(Number(t.transaction_amount?.amount ?? 0));

/** Kontostand zur Anzeige: gebuchter Stand bevorzugt. */
function kontostand(salden) {
  const liste = salden?.balances ?? [];
  for (const art of ["CLBD", "ITBD", "XPCD", "ITAV", "CLAV", "OPBD"]) {
    const b = liste.find((x) => x.balance_type === art);
    if (b?.balance_amount) return { wert: Number(b.balance_amount.amount), waehrung: b.balance_amount.currency ?? "EUR", art };
  }
  const b = liste.find((x) => x.balance_amount);
  return b ? { wert: Number(b.balance_amount.amount), waehrung: b.balance_amount.currency ?? "EUR", art: b.balance_type } : null;
}

// ---------------------------------------------------------------- Datenbank und Hub

async function rpc(fn, params = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      body: JSON.stringify(params), signal: ctl.signal, cache: "no-store",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.message ?? `Fehler ${res.status}`); e.status = res.status; e.code = body.code; throw e; }
    return body;
  } finally { clearTimeout(timer); }
}

async function hub(aktion, extra = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ZEIT_MS);
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/bankhub`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: SUPABASE_ANON_KEY },
      body: JSON.stringify({ aktion, token: S.keys.token, ...extra }), signal: ctl.signal, cache: "no-store",
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.fehler ?? `Fehler ${res.status}`); e.status = res.status; throw e; }
    return body;
  } finally { clearTimeout(timer); }
}

function fehlertext(err) {
  if (err.name === "OperationError") return "Die Daten lassen sich mit diesem Kennwort nicht lesen.";
  if (err.name === "AbortError") return "Keine Antwort – bitte noch einmal versuchen.";
  if (!err.status && err instanceof TypeError) return "Keine Verbindung. Netz prüfen und noch einmal versuchen.";
  if (err.code === "PGRST202" || err.code === "42883") return "Die Datenbank kennt den Bank-Hub noch nicht (Einspielen über GitHub abwarten).";
  if (err.status === 412 || err.code === "PT412") return "Die Portfolio-App ist in dieser Datenbank noch nicht eingerichtet.";
  if (err.status === 401 || err.code === "PT401") return "Das Kennwort passt nicht.";
  if (err.status === 404) return "Die Edge Functions sind noch nicht eingespielt.";
  return err.message || "Unbekannter Fehler.";
}

// ---------------------------------------------------------------- Laden

async function laden() {
  const status = await rpc("bh_status", { p_token: S.keys.token });
  S.status = status;
  if (!status.eingerichtet) { S.phase = "einrichten"; return; }
  const privat = await importierePrivat(await decrypt(S.keys.aes, "bh-privat", status.privat_enc));
  const lies = entschluessler(privat);
  const seit = iso(new Date(Date.now() - TAGE_ANZEIGE * 86400000));
  const daten = await rpc("bh_daten", { p_token: S.keys.token, p_seit: seit });

  const konten = [];
  for (const f of status.freigaben) {
    let liste = [];
    if (f.konten_enc) { try { liste = JSON.parse(await lies("bh-konten", f.konten_enc)); } catch { liste = []; } }
    for (const k of liste) konten.push({ ...k, bank: f.bank, psu_type: f.psu_type, freigabe: f.id });
  }
  const gesehen = new Set();
  S.konten = konten.filter((k) => (gesehen.has(k.konto) ? false : gesehen.add(k.konto)));

  S.salden = new Map();
  for (const s of daten.salden) { try { S.salden.set(s.konto, JSON.parse(await lies("bh-saldo", s.daten))); } catch { /* übersprungen */ } }
  S.umsaetze = new Map();
  for (const u of daten.umsaetze) {
    try {
      const t = JSON.parse(await lies("bh-umsatz", u.daten));
      if (!S.umsaetze.has(u.konto)) S.umsaetze.set(u.konto, []);
      S.umsaetze.get(u.konto).push(t);
    } catch { /* übersprungen */ }
  }
  S.phase = "bereit";
}

async function neuLaden(meldung = null) {
  setBeschaeftigt(true);
  try {
    await laden();
    if (meldung) S.meldung = meldung;
  } catch (err) {
    if (err.status === 401 || err.code === "PT401" || err.name === "OperationError") abmelden(fehlertext(err));
    else S.meldung = { art: "schlecht", text: fehlertext(err) };
  } finally { setBeschaeftigt(false); render(); }
}

function setBeschaeftigt(an) {
  S.beschaeftigt = an;
  app.classList.toggle("laedt", an);
}

// ---------------------------------------------------------------- Aktionen

async function entsperren() {
  const feld = document.getElementById("kennwort");
  const hinweis = document.getElementById("sperr-hinweis");
  const kw = normalizeKennwort(feld.value);
  if (!isKennwort(kw)) {
    hinweis.textContent = kw.length !== KENNWORT_LEN ? `Das Kennwort hat ${KENNWORT_LEN} Zeichen, eingegeben sind ${kw.length}.` : "Das Kennwort enthält ein Zeichen, das nicht vorkommt.";
    feld.focus();
    return;
  }
  hinweis.textContent = "Prüfe …";
  setBeschaeftigt(true);
  try {
    const master = await masterFromKennwort(kw);
    S.keys = await keysFromMaster(master);
    await laden();
    LS.set("key", toB64(master));
    S.sperrText = null;
  } catch (err) {
    S.keys = null; S.phase = "gesperrt";
    S.sperrText = fehlertext(err);
  } finally { setBeschaeftigt(false); render(); }
}

async function einrichten() {
  setBeschaeftigt(true);
  try {
    const paar = await schluesselpaar();
    const privatEnc = await encrypt(S.keys.aes, "bh-privat", paar.privat);
    await rpc("bh_setup", { p_token: S.keys.token, p_oeffentlich: paar.oeffentlich, p_privat_enc: privatEnc });
    await laden();
    S.meldung = { art: "gut", text: "Eingerichtet. Jetzt die erste Bank hinzufügen." };
  } catch (err) {
    S.meldung = { art: "schlecht", text: fehlertext(err) };
  } finally { setBeschaeftigt(false); render(); }
}

async function bankenLaden() {
  if (S.banken) return;
  try { S.banken = (await hub("banken")).banken; }
  catch (err) { S.meldung = { art: "schlecht", text: `Bankliste: ${fehlertext(err)}` }; S.hinzufuegen = false; }
}

async function freigabeStarten(bank, psu) {
  setBeschaeftigt(true);
  try {
    const { url } = await hub("starten", { bank, psu_type: psu });
    location.href = url;
  } catch (err) {
    S.meldung = { art: "schlecht", text: `${bank}: ${fehlertext(err)}` };
    setBeschaeftigt(false); render();
  }
}

async function jetztAbrufen() {
  setBeschaeftigt(true);
  S.meldung = { art: "", text: "Rufe alle Banken ab – das kann eine Minute dauern …" };
  render();
  try {
    const { ergebnisse } = await hub("abrufen");
    const neu = ergebnisse.reduce((s, e) => s + (e.neu ?? 0), 0);
    const probleme = ergebnisse.filter((e) => e.ergebnis !== "ok");
    const text = ergebnisse.length === 0 ? "Keine aktive Freigabe zum Abrufen."
      : `${ergebnisse.length} Freigabe(n) abgerufen, ${neu} neue Umsätze.` + (probleme.length ? ` Probleme: ${probleme.map((e) => `${e.bank} – ${e.fehler[0] ?? e.ergebnis}`).join("; ")}` : "");
    await neuLaden({ art: probleme.length ? "schlecht" : "gut", text });
  } catch (err) {
    S.meldung = { art: "schlecht", text: fehlertext(err) };
    setBeschaeftigt(false); render();
  }
}

function abmelden(text = null) {
  LS.del("key");
  Object.assign(S, { keys: null, status: null, konten: [], salden: new Map(), umsaetze: new Map(), phase: "gesperrt", sperrText: text, meldung: null });
}

// ---------------------------------------------------------------- Darstellung

function htmlGesperrt() {
  return `
    <h1>Bank-Hub</h1>
    <p class="leise">Mit dem Kennwort der Portfolio-App entsperren. Es bleibt auf diesem Gerät gespeichert.</p>
    <div class="karte">
      <label for="kennwort" class="leise">Kennwort (${KENNWORT_LEN} Zeichen)</label>
      <input id="kennwort" class="kennwort" type="password" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="40">
      <div class="knoepfe"><button data-aktion="entsperren">Entsperren</button></div>
      <p id="sperr-hinweis" class="fehlertext">${esc(S.sperrText ?? "")}</p>
    </div>`;
}

function htmlEinrichten() {
  return `
    <h1>Bank-Hub</h1>
    ${htmlMeldung()}
    <div class="karte">
      <p><strong>Einmal einrichten</strong></p>
      <p class="leise">Die App erzeugt ein Schlüsselpaar. Mit dem öffentlichen Teil verschlüsselt der Hub jeden Abruf; der private Teil
        wird mit deinem Kennwort verschlüsselt abgelegt. Lesbar sind die Umsätze danach nur hier mit Kennwort.</p>
      <div class="knoepfe"><button data-aktion="einrichten">Einrichten</button></div>
    </div>`;
}

function htmlMeldung() {
  if (!S.meldung) return "";
  return `<div class="meldung ${esc(S.meldung.art)}" role="status">${esc(S.meldung.text)}
    <button class="knopf-link" data-aktion="meldung-weg">ausblenden</button></div>`;
}

function markeFuer(f) {
  if (f.status !== "AUTHORIZED") return `<span class="marke schlecht">${f.status === "REVOKED" ? "widerrufen" : "ungültig"}</span>`;
  if (f.gueltig_bis) {
    const t = tageBis(f.gueltig_bis);
    if (t < 0) return `<span class="marke schlecht">abgelaufen</span>`;
    if (t <= 14) return `<span class="marke achtung">läuft ab</span>`;
  }
  if (f.letzter_fehler) return `<span class="marke achtung">Fehler</span>`;
  return `<span class="marke gut">aktiv</span>`;
}

function htmlFreigaben() {
  const liste = S.status?.freigaben ?? [];
  const karten = liste.map((f) => {
    const t = f.gueltig_bis ? tageBis(f.gueltig_bis) : null;
    const dringend = f.status !== "AUTHORIZED" || (t !== null && t <= 30);
    return `
      <div class="karte">
        <div class="karte-kopf"><span class="karte-titel">${esc(f.bank)} <span class="leise">· ${artText(f.psu_type)}</span></span>${markeFuer(f)}</div>
        <div class="leise klein">gültig bis ${datum(f.gueltig_bis)}${t !== null && t >= 0 ? ` · noch ${t} Tage` : ""}
          · ${(f.konten ?? []).length} Konten · letzter Abruf ${zeitpunkt(f.letzter_abruf)}</div>
        ${f.letzter_fehler ? `<div class="fehlertext">${esc(f.letzter_fehler)}</div>` : ""}
        <div class="knoepfe"><button class="${dringend ? "" : "zweit "}klein" data-aktion="erneuern" data-bank="${esc(f.bank)}" data-psu="${esc(f.psu_type)}">Erneuern</button></div>
      </div>`;
  }).join("");
  return `
    <h2>Freigaben</h2>
    ${karten || `<p class="leise">Noch keine Bank freigegeben.</p>`}
    <div class="knoepfe">
      <button data-aktion="hinzufuegen">${S.hinzufuegen ? "Abbrechen" : "Bank hinzufügen"}</button>
      <button class="zweit" data-aktion="abrufen"${liste.length ? "" : " disabled"}>Jetzt abrufen</button>
    </div>
    ${S.hinzufuegen ? htmlHinzufuegen() : ""}`;
}

function htmlHinzufuegen() {
  if (!S.banken) return `<div class="karte leise">Lade Bankliste …</div>`;
  const woerter = S.suche.toLowerCase().replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u").split(/\s+/).filter(Boolean);
  const norm = (s) => s.toLowerCase().replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u");
  const treffer = woerter.length ? S.banken.filter((b) => woerter.every((w) => norm(b.name).includes(w))).slice(0, 40) : [];
  const g = S.gewaehlt ? S.banken.find((b) => b.name === S.gewaehlt) : null;
  const arten = g ? (g.psu_types?.length ? g.psu_types : ["personal"]) : [];
  return `
    <div class="karte">
      <label for="suche" class="leise">Bank suchen (z. B. consors, commerz, postbank, sparkasse fürstenfeldbruck)</label>
      <input id="suche" type="search" autocomplete="off" value="${esc(S.suche)}">
      ${woerter.length && !treffer.length ? `<p class="leise">Kein Treffer.</p>` : ""}
      ${treffer.length ? `<ul class="bankliste">${treffer.map((b) => `<li><button data-aktion="bank-waehlen" data-bank="${esc(b.name)}" class="${b.name === S.gewaehlt ? "gewaehlt" : ""}">${esc(b.name)}${b.beta ? " (Beta)" : ""}</button></li>`).join("")}</ul>` : ""}
      ${g ? `
        <p class="leise klein">Weiter zur Anmeldung bei ${esc(g.name)}. Die Bank fragt nach Kontostand und Umsätzen – bitte zustimmen.
          Danach kommst du hierher zurück.</p>
        <div class="knoepfe">${arten.map((a) => `<button data-aktion="bank-starten" data-bank="${esc(g.name)}" data-psu="${esc(a)}">${arten.length > 1 ? artText(a) : "Weiter zur Bank"}</button>`).join("")}</div>` : ""}
    </div>`;
}

function htmlKonten() {
  if (!S.konten.length) return "";
  const karten = S.konten.map((k) => {
    const st = kontostand(S.salden.get(k.konto));
    const liste = S.umsaetze.get(k.konto) ?? [];
    const offen = S.offen.has(k.konto);
    const zeigen = S.alle.has(k.konto) ? liste : liste.slice(0, 30);
    const titel = k.produkt || k.name || (k.art === "SVGS" ? "Sparkonto" : "Konto");
    return `
      <div class="karte">
        <div class="karte-kopf">
          <span><span class="karte-titel">${esc(titel)}</span><br><span class="leise klein">${esc(k.bank)} · ${k.iban ? `…${esc(k.iban.slice(-4))}` : "ohne IBAN"}${k.waehrung && k.waehrung !== "EUR" ? ` · ${esc(k.waehrung)}` : ""}</span></span>
          <span class="saldo">${st ? betrag(st.wert, st.waehrung) : "–"}</span>
        </div>
        <button class="knopf-link" data-aktion="umsaetze" data-konto="${esc(k.konto)}">${offen ? "Umsätze ausblenden" : `${liste.length} Umsätze (${TAGE_ANZEIGE} Tage)`}</button>
        ${offen ? `<ul class="umsaetze">${zeigen.map((t) => {
          const b = vorzeichen(t);
          return `<li><div class="zeile"><span>${datum(t.booking_date ?? t.value_date)} · ${esc(gegenpartei(t) || "–")}</span>
            <span class="betrag${b > 0 ? " plus" : ""}">${betrag(b, t.transaction_amount?.currency ?? "EUR")}</span></div>
            ${zweck(t) ? `<div class="zweck">${esc(zweck(t))}</div>` : ""}</li>`;
        }).join("")}</ul>
        ${liste.length > zeigen.length ? `<button class="knopf-link" data-aktion="alle" data-konto="${esc(k.konto)}">alle ${liste.length} zeigen</button>` : ""}` : ""}
      </div>`;
  }).join("");
  return `<h2>Konten</h2>${karten}`;
}

function htmlNebenbei() {
  const thema = S.status?.ntfy_thema ?? "";
  const prot = S.status?.protokoll ?? [];
  return `
    <h2>Erinnerungen</h2>
    <div class="karte">
      <p class="leise">Der Hub meldet sich per Push, wenn ein Abruf scheitert oder eine Freigabe in 14 Tagen abläuft.
        Dazu in der App „ntfy“ (App Store) dieses Thema auf ntfy.sh abonnieren:</p>
      <p class="thema">${esc(thema)}</p>
      <div class="knoepfe"><button class="zweit klein" data-aktion="kopieren" data-text="${esc(thema)}">Thema kopieren</button></div>
    </div>
    <details>
      <summary>Protokoll der letzten Abrufe</summary>
      <ul class="protokoll">${prot.map((p) => `<li><div class="zeile"><span>${zeitpunkt(p.zeit)} · ${esc(p.bank ?? "")}</span><span>${esc(p.ergebnis)} · ${p.neu} neu</span></div>
        ${p.fehler ? `<div class="fehlertext">${esc(p.fehler)}</div>` : ""}</li>`).join("") || "<li class=\"leise\">noch keine</li>"}</ul>
    </details>
    <div class="fuss"><span>Bank-Hub ${VERSION}</span><button class="knopf-link" data-aktion="abmelden">Abmelden</button></div>`;
}

function render() {
  const fokus = document.activeElement?.id;
  if (S.phase === "start") app.innerHTML = `<h1>Bank-Hub</h1><p class="leise">Lade …</p>`;
  else if (S.phase === "gesperrt") app.innerHTML = htmlGesperrt();
  else if (S.phase === "einrichten") app.innerHTML = htmlEinrichten();
  else {
    const anzahl = S.status?.freigaben?.length ?? 0;
    app.innerHTML = `
      <div class="kopf"><h1>Bank-Hub</h1><span class="leise klein">${anzahl} Freigabe(n)</span></div>
      ${htmlMeldung()}${htmlFreigaben()}${htmlKonten()}${htmlNebenbei()}`;
  }
  if (fokus === "suche") {
    const f = document.getElementById("suche");
    if (f) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
  }
  if (S.phase === "gesperrt") document.getElementById("kennwort")?.focus();
}

// ---------------------------------------------------------------- Ereignisse

app.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-aktion]");
  if (!el || S.beschaeftigt) return;
  const a = el.dataset.aktion;
  if (a === "entsperren") return entsperren();
  if (a === "einrichten") return einrichten();
  if (a === "meldung-weg") { S.meldung = null; return render(); }
  if (a === "hinzufuegen") {
    S.hinzufuegen = !S.hinzufuegen; S.gewaehlt = null;
    render();
    if (S.hinzufuegen) { await bankenLaden(); render(); document.getElementById("suche")?.focus(); }
    return;
  }
  if (a === "bank-waehlen") { S.gewaehlt = el.dataset.bank; return render(); }
  if (a === "bank-starten" || a === "erneuern") return freigabeStarten(el.dataset.bank, el.dataset.psu);
  if (a === "abrufen") return jetztAbrufen();
  if (a === "umsaetze") { const k = el.dataset.konto; S.offen.has(k) ? S.offen.delete(k) : S.offen.add(k); return render(); }
  if (a === "alle") { S.alle.add(el.dataset.konto); return render(); }
  if (a === "kopieren") {
    try { await navigator.clipboard.writeText(el.dataset.text); el.textContent = "Kopiert"; } catch { el.textContent = "Bitte von Hand kopieren"; }
    return;
  }
  if (a === "abmelden") { abmelden(); return render(); }
});
app.addEventListener("input", (ev) => {
  if (ev.target.id === "suche") { S.suche = ev.target.value; S.gewaehlt = null; render(); }
});
app.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && ev.target.id === "kennwort") entsperren();
});

// ---------------------------------------------------------------- Start

function meldungAusAdresse() {
  const q = new URLSearchParams(location.search);
  const f = q.get("freigabe");
  if (!f) return null;
  history.replaceState(null, "", location.pathname);
  if (f === "ok") {
    return { art: "gut", text: `${q.get("bank") ?? "Bank"} ist freigegeben (${q.get("konten") ?? "?"} Konten). Die Umsätze werden gerade geholt – in einer Minute neu laden.` };
  }
  return { art: "schlecht", text: `Freigabe${q.get("bank") ? ` für ${q.get("bank")}` : ""} hat nicht geklappt: ${q.get("grund") ?? "unbekannter Grund"}` };
}

async function start() {
  const meldung = meldungAusAdresse();
  // Gleiches Kennwort wie die Portfolio-App: liegt deren Schlüssel im selben Browser, geht es ohne Eingabe.
  let key = LS.get("key");
  if (!key) { try { key = JSON.parse(localStorage.getItem("portfolio:key") ?? "null"); } catch { key = null; } }
  if (!key) { S.phase = "gesperrt"; S.meldung = meldung; return render(); }
  try {
    S.keys = await keysFromMaster(fromB64(key));
    render();
    await laden();
    LS.set("key", key);
    S.meldung = meldung;
  } catch (err) {
    if (err.status === 401 || err.code === "PT401" || err.name === "OperationError") abmelden(fehlertext(err));
    else { S.phase = S.phase === "start" ? "gesperrt" : S.phase; S.sperrText = fehlertext(err); }
    S.meldung = meldung;
  }
  render();
}
start();
