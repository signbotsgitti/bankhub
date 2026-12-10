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

test("Empfänger: Anlegen prüft Eingaben, Status ohne Geheimnisse, Nachreichen nur für zugeordnete Konten", async () => {
  const { db, token, s } = await eingerichtet();
  await s.call("bh_freigabe_speichern", { session_id: "s1", bank: "Commerzbank", psu_type: "business", konten: [{ uid: "u1", konto: "k1" }, { uid: "u2", konto: "k2" }] });
  const gut = { name: "signbot", code_hash: H("c"), oeffentlich: "QUJD", privat_enc: "c1.WFla", konten: ["k1"], konten_enc: blob };
  const lege = (p, t = token) => rpcAnon(db, "bh_empfaenger_anlegen", { p_token: t, p });
  await assert.rejects(lege(gut, H("f")), (e) => e.code === "PT401");
  for (const [feld, wert] of [["name", ""], ["name", "x".repeat(41)], ["name", "sign<bot>"], ["code_hash", "abc"], ["oeffentlich", "nicht base64!"],
    ["privat_enc", "v1.WFla"], ["privat_enc", "klartext"], ["konten_enc", "{}"], ["konten", []], ["konten", ["k9"]], ["konten", [1]], ["konten", "k1"]]) {
    await assert.rejects(lege({ ...gut, [feld]: wert }), (e) => e.code === "PT400", `${feld}=${JSON.stringify(wert)} muss abgelehnt werden`);
  }
  const { id } = await lege(gut);
  assert.ok(id > 0);
  await assert.rejects(lege({ ...gut, code_hash: H("d") }), (e) => e.code === "PT409", "Name doppelt");
  await assert.rejects(lege({ ...gut, name: "andere" }), /duplicate|unique/i, "Code-Hash doppelt");

  const st = await rpcAnon(db, "bh_status", { p_token: token });
  assert.deepEqual(st.empfaenger.map((e) => [e.name, e.konten, e.bereit, e.abholungen]), [["signbot", ["k1"], 0, 0]]);
  assert.ok(!JSON.stringify(st.empfaenger).includes(H("c")) && !JSON.stringify(st.empfaenger).includes("c1."), "kein Hash, kein Schlüssel an die App");

  const z = (a, nr, datum, konto = "k1") => ({ konto, abdruck: H(a), nr, datum, daten: blob });
  const reiche = (p) => rpcAnon(db, "bh_lieferung_nachreichen", { p_token: token, p: { empfaenger: id, ...p } });
  await assert.rejects(reiche({ zeilen: [z("a", 1, "2026-12-01", "k2")] }), /nicht zugeordnetes Konto/);
  await assert.rejects(reiche({ zeilen: [{ ...z("a", 1, "2026-12-01"), daten: "{}" }] }), /unverschlüsselt/);
  await assert.rejects(reiche({ salden: [{ konto: "k2", daten: blob }] }), /nicht zugeordnetes Konto/);
  await assert.rejects(rpcAnon(db, "bh_lieferung_nachreichen", { p_token: token, p: { empfaenger: 999 } }), /unbekannt/);
  assert.equal((await reiche({ zeilen: [z("b", 1, "2026-12-02"), z("a", 1, "2026-12-01")], salden: [{ konto: "k1", daten: "h1.ALT" }] })).neu, 2);
  assert.equal((await reiche({ zeilen: [z("a", 1, "2026-12-01")], salden: [{ konto: "k1", daten: "h1.NOCHMAL" }] })).neu, 0, "doppelte bleiben weg");
  let saldo = (await db.query("select daten from public.bh_lieferung_salden")).rows[0].daten;
  assert.equal(saldo, "h1.ALT", "Nachreichen überschreibt keinen Saldo");
  const reihenfolge = (await db.query("select datum::text from public.bh_lieferungen order by lfd")).rows.map((r) => r.datum);
  assert.deepEqual(reihenfolge, ["2026-12-01", "2026-12-02"], "älteste zuerst");

  // Abruf der Edge Function: neue Kopien, Saldo wird ersetzt; gelöschter Empfänger stört nicht
  assert.equal((await s.call("bh_lieferung_speichern", { empfaenger: id, zeilen: [z("c", 1, "2026-12-03")], salden: [{ konto: "k1", daten: "h1.NEU" }] })).neu, 1);
  saldo = (await db.query("select daten from public.bh_lieferung_salden")).rows[0].daten;
  assert.equal(saldo, "h1.NEU");
  assert.equal((await s.call("bh_lieferung_speichern", { empfaenger: 999, zeilen: [z("d", 1, "2026-12-03")] })).neu, 0);

  // Abholung: nur mit dem richtigen Hash, frische Kopien erst nach zwei Minuten, Marke und Grenze
  assert.equal(await s.call("bh_abholung", { code_hash: H("e") }), null);
  let a = await s.call("bh_abholung", { code_hash: H("c") });
  assert.equal(a.umsaetze.length, 0, "frische Kopien noch nicht");
  assert.equal(a.name, "signbot");
  assert.equal(a.privat_enc, "c1.WFla");
  await db.exec("update public.bh_lieferungen set bereit_am = now() - interval '3 minutes'");
  a = await s.call("bh_abholung", { code_hash: H("c"), max: 2 });
  assert.equal(a.umsaetze.length, 2);
  assert.equal(a.mehr, true);
  const marke = a.umsaetze[1].lfd;
  a = await s.call("bh_abholung", { code_hash: H("c"), nach: marke, max: 2 });
  assert.deepEqual(a.umsaetze.map((u) => u.datum), ["2026-12-03"]);
  assert.equal(a.mehr, false);
  assert.equal(a.salden.length, 1);
  const e = (await rpcAnon(db, "bh_status", { p_token: token })).empfaenger[0];
  assert.equal(e.abholungen, 3);
  assert.ok(e.letzte_abholung);
  assert.equal(e.bereit, 3);

  // anon kommt an nichts davon direkt heran
  await assert.rejects(rpcAnon(db, "bh_abholung", { p: { code_hash: H("c") } }), /permission denied/);
  await assert.rejects(rpcAnon(db, "bh_lieferung_speichern", { p: {} }), /permission denied/);
  await db.exec("set role anon");
  await assert.rejects(db.query("select * from public.bh_lieferungen"), /permission denied/);
  await assert.rejects(db.query("select * from public.bh_empfaenger"), /permission denied/);
  await db.exec("reset role");

  // Löschen nimmt alles mit; Konfiguration für die Edge Function kennt ihn danach nicht mehr
  assert.equal((await s.call("bh_konfig_lesen")).empfaenger.length, 1);
  await assert.rejects(rpcAnon(db, "bh_empfaenger_loeschen", { p_token: H("f"), p_id: id }), (e) => e.code === "PT401");
  assert.deepEqual(await rpcAnon(db, "bh_empfaenger_loeschen", { p_token: token, p_id: id }), { ok: true });
  assert.equal((await db.query("select count(*)::int n from public.bh_lieferungen")).rows[0].n, 0);
  assert.equal((await db.query("select count(*)::int n from public.bh_lieferung_salden")).rows[0].n, 0);
  assert.equal(await s.call("bh_abholung", { code_hash: H("c") }), null);
  assert.deepEqual((await s.call("bh_konfig_lesen")).empfaenger, []);
});
