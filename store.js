"use strict";
// Storage layer for Boom Arena (Prompt 05).
//
// Two interchangeable backends behind one async interface:
//  - PgStore:   Neon PostgreSQL (or any Postgres) via DATABASE_URL.
//               Tables are created from db/schema.sql on first boot.
//  - JsonStore: local JSON file. DEVELOPMENT/TESTING ONLY — do not use
//               in production (no concurrency safety, ephemeral on
//               most hosts). Selected automatically when DATABASE_URL
//               is unset so the whole system is testable offline.
//
// The database connection string lives ONLY in server environment
// variables. It is never sent to clients and never compiled into the
// Android app.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const blankStats = () => ({
  matches: 0, wins: 0, losses: 0, elims: 0, deaths: 0, points: 0,
  rating: 1000, current_streak: 0, xp: 0, updated_at: null,
});

// Level curve (cosmetic progression only): L1 at 0xp, L2 at 100, L3 at 400...
const xpLevel = (xp) => Math.floor(Math.sqrt(Math.max(0, xp || 0) / 100)) + 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  pass_salt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS player_stats (
  player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  matches INT NOT NULL DEFAULT 0,
  wins INT NOT NULL DEFAULT 0,
  losses INT NOT NULL DEFAULT 0,
  elims INT NOT NULL DEFAULT 0,
  deaths INT NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_player ON sessions(player_id);
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  arena_id TEXT NOT NULL,
  winner_id TEXT,
  duration_s INT NOT NULL DEFAULT 0,
  config_json JSONB NOT NULL DEFAULT '{}',
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS match_participants (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  elims INT NOT NULL DEFAULT 0,
  deaths INT NOT NULL DEFAULT 0,
  place INT NOT NULL DEFAULT 0,
  points_gained INT NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, player_id)
);

-- ===== Prompt 06-10 additions (idempotent migrations) =====
ALTER TABLE players ADD COLUMN IF NOT EXISTS character TEXT NOT NULL DEFAULT 'rex';
ALTER TABLE players ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT '';
ALTER TABLE players ADD COLUMN IF NOT EXISTS watch_privacy TEXT NOT NULL DEFAULT 'everyone';
ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS rating INT NOT NULL DEFAULT 1000;
ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS current_streak INT NOT NULL DEFAULT 0;
ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS xp INT NOT NULL DEFAULT 0;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS replay_json JSONB;
ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS rating_delta INT NOT NULL DEFAULT 0;
ALTER TABLE match_participants ADD COLUMN IF NOT EXISTS xp_gained INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS friendships (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  addressee_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending|accepted|blocked
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(requester_id, addressee_id)
);
CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON friendships(addressee_id);

CREATE TABLE IF NOT EXISTS seasons (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active|ended
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT 'system'
);

CREATE TABLE IF NOT EXISTS tournaments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'dm',
  max_players INT NOT NULL DEFAULT 8,
  status TEXT NOT NULL DEFAULT 'open',     -- open|running|finished
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS tournament_entries (
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  seed INT NOT NULL DEFAULT 0,
  PRIMARY KEY (tournament_id, player_id)
);
CREATE TABLE IF NOT EXISTS tournament_matches (
  id TEXT PRIMARY KEY,
  tournament_id TEXT NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
  round INT NOT NULL DEFAULT 1,
  slot INT NOT NULL DEFAULT 0,
  player_a TEXT,
  player_b TEXT,
  winner_id TEXT,
  match_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending|ready|done
  next_match_id TEXT,
  next_slot TEXT
);
CREATE INDEX IF NOT EXISTS idx_tm_tournament ON tournament_matches(tournament_id);
`;

// ------------------------------------------------------------------ JSON

class JsonStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { users: {}, matches: [], sessions: {} };
    this.kind = "json";
  }

  async init() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      this.data = JSON.parse(raw);
    } catch (_e) {
      this.data = { users: {}, matches: [], sessions: {} };
    }
    if (!this.data.users) this.data.users = {};
    if (!this.data.matches) this.data.matches = [];
    if (!this.data.sessions) this.data.sessions = {};
    if (!this.data.friendships) this.data.friendships = [];
    if (!this.data.seasons) this.data.seasons = [];
    if (!this.data.tournaments) this.data.tournaments = [];
    if (!this.data.tournament_entries) this.data.tournament_entries = [];
    if (!this.data.tournament_matches) this.data.tournament_matches = [];
    // Backfill Prompt 06 fields on records created before this upgrade.
    for (const u of Object.values(this.data.users)) {
      if (!u.character) u.character = "rex";
      if (u.country == null) u.country = "";
      if (!u.watch_privacy) u.watch_privacy = "everyone";
      u.stats = { ...blankStats(), ...(u.stats || {}) };
    }
  }

  _flush() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.filePath);
  }

  _userByLower(lower) {
    for (const u of Object.values(this.data.users)) {
      if (u.username_lower === lower) return u;
    }
    return null;
  }

  async findUserByName(lower) { return this._userByLower(lower); }
  async findUserById(id) { return this.data.users[id] || null; }

  async createUser(u) {
    const rec = { character: "rex", country: "", watch_privacy: "everyone", ...u, stats: blankStats() };
    this.data.users[u.id] = rec;
    this._flush();
    return rec;
  }

  async setSession(tokenHash, playerId, expiresAt) {
    this.data.sessions[tokenHash] = { player_id: playerId, expires_at: expiresAt };
    this._flush();
  }

  async getSessionPlayerId(tokenHash) {
    const s = this.data.sessions[tokenHash];
    if (!s) return null;
    if (Date.parse(s.expires_at) < Date.now()) {
      delete this.data.sessions[tokenHash];
      this._flush();
      return null;
    }
    return s.player_id;
  }

  async recordMatch(match, participants) {
    this.data.matches.push({ ...match, participants });
    for (const p of participants) {
      const u = this.data.users[p.player_id];
      if (!u) continue;
      u.stats.matches += 1;
      u.stats.elims += p.elims;
      u.stats.deaths += p.deaths;
      u.stats.points += p.points_gained;
      u.stats.rating = Math.max(100, (u.stats.rating || 1000) + (p.rating_delta || 0));
      u.stats.xp = (u.stats.xp || 0) + (p.xp_gained || 0);
      const winner = match.winner_id && match.winner_id === p.player_id;
      if (match.winner_id) {
        if (winner) { u.stats.wins += 1; u.stats.current_streak = (u.stats.current_streak || 0) + 1; }
        else { u.stats.losses += 1; u.stats.current_streak = 0; }
      }
      u.stats.updated_at = new Date().toISOString();
    }
    this._flush();
  }

  async leaderboard(limit, offset) {
    const rows = Object.values(this.data.users).map((u) => ({
      id: u.id,
      username: u.username,
      character: u.character || "rex",
      country: u.country || "",
      rating: u.stats.rating || 1000,
      points: u.stats.points,
      wins: u.stats.wins,
      losses: u.stats.losses,
      matches: u.stats.matches,
      elims: u.stats.elims,
      deaths: u.stats.deaths,
      current_streak: u.stats.current_streak || 0,
      xp: u.stats.xp || 0,
      level: xpLevel(u.stats.xp || 0),
      win_rate: u.stats.matches > 0 ? u.stats.wins / u.stats.matches : 0,
      winrate: u.stats.matches > 0 ? Math.round((u.stats.wins / u.stats.matches) * 100) : 0,
      player_id: u.id,
    }));
    rows.sort((a, b) => b.rating - a.rating || b.points - a.points || b.wins - a.wins || a.username.localeCompare(b.username));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { rows: rows.slice(offset, offset + limit), total: rows.length };
  }

  async getRank(playerId) {
    const { rows } = await this.leaderboard(1000000, 0);
    const mine = rows.find((r) => r.player_id === playerId);
    if (!mine) return null;
    return { rank: mine.rank, rating: mine.rating, points: mine.points, wins: mine.wins, winrate: mine.winrate, win_rate: mine.win_rate, matches: mine.matches, elims: mine.elims, deaths: mine.deaths, current_streak: mine.current_streak, xp: mine.xp, level: mine.level, character: mine.character, country: mine.country };
  }


  // ------------------------------------------------ Prompt 06-10: profile
  async setCharacter(id, character) {
    const u = this.data.users[id]; if (!u) return false;
    u.character = character; this._flush(); return true;
  }
  async setCountry(id, country) {
    const u = this.data.users[id]; if (!u) return false;
    u.country = country; this._flush(); return true;
  }
  async setWatchPrivacy(id, privacy) {
    const u = this.data.users[id]; if (!u) return false;
    u.watch_privacy = privacy; this._flush(); return true;
  }

  _rankedRows() {
    const rows = Object.values(this.data.users).map((u) => ({
      id: u.id, username: u.username, character: u.character || "rex",
      country: u.country || "", watch_privacy: u.watch_privacy || "everyone",
      created_at: u.created_at || null,
      rating: u.stats.rating || 1000, points: u.stats.points,
      wins: u.stats.wins, losses: u.stats.losses, matches: u.stats.matches,
      elims: u.stats.elims, deaths: u.stats.deaths,
      current_streak: u.stats.current_streak || 0,
      xp: u.stats.xp || 0, level: xpLevel(u.stats.xp || 0),
      updated_at: u.stats.updated_at || null,
      win_rate: u.stats.matches > 0 ? u.stats.wins / u.stats.matches : 0,
    }));
    rows.sort((a, b) => b.rating - a.rating || b.points - a.points || b.wins - a.wins || a.username.localeCompare(b.username));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return rows;
  }

  async listPlayers({ search = "", country = "", sort = "rating", limit = 50, offset = 0 } = {}) {
    let rows = this._rankedRows();
    if (search) {
      const q = String(search).toLowerCase();
      rows = rows.filter((r) => r.username.toLowerCase().includes(q));
    }
    if (country) rows = rows.filter((r) => r.country === country);
    const by = {
      rating: (a, b) => a.rank - b.rank,
      wins: (a, b) => b.wins - a.wins || a.rank - b.rank,
      win_rate: (a, b) => b.win_rate - a.win_rate || b.matches - a.matches || a.rank - b.rank,
      points: (a, b) => b.points - a.points || a.rank - b.rank,
      recent: (a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")) || a.rank - b.rank,
      name: (a, b) => a.username.localeCompare(b.username),
    }[sort] || ((a, b) => a.rank - b.rank);
    rows.sort(by);
    return { rows: rows.slice(offset, offset + limit), total: rows.length };
  }

  async getProfile(id) {
    return this._rankedRows().find((r) => r.id === id) || null;
  }

  // ------------------------------------------------------- friendships
  _pairRows(a, b) {
    return this.data.friendships.filter((f) =>
      (f.requester_id === a && f.addressee_id === b) ||
      (f.requester_id === b && f.addressee_id === a));
  }
  async areFriends(a, b) {
    return this._pairRows(a, b).some((f) => f.status === "accepted");
  }
  async isBlockedBetween(a, b) {
    return this._pairRows(a, b).some((f) => f.status === "blocked");
  }
  async friendRequest(a, b) {
    if (a === b) return { ok: false, msg: "Cannot friend yourself." };
    const rows = this._pairRows(a, b);
    if (rows.some((f) => f.status === "blocked")) return { ok: false, msg: "Blocked." };
    if (rows.some((f) => f.status === "accepted")) return { ok: true, state: "accepted" };
    const mine = rows.find((f) => f.requester_id === a && f.status === "pending");
    if (mine) return { ok: true, state: "pending" };
    const theirs = rows.find((f) => f.requester_id === b && f.status === "pending");
    if (theirs) { theirs.status = "accepted"; theirs.updated_at = new Date().toISOString(); this._flush(); return { ok: true, state: "accepted" }; }
    this.data.friendships.push({
      id: crypto.randomUUID(), requester_id: a, addressee_id: b,
      status: "pending", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    this._flush();
    return { ok: true, state: "pending" };
  }
  async friendRespond(requester, addressee, accept) {
    const row = this.data.friendships.find((f) =>
      f.requester_id === requester && f.addressee_id === addressee && f.status === "pending");
    if (!row) return false;
    if (accept) { row.status = "accepted"; row.updated_at = new Date().toISOString(); }
    else this.data.friendships = this.data.friendships.filter((f) => f !== row);
    this._flush();
    return true;
  }
  async friendCancel(requester, addressee) {
    const before = this.data.friendships.length;
    this.data.friendships = this.data.friendships.filter((f) =>
      !(f.requester_id === requester && f.addressee_id === addressee && f.status === "pending"));
    this._flush();
    return this.data.friendships.length !== before;
  }
  async friendRemove(a, b) {
    const before = this.data.friendships.length;
    this.data.friendships = this.data.friendships.filter((f) => f.status !== "accepted" || !this._pairRows(a, b).includes(f));
    this._flush();
    return this.data.friendships.length !== before;
  }
  async friendBlock(blocker, blocked) {
    this.data.friendships = this.data.friendships.filter((f) => !this._pairRows(blocker, blocked).includes(f));
    this.data.friendships.push({
      id: crypto.randomUUID(), requester_id: blocker, addressee_id: blocked,
      status: "blocked", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    });
    this._flush();
    return true;
  }
  async friendUnblock(blocker, blocked) {
    const before = this.data.friendships.length;
    this.data.friendships = this.data.friendships.filter((f) =>
      !(f.requester_id === blocker && f.addressee_id === blocked && f.status === "blocked"));
    this._flush();
    return this.data.friendships.length !== before;
  }
  async listFriendships(userId) {
    return this.data.friendships
      .filter((f) => f.requester_id === userId || f.addressee_id === userId)
      .map((f) => ({
        id: f.id, status: f.status,
        other_id: f.requester_id === userId ? f.addressee_id : f.requester_id,
        direction: f.requester_id === userId ? "out" : "in",
        created_at: f.created_at,
      }));
  }

  // ------------------------------------------------------------- seasons
  async createSeason(rec) {
    for (const s of this.data.seasons) {
      if (s.status === "active") { s.status = "ended"; s.ended_at = rec.started_at; }
    }
    this.data.seasons.push(rec);
    this._flush();
    return rec;
  }
  async listSeasons() {
    return [...this.data.seasons].sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
  }
  async seasonRanking(seasonId, limit = 50, offset = 0) {
    const season = this.data.seasons.find((x) => x.id === seasonId);
    if (!season) return { rows: [], total: 0, season: null };
    const start = Date.parse(season.started_at);
    const end = season.ended_at ? Date.parse(season.ended_at) : Infinity;
    const rows = Object.values(this.data.users).map((u) => {
      let pts = 0, played = 0, wins = 0;
      for (const m of this.data.matches) {
        const t = Date.parse(m.ended_at || m.started_at || "");
        if (!(t >= start && t < end)) continue;
        const part = (m.participants || []).find((x) => x.player_id === u.id);
        if (!part) continue;
        pts += part.points_gained || 0;
        played += 1;
        if (m.winner_id === u.id) wins += 1;
      }
      return {
        id: u.id, username: u.username, character: u.character || "rex",
        country: u.country || "", season_points: pts, matches: played, wins,
        rating: u.stats.rating || 1000,
      };
    }).filter((r) => r.matches > 0);
    rows.sort((a, b) => b.season_points - a.season_points || b.wins - a.wins || a.username.localeCompare(b.username));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { rows: rows.slice(offset, offset + limit), total: rows.length, season };
  }

  // ---------------------------------------------------------- tournaments
  async createTournament(rec) {
    this.data.tournaments.push(rec); this._flush(); return rec;
  }
  async getTournament(id) {
    const t = this.data.tournaments.find((x) => x.id === id);
    if (!t) return null;
    return {
      ...t,
      entries: this.data.tournament_entries.filter((e) => e.tournament_id === id)
        .sort((a, b) => a.seed - b.seed).map((e) => ({ player_id: e.player_id, seed: e.seed })),
      matches: this.data.tournament_matches.filter((m) => m.tournament_id === id)
        .sort((a, b) => a.round - b.round || a.slot - b.slot),
    };
  }
  async listTournaments() {
    return [...this.data.tournaments].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  }
  async addTournamentEntry(tid, pid, seed) {
    if (this.data.tournament_entries.some((e) => e.tournament_id === tid && e.player_id === pid)) return false;
    this.data.tournament_entries.push({ tournament_id: tid, player_id: pid, seed });
    this._flush(); return true;
  }
  async removeTournamentEntry(tid, pid) {
    const before = this.data.tournament_entries.length;
    this.data.tournament_entries = this.data.tournament_entries.filter((e) => !(e.tournament_id === tid && e.player_id === pid));
    this._flush(); return this.data.tournament_entries.length !== before;
  }
  async listTournamentEntries(tid) {
    return this.data.tournament_entries.filter((e) => e.tournament_id === tid).sort((a, b) => a.seed - b.seed);
  }
  async setTournamentStatus(tid, status) {
    const t = this.data.tournaments.find((x) => x.id === tid);
    if (!t) return false;
    t.status = status; this._flush(); return true;
  }
  async createTournamentMatches(rows) {
    for (const r of rows) this.data.tournament_matches.push(r);
    this._flush(); return rows;
  }
  async updateTournamentMatch(mid, fields) {
    const m = this.data.tournament_matches.find((x) => x.id === mid);
    if (!m) return false;
    Object.assign(m, fields); this._flush(); return true;
  }
  async getTournamentMatch(mid) {
    return this.data.tournament_matches.find((x) => x.id === mid) || null;
  }
  async listTournamentMatches(tid) {
    return this.data.tournament_matches.filter((m) => m.tournament_id === tid)
      .sort((a, b) => a.round - b.round || a.slot - b.slot);
  }

  // ------------------------------------------------- history + replay
  async matchHistory(userId, limit = 20, offset = 0) {
    const mine = [];
    for (const m of this.data.matches) {
      const part = (m.participants || []).find((x) => x.player_id === userId);
      if (!part) continue;
      mine.push({
        match_id: m.id, mode: m.mode, arena_id: m.arena_id, winner_id: m.winner_id,
        duration_s: m.duration_s, ended_at: m.ended_at || null,
        place: part.place, elims: part.elims, deaths: part.deaths,
        points_gained: part.points_gained, rating_delta: part.rating_delta || 0,
        xp_gained: part.xp_gained || 0,
        participants: (m.participants || []).map((x) => x.player_id),
        has_replay: !!m.replay,
      });
    }
    mine.sort((a, b) => String(b.ended_at || "").localeCompare(String(a.ended_at || "")));
    return { rows: mine.slice(offset, offset + limit), total: mine.length };
  }
  async getMatchReplay(matchId) {
    const m = this.data.matches.find((x) => x.id === matchId);
    return (m && m.replay) || null;
  }

  async endSeason(id) {
    const x = this.data.seasons.find((s2) => s2.id === id && s2.status === "active");
    if (!x) return false;
    x.status = "ended"; x.ended_at = new Date().toISOString(); this._flush(); return true;
  }

  async close() {}
}

// -------------------------------------------------------------------- PG

class PgStore {
  constructor(databaseUrl) {
    this.kind = "postgres";
    const { Pool } = require("pg");
    const needsSsl = /sslmode=require/.test(databaseUrl) || /neon\.tech/.test(databaseUrl);
    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 5,
    });
  }

  async init() {
    await this.pool.query(SCHEMA_SQL);
  }

  _rowToUser(r) {
    if (!r) return null;
    return {
      id: r.id, username: r.username, username_lower: r.username_lower,
      pass_hash: r.pass_hash, pass_salt: r.pass_salt,
      created_at: r.created_at,
      character: r.character || "rex", country: r.country || "",
      watch_privacy: r.watch_privacy || "everyone",
      stats: {
        matches: r.matches || 0, wins: r.wins || 0, losses: r.losses || 0,
        elims: r.elims || 0, deaths: r.deaths || 0, points: r.points || 0,
        rating: r.rating == null ? 1000 : r.rating,
        current_streak: r.current_streak || 0, xp: r.xp || 0,
      },
    };
  }

  async findUserByName(lower) {
    const res = await this.pool.query(
      `SELECT p.*, s.matches, s.wins, s.losses, s.elims, s.deaths, s.points, s.rating, s.current_streak, s.xp
       FROM players p LEFT JOIN player_stats s ON s.player_id = p.id
       WHERE p.username_lower = $1`, [lower]);
    return res.rows.length ? this._rowToUser(res.rows[0]) : null;
  }

  async findUserById(id) {
    const res = await this.pool.query(
      `SELECT p.*, s.matches, s.wins, s.losses, s.elims, s.deaths, s.points, s.rating, s.current_streak, s.xp
       FROM players p LEFT JOIN player_stats s ON s.player_id = p.id
       WHERE p.id = $1`, [id]);
    return res.rows.length ? this._rowToUser(res.rows[0]) : null;
  }

  async createUser(u) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO players(id, username, username_lower, pass_hash, pass_salt) VALUES ($1,$2,$3,$4,$5)",
        [u.id, u.username, u.username_lower, u.pass_hash, u.pass_salt]);
      await client.query("INSERT INTO player_stats(player_id) VALUES ($1)", [u.id]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
    return this.findUserById(u.id);
  }

  async setSession(tokenHash, playerId, expiresAt) {
    await this.pool.query(
      `INSERT INTO sessions(token_hash, player_id, expires_at) VALUES ($1,$2,$3)
       ON CONFLICT (token_hash) DO UPDATE SET player_id = EXCLUDED.player_id, expires_at = EXCLUDED.expires_at`,
      [tokenHash, playerId, expiresAt]);
  }

  async getSessionPlayerId(tokenHash) {
    const res = await this.pool.query(
      "SELECT player_id FROM sessions WHERE token_hash = $1 AND expires_at > now()", [tokenHash]);
    return res.rows.length ? res.rows[0].player_id : null;
  }

  async recordMatch(match, participants) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO matches(id, mode, arena_id, winner_id, duration_s, config_json, started_at, ended_at, replay_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        [match.id, match.mode, match.arena_id, match.winner_id, match.duration_s,
         JSON.stringify(match.config || {}), match.started_at, match.ended_at,
         match.replay ? JSON.stringify(match.replay) : null]);
      for (const p of participants) {
        await client.query(
          "INSERT INTO match_participants(match_id, player_id, elims, deaths, place, points_gained, rating_delta, xp_gained) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [match.id, p.player_id, p.elims, p.deaths, p.place, p.points_gained, p.rating_delta || 0, p.xp_gained || 0]);
        const isWinner = match.winner_id && match.winner_id === p.player_id;
        await client.query(
          `UPDATE player_stats SET matches = matches + 1, elims = elims + $2, deaths = deaths + $3,
           points = points + $4, wins = wins + $5, losses = losses + $6,
           rating = GREATEST(100, rating + $7), xp = xp + $8,
           current_streak = CASE WHEN $9 THEN current_streak + 1 WHEN $10 THEN 0 ELSE current_streak END,
           updated_at = now()
           WHERE player_id = $1`,
          [p.player_id, p.elims, p.deaths, p.points_gained, isWinner ? 1 : 0,
           (match.winner_id && !isWinner) ? 1 : 0,
           p.rating_delta || 0, p.xp_gained || 0, !!isWinner, !!match.winner_id]);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async leaderboard(limit, offset) {
    const totalRes = await this.pool.query("SELECT COUNT(*)::int AS n FROM players");
    const res = await this.pool.query(
      `SELECT p.id AS player_id, p.username, p.character, p.country, s.rating, s.current_streak, s.xp,
              s.points, s.wins, s.losses, s.matches, s.elims, s.deaths,
              CASE WHEN s.matches > 0 THEN ROUND(100.0 * s.wins / s.matches) ELSE 0 END AS winrate
       FROM players p JOIN player_stats s ON s.player_id = p.id
       ORDER BY s.rating DESC, s.points DESC, s.wins DESC, p.username ASC
       LIMIT $1 OFFSET $2`, [limit, offset]);
    const rows = res.rows.map((r, i) => ({
      rank: offset + i + 1, id: r.player_id, username: r.username,
      character: r.character || "rex", country: r.country || "",
      rating: r.rating, points: r.points,
      wins: r.wins, losses: r.losses, matches: r.matches, elims: r.elims, deaths: r.deaths,
      current_streak: r.current_streak, xp: r.xp, level: xpLevel(r.xp),
      win_rate: r.matches > 0 ? Number(r.wins) / Number(r.matches) : 0,
      winrate: Number(r.winrate), player_id: r.player_id,
    }));
    return { rows, total: totalRes.rows[0].n };
  }

  async getRank(playerId) {
    const res = await this.pool.query(
      `SELECT COUNT(*)::int + 1 AS rank FROM player_stats s
       WHERE s.rating > (SELECT rating FROM player_stats WHERE player_id = $1)
          OR (s.rating = (SELECT rating FROM player_stats WHERE player_id = $1)
              AND s.points > (SELECT points FROM player_stats WHERE player_id = $1))`,
      [playerId]);
    const u = await this.findUserById(playerId);
    if (!u) return null;
    return {
      rank: res.rows[0].rank, rating: u.stats.rating, points: u.stats.points, wins: u.stats.wins,
      winrate: u.stats.matches > 0 ? Math.round((u.stats.wins / u.stats.matches) * 100) : 0,
      win_rate: u.stats.matches > 0 ? u.stats.wins / u.stats.matches : 0,
      matches: u.stats.matches, elims: u.stats.elims, deaths: u.stats.deaths,
      current_streak: u.stats.current_streak, xp: u.stats.xp, level: xpLevel(u.stats.xp),
      character: u.character, country: u.country,
    };
  }


  // ------------------------------------------------ Prompt 06-10: profile
  async setCharacter(id, character) {
    const r = await this.pool.query("UPDATE players SET character = $2 WHERE id = $1", [id, character]);
    return r.rowCount > 0;
  }
  async setCountry(id, country) {
    const r = await this.pool.query("UPDATE players SET country = $2 WHERE id = $1", [id, country]);
    return r.rowCount > 0;
  }
  async setWatchPrivacy(id, privacy) {
    const r = await this.pool.query("UPDATE players SET watch_privacy = $2 WHERE id = $1", [id, privacy]);
    return r.rowCount > 0;
  }

  _iso(v) { return v instanceof Date ? v.toISOString() : (v || null); }
  _playerRow(r) {
    return {
      id: r.id, username: r.username, character: r.character || "rex",
      country: r.country || "", watch_privacy: r.watch_privacy || "everyone",
      created_at: this._iso(r.created_at),
      rating: r.rating == null ? 1000 : Number(r.rating), points: Number(r.points || 0),
      wins: Number(r.wins || 0), losses: Number(r.losses || 0), matches: Number(r.matches || 0),
      elims: Number(r.elims || 0), deaths: Number(r.deaths || 0),
      current_streak: Number(r.current_streak || 0),
      xp: Number(r.xp || 0), level: xpLevel(Number(r.xp || 0)),
      updated_at: this._iso(r.updated_at),
      rank: r.rank == null ? null : Number(r.rank),
      win_rate: r.matches > 0 ? Number(r.wins) / Number(r.matches) : 0,
    };
  }

  async listPlayers({ search = "", country = "", sort = "rating", limit = 50, offset = 0 } = {}) {
    const sortSql = {
      rating: "rank ASC",
      wins: "wins DESC, rank ASC",
      win_rate: "(CASE WHEN matches > 0 THEN wins::float / matches ELSE 0 END) DESC, matches DESC, rank ASC",
      points: "points DESC, rank ASC",
      recent: "updated_at DESC NULLS LAST, rank ASC",
      name: "username ASC",
    }[sort] || "rank ASC";
    const base = `FROM players p LEFT JOIN player_stats s ON s.player_id = p.id`;
    const where = `WHERE ($1 = '' OR p.username ILIKE '%' || $1 || '%') AND ($2 = '' OR p.country = $2)`;
    const countRes = await this.pool.query(`SELECT COUNT(*)::int AS n ${base} ${where}`, [search, country]);
    const res = await this.pool.query(
      `WITH ranked AS (
         SELECT p.id, p.username, p.character, p.country, p.watch_privacy, p.created_at,
                s.rating, s.points, s.wins, s.losses, s.matches, s.elims, s.deaths,
                s.current_streak, s.xp, s.updated_at,
                ROW_NUMBER() OVER (ORDER BY s.rating DESC, s.points DESC, s.wins DESC, p.username ASC) AS rank
         ${base}
       )
       SELECT * FROM ranked
       WHERE ($1 = '' OR username ILIKE '%' || $1 || '%') AND ($2 = '' OR country = $2)
       ORDER BY ${sortSql} LIMIT $3 OFFSET $4`,
      [search, country, limit, offset]);
    return { rows: res.rows.map((r) => this._playerRow(r)), total: countRes.rows[0].n };
  }

  async getProfile(id) {
    const res = await this.pool.query(
      `SELECT p.id, p.username, p.character, p.country, p.watch_privacy, p.created_at,
              s.rating, s.points, s.wins, s.losses, s.matches, s.elims, s.deaths,
              s.current_streak, s.xp, s.updated_at
       FROM players p LEFT JOIN player_stats s ON s.player_id = p.id WHERE p.id = $1`, [id]);
    if (!res.rows.length) return null;
    const row = this._playerRow(res.rows[0]);
    const rank = await this.getRank(id);
    row.rank = rank ? rank.rank : null;
    return row;
  }

  // ------------------------------------------------------- friendships
  async _pairRows(a, b) {
    const r = await this.pool.query(
      "SELECT * FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)",
      [a, b]);
    return r.rows;
  }
  async areFriends(a, b) {
    return (await this._pairRows(a, b)).some((f) => f.status === "accepted");
  }
  async isBlockedBetween(a, b) {
    return (await this._pairRows(a, b)).some((f) => f.status === "blocked");
  }
  async friendRequest(a, b) {
    if (a === b) return { ok: false, msg: "Cannot friend yourself." };
    const rows = await this._pairRows(a, b);
    if (rows.some((f) => f.status === "blocked")) return { ok: false, msg: "Blocked." };
    if (rows.some((f) => f.status === "accepted")) return { ok: true, state: "accepted" };
    if (rows.some((f) => f.requester_id === a && f.status === "pending")) return { ok: true, state: "pending" };
    const theirs = rows.find((f) => f.requester_id === b && f.status === "pending");
    if (theirs) {
      await this.pool.query("UPDATE friendships SET status = 'accepted', updated_at = now() WHERE id = $1", [theirs.id]);
      return { ok: true, state: "accepted" };
    }
    await this.pool.query(
      "INSERT INTO friendships(id, requester_id, addressee_id, status) VALUES ($1,$2,$3,'pending')",
      [crypto.randomUUID(), a, b]);
    return { ok: true, state: "pending" };
  }
  async friendRespond(requester, addressee, accept) {
    if (accept) {
      const r = await this.pool.query(
        "UPDATE friendships SET status = 'accepted', updated_at = now() WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
        [requester, addressee]);
      return r.rowCount > 0;
    }
    const r = await this.pool.query(
      "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [requester, addressee]);
    return r.rowCount > 0;
  }
  async friendCancel(requester, addressee) {
    const r = await this.pool.query(
      "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'pending'",
      [requester, addressee]);
    return r.rowCount > 0;
  }
  async friendRemove(a, b) {
    const r = await this.pool.query(
      "DELETE FROM friendships WHERE status = 'accepted' AND ((requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1))",
      [a, b]);
    return r.rowCount > 0;
  }
  async friendBlock(blocker, blocked) {
    await this.pool.query(
      "DELETE FROM friendships WHERE (requester_id = $1 AND addressee_id = $2) OR (requester_id = $2 AND addressee_id = $1)",
      [blocker, blocked]);
    await this.pool.query(
      "INSERT INTO friendships(id, requester_id, addressee_id, status) VALUES ($1,$2,$3,'blocked')",
      [crypto.randomUUID(), blocker, blocked]);
    return true;
  }
  async friendUnblock(blocker, blocked) {
    const r = await this.pool.query(
      "DELETE FROM friendships WHERE requester_id = $1 AND addressee_id = $2 AND status = 'blocked'",
      [blocker, blocked]);
    return r.rowCount > 0;
  }
  async listFriendships(userId) {
    const r = await this.pool.query(
      `SELECT id, status, created_at,
              CASE WHEN requester_id = $1 THEN addressee_id ELSE requester_id END AS other_id,
              CASE WHEN requester_id = $1 THEN 'out' ELSE 'in' END AS direction
       FROM friendships WHERE requester_id = $1 OR addressee_id = $1`, [userId]);
    return r.rows.map((x) => ({ ...x, created_at: this._iso(x.created_at) }));
  }

  // ------------------------------------------------------------- seasons
  async createSeason(rec) {
    await this.pool.query(
      "UPDATE seasons SET status = 'ended', ended_at = $2 WHERE status = 'active'", [rec.started_at]);
    await this.pool.query(
      "INSERT INTO seasons(id, name, status, started_at, ended_at, created_by) VALUES ($1,$2,$3,$4,$5,$6)",
      [rec.id, rec.name, rec.status || "active", rec.started_at, rec.ended_at || null, rec.created_by || "system"]);
    return rec;
  }
  async listSeasons() {
    const r = await this.pool.query("SELECT * FROM seasons ORDER BY started_at DESC");
    return r.rows.map((x) => ({ ...x, started_at: this._iso(x.started_at), ended_at: this._iso(x.ended_at) }));
  }
  async seasonRanking(seasonId, limit = 50, offset = 0) {
    const sres = await this.pool.query("SELECT * FROM seasons WHERE id = $1", [seasonId]);
    if (!sres.rows.length) return { rows: [], total: 0, season: null };
    const season = { ...sres.rows[0], started_at: this._iso(sres.rows[0].started_at), ended_at: this._iso(sres.rows[0].ended_at) };
    const res = await this.pool.query(
      `SELECT p.id, p.username, p.character, p.country, s.rating,
              COALESCE(SUM(mp.points_gained), 0)::int AS season_points,
              COUNT(mp.match_id)::int AS matches,
              SUM(CASE WHEN m.winner_id = p.id THEN 1 ELSE 0 END)::int AS wins
       FROM players p
       JOIN match_participants mp ON mp.player_id = p.id
       JOIN matches m ON m.id = mp.match_id
       LEFT JOIN player_stats s ON s.player_id = p.id
       WHERE m.ended_at >= $1 AND ($2::timestamptz IS NULL OR m.ended_at < $2)
       GROUP BY p.id, p.username, p.character, p.country, s.rating
       ORDER BY season_points DESC, wins DESC, p.username ASC`,
      [season.started_at, season.ended_at]);
    const rows = res.rows.map((r, i) => ({
      id: r.id, username: r.username, character: r.character || "rex", country: r.country || "",
      season_points: r.season_points, matches: r.matches, wins: r.wins,
      rating: r.rating == null ? 1000 : Number(r.rating), rank: i + 1,
    }));
    return { rows: rows.slice(offset, offset + limit), total: rows.length, season };
  }

  // ---------------------------------------------------------- tournaments
  async createTournament(rec) {
    await this.pool.query(
      "INSERT INTO tournaments(id, name, mode, max_players, status, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [rec.id, rec.name, rec.mode, rec.max_players, rec.status || "open", rec.created_by, rec.created_at]);
    return rec;
  }
  async getTournament(id) {
    const tres = await this.pool.query("SELECT * FROM tournaments WHERE id = $1", [id]);
    if (!tres.rows.length) return null;
    const t = { ...tres.rows[0], created_at: this._iso(tres.rows[0].created_at) };
    const eres = await this.pool.query(
      "SELECT e.player_id, e.seed, p.username FROM tournament_entries e JOIN players p ON p.id = e.player_id WHERE e.tournament_id = $1 ORDER BY e.seed ASC", [id]);
    const mres = await this.pool.query(
      "SELECT * FROM tournament_matches WHERE tournament_id = $1 ORDER BY round ASC, slot ASC", [id]);
    return { ...t, entries: eres.rows.map((e) => ({ player_id: e.player_id, seed: e.seed, username: e.username })), matches: mres.rows };
  }
  async listTournaments() {
    const r = await this.pool.query(
      `SELECT t.*, (SELECT COUNT(*)::int FROM tournament_entries e WHERE e.tournament_id = t.id) AS entries_count
       FROM tournaments t ORDER BY t.created_at DESC`);
    return r.rows.map((x) => ({ ...x, created_at: this._iso(x.created_at), entries_count: Number(x.entries_count) }));
  }
  async addTournamentEntry(tid, pid, seed) {
    const r = await this.pool.query(
      "INSERT INTO tournament_entries(tournament_id, player_id, seed) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
      [tid, pid, seed]);
    return r.rowCount > 0;
  }
  async removeTournamentEntry(tid, pid) {
    const r = await this.pool.query("DELETE FROM tournament_entries WHERE tournament_id = $1 AND player_id = $2", [tid, pid]);
    return r.rowCount > 0;
  }
  async listTournamentEntries(tid) {
    const r = await this.pool.query(
      "SELECT player_id, seed FROM tournament_entries WHERE tournament_id = $1 ORDER BY seed ASC", [tid]);
    return r.rows;
  }
  async setTournamentStatus(tid, status) {
    const r = await this.pool.query("UPDATE tournaments SET status = $2 WHERE id = $1", [tid, status]);
    return r.rowCount > 0;
  }
  async createTournamentMatches(rows) {
    for (const m of rows) {
      await this.pool.query(
        "INSERT INTO tournament_matches(id, tournament_id, round, slot, player_a, player_b, winner_id, match_id, status, next_match_id, next_slot) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [m.id, m.tournament_id, m.round, m.slot, m.player_a || null, m.player_b || null, m.winner_id || null, m.match_id || null, m.status, m.next_match_id || null, m.next_slot || null]);
    }
    return rows;
  }
  async updateTournamentMatch(mid, fields) {
    const allowed = ["player_a", "player_b", "winner_id", "match_id", "status"];
    const sets = [], vals = [mid];
    for (const k of allowed) {
      if (k in fields) { vals.push(fields[k]); sets.push(k + " = $" + vals.length); }
    }
    if (!sets.length) return false;
    const r = await this.pool.query("UPDATE tournament_matches SET " + sets.join(", ") + " WHERE id = $1", vals);
    return r.rowCount > 0;
  }
  async getTournamentMatch(mid) {
    const r = await this.pool.query("SELECT * FROM tournament_matches WHERE id = $1", [mid]);
    return r.rows.length ? r.rows[0] : null;
  }
  async listTournamentMatches(tid) {
    const r = await this.pool.query(
      "SELECT * FROM tournament_matches WHERE tournament_id = $1 ORDER BY round ASC, slot ASC", [tid]);
    return r.rows;
  }

  // ------------------------------------------------- history + replay
  async matchHistory(userId, limit = 20, offset = 0) {
    const countRes = await this.pool.query(
      "SELECT COUNT(*)::int AS n FROM match_participants WHERE player_id = $1", [userId]);
    const res = await this.pool.query(
      `SELECT m.id AS match_id, m.mode, m.arena_id, m.winner_id, m.duration_s, m.ended_at,
              mp.place, mp.elims, mp.deaths, mp.points_gained, mp.rating_delta, mp.xp_gained,
              (m.replay_json IS NOT NULL) AS has_replay,
              (SELECT array_agg(mp2.player_id) FROM match_participants mp2 WHERE mp2.match_id = m.id) AS participants
       FROM matches m JOIN match_participants mp ON mp.match_id = m.id
       WHERE mp.player_id = $1
       ORDER BY m.ended_at DESC NULLS LAST LIMIT $2 OFFSET $3`, [userId, limit, offset]);
    return {
      rows: res.rows.map((r) => ({ ...r, ended_at: this._iso(r.ended_at) })),
      total: countRes.rows[0].n,
    };
  }
  async getMatchReplay(matchId) {
    const r = await this.pool.query("SELECT replay_json FROM matches WHERE id = $1", [matchId]);
    return r.rows.length ? (r.rows[0].replay_json || null) : null;
  }

  async endSeason(id) {
    const r = await this.pool.query(
      "UPDATE seasons SET status = 'ended', ended_at = now() WHERE id = $1 AND status = 'active'", [id]);
    return r.rowCount > 0;
  }

  async close() { await this.pool.end(); }
}

// ---------------------------------------------------------------- factory

async function createStore() {
  const url = process.env.DATABASE_URL;
  if (url) {
    const store = new PgStore(url);
    await store.init();
    console.log("[store] PostgreSQL (DATABASE_URL set)");
    return store;
  }
  const filePath = process.env.STORE_PATH || path.join(__dirname, "data", "store.json");
  const store = new JsonStore(filePath);
  await store.init();
  console.log("[store] JSON file (development only):", filePath);
  return store;
}

module.exports = { createStore, blankStats, xpLevel };
