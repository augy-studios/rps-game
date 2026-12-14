-- Online matches: one queue shared by every uwugames app, in the shared
-- UwU Apps Supabase project. Every game repo carries this same file; it is
-- applied once, and is safe to run again.
--
-- A player who searches leaves a ticket: the app, how many players they want
-- in the match (size), their skill (a 0 to 1 percentile from their own ranked
-- leaderboard history in that app, worked out by the app's API; null when
-- they have none), the pairing code they would host under, a display name,
-- and the options they would host with. Their device polls about every two
-- seconds through the app's POST /api/match, which calls
-- uwugames_match_poll. Each poll keeps the ticket alive and tries to form a
-- match around it.
--
-- A match is `size` tickets of the same app and size, all seen in the last
-- ten seconds, whose skill is within a window of this ticket's. The window
-- starts at 0.1 and widens with how long the longer waiting of the two has
-- waited, until at 30 seconds anyone matches. A ticket without a skill counts
-- as 0.5. The longest waiting ticket hosts, with its code and its options;
-- the others join that code over the app's own peer to peer pairing.
--
-- Nothing here is readable from a browser: RLS is on with no policies, and
-- the functions are for service_role only.

create table if not exists uwugames_matchmaking (
  id uuid primary key default gen_random_uuid(),
  app text not null check (app ~ '^[a-z0-9-]{2,32}$'),
  client_key text not null check (char_length(client_key) between 16 and 64),
  size smallint not null check (size between 2 and 16),
  skill real check (skill between 0 and 1),
  code text not null check (code ~ '^[A-Z0-9]{4,12}$'),
  name text not null default '' check (char_length(name) <= 40),
  settings jsonb not null default '{}'::jsonb check (pg_column_size(settings) <= 2048),
  status text not null default 'waiting' check (status in ('waiting', 'matched')),
  match_id uuid,
  is_host boolean not null default false,
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now(),
  matched_at timestamptz
);

create index if not exists uwugames_matchmaking_queue
  on uwugames_matchmaking (app, size, created_at)
  where status = 'waiting';

create index if not exists uwugames_matchmaking_match
  on uwugames_matchmaking (match_id)
  where match_id is not null;

create index if not exists uwugames_matchmaking_seen
  on uwugames_matchmaking (seen_at);

alter table uwugames_matchmaking enable row level security;

-- How far apart two skills may be, given how long the longer waiting of the
-- two has waited: 0.1 at once, widening to 0.4 at 30 seconds, and anyone
-- from then on (a skill difference is at most 1).
create or replace function uwugames_match_window(p_waited interval)
returns real
language sql
immutable
as $$
  select case
    when p_waited >= interval '30 seconds' then 2::real
    else (0.1 + 0.3 * extract(epoch from greatest(p_waited, interval '0')) / 30)::real
  end;
$$;

-- What a poll answers. Waiting: the ticket, how long it has waited, and how
-- many others are searching for the same app and size. Matched: the match,
-- whether this ticket hosts, the host's code and options, and the players'
-- names, host first.
create or replace function uwugames_match_view(p_id uuid)
returns jsonb
language sql
stable
as $$
  select case when t.status = 'waiting' then
    jsonb_build_object(
      'status', 'waiting',
      'ticket', t.id,
      'size', t.size,
      'waited_ms', (extract(epoch from now() - t.created_at) * 1000)::bigint,
      'searching', (
        select count(*) from uwugames_matchmaking o
        where o.app = t.app and o.size = t.size and o.status = 'waiting'
          and o.id <> t.id and o.seen_at > now() - interval '10 seconds'
      )
    )
  else
    jsonb_build_object(
      'status', 'matched',
      'ticket', t.id,
      'match_id', t.match_id,
      'role', case when t.is_host then 'host' else 'guest' end,
      'size', t.size,
      'code', h.code,
      'settings', h.settings,
      'players', (
        select jsonb_agg(jsonb_build_object('name', m.name, 'host', m.is_host) order by m.is_host desc, m.created_at)
        from uwugames_matchmaking m where m.match_id = t.match_id
      )
    )
  end
  from uwugames_matchmaking t
  left join uwugames_matchmaking h on h.match_id = t.match_id and h.is_host
  where t.id = p_id;
$$;

-- One poll. With p_ticket null, starts a search (replacing this browser's
-- other waiting ticket for the app). With a ticket, keeps it alive and
-- reports on it; a ticket that is gone (expired, or not this browser's)
-- answers {"status": "expired"} and the device starts again.
create or replace function uwugames_match_poll(
  p_app text,
  p_client_key text,
  p_ticket uuid,
  p_size int,
  p_skill real,
  p_code text,
  p_name text,
  p_settings jsonb
)
returns jsonb
language plpgsql
volatile
as $$
declare
  t uwugames_matchmaking;
  picked uuid[];
  host_id uuid;
  mid uuid;
begin
  -- Tickets nobody has polled for two minutes, matched or not, are done with.
  delete from uwugames_matchmaking where seen_at < now() - interval '2 minutes';

  if p_ticket is null then
    delete from uwugames_matchmaking
    where app = p_app and client_key = p_client_key and status = 'waiting';

    insert into uwugames_matchmaking (app, client_key, size, skill, code, name, settings)
    values (p_app, p_client_key, p_size, p_skill, p_code, coalesce(p_name, ''), coalesce(p_settings, '{}'::jsonb))
    returning * into t;
  else
    select * into t from uwugames_matchmaking
    where id = p_ticket and app = p_app and client_key = p_client_key;
    if t.id is null then
      return jsonb_build_object('status', 'expired');
    end if;
    if t.status = 'waiting' then
      update uwugames_matchmaking set seen_at = now() where id = t.id returning * into t;
    end if;
  end if;

  if t.status = 'waiting' then
    -- One matcher at a time per app and size, so two polls cannot put the
    -- same ticket into two matches.
    perform pg_advisory_xact_lock(hashtext('uwugames_matchmaking'), hashtext(t.app || ':' || t.size));
    select * into t from uwugames_matchmaking where id = t.id;

    if t.status = 'waiting' then
      select array_agg(c.id order by c.created_at) into picked
      from (
        select m.id, m.created_at
        from uwugames_matchmaking m
        where m.app = t.app and m.size = t.size and m.status = 'waiting'
          and m.id <> t.id and m.client_key <> t.client_key
          and m.seen_at > now() - interval '10 seconds'
          and abs(coalesce(m.skill, 0.5) - coalesce(t.skill, 0.5))
              <= uwugames_match_window(now() - least(m.created_at, t.created_at))
        order by m.created_at
        limit t.size - 1
      ) c;

      if coalesce(array_length(picked, 1), 0) = t.size - 1 then
        picked := picked || t.id;
        select m.id into host_id from uwugames_matchmaking m
        where m.id = any(picked) order by m.created_at, m.id limit 1;
        mid := gen_random_uuid();
        update uwugames_matchmaking
        set status = 'matched', match_id = mid, matched_at = now(), is_host = (id = host_id)
        where id = any(picked);
      end if;
    end if;
  end if;

  return uwugames_match_view(t.id);
end;
$$;

-- Stops a search. A ticket already matched is left for the others to see.
create or replace function uwugames_match_cancel(p_app text, p_client_key text, p_ticket uuid)
returns void
language sql
volatile
as $$
  delete from uwugames_matchmaking
  where id = p_ticket and app = p_app and client_key = p_client_key and status = 'waiting';
$$;

revoke all on table uwugames_matchmaking from public, anon, authenticated;
revoke all on function uwugames_match_window(interval) from public, anon, authenticated;
revoke all on function uwugames_match_view(uuid) from public, anon, authenticated;
revoke all on function uwugames_match_poll(text, text, uuid, int, real, text, text, jsonb) from public, anon, authenticated;
revoke all on function uwugames_match_cancel(text, text, uuid) from public, anon, authenticated;
grant execute on function uwugames_match_poll(text, text, uuid, int, real, text, text, jsonb) to service_role;
grant execute on function uwugames_match_cancel(text, text, uuid) to service_role;
grant execute on function uwugames_match_view(uuid) to service_role;
grant execute on function uwugames_match_window(interval) to service_role;
