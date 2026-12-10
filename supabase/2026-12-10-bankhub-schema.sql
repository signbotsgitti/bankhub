-- =====================================================================
-- Bank-Hub – verschlüsselte Ablage der Bankumsätze (Stand 1, 2026-12-10)
-- Läuft im Supabase-Projekt der Hausputz-/Portfolio-App. Alle Namen beginnen mit bh_.
-- Mehrfach ausführbar. Setzt das Portfolio-Schema voraus (pf_check: gleiches App-Kennwort).
--
-- Die Datenbank sieht nur Unlesbares: Die Edge Function holt die Umsätze bei Enable Banking und
-- verschlüsselt sie sofort mit dem öffentlichen Schlüssel des Hubs. Der private Schlüssel liegt hier
-- nur verschlüsselt mit dem App-Kennwort; lesbar werden die Daten erst auf einem Gerät mit Kennwort.
-- Im Klartext stehen nur Verwaltungsdaten: Bankname, Kontoart, Gültigkeit der Freigabe,
-- Buchungsdatum und ein verschlüsselter Fingerabdruck (HMAC) zum Erkennen doppelter Buchungen.
--
-- Zwei Gruppen von Funktionen:
--   bh_status, bh_setup, bh_daten  – für die App (anon), prüfen das Geräte-Token wie die Portfolio-App
--   alle übrigen bh_*              – nur für die Edge Functions (Rolle postgres), Ein- und Ausgabe jsonb
-- Fehler: PT400 Eingabe, PT401 Kennwort passt nicht, PT409 bereits anders eingerichtet.
-- =====================================================================

create table if not exists public.bh_konfig (
  id              smallint primary key default 1 check (id = 1),
  oeffentlich     text,                 -- öffentlicher Schlüssel (RSA-OAEP, SPKI, Base64)
  privat_enc      text,                 -- privater Schlüssel, mit dem App-Kennwort verschlüsselt ("v1."-Blob)
  eingerichtet_am timestamptz,
  abdruck_geheim  text not null default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  cron_geheim     text not null default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
  ntfy_thema      text not null default 'bankhub-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 20)
);
insert into public.bh_konfig (id) values (1) on conflict (id) do nothing;

create table if not exists public.bh_anfragen (
  state       text primary key,
  bank        text not null,
  land        text not null,
  psu_type    text not null,
  angelegt_am timestamptz not null default now()
);

create table if not exists public.bh_freigaben (
  id            bigserial primary key,
  session_id    text not null unique,
  bank          text not null,
  land          text not null default 'DE',
  psu_type      text not null,
  status        text not null default 'AUTHORIZED',
  gueltig_bis   timestamptz,
  konten        jsonb not null default '[]'::jsonb,   -- [{uid, konto}] konto = identification_hash der Bank (stabil über Freigaben)
  konten_enc    text,                                  -- verschlüsselt: IBAN, Name, Produkt, Währung je Konto
  angelegt_am   timestamptz not null default now(),
  letzter_abruf timestamptz,
  letzter_fehler text,
  erinnert_am   timestamptz
);

create table if not exists public.bh_salden (
  konto        text primary key,
  daten        text not null,
  abgerufen_am timestamptz not null default now()
);

create table if not exists public.bh_umsaetze (
  konto        text not null,
  abdruck      text not null,
  nr           integer not null default 1,
  datum        date,
  daten        text not null,
  abgerufen_am timestamptz not null default now(),
  primary key (konto, abdruck, nr)
);
create index if not exists bh_umsaetze_datum on public.bh_umsaetze (datum);

create table if not exists public.bh_protokoll (
  id       bigserial primary key,
  zeit     timestamptz not null default now(),
  bank     text,
  ergebnis text not null,
  neu      integer not null default 0,
  fehler   text
);

alter table public.bh_konfig    enable row level security;
alter table public.bh_anfragen  enable row level security;
alter table public.bh_freigaben enable row level security;
alter table public.bh_salden    enable row level security;
alter table public.bh_umsaetze  enable row level security;
alter table public.bh_protokoll enable row level security;
revoke all on table public.bh_konfig, public.bh_anfragen, public.bh_freigaben, public.bh_salden,
  public.bh_umsaetze, public.bh_protokoll from anon, authenticated;

-- ---------------------------------------------------------------- Funktionen für die App

-- Übersicht: Einrichtung, Freigaben (ohne session_id), letzte Läufe. Keine Umsätze.
create or replace function public.bh_status(p_token text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare k public.bh_konfig;
begin
  perform public.pf_check(p_token);
  select * into k from public.bh_konfig where id = 1;
  return jsonb_build_object(
    'eingerichtet', k.oeffentlich is not null,
    'oeffentlich', k.oeffentlich,
    'privat_enc', k.privat_enc,
    'ntfy_thema', k.ntfy_thema,
    'freigaben', coalesce((select jsonb_agg(jsonb_build_object(
        'id', f.id, 'bank', f.bank, 'land', f.land, 'psu_type', f.psu_type, 'status', f.status,
        'gueltig_bis', f.gueltig_bis, 'konten', f.konten, 'konten_enc', f.konten_enc,
        'angelegt_am', f.angelegt_am, 'letzter_abruf', f.letzter_abruf, 'letzter_fehler', f.letzter_fehler)
        order by f.bank, f.psu_type, f.angelegt_am desc)
      from public.bh_freigaben f where f.status <> 'ERSETZT'), '[]'::jsonb),
    'protokoll', coalesce((select jsonb_agg(x order by x.id desc) from (
        select id, zeit, bank, ergebnis, neu, fehler from public.bh_protokoll order by id desc limit 30) x), '[]'::jsonb)
  );
end $$;

-- Einrichten: legt das Schlüsselpaar fest (einmalig). Ein zweiter Aufruf mit demselben öffentlichen
-- Schlüssel ist erlaubt, mit einem anderen wird er abgelehnt.
create or replace function public.bh_setup(p_token text, p_oeffentlich text, p_privat_enc text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare k public.bh_konfig;
begin
  perform public.pf_check(p_token);
  if p_oeffentlich is null or p_oeffentlich !~ '^[A-Za-z0-9+/]+=*$' or length(p_oeffentlich) > 2000 then
    raise exception 'Öffentlicher Schlüssel ungültig' using errcode = 'PT400';
  end if;
  if p_privat_enc is null or p_privat_enc !~ '^v1\.[A-Za-z0-9+/]+=*$' or length(p_privat_enc) > 10000 then
    raise exception 'Privater Schlüssel nicht verschlüsselt' using errcode = 'PT400';
  end if;
  select * into k from public.bh_konfig where id = 1 for update;
  if k.oeffentlich is not null and k.oeffentlich <> p_oeffentlich then
    raise exception 'Der Hub ist bereits mit einem anderen Schlüssel eingerichtet' using errcode = 'PT409';
  end if;
  update public.bh_konfig set oeffentlich = p_oeffentlich, privat_enc = p_privat_enc,
    eingerichtet_am = coalesce(eingerichtet_am, now()) where id = 1;
  return jsonb_build_object('ok', true);
end $$;

-- Daten seit einem Tag: Salden und Umsätze, beides verschlüsselt.
create or replace function public.bh_daten(p_token text, p_seit date default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.pf_check(p_token);
  return jsonb_build_object(
    'salden', coalesce((select jsonb_agg(jsonb_build_object('konto', konto, 'daten', daten, 'abgerufen_am', abgerufen_am))
      from public.bh_salden), '[]'::jsonb),
    'umsaetze', coalesce((select jsonb_agg(jsonb_build_object('konto', konto, 'datum', datum, 'nr', nr, 'daten', daten)
        order by datum desc nulls last, konto, abdruck, nr)
      from (select * from public.bh_umsaetze
            where p_seit is null or datum >= p_seit or datum is null
            order by datum desc nulls last limit 20000) u), '[]'::jsonb)
  );
end $$;

-- ---------------------------------------------------------------- Funktionen für die Edge Functions

create or replace function public.bh_konfig_lesen(p jsonb default '{}'::jsonb) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('oeffentlich', oeffentlich, 'abdruck_geheim', abdruck_geheim,
    'cron_geheim', cron_geheim, 'ntfy_thema', ntfy_thema) from public.bh_konfig where id = 1
$$;

create or replace function public.bh_anfrage_anlegen(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p->>'state', '') !~ '^[A-Za-z0-9-]{16,80}$' then
    raise exception 'state ungültig' using errcode = 'PT400';
  end if;
  delete from public.bh_anfragen where angelegt_am < now() - interval '1 day';
  insert into public.bh_anfragen (state, bank, land, psu_type)
  values (p->>'state', p->>'bank', coalesce(p->>'land', 'DE'), coalesce(p->>'psu_type', 'personal'));
  return jsonb_build_object('ok', true);
end $$;

-- Holt eine Anfrage einmalig (wird dabei gelöscht); älter als 2 Stunden gilt als abgelaufen.
create or replace function public.bh_anfrage_holen(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare a public.bh_anfragen;
begin
  delete from public.bh_anfragen where state = p->>'state' returning * into a;
  if not found or a.angelegt_am < now() - interval '2 hours' then return null; end if;
  return jsonb_build_object('bank', a.bank, 'land', a.land, 'psu_type', a.psu_type);
end $$;

-- Speichert eine Freigabe. Eine frühere Freigabe derselben Bank gilt danach als ersetzt, wenn sie mindestens
-- ein Konto mit der neuen gemeinsam hat (Erneuerung). Freigaben mit anderen Konten bleiben daneben bestehen,
-- z. B. ein zweiter Zugang derselben Bank für ein anderes Geschäftskonto.
create or replace function public.bh_freigabe_speichern(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare neu_id bigint;
begin
  if coalesce(p->>'session_id', '') = '' or coalesce(p->>'bank', '') = '' then
    raise exception 'Freigabe unvollständig' using errcode = 'PT400';
  end if;
  insert into public.bh_freigaben as f (session_id, bank, land, psu_type, status, gueltig_bis, konten, konten_enc)
  values (p->>'session_id', p->>'bank', coalesce(p->>'land', 'DE'), coalesce(p->>'psu_type', 'personal'),
          coalesce(p->>'status', 'AUTHORIZED'), (p->>'gueltig_bis')::timestamptz,
          coalesce(p->'konten', '[]'::jsonb), p->>'konten_enc')
  on conflict (session_id) do update set status = excluded.status, gueltig_bis = excluded.gueltig_bis,
    konten = excluded.konten, konten_enc = coalesce(excluded.konten_enc, f.konten_enc), letzter_fehler = null
  returning id into neu_id;
  update public.bh_freigaben o set status = 'ERSETZT'
  where o.bank = p->>'bank' and o.id <> neu_id and o.status <> 'ERSETZT'
    and exists (select 1
                from jsonb_array_elements(o.konten) alt, jsonb_array_elements(coalesce(p->'konten', '[]'::jsonb)) neu
                where alt->>'konto' = neu->>'konto');
  return jsonb_build_object('id', neu_id);
end $$;

create or replace function public.bh_freigaben_aktiv(p jsonb default '{}'::jsonb) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('session_id', session_id, 'bank', bank, 'psu_type', psu_type,
    'gueltig_bis', gueltig_bis, 'konten', konten, 'letzter_abruf', letzter_abruf, 'erinnert_am', erinnert_am)
    order by bank, psu_type), '[]'::jsonb)
  from public.bh_freigaben
  where status = 'AUTHORIZED' and (gueltig_bis is null or gueltig_bis > now())
    and (p->>'session_id' is null or session_id = p->>'session_id')
$$;

create or replace function public.bh_freigabe_status(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  update public.bh_freigaben set status = coalesce(p->>'status', status), letzter_fehler = p->>'fehler'
  where session_id = p->>'session_id';
  return jsonb_build_object('ok', found);
end $$;

create or replace function public.bh_saldo_speichern(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(p->>'konto', '') = '' or coalesce(p->>'daten', '') !~ '^h1\.' then
    raise exception 'Saldo unvollständig oder unverschlüsselt' using errcode = 'PT400';
  end if;
  insert into public.bh_salden (konto, daten) values (p->>'konto', p->>'daten')
  on conflict (konto) do update set daten = excluded.daten, abgerufen_am = now();
  return jsonb_build_object('ok', true);
end $$;

-- Speichert Umsätze; schon vorhandene (gleicher Fingerabdruck und gleiche laufende Nummer) bleiben unverändert.
create or replace function public.bh_umsaetze_speichern(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  if coalesce(p->>'konto', '') = '' then raise exception 'Konto fehlt' using errcode = 'PT400'; end if;
  if exists (select 1 from jsonb_array_elements(coalesce(p->'zeilen', '[]'::jsonb)) z
             where coalesce(z->>'daten', '') !~ '^h1\.' or coalesce(z->>'abdruck', '') !~ '^[0-9a-f]{64}$') then
    raise exception 'Umsatz unverschlüsselt oder ohne Fingerabdruck' using errcode = 'PT400';
  end if;
  insert into public.bh_umsaetze (konto, abdruck, nr, datum, daten)
  select p->>'konto', z->>'abdruck', coalesce((z->>'nr')::int, 1), nullif(z->>'datum', '')::date, z->>'daten'
  from jsonb_array_elements(coalesce(p->'zeilen', '[]'::jsonb)) z
  on conflict (konto, abdruck, nr) do nothing;
  get diagnostics n = row_count;
  return jsonb_build_object('neu', n);
end $$;

create or replace function public.bh_lauf_protokollieren(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  insert into public.bh_protokoll (bank, ergebnis, neu, fehler)
  values (p->>'bank', coalesce(p->>'ergebnis', 'ok'), coalesce((p->>'neu')::int, 0), nullif(p->>'fehler', ''));
  if p->>'session_id' is not null then
    update public.bh_freigaben
    set letzter_abruf = case when coalesce(p->>'ergebnis', 'ok') in ('ok', 'teilweise') then now() else letzter_abruf end,
        letzter_fehler = nullif(p->>'fehler', '')
    where session_id = p->>'session_id';
  end if;
  delete from public.bh_protokoll where id < (select max(id) - 500 from public.bh_protokoll);
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.bh_erinnert(p jsonb) returns jsonb
language sql security definer set search_path = public as $$
  update public.bh_freigaben set erinnert_am = now() where session_id = p->>'session_id';
  select jsonb_build_object('ok', true);
$$;

revoke execute on function
  public.bh_status(text), public.bh_setup(text, text, text), public.bh_daten(text, date),
  public.bh_konfig_lesen(jsonb), public.bh_anfrage_anlegen(jsonb), public.bh_anfrage_holen(jsonb),
  public.bh_freigabe_speichern(jsonb), public.bh_freigaben_aktiv(jsonb), public.bh_freigabe_status(jsonb),
  public.bh_saldo_speichern(jsonb), public.bh_umsaetze_speichern(jsonb), public.bh_lauf_protokollieren(jsonb),
  public.bh_erinnert(jsonb)
  from public, anon, authenticated;
grant execute on function public.bh_status(text), public.bh_setup(text, text, text), public.bh_daten(text, date)
  to anon, authenticated;
-- Die Edge Functions verbinden sich als postgres (SUPABASE_DB_URL).
grant execute on function
  public.bh_konfig_lesen(jsonb), public.bh_anfrage_anlegen(jsonb), public.bh_anfrage_holen(jsonb),
  public.bh_freigabe_speichern(jsonb), public.bh_freigaben_aktiv(jsonb), public.bh_freigabe_status(jsonb),
  public.bh_saldo_speichern(jsonb), public.bh_umsaetze_speichern(jsonb), public.bh_lauf_protokollieren(jsonb),
  public.bh_erinnert(jsonb)
  to postgres;
