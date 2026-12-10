import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, pgliteDb, rpcAnon, testSchluessel } from "./_hilfen.mjs";

const H = (c) => c.repeat(64).slice(0, 64);
const blob = "h1.QUJD";

async function eingerichtet() {
  const db = await freshDb();
  const { token } = await testSchluessel();
  await rpcAnon(db, "pf_setup", { p_token: token });
  return { db, token, s: pgliteDb(db) };
}

test("Schema ist mehrfach ausführbar und hat Geheimnisse ab Werk", async () => {
  const db = await freshDb();
  const { readFileSync } = await import("node:fs");
  await db.exec(readFileSync(new URL("../supabase/2026-12-10-bankhub-schema.sql", import.meta.url), "utf8"));
  const k = await pgliteDb(db).call("bh_konfig_lesen");
  assert.match(k.abdruck_geheim, /^[0-9a-f]{64}$/);
  assert.match(k.cron_geheim, /^[0-9a-f]{64}$/);
  assert.notEqual(k.abdruck_geheim, k.cron_geheim);
  assert.match(k.ntfy_thema, /^bankhub-[0-9a-f]{20}$/);
  assert.equal(k.oeffentlich, null);
});

test("App-Funktionen prüfen das Kennwort; Dienstfunktionen sind für anon gesperrt", async () => {
  const { db, token } = await eingerichtet();
  await assert.rejects(rpcAnon(db, "bh_status", { p_token: H("a") }), (e) => e.code === "PT401");
  const st = await rpcAnon(db, "bh_status", { p_token: token });
  assert.equal(st.eingerichtet, false);
  assert.deepEqual(st.freigaben, []);
  await assert.rejects(rpcAnon(db, "bh_konfig_lesen", { p: {} }), /permission denied/);
  await assert.rejects(rpcAnon(db, "bh_umsaetze_speichern", { p: {} }), /permission denied/);
  await db.exec("set role anon");
  await assert.rejects(db.query("select * from public.bh_umsaetze"), /permission denied/);
  await assert.rejects(db.query("select * from public.bh_konfig"), /permission denied/);
  await db.exec("reset role");
});

test("Einrichten: einmalig, gleicher Schlüssel darf wiederholt werden, anderer nicht", async () => {
  const { db, token } = await eingerichtet();
  await assert.rejects(rpcAnon(db, "bh_setup", { p_token: token, p_oeffentlich: "QUJD", p_privat_enc: "klartext" }), (e) => e.code === "PT400");
  await rpcAnon(db, "bh_setup", { p_token: token, p_oeffentlich: "QUJD", p_privat_enc: "v1.WFla" });
  await rpcAnon(db, "bh_setup", { p_token: token, p_oeffentlich: "QUJD", p_privat_enc: "v1.WFla" });
  await assert.rejects(rpcAnon(db, "bh_setup", { p_token: token, p_oeffentlich: "QUJE", p_privat_enc: "v1.WFla" }), (e) => e.code === "PT409");
  const st = await rpcAnon(db, "bh_status", { p_token: token });
  assert.equal(st.eingerichtet, true);
  assert.equal(st.privat_enc, "v1.WFla");
});

test("Freigaben: speichern, ersetzen, aktiv, Status", async () => {
  const { db, token, s } = await eingerichtet();
  const k = (...namen) => namen.map((n, i) => ({ uid: `u-${n}-${i}`, konto: n }));
  const ids = async () => (await s.call("bh_freigaben_aktiv")).map((f) => f.session_id).sort();
  await s.call("bh_freigabe_speichern", { session_id: "s1", bank: "Consorsbank", psu_type: "personal", gueltig_bis: "2099-01-01T00:00:00Z", konten: k("k1", "k2"), konten_enc: blob });
  await s.call("bh_freigabe_speichern", { session_id: "s2", bank: "Commerzbank", psu_type: "personal", gueltig_bis: "2000-01-01T00:00:00Z", konten: k("c1") });
  assert.deepEqual(await ids(), ["s1"], "abgelaufene Freigabe ist nicht aktiv");

  // Erneuerung: gemeinsames Konto -> alte ersetzt (auch wenn ein Konto dazukommt)
  await s.call("bh_freigabe_speichern", { session_id: "s3", bank: "Consorsbank", psu_type: "personal", gueltig_bis: "2099-06-01T00:00:00Z", konten: k("k2", "k3") });
  assert.deepEqual(await ids(), ["s3"], "Erneuerung ersetzt die alte");

  // Zweiter Zugang derselben Bank und Kontoart mit anderen Konten -> beide bleiben
  await s.call("bh_freigabe_speichern", { session_id: "s4", bank: "Consorsbank", psu_type: "personal", gueltig_bis: "2099-06-01T00:00:00Z", konten: k("k9") });
  assert.deepEqual(await ids(), ["s3", "s4"], "andere Konten verdrängen nichts");

  // Gleiche Konten, andere Kontoart -> ersetzt (sonst doppelter Abruf)
  await s.call("bh_freigabe_speichern", { session_id: "s5", bank: "Consorsbank", psu_type: "business", gueltig_bis: "2099-06-01T00:00:00Z", konten: k("k9") });
  assert.deepEqual(await ids(), ["s3", "s5"], "gleiche Konten als geschäftlich ersetzen privat");

  // Gleicher Kontoschlüssel bei anderer Bank -> keine Wirkung über Banken hinweg
  await s.call("bh_freigabe_speichern", { session_id: "s6", bank: "Postbank", psu_type: "personal", gueltig_bis: "2099-06-01T00:00:00Z", konten: k("k3") });
  assert.deepEqual(await ids(), ["s3", "s5", "s6"]);

  // Leere Kontenliste ersetzt nichts
  await s.call("bh_freigabe_speichern", { session_id: "s7", bank: "Postbank", psu_type: "personal", gueltig_bis: "2099-06-01T00:00:00Z", konten: [] });
  assert.deepEqual(await ids(), ["s3", "s5", "s6", "s7"]);

  // Abgelaufene Freigabe wird durch Erneuerung ersetzt und verschwindet aus der Anzeige
  await s.call("bh_freigabe_speichern", { session_id: "s8", bank: "Commerzbank", psu_type: "personal", gueltig_bis: "2099-06-01T00:00:00Z", konten: k("c1") });
  await s.call("bh_freigabe_status", { session_id: "s7", status: "EXPIRED", fehler: "abgelaufen" });
  assert.deepEqual(await ids(), ["s3", "s5", "s6", "s8"]);
  const st = await rpcAnon(db, "bh_status", { p_token: token });
  assert.deepEqual(st.freigaben.map((f) => f.bank + "/" + f.status).sort(),
    ["Commerzbank/AUTHORIZED", "Consorsbank/AUTHORIZED", "Consorsbank/AUTHORIZED", "Postbank/AUTHORIZED", "Postbank/EXPIRED"],
    "ersetzte Freigaben werden nicht gezeigt");
  assert.ok(st.freigaben.every((f) => !("session_id" in f)), "keine session_id an die App");
  await assert.rejects(s.call("bh_freigabe_speichern", { bank: "X" }), /unvollständig/);
});

test("Umsätze: doppelte bleiben weg, unverschlüsselte werden abgelehnt", async () => {
  const { db, token, s } = await eingerichtet();
  const z = (a, nr, datum) => ({ abdruck: H(a), nr, datum, daten: blob });
  let r = await s.call("bh_umsaetze_speichern", { konto: "k1", zeilen: [z("a", 1, "2026-12-01"), z("a", 2, "2026-12-01"), z("b", 1, "2026-12-02")] });
  assert.equal(r.neu, 3);
  r = await s.call("bh_umsaetze_speichern", { konto: "k1", zeilen: [z("a", 1, "2026-12-01"), z("b", 1, "2026-12-02"), z("c", 1, "2026-12-03")] });
  assert.equal(r.neu, 1);
  r = await s.call("bh_umsaetze_speichern", { konto: "k2", zeilen: [z("a", 1, "2026-12-01")] });
  assert.equal(r.neu, 1, "gleicher Abdruck auf anderem Konto ist ein eigener Umsatz");
  await assert.rejects(s.call("bh_umsaetze_speichern", { konto: "k1", zeilen: [{ abdruck: H("d"), nr: 1, datum: "2026-12-04", daten: "{\"klar\":1}" }] }), /unverschlüsselt/);
  await assert.rejects(s.call("bh_umsaetze_speichern", { konto: "k1", zeilen: [{ abdruck: "kurz", nr: 1, daten: blob }] }), /Fingerabdruck/);
  await s.call("bh_saldo_speichern", { konto: "k1", daten: blob });
  await s.call("bh_saldo_speichern", { konto: "k1", daten: "h1.WFla" });
  await assert.rejects(s.call("bh_saldo_speichern", { konto: "k1", daten: "100 EUR" }), /unverschlüsselt/);
  const d = await rpcAnon(db, "bh_daten", { p_token: token, p_seit: "2026-12-02" });
  assert.equal(d.salden.length, 1);
  assert.equal(d.salden[0].daten, "h1.WFla");
  assert.deepEqual(d.umsaetze.map((u) => u.datum), ["2026-12-03", "2026-12-02"]);
  assert.equal((await rpcAnon(db, "bh_daten", { p_token: token })).umsaetze.length, 5);
});

test("Anfragen gelten einmal und höchstens zwei Stunden; Protokoll aktualisiert die Freigabe", async () => {
  const { db, s } = await eingerichtet();
  await assert.rejects(s.call("bh_anfrage_anlegen", { state: "kurz" }), /state/);
  await s.call("bh_anfrage_anlegen", { state: "0123456789abcdef-1", bank: "Postbank", psu_type: "personal" });
  assert.deepEqual(await s.call("bh_anfrage_holen", { state: "0123456789abcdef-1" }), { bank: "Postbank", land: "DE", psu_type: "personal" });
  assert.equal(await s.call("bh_anfrage_holen", { state: "0123456789abcdef-1" }), null, "nur einmal");
  await s.call("bh_anfrage_anlegen", { state: "0123456789abcdef-2", bank: "Postbank" });
  await db.exec("update public.bh_anfragen set angelegt_am = now() - interval '3 hours'");
  assert.equal(await s.call("bh_anfrage_holen", { state: "0123456789abcdef-2" }), null, "abgelaufen");

  await s.call("bh_freigabe_speichern", { session_id: "s1", bank: "Postbank", psu_type: "personal", konten: [] });
  await s.call("bh_lauf_protokollieren", { session_id: "s1", bank: "Postbank (personal)", ergebnis: "fehler", neu: 0, fehler: "kaputt" });
  let f = (await db.query("select letzter_abruf, letzter_fehler from public.bh_freigaben")).rows[0];
  assert.equal(f.letzter_abruf, null, "Fehlschlag setzt keinen Abrufzeitpunkt");
  assert.equal(f.letzter_fehler, "kaputt");
  await s.call("bh_lauf_protokollieren", { session_id: "s1", bank: "Postbank (personal)", ergebnis: "ok", neu: 4, fehler: "" });
  f = (await db.query("select letzter_abruf, letzter_fehler from public.bh_freigaben")).rows[0];
  assert.ok(f.letzter_abruf);
  assert.equal(f.letzter_fehler, null);
  const n = (await db.query("select count(*)::int n from public.bh_protokoll")).rows[0].n;
  assert.equal(n, 2);
});
