# Peer-to-peer pairing with a Cloudflare TURN fallback (retrofit)

This spec adds a relay fallback to apps already built on the **STUN-only
pairing spec** (`STUN-p2p-spec.md`). Read that one first. Everything in it still
applies unless this document says otherwise.

The short version: a guest tries the existing direct STUN path first. If that
path cannot open, the guest fetches short-lived Cloudflare TURN credentials from
a Vercel function and tries once more with a relay in its ICE list. If the
credentials cannot be fetched, the app behaves exactly as it does today.

## Decisions this spec is built on

| Question | Decision |
| --- | --- |
| When is TURN used? | **STUN first, retry with TURN.** The first attempt is the unchanged STUN-only path. TURN is added only after it reports `unreachable`. |
| Who can get credentials? | **Same-site check plus rate limit.** No login. Only pages on the site the function is deployed on (plus any optional extra origins), limited per IP with a Vercel Firewall rule. |
| Signalling | **Keep the PeerJS broker.** Only the ICE list changes. |
| Credentials endpoint down or switched off | **Fall back to STUN-only silently.** The user sees the same messages as today. |

## What changes and what stays

| Part | Change |
| --- | --- |
| Broker, pairing codes, statuses, protocol, lifecycle | None. |
| Host | None by default. See *Optional: host-side relay*. |
| Guest | Second attempt with TURN after `unreachable`. |
| New server code | One Vercel function, `main-site/api/turn.js`. |
| New env vars | Required: `CF_TURN_KEY_ID`, `CF_TURN_API_TOKEN` (already set). Optional: `TURN_ALLOWED_ORIGINS`, `TURN_DISABLED`. |
| Built output | Still contains no `turn:` or `turns:` URL. TURN URLs arrive at runtime from the function. |

## Cost, stated first

- Cloudflare Realtime TURN bills data sent from Cloudflare to clients. The first
  1,000 GB a month is free, then $0.05 per GB. Data sent into Cloudflare is free.
- There is no subscription. The account needs a TURN key, created under
  **Realtime > TURN Server** in the dashboard.
- Only sessions whose direct path failed use the relay. ICE always prefers a
  direct pair when one works, even with TURN in the list.
- **Rough budget at 20 snapshots a second:** a 1 KB snapshot to one relayed
  guest is about 20 KB/s, or about 72 MB an hour. With inputs and overhead,
  plan on about 80 MB per relayed guest-hour, which puts the free allowance at
  roughly 12,000 relayed guest-hours a month.
- **The rate limit is the cost guard.** Anyone who can call the function can
  use the relay until the credentials expire. Watch usage in the Realtime
  section of the Cloudflare dashboard. See *Emergency stop* for how to switch
  the relay off.

## How the pieces fit

```text
  Guest                     Vercel                  Cloudflare
    |                         |                         |
    | 1. STUN-only attempt (unchanged, 15 s)            |
    |    ... reports unreachable                        |
    |                         |                         |
    | 2. POST /api/turn ----->| 3. generate-ice-servers |
    |                         |------------------------>|
    |<---- iceServers --------|<------------------------|
    |                         |                         |
    | 4. new Peer with STUN + TURN, connect again (20 s)
    |                                                   |
    +====== DTLS data channel, relayed through TURN ====+==== Host
```

- **The relay carries encrypted packets.** The data channel is still DTLS
  encrypted end to end. Cloudflare sees both IP addresses and how much traffic
  passes, never the content.
- **The host needs no change.** A relay candidate is a public Cloudflare
  address, so a host behind ordinary NAT can reach it with its STUN-only
  config. The host learns the guest's relay address through the broker as
  usual.

## Rule 1 still holds: pass the ICE list yourself

PeerJS's default config includes PeerJS's own public TURN. Every `new Peer`
still passes `config.iceServers` explicitly. The only difference is which list:

- First attempt: the STUN-only list from the original spec.
- Relay attempt: the same STUN list **plus** the entries returned by
  `/api/turn`. Keep the STUN entries so a direct pair can still win.

Never hard-code a `turn:` URL or a credential in client code.

## The credentials endpoint

`main-site/api/turn.js`, one copy per Vercel project. By default it only
answers pages on the same site it is deployed on, so the custom domain, the
`.vercel.app` URL, preview deployments and `vercel dev` on localhost all work
with no setup.

To avoid setting the two Cloudflare variables in every project, add them once as
team-level shared environment variables in Vercel and link them to each project.

### Environment variables

| Name | Required | Example | Notes |
| --- | --- | --- | --- |
| `CF_TURN_KEY_ID` | Yes | (from dashboard) | The TURN key ID. Without it the function answers 503 and apps stay STUN-only. |
| `CF_TURN_API_TOKEN` | Yes | (from dashboard) | The key's API token. Shown once at creation. Same behaviour when missing. |
| `TURN_ALLOWED_ORIGINS` | No | `https://app.example,https://game.example` | Extra origins allowed **in addition to** the same site. Only needed when another project shares this endpoint instead of having its own copy. Comma separated, exact match, no trailing slash. |
| `TURN_DISABLED` | No | `1` | Off switch. Any value makes the function answer 503 and apps fall back to STUN-only. Takes effect only after a redeploy; see *Emergency stop*. |

### Code

```js
// main-site/api/turn.js
const TTL_SECONDS = 4 * 60 * 60; // longer than the longest session
const CF_URL = (id) =>
  `https://rtc.live.cloudflare.com/v1/turn/keys/${id}/credentials/generate-ice-servers`;

function extraOrigins() {
  return (process.env.TURN_ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

// Same site always; extra origins only if listed.
function checkOrigin(req) {
  const origin = req.headers.origin || "";
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  let originHost = "";
  try { originHost = new URL(origin).host; } catch {}
  if (host && originHost === host) return { ok: true, cross: false, origin };
  if (extraOrigins().includes(origin)) return { ok: true, cross: true, origin };
  return { ok: false };
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Vary", "Origin");

  const check = checkOrigin(req);
  if (!check.ok) return res.status(403).json({ error: "forbidden" });

  // CORS only for listed extra origins
  if (check.cross) {
    res.setHeader("Access-Control-Allow-Origin", check.origin);
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      res.setHeader("Access-Control-Max-Age", "86400");
      return res.status(204).end();
    }
  }
  if (req.method !== "POST") return res.status(405).json({ error: "method" });

  const { CF_TURN_KEY_ID, CF_TURN_API_TOKEN, TURN_DISABLED } = process.env;
  if (TURN_DISABLED || !CF_TURN_KEY_ID || !CF_TURN_API_TOKEN) {
    return res.status(503).json({ error: "unavailable" });
  }

  try {
    const r = await fetch(CF_URL(CF_TURN_KEY_ID), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CF_TURN_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl: TTL_SECONDS }),
    });
    if (!r.ok) return res.status(502).json({ error: "upstream" });

    const data = await r.json();
    const iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
    return res.status(200).json({ iceServers, ttl: TTL_SECONDS });
  } catch {
    return res.status(502).json({ error: "upstream" });
  }
}
```

Notes:

- **POST, not GET.** Browsers always send `Origin` on a POST, same-origin
  included, and nothing prefetches or caches a POST.
- **The origin check stops other websites, not scripts.** A script can fake the
  `Origin` header. The rate limit is what stops abuse.
- **Why not allow every origin.** Any other website could then call this
  endpoint from its visitors' browsers. Every visitor brings a new IP, so the
  per-IP rate limit would not help.
- **TTL.** A relayed session can stop working once its credentials expire,
  because the relay needs them to keep its allocation alive. Set the TTL above
  the longest session you expect. Four hours suits games; raise it for
  long-running second-screen setups.
- **Revoking.** Cloudflare can revoke a credential before it expires
  (`.../credentials/$USERNAME/revoke`). This spec does not need it; short TTLs
  and the emergency stop cover abuse.

### Vercel Firewall rate limit

In the Vercel project: **Firewall > Configure > New rule**.

- **If** Request Path equals `/api/turn`
- **Then** Rate Limit, keyed by IP, **30 requests per 60 seconds**
- Action on limit: Deny (429)

A guest makes one call per relay attempt and reuses the result in memory, so
one person rarely makes more than a couple of calls. The limit is set at 30
because mobile carriers (carrier-grade NAT), schools and offices put many users
behind one public IP, and those are the users most likely to need the relay.
30 a minute still blocks scripted hammering. Cost comes from relayed traffic,
not from calls, so the kill switch and Cloudflare's usage page are the backstop.

### Emergency stop

When usage looks wrong (abuse, or close to the 1,000 GB free allowance), in
order of speed:

1. **Delete or regenerate the TURN key** under **Realtime > TURN Server** in the
   Cloudflare dashboard. Immediate. The endpoint starts failing and apps fall
   back to STUN-only. To turn the relay back on, create a new key and update
   `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` in Vercel, then redeploy.
2. **Set `TURN_DISABLED`** in Vercel and redeploy. Slower, because env var
   changes only apply to new deployments, but keeps the existing key. Remove it
   and redeploy to turn the relay back on.

Credentials already handed out keep working until their TTL ends unless the key
is deleted.

## Client changes

Changes to `p2p.js` from the original spec. Everything not shown stays as it was.

### ICE lists and options

Replace the `ICE_SERVERS` and `PEER_OPTIONS` constants:

```js
const STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const TURN_ENDPOINT = "/api/turn"; // full URL only if sharing another project's
const TURN_FETCH_TIMEOUT_MS = 5000;
export const RELAY_TIMEOUT_MS = 20000; // allocation adds a little time

// Every new Peer goes through this.
function peerOptions(iceServers = STUN_SERVERS) {
  return { debug: 0, config: { iceServers } };
}
```

Update the two call sites: `new Peer(PEER_PREFIX + code, peerOptions())` in
`Host.start`, and the guest call shown below.

### Fetching relay servers

```js
let relayCache = null; // { iceServers, expiresAt }

function hasTurn(iceServers) {
  return iceServers.some((s) => [].concat(s.urls).some((u) => /^turns?:/.test(u)));
}

// STUN + TURN list, or null if the relay is unavailable for any reason.
export async function getRelayIceServers() {
  if (relayCache && Date.now() < relayCache.expiresAt) return relayCache.iceServers;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(TURN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const { iceServers, ttl } = await r.json();
    if (!Array.isArray(iceServers) || !hasTurn(iceServers)) return null;

    const list = [...STUN_SERVERS, ...iceServers];
    // Reuse until 10 minutes before expiry.
    relayCache = { iceServers: list, expiresAt: Date.now() + Math.max(0, ttl - 600) * 1000 };
    return list;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
```

Keep the cache in memory only. Do not put credentials in `localStorage`.

### Guest: accept an ICE list and a timeout

Change the `Guest.connect` signature and the two lines that use the options:

```js
async connect(code, metadata, { iceServers, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  const Peer = await loadPeerJs();
  this.setStatus("connecting");

  this.peer = new Peer(peerOptions(iceServers));
  this.watchBroker();

  this.timer = setTimeout(() => {
    if (this.status !== "connecting") return;
    this.hangUp();
    this.setStatus("unreachable");
  }, timeoutMs);

  // rest unchanged
}
```

### Telling whether a link is relayed

Optional, for a "via relay" badge and for testing:

```js
export async function isRelayed(link) {
  const pc = link?.peerConnection;
  if (!pc) return false;
  const stats = await pc.getStats();

  let pair = null;
  stats.forEach((s) => {
    if (s.type === "transport" && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
  });
  if (!pair) {
    stats.forEach((s) => {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s;
    });
  }
  if (!pair) return false;

  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  return local?.candidateType === "relay" || remote?.candidateType === "relay";
}
```

The host can call it on its own links too: a guest using the relay shows up as
a `relay` remote candidate.

## Guest wiring with the fallback

This replaces `join` in the original guest wiring. `leave`, the prefill and the
`visibilitychange` handler stay, with one change noted below.

```js
import {
  Guest, normaliseCode, isValidCode, CODE_LENGTH,
  getRelayIceServers, RELAY_TIMEOUT_MS,
} from "./p2p.js";

const LAST_KEY = "myapp.lastCode";
const RELAY_KEY = "myapp.relayCode"; // code that last needed the relay
const PREFETCH_AFTER_MS = 5000;

let guest = null;
let code = "";
let mode = "direct"; // "direct" | "relay"
let prefetch = null;
let prefetchTimer = null;

export async function join(input, { forceRelay = false } = {}) {
  code = normaliseCode(input);
  if (!isValidCode(code)) {
    renderStatus({ status: "error", message: `A code is ${CODE_LENGTH} characters.` });
    return;
  }
  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || sessionStorage.getItem(RELAY_KEY) === code;
  await attempt(relayFirst ? "relay" : "direct");
}

async function attempt(nextMode) {
  mode = nextMode;
  clearTimeout(prefetchTimer);
  guest?.close();
  guest = null;

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    renderStatus({ status: "connecting", relay: true });
    iceServers = await (prefetch || getRelayIceServers());
    prefetch = null;
    if (!iceServers) {
      // Relay unavailable: report as the STUN-only spec does.
      renderStatus({ status: "unreachable" });
      return;
    }
  }

  const g = new Guest();
  guest = g;
  g.addEventListener("status", ({ detail }) => {
    if (g !== guest) return; // stale attempt
    onStatus(detail);
  });
  g.addEventListener("message", ({ detail: { message } }) => {
    if (g !== guest) return;
    if (message.type === "state") applySnapshot(message);
    if (message.type === "full") renderStatus({ status: "error", message: "This session is full." });
  });

  try {
    await g.connect(code, undefined, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    try { localStorage.setItem(LAST_KEY, code); } catch {}
  } catch {
    renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
}

function onStatus(detail) {
  // Warm the relay credentials while a slow direct attempt is still running.
  if (detail.status === "connecting" && mode === "direct") {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay"); // one retry, never more
    return;
  }

  if (detail.status === "connected") {
    clearTimeout(prefetchTimer);
    try {
      mode === "relay" ? sessionStorage.setItem(RELAY_KEY, code) : sessionStorage.removeItem(RELAY_KEY);
    } catch {}
  }

  renderStatus({ ...detail, relay: mode === "relay" });
}
```

Change to `leave()`: also clear `sessionStorage.removeItem(RELAY_KEY)`.

The `visibilitychange` handler stays as `join(code)`. Because a code that needed
the relay is remembered for the tab, the reconnect goes straight to the relay
and does not spend 15 seconds failing the direct path first.

### Rules for the fallback

- **One retry only.** `unreachable` on the relay attempt is final.
- **Only `unreachable` triggers it.** `peer-unavailable`, broker errors and
  `dropped` keep their original handling. A wrong code will not reach the host
  through a relay either.
- **Never auto-retry the relay on `unreachable`**, same as the original rule.
- **Relay unavailable is not an error the user sees.** A 403, 429, 503, timeout
  or bad response all lead to the original `unreachable` message.

## Statuses

The status set is unchanged. Each status event carries one more field:

| Field | Meaning |
| --- | --- |
| `relay: true` | This attempt is using the relay. With `connecting`, show "Trying another route..." With `connected`, an optional small "via relay" badge. |

A guest that switches from the direct attempt to the relay stays in
`connecting` from the user's point of view. Do not flash `unreachable` between
the two attempts; `onStatus` swallows the first one.

## What the user sees when it fails

Replaces the first two rows of the original table. The rest stay.

| Cause | Detected as | Say |
| --- | --- | --- |
| Direct and relay both failed | `unreachable` after the relay attempt | "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen." |
| Direct failed, relay unavailable | `unreachable`, relay fetch returned nothing | Same message. |

**Mobile data advice.** With the relay, different networks usually work, so the
original warning matters less. Still never suggest switching to mobile data as
a fix: it is never more reliable than the same wifi or a hotspot.

## Optional: host-side relay

Off by default. The guest-side relay covers ordinary networks. Two cases need
the host to have TURN as well:

- The host's network blocks outbound UDP, so it cannot send to a relay address.
- Both ends sit on networks that only allow TCP 443 (some corporate networks).

To enable it, call `getRelayIceServers()` before `new Peer` in `Host.start` and
pass the result to `peerOptions()`, falling back to STUN-only when it returns
null. Trade-offs:

- The host fetches credentials on every start, so it counts against the rate
  limit.
- PeerJS applies one config to all of a peer's links, so **every** guest can
  then end up relayed on the first attempt if their direct path fails. Data use
  stays the same, since ICE still prefers direct pairs, but the "direct first"
  accounting no longer holds.
- The host's TTL must cover the whole hosting session, not one guest's.

## Security and privacy

Additions to the original section:

- **Credentials are a spending token.** Anyone holding them can relay any
  traffic until they expire. Keep the TTL as short as sessions allow, keep the
  rate limit on, and know the *Emergency stop* steps.
- **Never ship the API token to the client.** Only `iceServers` leaves the
  function.
- **Privacy policy.** When the relay is used, Cloudflare handles the encrypted
  traffic and sees both devices' IP addresses. Say so alongside the existing
  broker note.
- **The relay hides IPs between peers.** A relayed guest's peer sees a
  Cloudflare address, not the guest's own. Direct pairs still expose public IPs
  as before.

## PWA integration

- **Content Security Policy:** with the default same-site endpoint, `'self'` in
  `connect-src` already covers it. A project using another project's endpoint
  needs that origin added. STUN and TURN traffic is not covered by
  `connect-src`.
- **Service worker:** never cache `/api/turn`. Make sure the fetch handler skips
  non-GET requests, or lists the path explicitly as network-only.
- **Offline:** unchanged. The relay fetch fails fast and the original messages
  show.

## Testing the relay on purpose

The relay path only runs when the direct path fails, so force it:

- **Force relay from the console:** `join(code, { forceRelay: true })`.
- **Force relay only (debug build):** temporarily pass
  `{ iceTransportPolicy: "relay" }` in `config` for the relay attempt. Every
  candidate is then a relay, which proves the credentials work. Never ship it.
- **Check the pair:** `chrome://webrtc-internals` or `about:webrtc`. The
  direct attempt lists STUN servers only. The relay attempt lists Cloudflare
  TURN servers, and the selected pair has a `relay` candidate on at least one
  side when the direct path failed.

## Acceptance checklist

Everything in the original checklist, plus:

- [ ] The built output still contains no `turn:`, `turns:`, key ID or API token.
- [ ] `/api/turn` from the same site returns `iceServers` with at least one
      `turn:` URL; from another website it returns 403.
- [ ] With `TURN_ALLOWED_ORIGINS` unset, the custom domain, the `.vercel.app`
      URL and a preview deployment all get credentials.
- [ ] If `TURN_ALLOWED_ORIGINS` is set: a listed origin gets credentials
      cross-origin (preflight answered with 204); an unlisted one gets 403.
- [ ] Calling `/api/turn` more than the rate limit allows returns 429.
- [ ] With `TURN_DISABLED` set and redeployed, the function returns 503 and
      pairing behaves exactly like the STUN-only build.
- [ ] With the Cloudflare key deleted, the function returns 502 and pairing
      behaves exactly like the STUN-only build.
- [ ] Same wifi: connects on the first attempt, no call to `/api/turn` is made,
      selected pair is `host` or `srflx`.
- [ ] Home wifi against a phone on mobile data: connects, through the relay if
      the direct path failed, within about 35 seconds worst case; the UI shows
      "Trying another route..." and never `unreachable` in between.
- [ ] `forceRelay` connect: selected pair includes a `relay` candidate, and the
      guest receives about 20 snapshots a second.
- [ ] Relayed guest locks the phone and comes back: reconnects straight through
      the relay without a 15 second direct attempt.
- [ ] Relay endpoint blocked in devtools: after the direct attempt fails, the
      original `unreachable` message shows; nothing else breaks.
- [ ] Wrong code: `peer-unavailable` message, and no call to `/api/turn`.
- [ ] A relayed session longer than the TTL is not expected; if sessions run
      longer, raise `TTL_SECONDS`.
