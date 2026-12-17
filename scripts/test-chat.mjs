#!/usr/bin/env node
// Chat logic that runs without a browser: the word filter and rate limit in
// chat-core.js, the host's relay in chat.js, and the host's kick and refusal
// in net.js (with a fake PeerJS).
//
// Run: node scripts/test-chat.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cleanChat, makeRateLimit, CHAT_MAX, QUICK_CHAT } from "../main-site/js/chat-core.js";
import { createHostRelay, readRelayed } from "../main-site/js/chat.js";

/* cleanChat */
assert.equal(cleanChat("hello there"), "hello there");
assert.equal(cleanChat("  lots   of\nspace  "), "lots of space");
assert.equal(cleanChat(""), null);
assert.equal(cleanChat("   "), null);
assert.equal(cleanChat(42), null);
assert.equal(cleanChat({}), null);
assert.equal([...cleanChat("x".repeat(500))].length, CHAT_MAX);
assert.ok(!/fuck/i.test(cleanChat("fuuuuck you")));
assert.ok(!/shit/i.test(cleanChat("sh1t happens")));
assert.equal(cleanChat("classic assessment"), "classic assessment");
assert.equal(cleanChat("visit www.evil.com now"), "visit [link] now");
assert.equal(cleanChat("a​b"), "a b");
for (const q of QUICK_CHAT) assert.equal(cleanChat(q), q);

/* rate limit: 3 per 5 s per sender */
const rl = makeRateLimit();
assert.deepEqual([0, 1, 2, 3].map((i) => rl.allow("a", 1000 + i)), [true, true, true, false]);
assert.equal(rl.allow("b", 1004), true);
assert.equal(rl.allow("a", 7000), true);

/* the host's relay */
let t = 0;
const limiter = makeRateLimit();
const realNow = Date.now;
Date.now = () => t;
const relay = createHostRelay({ nameOf: (seat) => (seat === 0 ? "Amy" : "Bob"), limiter });
let out = relay.handle("peer1", 1, "gg wp");
assert.deepEqual(out.msg, { type: "chat", from: 1, name: "Bob", text: "gg wp" });
assert.deepEqual(relay.handle("peer1", 1, 5), {});
assert.deepEqual(relay.handle("peer1", 1, "   "), {});
assert.equal(relay.handle("peer1", 1, "two").msg.text, "two");
assert.equal(relay.handle("peer1", 1, "three").msg.text, "three");
assert.deepEqual(relay.handle("peer1", 1, "four"), { slow: true });
assert.equal(relay.handle("host", 0, "hi").msg.name, "Amy");
t = 6000;
assert.equal(relay.handle("peer1", 1, "again").msg.text, "again");
// The name never comes from the message.
assert.equal(relay.handle("peer2", 1, "x").msg.name, "Bob");
Date.now = realNow;

/* what a guest accepts */
assert.deepEqual(readRelayed({ type: "chat", from: 0, name: "Amy", text: "hi" }), { from: 0, name: "Amy", text: "hi" });
assert.equal(readRelayed({ from: 2, name: "x", text: "hi" }), null);
assert.equal(readRelayed({ from: 0, name: 1, text: "hi" }), null);
assert.equal(readRelayed({ from: 0, name: "x", text: "fuck" }).text.includes("fuck"), false);

/* kick and refusal, over a fake PeerJS */
class FakeLink {
  constructor(peer) {
    this.peer = peer;
    this.sent = [];
    this.closed = null;
    this.handlers = {};
    this.open = true;
  }
  on(ev, fn) {
    this.handlers[ev] = fn;
  }
  send(m) {
    this.sent.push(m);
  }
  close(opts) {
    this.closed = opts ?? {};
  }
}
let fakePeer;
globalThis.window = {
  Peer: class {
    constructor() {
      fakePeer = this;
      this.handlers = {};
    }
    on(ev, fn) {
      this.handlers[ev] = fn;
    }
    destroy() {}
  },
};
const { Host, loadBannedPids, saveBannedPids, clearBannedPids, BANNED_PIDS_KEY, PROTOCOL_VERSION } = await import("../main-site/js/net.js");
const { validPlayerId } = await import("../main-site/js/player-id.js");
const host = new Host({ maxGuests: 1 });
await host.start("ABCDEF");
// A link is seated by its hello, not by opening.
const dial = (link, hello = { type: "hello", v: PROTOCOL_VERSION }) => {
  fakePeer.handlers.connection(link);
  link.handlers.open();
  link.handlers.data(hello);
};
const link = new FakeLink("guest-1");
dial(link);
assert.equal(host.links.size, 1);
const left = [];
host.addEventListener("leave", (e) => left.push(e.detail));
assert.equal(host.kick("guest-1"), true);
assert.deepEqual(link.sent, [{ type: "kicked" }]);
assert.deepEqual(link.closed, { flush: true });
assert.equal(host.links.size, 0);
assert.equal(left.length, 1);
// The same peer id is refused for the rest of the session.
const again = new FakeLink("guest-1");
fakePeer.handlers.connection(again);
again.handlers.open();
assert.equal(host.links.size, 0);
assert.deepEqual(again.closed, { flush: true });
// Someone else still gets in.
const other = new FakeLink("guest-2");
dial(other);
assert.equal(host.links.size, 1);

/* the hidden player id */
const fakeStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m };
};
let nth = 0;
const freshPlayerId = () => import(`../main-site/js/player-id.js?t=${nth++}`);
globalThis.localStorage = fakeStorage();
const pidA = await freshPlayerId();
const id1 = pidA.getPlayerId();
assert.equal(validPlayerId(id1), id1);
assert.equal(pidA.getPlayerId(), id1, "stable across calls");
assert.equal(globalThis.localStorage.getItem("uwugames.playerId"), id1);
assert.equal((await freshPlayerId()).getPlayerId(), id1, "stable across a reload");
globalThis.localStorage = fakeStorage({ "uwugames.playerId": "not valid!!" });
const id2 = (await freshPlayerId()).getPlayerId();
assert.ok(validPlayerId(id2) === id2 && id2 !== "not valid!!", "junk is replaced");
assert.equal(globalThis.localStorage.getItem("uwugames.playerId"), id2);
assert.ok(!globalThis.localStorage.m.has("rpsgame.clientKey"));
for (const bad of [null, undefined, 12345678, {}, ["abcdefgh"], "abc1234", "a".repeat(65), "abcdefgh!", "abcd efgh", "abcdefg\u00e9h", "<b>abcdefgh"]) {
  assert.equal(validPlayerId(bad), null, String(bad));
}
assert.notEqual(validPlayerId("123e4567-e89b-12d3-a456-426614174000"), null);

/* a banned player id, with a new peer id */
const PID = "123e4567-e89b-12d3-a456-426614174000";
const hello = (pid) => ({ type: "hello", v: PROTOCOL_VERSION, pid });
const connect = (h, peer, msg) => {
  const l = new FakeLink(peer);
  fakePeer.handlers.connection(l);
  l.handlers.open();
  l.handlers.data(msg);
  return l;
};
const seen = [];
const bans = new Set();
const host2 = new Host({ maxGuests: 1, bannedPids: bans });
await host2.start("ABCDEF");
host2.addEventListener("message", (e) => seen.push(e.detail));
const g1 = connect(host2, "g-1", hello(PID));
assert.equal(seen.length, 1, "first hello reaches the game");
assert.equal(host2.kick("g-1"), true);
assert.ok(bans.has(PID));
const g2 = connect(host2, "g-2", hello(PID));
assert.equal(seen.length, 1, "banned pid never reaches the game");
assert.deepEqual(g2.sent, [{ type: "kicked" }]);
assert.deepEqual(g2.closed, { flush: true });
assert.equal(host2.links.size, 0, "banned pid takes no seat");
connect(host2, "g-3", hello("aaaaaaaa-bbbb-cccc"));
assert.equal(seen.length, 2, "another pid gets in");
const g4 = connect(host2, "g-4", { type: "hello", v: PROTOCOL_VERSION });
assert.equal(seen.length, 2, "a held seat is not given to a hello without a pid");
assert.deepEqual(g4.sent, [{ type: "full" }]);
host2.dropAll();
connect(host2, "g-5", { type: "hello", v: PROTOCOL_VERSION });
assert.equal(seen.length, 3, "a hello without a pid is not refused on an empty seat");
// Reload of the host on the same code: the bans come back from the tab.
const tab = fakeStorage();
saveBannedPids(bans, tab);
assert.deepEqual(JSON.parse(tab.getItem(BANNED_PIDS_KEY)), [PID]);
const restored = new Set();
loadBannedPids(restored, tab);
const host3 = new Host({ maxGuests: 1, bannedPids: restored });
await host3.start("ABCDEF");
const seen3 = [];
host3.addEventListener("message", (e) => seen3.push(e.detail));
const g5 = connect(host3, "g-5", hello(PID));
assert.equal(seen3.length, 0);
assert.deepEqual(g5.sent, [{ type: "kicked" }]);
tab.setItem(BANNED_PIDS_KEY, "{junk");
const junked = new Set();
loadBannedPids(junked, tab);
assert.equal(junked.size, 0);
clearBannedPids(restored, tab);
assert.equal(restored.size, 0);
assert.equal(tab.getItem(BANNED_PIDS_KEY), null);
const many = new Set();
const host4 = new Host({ maxGuests: 1, bannedPids: many });
await host4.start("ABCDEF");
for (let i = 0; i < 60; i++) {
  const peer = `m-${i}`;
  connect(host4, peer, hello(`pid-number-${String(i).padStart(3, "0")}`));
  host4.kick(peer);
}
assert.equal(many.size, 50, "bans are capped at 50");

/* the shared file is the same in every game */
assert.ok(readFileSync(new URL("../main-site/js/chat-core.js", import.meta.url), "utf8").includes("uwugames.chatOff"));

console.log("chat ok: filter, rate limit, relay, kick and refusal.");
