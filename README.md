# Rock Paper Scissors

Rock paper scissors against the computer, or between two devices, best on
the same network. Pick best of 1, 3, 5 or any odd number up to 99. Every game ends
with an instant replay that can be shared as a link, and can go on a
leaderboard of rounds won.

Live at <https://rps.uwuapps.org>. A PWA: once opened, it plays offline.

## What runs where

| Part | Runs on |
| --- | --- |
| `main-site/`, the PWA and its leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `rpsgame_*` tables | The shared uwuapps Supabase project |
| Network games | Browser to browser over WebRTC. PeerJS's public broker introduces the two devices. When they cannot reach each other directly, the guest retries through a Cloudflare TURN relay, with credentials from `main-site/api/turn.js` |

There is nothing on the VPS.

## Layout

```text
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor, in number order
scripts/         pre-deploy checks and the rules tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-*.md`, `update-bar-spec.md`,
`STUN-p2p-spec.md`, and `CFTURN-p2p-spec.md`, which adds the TURN relay on top
of the STUN one. `main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in number order, in the Supabase SQL
   editor of the shared uwuapps project. Each is safe to run again. Never
   edit one that has been run; a change is a new numbered file.
2. On the Vercel project (root directory `main-site`), set the variables in
   `main-site/.env.example`: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`,
   `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN`. The two Cloudflare ones are
   best set once as team-level shared variables and linked to the project.
3. In the Vercel project, **Firewall > Configure > New rule**: if Request
   Path equals `/api/turn`, then Rate Limit, keyed by IP, 30 requests per 60
   seconds, action Deny (429). This is what keeps the relay's cost down.
4. Add the domain `rps.uwuapps.org` to the Vercel project.
5. Deploy.

Without the Supabase variables the site still works in full; the API
answers `not_configured` and every game says it is not scored. Without the
Cloudflare ones, `/api/turn` answers 503 and network games are STUN only:
the two devices then have to be able to reach each other directly.

## The TURN relay: cost and emergency stop

Cloudflare bills data it sends to clients past 1,000 GB a month, at $0.05 a
GB. Only guests whose direct path failed use the relay, at about 80 MB per
relayed guest-hour. Watch usage in the Realtime section of the Cloudflare
dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key under **Realtime > TURN Server** in
   Cloudflare. Immediate. To turn it back on, make a new key, update
   `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` in Vercel and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Credentials already handed out last up to four hours unless the key is
deleted. Details in `docs/CFTURN-p2p-spec.md`.

## Online matches

"Find a match" on the network setup pairs a player with a stranger who is
searching too. The browser polls `POST /api/match` about every two seconds
(`js/matchmaking.js`); the server keeps one queue for every uwugames app
(`uwugames_matchmaking`). Only 2-player searches exist here. Players are paired
by skill first: the window starts at plus or minus 0.1 of a 0 to 1 percentile
and widens until, after 30 seconds, anyone matches. Skill comes from the
server, never the browser: `rpsgame_match_skill(client_key)` ranks this
browser's rounds won on the leaderboard among all browsers, counting games
against the computer and the host side of network games (a guest side keeps no
client key). No history means unrated, treated as 0.5, and so does the
function not being applied yet. The longest-waiting player hosts, and their
best-of and scoring apply; the other player joins their code and sees those
options on the "Match found" screen. Ranked games stay ranked.

Migrations to run in the Supabase SQL editor, in order:
`migrations/002_uwugames_matchmaking.sql` (shared queue, safe to run again) and
`migrations/003_rpsgame_match_skill.sql`.

If the page is reloaded during an online match, it is reopened as an ordinary
party: this tab remembers the match in `sessionStorage` for 15 minutes, the
host hosts again under the same code (its personal host code is untouched) and
the guest rejoins it, retrying while the host reloads. Leaving or cancelling
forgets it, and a reload never starts a new search.

Add this Vercel Firewall rule by hand: path `/api/match`, keyed by IP, 120
requests per 60 seconds, action Deny.

## Live chat

Every network game and online match has a chat button once two devices are
connected. It is peer to peer only: messages go over the game's own connection,
relayed by the host, and are never sent to or stored on a server. They are gone
when the game ends. Text is up to 140 characters, run through the GFTV word
filter (`js/chat-core.js`, the same lists as links.gftv.asia) with links
replaced, plus one-tap quick reactions. The host does the cleaning and allows
three messages per sender every five seconds, so a modified guest cannot skip
either. A player can mute the other on their own device, and turn chat off for
the whole browser from Settings or the panel (off means no button, nothing
sent and incoming chat dropped; a host still relays for others). The host can
remove a guest: the guest is told, its peer id is refused for the rest of that
session and it does not rejoin on reload.

Kicks also use a hidden random per-browser id, so a reload doesn't get round them. The id isn't the leaderboard key and never leaves the game connection.

## Privacy

Network games are introduced by PeerJS's public broker, which sees both
devices' IP addresses and the six character code. When a guest goes through
the relay, Cloudflare carries the game's traffic and sees both devices' IP
addresses, never its content: the channel is DTLS encrypted end to end. A
relayed guest's IP address is hidden from the host, and the host's from the
guest. A direct connection shows each device's public IP address to the
other, as with any WebRTC connection.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks, from the repo root, with Node 20 or later and nothing to
   install:

```text
node scripts/check-sw.mjs          # the worker only activates when asked
node scripts/check-precache.mjs    # everything the app loads works offline
node scripts/check-theme.mjs       # pre-paint script matches js/theme.js
node scripts/test-rules.mjs        # rounds, best-of and round digits
node scripts/test-seat.mjs         # who gets the one guest seat
```

**If you change `js/rules.js`,** check it still agrees with
`rpsgame_throw` in the migrations, which does the same arithmetic in SQL,
and that old replay links still read.
