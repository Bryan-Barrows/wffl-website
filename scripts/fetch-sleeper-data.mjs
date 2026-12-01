#!/usr/bin/env node
/**
 * fetch-sleeper-data.mjs
 *
 * Pulls league history, standings, champions, and week-by-week matchups from
 * the Sleeper public API and writes the result to data/league-data.json for
 * the static site to read.
 *
 * Sleeper's API is public and requires no auth key. Docs: https://docs.sleeper.com/
 *
 * Usage:
 *   node scripts/fetch-sleeper-data.mjs [currentLeagueId]
 *
 * If no league ID is passed, it reads currentLeagueId out of the existing
 * data/league-data.json so re-runs don't require re-typing it.
 *
 * Note: Sleeper only has data for seasons your league actually played on
 * Sleeper. Earlier seasons on another platform won't show up here — add
 * those by hand to data/league-data.json with "source": "manual" (or import
 * them via a script like scripts/import-excel-history.mjs); this script
 * preserves any non-Sleeper-sourced season it finds already in the file.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeAggregates, computeWeekAwards, computeCareerStandings, computeRecords } from "./lib/aggregate.mjs";
import {
  loadManagerMap,
  resolveBySleeperIdentity,
  updateCurrentTeamNames,
  applyCurrentTeamNames,
} from "./lib/manager-map.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_PATH = path.join(__dirname, "..", "data", "league-data.json");
const ASSETS_DIR = path.join(__dirname, "..", "assets");
const API_BASE = "https://api.sleeper.app/v1";
const AVATAR_CDN = "https://sleepercdn.com/avatars";
const MAX_WEEKS_TO_CHECK = 18; // generous upper bound; Sleeper returns empty for weeks that never happened

async function sleeperGet(pathSuffix) {
  const url = `${API_BASE}${pathSuffix}`;
  const res = await fetch(url);
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`Sleeper API error ${res.status} for ${url}`);
  }
  return res.json();
}

// Downloads the league's Sleeper avatar (its "logo") into assets/ and returns
// a site-relative path to reference it, or null if there's no avatar or the
// download fails for any reason (never fatal — the site just falls back to
// its default header icon).
async function downloadLeagueLogo(avatarHash) {
  if (!avatarHash) return null;
  try {
    const res = await fetch(`${AVATAR_CDN}/${avatarHash}`);
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "";
    const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
    const filename = `league-logo.${ext}`;
    const buffer = Buffer.from(await res.arrayBuffer());
    await mkdir(ASSETS_DIR, { recursive: true });
    await writeFile(path.join(ASSETS_DIR, filename), buffer);
    return `assets/${filename}`;
  } catch (err) {
    console.warn(`  Failed to download league logo: ${err.message}`);
    return null;
  }
}

function teamNameFor(user) {
  return (
    user?.metadata?.team_name?.trim() ||
    user?.display_name ||
    `Manager ${user?.user_id ?? "Unknown"}`
  );
}

// Resolves a Sleeper user to our stable cross-source identity via
// data/manager-map.json. Falls back to Sleeper's own user_id/display_name
// (and warns) for anyone not yet in the map, so the pipeline never breaks —
// it just can't merge that person's history until they're mapped.
function resolvePerson(managerMap, user) {
  if (!user) return { ownerId: null, managerName: "Unknown" };
  const match = resolveBySleeperIdentity(managerMap, { username: user.username, displayName: user.display_name });
  if (match) return { ownerId: match.personId, managerName: match.canonicalName };
  console.warn(
    `  No manager-map entry for Sleeper user "${user.display_name}" (username: ${user.username}, user_id: ${user.user_id}) — ` +
      `using their raw Sleeper identity for now. Add them to data/manager-map.json to merge with historical data.`
  );
  return { ownerId: user.user_id, managerName: user.display_name || "Unknown" };
}

async function fetchGames(leagueId, rosterMeta, playoffWeekStart) {
  const games = [];
  for (let week = 1; week <= MAX_WEEKS_TO_CHECK; week++) {
    let matchups;
    try {
      matchups = await sleeperGet(`/league/${leagueId}/matchups/${week}`);
    } catch (err) {
      console.warn(`  Failed to fetch matchups for week ${week}: ${err.message}`);
      continue;
    }
    if (!matchups || matchups.length === 0) continue;

    const byMatchupId = new Map();
    for (const m of matchups) {
      if (m.matchup_id == null) continue; // no opponent assigned (bye)
      if (!byMatchupId.has(m.matchup_id)) byMatchupId.set(m.matchup_id, []);
      byMatchupId.get(m.matchup_id).push(m);
    }

    for (const pair of byMatchupId.values()) {
      if (pair.length !== 2) continue; // skip byes / malformed groups
      const [m1, m2] = pair;
      const scoreA = Number((m1.points || 0).toFixed(2));
      const scoreB = Number((m2.points || 0).toFixed(2));
      // Sleeper pre-generates matchup pairings for the entire season before
      // it's played, so a future (or not-yet-started) week shows up here
      // too -- just with 0 points on both sides. A real matchup scoring
      // exactly 0.00-0.00 essentially never happens (some player always
      // scores something), so this is a reliable "hasn't been played yet"
      // signal. Skipping it here, rather than filtering it out later, keeps
      // every downstream record/streak/head-to-head computation clean.
      if (scoreA === 0 && scoreB === 0) continue;
      const meta1 = rosterMeta.get(m1.roster_id);
      const meta2 = rosterMeta.get(m2.roster_id);
      games.push({
        week,
        isPlayoff: playoffWeekStart ? week >= playoffWeekStart : false,
        teamA: { ownerId: meta1?.ownerId ?? null, teamName: meta1?.teamName ?? "Unknown", score: scoreA },
        teamB: { ownerId: meta2?.ownerId ?? null, teamName: meta2?.teamName ?? "Unknown", score: scoreB },
      });
    }
  }
  return games;
}

// Sleeper's full NFL player directory (~5MB, every player who's ever been
// rostered). There's no per-player lookup endpoint, so resolving even one
// player's name requires fetching this whole thing. Sleeper's docs ask that
// it not be called more than once a day — fine here since we only call it
// once per script run, and the scheduled Action runs at most a few times/day.
async function fetchPlayersDict() {
  try {
    return await sleeperGet("/players/nfl");
  } catch (err) {
    console.warn(`  Failed to fetch the NFL players directory (top-player award will be skipped): ${err.message}`);
    return null;
  }
}

// Finds the single highest-scoring starter league-wide for one week, for the
// "top player performance" weekly award. Uses each matchup's starters/
// starters_points arrays (index-aligned) rather than players_points, since
// that's specifically the starting lineup rather than the whole bench.
async function fetchTopPlayerPerformance(leagueId, week, rosterMeta, playersById) {
  if (!playersById) return null;
  let matchups;
  try {
    matchups = await sleeperGet(`/league/${leagueId}/matchups/${week}`);
  } catch (err) {
    console.warn(`  Failed to fetch matchups for the top-player award (week ${week}): ${err.message}`);
    return null;
  }
  if (!matchups || matchups.length === 0) return null;

  let best = null;
  for (const m of matchups) {
    const starters = m.starters || [];
    const starterPoints = m.starters_points || [];
    const meta = rosterMeta.get(m.roster_id);
    starters.forEach((playerId, i) => {
      if (!playerId || playerId === "0") return; // empty roster slot
      const points = starterPoints[i];
      if (typeof points !== "number") return;
      if (!best || points > best.points) {
        const player = playersById[playerId];
        const playerName =
          player?.full_name || `${player?.first_name || ""} ${player?.last_name || ""}`.trim() || `Player ${playerId}`;
        best = {
          playerId,
          playerName,
          position: player?.position || null,
          nflTeam: player?.team || null,
          points: Number(points.toFixed(2)),
          fantasyTeamName: meta?.teamName ?? "Unknown",
          fantasyOwnerId: meta?.ownerId ?? null,
        };
      }
    });
  }
  return best;
}

async function fetchSeason(leagueId, managerMap) {
  const league = await sleeperGet(`/league/${leagueId}`);
  if (!league) return null;

  const [users, rosters, winnersBracket] = await Promise.all([
    sleeperGet(`/league/${leagueId}/users`),
    sleeperGet(`/league/${leagueId}/rosters`),
    sleeperGet(`/league/${leagueId}/winners_bracket`),
  ]);

  const usersById = new Map((users || []).map((u) => [u.user_id, u]));

  const rosterMeta = new Map(
    (rosters || []).map((r) => {
      const user = usersById.get(r.owner_id);
      const person = resolvePerson(managerMap, user);
      return [r.roster_id, { ownerId: person.ownerId, managerName: person.managerName, teamName: teamNameFor(user) }];
    })
  );

  // Same identity info as rosterMeta, but keyed by Sleeper user_id instead of
  // roster_id — the draft endpoints (draft_order) key by user_id, not roster_id.
  const ownerMetaByUserId = new Map((rosters || []).map((r) => [r.owner_id, rosterMeta.get(r.roster_id)]));

  const standings = (rosters || [])
    .map((r) => {
      const meta = rosterMeta.get(r.roster_id);
      const s = r.settings || {};
      const fpts = (s.fpts || 0) + (s.fpts_decimal || 0) / 100;
      const fptsAgainst = (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100;
      return {
        rosterId: r.roster_id,
        ownerId: meta.ownerId,
        managerName: meta.managerName,
        teamName: meta.teamName,
        wins: s.wins || 0,
        losses: s.losses || 0,
        ties: s.ties || 0,
        pointsFor: Number(fpts.toFixed(2)),
        pointsAgainst: Number(fptsAgainst.toFixed(2)),
      };
    })
    .sort((a, b) => {
      if (b.wins !== a.wins) return b.wins - a.wins;
      return b.pointsFor - a.pointsFor;
    })
    .map((row, i) => ({ ...row, rank: i + 1 }));

  // Find champion / runner-up from the winners bracket's final placement match (p: 1).
  let champion = null;
  let runnerUp = null;
  if (Array.isArray(winnersBracket)) {
    const finalMatch = winnersBracket.find((m) => m.p === 1);
    if (finalMatch && finalMatch.w != null) {
      const winnerRoster = standings.find((r) => r.rosterId === finalMatch.w);
      const loserRoster = standings.find((r) => r.rosterId === finalMatch.l);
      champion = winnerRoster
        ? { teamName: winnerRoster.teamName, managerName: winnerRoster.managerName, ownerId: winnerRoster.ownerId }
        : null;
      runnerUp = loserRoster
        ? { teamName: loserRoster.teamName, managerName: loserRoster.managerName, ownerId: loserRoster.ownerId }
        : null;
    }
  }

  const playoffWeekStart = league.settings?.playoff_week_start || null;
  const games = await fetchGames(leagueId, rosterMeta, playoffWeekStart);

  const season = {
    year: Number(league.season),
    leagueId,
    status: league.status, // 'pre_draft' | 'drafting' | 'in_season' | 'complete'
    name: league.name,
    avatar: league.avatar || null,
    source: "sleeper",
    standings,
    champion,
    runnerUp,
    games,
    settings: {
      numTeams: league.settings?.num_teams ?? standings.length,
      playoffWeekStart,
      playoffTeams: league.settings?.playoff_teams ?? null,
      rosterPositions: league.roster_positions ?? null,
      scoringSettings: league.scoring_settings ?? null,
    },
    previousLeagueId: league.previous_league_id || null,
  };

  // rosterMeta/ownerMetaByUserId are returned alongside (not persisted as
  // part of the season object itself) so main() can reuse them for the
  // current league's weekly awards and draft info without redundant fetches.
  return { season, rosterMeta, ownerMetaByUserId };
}

// Pulls the current/upcoming draft: countdown target, draft order, and any
// traded picks affecting it. Keepers have no equivalent in Sleeper's API —
// those stay purely manual, merged in by the caller.
async function fetchDraftCentral(leagueId, rosterMeta, ownerMetaByUserId, year) {
  let drafts;
  try {
    drafts = await sleeperGet(`/league/${leagueId}/drafts`);
  } catch (err) {
    console.warn(`  Failed to fetch drafts for league ${leagueId}: ${err.message}`);
    return null;
  }
  if (!drafts || drafts.length === 0) return null;

  const draft = drafts[0]; // leagues normally have exactly one draft per season
  if (!draft) return null;

  let draftOrder = [];
  if (draft.draft_order) {
    draftOrder = Object.entries(draft.draft_order)
      .map(([userId, pick]) => {
        const meta = ownerMetaByUserId.get(userId);
        return { pick, ownerId: meta?.ownerId ?? null, teamName: meta?.teamName ?? "Unknown", managerName: meta?.managerName ?? "Unknown" };
      })
      .sort((a, b) => a.pick - b.pick);
  }

  let tradedPicks = [];
  try {
    const raw = await sleeperGet(`/league/${leagueId}/traded_picks`);
    tradedPicks = (raw || [])
      .filter((p) => String(p.season) === String(year))
      .map((p) => {
        const original = rosterMeta.get(p.roster_id);
        const current = rosterMeta.get(p.owner_id);
        const previous = rosterMeta.get(p.previous_owner_id);
        return {
          round: p.round,
          season: p.season,
          originalTeamName: original?.teamName ?? "Unknown",
          originalOwnerId: original?.ownerId ?? null,
          currentTeamName: current?.teamName ?? "Unknown",
          currentOwnerId: current?.ownerId ?? null,
          previousTeamName: previous?.teamName ?? "Unknown",
          previousOwnerId: previous?.ownerId ?? null,
        };
      })
      .sort((a, b) => a.round - b.round);
  } catch (err) {
    console.warn(`  Failed to fetch traded picks: ${err.message}`);
  }

  return {
    year,
    draftId: draft.draft_id,
    status: draft.status, // 'pre_draft' | 'drafting' | 'complete'
    startTime: draft.start_time ? new Date(draft.start_time).toISOString() : null,
    draftOrder,
    tradedPicks,
  };
}

// Pulls one season's actual pick-by-pick draft results, shaped for a
// round-by-draft-slot grid ("draft board"). Unlike fetchDraftCentral (the
// upcoming draft's countdown/order/trades), this only returns something once
// a draft has actually started — returns null for a season that hasn't
// drafted yet.
async function fetchDraftBoard(leagueId, rosterMeta) {
  let drafts;
  try {
    drafts = await sleeperGet(`/league/${leagueId}/drafts`);
  } catch (err) {
    console.warn(`  Failed to fetch drafts for league ${leagueId}: ${err.message}`);
    return null;
  }
  if (!drafts || drafts.length === 0) return null;

  const draft = drafts[0]; // leagues normally have exactly one draft per season
  if (!draft) return null;

  let picks;
  try {
    picks = await sleeperGet(`/draft/${draft.draft_id}/picks`);
  } catch (err) {
    console.warn(`  Failed to fetch picks for draft ${draft.draft_id}: ${err.message}`);
    return null;
  }
  if (!picks || picks.length === 0) return null; // nothing drafted yet

  // p.roster_id reflects who actually ended up with this pick (the real
  // drafter), which already accounts for any trade -- but p.draft_slot is
  // that roster's *original* fixed column and does NOT move when a pick is
  // traded. Grouping cells by draft_slot would file a traded pick under the
  // original owner's column while labeling it with the actual drafter's
  // name -- a real mismatch, not just a display quirk. Group by ownerId
  // (the real drafter) instead, everywhere, so a cell's column and its
  // label always agree.
  const pickRows = picks.map((p) => {
    const meta = rosterMeta.get(p.roster_id);
    const teamName = meta?.teamName ?? "Unknown";
    const ownerId = meta?.ownerId ?? null;
    // Sleeper includes the drafted player's bio directly on the pick's
    // metadata, so there's no need for the full (~5MB) players directory
    // just to label a draft board.
    const md = p.metadata || {};
    const playerName =
      md.first_name || md.last_name ? `${md.first_name || ""} ${md.last_name || ""}`.trim() : `Player ${p.player_id}`;
    return {
      round: p.round,
      pick: p.pick_no,
      ownerId,
      teamName,
      playerName,
      position: md.position || null,
      nflTeam: md.team || null,
      // This league tracks keepers entirely by hand (draftCentral.keepers),
      // not through Sleeper's own keeper designation, so this will almost
      // always be false -- kept for the rare league/year that does use it.
      // The site cross-references the manual keeper list separately.
      isKeeper: !!p.is_keeper,
    };
  });

  // Column (left-to-right) order: first-appearance order among round 1
  // picks sorted by pick number -- the natural draft order before any
  // snake-round reversal complicates it. Purely cosmetic ordering; the
  // actual grouping key is ownerId, not position.
  const columns = [];
  const seenOwners = new Set();
  const byPickNo = (a, b) => a.pick - b.pick;
  for (const r of [...pickRows.filter((r) => r.round === 1)].sort(byPickNo)) {
    if (r.ownerId == null || seenOwners.has(r.ownerId)) continue;
    seenOwners.add(r.ownerId);
    columns.push({ ownerId: r.ownerId, teamName: r.teamName });
  }
  for (const r of pickRows) {
    if (r.ownerId != null && !seenOwners.has(r.ownerId)) {
      seenOwners.add(r.ownerId);
      columns.push({ ownerId: r.ownerId, teamName: r.teamName });
    }
  }
  const rounds = [...new Set(pickRows.map((r) => r.round))].sort((a, b) => a - b);

  return { draftId: draft.draft_id, status: draft.status, columns, rounds, picks: pickRows };
}

async function main() {
  const existingRaw = await readFile(DATA_PATH, "utf-8").catch(() => null);
  const existing = existingRaw ? JSON.parse(existingRaw) : {};

  const startLeagueId = process.argv[2] || existing.currentLeagueId;
  if (!startLeagueId) {
    console.error(
      "No league ID provided and none found in data/league-data.json (currentLeagueId). " +
        "Pass one: node scripts/fetch-sleeper-data.mjs <leagueId>"
    );
    process.exit(1);
  }

  const managerMap = await loadManagerMap();
  if (managerMap.length === 0) {
    console.warn(
      "  data/manager-map.json is empty — every Sleeper manager will show up under their raw Sleeper " +
        "identity, and historical (Excel-imported) seasons won't merge with them. Fill in the map when ready."
    );
  }

  console.log(`Starting from league ${startLeagueId}, walking history backward...`);

  const seasons = [];
  let currentRosterMeta = null; // rosterMeta/ownerMetaByUserId for startLeagueId specifically, captured below
  let currentOwnerMetaByUserId = null;
  const rosterMetaByYear = new Map(); // every walked season's rosterMeta, not just the current one -- draft boards need it per year
  let cursor = startLeagueId;
  const seen = new Set();

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    console.log(`Fetching season for league ${cursor}...`);
    let result;
    try {
      result = await fetchSeason(cursor, managerMap);
    } catch (err) {
      console.error(`  Failed to fetch league ${cursor}: ${err.message}. Stopping walk here.`);
      break;
    }
    if (!result) {
      console.warn(`  League ${cursor} not found. Stopping walk here.`);
      break;
    }
    const { season, rosterMeta, ownerMetaByUserId } = result;
    if (cursor === startLeagueId) {
      currentRosterMeta = rosterMeta;
      currentOwnerMetaByUserId = ownerMetaByUserId;
    }
    rosterMetaByYear.set(season.year, rosterMeta);
    console.log(`  Season ${season.year}: ${season.standings.length} teams, ${season.games.length} games found.`);
    seasons.push(season);
    cursor = season.previousLeagueId;
  }

  if (seasons.length === 0) {
    console.error(
      `Fetched zero seasons from Sleeper for league ${startLeagueId} — refusing to overwrite ` +
        `${DATA_PATH} (it would wipe out or mislabel whatever data is already there). Check the ` +
        "league ID and network access, then try again."
    );
    process.exit(1);
  }

  seasons.sort((a, b) => b.year - a.year);

  // Manually/Excel-imported historical seasons are the authoritative record
  // (they capture true final placement including playoffs, which Sleeper's
  // regular-season-only roster stats don't) — they win over Sleeper for any
  // year they cover. A "placeholder" season (a stand-in for the current/
  // upcoming year before Sleeper has anything for it yet) is the opposite:
  // it yields the moment real Sleeper data for that year shows up, and is
  // otherwise kept as-is. A leftover "sample" season is always dropped —
  // never real data, never worth preserving.
  const authoritativeSeasons = (existing.seasons || []).filter((s) => s.source === "excel" || s.source === "manual");
  const authoritativeYears = new Set(authoritativeSeasons.map((s) => s.year));
  const sleeperYears = new Set(seasons.map((s) => s.year));
  const keptPlaceholders = (existing.seasons || []).filter(
    (s) => s.source === "placeholder" && !authoritativeYears.has(s.year) && !sleeperYears.has(s.year)
  );
  const keptSleeperSeasons = seasons.filter((s) => !authoritativeYears.has(s.year));

  const allSeasons = [...authoritativeSeasons, ...keptSleeperSeasons, ...keptPlaceholders].sort((a, b) => b.year - a.year);

  // Draft boards: the actual pick-by-pick results for every season Sleeper
  // has a draft for (not just the current one) -- separate from
  // draftCentral below, which is specifically the *upcoming* draft's
  // countdown/order/trades. A year that hasn't drafted yet (or that
  // predates the league's move to Sleeper) just won't have one. Attached
  // before applyCurrentTeamNames so its team names get normalized along
  // with everything else in one pass.
  console.log("Fetching draft boards...");
  for (const s of seasons) {
    const rosterMeta = rosterMetaByYear.get(s.year);
    if (!rosterMeta) continue;
    try {
      const board = await fetchDraftBoard(s.leagueId, rosterMeta);
      if (board) {
        const merged = allSeasons.find((ms) => ms.year === s.year);
        if (merged) merged.draftBoard = board;
      }
    } catch (err) {
      console.warn(`  Failed to fetch draft board for ${s.year}: ${err.message}`);
    }
  }

  // Refresh each manager's current Sleeper team name (from the most current/
  // upcoming league specifically, since that's the truest "current" name),
  // then stamp it across every season — including Excel-imported history and
  // older Sleeper seasons — so team names read consistently everywhere and
  // automatically pick up any rename the next time this runs.
  if (currentRosterMeta) {
    const updates = [];
    for (const meta of currentRosterMeta.values()) {
      if (meta.ownerId && managerMap.some((e) => e.personId === meta.ownerId)) {
        updates.push([meta.ownerId, meta.teamName]);
      }
    }
    await updateCurrentTeamNames(managerMap, updates);
  }
  applyCurrentTeamNames(allSeasons, managerMap);

  const allTime = computeAggregates(allSeasons);

  // Use the most current Sleeper season's avatar as the site logo.
  const currentSeason = seasons.find((s) => s.leagueId === startLeagueId);
  const logoPath = await downloadLeagueLogo(currentSeason?.avatar);

  // Records page shows a "this season" section above the all-time one —
  // same categories (most/fewest points, biggest blowout, closest game,
  // longest win streak), just scoped to the current season's own games
  // instead of the whole league's history. Re-running computeRecords with
  // a single-season array does exactly that for free. Look the season back
  // up in allSeasons (rather than using `currentSeason` directly) so it
  // picks up the post-merge, name-normalized version.
  const currentSeasonMerged = currentSeason ? allSeasons.find((s) => s.year === currentSeason.year) : null;
  const currentSeasonRecords = currentSeasonMerged
    ? { year: currentSeasonMerged.year, ...computeRecords([currentSeasonMerged], computeCareerStandings(allSeasons)) }
    : null;

  // Weekly awards (most/fewest points, biggest margin, top individual
  // player performance) for the most recently completed week of the
  // current season. Never fatal if any part of this fails — we just fall
  // back to whatever was there before, so a bad week doesn't blank the
  // homepage section that only meaningfully changes once a week anyway.
  let weeklyAwards = null;
  if (currentSeason && currentSeason.games.length > 0 && currentRosterMeta) {
    try {
      const latestWeek = Math.max(...currentSeason.games.map((g) => g.week));
      const teamAwards = computeWeekAwards(currentSeason.games, latestWeek);
      if (teamAwards) {
        const playersById = await fetchPlayersDict();
        const topPlayer = await fetchTopPlayerPerformance(startLeagueId, latestWeek, currentRosterMeta, playersById);
        weeklyAwards = { year: currentSeason.year, ...teamAwards, topPlayer };
      }
    } catch (err) {
      console.warn(`  Failed to compute weekly awards: ${err.message}`);
    }
  }

  // Draft Central: countdown/order/traded-picks come from Sleeper. Keepers
  // used to be carried here as a manual `keepers` field, but now live
  // entirely in the standalone data/keepers.csv (same pattern as
  // constitution.md) -- drop any leftover value from before that move.
  let draftCentral = existing.draftCentral || null;
  if (currentSeason && currentRosterMeta && currentOwnerMetaByUserId) {
    try {
      const fetched = await fetchDraftCentral(startLeagueId, currentRosterMeta, currentOwnerMetaByUserId, currentSeason.year);
      if (fetched) {
        draftCentral = fetched;
      }
    } catch (err) {
      console.warn(`  Failed to fetch Draft Central data: ${err.message}`);
    }
  }
  if (draftCentral) draftCentral = { ...draftCentral, keepers: undefined };

  const output = {
    leagueName: existing.leagueName || "Fantasy Football League",
    platform: "sleeper",
    currentLeagueId: startLeagueId,
    isSampleData: false,
    lastUpdated: new Date().toISOString(),
    seasons: allSeasons,
    // Both retired in favor of standalone Markdown files (data/constitution.md,
    // data/proposed-changes.md); drops any leftover value from before that move.
    constitutionText: undefined,
    constitutionUpdates: undefined,
    logoPath: logoPath || existing.logoPath || null,
    weeklyAwards: weeklyAwards || existing.weeklyAwards || null,
    draftCentral,
    allTime,
    currentSeasonRecords,
    notes: existing.notes || [],
  };

  await writeFile(DATA_PATH, JSON.stringify(output, null, 2) + "\n", "utf-8");
  console.log(`Wrote ${allSeasons.length} season(s) to ${DATA_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
