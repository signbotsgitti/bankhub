import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { schluesselpaar, importiereOeffentlich, importierePrivat, stapel, entschluessler } from "../public/lib/hybrid.js";

test("beide Kopien von hybrid.js sind gleich", () => {
  const a = readFileSync(new URL("../public/lib/hybrid.js", import.meta.url), "utf8");
  const b = readFileSync(new URL("../supabase/functions/_shared/hybrid.js", import.meta.url), "utf8");
  assert.equal(a, b);
});

test("verschlüsseln und entschlüsseln, ein Datenschlüssel je Stapel", async () => {
  const { oeffentlich, privat } = await schluesselpaar();
  const pub = await importiereOeffentlich(oeffentlich);
  const priv = await importierePrivat(privat);
  const v = await stapel(pub);
  const a = await v("bh-umsatz", JSON.stringify({ betrag: "12.50", zweck: "Bäckerei Müller" }));
  const b = await v("bh-umsatz", "zweiter");
  assert.match(a, /^h1\.[A-Za-z0-9+/]+=*$/);
  assert.notEqual(a, b);
  // gleicher gewickelter Schlüssel in beiden Blobs, verschiedene IVs
  assert.equal(a.slice(3, 300), b.slice(3, 300));
  const e = entschluessler(priv);
  assert.deepEqual(JSON.parse(await e("bh-umsatz", a)), { betrag: "12.50", zweck: "Bäckerei Müller" });
  assert.equal(await e("bh-umsatz", b), "zweiter");
});

test("falscher Kontext, veränderte Daten oder anderer Schlüssel werden abgelehnt", async () => {
  const p1 = await schluesselpaar();
  const p2 = await schluesselpaar();
  const v = await stapel(await importiereOeffentlich(p1.oeffentlich));
  const blob = await v("bh-saldo", "geheim");
  const e1 = entschluessler(await importierePrivat(p1.privat));
  await assert.rejects(e1("bh-umsatz", blob));
  const roh = Buffer.from(blob.slice(3), "base64");
  roh[roh.length - 5] ^= 1;
  await assert.rejects(e1("bh-saldo", "h1." + roh.toString("base64")));
  await assert.rejects(entschluessler(await importierePrivat(p2.privat))("bh-saldo", blob));
  await assert.rejects(e1("bh-saldo", "v1.abc"));
  await assert.rejects(e1("bh-saldo", "h1.AAA="));
});
