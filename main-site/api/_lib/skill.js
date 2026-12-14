// A player's skill for online matches: a percentile from 0 to 1 (1 is best),
// worked out in the database from the games this client_key started and can
// be tied to on the leaderboard (rpsgame_match_skill, in
// migrations/003_rpsgame_match_skill.sql). Never taken from the browser.
// null when the player has no such games, or the function is not applied yet.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("rpsgame_match_skill", { p_client_key: clientKey });
    const n = typeof value === "number" ? value : Number(value);
    return value === null || value === undefined || !Number.isFinite(n) ? null : Math.min(1, Math.max(0, n));
  } catch (err) {
    console.warn("rpsgame_match_skill failed:", err.message);
    return null;
  }
}
