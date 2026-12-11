import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, pgliteDb, rpcAnon, testSchluessel, enableSchluessel, fakeEnable, tx } from "./_hilfen.mjs";
import { encrypt, decrypt } from "../public/lib/kennwort.js";
import { schluesselpaar, importierePrivat, entschluessler, neuerCode } from "../public/lib/hybrid.js";
import { empfaengerVorbereiten, nachreichPakete } from "../public/lib/empfaenger.js";
import { lieferungHandler, betragMitVorzeichen } from "../supabase/functions/_shared/lieferung.js";
import { bankhubLaden, fuerTragweite, alsOrtszeit } from "../public/lib/anbindung-v1.js";
import {
  APP_ID, CALLBACK_URL, PAGES_URL, fingerabdruck, normal, nummerieren, abdruckSchluessel, gueltigBis, kontenAus,
  bankhubHandler, callbackHandler, abrufHandler,
} from "../supabase/functions/_shared/kern.js";

const JETZT = new Date("2026-12-10T05:00:00Z");

test("Fingerabdruck: Schreibweise egal, Betrag und Gegenkonto zählen", async () => {
  const a = tx("2026-12-01", "10.00", "Rechnung  4711", { name: "Müller GmbH", iban: "DE02 1203 0000 0000 2020 51" });
  const b = tx("2026-12-01", "10.00", "rechnung 4711", { name: "MÜLLER GmbH", iban: "DE02120300000000202051" });
  const c = tx("2026-12-01", "10.01", "Rechnung 4711", { name: "Müller GmbH", iban: "DE02120300000000202051" });
  assert.deepEqual(fingerabdruck(a), fingerabdruck(b));
  assert.notDeepEqual(fingerabdruck(a), fingerabdruck(c));
  assert.equal(normal("Straße Ärger Öl Übel"), "strasse aerger oel uebel");
  const k = await abdruckSchluessel("geheim");
  const n = await nummerieren(k, [a, b, c, a]);
  assert.deepEqual(n.map((z) => z.nr), [1, 2, 1, 3]);
  assert.match(n[0].abdruck, /^[0-9a-f]{64}$/);
  const k2 = await abdruckSchluessel("anderes");
  assert.notEqual((await nummerieren(k2, [a]))[0].abdruck, n[0].abdruck, "Abdruck hängt vom Geheimnis ab");
});

test("Gültigkeit und Kontenliste", () => {
  assert.equal(gueltigBis({ maximum_consent_validity: 15552000 }, JETZT), "2027-06-07T05:00:00Z");
  assert.equal(gueltigBis({ maximum_consent_validity: 7776000 }, JETZT), "2027-03-09T05:00:00Z");
  assert.equal(gueltigBis({}, JETZT), "2027-03-09T05:00:00Z");
  assert.equal(gueltigBis({ maximum_consent_validity: 99999999 }, JETZT), "2027-06-07T05:00:00Z", "höchstens 180 Tage");
  const s = { accounts: ["u1", "u2"], accounts_data: [{ uid: "u1", identification_hash: "h1" }] };
  const { liste, details } = kontenAus(s, [{ uid: "u2", account_id: { iban: "DE00123" }, product: "Tagesgeld" }]);
  assert.deepEqual(liste, [{ uid: "u1", konto: "h1" }, { uid: "u2", konto: "u2" }]);
  assert.equal(details[1].iban, "DE00123");
  assert.equal(details[1].produkt, "Tagesgeld");
});

// ---------------------------------------------------------------- Ablauf mit nachgebautem Enable Banking

async function aufbau() {
  const db = await freshDb();
  const s = pgliteDb(db);
  const { aes, token } = await testSchluessel();
  await rpcAnon(db, "pf_setup", { p_token: token });
  const paar = await schluesselpaar();
  const privatEnc = await encrypt(aes, "bh-privat", paar.privat);
  await rpcAnon(db, "bh_setup", { p_token: token, p_oeffentlich: paar.oeffentlich, p_privat_enc: privatEnc });

  const consorsGiro = [tx("2026-09-20", "100.00", "Wertpapierkauf", { name: "" }), tx("2026-12-01", "50.00", "Überweisung Miete", { name: "Vermieter", iban: "DE02120300000000202051" })];
  const kaffee = [tx("2026-12-09", "3.20", "Kartenzahlung Café"), tx("2026-12-09", "3.20", "Kartenzahlung Café"), tx("2026-12-09", "8.00", "offen", { status: "PDNG" })];
  const banken = {
    Consorsbank: { psu_types: ["personal"], maximum_consent_validity: 15552000, konten: [
      { uid: "u-giro", hash: "hash-giro", iban: "DE11500105170000001234", product: "Girokonto", currency: "EUR", umsaetze: () => consorsGiro, seitengroesse: 1 },
      { uid: "u-tg", hash: "hash-tg", iban: "DE11500105170000009876", product: "Tagesgeld", currency: "EUR", umsaetze: [], fehlerLongest: true },
    ] },
    Commerzbank: { psu_types: ["personal", "business"], maximum_consent_validity: 7776000, konten: [
      { uid: "u-cb", hash: "hash-cb", iban: "DE89370400440532013000", product: "Konto", currency: "EUR", umsaetze: () => kaffee, fehlerSaldo: true },
    ] },
  };
  const { pem, publicKey } = await enableSchluessel();
  const fake = fakeEnable({ appId: APP_ID, publicKey, banken });
  const ntfy = [];
  const fetchFn = async (url, init) => {
    if (String(url).startsWith("https://ntfy.test")) { ntfy.push(JSON.parse(init.body)); return new Response("{}"); }
    return fake.fetchFn(url, init);
  };
  const hintergrund = [];
  const deps = { db: s, enablePemB64: btoa(pem), fetchFn, enableApi: "https://enable.test", ntfyUrl: "https://ntfy.test",
    jetzt: JETZT, hintergrund: (p) => hintergrund.push(p) };
  const app = bankhubHandler(deps);
  const rufe = async (body) => {
    const r = await app(new Request("https://x/functions/v1/bankhub", { method: "POST", body: JSON.stringify({ token, ...body }) }));
    return { status: r.status, body: await r.json() };
  };
  const lesen = async () => {
    const d = await rpcAnon(db, "bh_daten", { p_token: token });
    const st = await rpcAnon(db, "bh_status", { p_token: token });
    const priv = await importierePrivat(await decrypt(aes, "bh-privat", st.privat_enc));
    const e = entschluessler(priv);
    const umsaetze = [];
    for (const u of d.umsaetze) umsaetze.push({ konto: u.konto, nr: u.nr, ...JSON.parse(await e("bh-umsatz", u.daten)) });
    const salden = [];
    for (const x of d.salden) salden.push({ konto: x.konto, ...JSON.parse(await e("bh-saldo", x.daten)) });
    const konten = [];
    for (const f of st.freigaben) if (f.konten_enc) konten.push(...JSON.parse(await e("bh-konten", f.konten_enc)));
    return { umsaetze, salden, konten, st };
  };
  const freigeben = async (bank, psu = "personal") => {
    const r = await rufe({ aktion: "starten", bank, psu_type: psu });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const state = new URL(r.body.url).searchParams.get("state");
    const cb = await callbackHandler(deps)(new Request(`${CALLBACK_URL}?state=${state}&code=CODE-${state}`));
    await Promise.all(hintergrund.splice(0));
    return cb;
  };
  const cronGeheim = (await s.call("bh_konfig_lesen")).cron_geheim;
  const cron = async (geheim = cronGeheim) => {
    const r = await abrufHandler(deps)(new Request("https://x/functions/v1/bankhub-abruf", { method: "POST", headers: { "x-bankhub-cron": geheim }, body: "{}" }));
    return { status: r.status, body: await r.json() };
  };
  const lieschen = async () => {
    const st = await rpcAnon(db, "bh_status", { p_token: token });
    return entschluessler(await importierePrivat(await decrypt(aes, "bh-privat", st.privat_enc)));
  };
  return { db, s, token, deps, fake, ntfy, rufe, lesen, lieschen, freigeben, cron, consorsGiro, kaffee, aes };
}

test("Freigabe über die App: Start, Rücksprung, erster Abruf verschlüsselt", async () => {
  const t = await aufbau();
  const falsch = await t.deps.db;
  const r401 = await bankhubHandler(t.deps)(new Request("https://x", { method: "POST", body: JSON.stringify({ aktion: "banken", token: "0".repeat(64) }) }));
  assert.equal(r401.status, 401);
  assert.ok(falsch);

  const banken = await t.rufe({ aktion: "banken" });
  assert.deepEqual(banken.body.banken.map((b) => b.name), ["Consorsbank", "Commerzbank"]);

  const cb = await t.freigeben("Consorsbank");
  assert.equal(cb.status, 302);
  const ziel = new URL(cb.headers.get("Location"));
  assert.equal(ziel.origin + ziel.pathname, PAGES_URL);
  assert.equal(ziel.searchParams.get("freigabe"), "ok");
  assert.equal(ziel.searchParams.get("konten"), "2");

  const auth = t.fake.log.find((l) => l.pfad === "/auth").body;
  assert.equal(auth.redirect_url, CALLBACK_URL);
  assert.equal(auth.access.valid_until, "2027-06-07T05:00:00Z");
  assert.deepEqual(Object.keys(auth.access), ["valid_until"]);

  const tx = t.fake.log.filter((l) => l.pfad.endsWith("/transactions"));
  assert.equal(tx[0].query.strategy, "longest", "erster Abruf möglichst weit zurück");
  assert.equal(tx[0].query.date_from, "2026-01-01");
  const tg = tx.filter((l) => l.pfad.includes("u-tg"));
  assert.deepEqual(tg.map((l) => l.query.strategy ?? "–"), ["longest", "–"], "bei Ablehnung zurück auf 89 Tage");
  assert.equal(tg[1].query.date_from, "2026-09-12");
  assert.equal(tx.filter((l) => l.pfad.includes("u-giro")).length, 2, "zwei Seiten beim Girokonto");

  const { umsaetze, salden, konten, st } = await t.lesen();
  assert.equal(umsaetze.length, 2);
  assert.ok(umsaetze.every((u) => u.konto === "hash-giro"), "Konto über den stabilen Hash der Bank");
  assert.equal(salden.length, 2);
  assert.deepEqual(konten.map((k) => k.iban), ["DE11500105170000001234", "DE11500105170000009876"]);
  assert.equal(st.freigaben[0].bank, "Consorsbank");
  assert.equal(st.protokoll[0].ergebnis, "ok");

  // nichts davon im Klartext in der Datenbank
  const roh = JSON.stringify((await t.db.query("select * from public.bh_umsaetze")).rows) + JSON.stringify((await t.db.query("select * from public.bh_freigaben")).rows) + JSON.stringify((await t.db.query("select * from public.bh_salden")).rows);
  for (const klar of ["Miete", "Vermieter", "DE11500105170000001234", "DE021203", "100.00", "Wertpapierkauf"]) assert.ok(!roh.includes(klar), `${klar} steht im Klartext`);
});

test("Täglicher Abruf: Geheimnis nötig, keine Dubletten, Wiederholungen am selben Tag, vorgemerkte bleiben weg", async () => {
  const t = await aufbau();
  await t.freigeben("Consorsbank");
  await t.freigeben("Commerzbank", "business");
  let l = await t.lesen();
  assert.equal(l.umsaetze.filter((u) => u.konto === "hash-cb").length, 2, "zwei gleiche Kaffees, der vorgemerkte fehlt");
  assert.deepEqual(l.umsaetze.filter((u) => u.konto === "hash-cb").map((u) => u.nr).sort(), [1, 2]);
  assert.equal(l.salden.length, 2, "Commerzbank-Saldo fehlgeschlagen");
  assert.equal(l.st.protokoll[0].ergebnis, "teilweise");

  assert.equal((await t.cron("falsch")).status, 401);
  assert.equal((await t.cron("")).status, 401);

  let r = await t.cron();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.ergebnisse.map((e) => [e.bank, e.neu]), [["Commerzbank", 0], ["Consorsbank", 0]]);
  const letzte = t.fake.log.filter((x) => x.pfad.endsWith("/transactions")).slice(-1)[0];
  assert.equal(letzte.query.strategy, undefined);
  assert.equal(letzte.query.date_from, new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10), "ab dem letzten Abruf minus 7 Tage Überlappung");

  t.consorsGiro.push(tx("2026-12-09", "20.00", "Neue Buchung"));
  t.kaffee.push(tx("2026-12-09", "3.20", "Kartenzahlung Café"));
  r = await t.cron();
  assert.deepEqual(r.body.ergebnisse.map((e) => [e.bank, e.neu]), [["Commerzbank", 1], ["Consorsbank", 1]]);
  r = await t.cron();
  assert.deepEqual(r.body.ergebnisse.map((e) => e.neu), [0, 0]);
  l = await t.lesen();
  assert.equal(l.umsaetze.length, 2 + 3 + 1);
  assert.ok(t.ntfy.some((n) => n.title.includes("Fehlern") && n.message.includes("Commerzbank")), "Fehler wird gemeldet");
  assert.ok(t.ntfy.every((n) => n.click === PAGES_URL));
});

test("Abgelaufene Freigabe, Erinnerung vor Ablauf, Übernahme einer bestehenden Sitzung", async () => {
  const t = await aufbau();
  await t.freigeben("Consorsbank");
  await t.freigeben("Commerzbank");
  // Commerzbank widerruft, Consors läuft in 10 Tagen ab
  const [sidConsors, sidCb] = [...t.fake.sitzungen.keys()];
  t.fake.sitzungen.get(sidCb).status = "REVOKED";
  await t.db.query("update public.bh_freigaben set gueltig_bis = $1 where session_id = $2", ["2026-12-20T00:00:00Z", sidConsors]);
  t.deps.jetzt = new Date();
  let r = await t.cron();
  assert.deepEqual(r.body.ergebnisse.map((e) => e.ergebnis).sort(), ["ok", "ungueltig"]);
  const st = await rpcAnon(t.db, "bh_status", { p_token: t.token });
  assert.equal(st.freigaben.find((f) => f.bank === "Commerzbank").status, "REVOKED");
  assert.match(st.freigaben.find((f) => f.bank === "Commerzbank").letzter_fehler, /erneuern/);
  const erinnerungen = t.ntfy.filter((n) => n.title.includes("läuft ab"));
  assert.equal(erinnerungen.length, 1);
  r = await t.cron();
  assert.equal(r.body.ergebnisse.length, 1, "widerrufene Freigabe wird nicht mehr abgerufen");
  assert.equal(t.ntfy.filter((n) => n.title.includes("läuft ab")).length, 1, "höchstens alle drei Tage erinnern");

  // Übernahme: Sitzung existiert bei Enable Banking (z. B. vom Testskript), Kontodaten kommen aus der Sitzungsdatei
  const state = "uebernahme-state-123456";
  t.fake.auths.set(state, { aspsp: { name: "Commerzbank" }, psu_type: "business", access: { valid_until: "2027-03-01T00:00:00Z" } });
  const neu = await t.fake.fetchFn("https://enable.test/sessions", { method: "POST", headers: { Authorization: await (async () => {
    const { enableClient } = await import("../supabase/functions/_shared/kern.js");
    let h; const c = enableClient({ pem: atob(t.deps.enablePemB64), fetchFn: async (u, i) => { h = i.headers.Authorization; return new Response("{}"); }, api: "https://enable.test" });
    await c.get("/x"); return h; })() }, body: JSON.stringify({ code: `CODE-${state}` }) });
  const sitzung = await neu.json();
  const u = await t.rufe({ aktion: "uebernehmen", session_id: sitzung.session_id, konten: sitzung.accounts });
  assert.equal(u.status, 200, JSON.stringify(u.body));
  assert.equal(u.body.bank, "Commerzbank");
  assert.equal(u.body.psu_type, "business");
  const l = await t.lesen();
  assert.ok(l.konten.some((k) => k.iban === "DE89370400440532013000"));
  const schlecht = await t.rufe({ aktion: "uebernehmen", session_id: "gibt-es-nicht-123" });
  assert.equal(schlecht.status, 502);
});

test("Rücksprung mit Fehler, unbekanntem state; nicht eingerichteter Hub", async () => {
  const t = await aufbau();
  const cb = callbackHandler(t.deps);
  let r = await cb(new Request(`${CALLBACK_URL}?state=unbekannt&code=x`));
  assert.equal(new URL(r.headers.get("Location")).searchParams.get("freigabe"), "fehler");
  const start = await t.rufe({ aktion: "starten", bank: "Consorsbank", psu_type: "personal" });
  const state = new URL(start.body.url).searchParams.get("state");
  r = await cb(new Request(`${CALLBACK_URL}?state=${state}&error=access_denied&error_description=Abgebrochen`));
  const z = new URL(r.headers.get("Location")).searchParams;
  assert.equal(z.get("freigabe"), "fehler");
  assert.equal(z.get("bank"), "Consorsbank");
  assert.equal(z.get("grund"), "Abgebrochen");
  r = await cb(new Request(`${CALLBACK_URL}?state=${state}&code=CODE-${state}`));
  assert.equal(new URL(r.headers.get("Location")).searchParams.get("freigabe"), "fehler", "state gilt nur einmal");
  assert.equal((await t.rufe({ aktion: "starten", bank: "Gibtsnicht" })).status, 400);
  assert.equal((await t.rufe({ aktion: "starten", bank: "Consorsbank", psu_type: "business" })).status, 400);
  assert.equal((await t.rufe({ aktion: "quatsch" })).status, 400);

  await t.db.query("update public.bh_konfig set oeffentlich = null");
  const r412 = await t.rufe({ aktion: "banken" });
  assert.equal(r412.status, 412);
  assert.equal((await t.cron()).status, 200);
});

test("Schlüssel aus dem Dashboard: Zeilenumbrüche dürfen fehlen", async () => {
  const { enableClient } = await import("../supabase/functions/_shared/kern.js");
  const { pem } = await enableSchluessel();
  for (const variante of [pem, pem.replace(/\n/g, " "), pem.replace(/\n/g, ""), pem.replace(/\n/g, "\r\n")]) {
    let kopf;
    const c = enableClient({ pem: variante, api: "https://enable.test", fetchFn: async (_u, i) => { kopf = i.headers.Authorization; return new Response("{}"); } });
    await c.get("/application");
    assert.match(kopf, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  }
  assert.throws(() => enableClient({ pem: "" }), /ENABLE_PRIVATE_KEY/);
});

// ---------------------------------------------------------------- Empfänger (signbot)

test("Empfänger: anlegen wie die App, Verlauf nachreichen, Kopie beim Abruf, Abholung mit Code, Löschen", async () => {
  const t = await aufbau();
  await t.freigeben("Consorsbank");
  await t.freigeben("Commerzbank", "business");
  const l = await t.lesen();
  const cb = l.konten.filter((k) => k.konto === "hash-cb").map((k) => ({ ...k, bank: "Commerzbank" }));
  assert.equal(cb.length, 1);

  // App: Empfänger anlegen und Verlauf nachreichen
  const v = await empfaengerVorbereiten(" signbot ", cb);
  assert.equal(v.anlegen.name, "signbot");
  const { id } = await rpcAnon(t.db, "bh_empfaenger_anlegen", { p_token: t.token, p: v.anlegen });
  const daten = await rpcAnon(t.db, "bh_daten", { p_token: t.token });
  const pakete = await nachreichPakete(id, v.schluessel, new Set(["hash-cb"]), daten, await t.lieschen(), 1);
  assert.equal(pakete.length, 2, "zwei Umsätze, Paketgröße 1");
  assert.equal(pakete[0].salden.length, 0, "Commerzbank-Saldo war fehlgeschlagen");
  let neu = 0;
  for (const p of pakete) neu += (await rpcAnon(t.db, "bh_lieferung_nachreichen", { p_token: t.token, p })).neu;
  assert.equal(neu, 2);

  const abholen = async ({ code = v.code, nach, max, methode = "GET", rumpf } = {}) => {
    const u = new URL("https://x/functions/v1/bankhub-lieferung");
    if (nach !== undefined) u.searchParams.set("nach", String(nach));
    if (max !== undefined) u.searchParams.set("max", String(max));
    const headers = code === null ? {} : { "x-bankhub-code": code };
    const r = await lieferungHandler({ db: t.s })(new Request(u, { method: methode, headers, body: rumpf }));
    assert.equal(r.headers.get("access-control-allow-origin"), null, "keine Freigabe für Browser");
    return { status: r.status, body: await r.json() };
  };
  const altern = () => t.db.exec("update public.bh_lieferungen set bereit_am = now() - interval '3 minutes'");

  // Zugang
  assert.equal((await abholen({ code: null })).status, 401);
  assert.equal((await abholen({ code: "falsch" })).status, 401);
  assert.equal((await abholen({ code: neuerCode() })).status, 401, "unbekannter Code");
  assert.equal((await abholen({ nach: "abc" })).status, 400);
  assert.equal((await abholen({ max: 0 })).status, 400);
  assert.equal((await abholen({ methode: "PUT" })).status, 405);

  let a = await abholen();
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.umsaetze.length, 0, "frisch bereitgestellt: erst nach zwei Minuten");
  assert.equal(a.body.weiter, 0);
  assert.deepEqual(a.body.konten.map((k) => [k.konto_id, k.iban, k.bank, k.saldo]), [["hash-cb", "DE89370400440532013000", "Commerzbank", null]]);
  await altern();
  a = await abholen();
  assert.equal(a.body.schnittstelle, "bankhub-lieferung/1");
  assert.equal(a.body.empfaenger, "signbot");
  assert.equal(a.body.umsaetze.length, 2);
  const [u1, u2] = a.body.umsaetze;
  assert.equal(u1.betrag, "-3.20");
  assert.equal(u1.richtung, "ausgang");
  assert.equal(u1.waehrung, "EUR");
  assert.equal(u1.buchungstag, "2026-12-09");
  assert.equal(u1.verwendungszweck, "Kartenzahlung Café");
  assert.equal(u1.gegenpartei.name, "Gegenpartei GmbH");
  assert.equal(u1.iban, "DE89370400440532013000");
  assert.match(u1.id, /^[0-9a-f]{64}-1$/);
  assert.match(u2.id, /^[0-9a-f]{64}-2$/, "zwei gleiche Kaffees, laufende Nummer");
  assert.equal(u1.id.slice(0, 64), u2.id.slice(0, 64));
  assert.ok(u1.lfd < u2.lfd);
  assert.equal(a.body.weiter, u2.lfd);
  assert.equal(a.body.mehr, false);
  assert.equal(u1.roh.remittance_information[0], "Kartenzahlung Café");

  // Täglicher Abruf: nur das zugeordnete Konto, Saldo kommt mit, keine Dubletten
  t.kaffee.push(tx("2026-12-10", "12.00", "Gutschrift Rechnung 2026-117", { ind: "CRDT", name: "Hausverwaltung Muster", iban: "DE02120300000000202051" }));
  t.consorsGiro.push(tx("2026-12-10", "99.00", "Privat"));
  const banken = t.fake.log.length;
  let r = await t.cron();
  assert.equal(r.status, 200);
  assert.ok(t.fake.log.length > banken);
  r = await t.cron();
  assert.ok(r.body.ergebnisse.every((e) => e.fehler.every((f) => !f.startsWith("Lieferung"))), JSON.stringify(r.body));
  const konten = (await t.db.query("select distinct konto from public.bh_lieferungen")).rows.map((x) => x.konto);
  assert.deepEqual(konten, ["hash-cb"], "Consors-Umsätze gehen nicht an signbot");
  assert.equal((await t.db.query("select count(*)::int n from public.bh_lieferungen")).rows[0].n, 3, "neue Freigabe/Abruf erzeugt keine Dubletten");
  await altern();
  a = await abholen({ nach: a.body.weiter });
  assert.equal(a.body.umsaetze.length, 1);
  assert.equal(a.body.umsaetze[0].betrag, "12.00");
  assert.equal(a.body.umsaetze[0].richtung, "eingang");
  assert.deepEqual(a.body.umsaetze[0].gegenpartei, { name: "Hausverwaltung Muster", iban: "DE02120300000000202051" });

  // Grenze und Weiterblättern, POST mit Rumpf
  a = await abholen({ max: 2 });
  assert.equal(a.body.umsaetze.length, 2);
  assert.equal(a.body.mehr, true);
  const b = await abholen({ methode: "POST", rumpf: JSON.stringify({ nach: a.body.weiter, max: 2 }) });
  assert.equal(b.body.umsaetze.length, 1);
  assert.equal(b.body.mehr, false);

  // Zweiter Empfänger für das Consors-Girokonto: Saldo kommt beim Abruf mit, Empfänger sehen nur ihre Konten
  const giro = l.konten.filter((k) => k.konto === "hash-giro").map((k) => ({ ...k, bank: "Consorsbank" }));
  const v2 = await empfaengerVorbereiten("Zweiter", giro);
  await rpcAnon(t.db, "bh_empfaenger_anlegen", { p_token: t.token, p: v2.anlegen });
  await t.cron();
  await altern();
  const z = await abholen({ code: v2.code });
  assert.deepEqual(z.body.konten.map((k) => [k.konto_id, k.iban, k.saldo?.betrag, k.saldo?.art]), [["hash-giro", "DE11500105170000001234", "100.00", "CLBD"]]);
  assert.ok(z.body.umsaetze.length >= 1 && z.body.umsaetze.every((u) => u.konto_id === "hash-giro"));
  assert.ok((await abholen()).body.umsaetze.every((u) => u.konto_id === "hash-cb"), "signbot sieht weiter nur sein Konto");

  // Erneute Freigabe derselben Konten: ersetzt die alte, liefert keine Dubletten
  await t.freigeben("Commerzbank", "business");
  assert.equal((await t.db.query("select count(*)::int n from public.bh_lieferungen where empfaenger = $1", [id])).rows[0].n, 3);

  // Klartext nirgends
  const roh = JSON.stringify((await t.db.query("select * from public.bh_lieferungen")).rows) + JSON.stringify((await t.db.query("select * from public.bh_empfaenger")).rows);
  for (const klar of ["Café", "Hausverwaltung", "DE89370400440532013000", "3.20", v.code]) assert.ok(!roh.includes(klar), `${klar} steht im Klartext`);

  // Status für die App
  const st = await rpcAnon(t.db, "bh_status", { p_token: t.token });
  const sb = st.empfaenger.find((e) => e.name === "signbot");
  assert.equal(sb.bereit, 3);
  assert.ok(sb.abholungen >= 5);
  assert.equal(st.empfaenger.length, 2);

  // Löschen: Code gilt nicht mehr, Abruf läuft ohne Fehler weiter
  await rpcAnon(t.db, "bh_empfaenger_loeschen", { p_token: t.token, p_id: id });
  assert.equal((await abholen()).status, 401);
  r = await t.cron();
  assert.ok(r.body.ergebnisse.every((e) => e.fehler.every((f) => !f.startsWith("Lieferung"))));
  assert.equal((await t.db.query("select count(*)::int n from public.bh_lieferungen where empfaenger = $1", [id])).rows[0].n, 0);
  assert.equal((await abholen({ code: v2.code })).status, 200, "der andere Empfänger bleibt");
});

test("Betrag mit Vorzeichen", () => {
  assert.equal(betragMitVorzeichen({ transaction_amount: { amount: "3.20" }, credit_debit_indicator: "DBIT" }), "-3.20");
  assert.equal(betragMitVorzeichen({ transaction_amount: { amount: "-3.20" }, credit_debit_indicator: "DBIT" }), "-3.20");
  assert.equal(betragMitVorzeichen({ transaction_amount: { amount: "12" }, credit_debit_indicator: "CRDT" }), "12");
  assert.equal(betragMitVorzeichen({ transaction_amount: {} }), null);
});

// ---------------------------------------------------------------- Anbindung für Tragweite (gleiches Kennwort)

test("Anbindung: noch nicht eingerichtet", async () => {
  const db = await freshDb();
  const { aes, token } = await testSchluessel();
  await rpcAnon(db, "pf_setup", { p_token: token });
  const d = await bankhubLaden({ token, aes, rpc: (fn, p) => rpcAnon(db, fn, p) });
  assert.equal(d.eingerichtet, false);
  assert.deepEqual([d.konten, d.umsaetze, d.freigaben], [[], [], []]);
});

test("Anbindung: laden und entschlüsseln, eigene Gegenkonten, Form des Tragweite-Datenstands", async () => {
  const t = await aufbau();
  t.consorsGiro.push(tx("2026-12-02", "1000.00", "Umbuchung aufs Tagesgeld", { name: "Kai", iban: "de11 5001 0517 0000 0098 76" }));
  t.consorsGiro.push(tx("2026-12-02", "500.00", "Haushaltsgeld", { name: "Kai", iban: "DE89370400440532013000" }));
  t.consorsGiro.push(tx("2026-12-03", "20.00", "Zinsen", { ind: "CRDT", name: "Consorsbank" }));
  await t.freigeben("Consorsbank");
  await t.freigeben("Commerzbank", "business");
  const rpc = (fn, p) => rpcAnon(t.db, fn, p);

  await assert.rejects(bankhubLaden({ token: "f".repeat(64), aes: t.aes, rpc }), (e) => e.code === "PT401", "falsches Kennwort");
  await assert.rejects(bankhubLaden({ token: t.token, rpc }), /fehlen/);
  await assert.rejects(bankhubLaden({ token: t.token, aes: t.aes, seit: "1.1.2026", rpc }), /JJJJ-MM-TT/);

  const schritte = [];
  const d = await bankhubLaden({ token: t.token, aes: t.aes, rpc, fortschritt: (n, g) => schritte.push([n, g]) });
  assert.equal(d.schnittstelle, "bankhub-anbindung/1");
  assert.equal(d.eingerichtet, true);
  assert.equal(d.uebersprungen, 0);
  assert.deepEqual(d.freigaben.map((f) => [f.bank, f.kontoart, f.status, f.konten]).sort(),
    [["Commerzbank", "geschäftlich", "AUTHORIZED", 1], ["Consorsbank", "privat", "AUTHORIZED", 2]]);
  const k = Object.fromEntries(d.konten.map((x) => [x.konto_id, x]));
  assert.deepEqual(Object.keys(k).sort(), ["hash-cb", "hash-giro", "hash-tg"]);
  assert.deepEqual([k["hash-giro"].iban, k["hash-giro"].bank, k["hash-giro"].produkt, k["hash-giro"].kontoart, k["hash-giro"].saldo.betrag, k["hash-giro"].saldo.art],
    ["DE11500105170000001234", "Consorsbank", "Girokonto", "privat", "100.00", "CLBD"]);
  assert.equal(k["hash-cb"].saldo, null, "Saldo der Commerzbank fehlte im Abruf");
  assert.equal(k["hash-cb"].kontoart, "geschäftlich");

  assert.equal(d.umsaetze.length, 7, "5 Consors + 2 Commerzbank, ohne vorgemerkte");
  assert.deepEqual(schritte.at(-1), [7, 7]);
  assert.ok(d.umsaetze.every((u, i, a) => i === 0 || a[i - 1].buchungstag <= u.buchungstag), "nach Buchungstag sortiert");
  assert.equal(new Set(d.umsaetze.map((u) => u.id)).size, 7);
  assert.ok(d.umsaetze.every((u) => !("lfd" in u) && /^[0-9a-f]{64}-\d+$/.test(u.id)));
  const nach = (zweck) => d.umsaetze.find((u) => u.verwendungszweck === zweck);
  assert.deepEqual([nach("Umbuchung aufs Tagesgeld").gegenpartei.iban, nach("Umbuchung aufs Tagesgeld").eigenes_gegenkonto], ["DE11500105170000009876", true]);
  assert.equal(nach("Haushaltsgeld").eigenes_gegenkonto, true, "Commerzbank ist auch ein eigenes Konto");
  assert.equal(nach("Überweisung Miete").eigenes_gegenkonto, false);
  assert.deepEqual([nach("Zinsen").betrag, nach("Zinsen").richtung], ["20.00", "eingang"]);
  assert.deepEqual([nach("Überweisung Miete").betrag, nach("Überweisung Miete").iban], ["-50.00", "DE11500105170000001234"]);

  const ab = await bankhubLaden({ token: t.token, aes: t.aes, rpc, seit: "2026-12-02" });
  assert.ok(ab.umsaetze.length === 5 && ab.umsaetze.every((u) => u.buchungstag >= "2026-12-02"));

  // Form des Datenstands von Tragweite: Giro und Tagesgeld gehören zum Vermögen
  const f = fuerTragweite(d, { konten: ["hash-giro", "hash-tg"] });
  assert.deepEqual(f.konten.map((x) => [x.name, x.bank, x.nr, x.saldo]), [["Girokonto", "Consorsbank", "…1234", 100], ["Tagesgeld", "Consorsbank", "…9876", 100]]);
  assert.match(f.konten[0].saldoDatum, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.deepEqual(f.tage, [{ d: "2026-12-01", raus: 50, rein: 0 }, { d: "2026-12-02", raus: 500, rein: 0 }, { d: "2026-12-03", raus: 0, rein: 20 }]);
  assert.deepEqual(f.zaehlung, { buchungen: 3, dubletten: 0, umbuchungen: 1, wertpapiere: 1 });
  assert.match(f.bankdaten, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);

  // Nur das Girokonto: Die Umbuchung aufs Tagesgeld verlässt jetzt den Bestand
  const g = fuerTragweite(d, { konten: ["hash-giro"] });
  assert.deepEqual(g.tage.find((x) => x.d === "2026-12-02"), { d: "2026-12-02", raus: 1500, rein: 0 });
  assert.equal(g.zaehlung.umbuchungen, 0);
  assert.deepEqual(fuerTragweite(d, { konten: ["hash-giro", "hash-tg"], seit: "2026-12-02" }).tage.map((x) => x.d), ["2026-12-02", "2026-12-03"]);
  assert.deepEqual(fuerTragweite(d, { konten: [] }), { konten: [], tage: [], zaehlung: { buchungen: 0, dubletten: 0, umbuchungen: 0, wertpapiere: 0 }, bankdaten: null });
  assert.throws(() => fuerTragweite(d, {}), /konten/);
  assert.equal(alsOrtszeit("2026-12-11T04:23:00Z"), "2026-12-11 05:23:00");
  assert.equal(alsOrtszeit("2026-07-01T04:23:00Z"), "2026-07-01 06:23:00");
  assert.equal(alsOrtszeit(null), null);
});

test("Entschlüsseln: gleichzeitige Aufrufe eines Stapels entpacken den Schlüssel nur einmal", async () => {
  const { schluesselpaar: paar, importiereOeffentlich, stapel } = await import("../public/lib/hybrid.js");
  const p = await paar();
  const v = await stapel(await importiereOeffentlich(p.oeffentlich));
  const blobs = await Promise.all(Array.from({ length: 20 }, (_, i) => v("bh-umsatz", `Zeile ${i}`)));
  const priv = await importierePrivat(p.privat);
  let rsa = 0;
  const echt = crypto.subtle.decrypt.bind(crypto.subtle);
  crypto.subtle.decrypt = (alg, key, data) => { if (alg.name === "RSA-OAEP") rsa++; return echt(alg, key, data); };
  try {
    const lies = entschluessler(priv);
    const texte = await Promise.all(blobs.map((b) => lies("bh-umsatz", b)));
    assert.deepEqual(texte, Array.from({ length: 20 }, (_, i) => `Zeile ${i}`));
    assert.equal(rsa, 1);
  } finally { crypto.subtle.decrypt = echt; }
});
