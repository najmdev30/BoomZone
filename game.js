"use strict";
// Authoritative match simulation (Prompt 05).
//
// The server owns ALL gameplay truth: player positions (clients send
// only input intents), bomb placement validation, fuse timing,
// explosion calculation from the server's arena state, damage,
// deaths, power-up drops/pickups and match results. Clients render
// what the server broadcasts (events + 30 Hz snapshots) and never
// decide outcomes. This is the anti-cheat boundary: a modified
// client can lie about its input direction, but it cannot teleport,
// exceed bomb capacity, fake a kill, or forge a match result.
//
// Fixed 30 Hz simulation tick, snapshots every tick (30 Hz). Movement uses the
// same grid rules as the Godot client (48px tiles, 14px half-extent
// hitbox, destructibles/solids block, bombs block unless you are
// already overlapping their cell — the walk-off-your-own-bomb rule).
const crypto = require("crypto");

const TILE = 48;
const TICK_S = 1 / 45; // Brick 10: 45 Hz simulation + snapshots
const SNAPSHOT_EVERY = 1;
const BASE_SPEED_TILES = 3.4;
const HALF_EXTENT = 14;
const BOMB_FUSE_S = 2.0;
const FLAME_S = 0.45;
const POWERUP_DROP_CHANCE = 0.28;
const POWERUP_LIFETIME_S = 15;
const RESPAWN_S = 2.0;
const INVULN_S = 2.0;
const SEAT_GRACE_S = 45;
const PLAYER_COLORS = ["#4da3ff", "#ff5a4d", "#52d273", "#c084fc"];
const POWERUP_KINDS = ["bomb_up", "range_up", "speed_up", "shield", "super_bomb", "sticky_bomb", "chain_bomb", "remote_bomb"];

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const key = (x, y) => x + "," + y;
const parseKey = (k) => { const [x, y] = k.split(",").map(Number); return [x, y]; };
const cellCenter = (x, y) => ({ x: x * TILE + TILE / 2, y: y * TILE + TILE / 2 });

// Builds the authoritative grid for an arena definition. Mirrors the
// Godot ArenaGrid rules (including seeded classic generation) so the
// layout sent to clients matches the simulation tile for tile.
function buildLayout(def, seed) {
  const solids = new Set();
  const destructibles = new Set();
  const vents = []; // {x, y, kind: 'vent'|'flare'} timed hazards
  let cols = 0, rows = 0;
  let playerSpawns = [];
  if (def.map) {
    rows = def.map.length;
    cols = def.map[0].length;
    const extraSpawns = [];
    def.map.forEach((line, y) => {
      for (let x = 0; x < line.length; x += 1) {
        const ch = line[x];
        if (ch === "#" || ch === "P") solids.add(key(x, y));
        else if (ch === "X") destructibles.add(key(x, y));
        else if (ch === "S") playerSpawns.push([x, y]);
        else if (ch === "s") extraSpawns.push([x, y]);
        else if (ch === "V") vents.push({ x, y, kind: "vent" });
        else if (ch === "!") vents.push({ x, y, kind: "flare" });
      }
    });
    playerSpawns = playerSpawns.concat(extraSpawns);
  } else {
    cols = def.cols; rows = def.rows;
    const density = def.density != null ? def.density : 0.65;
    const rng = mulberry32(seed);
    const spawn = (def.markers && def.markers.player_spawns && def.markers.player_spawns[0]) || [1, 1];
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const border = x === 0 || y === 0 || x === cols - 1 || y === rows - 1;
        const pillar = x % 2 === 0 && y % 2 === 0;
        const safe = (x === spawn[0] && y === spawn[1])
          || (x === spawn[0] + 1 && y === spawn[1])
          || (x === spawn[0] && y === spawn[1] + 1);
        if (border || pillar) solids.add(key(x, y));
        else if (safe) { /* empty */ }
        else if (rng() < density) destructibles.add(key(x, y));
      }
    }
    if (def.markers && def.markers.player_spawns) {
      playerSpawns = def.markers.player_spawns.map((p) => [p[0], p[1]]);
      // Marker cells are always walkable (mirrors the Godot client).
      const groups = ["player_spawns", "enemy_spawns", "team_a_spawns", "team_b_spawns", "control_points"];
      for (const g of groups) {
        for (const p of def.markers[g] || []) destructibles.delete(key(p[0], p[1]));
      }
      if (def.markers.flag_a) destructibles.delete(key(def.markers.flag_a[0], def.markers.flag_a[1]));
      if (def.markers.flag_b) destructibles.delete(key(def.markers.flag_b[0], def.markers.flag_b[1]));
    }
  }
  if (Array.isArray(def.vents)) {
    for (const v of def.vents) vents.push({ x: v[0], y: v[1], kind: v[2] || "vent" });
  }
  if (playerSpawns.length === 0) playerSpawns = [[1, 1]];
  return { cols, rows, solids, destructibles, playerSpawns, vents };
}

class Match {
  constructor({ id, mode, arenaDef, config, seed, players, onEnd }) {
    this.id = id;
    this.mode = mode;
    this.arenaId = arenaDef.id;
    this.config = config || {};
    this.seed = seed;
    this.rng = mulberry32(seed ^ 0x9e3779b9);
    this.layout = buildLayout(arenaDef, seed);
    this.slide = Number(arenaDef.slide) || 0;
    this.vents = this.layout.vents || [];
    this.onEnd = onEnd;
    this.time = 0;
    this.tickCount = 0;
    this.ended = false;
    this.timer = null;
    this.bombs = new Map(); // id -> bomb
    this.bombsByCell = new Map(); // "x,y" -> bomb
    this.flames = []; // {cells:Set, expiresAt, ownerId}
    this.powerups = new Map(); // id -> powerup
    this.players = new Map(); // userId -> player state
    this.durationLimit = this.mode === "dm"
      ? clampInt(this.config.duration_s, 30, 600, 120)
      : 900;
    this.elimTarget = this.mode === "dm" ? clampInt(this.config.elim_target, 1, 25, 5) : Infinity;
    // Brick 11: team scoring (humans vs system bots).
    this.teams = !!this.config.teams;

    players.forEach((p, i) => {
      const spawn = this.layout.playerSpawns[i % this.layout.playerSpawns.length];
      const c = cellCenter(spawn[0], spawn[1]);
      this.players.set(p.userId, {
        id: p.userId, name: p.name, slot: i, color: PLAYER_COLORS[i % PLAYER_COLORS.length],
        character: p.character || "rex", country: p.country || "", rating: p.rating || 1000,
        conn: p.conn, connected: true, disconnectAt: 0, gone: false,
        x: c.x, y: c.y, inputX: 0, inputY: 0, dirX: 0, dirY: 1,
        alive: true, score: 0, deaths: 0,
        capacityBonus: 0, rangeBonus: 0, speedBonus: 0, shield: 0, super: 0, bombType: "standard", vx: 0, vy: 0,
        activeBombs: new Set(), spawnIdx: i, respawnAt: 0, invulnUntil: 0,
        team: p.team === 1 ? 1 : 0, bot: !!p.bot,
        botTimer: 0, botTarget: null, botFleeDir: null, botFleeUntil: 0, botBombCd: 0,
      });
    });
    this.spectators = new Map(); // conn -> userId (Prompt 08)
    this.pendingBooms = [];      // delayed chain secondaries
    this.replay = {
      v: 1, mode: this.mode, arena_id: this.arenaId, seed: this.seed,
      players: [...this.players.values()].sort((a, b) => a.slot - b.slot).map((p) => ({
        id: p.id, name: p.name, character: p.character, country: p.country, color: p.color, slot: p.slot,
      })),
      layout: this.layoutForClient(),
      events: [], snaps: [],
    };
  }

  // ---------------------------------------------------------- transport

  _send(playerState, obj) {
    if (playerState && playerState.conn && playerState.connected && playerState.conn.readyState === 1) {
      try { playerState.conn.send(JSON.stringify(obj)); } catch (_e) { /* drop */ }
    }
  }

  broadcast(obj) {
    for (const p of this.players.values()) this._send(p, obj);
    for (const conn of this.spectators.keys()) {
      if (conn && conn.readyState === 1) {
        try { conn.send(JSON.stringify(obj)); } catch (_e) { /* drop */ }
      }
    }
  }

  addSpectator(conn, userId) {
    if (!conn) return false;
    this.spectators.set(conn, userId);
    return true;
  }

  removeSpectator(conn) {
    this.spectators.delete(conn);
  }

  spectatorCount() {
    return this.spectators.size;
  }

  event(name, data) {
    if (this.replay && this.replay.events.length < 6000) {
      try {
        this.replay.events.push({ tick: this.tickCount, time: +this.time.toFixed(2), event: name, ...JSON.parse(JSON.stringify(data || {})) });
      } catch (_e) { /* non-serializable payload: skip recording */ }
    }
    this.broadcast({ t: "event", event: name, ...data });
  }

  // ---------------------------------------------------------- lifecycle

  start() {
    this.timer = setInterval(() => this._tick(), TICK_S * 1000);
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  layoutForClient() {
    return {
      cols: this.layout.cols, rows: this.layout.rows,
      solids: [...this.layout.solids].map(parseKey),
      destructibles: [...this.layout.destructibles].map(parseKey),
      spawns: this.layout.playerSpawns,
      vents: (this.layout.vents || []).map((v) => ({ x: v.x, y: v.y, kind: v.kind })),
      slide: this.slide || 0,
    };
  }

  playerList() {
    return [...this.players.values()].sort((a, b) => a.slot - b.slot).map((p) => ({
      id: p.id, name: p.name, slot: p.slot, color: p.color,
      character: p.character, country: p.country, rating: p.rating,
      team: p.team || 0, bot: !!p.bot,
    }));
  }

  setDisconnected(userId) {
    const p = this.players.get(userId);
    if (!p) return;
    p.connected = false;
    p.conn = null;
    p.disconnectAt = this.time;
  }

  attachConn(userId, conn) {
    const p = this.players.get(userId);
    if (!p) return false;
    p.conn = conn;
    p.connected = true;
    p.disconnectAt = 0;
    return true;
  }

  forfeit(userId) {
    const p = this.players.get(userId);
    if (!p || p.gone) return;
    p.gone = true;
    if (p.alive) {
      p.alive = false;
      p.deaths += 1;
      this.event("player_died", { id: p.id, killer_id: null, forfeit: true });
      this._afterDeath(p, null);
    }
  }

  setInput(userId, x, y) {
    const p = this.players.get(userId);
    if (!p) return;
    let ix = Number(x) || 0, iy = Number(y) || 0;
    const mag = Math.hypot(ix, iy);
    if (mag > 1) { ix /= mag; iy /= mag; }
    p.inputX = ix; p.inputY = iy;
    if (Math.abs(ix) > 0.01 || Math.abs(iy) > 0.01) {
      if (Math.abs(ix) > Math.abs(iy)) { p.dirX = Math.sign(ix); p.dirY = 0; }
      else { p.dirX = 0; p.dirY = Math.sign(iy); }
    }
  }

  placeBomb(userId) {
    const p = this.players.get(userId);
    if (!p || this.ended || !p.alive || p.gone) return;
    const capacity = 2 + p.capacityBonus;
    if (p.activeBombs.size >= capacity) return;
    const [cx, cy] = this._cellOf(p.x, p.y);
    const ck = key(cx, cy);
    if (this.layout.solids.has(ck) || this.layout.destructibles.has(ck)) return;
    if (this.bombsByCell.has(ck)) return;
    let kind = "standard";
    let fuse = BOMB_FUSE_S;
    let range = 2 + p.rangeBonus;
    if (p.super > 0) {
      kind = "super"; range += 2; p.super = 0;
    } else if (p.bombType && p.bombType !== "standard") {
      kind = p.bombType;
      p.bombType = "standard";
      if (kind === "sticky") { fuse = 3.0; range += 1; }
      else if (kind === "remote") { fuse = Infinity; }
    }
    const bomb = {
      id: crypto.randomBytes(6).toString("hex"),
      cell: [cx, cy], ownerId: p.id, range, special: kind === "super", kind,
      fuseAt: this.time + fuse,
    };
    this.bombs.set(bomb.id, bomb);
    this.bombsByCell.set(ck, bomb);
    p.activeBombs.add(bomb.id);
    this.event("bomb_placed", {
      id: bomb.id, cell: bomb.cell, owner_id: p.id,
      fuse_ms: kind === "remote" ? -1 : Math.round(fuse * 1000), range, special: kind === "super", kind,
    });
  }

  detonateRemote(userId) {
    for (const b of this.bombs.values()) {
      if (b.ownerId === userId && b.kind === "remote") {
        b.fuseAt = Math.min(b.fuseAt, this.time + 0.05);
      }
    }
  }

  // ------------------------------------------------------------- helpers

  _cellOf(x, y) {
    return [Math.floor(x / TILE), Math.floor(y / TILE)];
  }

  _overlapCells(x, y) {
    const cells = [];
    const x0 = Math.floor((x - HALF_EXTENT) / TILE), x1 = Math.floor((x + HALF_EXTENT) / TILE);
    const y0 = Math.floor((y - HALF_EXTENT) / TILE), y1 = Math.floor((y + HALF_EXTENT) / TILE);
    for (let cy = y0; cy <= y1; cy += 1) {
      for (let cx = x0; cx <= x1; cx += 1) cells.push([cx, cy]);
    }
    return cells;
  }

  _canStandAt(p, nx, ny) {
    const curOverlap = new Set(this._overlapCells(p.x, p.y).map(([x, y]) => key(x, y)));
    for (const [cx, cy] of this._overlapCells(nx, ny)) {
      const ck = key(cx, cy);
      if (this.layout.solids.has(ck) || this.layout.destructibles.has(ck)) return false;
      if (this.bombsByCell.has(ck) && !curOverlap.has(ck)) return false;
    }
    return true;
  }

  _movePlayer(p, dt) {
    const speed = (BASE_SPEED_TILES + p.speedBonus) * TILE;
    let ix = p.inputX, iy = p.inputY;
    if (Math.abs(ix) > Math.abs(iy)) { iy = 0; } else { ix = 0; }
    const mag = Math.hypot(ix, iy);
    if (mag > 0) { ix /= mag; iy /= mag; }
    if (this.slide > 0) {
      // Icy/slippery floor: velocity eases toward the wish velocity
      // instead of snapping to it (glide + momentum on release).
      const responsiveness = 2.0 + 9.0 * (1.0 - Math.min(0.85, this.slide));
      const k = Math.min(1, dt * responsiveness);
      p.vx = (p.vx || 0) + (ix * speed - (p.vx || 0)) * k;
      p.vy = (p.vy || 0) + (iy * speed - (p.vy || 0)) * k;
      const nx = p.x + p.vx * dt;
      if (this._canStandAt(p, nx, p.y)) p.x = nx; else p.vx = 0;
      const ny = p.y + p.vy * dt;
      if (this._canStandAt(p, p.x, ny)) p.y = ny; else p.vy = 0;
      return;
    }
    if (ix === 0 && iy === 0) return;
    const nx = p.x + ix * speed * dt;
    if (this._canStandAt(p, nx, p.y)) p.x = nx;
    const ny = p.y + iy * speed * dt;
    if (this._canStandAt(p, p.x, ny)) p.y = ny;
  }

  _explosionCells(origin, range) {
    const [ox, oy] = origin;
    const cells = [[ox, oy]];
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dy] of dirs) {
      for (let s = 1; s <= range; s += 1) {
        const cx = ox + dx * s, cy = oy + dy * s;
        if (cx < 0 || cy < 0 || cx >= this.layout.cols || cy >= this.layout.rows) break;
        const ck = key(cx, cy);
        if (this.layout.solids.has(ck)) break;
        cells.push([cx, cy]);
        if (this.layout.destructibles.has(ck)) break;
      }
    }
    return cells;
  }

  _detonate(bomb) {
    this.bombs.delete(bomb.id);
    this.bombsByCell.delete(key(bomb.cell[0], bomb.cell[1]));
    const owner = this.players.get(bomb.ownerId);
    if (owner) owner.activeBombs.delete(bomb.id);
    this._explodeAt(bomb.cell, bomb.range, bomb.ownerId);
    if (bomb.kind === "chain") {
      for (const end of this._armEndCells(bomb.cell, bomb.range)) {
        this.pendingBooms.push({ at: this.time + 0.25, cell: end, range: 1, ownerId: bomb.ownerId });
      }
    }
  }

  _armEndCells(origin, range) {
    const [ox, oy] = origin;
    const ends = [];
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let last = [ox, oy];
      for (let step = 1; step <= range; step += 1) {
        const cx = ox + dx * step, cy = oy + dy * step;
        if (cx < 0 || cy < 0 || cx >= this.layout.cols || cy >= this.layout.rows) break;
        const ck = key(cx, cy);
        if (this.layout.solids.has(ck)) break;
        last = [cx, cy];
        if (this.layout.destructibles.has(ck)) break;
      }
      if (last[0] !== ox || last[1] !== oy) ends.push(last);
    }
    return ends;
  }

  _explodeAt(origin, range, ownerId) {
    const cells = this._explosionCells(origin, range);
    const destroyed = [];
    for (const [cx, cy] of cells) {
      const ck = key(cx, cy);
      if (this.layout.destructibles.has(ck)) {
        this.layout.destructibles.delete(ck);
        destroyed.push([cx, cy]);
      }
    }
    // Chain reactions (sticky bombs are insulated from chain ignition).
    for (const [cx, cy] of cells) {
      const other = this.bombsByCell.get(key(cx, cy));
      if (other && other.kind !== "sticky") {
        other.fuseAt = Math.min(other.fuseAt, this.time + 0.12);
      }
    }
    this.flames.push({
      cells: new Set(cells.map(([x, y]) => key(x, y))),
      expiresAt: this.time + FLAME_S, ownerId,
    });
    if (destroyed.length) this.event("block_destroyed", { cells: destroyed });
    this.event("explosion", { cells, origin, owner_id: ownerId });
    for (const [cx, cy] of destroyed) {
      if (this.rng() < POWERUP_DROP_CHANCE) this._spawnPowerup(cx, cy);
    }
    return cells;
  }

  _spawnPowerup(cx, cy) {
    const kinds = POWERUP_KINDS;
    const kind = kinds[Math.floor(this.rng() * kinds.length)];
    const pu = {
      id: crypto.randomBytes(6).toString("hex"),
      kind, cell: [cx, cy], expiresAt: this.time + POWERUP_LIFETIME_S,
    };
    this.powerups.set(pu.id, pu);
    this.event("powerup_spawned", { id: pu.id, kind, cell: pu.cell });
  }

  _applyPowerup(p, kind) {
    switch (kind) {
      case "bomb_up": p.capacityBonus = Math.min(4, p.capacityBonus + 1); break;
      case "range_up": p.rangeBonus = Math.min(3, p.rangeBonus + 1); break;
      case "speed_up": p.speedBonus = Math.min(1.8, p.speedBonus + 0.6); break;
      case "shield": p.shield = 1; break;
      case "super_bomb": p.super = 1; break;
      case "sticky_bomb": p.bombType = "sticky"; break;
      case "chain_bomb": p.bombType = "chain"; break;
      case "remote_bomb": p.bombType = "remote"; break;
      default: break;
    }
  }

  _damage(p, ownerId) {
    if (!p.alive || p.gone || this.time < p.invulnUntil) return;
    if (p.shield > 0) {
      p.shield = 0;
      p.invulnUntil = this.time + 1.0;
      this.event("shield_pop", { id: p.id });
      return;
    }
    p.alive = false;
    p.deaths += 1;
    p.respawnAt = this.mode === "dm" ? this.time + RESPAWN_S : 0;
    let killer = null;
    if (ownerId && ownerId !== p.id) {
      killer = this.players.get(ownerId) || null;
      if (killer) killer.score += 1;
    }
    this.event("player_died", { id: p.id, killer_id: killer ? killer.id : null });
    this._afterDeath(p, killer);
  }

  _afterDeath(_victim, killer) {
    if (this.mode === "dm") {
      if (this.teams && killer) {
        let teamScore = 0;
        for (const q of this.players.values()) if (q.team === killer.team) teamScore += q.score;
        if (teamScore >= this.elimTarget) {
          let best = null;
          for (const q of this.players.values()) {
            if (q.team === killer.team && (!best || q.score > best.score)) best = q;
          }
          this._end(best ? best.id : killer.id);
          return;
        }
      }
      if (killer && killer.score >= this.elimTarget) { this._end(killer.id); return; }
      // A forfeit/disconnect-grace expiry can leave only one player
      // in the room — end the match instead of idling forever.
      let remaining = 0, last = null;
      for (const p of this.players.values()) {
        if (!p.gone) { remaining += 1; last = p; }
      }
      if (remaining <= 1 && this.players.size > 1) this._end(last ? last.id : null);
    } else if (this.mode === "lms") this._checkLmsEnd();
  }

  _aliveCount() {
    let n = 0;
    for (const p of this.players.values()) if (p.alive && !p.gone) n += 1;
    return n;
  }

  _checkLmsEnd() {
    if (this.ended) return;
    if (this._aliveCount() <= 1) {
      let winner = null;
      for (const p of this.players.values()) if (p.alive && !p.gone) winner = p.id;
      this._end(winner);
    }
  }

  _end(winnerId) {
    if (this.ended) return;
    this.ended = true;
    this.stop();
    const standings = [...this.players.values()]
      .sort((a, b) => (b.score - a.score) || (a.deaths - b.deaths) || (a.slot - b.slot))
      .map((p, i) => {
        const won = winnerId && p.id === winnerId;
        return {
          id: p.id, name: p.name, place: i + 1,
          elims: p.score, deaths: p.deaths, winner: won,
          points_gained: (won ? 100 : 10) + p.score * 5,
        };
      });
    if (winnerId) {
      // Winner is always place 1 (score/deaths ordering only ranks the rest).
      standings.sort((a, b) => (b.winner ? 1 : 0) - (a.winner ? 1 : 0) || a.place - b.place);
      standings.forEach((s, i) => { s.place = i + 1; });
    }
    // ELO-style rating + XP (computed here, server-side only; the
    // store applies deltas so clients can never forge numbers).
    const n = standings.length;
    const ratingOf = new Map([...this.players.values()].map((p) => [p.id, p.rating || 1000]));
    const ratingSum = [...ratingOf.values()].reduce((a, b) => a + b, 0);
    for (const s of standings) {
      const R = ratingOf.get(s.id) || 1000;
      const avgOthers = n > 1 ? (ratingSum - R) / (n - 1) : R;
      const expected = 1 / (1 + Math.pow(10, (avgOthers - R) / 400));
      let score;
      if (!winnerId) score = 0.5;
      else if (s.winner) score = 1;
      else score = 0.5 * (1 - (s.place - 1) / Math.max(1, n - 1));
      s.rating_delta = Math.round(32 * (score - expected));
      s.rating = R;
      s.rating_after = Math.max(100, R + s.rating_delta);
      s.xp_gained = 10 + s.elims * 10 + (s.winner ? 50 : 0);
    }
    const result = {
      id: this.id,
      mode: this.mode, arena_id: this.arenaId, winner_id: winnerId,
      duration_s: Math.round(this.time),
      standings,
    };
    if (this.teams && winnerId && this.players.get(winnerId)) {
      result.team_winner = this.players.get(winnerId).team || 0;
    }
    this.broadcast({ t: "match_end", result });
    if (this.onEnd) {
      try { this.onEnd({ ...result, replay: this.replay }); } catch (e) { console.error("[match] onEnd failed", e); }
    }
  }


  // Brick 11: system bot AI. Bots are ordinary player states without
  // a connection; every tick they just feed setInput/placeBomb like
  // a client would, so all physics/rules stay server-authoritative.
  _botThink(p) {
    const now = this.time;
    p.botTimer -= TICK_S;
    p.botBombCd -= TICK_S;
    const blocked = (x, y) => x < 0 || y < 0 || x >= this.layout.cols || y >= this.layout.rows
      || this.layout.solids.has(key(x, y)) || this.layout.destructibles.has(key(x, y));
    const [pcx, pcy] = this._cellOf(p.x, p.y);
    if (p.botFleeUntil > now && p.botFleeDir) {
      this.setInput(p.id, p.botFleeDir[0], p.botFleeDir[1]);
      return;
    }
    if (p.botTimer > 0) return;
    p.botTimer = 0.14 + this.rng() * 0.12;
    // Retarget when idle/at target or target became blocked.
    if (!p.botTarget || blocked(p.botTarget[0], p.botTarget[1])
        || (pcx === p.botTarget[0] && pcy === p.botTarget[1])) {
      let target = null;
      let bestD = 1e9;
      for (const q of this.players.values()) {
        if (q.id === p.id || !q.alive || q.gone) continue;
        if (this.teams && q.team === p.team) continue;
        const [qx, qy] = this._cellOf(q.x, q.y);
        const d = Math.abs(qx - pcx) + Math.abs(qy - pcy);
        if (d < bestD) { bestD = d; target = [qx, qy]; }
      }
      if (!target) target = [pcx, pcy];
      if (this.rng() < 0.3) {
        const opts = [];
        for (const [ox, oy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
          if (!blocked(pcx + ox, pcy + oy)) opts.push([pcx + ox, pcy + oy]);
        }
        if (opts.length) target = opts[Math.floor(this.rng() * opts.length)];
      }
      p.botTarget = target;
    }
    const tx = p.botTarget[0], ty = p.botTarget[1];
    const dx = tx - pcx, dy = ty - pcy;
    const dirs = [];
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (dx !== 0) dirs.push([Math.sign(dx), 0]);
      if (dy !== 0) dirs.push([0, Math.sign(dy)]);
    } else {
      if (dy !== 0) dirs.push([0, Math.sign(dy)]);
      if (dx !== 0) dirs.push([Math.sign(dx), 0]);
    }
    let ix = 0, iy = 0;
    for (const [vx, vy] of dirs) {
      if (!blocked(pcx + vx, pcy + vy)) { ix = vx; iy = vy; break; }
    }
    if (!ix && !iy) {
      const opts = [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([vx, vy]) => !blocked(pcx + vx, pcy + vy));
      if (opts.length) { const o = opts[Math.floor(this.rng() * opts.length)]; ix = o[0]; iy = o[1]; }
    }
    this.setInput(p.id, ix, iy);
    if (p.botBombCd > 0) return;
    const range = 2 + p.rangeBonus;
    let wantBomb = false;
    for (const q of this.players.values()) {
      if (q.id === p.id || !q.alive || q.gone) continue;
      if (this.teams && q.team === p.team) continue;
      const [qx, qy] = this._cellOf(q.x, q.y);
      if (qx === pcx && Math.abs(qy - pcy) <= range) {
        let clear = true;
        for (let yy = Math.min(pcy, qy) + 1; yy < Math.max(pcy, qy); yy++) if (blocked(pcx, yy)) { clear = false; break; }
        if (clear) { wantBomb = true; break; }
      }
      if (qy === pcy && Math.abs(qx - pcx) <= range) {
        let clear = true;
        for (let xx = Math.min(pcx, qx) + 1; xx < Math.max(pcx, qx); xx++) if (blocked(xx, pcy)) { clear = false; break; }
        if (clear) { wantBomb = true; break; }
      }
    }
    if (!wantBomb) {
      for (const [vx, vy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        if (this.layout.destructibles.has(key(pcx + vx, pcy + vy))) { wantBomb = true; break; }
      }
    }
    if (wantBomb && !this.bombsByCell.has(key(pcx, pcy))) {
      const esc = [[1, 0], [-1, 0], [0, 1], [0, -1]].find(([vx, vy]) => !blocked(pcx + vx, pcy + vy));
      if (esc) {
        this.placeBomb(p.id);
        p.botBombCd = 1.2;
        p.botFleeDir = esc;
        p.botFleeUntil = now + 0.8;
      }
    }
  }

  // ---------------------------------------------------------------- tick

  _tick() {
    if (this.ended) return;
    this.time += TICK_S;
    this.tickCount += 1;

    // Disconnect grace / forfeit.
    for (const p of this.players.values()) {
      if (!p.connected && !p.gone && p.disconnectAt > 0 && this.time - p.disconnectAt > SEAT_GRACE_S) {
        this.forfeit(p.id);
      }
    }
    if (this.ended) return;

    for (const p of this.players.values()) {
      if (!p.alive || p.gone) continue;
      if (p.bot) this._botThink(p);
      this._movePlayer(p, TICK_S);
    }

    // Bombs.
    // Delayed chain secondaries.
    for (let i = this.pendingBooms.length - 1; i >= 0; i -= 1) {
      const pb = this.pendingBooms[i];
      if (pb.at <= this.time) {
        this.pendingBooms.splice(i, 1);
        this._explodeAt(pb.cell, pb.range, pb.ownerId);
      }
    }
    for (const bomb of [...this.bombs.values()]) {
      if (bomb.fuseAt <= this.time) this._detonate(bomb);
    }

    // Flames lifetime + damage.
    this.flames = this.flames.filter((f) => f.expiresAt > this.time);
    if (this.flames.length) {
      for (const p of this.players.values()) {
        if (!p.alive || p.gone) continue;
        const cells = this._overlapCells(p.x, p.y);
        for (const f of this.flames) {
          if (cells.some(([cx, cy]) => f.cells.has(key(cx, cy)))) {
            this._damage(p, f.ownerId);
            break;
          }
        }
        if (this.ended) return;
      }
    }

    // Timed hazards (vents/flares): telegraphed damage zones.
    if (this.vents.length) {
      for (const vs of this._ventStates()) {
        if (vs.state !== 2) continue;
        for (const p of this.players.values()) {
          if (!p.alive || p.gone) continue;
          const [pcx, pcy] = this._cellOf(p.x, p.y);
          if (pcx === vs.x && pcy === vs.y) {
            this._damage(p, null);
            if (this.ended) return;
          }
        }
      }
    }

    // Respawns (Deathmatch).
    if (this.mode === "dm") {
      for (const p of this.players.values()) {
        if (!p.alive && !p.gone && p.connected && p.respawnAt > 0 && this.time >= p.respawnAt) {
          p.spawnIdx += 1;
          const spawn = this.layout.playerSpawns[p.spawnIdx % this.layout.playerSpawns.length];
          const c = cellCenter(spawn[0], spawn[1]);
          p.x = c.x; p.y = c.y; p.alive = true; p.respawnAt = 0; p.vx = 0; p.vy = 0;
          p.invulnUntil = this.time + INVULN_S;
          this.event("respawned", { id: p.id });
        }
      }
    }

    // Power-ups: expiry + pickup.
    for (const pu of [...this.powerups.values()]) {
      if (pu.expiresAt <= this.time) {
        this.powerups.delete(pu.id);
        this.event("powerup_expired", { id: pu.id });
      }
    }
    for (const p of this.players.values()) {
      if (!p.alive || p.gone) continue;
      const [pcx, pcy] = this._cellOf(p.x, p.y);
      for (const pu of [...this.powerups.values()]) {
        if (pu.cell[0] === pcx && pu.cell[1] === pcy) {
          this.powerups.delete(pu.id);
          this._applyPowerup(p, pu.kind);
          this.event("powerup_taken", { id: pu.id, kind: pu.kind, player_id: p.id });
        }
      }
    }

    // Match timer.
    if (this.mode === "dm" && this.time >= this.durationLimit) {
      let winner = null, best = -1, tie = false;
      for (const p of this.players.values()) {
        if (p.score > best) { best = p.score; winner = p.id; tie = false; }
        else if (p.score === best) tie = true;
      }
      this._end(tie ? null : winner);
      return;
    }
    if (this.mode === "lms") this._checkLmsEnd();
    if (this.ended) return;

    if (this.tickCount % SNAPSHOT_EVERY === 0) this._sendSnapshot();
  }

  _ventStates() {
    // vent: period 5s (idle 3.4 / telegraph 0.8 / active 0.8)
    // flare: period 6s (idle 4.6 / telegraph 0.6 / active 0.8)
    // Mirrored exactly by the Godot client (GameConfig HAZARD_*).
    return this.vents.map((v) => {
      const period = v.kind === "flare" ? 6.0 : 5.0;
      const ph = this.time % period;
      let state = 0;
      if (v.kind === "flare") { if (ph >= 5.2) state = 2; else if (ph >= 4.6) state = 1; }
      else if (ph >= 4.2) state = 2; else if (ph >= 3.4) state = 1;
      return { x: v.x, y: v.y, kind: v.kind, state };
    });
  }

  _sendSnapshot() {
    if (this.replay && this.tickCount % 6 === 0 && this.replay.snaps.length < 4000) {
      this.replay.snaps.push({
        t: +this.time.toFixed(2),
        p: [...this.players.values()].sort((a, b) => a.slot - b.slot)
          .map((p) => [Math.round(p.x), Math.round(p.y), p.dirX, p.dirY, p.alive && !p.gone ? 1 : 0]),
      });
    }
    const players = [...this.players.values()].map((p) => ({
      id: p.id, x: Math.round(p.x), y: Math.round(p.y),
      dx: p.dirX, dy: p.dirY, alive: p.alive && !p.gone,
      score: p.score, deaths: p.deaths,
      capacity: 2 + p.capacityBonus, range: 2 + p.rangeBonus,
      shield: p.shield > 0, super: p.super > 0,
      respawn_in: (!p.alive && p.respawnAt > 0) ? Math.max(0, Math.round(p.respawnAt - this.time)) : -1,
    }));
    const bombs = [...this.bombs.values()].map((b) => ({
      id: b.id, cell: b.cell, fuse_left_ms: b.kind === "remote" ? -1 : Math.max(0, Math.round((b.fuseAt - this.time) * 1000)),
      range: b.range, special: b.special, owner_id: b.ownerId, kind: b.kind || "standard",
    }));
    const powerups = [...this.powerups.values()].map((pu) => ({
      id: pu.id, kind: pu.kind, cell: pu.cell,
    }));
    const timeLeft = this.mode === "dm" ? Math.max(0, this.durationLimit - this.time) : -1;
    this.broadcast({
      t: "snapshot", tick: this.tickCount,
      time_left: Math.round(timeLeft), players, bombs, powerups, vents: this._ventStates(),
    });
  }
}

function clampInt(v, lo, hi, fallback) {
  const n = Number.isFinite(Number(v)) ? Math.floor(Number(v)) : fallback;
  return Math.min(hi, Math.max(lo, n));
}

module.exports = { Match, buildLayout, mulberry32, POWERUP_KINDS };
