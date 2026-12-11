// Bank-Hub – Verschlüsselung der Bankdaten (Verfahren "h1"). Läuft in Deno (Edge Functions), im Browser und in Node (Tests).
// Diese Datei gibt es zweimal: supabase/functions/_shared/hybrid.js und public/lib/hybrid.js.
// test/hybrid.test.mjs prüft, dass beide gleich sind.
//
//   Schlüsselpaar  RSA-OAEP, 3072 Bit, SHA-256 – erzeugt in der App beim Einrichten
//   öffentlich     liegt im Klartext in bh_konfig; damit verschlüsselt die Edge Function
//   privat         liegt in bh_konfig nur verschlüsselt mit dem App-Kennwort (Verfahren "v1" der Portfolio-App)
//   Blob           "h1." + base64( L(2 Byte) || RSA-OAEP(Datenschlüssel, L Byte) || IV(12) || AES-256-GCM(Text) || Tag(16) )
//                  Zusatzdaten (AAD) der Verschlüsselung = Kontext ("bh-umsatz", "bh-saldo", "bh-konten")
//   Ein Datenschlüssel gilt für einen Stapel (ein Konto in einem Abruf). Die App entschlüsselt ihn je Stapel nur einmal.
//
// Empfänger (z. B. signbot) bekommen ein eigenes Schlüsselpaar. Dessen privater Teil liegt verschlüsselt mit einem
// Schlüssel, der aus dem Zugangscode des Empfängers abgeleitet wird (Verfahren "c1"):
//   Code       "bhl_" + 32 Zufallsbytes (Base64url) – bekommt nur der Empfänger, die Datenbank kennt nur den Hash
//   Hash       SHA-256("bankhub-lieferung/zugang|" + Code), hex
//   Schlüssel  HKDF-SHA-256(Code, Salt "bankhub-lieferung/v1", Info "privat") -> AES-256-GCM
//   Blob       "c1." + base64( IV(12) || AES-256-GCM(Text) || Tag(16) ), Zusatzdaten "bh-empfaenger"
// Ohne den Code kann niemand die Kopien eines Empfängers lesen – auch nicht der Hub selbst.
const enc = new TextEncoder();
const dec = new TextDecoder();
const RSA = { name: "RSA-OAEP", hash: "SHA-256" };

export function toB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Neues Schlüsselpaar: { oeffentlich, privat } jeweils Base64 (SPKI bzw. PKCS#8). */
export async function schluesselpaar() {
  const paar = await crypto.subtle.generateKey(
    { ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"]);
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", paar.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", paar.privateKey));
  return { oeffentlich: toB64(spki), privat: toB64(pkcs8) };
}
export function importiereOeffentlich(b64) {
  return crypto.subtle.importKey("spki", fromB64(b64), RSA, false, ["encrypt"]);
}
export function importierePrivat(b64) {
  return crypto.subtle.importKey("pkcs8", fromB64(b64), RSA, false, ["decrypt"]);
}

/** Stapel mit eigenem Datenschlüssel: gibt eine Funktion (kontext, text) -> Blob zurück. */
export async function stapel(oeffentlich) {
  const roh = crypto.getRandomValues(new Uint8Array(32));
  const aes = await crypto.subtle.importKey("raw", roh, "AES-GCM", false, ["encrypt"]);
  const gewickelt = new Uint8Array(await crypto.subtle.encrypt(RSA, oeffentlich, roh));
  roh.fill(0);
  return async (kontext, text) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(kontext) }, aes, enc.encode(text)));
    const out = new Uint8Array(2 + gewickelt.length + iv.length + ct.length);
    out[0] = gewickelt.length >> 8; out[1] = gewickelt.length & 0xff;
    out.set(gewickelt, 2); out.set(iv, 2 + gewickelt.length); out.set(ct, 2 + gewickelt.length + iv.length);
    return "h1." + toB64(out);
  };
}

/** Entschlüssler mit Zwischenspeicher je Datenschlüssel: gibt (kontext, blob) -> Text zurück. Wirft bei Fehlern. */
export function entschluessler(privat) {
  const cache = new Map();
  return async (kontext, blob) => {
    if (typeof blob !== "string" || !blob.startsWith("h1.")) throw new Error("Unbekanntes Datenformat");
    const raw = fromB64(blob.slice(3));
    if (raw.length < 2) throw new Error("Daten unvollständig");
    const l = (raw[0] << 8) | raw[1];
    if (raw.length < 2 + l + 12 + 16) throw new Error("Daten unvollständig");
    const gewickelt = raw.subarray(2, 2 + l);
    const id = toB64(gewickelt);
    let schluessel = cache.get(id);
    if (!schluessel) { // als Versprechen ablegen: gleichzeitige Aufrufe desselben Stapels entpacken nur einmal
      schluessel = (async () => {
        const roh = new Uint8Array(await crypto.subtle.decrypt(RSA, privat, gewickelt));
        const k = await crypto.subtle.importKey("raw", roh, "AES-GCM", false, ["decrypt"]);
        roh.fill(0);
        return k;
      })();
      cache.set(id, schluessel);
      schluessel.catch(() => cache.delete(id));
    }
    const aes = await schluessel;
    const iv = raw.subarray(2 + l, 2 + l + 12);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: enc.encode(kontext) }, aes, raw.subarray(2 + l + 12));
    return dec.decode(pt);
  };
}

// ---------------------------------------------------------------- Zugangscode eines Empfängers ("c1")

const CODE_MUSTER = /^bhl_[A-Za-z0-9_-]{43}$/;
export const istCode = (code) => CODE_MUSTER.test(String(code ?? ""));

/** Neuer Zugangscode: "bhl_" + 32 Zufallsbytes als Base64url (43 Zeichen). */
export function neuerCode() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return "bhl_" + toB64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Hash des Codes, so wie ihn die Datenbank kennt (hex). */
export async function codeHash(code) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("bankhub-lieferung/zugang|" + code)));
  return [...h].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function codeSchluessel(code, zweck) {
  const basis = await crypto.subtle.importKey("raw", enc.encode(code), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode("bankhub-lieferung/v1"), info: enc.encode("privat") },
    basis, { name: "AES-GCM", length: 256 }, false, [zweck]);
}

/** Text mit dem Zugangscode verschlüsseln (für den privaten Schlüssel des Empfängers). */
export async function mitCodeVerschluesseln(code, text) {
  if (!istCode(code)) throw new Error("Zugangscode ungültig");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode("bh-empfaenger") }, await codeSchluessel(code, "encrypt"), enc.encode(text)));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return "c1." + toB64(out);
}

/** Gegenstück zu mitCodeVerschluesseln. Wirft bei falschem Code. */
export async function mitCodeEntschluesseln(code, blob) {
  if (!istCode(code)) throw new Error("Zugangscode ungültig");
  if (typeof blob !== "string" || !blob.startsWith("c1.")) throw new Error("Unbekanntes Datenformat");
  const raw = fromB64(blob.slice(3));
  if (raw.length < 12 + 16) throw new Error("Daten unvollständig");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode("bh-empfaenger") },
    await codeSchluessel(code, "decrypt"), raw.subarray(12));
  return dec.decode(pt);
}
