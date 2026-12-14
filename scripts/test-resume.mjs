#!/usr/bin/env node
// The stored online match a reload reopens: only a well formed, fresh match
// for a valid code comes back, and anything else is ignored.
//
// Run: node scripts/test-resume.mjs

import assert from "node:assert/strict";
import { readMatch } from "../main-site/js/multiplayer.js";

const NOW = 1_000_000_000_000;
const good = {
  role: "host",
  code: "BCDFGH",
  size: 2,
  players: [{ name: "Amy", host: true }, { name: "Bob", host: false }],
  settings: { best_of: 3, scoring: "Practice" },
  plan: { bestOf: 3, practice: true },
  t: NOW - 60_000,
};
const read = (o, now = NOW) => readMatch(now, JSON.stringify(o));

const host = read(good);
assert.equal(host.role, "host");
assert.equal(host.code, "BCDFGH");
assert.deepEqual(host.plan, { bestOf: 3, practice: true });
assert.equal(host.players.length, 2);

const guest = read({ ...good, role: "guest", plan: null });
assert.equal(guest.role, "guest");
assert.equal(guest.plan, null);

// 15 minutes is the limit.
assert.ok(read({ ...good, t: NOW - 14 * 60_000 }));
assert.equal(read({ ...good, t: NOW - 16 * 60_000 }), null);
assert.equal(read({ ...good, t: NOW + 5000 }), null);
// Bad shapes.
assert.equal(read({ ...good, code: "ABC" }), null);
assert.equal(read({ ...good, code: "bcdfgh" }), null);
assert.equal(read({ ...good, code: "AAAAAA" }), null); // A is not in the alphabet
assert.equal(read({ ...good, role: "spectator" }), null);
assert.equal(read({ ...good, plan: null }), null);
assert.equal(read({ ...good, plan: { bestOf: 4 } }), null);
assert.equal(readMatch(NOW, "not json"), null);
assert.equal(readMatch(NOW, "null"), null);
// Names are trimmed and the list capped.
const long = read({ ...good, players: [{ name: "x".repeat(99), host: true }, {}, {}] });
assert.equal(long.players.length, 2);
assert.equal(long.players[0].name.length, 30);

console.log("resume ok: fresh matches reopen, stale or malformed ones do not.");
