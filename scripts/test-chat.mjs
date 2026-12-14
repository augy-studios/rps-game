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
const { Host } = await import("../main-site/js/net.js");
const host = new Host({ maxGuests: 1 });
await host.start("ABCDEF");
const link = new FakeLink("guest-1");
fakePeer.handlers.connection(link);
link.handlers.open();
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
fakePeer.handlers.connection(other);
other.handlers.open();
assert.equal(host.links.size, 1);

/* the shared file is the same in every game */
assert.ok(readFileSync(new URL("../main-site/js/chat-core.js", import.meta.url), "utf8").includes("uwugames.chatOff"));

console.log("chat ok: filter, rate limit, relay, kick and refusal.");
