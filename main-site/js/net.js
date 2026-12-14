// Host and guest pairing over PeerJS, per docs/STUN-p2p-spec.md, with the
// Cloudflare TURN fallback from docs/CFTURN-p2p-spec.md.
//
// Two devices find each other with a six character code through PeerJS's
// public broker, then talk directly over a WebRTC data channel. The first
// attempt is STUN only. If it cannot open, the guest fetches short-lived TURN
// credentials from /api/turn and tries once more with a Cloudflare relay in
// its ICE list. No TURN URL or credential is ever in this file: they arrive
// at runtime, and without them the app is STUN only, as before.
//
// PeerJS is loaded only when somebody hosts or joins, and is never cached by
// the service worker. Everything else in the app works without it.

import { getPlayerId, validPlayerId } from "./player-id.js";

const PEERJS_URL = "https://cdnjs.cloudflare.com/ajax/libs/peerjs/1.5.4/peerjs.min.js";
const PEER_PREFIX = "rpsgame-";
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXYZ23456789";
export const CODE_LENGTH = 6;
export const BANNED_PIDS_KEY = "rpsgame.bannedPids";
export const BANNED_PIDS_MAX = 50;
export const PROTOCOL_VERSION = 2;
const CONNECT_TIMEOUT_MS = 15000;

// Supplying `config` replaces PeerJS's default, which includes PeerJS's own
// public TURN relay. Every new Peer goes through peerOptions().
const STUN_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];
const TURN_ENDPOINT = "/api/turn";
const TURN_FETCH_TIMEOUT_MS = 5000;
export const RELAY_TIMEOUT_MS = 20000; // allocation adds a little time

function peerOptions(iceServers = STUN_SERVERS) {
  return { debug: 0, config: { iceServers } };
}

const BROKER_ERRORS = new Set(["network", "server-error", "socket-error", "socket-closed", "disconnected"]);

/* ---- codes ---- */

export function generateCode() {
  // Bytes at or above this would make some characters likelier than others.
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let code = "";
  while (code.length < CODE_LENGTH) {
    const [byte] = crypto.getRandomValues(new Uint8Array(1));
    if (byte < limit) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

export function normaliseCode(input) {
  return String(input || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, CODE_LENGTH);
}

export function isValidCode(input) {
  const code = normaliseCode(input);
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

/* ---- relay ---- */

// In memory only: credentials are a spending token, never put in storage.
let relayCache = null; // { iceServers, expiresAt }

function hasTurn(iceServers) {
  return iceServers.some((s) => [].concat(s?.urls).some((u) => typeof u === "string" && /^turns?:/.test(u)));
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
    relayCache = { iceServers: list, expiresAt: Date.now() + Math.max(0, (Number(ttl) || 0) - 600) * 1000 };
    return list;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Whether a link's selected candidate pair goes through a relay, on either
// side. The host sees a relayed guest as a `relay` remote candidate.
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

/* ---- library ---- */

let peerLibrary = null;

function loadPeerJs() {
  if (peerLibrary) return Promise.resolve(peerLibrary);
  if (window.Peer) return Promise.resolve((peerLibrary = window.Peer));

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PEERJS_URL;
    script.async = true;
    script.onload = () =>
      window.Peer ? resolve((peerLibrary = window.Peer)) : reject(new Error("PeerJS did not define Peer"));
    script.onerror = () => reject(new Error("Could not load PeerJS"));
    document.head.appendChild(script);
  });
}

export function describePeerError(error) {
  switch (error?.type) {
    case "peer-unavailable":
      return "Nobody is hosting with that code. Check it and try again.";
    case "unavailable-id":
      return "That code is already in use. Generate a new one.";
    case "network":
    case "server-error":
    case "socket-error":
    case "socket-closed":
      return "Cannot reach the pairing service. Everything else still works.";
    case "browser-incompatible":
      return "This browser cannot make peer-to-peer connections.";
    default:
      return "The connection failed.";
  }
}

/* ---- shared ---- */

class Connection extends EventTarget {
  constructor() {
    super();
    this.peer = null;
    this.status = "idle";
  }

  setStatus(status, detail = {}) {
    this.status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status, ...detail } }));
  }

  // A message from a link, before anyone sees it. The host refuses banned
  // guests here; everything else is let through.
  accept() {
    return true;
  }

  bindLink(link) {
    // A link that closes without ever opening never reached the other device.
    let everOpened = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      this.onLinkClosed(link, everOpened);
    };

    link.on("open", () => {
      everOpened = true;
      this.onLinkOpen(link);
    });
    link.on("data", (message) => {
      if (!message || typeof message !== "object" || typeof message.type !== "string") return;
      if (!this.accept(link, message)) return;
      this.dispatchEvent(new CustomEvent("message", { detail: { message, from: link.peer } }));
    });
    link.on("close", finish);
    link.on("error", finish);
  }

  // The broker socket can drop while channels stay up. Re-register under the
  // same id, backing off while it keeps failing.
  watchBroker() {
    const peer = this.peer;
    let delay = 1000;
    peer.on("open", () => {
      delay = 1000;
    });
    peer.on("disconnected", () => {
      setTimeout(() => {
        if (this.peer === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, delay);
      delay = Math.min(delay * 2, 30000);
    });
  }

  destroyPeer() {
    // Cleared first, so the disconnect that destroy() causes is not retried.
    const peer = this.peer;
    this.peer = null;
    peer?.destroy();
  }
}

/* ---- host ---- */

export class Host extends Connection {
  constructor({ maxGuests = 1, bannedPids = new Set() } = {}) {
    super();
    this.maxGuests = maxGuests;
    this.bannedPids = bannedPids; // hidden player ids the host removed (js/player-id.js), kept across a reload
    this.pids = new Map(); // guest peer id -> its player id, from its hello. Never sent anywhere.
    this.links = new Map(); // guest peer id -> open link
    this.banned = new Set(); // peer ids the host removed, for this session
  }

  async start(code) {
    const Peer = await loadPeerJs();
    this.code = code;
    this.setStatus("connecting");

    this.peer = new Peer(PEER_PREFIX + code, peerOptions());
    this.watchBroker();

    this.peer.on("open", () => this.refreshStatus());
    this.peer.on("connection", (link) => {
      if (this.banned.has(link.peer)) {
        link.on("open", () => link.close({ flush: true }));
        return;
      }
      if (this.maxGuests === 1) {
        // The newcomer replaces the incumbent.
        for (const old of [...this.links.values()]) this.drop(old);
      } else if (this.links.size >= this.maxGuests) {
        link.on("open", () => {
          link.send({ type: "full" });
          link.close({ flush: true });
        });
        return;
      }
      this.bindLink(link);
    });
    this.peer.on("error", (error) => {
      if (error?.type === "unavailable-id") {
        this.setStatus("error", { message: describePeerError(error), taken: true });
        return;
      }
      // Guests already attached do not need the broker.
      if (this.links.size > 0 && BROKER_ERRORS.has(error?.type)) return;
      this.setStatus("error", { message: describePeerError(error) });
    });
  }

  onLinkOpen(link) {
    this.links.set(link.peer, link);
    this.dispatchEvent(new CustomEvent("join", { detail: { id: link.peer, metadata: link.metadata } }));
    this.refreshStatus();
  }

  // A hello from a banned player id gets "kicked" and its link closed before
  // the game sees it, so it never takes a seat.
  accept(link, message) {
    if (message.type !== "hello") return true;
    const pid = validPlayerId(message.pid);
    if (pid) this.pids.set(link.peer, pid);
    if (!pid || !this.bannedPids.has(pid)) return true;
    try {
      link.send({ type: "kicked" });
    } catch {
      // Already closing.
    }
    this.links.delete(link.peer);
    this.pids.delete(link.peer);
    link.close({ flush: true });
    this.refreshStatus();
    return false;
  }

  onLinkClosed(link) {
    // Links this end dropped, and links that never opened, are not in the map.
    if (this.links.get(link.peer) !== link) return;
    this.links.delete(link.peer);
    this.dispatchEvent(new CustomEvent("leave", { detail: { id: link.peer } }));
    this.refreshStatus();
  }

  // A guest that dropped and one that never came look the same from here.
  refreshStatus() {
    this.setStatus(this.links.size > 0 ? "connected" : "waiting");
  }

  // Removed before closing: close() emits "close" synchronously.
  drop(link) {
    this.links.delete(link.peer);
    link.close();
  }

  // Removes a guest: tells it, closes its link, and refuses that peer id for
  // the rest of this session. The seat frees as when a guest leaves.
  kick(id) {
    const link = this.links.get(id);
    this.banned.add(id);
    const pid = this.pids.get(id);
    if (pid && this.bannedPids.size < BANNED_PIDS_MAX) this.bannedPids.add(pid);
    if (!link) return false;
    try {
      link.send({ type: "kicked" });
    } catch {
      // Already closing.
    }
    this.links.delete(id);
    link.close({ flush: true });
    this.dispatchEvent(new CustomEvent("leave", { detail: { id, kicked: true } }));
    this.refreshStatus();
    return true;
  }

  dropAll() {
    for (const link of [...this.links.values()]) this.drop(link);
    this.refreshStatus();
  }

  // To one guest when `to` is given, otherwise to all of them.
  send(message, to) {
    for (const [id, link] of this.links) {
      if (to && id !== to) continue;
      try {
        link.send(message);
      } catch {
        // Closed between the check and the send; its close handler reports it.
      }
    }
  }

  close() {
    for (const link of [...this.links.values()]) this.drop(link);
    this.destroyPeer();
    this.setStatus("idle");
  }
}

/* ---- guest ---- */

export class Guest extends Connection {
  constructor() {
    super();
    this.link = null;
    this.timer = null;
  }

  // iceServers undefined means STUN only; the relay attempt passes the list
  // from getRelayIceServers() and a longer timeout.
  async connect(code, metadata, { iceServers, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    const Peer = await loadPeerJs();
    this.setStatus("connecting");

    this.peer = new Peer(peerOptions(iceServers));
    this.watchBroker();

    // Nothing errors when ICE cannot find a path; it just keeps trying.
    this.timer = setTimeout(() => {
      if (this.status !== "connecting") return;
      this.hangUp();
      this.setStatus("unreachable");
    }, timeoutMs);

    // once, not on: a broker reconnect fires "open" again.
    this.peer.once("open", () => {
      this.link = this.peer.connect(PEER_PREFIX + code, { reliable: true, metadata });
      this.bindLink(this.link);
    });
    this.peer.on("error", (error) => {
      if (this.status === "connected" && BROKER_ERRORS.has(error?.type)) return;
      this.hangUp();
      this.setStatus("error", { message: describePeerError(error), type: error?.type });
    });
  }

  onLinkOpen(link) {
    if (link !== this.link) return;
    clearTimeout(this.timer);
    this.setStatus("connected");
    this.send({ type: "hello", v: PROTOCOL_VERSION, pid: getPlayerId() });
  }

  onLinkClosed(link, everOpened) {
    if (link !== this.link) return;
    this.link = null;
    this.setStatus(everOpened ? "dropped" : "unreachable");
  }

  send(message) {
    if (!this.link?.open) return;
    try {
      this.link.send(message);
    } catch {
      // As on the host.
    }
  }

  // Leaving on purpose: `bye` first, and a flushed close so it arrives.
  leave() {
    this.send({ type: "bye" });
    clearTimeout(this.timer);
    const link = this.link;
    const peer = this.peer;
    this.link = null;
    this.peer = null;
    link?.close({ flush: true });
    setTimeout(() => peer?.destroy(), 1000);
    this.setStatus("idle");
  }

  hangUp() {
    clearTimeout(this.timer);
    const link = this.link;
    this.link = null;
    link?.close();
    this.destroyPeer();
  }

  close() {
    this.hangUp();
    this.setStatus("idle");
  }
}

/* ---- banned player ids, kept for this tab ---- */

function tabStorage() {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

// So a host that reloads and hosts the same code again still refuses them.
export function loadBannedPids(set, storage = tabStorage()) {
  try {
    const list = JSON.parse(storage?.getItem(BANNED_PIDS_KEY) ?? "[]");
    if (Array.isArray(list)) for (const id of list.slice(0, BANNED_PIDS_MAX)) if (validPlayerId(id)) set.add(id);
  } catch {
    // Unreadable: no bans restored.
  }
}

export function saveBannedPids(set, storage = tabStorage()) {
  try {
    storage?.setItem(BANNED_PIDS_KEY, JSON.stringify([...set].slice(-BANNED_PIDS_MAX)));
  } catch {
    // Storage refused: the bans last until the page does.
  }
}

export function clearBannedPids(set, storage = tabStorage()) {
  set.clear();
  try {
    storage?.removeItem(BANNED_PIDS_KEY);
  } catch {
    // Nothing to clear.
  }
}
