// Online matches: find other players who are searching too, through this
// app's POST /api/match, then hand over to the app's own peer to peer pairing.
//
// The server keeps one queue for every uwugames app (uwugames_matchmaking in
// the shared database; see migrations/*_uwugames_matchmaking.sql). A search
// polls about every two seconds. Players are matched with others who picked
// the same match size, by skill first (a percentile from each player's own
// ranked leaderboard history, worked out on the server), widening until,
// after 30 seconds, anyone matches. The longest waiting player hosts, with
// their code and their options; everyone else joins that code.
//
// Usage:
//   const search = new MatchSearch({ clientKey, size, code, name, settings });
//   search.addEventListener("status", ({ detail }) => ...);  // searching
//   search.addEventListener("matched", ({ detail }) => ...); // { role, code, size, players, settings, matchId }
//   search.addEventListener("error", ({ detail }) => ...);   // { message }
//   search.start();  ...  search.cancel();
//
// `code` is the pairing code this device would host under if it ends up the
// host: a fresh generateCode() from the app's pairing module.

export const MATCH_ENDPOINT = "/api/match";
const POLL_MS = 2000;
const FETCH_TIMEOUT_MS = 8000;
// Polls in a row that fail before the search gives up.
const MAX_FAILURES = 4;

export const MATCH_UNAVAILABLE = "Online matches are not available right now. Hosting with a code still works.";

export class MatchSearch extends EventTarget {
  constructor({ clientKey, size = 2, code, name = "", settings = {}, endpoint = MATCH_ENDPOINT }) {
    super();
    this.clientKey = clientKey;
    this.size = size;
    this.code = code;
    this.name = name;
    this.settings = settings;
    this.endpoint = endpoint;
    this.ticket = null;
    this.timer = null;
    this.active = false;
    this.failures = 0;
    this.onPageHide = () => this.cancel();
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.ticket = null;
    this.failures = 0;
    window.addEventListener("pagehide", this.onPageHide);
    this.emit("status", { status: "searching", waitedMs: 0, searching: 0 });
    this.poll();
  }

  // Leaving the queue. Sent with keepalive so it still goes out as the page
  // closes; if it never arrives, the ticket lapses on its own in seconds.
  cancel() {
    if (!this.active) return;
    this.stop();
    if (!this.ticket) return;
    const ticket = this.ticket;
    this.ticket = null;
    fetch(this.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel", client_key: this.clientKey, ticket }),
      keepalive: true,
    }).catch(() => {});
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    window.removeEventListener("pagehide", this.onPageHide);
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  async poll() {
    if (!this.active) return;
    let reply = null;
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "poll",
          client_key: this.clientKey,
          ticket: this.ticket,
          size: this.size,
          code: this.code,
          name: this.name,
          settings: this.settings,
        }),
        signal: controller.signal,
      });
      if (res.ok) reply = await res.json();
      else if (res.status === 429) reply = { status: "slow" };
    } catch {
      // Counted below.
    } finally {
      clearTimeout(abort);
    }
    if (!this.active) return;

    if (!reply || typeof reply.status !== "string") {
      this.failures += 1;
      if (this.failures >= MAX_FAILURES) {
        this.stop();
        this.emit("error", { message: MATCH_UNAVAILABLE });
        return;
      }
    } else {
      this.failures = 0;
      if (reply.status === "expired") {
        this.ticket = null; // lapsed: search again from the start
      } else if (reply.status === "waiting") {
        this.ticket = typeof reply.ticket === "string" ? reply.ticket : null;
        this.emit("status", {
          status: "searching",
          waitedMs: Math.max(0, Number(reply.waited_ms) || 0),
          searching: Math.max(0, Math.floor(Number(reply.searching) || 0)),
        });
      } else if (reply.status === "matched") {
        this.stop();
        this.ticket = null;
        this.emit("matched", cleanMatch(reply));
        return;
      }
    }
    this.timer = setTimeout(() => this.poll(), POLL_MS);
  }
}

// The server's answer, checked before the app acts on it.
function cleanMatch(reply) {
  const players = Array.isArray(reply.players)
    ? reply.players.slice(0, 16).map((p) => ({ name: String(p?.name ?? "").slice(0, 40), host: p?.host === true }))
    : [];
  const settings = reply.settings && typeof reply.settings === "object" && !Array.isArray(reply.settings) ? reply.settings : {};
  return {
    matchId: String(reply.match_id ?? ""),
    role: reply.role === "host" ? "host" : "guest",
    code: String(reply.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12),
    size: Math.max(2, Math.min(16, Math.floor(Number(reply.size) || 2))),
    players,
    settings,
  };
}

// "0:07" from milliseconds, for "Searching… 0:07".
export function formatWait(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
