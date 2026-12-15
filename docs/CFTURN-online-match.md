# Online matches over peer-to-peer pairing (retrofit)

This spec adds **"Find a match"** to apps already built on the pairing specs:
`STUN-p2p-spec.md` (read first) and `CFTURN-p2p-spec.md` (the relay fallback).
Everything in those still applies unless this document says otherwise.

The short version: a player taps "Find a match" and picks a match size. Their
device polls a Vercel function that keeps one queue, shared by every uwugames
app, in the shared Supabase project. Players are paired by skill first, then
with anyone after 30 seconds. The longest-waiting player hosts under a fresh
pairing code, and everyone else joins that code over the app's existing
peer-to-peer pairing (STUN first, then the Cloudflare TURN relay).

The server only introduces the players. Once they are matched, the game, its
chat and its kicks run peer to peer exactly as a party started with a code
does.

This spec also covers what is built on top of matchmaking:

- **Ranked matches:** each player's own result goes on the leaderboard.
- **Resume after a reload:** a reload reopens the match as an ordinary party.
- **Live chat:** filtered, peer to peer only.
- **Kicks that survive a reload:** bans use a hidden per-browser id.

## Decisions this spec is built on

| Question | Decision |
| --- | --- |
| Who chooses the match size? | **The searcher**, from 2 up to the game's maximum. Only searchers who chose the same size are matched. The picker is hidden when the maximum is 2. |
| How are players paired? | **Skill first, then anyone.** Skill is a 0 to 1 percentile from the player's own ranked history in that game, worked out on the server. The window starts at ±0.1, widens to ±0.4 by 30 seconds, and after 30 seconds anyone matches. |
| Whose settings apply? | **The longest-waiting player hosts, and their options apply.** The others see the host's options on the "Match found" screen. Settings never need to match. |
| Does the host play? | **Yes, in every game.** In TV-style party games (MRT Route, MRT Trivia) the host can switch to "Just show the screen"; the default is Play. |
| Are online matches ranked? | **Yes**, and they stay ranked after a reload. Each player's own result is verified and submitted under their own `client_key`, with a seat cap and a 10-minute join window. If the ranked start fails, the match is played and labelled **Unranked**. Two exceptions are always labelled Unranked: **Snake** (the host's device runs the shared world, so no score can be checked) and **Chess four-player** (empty seats go to the computer). |
| What happens on a reload mid-match? | **Resume as a party.** The host reopens the same code as an ordinary party, and the guests rejoin it. |
| Live chat? | **In every multiplayer mode,** in the lobby and during play. Free text up to 140 characters through the GFTV word filter, plus quick reactions. Peer to peer only, never stored on a server. |
| Safety? | Mute (on this device), a chat on/off switch, a rate limit enforced by the host, and **the host can kick**. Kicks hold across reloads through a **hidden per-browser player id**. |
| Display names | The name the player last used on the leaderboard, else empty (shown as "Player"). |
| Signalling and relay | **Unchanged.** The PeerJS broker, STUN first, and TURN only after `unreachable`. |

## What changes and what stays

| Part | Change |
| --- | --- |
| Broker, ICE lists, TURN function | None. |
| Manual Host / Join with a code | Keeps working, with chat and kicks added. |
| New server code | `main-site/api/match.js`, `main-site/api/_lib/skill.js`, plus the ranked-start changes to the app's own start/submit API. |
| New client code | `js/matchmaking.js`, `js/chat-core.js`, `js/player-id.js`, plus the wiring in the app's party/multiplayer files. |
| Database | Shared table `uwugames_matchmaking` and its functions (one file in every repo), one `<prefix>_match_skill` function per app, and the app's ranked-match migration. |
| New env vars | None. `api/match.js` uses the app's existing Supabase service-role settings. |
| Vercel | One manual Firewall rule, for `/api/match`. |
| Wire protocol | New message types (chat, kick, and the hidden player id in the hello). `PROTOCOL_VERSION` is bumped, so old clients get the existing "please reload" message. |

## Cost and limits, stated first

- **Database:** a search polls about every 2 seconds, which is about 30 calls a
  minute per searching player. Each poll is one small function call that also
  deletes tickets nobody has polled for 2 minutes, so the queue stays tiny.
- **Vercel:** one function call per poll. A search usually ends within 30 to 60
  seconds.
- **TURN:** online matches use the relay exactly as manual parties do, so the
  budget in `CFTURN-p2p-spec.md` applies unchanged.
- **The rate limit is the cost guard.** Add the Firewall rule in
  *Rate limit*. A blocked poll (429) does not end the search: the client waits
  and tries again, and gives up only after 4 failed polls in a row.

## How the pieces fit

```text
  Player A (waits longest)     Vercel /api/match        Supabase (shared)
    |                               |                         |
    | poll {size, code A} --------->| skillFor(A) once        |
    |                               | uwugames_match_poll --->| ticket A
    |<------ waiting, searching: 0 -|<------------------------|
    |   ... every 2 s ...           |                         |
  Player B                          |                         |
    | poll {size, code B} --------->| uwugames_match_poll --->| ticket B, match formed
    |<-- matched, role guest, code A|<------------------------|   (A hosts)
  Player A                          |                         |
    | poll {ticket A} ------------->|                         |
    |<-- matched, role host, code A-|<------------------------|
    |                                                         |
    | A hosts code A; B joins code A over the PeerJS broker   |
    | (STUN first, then TURN after unreachable)               |
    +=========== DTLS data channel: game, chat, kicks ========+==== B
```

- **Nothing about the match is stored after it forms.** Tickets are deleted 2
  minutes after their last poll.
- **The server never sees chat or game traffic.** It only hands out the host's
  code, the players' display names and the host's options.

## Server: `POST /api/match`

```text
{ action: "poll", client_key, ticket?, size, code, name?, settings? }
  -> { status: "waiting", ticket, size, waited_ms, searching }
   | { status: "matched", ticket, match_id, role: "host" | "guest", size,
       code, settings, players: [{ name, host }] }
   | { status: "expired" }               (start again without a ticket)
{ action: "cancel", client_key, ticket } -> { status: "cancelled" }
```

Each app sets two constants:

- `APP`: its queue name, matching `^[a-z0-9-]{2,32}$`.
- `MAX_SIZE`: the most players its online multiplayer supports.

The function validates every field before calling the database:

| Field | Rule |
| --- | --- |
| `client_key` | The app's existing client-key check. |
| `ticket` | A uuid, or absent to start a search. |
| `size` | An integer from 2 to `MAX_SIZE` (`bad_size` otherwise). |
| `code` | `^[A-Z0-9]{4,12}$` after upper-casing (`bad_code` otherwise). |
| `name` | Control characters and `<>` removed, whitespace collapsed, at most 24 characters. Empty is fine. |
| `settings` | At most 8 keys matching `^[A-Za-z0-9_]{1,24}$`. Each value is a string of at most 40 characters, a finite number or a boolean. Anything else is dropped. |
| `action` | `poll` (or absent) or `cancel` (`bad_action` otherwise). |

**Skill is never sent by the browser.** The function calls `skillFor(client_key)`
once, when a search starts. Any error counts as unrated (null), so matchmaking
still works before the app's skill function is applied.

**Variant queues.** An app with modes that must never pair with each other
queues them under separate app names:

- Chess: `chess` for two players, `chess-4p` for the four-player game (sent as
  `variant: "4p"`).
- Shooty: `shooty-<game>`, one queue per mini-game (sent as `game`).

Unknown variants are refused.

## Database: `uwugames_matchmaking` (shared)

Every repo carries the same file, `migrations/NNN_uwugames_matchmaking.sql`. It
is applied once to the shared project and is safe to run again.

**The ticket** (one row per searching browser and app):

| Column | Meaning |
| --- | --- |
| `app`, `size` | The queue: app name and match size (2 to 16). |
| `client_key` | Whose ticket it is. A new search replaces this browser's other waiting ticket for the app. |
| `skill` | 0 to 1, or null for unrated (treated as 0.5). |
| `code` | The pairing code this browser would host under. |
| `name`, `settings` | Display name and host options (settings at most 2 KB). |
| `status`, `match_id`, `is_host` | `waiting`, or `matched` into a match with one host. |
| `created_at`, `seen_at`, `matched_at` | When it started, was last polled, and was matched. |

**The functions:**

- **`uwugames_match_poll(app, client_key, ticket, size, skill, code, name, settings)`:**
  starts or refreshes a ticket and tries to form a match around it. Under a
  per-queue advisory lock, it picks the `size - 1` oldest other waiting tickets
  in the same queue that meet all of these:
  - polled in the last 10 seconds;
  - from a different `client_key`;
  - within the skill window.

  If there are enough, all `size` tickets are matched together, and the oldest
  ticket hosts. It answers with `uwugames_match_view`.
- **`uwugames_match_window(waited)`:** `0.1 + 0.3 × waited / 30 s`, and anyone
  once the longer-waiting ticket of the two has waited 30 seconds.
- **`uwugames_match_view(ticket)`:** what a poll answers. A waiting ticket gets
  how long it has waited and how many others are searching in its queue. A
  matched ticket gets its role, the host's code and settings, and the players'
  names, host first.
- **`uwugames_match_cancel(app, client_key, ticket)`:** deletes a waiting
  ticket. A matched one is left for the others to read.

**Security:** RLS is on with no policies, and every function is revoked from
`public`, `anon` and `authenticated` and granted to `service_role` only. Nothing
is readable from a browser.

## Skill: `<prefix>_match_skill(client_key)`

Each app has one SQL function in its own migration, called through
`api/_lib/skill.js`. Each one follows these rules:

- **Only server data counts.** It uses rows tied to this `client_key` (runs,
  games or tickets linked to the leaderboard rows they were submitted as),
  never a name or anything the browser sends.
- **It returns a percentile, 1 = best.** That is the player's best (or a robust
  measure, such as the mean of their best few) among every name's best in the
  game. It is inverted when lower is better (times, moves).
- **No history means null**, which the queue treats as 0.5.
- **Match plays don't count** where they have their own board (for example
  Colorsort's match plays), so skill always compares solo results.
- `language sql stable`, service role only. The per-app names are in the
  table at the end.

## Client: `js/matchmaking.js`

```js
const search = new MatchSearch({ clientKey, size, code, name, settings });
search.addEventListener("status", ({ detail }) => ...);  // { waitedMs, searching }
search.addEventListener("matched", ({ detail }) => ...); // { role, code, size, players, settings, matchId }
search.addEventListener("error", ({ detail }) => ...);   // { message }
search.start();  ...  search.cancel();
```

- **Polling:** every 2 seconds, with an 8-second timeout per request.
- **Failures:** after 4 failed polls in a row it stops with "Online matches are
  not available right now. Hosting with a code still works." A 429 counts as
  "slow", not as a failure.
- **Cancelling:** `cancel()` sends the cancel with `keepalive`, so it still goes
  out as the page closes. It runs on `pagehide`, when the panel closes, and
  when the player hosts or joins by hand. A cancel that never arrives lapses on
  its own within seconds.
- **`code`:** a fresh `generateCode()` from the app's pairing module. It must
  never overwrite the player's stored personal host code.
- **Checking the reply:** the reply is checked before use. The code is cleaned
  to `A-Z0-9` and at most 12 characters, the size is clamped to 2 to 16, and at
  most 16 players are kept.

## The match flow

1. **Searching.** "Searching for players… 0:07", with how many others are
   searching, and Cancel.
2. **Match found.** The players' names (host first) and the host's options.
3. **Host:**
   - Hosts under exactly the matched code, with its own options.
   - Starts automatically once `size` players are present, or after 30 seconds
     if at least 2 are present.
   - If nobody joins within 30 seconds, it stops and offers "Search again".
4. **Guest:** joins the matched code. The host may still be registering with
   the broker, so a guest retries `peer-unavailable` every 2 seconds for up to
   20 seconds before showing an error with "Search again". Each attempt still
   goes STUN first, then TURN.
5. **Lobby and game.** The existing party or race flow takes over, marked
   "Online match" (and "Unranked" if the ranked start failed).

**Chess four-player** steps down when nobody is found:

| Step | Players searched for | How long |
| --- | --- | --- |
| 1 | 4 | 40 s |
| 2 | 3 | 20 s |
| 3 | 2 | 20 s |

If all three steps fail, the player plays against 3 computer players. Empty
seats always go to the computer, and the four-player game is unranked.

## Ranked online matches

The pattern (first built for the 2048, Memory and Wordle ranked races):

- **Ranked start.** The host's ranked start returns a `race_id`. Each guest
  calls the app's start endpoint with that `race_id` and gets **its own**
  server-tracked run under its own `client_key`, using the host's seed and
  settings.
- **Seats.** Seats are capped at the game's `MAX_SIZE` (Shooty: 2, or 10 in
  Bowling), and the match can be joined for 10 minutes. A seat lost in a tie is
  given back, and a reload gets the same run back instead of a duplicate.
- **Results.** Each device submits its own result through the existing
  submit and verify path, under the usual anti-cheat.
- **Fallback.** If the ranked start fails (for example, the migration isn't
  applied yet), the match is played as an ordinary party and labelled
  "Unranked".
- **Schema.** Changes go in a numbered, idempotent migration. RLS stays on and
  the functions are service role only.

**Per-game variations:**

| Game | How a match is ranked |
| --- | --- |
| 2048, Memory, Wordle | The ranked race, unchanged. |
| MRT Guess | One server-tracked round per player per station, decided by a server-side seed in `mrtguessr_races`. The host keeps only the clock and standings and never sees an answer. 8 seats. |
| MRT Trivia | Each player plays a run of their own with copies of the host's questions. A match answer more than 22 seconds after the question was served counts as a miss (the party clock is 20 seconds). |
| Snake | **Unranked**, and labelled so on every match screen. Party games never go on the leaderboard, because the host's device runs the shared world. |
| Colorsort | Every player gets the same server-dealt board for the host's **difficulty**, on one fixed shape with no level number. Match plays never use up or extend the solo level chain, and they go on their own "Online match" board per mode and difficulty. Solo Best, Total and Top level count solo plays only. |
| Shooty | Each player has their own ticket, sharing a `race_id`. **The host binds seats:** each guest privately sends the host its ticket id, and the host's finish call carries a map of seat to ticket id. Guests are **scored from the host's record** at their bound seat, and a differing guest record is only flagged (`record_differs`). Before the host reports, a guest gets `host_pending`. If a guest's ticket reaches the host after the end report, the host sends the report once more with that seat added; a bound seat never changes. Results go on a separate **Online** board. Manual parties are ranked too. |
| Others | Online matches use the game's existing ranked multiplayer path (for example versus matches in Tetris, races in Stack and Wordrain, network games in Chess). |

## Resume after a reload

- **Remembering the match.** When a match forms, the tab stores it in
  sessionStorage under `<prefix>.onlineMatch`: role, code, size, players, the
  host's settings and a timestamp. It is cleared on leave, cancel or end, when
  the player is kicked, and after 15 minutes.
- **Host after a reload.** It hosts again under exactly the same code (never
  overwriting its personal host code), with the same settings. The lobby shows
  "Reopened your online match: players can rejoin with code ABC123." From then
  on it is an ordinary party: no auto-start and no matchmaking.
- **Guest after a reload.** It rejoins the same code with the same 2 s / 20 s
  retry. On failure it shows the normal error and clears the key.
- **Ranked matches stay ranked.** The host keeps its `race_id` and its own
  run, and a rejoining guest gets its same run back under the same
  `client_key`. A rejoin never makes a duplicate run or takes a second seat.
  The host carries on with the question it was on (with the time it had
  left) or the next one, and reads its score from the server. If the run has
  expired, the match comes back as a lobby labelled Unranked.
- **No new search.** A reload never starts a new matchmaking search.

## Live chat

**Shared file.** `js/chat-core.js` is byte-identical in every repo, with no DOM
and no network. It provides:

- `cleanChat(raw)`: the cleaned text, or null.
- `makeRateLimit()`: 3 messages per 5 seconds per sender.
- `QUICK_CHAT`: GG, Good luck!, Nice!, Well played, Rematch?, Oops, 👍, 😂, 😮, ❤️.
- `CHAT_MAX` (140) and `CHAT_KEEP` (50 messages on screen).
- `chatEnabled()` / `setChatEnabled(on)`: device-wide, stored in localStorage
  under `uwugames.chatOff`.

**The filter** uses the GFTV word lists, the same as links.gftv.asia and the
games' name filters. Short words like "cock" and "dick" match as whole words
only, so "cockpit" passes. It also undoes leet spellings and squeezes repeated
letters. Chinese entries are masked in place, invisible characters are removed,
and anything that looks like a link becomes `[link]`. Because the longer words
match anywhere, "Scunthorpe" is still masked, the same as the GFTV filter.

**Protocol** (names are adapted to each repo's message style):

- **Guest to host:** `{chat, text}`, the raw text (the guest also pre-cleans it
  for a quicker display).
- **Host on receiving:**
  1. `cleanChat`, dropping a null result.
  2. The rate limit per sender. A refused sender alone gets `{chatSlow}` ("Slow
     down a little.").
  3. Broadcast `{chat, from, name, text}` to every guest, including the sender,
     and show it on the host's own screen.

  The host's own messages take the same path. **Names come from the host's
  player list, never from the message.**
- **Chat off on the host.** The host still relays for everyone else; only its
  own screen hides chat.

**UI:**

- A chat button with an unread badge. On wide screens the panel docks; on
  phones it opens as a bottom sheet.
- The message list is `role="log"` and `aria-live="polite"`, and every line is
  rendered with **textContent only**, never innerHTML.
- The input is limited to 140 characters, with Enter to send and the quick
  chips. Typing in it never triggers game shortcuts.
- **Mute** hides a player's messages on this device for the session.
- **Chat off** (in Settings, or the link in the panel) hides the button, sends
  nothing and drops incoming chat.
- Chat shows only while connected and is cleared when the session ends.
- Not in single-phone controller or remote modes, where there is nobody to
  talk to.

## Kicks and the hidden player id

**Kick** is host-only, with a confirm ("Remove Bob?"):

- The host sends `{kicked}`, closes the connection and frees the seat, exactly
  as when a guest leaves. In 2-player games, kicking ends the game the same way.
- The kicked guest sees "The host removed you from the game.", and its resume
  key is cleared, so a reload doesn't rejoin.

**The hidden player id.** `js/player-id.js` is byte-identical in every repo:

- `getPlayerId()` returns a random UUID kept in localStorage under
  `uwugames.playerId`, made once per browser.
- `validPlayerId(id)` accepts only `^[A-Za-z0-9-]{8,64}$`.
- The id is **not** the leaderboard key and never replaces it. It is never
  shown, never logged, never relayed to other guests, and never sent to an API.
  Clearing site data makes a new one.

**The rules:**

- **Join.** The guest sends the id (`pid`, or `hid` where `pid` is already a
  seat id) in its **hello over the data channel**, in every app. It is never
  put in PeerJS connect metadata, which passes through the PeerJS signalling
  server.
- **Kick.** The host bans the guest's peer id, its pid and its client key (if
  the app uses one).
- **Before a seat.** A new link is held as pending until its hello passes the
  ban check (peer id, client key and hidden id). A banned guest is answered
  with `{kicked}` and closed before it takes a seat, appears in any list or
  displaces a seated guest. A link that sends no hello within 10 seconds is
  dropped.
- **Persistence.** Banned pids are kept in sessionStorage
  (`<prefix>.bannedPids`, a JSON array, at most 50), tied to the code they
  belong to. They are restored when the host re-hosts the **same** code (the
  resume path) and cleared on a new code, or when the host leaves on purpose.
- **Version.** `PROTOCOL_VERSION` is bumped, so an old client gets the existing
  version message.

**Known limits:**

- Clearing site data, or a modified client that sends no pid, gets past a pid
  ban. Such a client is still banned by peer id and client key.
- In Snake's Slither, when the host hands the world to another player, the new
  host has no ban list.
- In the strictly two-player hosts of Connect 4 and RPS, a banned player
  reconnecting can briefly displace the seated guest before its hello is
  refused. This existed before.

## Rate limit

Add this by hand in each project's **Vercel Firewall** (one rule per project):

```text
Rate limit requests where the request path equals exactly /api/match to 120 requests per 60 seconds per IP address, using a fixed window. When the limit is exceeded, deny the request with a 429 response. Apply to all methods and all hosts.
```

One search polls about 30 times a minute, so 120 leaves room for a few tabs
behind one IP. The relay function keeps its own rule from `CFTURN-p2p-spec.md`
(`/api/turn`, 30 per 60 seconds).

## Service worker

- Precache `js/matchmaking.js`, `js/chat-core.js` and `js/player-id.js`, and
  bump the cache version.
- Never cache `/api/match`. It is a POST, which the worker already skips.

## Testing checklist

**In node (in each repo's `scripts/`):**

- `api/match.js` validation, against a stubbed `rpc`.
- The chat filter and rate limit.
- The ban list: a banned pid is refused under a new peer id; bans survive a
  same-code re-host and not a new code; the cap of 50.
- The ranked start and submit paths, against an in-memory fake of the Supabase
  REST calls.

**In SQL**, in a transaction that is rolled back:

- the skill and ranked-match functions on live data;
- grants: no execute for `anon` or `authenticated`.

**In the browser:** two contexts with a stub `/api/match` both reach "Match
found", as host and guest. Peer-to-peer can't connect offline, so stop there.

**On two real devices**, before calling it done:

1. A match forms, with the host hosting and the guest joining.
2. The relay works when STUN fails.
3. Chat works both ways.
4. A ranked result reaches the board for both players. For Shooty, check that
   the guest's result reaches the Online board.
5. A reload resumes the match as a party.
6. A kicked player stays out after reloading.

## Rollout checklist

1. Apply `NNN_uwugames_matchmaking.sql` once (shared; safe to run again).
2. Apply the app's `<prefix>_match_skill` migration. Until then everyone is
   unrated.
3. Apply the app's ranked-match migration **before** deploying the site version
   that starts ranked matches. Until then, matches play as Unranked.
4. Deploy.
5. Add the `/api/match` Firewall rule.
6. Run the two-device checks above.

## Per-app settings

| App | Queue (`APP`) | Most players | Skill function | Ranked-match migration |
| --- | --- | --- | --- | --- |
| 2048 | `2048` | 4 | `uwu2048_match_skill` | `003_uwu2048_race.sql` |
| Chess | `chess`, `chess-4p` | 2, or 4 | `uwuchess_match_skill` | existing network games (4-player unranked, labelled) |
| Colorguess | `colorguess` | 8 | `colorguessr_match_skill` | existing ranked games |
| Colorsort | `colorsort` | 4 | `uwusort_match_skill` | `004_uwusort_match_ranked.sql`, `005_uwusort_match_plays.sql` |
| Connect 4 | `connect4` | 2 | `connect4_match_skill` | existing network games |
| Flagsmatch | `flagsmatch` | 8 | `flagsmatch_match_skill` | existing ranked games |
| Memory | `memory` | 4 | `uwumemy_match_skill` | `002_uwumemy_race.sql` |
| MRT Guess | `mrtguess` | 8 | `mrtguessr_match_skill` | `010_mrtguessr_match_ranked.sql` |
| MRT Route | `mrtroute` | 8 | `lineorder_match_skill` | existing party runs |
| MRT Trivia | `mrttrivia` | 8 | `mrtfacts_match_skill` | `007_mrtfacts_match_ranked.sql` |
| Pokeguess | `pokeguess` | 8 | `pokeguess_match_skill` | existing ranked games |
| RPS | `rps` | 2 | `rpsgame_match_skill` | existing ranked games |
| Shooty | `shooty-<game>` | 10 (Bowling) | `uwushooty_match_skill` | `005_uwushooty_online_ranked.sql` |
| Snake | `snake` | 4 | `uwusnek_match_skill` | none: unranked Classic party, labelled |
| Stack | `stack` | 8 | `uwustack_match_skill` | existing races |
| Sudoku | `sudoku` | 2 | `sudoku_match_skill` | existing races |
| Tetris | `tetris` | 8 | `uwutetris_match_skill` | existing versus matches |
| Tic-tac-toe | `tictactoe` | 2 | `oxogame_match_skill` | existing network games |
| Wordle | `wordle` | 4 | `wordle_match_skill` | `004_wordle_race.sql` |
| Wordrain | `wordrain` | 4 | `wordrain_match_skill` | existing races |

The shared queue migration's number differs per repo (`002` to `008`, named
`NNN_uwugames_matchmaking.sql`), but its contents are the same everywhere.
