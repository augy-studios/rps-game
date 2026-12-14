// A hidden, random id for this browser, used only so a host can keep a
// removed player out after they reload. It is not the leaderboard key, is
// never shown, is never sent to a server and is only ever sent to the host
// of a game this browser joins. Clearing site data makes a new one.

const KEY = "uwugames.playerId";
const VALID = /^[A-Za-z0-9-]{8,64}$/;

function freshId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

let cached = null;

export function getPlayerId() {
  if (cached) return cached;
  try {
    const stored = globalThis.localStorage?.getItem(KEY);
    if (typeof stored === "string" && VALID.test(stored)) return (cached = stored);
    cached = freshId();
    globalThis.localStorage?.setItem(KEY, cached);
  } catch {
    cached = cached || freshId();
  }
  return cached;
}

// For the host: an id from a hello is used only if it looks like one of ours.
export function validPlayerId(id) {
  return typeof id === "string" && VALID.test(id) ? id : null;
}
