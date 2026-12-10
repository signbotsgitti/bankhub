// Bank-Hub – Datenbankzugriff der Edge Functions (postgres.js über SUPABASE_DB_URL, Rolle postgres).
// Alle Dienstfunktionen nehmen und liefern jsonb; das Token der App prüft pf_check aus dem Portfolio-Schema.
// Der Parameter geht als Text hinein ($1::text::jsonb): postgres.js würde einen jsonb-Parameter sonst ein zweites Mal kodieren.
export function pgDb(sql) {
  return {
    async call(fn, p = {}) {
      if (!/^bh_[a-z_]+$/.test(fn)) throw new Error(`Unbekannte Funktion ${fn}`);
      const rows = await sql.unsafe(`select public.${fn}($1::text::jsonb) as r`, [JSON.stringify(p)]);
      return rows[0]?.r ?? null;
    },
    async pruefeToken(token) {
      await sql.unsafe("select public.pf_check($1)", [token]);
    },
  };
}
