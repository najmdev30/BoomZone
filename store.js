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

const blankStats = () => ({
  matches: 0, wins: 0, losses: 0, elims: 0, deaths: 0, points: 0,
});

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
    const rec = { ...u, stats: blankStats() };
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
      const winner = match.winner_id && match.winner_id === p.player_id;
      if (match.winner_id) {
        if (winner) u.stats.wins += 1; else u.stats.losses += 1;
      }
    }
    this._flush();
  }

  async leaderboard(limit, offset) {
    const rows = Object.values(this.data.users).map((u) => ({
      id: u.id,
      username: u.username,
      points: u.stats.points,
      wins: u.stats.wins,
      losses: u.stats.losses,
      matches: u.stats.matches,
      elims: u.stats.elims,
      deaths: u.stats.deaths,
      win_rate: u.stats.matches > 0 ? u.stats.wins / u.stats.matches : 0,
      winrate: u.stats.matches > 0 ? Math.round((u.stats.wins / u.stats.matches) * 100) : 0,
      player_id: u.id,
    }));
    rows.sort((a, b) => b.points - a.points || b.wins - a.wins || a.username.localeCompare(b.username));
    rows.forEach((r, i) => { r.rank = i + 1; });
    return { rows: rows.slice(offset, offset + limit), total: rows.length };
  }

  async getRank(playerId) {
    const { rows } = await this.leaderboard(1000000, 0);
    const mine = rows.find((r) => r.player_id === playerId);
    if (!mine) return null;
    return { rank: mine.rank, points: mine.points, wins: mine.wins, winrate: mine.winrate, win_rate: mine.win_rate, matches: mine.matches, elims: mine.elims, deaths: mine.deaths };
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
      stats: {
        matches: r.matches || 0, wins: r.wins || 0, losses: r.losses || 0,
        elims: r.elims || 0, deaths: r.deaths || 0, points: r.points || 0,
      },
    };
  }

  async findUserByName(lower) {
    const res = await this.pool.query(
      `SELECT p.*, s.matches, s.wins, s.losses, s.elims, s.deaths, s.points
       FROM players p LEFT JOIN player_stats s ON s.player_id = p.id
       WHERE p.username_lower = $1`, [lower]);
    return res.rows.length ? this._rowToUser(res.rows[0]) : null;
  }

  async findUserById(id) {
    const res = await this.pool.query(
      `SELECT p.*, s.matches, s.wins, s.losses, s.elims, s.deaths, s.points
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
        "INSERT INTO matches(id, mode, arena_id, winner_id, duration_s, config_json, started_at, ended_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [match.id, match.mode, match.arena_id, match.winner_id, match.duration_s,
         JSON.stringify(match.config || {}), match.started_at, match.ended_at]);
      for (const p of participants) {
        await client.query(
          "INSERT INTO match_participants(match_id, player_id, elims, deaths, place, points_gained) VALUES ($1,$2,$3,$4,$5,$6)",
          [match.id, p.player_id, p.elims, p.deaths, p.place, p.points_gained]);
        const isWinner = match.winner_id && match.winner_id === p.player_id;
        await client.query(
          `UPDATE player_stats SET matches = matches + 1, elims = elims + $2, deaths = deaths + $3,
           points = points + $4, wins = wins + $5, losses = losses + $6, updated_at = now()
           WHERE player_id = $1`,
          [p.player_id, p.elims, p.deaths, p.points_gained, isWinner ? 1 : 0,
           (match.winner_id && !isWinner) ? 1 : 0]);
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
      `SELECT p.id AS player_id, p.username, s.points, s.wins, s.losses, s.matches, s.elims, s.deaths,
              CASE WHEN s.matches > 0 THEN ROUND(100.0 * s.wins / s.matches) ELSE 0 END AS winrate
       FROM players p JOIN player_stats s ON s.player_id = p.id
       ORDER BY s.points DESC, s.wins DESC, p.username ASC
       LIMIT $1 OFFSET $2`, [limit, offset]);
    const rows = res.rows.map((r, i) => ({
      rank: offset + i + 1, id: r.player_id, username: r.username, points: r.points,
      wins: r.wins, losses: r.losses, matches: r.matches, elims: r.elims, deaths: r.deaths,
      win_rate: r.matches > 0 ? Number(r.wins) / Number(r.matches) : 0,
      winrate: Number(r.winrate), player_id: r.player_id,
    }));
    return { rows, total: totalRes.rows[0].n };
  }

  async getRank(playerId) {
    const res = await this.pool.query(
      `SELECT COUNT(*)::int + 1 AS rank FROM player_stats WHERE points > (SELECT points FROM player_stats WHERE player_id = $1)`,
      [playerId]);
    const u = await this.findUserById(playerId);
    if (!u) return null;
    return {
      rank: res.rows[0].rank, points: u.stats.points, wins: u.stats.wins,
      winrate: u.stats.matches > 0 ? Math.round((u.stats.wins / u.stats.matches) * 100) : 0,
      win_rate: u.stats.matches > 0 ? u.stats.wins / u.stats.matches : 0,
      matches: u.stats.matches, elims: u.stats.elims, deaths: u.stats.deaths,
    };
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

module.exports = { createStore, blankStats };
