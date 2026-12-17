// Network games: one device hosts and the other joins with a six character
// code, over net.js. The host is authoritative, per docs/STUN-p2p-spec.md: the
// guest says what it wants, the host applies it and sends the whole game
// back, 20 times a second and on every change.
//
// Joining tries the direct STUN path first. If that reports unreachable, the
// guest tries once more through a Cloudflare TURN relay, per
// docs/CFTURN-p2p-spec.md. A code that needed the relay is remembered for
// the tab, so a reconnect goes straight to it.
//
// Picks are sealed, so neither device learns the other's before both have
// picked, and neither can change its own after seeing the other's. Each side
// first sends a SHA-256 hash of its game, round, pick and a random salt. Once
// both hashes are in, each opens its pick with the salt, and the other side
// checks it against the hash it already has. The host can see that the guest
// has picked, and the guest that the host has, and nothing more.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "commit", game, round, hash }        guest to host, a sealed pick
//   { type: "reveal", game, round, pick, salt }  guest to host, opening it
//   { type: "takeback", game, count }            guest to host, asking to undo
//   { type: "takeback-cancel" }                  guest to host, withdrawing that
//   { type: "takeback-answer", yes }             guest to host, on the host's request
//   { type: "hello", v, pid }                    guest to host; pid is its hidden player id
//   { type: "ping" }                             guest to host, the guest's heartbeat
//   chat, chatSlow and kicked                    see chat.js
//
// The host's snapshot carries its own hash for the round, whether the
// guest's is in, and `proof`, the host's pick opened with its salt once both
// hashes are in.

import {
  Host,
  Guest,
  generateCode,
  isValidCode,
  normaliseCode,
  CODE_LENGTH,
  PROTOCOL_VERSION,
  loadBannedPids,
  saveBannedPids,
  clearBannedPids,
  getRelayIceServers,
  RELAY_TIMEOUT_MS,
  SEAT_KEY,
  packSeat,
  unpackSeat,
} from "./net.js";
import * as game from "./game.js";
import { validPick, validBestOf, roundsFromText, tally, packRound, unpackRound, MAX_ROUNDS } from "./rules.js";
import { qrToSvg } from "./qr.js";
import { copyText, hydrateIcons, store } from "./ui.js";
import { api, clientKey } from "./api.js";
import { getSettings } from "./settings.js";
import { createHostRelay, readRelayed } from "./chat.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { chatEnabled } from "./chat-core.js";
import * as chat from "./chat.js";

// Hidden player ids this host removed (js/player-id.js). They outlast the
// restart a kick causes and a reload that hosts the same code again.
const bannedPids = new Set();

const HOST_CODE_KEY = "rpsgame.hostCode";
const LAST_CODE_KEY = "rpsgame.lastCode";
// The guest's sealed pick, so a reload mid-round can still open it.
const GUEST_PICK_KEY = "rpsgame.guestPick";
// sessionStorage: the online match this tab is in, so a reload can reopen it
// as an ordinary party. Dropped after this long, or when the party ends.
const MATCH_KEY = "rpsgame.onlineMatch";
const MATCH_KEEP_MS = 15 * 60 * 1000;
// sessionStorage: the code that last needed the relay, in this tab.
const RELAY_KEY = "rpsgame.relayCode";
// Warm the relay credentials while a slow direct attempt is still running.
const PREFETCH_AFTER_MS = 5000;
// Online matches: how long a host waits for the matched player, how long a
// guest keeps trying while the host registers, and how often.
const MATCH_HOST_WAIT_MS = 30000;
const MATCH_JOIN_WINDOW_MS = 20000;
const MATCH_JOIN_RETRY_MS = 2000;
const SNAPSHOT_MS = 50;
const TICK_MS = 250;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a background host tab only ticks once a second.
const GUEST_STALE_MS = 2000;
// How often the guest sends its commit or reveal again while the host's
// snapshots say it has not arrived.
const RESEND_MS = 600;
const KICKED_TEXT = "The host removed you from the game.";
const HOST_LEFT_TEXT = "The host left the game.";
// Guest: how long to keep rejoining a host that went away mid-game, the wait
// before each try (the last repeats), and how long a silent host is believed.
const REJOIN_MS = 120000;
const REJOIN_DELAYS_MS = [1500, 3000, 5000];
const HOST_STALE_MS = 6000;
const HASH = /^[0-9a-f]{64}$/;
const SALT = /^[0-9a-f]{16}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
let plan = null; // host: { bestOf, practice }
let netGame = 0;
let startingGame = false;
let retriedTaken = false;
let lastHeard = 0;
let lastState = 0;
let reconnects = 0;
let wakeLock = null;

// Chat, host side: one relay per hosted session.
let relay = null;

// Online match: the search under way, the match being played into, and the
// timers that go with them. onlineMatch is { role, code, players, settings,
// joinUntil }; null for hosting and joining by code.
let search = null;
let searchTimer = null;
let searchPlan = null;
let onlineMatch = null;
// Host after a reload: { code, until } while this party is a reopened online
// match. It hosts under the match's code, leaves the personal host code
// alone, and retries while the broker still holds the old registration.
let resumedHost = null;
let resumeTimer = null;
let hostWaitTimer = null;
let joinRetryTimer = null;
// Guest: while the host is gone mid-game, the time to stop trying, the next
// delay, and its timer. rejoinUntil is 0 when not rejoining.
let rejoinUntil = 0;
let rejoinStep = 0;
let rejoinTimer = null;
let connectedSince = 0;
let seatFull = false; // the host said the game is full: no more automatic tries

// Guest: which route this attempt takes, and relay credentials fetched
// early while the direct attempt was still trying.
let mode = "direct"; // "direct" | "relay"
let attemptNo = 0;
let fetchingRelay = false;
let prefetch = null;
let prefetchTimer = null;

// Host: this round's two seals. mine is { pick, salt, hash }, theirs the
// guest's hash. proof is the host's pick opened, kept until the next one.
let hr = { game: 0, round: 0, mine: null, theirs: null };
let proof = null;

// Guest: this round's own pick, { game, round, pick, salt, hash, sentAt,
// revealedAt }, the host's hash last seen per round, and whether the host
// has been caught opening a pick it did not seal.
let gp = null;
const hostHashes = new Map();
const checked = new Set();
let cheated = false;

/* ---- sealing ---- */

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomSalt() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
}

const sealText = (gameNo, round, pick, salt) => `${gameNo}:${round}:${pick}:${salt}`;

/* ---- the adapter game.js calls ---- */

const adapter = {
  connected() {
    if (role === "host") return Boolean(host && host.links.size > 0);
    if (role === "guest") return guest?.status === "connected" && Date.now() - lastState < GUEST_STALE_MS * 3;
    return false;
  },
  cheated() {
    return role === "guest" && cheated;
  },
  changed() {
    if (role === "host") broadcast();
    renderBar();
  },
  host(next) {
    endOnline();
    startHosting(next);
  },
  pick(p) {
    if (role === "host") hostPick(p);
    else if (role === "guest") guestPick(p);
  },
  requestTakeback() {
    const g = game.current();
    if (!g || !g.rounds.length) return;
    if (role === "host") {
      game.setTakeback({ by: 0 });
      broadcast();
    } else {
      guest?.send({ type: "takeback", game: g.netGame, count: g.rounds.length });
    }
  },
  answerTakeback(yes) {
    const g = game.current();
    const pending = g?.takeback;
    if (!pending) return;
    const mine = pending.by === g.mySide;
    if (role === "host") {
      if (!mine && yes) acceptTakeback();
      else game.setTakeback(null);
      broadcast();
    } else {
      guest?.send(mine ? { type: "takeback-cancel" } : { type: "takeback-answer", yes: Boolean(yes) });
    }
  },
  leave() {
    if (role === "host") stopHosting();
    else leaveGuest();
  },
  nextGame() {
    if (role === "host" && plan) startNetworkGame();
  },
};

/* ---- chat ---- */

// Names come from this device's own knowledge, never from a message.
function seatName(seat) {
  if (seat === 0) {
    if (role === "host") return getSettings().name || "Host";
    return onlineMatch?.players.find((p) => p.host)?.name || "Host";
  }
  return onlineMatch?.players.find((p) => !p.host)?.name || "Guest";
}

function mySeat() {
  return role === "host" ? 0 : 1;
}

// The host's path for its own text and for a guest's: clean, rate limit,
// then show it here and send it to every guest, the sender included.
function relayChat(senderId, seat, raw) {
  if (role !== "host" || !host) return;
  relay ??= createHostRelay({ nameOf: seatName });
  const out = relay.handle(senderId, seat, raw);
  if (out.slow) {
    if (seat === 0) chat.slowDown();
    else host.send({ type: "chatSlow" }, senderId);
  } else if (out.msg) {
    host.send(out.msg);
    chat.addMessage(out.msg);
  }
}

function guestId() {
  return [...(host?.links.keys() ?? [])][0] ?? null;
}

function kickGuest() {
  const id = guestId();
  if (role !== "host" || !host || !id) return;
  host.kick(id);
  saveBannedPids(bannedPids);
  // As when a guest leaves: this game and its code are spent.
  spendCode();
  game.endGame();
  chat.reset();
  startHosting(plan, true);
  setNetStatus("You removed your opponent. Share the new code to play again.");
}

function onKicked() {
  leaveGuest();
  endOnline();
  store.remove(GUEST_PICK_KEY);
  game.endGame();
  chat.reset();
  $("playNote").textContent = KICKED_TEXT;
}

const chatAdapter = {
  connected: () => (role === "host" || role === "guest") && adapter.connected(),
  mySeat,
  peers() {
    const seat = mySeat() ^ 1;
    return [{ seat, name: seatName(seat), kickable: role === "host" }];
  },
  sendText(text) {
    if (role === "host") relayChat("host", 0, text);
    else if (role === "guest" && guest?.status === "connected") guest.send({ type: "chat", text });
  },
  kick: () => kickGuest(),
};

/* ---- hosting ---- */

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function joinLink(c) {
  return `${location.origin}/?join=${c}`;
}

// `keepBans` is for the restart after a kick or a leave: a new code, the same
// session, so the bans stay. Any other new code starts clean.
async function startHosting(next, keepBans = false) {
  closeAll();
  relay = null;
  chat.reset();
  role = "host";
  plan = { bestOf: next.bestOf, practice: next.practice };
  netGame = 0;
  const online = onlineMatch?.role === "host";
  const reusedCode = !online && !resumedHost && readStored(HOST_CODE_KEY) !== null;
  // An online match hosts under the code the queue gave out, and leaves the
  // player's own host code alone. So does one reopened after a reload.
  if (online) code = onlineMatch.code;
  else if (resumedHost) code = resumedHost.code;
  else {
    code = readStored(HOST_CODE_KEY) ?? generateCode();
    store.set(HOST_CODE_KEY, code);
  }
  if (resumedHost || (!online && reusedCode)) loadBannedPids(bannedPids);
  else if (!keepBans) clearBannedPids(bannedPids);

  game.showPanel("net");
  resetNetPanel();
  $("hostView").classList.toggle("hidden", online);
  $("hostCode").textContent = code;
  $("hostQr").innerHTML = online ? "" : qrToSvg(joinLink(code));
  $("hostRules").textContent = `Best of ${plan.bestOf}, ${plan.practice ? "practice" : "for the leaderboard"}.`;
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", online);
  if (resumedHost) {
    $("matchNote").textContent = `Reopened your game: players can rejoin with code ${code}.`;
  }
  if (online) {
    showMatchFound();
    hostWaitTimer = setTimeout(onHostWaitOver, MATCH_HOST_WAIT_MS);
  }
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : "Setting up the code.");

  if (!resumedHost) writeSeat(null);
  const seat = resumedHost ? unpackSeat(readSeat(), code) : null;
  const mine = new Host({ maxGuests: 1, bannedPids, ...seat });
  host = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && resumedHost && Date.now() < resumedHost.until) {
      // The broker has not let go of the old registration yet.
      setNetStatus("Waiting for the code to be free.");
      clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => {
        if (host === mine && resumedHost) startHosting(plan);
      }, MATCH_JOIN_RETRY_MS);
      return;
    }
    if (detail.taken && !retriedTaken && !onlineMatch) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    onHostStatus(detail);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });
  mine.addEventListener("leave", () => {
    if (host === mine) game.refresh();
  });

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    host = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
  }
}

function onHostStatus({ status, message }) {
  if (status === "error") {
    if (game.current()?.mode === "network") renderBar(message);
    else {
      setNetStatus(message, true);
      if (onlineMatch) $("matchAgainBtn").classList.remove("hidden");
    }
    return;
  }
  if (status === "waiting" && !game.current()) setNetStatus("Waiting for the other device to join.");
  if (status === "connected") acquireWakeLock();
  renderBar();
  game.refresh();
}

function restartWithFreshCode() {
  if (onlineMatch) return;
  if (resumedHost) {
    resumedHost = null;
    clearMatch();
  }
  store.remove(HOST_CODE_KEY);
  startHosting(plan);
}

function stopHosting() {
  clearBannedPids(bannedPids); // leaving on purpose ends the bans
  clearTimeout(hostWaitTimer);
  clearTimeout(resumeTimer);
  resumedHost = null;
  clearMatch();
  writeSeat(null);
  relay = null;
  chat.reset();
  host?.farewell({ type: "bye" });
  host?.close();
  host = null;
  role = null;
  releaseWakeLock();
}

// A game starts once the guest has said hello, and the next one when the
// host asks for it.
async function startNetworkGame() {
  if (startingGame) return;
  startingGame = true;
  try {
    const next = netGame + 1;
    const g = await game.launch({ mode: "network", role: "host", bestOf: plan.bestOf, practice: plan.practice, netGame: next });
    if (g) {
      netGame = next;
      host?.lockSeat();
    }
    proof = null;
    syncHostRound();
  } finally {
    startingGame = false;
  }
  broadcast();
}

// The seals belong to one round of one game; a new round, a takeback or a
// new game starts them afresh.
function syncHostRound() {
  const g = game.current();
  if (!g || g.mode !== "network") return;
  if (hr.game !== g.netGame || hr.round !== g.rounds.length) {
    hr = { game: g.netGame, round: g.rounds.length, mine: null, theirs: null };
  }
  game.setLive({ myPick: hr.mine?.pick ?? null, oppPicked: Boolean(hr.theirs) });
}

async function hostPick(p) {
  const g = game.current();
  syncHostRound();
  if (!g || !validPick(p) || hr.mine || game.isOver() || g.takeback) return;
  // Set before the hash is ready, so a second tap cannot pick twice.
  const mine = { pick: p, salt: randomSalt(), hash: null };
  const seal = hr;
  seal.mine = mine;
  game.setLive({ myPick: p, oppPicked: Boolean(seal.theirs) });
  mine.hash = await sha256(sealText(seal.game, seal.round, p, mine.salt));
  if (hr !== seal) return;
  openIfReady();
  broadcast();
}

// Both sealed: the host opens its pick to the guest.
function openIfReady() {
  if (hr.mine?.hash && hr.theirs) proof = { game: hr.game, round: hr.round, pick: hr.mine.pick, salt: hr.mine.salt };
}

async function onReveal(message) {
  const seal = hr;
  if (!seal.theirs || !seal.mine?.hash || message.game !== seal.game || message.round !== seal.round) return;
  if (!validPick(message.pick) || typeof message.salt !== "string" || !SALT.test(message.salt)) return;
  const hash = await sha256(sealText(seal.game, seal.round, message.pick, message.salt));
  // A pick that does not match its seal is ignored; the round waits.
  if (hr !== seal || hash !== seal.theirs) return;
  game.commitRound(packRound(seal.mine.pick, message.pick));
  syncHostRound();
  broadcast();
}

function acceptTakeback() {
  game.takeBack();
  proof = null;
  syncHostRound();
}

function broadcast() {
  const g = game.current();
  if (role !== "host" || !host || !g || g.mode !== "network" || !g.netGame) return;
  const current = hr.game === g.netGame && hr.round === g.rounds.length;
  host.send({
    ...game.snapshot(),
    hostHash: current ? hr.mine?.hash ?? null : null,
    guestCommitted: current && Boolean(hr.theirs),
    proof,
  });
}

function onHostMessage(message, from) {
  lastHeard = Date.now();
  const g = game.current();
  const live = g && g.mode === "network" && g.netGame === netGame && !game.isOver();

  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old", v: PROTOCOL_VERSION }, from);
        return;
      }
      clearTimeout(hostWaitTimer);
      if (!g || g.mode !== "network") startNetworkGame();
      else broadcast();
      renderBar();
      return;
    case "commit":
      syncHostRound();
      if (!live || message.game !== hr.game || message.round !== hr.round) break;
      if (typeof message.hash !== "string" || !HASH.test(message.hash)) break;
      // A fresh seal replaces an old one only while the host's pick is still
      // closed, which is the guest reloading mid-round. Once the host has
      // opened its pick, the guest's seal stands.
      if (hr.theirs && hr.mine?.hash) break;
      hr.theirs = message.hash;
      game.setLive({ myPick: hr.mine?.pick ?? null, oppPicked: true });
      openIfReady();
      break;
    case "reveal":
      if (live) onReveal(message);
      return;
    case "takeback":
      // Only games that are not scored have undo; a scored game has a gameId.
      if (g?.mode === "network" && !g.takeback && !g.gameId && g.rounds.length > 0 && message.count === g.rounds.length) {
        game.setTakeback({ by: 1 });
      }
      break;
    case "takeback-cancel":
      if (g?.takeback?.by === 1) game.setTakeback(null);
      break;
    case "takeback-answer":
      if (g?.takeback?.by === 0) {
        if (message.yes === true) acceptTakeback();
        else game.setTakeback(null);
      }
      break;
    case "chat":
      if (typeof message.text === "string") relayChat(from, 1, message.text);
      return;
    case "bye":
      // Leaving on purpose: this code is spent, and the game with it.
      spendCode();
      game.endGame();
      startHosting(plan, true);
      setNetStatus("Your opponent left. Share the new code to play again.");
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
  broadcast();
}

/* ---- joining ---- */

export async function join(input, { forceRelay = false, rejoin = false } = {}) {
  const c = normaliseCode(input);
  if (!rejoin) {
    stopRejoin();
    seatFull = false;
  }
  // Joining another code by hand leaves the online match behind.
  if (onlineMatch && onlineMatch.code !== c) endOnline();
  if (!onlineMatch) cancelSearch();
  if (!isValidCode(c)) {
    setNetStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  // A reconnect to the same code keeps what this page knows about the host,
  // including having caught it changing a pick.
  if (role !== "guest" || code !== c) {
    reconnects = 0;
    hostHashes.clear();
    checked.clear();
    cheated = false;
    chat.reset();
  }
  closeAll();
  role = "guest";
  code = c;
  lastState = 0;
  restoreGuestPick();

  if (!game.current() || game.current().mode !== "network") {
    game.showPanel("net");
    resetNetPanel();
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    if (onlineMatch) showMatchFound();
  }
  $("netRetryBtn").classList.add("hidden");
  $("matchAgainBtn").classList.add("hidden");
  setNetStatus(navigator.onLine === false ? "Network games need a connection to pair." : `Connecting to ${c}.`);

  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || readRelayCode() === c;
  await attempt(relayFirst ? "relay" : "direct");
}

function readRelayCode() {
  try {
    return sessionStorage.getItem(RELAY_KEY);
  } catch {
    return null;
  }
}

function rememberRelay(used) {
  try {
    if (used) sessionStorage.setItem(RELAY_KEY, code);
    else sessionStorage.removeItem(RELAY_KEY);
  } catch {
    // Storage blocked: a reconnect just tries the direct path first.
  }
}

// One connection attempt to `code`, direct (STUN only) or through the relay.
async function attempt(nextMode) {
  const n = ++attemptNo;
  const c = code;
  mode = nextMode;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined means STUN only
  if (mode === "relay") {
    if (!game.current() || game.current().mode !== "network") setNetStatus("Trying another route...");
    fetchingRelay = true;
    renderBar();
    try {
      iceServers = await (prefetch || getRelayIceServers());
    } finally {
      if (n === attemptNo) fetchingRelay = false;
    }
    prefetch = null;
    if (n !== attemptNo || role !== "guest" || code !== c) return;
    if (!iceServers) {
      // Relay unavailable: report it as the STUN-only build does.
      onGuestStatus({ status: "unreachable" });
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus(detail);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(c, undefined, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, c);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    $("netRetryBtn").classList.remove("hidden");
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function onGuestStatus({ status, message, type }) {
  const inGame = game.current()?.mode === "network";

  if (status === "connecting" && mode === "direct") {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (role === "guest" && mode === "direct" && guest?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  }

  // The direct path could not open: one retry through the relay, never
  // more. Swallowed here, so the person never sees unreachable in between.
  if (status === "unreachable" && mode === "direct" && role === "guest") {
    attempt("relay");
    return;
  }

  if (status === "connected") {
    clearTimeout(prefetchTimer);
    stopRejoin();
    connectedSince = Date.now();
    rememberRelay(mode === "relay");
    reconnects = 0;
    acquireWakeLock();
    if (!inGame) setNetStatus(mode === "relay" ? "Connected via relay. Waiting for the host's game." : "Connected. Waiting for the host's game.");
  } else if (seatFull) {
    return;
  } else if (status === "dropped" && inGame) {
    hostGone();
    return;
  } else if (rejoinUntil && (status === "error" || status === "unreachable")) {
    // Not back on the broker yet (peer-unavailable) or not reachable: keep trying.
    scheduleRejoin();
    return;
  } else if (status === "dropped") {
    // Probably coming back: try again quietly a few times.
    if (reconnects < 3) {
      reconnects++;
      setTimeout(() => role === "guest" && guest?.status === "dropped" && join(code), 1500);
    } else if (!inGame) {
      setNetStatus("The connection dropped.", true);
      $("netRetryBtn").classList.remove("hidden");
    }
  } else if (status === "error" && type === "peer-unavailable" && onlineMatch?.role === "guest" && Date.now() < onlineMatch.joinUntil) {
    // The matched host may not have reached the broker yet.
    setNetStatus("Waiting for the host to be ready.");
    clearTimeout(joinRetryTimer);
    const c = code;
    joinRetryTimer = setTimeout(() => {
      if (role === "guest" && code === c && onlineMatch) join(c);
    }, MATCH_JOIN_RETRY_MS);
    return;
  } else if (status === "unreachable" || status === "error") {
    if (onlineMatch) {
      $("matchAgainBtn").classList.remove("hidden");
      clearMatch();
    }
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (inGame) {
      renderBar(text);
    } else {
      setNetStatus(text, true);
      $("netRetryBtn").classList.remove("hidden");
    }
  }
  renderBar();
  game.refresh();
}

// The host went away or stopped answering: hang up the dead link and keep
// trying the same code, for a while, while a game is on.
function hostGone() {
  if (role !== "guest" || seatFull || game.current()?.mode !== "network") return;
  if (!rejoinUntil) {
    rejoinUntil = Date.now() + REJOIN_MS;
    rejoinStep = 0;
  }
  attemptNo++;
  const old = guest;
  guest = null;
  old?.close();
  scheduleRejoin();
}

function scheduleRejoin() {
  clearTimeout(rejoinTimer);
  if (!rejoinUntil) return;
  if (Date.now() >= rejoinUntil) {
    giveUpRejoin();
    return;
  }
  const delay = REJOIN_DELAYS_MS[Math.min(rejoinStep++, REJOIN_DELAYS_MS.length - 1)];
  const c = code;
  rejoinTimer = setTimeout(() => {
    if (role === "guest" && code === c && rejoinUntil) join(c, { rejoin: true });
  }, delay);
  renderBar();
  game.refresh();
}

function stopRejoin() {
  rejoinUntil = 0;
  rejoinStep = 0;
  clearTimeout(rejoinTimer);
}

// Out of time: leave the board for the net panel, with its retry button.
function giveUpRejoin() {
  stopRejoin();
  attemptNo++;
  const old = guest;
  guest = null;
  old?.close();
  game.endGame();
  game.showPanel("net");
  resetNetPanel();
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  setNetStatus("Host disconnected. Could not reconnect.", true);
  $("netRetryBtn").classList.remove("hidden");
}

// The host said the game is full: this device is not the seated guest.
function onSeatFull() {
  seatFull = true;
  stopRejoin();
  attemptNo++;
  const old = guest;
  guest = null;
  old?.close();
  setNetStatus("This game is full.", true);
  $("netRetryBtn").classList.remove("hidden");
  renderBar();
}

// The host chose to leave: nothing to wait for.
function onHostLeft() {
  leaveGuest();
  endOnline();
  store.remove(GUEST_PICK_KEY);
  game.endGame();
  chat.reset();
  $("playNote").textContent = HOST_LEFT_TEXT;
}

function validSnapshot(s) {
  const rounds = typeof s.rounds === "string" ? roundsFromText(s.rounds) : null;
  const p = s.proof;
  return (
    Number.isInteger(s.game) &&
    s.game > 0 &&
    validBestOf(s.bestOf) &&
    rounds !== null &&
    tally(rounds, s.bestOf) !== null &&
    typeof s.practice === "boolean" &&
    typeof s.scored === "boolean" &&
    (s.gameId === null || (typeof s.gameId === "string" && UUID.test(s.gameId))) &&
    (s.takeback === null || (typeof s.takeback === "object" && (s.takeback.by === 0 || s.takeback.by === 1))) &&
    (s.hostHash === null || (typeof s.hostHash === "string" && HASH.test(s.hostHash))) &&
    typeof s.guestCommitted === "boolean" &&
    (p === null ||
      (typeof p === "object" &&
        Number.isInteger(p.game) &&
        Number.isInteger(p.round) &&
        p.round >= 0 &&
        p.round < MAX_ROUNDS &&
        validPick(p.pick) &&
        typeof p.salt === "string" &&
        SALT.test(p.salt)))
  );
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state":
      if (!validSnapshot(message)) return;
      lastState = Date.now();
      // Rebuilt field by field, so nothing unexpected rides along.
      game.loadSnapshot({
        game: message.game,
        bestOf: message.bestOf,
        practice: message.practice,
        scored: message.scored,
        gameId: message.gameId,
        rounds: message.rounds,
        takeback: message.takeback && { by: message.takeback.by },
      });
      onGuestState(message);
      renderBar();
      return;
    case "chat": {
      const m = chatEnabled() ? readRelayed(message) : null;
      if (m) chat.addMessage(m);
      return;
    }
    case "chatSlow":
      chat.slowDown();
      return;
    case "kicked":
      onKicked();
      return;
    case "full":
      onSeatFull();
      return;
    case "host-reload":
      // The host's page is unloading; it reopens the same code.
      hostGone();
      return;
    case "bye":
      onHostLeft();
      return;
    case "old":
      setNetStatus("The host's device is on a different version. Reload both and try again.", true);
      return;
    default:
      return;
  }
}

// Everything the guest does with a snapshot beyond showing it: noting the
// host's seal, checking its opened pick, and sending its own seal or its
// opening again until the host has it.
function onGuestState(snap) {
  const g = game.current();
  if (!g) return;
  const round = g.rounds.length;

  if (gp && (gp.game !== snap.game || gp.round !== round)) setGuestPick(null);
  if (snap.hostHash) hostHashes.set(`${snap.game}:${round}`, snap.hostHash);
  checkProof(snap);

  if (gp?.hash && !cheated && !game.isOver()) {
    const now = Date.now();
    if (!snap.guestCommitted && now - gp.sentAt > RESEND_MS) {
      gp.sentAt = now;
      guest?.send({ type: "commit", game: gp.game, round: gp.round, hash: gp.hash });
    } else if (snap.guestCommitted && snap.hostHash && now - gp.revealedAt > RESEND_MS) {
      // The host's seal is on record here before this opens, so the host
      // cannot change its pick to beat it.
      gp.revealedAt = now;
      guest?.send({ type: "reveal", game: gp.game, round: gp.round, pick: gp.pick, salt: gp.salt });
    }
  }
  game.setLive({ myPick: gp?.pick ?? null, oppPicked: Boolean(snap.hostHash) });
}

// The host's opened pick must match the seal it showed, and a round played
// with it must use it.
async function checkProof(snap) {
  const p = snap.proof;
  if (!p || cheated) return;
  const g = game.current();
  if (p.game === snap.game && g && p.round < g.rounds.length && unpackRound(g.rounds[p.round])[0] !== p.pick) {
    flagCheat();
    return;
  }
  const key = `${p.game}:${p.round}:${p.salt}`;
  const seen = hostHashes.get(`${p.game}:${p.round}`);
  // A seal this page never saw, after a reload, cannot be checked.
  if (!seen || checked.has(key)) return;
  checked.add(key);
  if ((await sha256(sealText(p.game, p.round, p.pick, p.salt))) !== seen) flagCheat();
}

function flagCheat() {
  cheated = true;
  game.refresh();
  renderBar();
}

async function guestPick(p) {
  const g = game.current();
  if (!g || !validPick(p) || gp || cheated || game.isOver() || g.takeback) return;
  const entry = { game: g.netGame, round: g.rounds.length, pick: p, salt: randomSalt(), hash: null, sentAt: 0, revealedAt: 0 };
  setGuestPick(entry);
  game.setLive({ myPick: p, oppPicked: g.oppPicked });
  entry.hash = await sha256(sealText(entry.game, entry.round, p, entry.salt));
  if (gp !== entry) return;
  store.set(GUEST_PICK_KEY, { code, ...entry });
  entry.sentAt = Date.now();
  guest?.send({ type: "commit", game: entry.game, round: entry.round, hash: entry.hash });
}

function setGuestPick(entry) {
  gp = entry;
  if (!entry) store.remove(GUEST_PICK_KEY);
}

// After a reload mid-round, the seal the host holds can still be opened.
function restoreGuestPick() {
  const saved = store.getJSON(GUEST_PICK_KEY);
  gp = null;
  if (
    saved &&
    saved.code === code &&
    Number.isInteger(saved.game) &&
    Number.isInteger(saved.round) &&
    validPick(saved.pick) &&
    SALT.test(saved.salt ?? "") &&
    HASH.test(saved.hash ?? "")
  ) {
    gp = { game: saved.game, round: saved.round, pick: saved.pick, salt: saved.salt, hash: saved.hash, sentAt: 0, revealedAt: 0 };
  }
}

function leaveGuest() {
  stopRejoin();
  guest?.leave();
  guest = null;
  role = null;
  clearMatch();
  chat.reset();
  setGuestPick(null);
  cheated = false;
  store.remove(LAST_CODE_KEY);
  rememberRelay(false);
  releaseWakeLock();
}

/* ---- online matches ---- */

function saveMatch(m, next) {
  try {
    sessionStorage.setItem(
      MATCH_KEY,
      JSON.stringify({
        role: m.role,
        code: m.code,
        size: 2,
        players: m.players,
        settings: m.settings,
        plan: m.role === "host" && next ? { bestOf: next.bestOf, practice: next.practice } : null,
        t: Date.now(),
      })
    );
  } catch {
    // Storage blocked: a reload simply does not reopen the match.
  }
}

function clearMatch() {
  try {
    sessionStorage.removeItem(MATCH_KEY);
  } catch {
    // As above.
  }
}

// The stored match if it is well formed and fresh, otherwise nothing.
export function readMatch(now = Date.now(), raw = null) {
  let saved = null;
  try {
    saved = JSON.parse(raw ?? sessionStorage.getItem(MATCH_KEY) ?? "null");
  } catch {
    return null;
  }
  if (!saved || typeof saved !== "object") return null;
  if (saved.role !== "host" && saved.role !== "guest") return null;
  if (!isValidCode(saved.code) || normaliseCode(saved.code) !== saved.code) return null;
  if (!Number.isFinite(saved.t) || saved.t > now || now - saved.t > MATCH_KEEP_MS) return null;
  let plan = null;
  if (saved.role === "host") {
    if (!saved.plan || !validBestOf(saved.plan.bestOf)) return null;
    plan = { bestOf: saved.plan.bestOf, practice: saved.plan.practice === true };
  }
  const players = Array.isArray(saved.players)
    ? saved.players
        .slice(0, 2)
        .map((p) => ({ name: typeof p?.name === "string" ? p.name.slice(0, 30) : "", host: p?.host === true }))
    : [];
  const settings = saved.settings && typeof saved.settings === "object" ? saved.settings : {};
  return { role: saved.role, code: saved.code, players, settings, plan, t: saved.t };
}

// After a reload: host again under the same code, or rejoin it. Never a new
// search. Either way it is an ordinary party from here.
function resumeOnlineMatch() {
  const m = readMatch();
  if (!m) {
    clearMatch();
    return false;
  }
  if (m.role === "host") {
    resumedHost = { code: m.code, until: Date.now() + MATCH_JOIN_WINDOW_MS };
    saveMatch(m, m.plan);
    startHosting(m.plan);
  } else {
    saveMatch(m);
    onlineMatch = { role: "guest", code: m.code, players: m.players, settings: m.settings, joinUntil: Date.now() + MATCH_JOIN_WINDOW_MS };
    join(m.code);
  }
  return true;
}

// So a reload hosts this code again, like a reopened online match.
function keepPartyForReload() {
  const m = onlineMatch ?? readMatch() ?? { players: [], settings: {} };
  saveMatch({ ...m, role: "host", code }, plan);
  writeSeat(packSeat(code, host?.seatPid, host?.seatLocked));
}

function readSeat() {
  try {
    return sessionStorage.getItem(SEAT_KEY);
  } catch {
    return null;
  }
}

function writeSeat(raw) {
  try {
    if (raw) sessionStorage.setItem(SEAT_KEY, raw);
    else sessionStorage.removeItem(SEAT_KEY);
  } catch {
    // Storage blocked: the seat is first come first served after a reload.
  }
}

// This party's code is spent (the opponent left or was removed).
function spendCode() {
  if (onlineMatch) endOnline();
  else if (resumedHost) {
    resumedHost = null;
    clearMatch();
  } else store.remove(HOST_CODE_KEY);
}

function resetNetPanel() {
  $("netTitle").textContent = onlineMatch ? "Online match" : "Network game";
  $("matchFound").classList.add("hidden");
  $("matchNote").textContent = "";
  $("matchAgainBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
}

function optionText(settings) {
  const out = [];
  if (Number.isFinite(settings?.best_of)) out.push(`Best of ${settings.best_of}`);
  if (typeof settings?.scoring === "string") out.push(settings.scoring);
  return out.join(", ");
}

// "Match found": the players, host first, and the host's options.
function showMatchFound() {
  $("matchFound").classList.remove("hidden");
  const list = $("matchPlayers");
  list.replaceChildren();
  onlineMatch.players.forEach((p, i) => {
    const li = document.createElement("li");
    li.textContent = p.name || "Player";
    if (p.host) {
      const tag = document.createElement("span");
      tag.className = "host-tag";
      tag.textContent = " (host)";
      li.append(tag);
    }
    list.append(li);
  });
  const text = optionText(onlineMatch.settings);
  $("matchSettings").textContent = text ? `Host's options: ${text}.` : "";
}

function cancelSearch() {
  clearInterval(searchTimer);
  searchTimer = null;
  search?.cancel();
  search = null;
}

function endOnline() {
  cancelSearch();
  clearTimeout(hostWaitTimer);
  clearTimeout(joinRetryTimer);
  clearTimeout(resumeTimer);
  onlineMatch = null;
  resumedHost = null;
  clearMatch();
}

function startSearch(next) {
  endOnline();
  if (role === "host") stopHosting();
  else if (role === "guest") leaveGuest();
  searchPlan = next;
  const started = Date.now();
  let others = 0;
  const mine = new MatchSearch({
    clientKey: clientKey(),
    size: 2,
    code: generateCode(),
    name: getSettings().name ?? "",
    settings: { best_of: next.bestOf, scoring: next.practice ? "Practice" : "Leaderboard" },
  });
  search = mine;

  game.showPanel("net");
  resetNetPanel();
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netTitle").textContent = "Find a match";

  const render = () => {
    setNetStatus(`Searching for players… ${formatWait(Date.now() - started)}`);
    $("matchNote").textContent = others === 1 ? "1 other is searching." : `${others} others are searching.`;
  };
  render();
  searchTimer = setInterval(render, 1000);

  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    others = detail.searching;
    render();
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    cancelSearch();
    onMatched(detail);
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    cancelSearch();
    $("matchNote").textContent = "";
    setNetStatus(detail.message, true);
    $("matchAgainBtn").classList.remove("hidden");
  });
  mine.start();
}

function onMatched(d) {
  onlineMatch = { role: d.role, code: d.code, players: d.players, settings: d.settings, joinUntil: Date.now() + MATCH_JOIN_WINDOW_MS };
  if (!isValidCode(d.code)) {
    setNetStatus("The match came back with a bad code.", true);
    $("matchAgainBtn").classList.remove("hidden");
    return;
  }
  saveMatch(onlineMatch, searchPlan);
  if (d.role === "host") startHosting(searchPlan);
  else join(d.code);
}

// Nobody came: stop hosting and offer another search.
function onHostWaitOver() {
  if (!onlineMatch || role !== "host" || host?.links.size) return;
  stopHosting();
  closeAll();
  setNetStatus("Nobody joined the match.", true);
  $("matchAgainBtn").classList.remove("hidden");
}

/* ---- both ---- */

function closeAll() {
  attemptNo++;
  clearTimeout(hostWaitTimer);
  clearTimeout(joinRetryTimer);
  fetchingRelay = false;
  clearTimeout(prefetchTimer);
  host?.farewell({ type: "bye" });
  host?.close();
  host = null;
  const old = guest;
  guest = null;
  old?.close();
  hr = { game: 0, round: 0, mine: null, theirs: null };
  proof = null;
  gp = null;
}

function setNetStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the hands in a network game.
function renderBar(problem) {
  const g = game.current();
  const bar = $("netBar");
  if (!g || g.mode !== "network") {
    bar.classList.add("hidden");
    chat.refresh();
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host") {
    if (host?.links.size) {
      tone = "ok";
      text = "Connected";
    } else {
      tone = "warn";
      text = `Opponent disconnected. They can rejoin with ${code}.`;
    }
  } else if (role === "guest") {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (cheated) {
      tone = "error";
      text = "The host's pick did not match its seal.";
    } else if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = mode === "relay" ? "Connected to the host, via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (rejoinUntil) {
      tone = "warn";
      text = "Host disconnected. Reconnecting.";
    } else if (mode === "relay" && (guest ? guest.status === "connecting" : fetchingRelay)) {
      text = "Trying another route...";
    } else if (guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected.";
    }
  } else {
    tone = "error";
    text = "Not connected.";
  }
  if (problem) {
    tone = "error";
    text = problem;
  }
  if (bar.dataset.tone !== tone) bar.dataset.tone = tone;
  if ($("netBarText").textContent !== text) $("netBarText").textContent = text;
  bar.classList.remove("hidden");
  $("kickBtn").classList.toggle("hidden", !(role === "host" && host?.links.size));
  chat.refresh();
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

let wasConnected = false;

function tick() {
  if (role === "host" && host) {
    // A guest silent this long has probably gone; its seat reopens.
    if (host.links.size && Date.now() - lastHeard > HOST_SILENCE_MS) {
      host.dropAll();
      game.refresh();
    }
  }
  if (role === "guest") {
    // A link that looks open but the host stopped sending: treat it as gone.
    if (guest?.status === "connected" && Date.now() - Math.max(lastState, connectedSince) > HOST_STALE_MS) hostGone();
    renderBar();
    // The pick buttons follow the connection going stale and coming back.
    const now = adapter.connected();
    if (now !== wasConnected) {
      wasConnected = now;
      game.refresh();
    }
  }
}

export function initMultiplayer({ joinCode } = {}) {
  game.setNet(adapter);

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("joinInput").value);
  });
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role === "host") restartWithFreshCode();
  });
  $("netRetryBtn").addEventListener("click", () => {
    if (role === "guest" || code) join(code);
  });
  $("matchBtn").addEventListener("click", () => {
    const next = game.hostPlan();
    if (next) startSearch(next);
  });
  $("matchAgainBtn").addEventListener("click", () => {
    const next = searchPlan;
    if (next) startSearch(next);
  });
  $("kickBtn").addEventListener("click", () => chat.requestKick(seatName(1)));
  chat.initChat(chatAdapter);
  $("netCancelBtn").addEventListener("click", () => {
    endOnline();
    if (role === "host") stopHosting();
    else leaveGuest();
    game.endGame();
  });

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && broadcast(), SNAPSHOT_MS);
  setInterval(tick, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  // A host page unloading tells its guest, and keeps the code for the reload.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (game.current()?.mode === "network" || host.links.size) keepPartyForReload();
    host.farewell({ type: "host-reload" });
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role && adapter.connected()) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code);
  });

  // From a join link, or from last time.
  // A reload during an online match reopens it, unless this load is a join link.
  if (!joinCode) resumeOnlineMatch();

  const initial = normaliseCode(joinCode) || readStored(LAST_CODE_KEY) || "";
  if (initial) $("joinInput").value = initial;
  hydrateIcons($("net"));
}
