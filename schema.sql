-- Boom Arena / BoomZone database schema — PostgreSQL / Neon.
-- The server also creates/updates these tables automatically on boot
-- (CREATE TABLE IF NOT EXISTS + idempotent ALTER TABLE ... ADD COLUMN
-- IF NOT EXISTS). This file is the reference/migration copy.
-- NEVER put the real connection string in source control or the APK.

CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_lower TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,          -- scrypt hash, never plaintext
  pass_salt TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  character TEXT NOT NULL DEFAULT 'rex',       -- Prompt 06 character id
  country TEXT NOT NULL DEFAULT '',            -- ISO-2 code, '' = unset
  watch_privacy TEXT NOT NULL DEFAULT 'everyone' -- everyone|friends|nobody
);

CREATE TABLE IF NOT EXISTS player_stats (
  player_id TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  matches INT NOT NULL DEFAULT 0,
  wins INT NOT NULL DEFAULT 0,
  losses INT NOT NULL DEFAULT 0,
  elims INT NOT NULL DEFAULT 0,
  deaths INT NOT NULL DEFAULT 0,
  points INT NOT NULL DEFAULT 0,    -- legacy points (kept for compatibility)
  rating INT NOT NULL DEFAULT 1000, -- ELO-style rating (primary ranking)
  current_streak INT NOT NULL DEFAULT 0,
  xp INT NOT NULL DEFAULT 0,        -- cosmetic progression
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
  ended_at TIMESTAMPTZ,
  replay_json JSONB                 -- Prompt 09 event/position recording
);

CREATE TABLE IF NOT EXISTS match_participants (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  elims INT NOT NULL DEFAULT 0,
  deaths INT NOT NULL DEFAULT 0,
  place INT NOT NULL DEFAULT 0,
  points_gained INT NOT NULL DEFAULT 0,
  rating_delta INT NOT NULL DEFAULT 0,
  xp_gained INT NOT NULL DEFAULT 0,
  PRIMARY KEY (match_id, player_id)
);

-- Prompt 09: friendships (directed pending rows; accepted stored once;
-- 'blocked' rows are directed blocker -> blocked).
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

-- Prompt 09: competitive seasons (points computed from matches window).
CREATE TABLE IF NOT EXISTS seasons (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',   -- active|ended
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT 'system'
);

-- Prompt 09: tournaments (single-elimination bracket rows).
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

-- Global leaderboard (rating DESC, points DESC, wins DESC, username ASC):
-- SELECT p.username, s.rating, s.points, s.wins, s.matches, s.elims
-- FROM players p JOIN player_stats s ON s.player_id = p.id
-- ORDER BY s.rating DESC, s.points DESC, s.wins DESC, p.username ASC LIMIT 50;
