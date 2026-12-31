"use strict";
// Lobby, quick-match queue, private rooms and message routing
// (Prompt 05). Rooms live in server memory (single process hosting
// model — see README for scaling notes). A room has at most 4
// players; quick match starts at 2-4 real players (never fake ones),
// private rooms are host-started with a shareable 6-letter code.
const crypto = require("crypto");
const { Match } = require("./game");

const ARENA_IDS = ["classic_isle", "desert_oasis", "ice_gauntlet", "industrial_yard", "lava_forge", "dark_sanctum"];
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_PLAYERS = 4;
const QUICK_GRACE_MS = Math.max(0, parseInt(process.env.QUICK_GRACE_MS || "12000", 10) || 12000);

function genCode() {
  let code = "";
  for (let i = 0; i < 6; i += 1) {
    code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

function clampMode(m) {
  return m === "lms" ? "lms" : "dm";
}

class Hub {
  constructor({ store, arenas, auth }) {
    this.store = store;
    this.arenas = arenas; // Map id -> definition
    this.auth = auth; // { hashToken, verifyToken } helpers from server.js
    this.conns = new Map(); // ws -> { userId, name }
    this.queues = { dm: [], lms: [] };
    this.queueTimers = { dm: null, lms: null };
    this.rooms = new Map(); // code -> room
    this.roomByUser = new Map(); // userId -> room (lobby only)
    this.matchByUser = new Map(); // userId -> match (playing; kept during disconnect grace)
    this.arenaCursor = 0;
  }

  // ------------------------------------------------------------ sessions

  onConnect(ws) {
    this.conns.set(ws, { userId: null, name: "" });
  }

  onDisconnect(ws) {
    const sess = this.conns.get(ws);
    this.conns.delete(ws);
    if (!sess || !sess.userId) return;
    for (const mode of ["dm", "lms"]) {
      this.queues[mode] = this.queues[mode].filter((c) => c !== ws);
    }
    const match = this.matchByUser.get(sess.userId);
    if (match) {
      match.setDisconnected(sess.userId);
      return;
    }
    const room = this.roomByUser.get(sess.userId);
    if (room) {
      room.players = room.players.filter((p) => p.userId !== sess.userId);
      this.roomByUser.delete(sess.userId);
      if (room.players.length === 0) {
        if (room.timer) clearTimeout(room.timer);
        this.rooms.delete(room.code);
      } else {
        if (room.hostId === sess.userId) room.hostId = room.players[0].userId;
        this._broadcastRoom(room);
      }
    }
  }

  userCount() {
    let n = 0;
    for (const s of this.conns.values()) if (s.userId) n += 1;
    return n;
  }

  roomCount() { return this.rooms.size; }

  // -------------------------------------------------------------- sending

  send(ws, obj) {
    if (ws && ws.readyState === 1) {
      try { ws.send(JSON.stringify(obj)); } catch (_e) { /* ignore */ }
    }
  }

  sendToUser(userId, obj) {
    for (const [ws, sess] of this.conns.entries()) {
      if (sess.userId === userId) this.send(ws, obj);
    }
  }

  _broadcastRoom(room) {
    const payload = { t: "room", room: this._roomState(room) };
    for (const p of room.players) this.sendToUser(p.userId, payload);
  }

  _roomState(room) {
    return {
      code: room.code, mode: room.mode, state: room.state,
      host_id: room.hostId, arena_id: room.arenaId, config: room.config,
      players: room.players.map((p) => ({
        id: p.userId, name: p.name, host: p.userId === room.hostId,
      })),
    };
  }

  // ------------------------------------------------------------ messages

  async handle(ws, msg) {
    if (!msg || typeof msg !== "object" || typeof msg.t !== "string") return;
    const sess = this.conns.get(ws);
    if (!sess) return;
    switch (msg.t) {
      case "ping":
        this.send(ws, { t: "pong" });
        return;
      case "register":
        return this._handleAuth(ws, msg, "register");
      case "login":
        return this._handleAuth(ws, msg, "login");
      case "auth_token":
        return this._handleTokenAuth(ws, msg);
      case "resume":
        return this._handleResume(ws);
      case "queue":
        if (!this._requireAuth(ws, sess)) return;
        return this._enqueue(ws, sess, clampMode(msg.mode), msg.config || {});
      case "cancel_queue":
        for (const mode of ["dm", "lms"]) {
          this.queues[mode] = this.queues[mode].filter((c) => c !== ws);
        }
        return;
      case "create_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._createRoom(ws, sess, clampMode(msg.mode), msg.config || {});
      case "join_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._joinRoom(ws, sess, String(msg.code || "").toUpperCase().trim());
      case "leave_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._leaveRoom(sess);
      case "start_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._hostStart(sess);
      case "input":
        if (!sess.userId) return;
        return this._routeToMatch(sess.userId, (m) => m.setInput(sess.userId, msg.x, msg.y));
      case "bomb":
        if (!sess.userId) return;
        return this._routeToMatch(sess.userId, (m) => m.placeBomb(sess.userId));
      case "leave_match":
        if (!sess.userId) return;
        return this._routeToMatch(sess.userId, (m) => m.forfeit(sess.userId));
      case "leaderboard": {
        if (!this._requireAuth(ws, sess)) return;
        const limit = Math.min(100, Math.max(1, parseInt(msg.limit || "50", 10) || 50));
        const offset = Math.max(0, parseInt(msg.offset || "0", 10) || 0);
        const { rows, total } = await this.store.leaderboard(limit, offset);
        const mine = await this.store.getRank(sess.userId);
        this.send(ws, { t: "leaderboard", rows, total, my_rank: mine, my_id: sess.userId });
        return;
      }
      default:
        this.send(ws, { t: "error", msg: "Unknown message type." });
    }
  }

  _requireAuth(ws, sess) {
    if (!sess.userId) {
      this.send(ws, { t: "error", msg: "Please log in first." });
      return false;
    }
    return true;
  }

  async _handleAuth(ws, msg, kind) {
    const result = await this.auth.authenticate(kind, msg.u, msg.p);
    if (!result.ok) {
      this.send(ws, { t: "auth_err", msg: result.msg });
      return;
    }
    const sess = this.conns.get(ws);
    sess.userId = result.user.id;
    sess.name = result.user.username;
    this.send(ws, {
      t: "auth_ok", token: result.token, user_id: result.user.id,
      profile: { username: result.user.username, stats: result.user.stats },
    });
  }

  async _handleTokenAuth(ws, msg) {
    const user = await this.auth.userForToken(String(msg.token || ""));
    if (!user) {
      this.send(ws, { t: "auth_err", msg: "Session expired — log in again." });
      return;
    }
    const sess = this.conns.get(ws);
    sess.userId = user.id;
    sess.name = user.username;
    this.send(ws, {
      t: "auth_ok", token: String(msg.token), user_id: user.id,
      profile: { username: user.username, stats: user.stats },
    });
  }

  _handleResume(ws) {
    const sess = this.conns.get(ws);
    if (!sess || !sess.userId) {
      this.send(ws, { t: "error", msg: "Log in before resuming." });
      return;
    }
    const match = this.matchByUser.get(sess.userId);
    if (!match || match.ended) {
      this.send(ws, { t: "error", msg: "No match to resume." });
      return;
    }
    match.attachConn(sess.userId, ws);
    this.send(ws, this._matchStartPayload(match, sess.userId));
    match._sendSnapshot();
  }

  // ------------------------------------------------------------ matchmaking

  _enqueue(ws, sess, mode, config) {
    const existing = this.matchByUser.get(sess.userId);
    if (existing) {
      const st = existing.players.get(sess.userId);
      if (existing.ended || !st || st.gone) {
        this.matchByUser.delete(sess.userId);
      } else {
        this.send(ws, { t: "error", msg: "Finish your current match first." });
        return;
      }
    }
    this._leaveRoomInternal(sess, false);
    const q = this.queues[mode];
    if (!q.includes(ws)) q.push(ws);
    this.send(ws, { t: "queue_status", mode, position: q.length });
    if (q.length >= MAX_PLAYERS) {
      this._startFromQueue(mode, MAX_PLAYERS);
    } else if (q.length >= 2 && !this.queueTimers[mode]) {
      // Wait briefly for a fuller lobby, then start with who is here
      // (real players only — never padded with bots/fakes).
      this.queueTimers[mode] = setTimeout(() => {
        this.queueTimers[mode] = null;
        this._startFromQueue(mode, this.queues[mode].length);
      }, QUICK_GRACE_MS);
    }
  }

  _startFromQueue(mode, count) {
    if (this.queueTimers[mode]) { clearTimeout(this.queueTimers[mode]); this.queueTimers[mode] = null; }
    const q = this.queues[mode];
    if (q.length < 2) return;
    const picked = q.splice(0, Math.min(MAX_PLAYERS, Math.max(2, count)));
    const players = picked
      .map((c) => this.conns.get(c))
      .filter((s) => s && s.userId)
      .map((s) => ({ userId: s.userId, name: s.name }));
    if (players.length < 2) return;
    const room = this._newRoom(mode, players[0].userId, {});
    room.players = players.map((p) => ({ userId: p.userId, name: p.name }));
    for (const p of players) this.roomByUser.set(p.userId, room);
    this._beginMatch(room);
  }

  _createRoom(ws, sess, mode, config) {
    this._leaveRoomInternal(sess, true);
    const room = this._newRoom(mode, sess.userId, config || {});
    room.players = [{ userId: sess.userId, name: sess.name }];
    this.roomByUser.set(sess.userId, room);
    this._broadcastRoom(room);
  }

  _newRoom(mode, hostId, config) {
    let code = genCode();
    while (this.rooms.has(code)) code = genCode();
    const arenaId = ARENA_IDS.includes(config && config.arena_id)
      ? config.arena_id
      : ARENA_IDS[this.arenaCursor++ % ARENA_IDS.length];
    const room = {
      code, mode, hostId, players: [], state: "lobby",
      arenaId, config: config || {}, match: null, timer: null,
    };
    this.rooms.set(code, room);
    return room;
  }

  _joinRoom(ws, sess, code) {
    const room = this.rooms.get(code);
    if (!room) {
      this.send(ws, { t: "error", msg: "Room not found. Check the code." });
      return;
    }
    if (room.state !== "lobby") {
      this.send(ws, { t: "error", msg: "That room already started." });
      return;
    }
    if (room.players.length >= MAX_PLAYERS) {
      this.send(ws, { t: "error", msg: "Room is full." });
      return;
    }
    if (room.players.some((p) => p.userId === sess.userId)) {
      this.send(ws, { t: "room", room: this._roomState(room) });
      return;
    }
    this._leaveRoomInternal(sess, false);
    room.players.push({ userId: sess.userId, name: sess.name });
    this.roomByUser.set(sess.userId, room);
    this._broadcastRoom(room);
    if (room.players.length >= MAX_PLAYERS) {
      room.timer = setTimeout(() => this._beginMatch(room), 1500);
    }
  }

  _leaveRoomInternal(sess, notify) {
    const room = this.roomByUser.get(sess.userId);
    if (!room) return;
    room.players = room.players.filter((p) => p.userId !== sess.userId);
    this.roomByUser.delete(sess.userId);
    if (room.players.length === 0) {
      if (room.timer) clearTimeout(room.timer);
      this.rooms.delete(room.code);
      return;
    }
    if (room.hostId === sess.userId) room.hostId = room.players[0].userId;
    if (notify) this._broadcastRoom(room);
  }

  _leaveRoom(sess) {
    this._leaveRoomInternal(sess, true);
    this.sendToUser(sess.userId, { t: "room_left" });
  }

  _hostStart(sess) {
    const room = this.roomByUser.get(sess.userId);
    if (!room || room.hostId !== sess.userId) return;
    if (room.players.length < 2) {
      this.sendToUser(sess.userId, { t: "error", msg: "Need at least 2 players to start." });
      return;
    }
    this._beginMatch(room);
  }

  _beginMatch(room) {
    if (room.state === "playing" || room.players.length < 2) return;
    room.state = "playing";
    if (room.timer) { clearTimeout(room.timer); room.timer = null; }
    const def = this.arenas.get(room.arenaId) || this.arenas.get(ARENA_IDS[0]);
    const seed = crypto.randomInt(0, 0x7fffffff);
    const players = room.players.map((p) => {
      const conn = this._connForUser(p.userId);
      return { userId: p.userId, name: p.name, conn };
    }).filter((p) => p.conn);
    if (players.length < 2) { room.state = "lobby"; return; }
    const match = new Match({
      id: crypto.randomBytes(8).toString("hex"),
      mode: room.mode, arenaDef: def, config: room.config, seed, players,
      onEnd: (result) => this._persistResult(room, result),
    });
    room.match = match;
    for (const p of players) {
      this.matchByUser.set(p.userId, match);
      this.roomByUser.delete(p.userId);
      this.send(p.conn, this._matchStartPayload(match, p.userId));
    }
    // Small start countdown on the client via the payload timestamp;
    // gameplay is live immediately (bombs/movement rules apply).
    match.start();
  }

  _matchStartPayload(match, userId) {
    return {
      t: "match_start",
      match: {
        id: match.id, mode: match.mode, arena_id: match.arenaId, seed: match.seed,
        your_id: userId, config: match.config,
        players: match.playerList(),
        layout: match.layoutForClient(),
      },
    };
  }

  _connForUser(userId) {
    for (const [ws, sess] of this.conns.entries()) {
      if (sess.userId === userId) return ws;
    }
    return null;
  }

  _routeToMatch(userId, fn) {
    const match = this.matchByUser.get(userId);
    if (match && !match.ended) fn(match);
  }

  async _persistResult(room, result) {
    const participants = result.standings.map((s) => ({
      player_id: s.id, elims: s.elims, deaths: s.deaths,
      place: s.place, points_gained: s.points_gained,
    }));
    const record = {
      id: crypto.randomBytes(8).toString("hex"),
      mode: result.mode, arena_id: result.arena_id, winner_id: result.winner_id,
      duration_s: result.duration_s, config: room.config,
      started_at: new Date(Date.now() - result.duration_s * 1000).toISOString(),
      ended_at: new Date().toISOString(),
    };
    try {
      await this.store.recordMatch(record, participants);
    } catch (e) {
      console.error("[store] recordMatch failed:", e.message);
    }
    for (const s of result.standings) this.matchByUser.delete(s.id);
    if (room) {
      this.rooms.delete(room.code);
      room.state = "ended";
    }
  }
}

module.exports = { Hub };
