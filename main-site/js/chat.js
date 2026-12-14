// Live chat for network games: a button and a small panel over the game.
//
// Chat is peer to peer only, over the game's own connection, relayed by the
// host. Nothing is sent to or stored on a server, and it is gone when the
// game ends. The host cleans, rate limits and relays every message
// (createHostRelay); a guest only ever sees text the host already cleaned.
// Everything is drawn with textContent, never innerHTML.
//
// Messages, beyond those in multiplayer.js:
//
//   { type: "chat", text }                guest to host, raw text
//   { type: "chat", from, name, text }    host to every guest and itself
//   { type: "chatSlow" }                  host to a sender over the limit
//   { type: "kicked" }                    host to a guest it removed
//
// `from` is the sender's seat: 0 the host, 1 the guest.

import { cleanChat, makeRateLimit, QUICK_CHAT, CHAT_MAX, CHAT_KEEP, chatEnabled, setChatEnabled } from "./chat-core.js";

/* ---- the host's side, no DOM ---- */

// handle() returns { msg } to broadcast, { slow: true } to tell only the
// sender, or {} to drop it. Names come from nameOf(seat), never the message.
export function createHostRelay({ nameOf, limiter = makeRateLimit() }) {
  return {
    handle(senderId, seat, raw) {
      const text = cleanChat(raw);
      if (text === null) return {};
      if (!limiter.allow(senderId)) return { slow: true };
      return { msg: { type: "chat", from: seat, name: nameOf(seat), text } };
    },
    forget(id) {
      limiter.forget(id);
    },
  };
}

// A relayed message as a guest accepts it, or null.
export function readRelayed(m) {
  if (!m || typeof m.text !== "string" || typeof m.name !== "string") return null;
  if (m.from !== 0 && m.from !== 1) return null;
  const text = cleanChat(m.text);
  if (text === null) return null;
  return { from: m.from, name: m.name.slice(0, 30), text };
}

/* ---- the panel ---- */

const $ = (id) => document.getElementById(id);

let api = null; // { connected(), sendText(text), mySeat(), peers(), kick() }
let messages = []; // { from, name, text, own } or { system: text }
let unread = 0;
let open = false;
let muted = new Set(); // seats, this session only
let stuckToEnd = true;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderMessages() {
  const list = $("chatLog");
  list.replaceChildren();
  for (const m of messages) {
    if (m.system) {
      list.append(el("li", "chat-line chat-system", m.system));
      continue;
    }
    if (muted.has(m.from) && !m.own) continue;
    const li = el("li", "chat-line" + (m.own ? " chat-own" : ""));
    li.append(el("strong", "chat-name", m.name + ": "), el("span", "chat-text", m.text));
    list.append(li);
  }
  if (stuckToEnd) list.scrollTop = list.scrollHeight;
}

function renderPeers() {
  const box = $("chatPeers");
  box.replaceChildren();
  for (const p of api?.peers() ?? []) {
    const row = el("div", "chat-peer");
    row.append(el("span", "chat-peer-name", p.name));
    const mute = el("button", "btn btn-quiet chat-mini", muted.has(p.seat) ? "Unmute" : "Mute");
    mute.type = "button";
    mute.setAttribute("aria-label", `${muted.has(p.seat) ? "Unmute" : "Mute"} ${p.name}`);
    mute.addEventListener("click", () => {
      if (muted.has(p.seat)) muted.delete(p.seat);
      else muted.add(p.seat);
      renderPeers();
      renderMessages();
    });
    row.append(mute);
    if (p.kickable) {
      const kick = el("button", "btn btn-quiet chat-mini", "Remove");
      kick.type = "button";
      kick.setAttribute("aria-label", `Remove ${p.name} from the game`);
      kick.addEventListener("click", () => requestKick(p.name));
      row.append(kick);
    }
    box.append(row);
  }
}

export function requestKick(name) {
  if (window.confirm(`Remove ${name}?`)) api?.kick();
}

function renderBadge() {
  const badge = $("chatBadge");
  badge.textContent = unread > 99 ? "99+" : String(unread);
  badge.classList.toggle("hidden", unread === 0);
  $("chatBtn").setAttribute("aria-label", unread ? `Chat, ${unread} unread` : "Chat");
}

function setOpen(next) {
  open = next;
  $("chatPanel").classList.toggle("hidden", !open);
  $("chatBtn").setAttribute("aria-expanded", String(open));
  if (open) {
    unread = 0;
    stuckToEnd = true;
    renderBadge();
    renderPeers();
    renderMessages();
    $("chatInput").focus();
  }
}

function push(entry) {
  messages.push(entry);
  if (messages.length > CHAT_KEEP) messages = messages.slice(-CHAT_KEEP);
  if (open) renderMessages();
}

// A message from the host's relay (or the host's own, relayed to itself).
export function addMessage(m) {
  if (!chatEnabled()) return;
  const own = m.from === api?.mySeat();
  push({ ...m, own });
  if (!open && !own && !muted.has(m.from)) {
    unread++;
    renderBadge();
  }
}

export function addSystem(text) {
  if (chatEnabled()) push({ system: text });
}

export function slowDown() {
  if (chatEnabled()) push({ system: "Slow down a little." });
}

// Visible only in a connected session, with chat on.
export function refresh() {
  if (!api) return;
  const show = chatEnabled() && api.connected();
  $("chat").classList.toggle("hidden", !show);
  if (!show && open) setOpen(false);
  syncSetting();
}

// A session ended: nothing carries over.
export function reset() {
  messages = [];
  muted = new Set();
  unread = 0;
  if (!api) return;
  setOpen(false);
  renderBadge();
  $("chat").classList.add("hidden");
}

function syncSetting() {
  const on = chatEnabled();
  const b = $("chatSetting");
  if (!b) return;
  b.setAttribute("aria-checked", String(on));
  b.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

function turnOff() {
  setChatEnabled(false);
  reset();
  refresh();
}

function submit(raw) {
  const text = cleanChat(raw);
  if (text === null || !chatEnabled()) return;
  api.sendText(text);
}

export function initChat(adapter) {
  api = adapter;
  const input = $("chatInput");
  const counter = $("chatCount");

  $("chatBtn").addEventListener("click", () => setOpen(!open));
  $("chatClose").addEventListener("click", () => {
    setOpen(false);
    $("chatBtn").focus();
  });
  $("chatOff").addEventListener("click", turnOff);

  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submit(input.value);
    input.value = "";
    counter.textContent = "";
    input.focus();
  });
  input.maxLength = CHAT_MAX;
  input.addEventListener("input", () => {
    const left = CHAT_MAX - [...input.value].length;
    counter.textContent = left <= 30 ? String(left) : "";
  });
  // Typing here is never a game shortcut.
  for (const type of ["keydown", "keyup", "keypress"]) input.addEventListener(type, (e) => e.stopPropagation());
  $("chatPanel").addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      $("chatBtn").focus();
    }
  });

  const quick = $("chatQuick");
  for (const phrase of QUICK_CHAT) {
    const chip = el("button", "chip chat-chip", phrase);
    chip.type = "button";
    chip.addEventListener("click", () => submit(phrase));
    quick.append(chip);
  }

  const log = $("chatLog");
  log.addEventListener("scroll", () => {
    stuckToEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  });

  const setting = $("chatSetting");
  setting.addEventListener("click", () => {
    if (chatEnabled()) turnOff();
    else setChatEnabled(true);
    refresh();
  });
  $("settingsBtn").addEventListener("click", syncSetting);
  syncSetting();
}
