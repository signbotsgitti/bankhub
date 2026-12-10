// Kennwort-Verfahren "v1" – unveränderte Kopie von public/lib/crypto.js der Portfolio-App (signbotsgitti/portfolio).
// Gleiches App-Kennwort wie die Portfolio-App: Token für die Datenbank und Schlüssel für den privaten Hub-Schlüssel.
//
//   Kennwort  20 Zeichen aus ALPHABET (100 Bit Zufall), vom Surface-Programm erzeugt
//   master    PBKDF2-HMAC-SHA256(Kennwort, Salt "portfolio-app/v1", 600.000 Runden, 32 Byte)
//   AES-Key   HMAC-SHA256(master, "enc/v1")   -> AES-256-GCM, bleibt auf dem Gerät
//   Token     hex(HMAC-SHA256(master, "auth/v1")) -> weist das Gerät gegenüber der Datenbank aus
//   Blob      "v1." + base64(IV(12) || Chiffrat || Tag(16)), Zusatzdaten (AAD) = Name des Fachs
const enc = new TextEncoder();
const dec = new TextDecoder();

export const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford-Base32: ohne I, L, O, U
export const KENNWORT_LEN = 20;
export const ITERATIONS = 600000;
const SALT = enc.encode("portfolio-app/v1");

/** Eingabe vereinheitlichen: Großbuchstaben, Trenner weg, verwechselbare Zeichen (I, L -> 1; O -> 0). */
export function normalizeKennwort(input) {
  return String(input ?? "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0").replace(/[^0-9A-Z]/g, "");
}
export function isKennwort(s) {
  return typeof s === "string" && s.length === KENNWORT_LEN && [...s].every((c) => ALPHABET.includes(c));
}
/** Anzeige in Vierergruppen: ABCD-EFGH-… */
export function formatKennwort(s) {
  return String(s ?? "").replace(/(.{4})(?=.)/g, "$1-");
}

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
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Kennwort (bereits normalisiert) -> 32 Byte master. Dauert spürbar (600.000 Runden). */
export async function masterFromKennwort(kennwort, iterations = ITERATIONS) {
  const key = await crypto.subtle.importKey("raw", enc.encode(kennwort), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: SALT, iterations }, key, 256);
  return new Uint8Array(bits);
}

/** master -> { aes: CryptoKey (nicht exportierbar), token: Hex-Text für die Datenbank }. Schnell. */
export async function keysFromMaster(master) {
  const mac = await crypto.subtle.importKey("raw", master, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const encRaw = new Uint8Array(await crypto.subtle.sign("HMAC", mac, enc.encode("enc/v1")));
  const authRaw = new Uint8Array(await crypto.subtle.sign("HMAC", mac, enc.encode("auth/v1")));
  const aes = await crypto.subtle.importKey("raw", encRaw, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { aes, token: hex(authRaw) };
}

export async function encrypt(aes, slot, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(slot) }, aes, enc.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv); out.set(ct, iv.length);
  return "v1." + toB64(out);
}

/** Wirft, wenn Schlüssel, Fach oder Inhalt nicht zusammenpassen (GCM prüft die Unversehrtheit). */
export async function decrypt(aes, slot, blob) {
  if (typeof blob !== "string" || !blob.startsWith("v1.")) throw new Error("Unbekanntes Datenformat");
  const raw = fromB64(blob.slice(3));
  if (raw.length < 12 + 16) throw new Error("Daten unvollständig");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(slot) }, aes, raw.subarray(12));
  return dec.decode(pt);
}
