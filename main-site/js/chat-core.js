// Live chat helpers shared by every uwu game: the same file in each repo
// (main-site/js/chat-core.js). No DOM and no network here, so it runs in the
// browser and in node tests alike.
//
// Chat goes peer to peer over the game's existing connection and is never
// stored on a server. A guest sends its raw text to the host; the host is the
// only one that cleans, rate limits and relays it, so a modified client can't
// skip the filter for anyone else. Every device renders chat with textContent,
// never innerHTML.

export const CHAT_MAX = 140; // characters (code points) per message
export const CHAT_KEEP = 50; // messages kept on screen
export const CHAT_RATE = { count: 3, ms: 5000 }; // per sender, enforced by the host

// One-tap messages. Sent as ordinary text, so they go through the same path.
export const QUICK_CHAT = ["GG", "Good luck!", "Nice!", "Well played", "Rematch?", "Oops", "👍", "😂", "😮", "❤️"];

// The word lists are the GFTV word filter, the same lists as links.gftv.asia
// (gftv-linktree api/_lib/name-filter.js) and the games' own name filter
// (snake-game js/wordfilter.js, each game's api/_lib/names.js). Keep them in
// step with those copies.

// Matched anywhere inside a word. Long or unambiguous only, so an ordinary
// word does not trip it.
const ANYWHERE = [
  "fuck", "fck", "shit", "cunt", "bitch", "nigger", "nigga", "faggot", "asshole", "bastard",
  "wanker", "whore", "pussy", "penis", "vagina", "porn", "retard", "twat", "dildo", "blowjob",
  "motherf", "hitler", "cocksuck", "jerkoff", "wetback", "towelhead", "raghead",
  // Singlish, Hokkien and Malay.
  "lanjiao", "lanjio", "chibai", "cheebye", "cheebai", "pukimak", "kanina", "kannina", "nabeh",
  "knnbccb",
  // Chinese.
  "操你", "肏", "屄", "屌", "妈的", "他妈", "傻逼", "傻屄", "煞笔", "贱人", "婊子", "鸡巴", "狗日",
  "草泥马", "王八蛋", "日你", "干你", "你妈", "去死", "滚蛋", "强奸",
];

// Matched only as a whole word, since each is also part of harmless words:
// "assist", "cocktail", "grape", "Dickson", "therapist", "torpedo",
// "raccoon", "cocoon".
const WHOLE_WORD = new Set([
  "ass", "cock", "dick", "dicks", "rape", "raped", "rapes", "rapist", "fag", "fags", "slut", "sluts",
  "tits", "cum", "sex", "nazi", "nazis", "pedo", "chink", "chinks", "gook", "gooks", "coon", "coons",
  "dyke", "dykes", "kike", "kikes", "spic", "spics", "tranny", "retards", "negro", "negroes",
  "knn", "ccb", "cb", "puki", "kkb", "wtf", "stfu",
]);

const LEET = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", 9: "g", "@": "a", $: "s", "!": "i", "|": "i" };

// A word as the filter sees it: lower case, accents dropped, look-alike
// digits and symbols read as letters, anything else dropped.
function fold(word) {
  const s = word.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
  return s.replace(/[0-9@$!|]/g, (c) => LEET[c] ?? c).replace(/[^a-z]/g, "");
}

const LATIN = ANYWHERE.filter((w) => /^[a-z]+$/.test(w));
const OTHER = ANYWHERE.filter((w) => !/^[a-z]+$/.test(w));

// Runs of a repeated letter squeezed to one, so "fuuuuck" reads as "fuck".
const squeeze = (s) => s.replace(/([a-z])\1+/g, "$1");
const LATIN_SQ = LATIN.map(squeeze);

export function isBadWord(word) {
  const f = fold(word);
  if (!f) return false;
  if (WHOLE_WORD.has(f) || LATIN.some((w) => f.includes(w))) return true;
  const q = squeeze(f);
  return LATIN_SQ.some((w) => q.includes(w));
}

function mask(word) {
  const chars = [...word];
  return chars[0] + "*".repeat(Math.max(chars.length - 1, 2));
}

// Links aren't allowed in chat: anything that looks like one becomes [link].
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|io|gg|co|me|app|xyz|ru|tk|info|biz|ly|link|site|online|dev|tv|us|uk|sg)\b(?:\/\S*)?/gi;

// Control, zero-width and bidi characters, replaced by a space.
const INVISIBLE = new RegExp(
  "[" +
    [[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]]
      .map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b))
      .join("") +
    "]",
  "g",
);

// Clean one message. Returns the text to show, or null to drop it.
export function cleanChat(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.normalize("NFKC").replace(INVISIBLE, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  s = [...s].slice(0, CHAT_MAX).join("");
  s = s.replace(LINK, "[link]");
  // Chinese entries have no word breaks: mask just the matched characters.
  for (const w of OTHER) s = s.split(w).join("*".repeat([...w].length));
  // Words are runs of letters, digits and the look-alike symbols above.
  s = s.replace(/[\p{L}\p{N}@$!|]+/gu, (w) => (isBadWord(w) ? mask(w) : w));
  return s;
}

// The host's per-sender limit: at most CHAT_RATE.count messages in any
// CHAT_RATE.ms window. allow(id) records and returns true, or returns false.
export function makeRateLimit({ count, ms } = CHAT_RATE) {
  const seen = new Map();
  return {
    allow(id, now = Date.now()) {
      const list = (seen.get(id) || []).filter((t) => now - t < ms);
      if (list.length >= count) {
        seen.set(id, list);
        return false;
      }
      list.push(now);
      seen.set(id, list);
      return true;
    },
    forget(id) {
      seen.delete(id);
    },
  };
}

// Chat on/off is one device-wide setting shared by every game on the origin's
// own key. Off: the panel is hidden, nothing is sent, incoming chat is dropped.
const OFF_KEY = "uwugames.chatOff";
export function chatEnabled() {
  try {
    return localStorage.getItem(OFF_KEY) !== "1";
  } catch {
    return true;
  }
}
export function setChatEnabled(on) {
  try {
    if (on) localStorage.removeItem(OFF_KEY);
    else localStorage.setItem(OFF_KEY, "1");
  } catch {}
}
