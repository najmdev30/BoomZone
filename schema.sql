-- Boom Arena database schema (Prompt 05) — PostgreSQL / Neon.
-- The server also creates these tables automatically on boot when
-- DATABASE_URL is set (CREATE TABLE IF NOT EXISTS). This file is the
-- reference/migration copy for manual setup and future migrations.
-- NEVER put the real connection string in source control or the APK.

CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,          -- scrypt hash, never plaintext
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
  points INT NOT NULL DEFAULT 0,    -- ranking points (leaderboard)
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,      -- SHA-256 of the client token
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_player ON sessions(player_id);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,               -- 'dm' | 'lms'
  arena_id TEXT NOT NULL,
  winner_id TEXT,                   -- NULL for draws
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

-- Global leaderboard (points DESC, wins DESC, username ASC):
-- SELECT p.username, s.points, s.wins, s.matches, s.elims
-- FROM players p JOIN player_stats s ON s.player_id = p.id
-- ORDER BY s.points DESC, s.wins DESC, p.username ASC LIMIT 50;
