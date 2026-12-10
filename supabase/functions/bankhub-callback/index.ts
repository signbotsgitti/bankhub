// Edge Function "bankhub-callback": Rücksprung der Bank nach der Freigabe. Logik: ../_shared/kern.js
import postgres from "npm:postgres@3.4.5";
import { callbackHandler } from "../_shared/kern.js";
import { pgDb } from "../_shared/db.js";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };
const sql = postgres(Deno.env.get("SUPABASE_DB_URL") ?? "", { prepare: false, max: 2 });
Deno.serve(callbackHandler({
  db: pgDb(sql),
  enablePemB64: Deno.env.get("ENABLE_PRIVATE_KEY_B64") ?? "",
  enableApi: Deno.env.get("BANKHUB_ENABLE_API") || undefined, // nur für lokale Tests
  hintergrund: (p: Promise<unknown>) => EdgeRuntime.waitUntil(p),
}));
