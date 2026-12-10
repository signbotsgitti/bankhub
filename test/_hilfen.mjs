// Testhelfer: PGlite mit Portfolio- und Bank-Hub-Schema, Datenbank-Adapter wie in den Edge Functions,
// ein nachgebautes Enable Banking (prüft das JWT wie das Original) und ein Token aus einem Test-Kennwort.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { masterFromKennwort, keysFromMaster } from "../public/lib/kennwort.js";

const ROLES = "do $$ begin if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if; if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if; end $$;";
export const SCHEMA = new URL("../supabase/2026-12-10-bankhub-schema.sql", import.meta.url);

export async function freshDb() {
  const db = new PGlite();
  await db.exec(ROLES);
  await db.exec(readFileSync(new URL("./portfolio-schema.sql", import.meta.url), "utf8"));
  await db.exec(readFileSync(SCHEMA, "utf8"));
  return db;
}

/** Adapter wie supabase/functions/_shared/db.js, aber auf PGlite. */
export function pgliteDb(db) {
  return {
    async call(fn, p = {}) {
      if (!/^bh_[a-z_]+$/.test(fn)) throw new Error(`Unbekannte Funktion ${fn}`);
      const r = await db.query(`select public.${fn}($1::text::jsonb) as r`, [JSON.stringify(p)]);
      return r.rows[0]?.r ?? null;
    },
    async pruefeToken(token) { await db.query("select public.pf_check($1)", [token]); },
  };
}

/** App-Funktion mit benannten Parametern als Rolle anon (wie PostgREST). */
export async function rpcAnon(db, fn, params = {}) {
  const keys = Object.keys(params);
  await db.exec("set role anon");
  try {
    const r = await db.query(`select public.${fn}(${keys.map((k, i) => `${k} := $${i + 1}`).join(", ")}) as result`, keys.map((k) => params[k]));
    return r.rows[0].result;
  } catch (err) {
    const e = new Error(err.message);
    e.code = err.code;
    throw e;
  } finally {
    await db.exec("reset role");
  }
}

export const KENNWORT = "ABCD1234EFGH5678JKMN";
let tokenCache = null;
export async function testSchluessel() {
  tokenCache ??= await keysFromMaster(await masterFromKennwort(KENNWORT, 1000));
  return tokenCache;
}

// ---------------------------------------------------------------- nachgebautes Enable Banking

const dec = new TextDecoder();
const vonB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export async function enableSchluessel() {
  const paar = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", paar.privateKey));
  const b64 = btoa(String.fromCharCode(...pkcs8)).replace(/(.{64})/g, "$1\n");
  return { pem: `-----BEGIN PRIVATE KEY-----\n${b64}\n-----END PRIVATE KEY-----\n`, publicKey: paar.publicKey };
}

/**
 * Banken: { [name]: { psu_types, maximum_consent_validity, konten: [{uid, hash, iban, product, currency, salden, umsaetze, seiten?, fehlerSaldo?, fehlerLongest?}] } }
 * Sitzungen werden über state/code angelegt; status lässt sich von außen ändern.
 */
export function fakeEnable({ appId, publicKey, banken }) {
  const log = [];
  const sitzungen = new Map();
  const auths = new Map();
  const konten = new Map();
  for (const [bank, b] of Object.entries(banken)) for (const k of b.konten) konten.set(k.uid, { ...k, bank });
  let nr = 0;

  async function pruefeJwt(h) {
    const t = String(h ?? "").replace(/^Bearer /, "");
    const [kopf, inhalt, sig] = t.split(".");
    const k = JSON.parse(dec.decode(vonB64url(kopf)));
    const p = JSON.parse(dec.decode(vonB64url(inhalt)));
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, vonB64url(sig), new TextEncoder().encode(`${kopf}.${inhalt}`));
    if (!ok || k.alg !== "RS256" || k.typ !== "JWT" || k.kid !== appId) return "JWT ungültig";
    if (p.iss !== "enablebanking.com" || p.aud !== "api.enablebanking.com" || p.exp - p.iat > 86400) return "JWT-Inhalt ungültig";
    return null;
  }
  const antwort = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });

  async function fetchFn(url, init = {}) {
    const u = new URL(url);
    const methode = init.method ?? "GET";
    log.push({ methode, pfad: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : null });
    const fehler = await pruefeJwt(init.headers?.Authorization);
    if (fehler) return antwort(401, { error: fehler });
    const teile = u.pathname.split("/").filter(Boolean);
    if (methode === "GET" && u.pathname === "/aspsps") {
      return antwort(200, { aspsps: Object.entries(banken).map(([name, b]) => ({ name, country: "DE", psu_types: b.psu_types, maximum_consent_validity: b.maximum_consent_validity })) });
    }
    if (methode === "POST" && u.pathname === "/auth") {
      const body = JSON.parse(init.body);
      if (!banken[body.aspsp?.name]) return antwort(422, { error: "ASPSP_NOT_FOUND" });
      if (!body.redirect_url || !body.state || !body.access?.valid_until) return antwort(422, { error: "fehlt" });
      auths.set(body.state, body);
      return antwort(200, { url: `https://bank.example/login?state=${body.state}`, authorization_id: "a1" });
    }
    if (methode === "POST" && u.pathname === "/sessions") {
      const { code } = JSON.parse(init.body);
      const auth = auths.get(String(code).replace(/^CODE-/, ""));
      if (!auth) return antwort(422, { error: "code ungültig" });
      const sid = `sess-${++nr}-0000-0000`;
      const b = banken[auth.aspsp.name];
      const s = { status: "AUTHORIZED", aspsp: { name: auth.aspsp.name, country: "DE" }, psu_type: auth.psu_type,
        access: { valid_until: auth.access.valid_until }, konten: b.konten.map((k) => k.uid) };
      sitzungen.set(sid, s);
      return antwort(200, { session_id: sid, aspsp: s.aspsp, psu_type: s.psu_type, access: s.access,
        accounts: b.konten.map((k) => ({ uid: k.uid, identification_hash: k.hash, account_id: { iban: k.iban }, product: k.product, currency: k.currency, cash_account_type: "CACC" })) });
    }
    if (methode === "GET" && teile[0] === "sessions" && teile.length === 2) {
      const s = sitzungen.get(teile[1]);
      if (!s) return antwort(404, { error: "SESSION_NOT_FOUND" });
      return antwort(200, { status: s.status, aspsp: s.aspsp, psu_type: s.psu_type, access: s.access,
        accounts: s.konten, accounts_data: s.konten.map((uid) => ({ uid, identification_hash: konten.get(uid).hash })) });
    }
    if (methode === "GET" && teile[0] === "accounts" && teile.length === 3) {
      const k = konten.get(teile[1]);
      if (!k) return antwort(404, { error: "ACCOUNT_NOT_FOUND" });
      if (teile[2] === "balances") {
        if (k.fehlerSaldo) return antwort(500, { error: "ASPSP_ERROR" });
        return antwort(200, { balances: k.salden ?? [{ balance_type: "CLBD", balance_amount: { amount: "100.00", currency: "EUR" } }] });
      }
      if (teile[2] === "transactions") {
        if (u.searchParams.get("strategy") === "longest" && k.fehlerLongest) return antwort(400, { error: "WRONG_TRANSACTIONS_PERIOD" });
        const ab = u.searchParams.get("date_from");
        const liste = (typeof k.umsaetze === "function" ? k.umsaetze() : k.umsaetze).filter((t) => !ab || (t.booking_date ?? "9999") >= ab);
        const groesse = k.seitengroesse ?? 1000;
        const start = Number(u.searchParams.get("continuation_key") ?? 0);
        const naechster = start + groesse < liste.length ? String(start + groesse) : null;
        return antwort(200, { transactions: liste.slice(start, start + groesse), continuation_key: naechster });
      }
    }
    return antwort(404, { error: "unbekannt", pfad: u.pathname });
  }
  return { fetchFn, log, sitzungen, auths };
}

export function tx(datum, betrag, zweck, { ind = "DBIT", name = "Gegenpartei GmbH", iban = null, status = "BOOK" } = {}) {
  const t = { transaction_amount: { amount: betrag, currency: "EUR" }, credit_debit_indicator: ind, status,
    booking_date: datum, value_date: datum, remittance_information: [zweck] };
  const seite = ind === "DBIT" ? "creditor" : "debtor";
  t[seite] = { name };
  if (iban) t[`${seite}_account`] = { iban };
  return t;
}
