// Edge Function "bankhub-lieferung": Abholstelle für Empfänger wie signbot (Zugangscode). Logik: ../_shared/lieferung.js
import postgres from "npm:postgres@3.4.5";
import { lieferungHandler } from "../_shared/lieferung.js";
import { pgDb } from "../_shared/db.js";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL") ?? "", { prepare: false, max: 2 });
Deno.serve(lieferungHandler({ db: pgDb(sql) }));
