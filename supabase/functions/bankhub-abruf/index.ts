// Edge Function "bankhub-abruf": täglicher Abruf (pg_cron), Erinnerungen per ntfy. Logik: ../_shared/kern.js
import postgres from "npm:postgres@3.4.5";
import { abrufHandler } from "../_shared/kern.js";
import { pgDb } from "../_shared/db.js";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL") ?? "", { prepare: false, max: 2 });
Deno.serve(abrufHandler({
  db: pgDb(sql),
  enablePemB64: Deno.env.get("ENABLE_PRIVATE_KEY_B64") ?? "",
  enableApi: Deno.env.get("BANKHUB_ENABLE_API") || undefined, // nur für lokale Tests
}));
