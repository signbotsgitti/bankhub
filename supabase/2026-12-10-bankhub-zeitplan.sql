-- =====================================================================
-- Bank-Hub – täglicher Abruf (Stand 1, 2026-12-10). Mehrfach ausführbar.
-- Ruft jeden Morgen um 04:23 UTC (05:23 Uhr Winterzeit, 06:23 Uhr Sommerzeit) die Edge Function
-- bankhub-abruf auf. Das Geheimnis für die Kopfzeile liest der Auftrag erst beim Lauf aus bh_konfig;
-- im Auftrag selbst steht es nicht.
-- Setzt das Bank-Hub-Schema voraus (2026-12-10-bankhub-schema.sql).
-- =====================================================================
create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
grant usage on schema cron to postgres;

select cron.schedule(
  'bankhub-abruf',
  '23 4 * * *',
  $auftrag$
  select net.http_post(
    url := 'https://onxycnqqpagczkeucfmn.supabase.co/functions/v1/bankhub-abruf',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-bankhub-cron', (select cron_geheim from public.bh_konfig where id = 1)),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000)
  $auftrag$
);
