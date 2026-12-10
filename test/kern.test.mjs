import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, pgliteDb, rpcAnon, testSchluessel, enableSchluessel, fakeEnable, tx } from "./_hilfen.mjs";
import { encrypt, decrypt } from "../public/lib/kennwort.js";
import { schluesselpaar, importierePrivat, entschluessler } from "../public/lib/hybrid.js";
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
  return { db, s, token, deps, fake, ntfy, rufe, lesen, freigeben, cron, consorsGiro, kaffee, aes };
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
