-- Rock Paper Scissors: the skill the shared matchmaking queue (migration 002)
-- uses to pair players of a similar level. Paste into the Supabase SQL editor
-- and run once. Safe to run again.
--
-- A player's skill is a percentile from 0 to 1 (1 is best): how this
-- browser's rounds won on the leaderboard compare with every other browser's.
-- It uses the games this client_key started and can be tied to: a game
-- against the computer, or the host side of a network game (rpsgame_games.
-- host_key). The guest side of a network game keeps no client_key, so it
-- cannot be tied to a browser and is not counted. A browser with no such
-- games has no skill (null), and the queue treats it as 0.5.
--
-- The percentile is the share of browsers it is ahead of, counting half of
-- any tied with it, so a lone player is 0.5 and the best of many is near 1.
create or replace function rpsgame_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with totals as (
    select g.host_key, sum(l.score)::bigint as total
    from rpsgame_leaderboard l
    join rpsgame_games g on g.id = l.game_id
    where l.side = 0
    group by g.host_key
  ),
  me as (
    select total from totals where host_key = p_client_key
  )
  select (
    (select count(*) from totals t where t.total < me.total)
    + 0.5 * (select count(*) from totals t where t.total = me.total)
  )::real / (select count(*) from totals)
  from me;
$$;

revoke all on function rpsgame_match_skill(text) from public, anon, authenticated;
grant execute on function rpsgame_match_skill(text) to service_role;
