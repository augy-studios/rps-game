#!/usr/bin/env node
// /api/match input checks, with the database stubbed: size, code, ticket,
// name and settings are validated before anything is queued, and a skill that
// cannot be worked out leaves the player unrated.
//
// Run: node scripts/test-match.mjs

import assert from "node:assert/strict";

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
let skillFails = false;
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  if (name === "rpsgame_match_skill") {
    if (skillFails) return new Response("function not found", { status: 404 });
    return new Response("0.75");
  }
  return new Response(JSON.stringify({ status: "waiting", ticket: "t", size: 2, waited_ms: 0, searching: 0 }));
};

const { default: handler } = await import("../main-site/api/match.js");

async function post(body) {
  let status = 0;
  let json = null;
  const res = {
    setHeader() {},
    status(s) { status = s; return this; },
    json(j) { json = j; },
    headersSent: false,
  };
  await handler({ method: "POST", body, headers: {}, socket: {} }, res);
  return { status, json };
}

const key = "abcdefghijklmnop1234";
const good = { action: "poll", client_key: key, size: 2, code: "abc123", name: "  Ann <b>  ", settings: { best_of: 3, scoring: "Practice", "bad key": 1, x: {} } };

assert.equal((await post({ ...good, size: 3 })).json.error, "bad_size");
assert.equal((await post({ ...good, size: 1 })).json.error, "bad_size");
assert.equal((await post({ ...good, code: "no" })).json.error, "bad_code");
assert.equal((await post({ ...good, client_key: "x" })).json.error, "bad_client_key");
assert.equal((await post({ ...good, ticket: "nope" })).json.error, "bad_ticket");
assert.equal((await post({ ...good, action: "dance" })).json.error, "bad_action");
assert.equal(calls.length, 0);

let r = await post(good);
assert.equal(r.status, 200);
let poll = calls.find((c) => c.name === "uwugames_match_poll").args;
assert.equal(poll.p_app, "rps");
assert.equal(poll.p_skill, 0.75);
assert.equal(poll.p_code, "ABC123");
assert.equal(poll.p_name, "Ann b");
assert.deepEqual(poll.p_settings, { best_of: 3, scoring: "Practice" });

calls.length = 0;
skillFails = true;
r = await post(good);
assert.equal(r.status, 200);
assert.equal(calls.find((c) => c.name === "uwugames_match_poll").args.p_skill, null);

calls.length = 0;
const ticket = "123e4567-e89b-12d3-a456-426614174000";
await post({ ...good, ticket });
assert.equal(calls.some((c) => c.name === "rpsgame_match_skill"), false, "skill is only worked out when a search starts");
assert.equal((await post({ action: "cancel", client_key: key, ticket })).json.status, "cancelled");

console.log("match ok: input checks, rating fallback, cancel.");
