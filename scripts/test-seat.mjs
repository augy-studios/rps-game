#!/usr/bin/env node
// Who gets the one guest seat of a two-player host.
// Run: node scripts/test-seat.mjs
import { seatVerdict } from "../main-site/js/net.js";

const failures = [];
const expect = (name, ok) => ok || failures.push(name);
const A = "a".repeat(32);
const B = "b".repeat(32);

expect("empty seat: first comes first served", seatVerdict({ pid: A }) === "seat");
expect("empty seat, no id: allowed", seatVerdict({ pid: null }) === "seat");
expect("connected guest, same id replaces it", seatVerdict({ seatPid: A, connected: true, pid: A }) === "seat");
expect("connected guest, third device is full", seatVerdict({ seatPid: A, connected: true, pid: B }) === "full");
expect("connected guest, no id is full", seatVerdict({ seatPid: A, connected: true, pid: null }) === "full");
expect("game started, guest link down: third device is full", seatVerdict({ seatPid: A, locked: true, connected: false, pid: B }) === "full");
expect("game started, guest link down: same id reclaims", seatVerdict({ seatPid: A, locked: true, connected: false, pid: A }) === "seat");
expect("seated without an id: nobody matches", seatVerdict({ seatPid: null, locked: true, pid: A }) === "full");
expect("lobby, guest gone: another player may sit", seatVerdict({ seatPid: A, locked: false, connected: false, pid: B }) === "seat");

if (failures.length) {
  console.error("FAIL:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log("seat ok");
