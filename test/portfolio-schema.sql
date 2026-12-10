-- =====================================================================
-- Portfolio – verschlüsselte Ablage (Stand 1, 2026-12-07)
-- Ausführen im SQL-Editor des Supabase-Projekts der Hausputz-App.
-- Mehrfach ausführbar. Berührt keine Hausputz-Objekte: Alle Namen beginnen mit pf_.
--
-- Die Datenbank sieht nur Unlesbares: Der Datenstand wird auf dem Surface verschlüsselt
-- (AES-256-GCM), der Schlüssel entsteht aus dem App-Kennwort und verlässt die Geräte nie.
-- Zugriff ausschließlich über pf_*-Funktionen (security definer); die Tabellen haben
-- Row Level Security ohne Policies. Ein Gerät weist sich mit einem aus dem Kennwort
-- abgeleiteten Token aus, gespeichert ist davon nur der SHA-256-Wert.
--
-- Fehler: PT400 Eingabe, PT401 Kennwort passt nicht, PT403 anderes Kennwort eingerichtet,
--         PT409 Stand inzwischen geändert, PT412 noch nicht eingerichtet, PT413 zu groß.
--
-- Neues Kennwort (altes verloren): im SQL-Editor
--   delete from public.pf_access; delete from public.pf_store;
-- ausführen, danach das Surface-Programm starten (es richtet neu ein und lädt neu hoch).
-- =====================================================================

create table if not exists public.pf_access (
  id          smallint primary key default 1 check (id = 1),
  token_hash  text not null,
  created_at  timestamptz not null default now()
);

create table if not exists public.pf_store (
  slot        text primary key check (slot ~ '^[a-z]{1,20}$'),
  data        text not null,
  rev         bigint not null default 1,
  updated_at  timestamptz not null default now()
);

alter table public.pf_access enable row level security;
alter table public.pf_store  enable row level security;
revoke all on table public.pf_access, public.pf_store from anon, authenticated;

create or replace function public.pf_hash(p_token text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex')
$$;

-- Prüft den Geräte-Token; wirft bei Fehlern.
create or replace function public.pf_check(p_token text) returns void
language plpgsql stable security definer set search_path = public as $$
declare h text;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'Kennwort passt nicht' using errcode = 'PT401';
  end if;
  select token_hash into h from public.pf_access where id = 1;
  if not found then raise exception 'Noch nicht eingerichtet' using errcode = 'PT412'; end if;
  if h <> public.pf_hash(p_token) then raise exception 'Kennwort passt nicht' using errcode = 'PT401'; end if;
end $$;

-- Einrichten: Der erste Aufruf legt das Kennwort fest. Spätere Aufrufe mit demselben Token sind erlaubt
-- (ohne Wirkung), mit einem anderen werden sie abgelehnt.
create or replace function public.pf_setup(p_token text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare h text;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then
    raise exception 'Ungültiger Schlüssel' using errcode = 'PT400';
  end if;
  insert into public.pf_access (id, token_hash) values (1, public.pf_hash(p_token)) on conflict (id) do nothing;
  select token_hash into h from public.pf_access where id = 1;
  if h <> public.pf_hash(p_token) then
    raise exception 'Bereits mit einem anderen Kennwort eingerichtet' using errcode = 'PT403';
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Schreiben. p_rev = erwarteter bisheriger Stand (leer = ohne Prüfung überschreiben).
create or replace function public.pf_put(p_token text, p_slot text, p_data text, p_rev bigint default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare cur bigint; neu bigint; ts timestamptz;
begin
  perform public.pf_check(p_token);
  if p_slot is null or p_slot !~ '^[a-z]{1,20}$' then raise exception 'Unbekanntes Fach' using errcode = 'PT400'; end if;
  if p_data is null or p_data = '' then raise exception 'Daten fehlen' using errcode = 'PT400'; end if;
  if length(p_data) > 4000000 then raise exception 'Daten zu groß' using errcode = 'PT413'; end if;
  if p_data !~ '^v1\.[A-Za-z0-9+/]+=*$' then raise exception 'Daten nicht verschlüsselt' using errcode = 'PT400'; end if;
  select rev into cur from public.pf_store where slot = p_slot for update;
  if p_rev is not null and coalesce(cur, 0) <> p_rev then
    raise exception 'Der Stand wurde inzwischen geändert' using errcode = 'PT409';
  end if;
  insert into public.pf_store as s (slot, data) values (p_slot, p_data)
  on conflict (slot) do update set data = excluded.data, rev = s.rev + 1, updated_at = now()
  returning s.rev, s.updated_at into neu, ts;
  return jsonb_build_object('rev', neu, 'updated_at', ts);
end $$;

-- Lesen. Mit p_known_rev kommt bei unverändertem Stand nur {unchanged:true} zurück (spart Datenvolumen).
create or replace function public.pf_get(p_token text, p_slot text, p_known_rev bigint default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare r public.pf_store;
begin
  perform public.pf_check(p_token);
  if p_slot is null or p_slot !~ '^[a-z]{1,20}$' then raise exception 'Unbekanntes Fach' using errcode = 'PT400'; end if;
  select * into r from public.pf_store where slot = p_slot;
  if not found then return jsonb_build_object('rev', 0, 'data', null); end if;
  if p_known_rev is not null and r.rev = p_known_rev then
    return jsonb_build_object('rev', r.rev, 'updated_at', r.updated_at, 'unchanged', true);
  end if;
  return jsonb_build_object('rev', r.rev, 'updated_at', r.updated_at, 'data', r.data);
end $$;

revoke execute on function public.pf_hash(text), public.pf_check(text), public.pf_setup(text),
  public.pf_put(text, text, text, bigint), public.pf_get(text, text, bigint) from public, anon, authenticated;
grant execute on function public.pf_setup(text), public.pf_put(text, text, text, bigint), public.pf_get(text, text, bigint)
  to anon, authenticated;
