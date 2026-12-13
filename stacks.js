// Party (stack) detection for one Deadlock match, from api.deadlock-api.com (CORS-open, no key).
// Runs in the browser (inlined into the page) and in Node for testing: `node test.mjs <match_id>`.

const API = "https://api.deadlock-api.com";
const RECENT = 20; // games before this match that count as "recent"

const TEAM_NAMES = ["Amber", "Sapphire"];
const STACK_NAMES = { 2: "Duo", 3: "Trio", 4: "4-stack", 5: "5-stack", 6: "6-stack" };

class ApiError extends Error {
  constructor(status, retryAfter, message) { super(message); this.status = status; this.retryAfter = retryAfter; }
}

// Retries only short waits (the concurrency limit's `Retry-After: 1`, brief 5xx); a quota that resets in minutes
// fails at once instead of leaving the page waiting.
async function getJson(path, { tries = 4, timeoutMs = 30000 } = {}) {
  for (let i = 0; ; i++) {
    const res = await fetch(API + path, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
    if (res.ok) return res.json();
    if (res.status === 404) return null;
    const retryAfter = Number(res.headers.get("Retry-After")) || 0;
    if ((res.status === 429 || res.status >= 500) && i < tries - 1 && retryAfter <= 5) {
      await new Promise((r) => setTimeout(r, (retryAfter || 2 ** i) * 1000));
      continue;
    }
    let msg = "";
    try { const body = await res.json(); msg = body.error || body.message || JSON.stringify(body); } catch { msg = res.statusText; }
    throw new ApiError(res.status, retryAfter, `${res.status} from ${path.split("?")[0]}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
}

// Matches the API already has come back in ~0.1 s. Anything else is fetched from Steam, which allows 3 lookups an
// hour per IP, so that is tried once with a short timeout.
async function getMatch(matchId, onProgress) {
  const cached = await getJson(`/v1/matches/${matchId}/metadata?disable_steam=true`);
  if (cached) return cached;
  let fromSteam;
  onProgress("Not in the API's cache, asking Steam");
  try {
    fromSteam = await getJson(`/v1/matches/${matchId}/metadata`, { tries: 1, timeoutMs: 10000 });
  } catch (err) {
    if (err.status === 429) {
      const mins = Math.ceil(err.retryAfter / 60);
      throw new Error(`the Deadlock API doesn't have it, and its lookups of new matches are used up for now` +
        (mins ? ` (try again in ${mins} min)` : "") + ". Check the ID; a match that just ended can take a few minutes to appear.");
    }
    if (err.name === "TimeoutError") throw new Error("the Deadlock API didn't find it within 10 seconds. Check the ID.");
    throw err;
  }
  if (!fromSteam) throw new Error("the Deadlock API doesn't have it. Check the ID, or try again once the match has ended.");
  return fromSteam;
}

// Run fn over items with at most `limit` in flight (the API admits 16 concurrent ClickHouse queries per client).
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function parseMatchId(text) {
  const runs = String(text).match(/\d{6,}/g);
  return runs ? Number(runs[runs.length - 1]) : null;
}

// Games player p shares with a typical frequent teammate, leaving out `other` (whose count is under test).
function chanceLevel(p, other) {
  const own = p.mates.get(other)?.size;
  const counts = own === undefined ? p.counts : p.counts.filter((c, i) => i !== p.counts.indexOf(own));
  return Math.max(1, counts[Math.floor(counts.length * 0.05)] || 1);
}

// Evidence that two players on the same team queued together, and how strong it is.
// A shared history only counts when it is well above chance; a current streak or a Steam friendship is what ties
// it to this match.
function judgePair(e) {
  if (e.streak >= 2 || e.recent >= 4 || (e.together >= 5 && e.ratio >= 5) ||
      (e.friends && (e.streak >= 1 || (e.together >= 3 && e.ratio >= 1.5)))) return "likely";
  if (e.friends || e.recent >= 2 || (e.together >= 3 && e.ratio >= 2)) return "possible";
  return null;
}

async function analyzeMatch(matchId, onProgress = () => {}) {
  onProgress("Fetching match");
  const meta = await getMatch(matchId, onProgress);
  const info = meta.match_info;
  const players = info.players.map((p) => ({ id: p.account_id, team: p.team, heroId: p.hero_id, slot: p.player_slot }));
  const r = await analyzePlayers(players, { matchId, startTime: info.start_time, onProgress });
  for (const t of r.teams) t.won = info.winning_team === t.team;
  return { matchId, startTime: info.start_time, gameMode: info.game_mode, ...r };
}

// The analysis proper. `players` are { id, team, heroId }; a live match (the mod) has no match ID yet and starts now.
async function analyzePlayers(players, { matchId = null, startTime = Date.now() / 1000, onProgress = () => {} } = {}) {
  const ids = players.map((p) => p.id);

  let done = 0;
  const step = () => onProgress(`Reading match histories (${done} of ${ids.length * 2})`);
  step();
  const [heroes, profiles, mates, histories] = await Promise.all([
    getJson("/v1/assets/heroes").catch(() => []),
    getJson(`/v1/players/steam?account_ids=${ids.join(",")}`).catch(() => []),
    pool(ids, 6, async (id) => {
      const r = await getJson(`/v1/players/${id}/mate-stats?game_mode=normal,street_brawl&min_matches_played=1`).catch(() => null);
      done++; step(); return r;
    }),
    pool(ids, 6, async (id) => {
      const r = await getJson(`/v1/players/${id}/match-history`).catch(() => null);
      done++; step(); return r;
    }),
  ]);

  const heroName = new Map((heroes || []).map((h) => [h.id, h.name]));
  const heroImg = new Map((heroes || []).map((h) => [h.id, h.images?.icon_image_small_webp || h.images?.icon_image_small]));
  const profile = new Map((profiles || []).map((p) => [p.account_id, p]));
  for (const [i, p] of players.entries()) {
    const prof = profile.get(p.id);
    p.name = prof?.personaname || null;
    p.hero = heroName.get(p.heroId) || `Hero ${p.heroId}`;
    p.img = heroImg.get(p.heroId) || null;
    p.friends = new Set((prof?.friends || []).map((f) => f.account_id));
    p.friendsKnown = !!prof?.friends?.length;
    p.mates = new Map((mates[i] || []).map((m) => [m.mate_id, new Set(m.matches.filter((x) => x !== matchId))]));
    // How often this player shares a team with someone by chance: the 95th percentile of their teammate counts.
    // High-rank pools are small, so regulars there share dozens of games without ever queueing together.
    p.counts = [...p.mates.values()].map((s) => s.size).sort((x, y) => y - x);
    // Games strictly before this one, newest first.
    const hist = (histories[i] || []).filter((h) => h.match_id !== matchId && h.start_time < startTime);
    hist.sort((a, b) => b.start_time - a.start_time);
    p.before = hist.map((h) => h.match_id);
    p.historyKnown = histories[i] !== null && mates[i] !== null;
  }

  const pairs = [];
  for (const a of players) for (const b of players) {
    if (a.id >= b.id || a.team !== b.team) continue;
    const together = new Set([...(a.mates.get(b.id) || []), ...(b.mates.get(a.id) || [])]);
    const recentOf = (p) => p.before.slice(0, RECENT).filter((m) => together.has(m)).length;
    const streakOf = (p) => { let n = 0; while (n < p.before.length && together.has(p.before[n])) n++; return n; };
    const chance = Math.max(chanceLevel(a, b.id), chanceLevel(b, a.id));
    const e = {
      chance,
      ratio: together.size / chance,
      a, b,
      together: together.size,
      recent: Math.max(recentOf(a), recentOf(b)),
      streak: Math.max(streakOf(a), streakOf(b)),
      friends: a.friends.has(b.id) || b.friends.has(a.id),
    };
    e.verdict = judgePair(e);
    if (e.verdict || e.together > 0) pairs.push(e);
  }

  // Stacks: connected groups of "likely" pairs within a team.
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x) => (parent.get(x) === x ? x : find(parent.get(x)));
  for (const e of pairs) if (e.verdict === "likely") parent.set(find(e.a.id), find(e.b.id));
  const teams = [0, 1].map((t) => {
    const members = players.filter((p) => p.team === t);
    const groups = new Map();
    for (const p of members) { const r = find(p.id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(p); }
    const stacks = [...groups.values()].filter((g) => g.length > 1).sort((x, y) => y.length - x.length)
      .map((g) => ({ label: STACK_NAMES[g.length] || `${g.length}-stack`, players: g }));
    const possible = pairs.filter((e) => e.a.team === t && e.verdict === "possible" && find(e.a.id) !== find(e.b.id));
    return { team: t, name: TEAM_NAMES[t], players: members, stacks, possible };
  });

  pairs.sort((x, y) => (x.verdict === "likely" ? 0 : x.verdict ? 1 : 2) - (y.verdict === "likely" ? 0 : y.verdict ? 1 : 2) || y.together - x.together);
  return { players, teams, pairs };
}

if (typeof module !== "undefined") module.exports = { analyzeMatch, analyzePlayers, parseMatchId, judgePair };
