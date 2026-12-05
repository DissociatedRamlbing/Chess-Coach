-- Chess Coach: run this once in your Supabase project (SQL Editor > New query > paste > Run).

create table if not exists public.games (
  code    text primary key,
  white   text,
  black   text,
  moves   jsonb  not null default '[]'::jsonb,
  hints   jsonb  not null default '[]'::jsonb,   -- which moves were the coach's recommendation
  created bigint,
  updated bigint
);

-- For a table created before coach-move tracking was added.
alter table public.games add column if not exists hints jsonb not null default '[]'::jsonb;

-- Anyone with the site link can create, read and update games (there are no logins).
alter table public.games enable row level security;

drop policy if exists "games read"   on public.games;
drop policy if exists "games create" on public.games;
drop policy if exists "games update" on public.games;

create policy "games read"   on public.games for select to anon using (true);
create policy "games create" on public.games for insert to anon with check (true);
create policy "games update" on public.games for update to anon using (true) with check (true);

-- Let the site's public key use the table (the rules above still apply).
grant usage on schema public to anon;
grant select, insert, update on public.games to anon;

-- Live updates, so a move shows on the other device right away.
do $$
begin
  alter publication supabase_realtime add table public.games;
exception when duplicate_object then null;
end $$;

-- Take-back requests and notifications (added in b27).
alter table public.games add column if not exists tb    jsonb;   -- the take-back request in progress, if any
alter table public.games add column if not exists n_key text;    -- last move a notification went out for
alter table public.games add column if not exists n_tb  text;    -- last take-back step a notification went out for

-- Devices that asked to be notified, and the keys used to sign notifications.
-- Only the "notify" function reads these; the site's public key cannot.
create table if not exists public.push_subs (
  endpoint text primary key,
  player   text not null,
  sub      jsonb not null,
  updated  bigint
);
create table if not exists public.push_config (
  id          int primary key,
  public_key  text not null,
  private_jwk jsonb not null
);
alter table public.push_subs   enable row level security;
alter table public.push_config enable row level security;
revoke all on public.push_subs, public.push_config from anon, authenticated;
grant all on public.push_subs, public.push_config to service_role;

-- Which colour the game's creator picked (added in b31). The shared code leads only to the other seat.
alter table public.games add column if not exists host text;

-- Reactions sent by press-and-hold (added in b34).
alter table public.games add column if not exists react jsonb;
