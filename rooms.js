"use strict";
// Lobby, quick-match queue, private rooms and message routing
// (Prompt 05). Rooms live in server memory (single process hosting
// model — see README for scaling notes). A room has at most 4
// players; quick match starts at 2-4 real players (never fake ones),
// private rooms are host-started with a shareable 6-letter code.
const crypto = require("crypto");
const { Match } = require("./game");

const CHARACTER_IDS = ["rex", "omar", "karim", "zayn", "layla", "mimi"]; // Brick 10.2: match the game roster
// Brick 11: system bot personas for the "vs System" team mode.
const BOT_DEFS = [
  { name: "\u0646\u0638\u0627\u0645 \u0623\u0644\u0641\u0627", character: "karim" },
  { name: "\u0646\u0638\u0627\u0645 \u0628\u064a\u062a\u0627", character: "zayn" },
];
const ARENA_IDS = ["classic_isle", "desert_oasis", "ice_gauntlet", "industrial_yard", "lava_forge", "dark_sanctum", "space_void", "crystal_cave", "autumn_park", "beach_shore"];
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_PLAYERS = 4;
const QUICK_GRACE_MS = Math.max(0, parseInt(process.env.QUICK_GRACE_MS || "12000", 10) || 12000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "boomzone-admin-change-me"; // Brick 10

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
    this.invites = new Map();        // inviteId -> pending room invite (Prompt 09)
    this.notifications = new Map();  // userId -> [{id,type,data,at,read}] (session-scoped)
    this.spectatorByUser = new Map();// userId -> Match being watched (Prompt 08)
    this.kickedFrom = new Map();     // Brick 10.3: userId -> matchId an admin kicked them from
    this.admins = new Set((process.env.BOOMZONE_ADMINS || "")
      .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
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
    const watched = this.spectatorByUser.get(sess.userId);
    if (watched) { watched.removeSpectator(ws); this.spectatorByUser.delete(sess.userId); }
    if (sess.admin_watch) { sess.admin_watch.removeSpectator(ws); this.spectatorByUser.delete(sess.admin_uid); sess.admin_watch = null; }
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

  // Brick 5: relay one binary voice packet to the other members
  // of the sender's match (players + spectators). Players only —
  // spectators never transmit. Relay only: nothing is stored.
  relayVoice(ws, buf) {
    if (!buf || buf.length === 0 || buf.length > 8192) return;
    const sess = this.conns.get(ws);
    if (!sess || !sess.userId) return;
    const match = this.matchByUser.get(sess.userId);
    if (!match || match.ended) return;
    if (!match.players.has(sess.userId)) return;
    for (const p of match.players.values()) {
      if (p.id !== sess.userId && p.conn && p.conn.readyState === 1) {
        try { p.conn.send(buf); } catch (_e) { /* ignore */ }
      }
    }
    for (const conn of match.spectators.keys()) {
      if (conn && conn.readyState === 1) {
        try { conn.send(buf); } catch (_e) { /* ignore */ }
      }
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
      case "admin_auth":
        if (String(msg.token || "") === ADMIN_TOKEN) {
          sess.admin = true;
          this.send(ws, { t: "admin_ok" });
        } else {
          this.send(ws, { t: "admin_err", msg: "bad token" });
        }
        return;
      case "admin_live":
        if (!sess.admin) { this.send(ws, { t: "error", msg: "admin only" }); return; }
        return this._adminLive(ws);
      case "admin_watch":
        if (!sess.admin) { this.send(ws, { t: "error", msg: "admin only" }); return; }
        return this._adminWatch(ws, sess, msg);
      case "admin_unwatch":
        if (sess.admin && sess.admin_watch) {
          sess.admin_watch.removeSpectator(ws);
          this.spectatorByUser.delete(sess.admin_uid);
          sess.admin_watch = null;
        }
        return;
      case "admin_kick":
        if (!sess.admin) { this.send(ws, { t: "error", msg: "admin only" }); return; }
        return this._adminKick(ws, sess, msg);
      case "admin_end_match":
        if (!sess.admin) { this.send(ws, { t: "error", msg: "admin only" }); return; }
        return this._adminEndMatch(ws, sess, msg);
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
      case "detonate":
        if (!sess.userId) return;
        return this._routeToMatch(sess.userId, (m) => m.detonateRemote(sess.userId));
      case "set_character":
        if (!this._requireAuth(ws, sess)) return;
        return this._setCharacter(ws, sess, msg);
      case "set_country":
        if (!this._requireAuth(ws, sess)) return;
        return this._setCountry(ws, sess, msg);
      case "set_privacy":
        if (!this._requireAuth(ws, sess)) return;
        return this._setWatchPrivacy(ws, sess, msg);
      case "players_list":
        if (!this._requireAuth(ws, sess)) return;
        return this._playersList(ws, sess, msg);
      case "player_profile":
        if (!this._requireAuth(ws, sess)) return;
        return this._playerProfile(ws, sess, msg);
      case "live_matches":
        if (!this._requireAuth(ws, sess)) return;
        return this._liveMatchesHandler(ws, sess);
      case "watch":
        if (!this._requireAuth(ws, sess)) return;
        return this._watch(ws, sess, msg);
      case "unwatch":
        if (!sess.userId) return;
        this._unwatch(sess.userId);
        return this.send(ws, { t: "unwatched" });
      case "friend_request":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendRequest(ws, sess, msg);
      case "friend_respond":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendRespond(ws, sess, msg);
      case "friend_cancel":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendSimple(ws, sess, msg, "cancel");
      case "friend_remove":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendSimple(ws, sess, msg, "remove");
      case "friend_block":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendSimple(ws, sess, msg, "block");
      case "friend_unblock":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendSimple(ws, sess, msg, "unblock");
      case "friends_list":
        if (!this._requireAuth(ws, sess)) return;
        return this._friendsList(ws, sess);
      case "invite_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._inviteRoom(ws, sess, msg);
      case "invite_respond":
        if (!this._requireAuth(ws, sess)) return;
        return this._inviteRespond(ws, sess, msg);
      case "notifications":
        if (!this._requireAuth(ws, sess)) return;
        return this._notifications(ws, sess);
      case "notifications_read":
        if (!this._requireAuth(ws, sess)) return;
        return this._notificationsRead(ws, sess);
      case "match_history":
        if (!this._requireAuth(ws, sess)) return;
        return this._matchHistory(ws, sess, msg);
      case "match_replay":
        if (!this._requireAuth(ws, sess)) return;
        return this._matchReplay(ws, sess, msg);
      case "tournament_create":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentCreate(ws, sess, msg);
      case "tournament_join":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentJoin(ws, sess, msg);
      case "tournament_leave":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentLeave(ws, sess, msg);
      case "tournament_start":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentStart(ws, sess, msg);
      case "tournament_list":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentList(ws, sess, msg);
      case "tournament_get":
        if (!this._requireAuth(ws, sess)) return;
        return this._sendTournament(ws, String(msg.id || ""));
      case "tournament_join_room":
        if (!this._requireAuth(ws, sess)) return;
        return this._tournamentJoinRoom(ws, sess, msg);
      case "season_list":
        if (!this._requireAuth(ws, sess)) return;
        return this._seasonList(ws, sess);
      case "season_ranking":
        if (!this._requireAuth(ws, sess)) return;
        return this._seasonRanking(ws, sess, msg);
      case "season_create":
        if (!this._requireAuth(ws, sess)) return;
        return this._seasonCreate(ws, sess, msg);
      case "season_end":
        if (!this._requireAuth(ws, sess)) return;
        return this._seasonEnd(ws, sess, msg);
      default:
        this.send(ws, { t: "error", msg: "Unknown message type." });
    }
  }


  _presence(userId) {
    const match = this.matchByUser.get(userId);
    if (match && !match.ended) {
      const st = match.players.get(userId);
      if (st && !st.gone) return { status: "in_match", match_id: match.id };
    }
    if (this.roomByUser.has(userId)) return { status: "in_lobby" };
    for (const mode of ["dm", "lms"]) {
      for (const c of this.queues[mode]) {
        const sc = this.conns.get(c);
        if (sc && sc.userId === userId) return { status: "in_lobby" };
      }
    }
    if (this._connForUser(userId)) return { status: "online" };
    return { status: "offline" };
  }

  _notify(userId, type, data) {
    if (!userId) return;
    if (!this.notifications.has(userId)) this.notifications.set(userId, []);
    const arr = this.notifications.get(userId);
    const item = {
      id: crypto.randomBytes(4).toString("hex"), type, data: data || {},
      at: new Date().toISOString(), read: false,
    };
    arr.push(item);
    while (arr.length > 50) arr.shift();
    this.sendToUser(userId, { t: "notification", notification: item });
  }

  _findLiveMatch(matchId) {
    const seen = new Set();
    for (const room of this.rooms.values()) {
      const m = room.match;
      if (m && !m.ended && m.id === matchId && !seen.has(m.id)) return m;
    }
    return null;
  }

  _liveMatches() {
    const out = [];
    const seen = new Set();
    for (const room of this.rooms.values()) {
      const m = room.match;
      if (!m || m.ended || seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(m);
    }
    return out;
  }

  async _canWatch(viewerId, matchId) {
    const match = this._findLiveMatch(matchId);
    if (!match) return false;
    for (const pid of match.players.keys()) {
      if (pid === viewerId) continue;
      const u = await this.store.findUserById(pid);
      const priv = (u && u.watch_privacy) || "everyone";
      if (priv === "nobody") return false;
      if (priv === "friends" && !(await this.store.areFriends(viewerId, pid))) return false;
    }
    return true;
  }

  _unwatch(userId) {
    const m = this.spectatorByUser.get(userId);
    if (!m) return;
    const conn = this._connForUser(userId);
    if (conn) m.removeSpectator(conn);
    this.spectatorByUser.delete(userId);
  }

  _isAdmin(sess) {
    return !!sess && !!sess.name && this.admins.has(String(sess.name).toLowerCase());
  }


  // --------------------------------------------- Prompt 06-10 handlers
  async _resolveUser(msg) {
    if (msg.target_id) return this.store.findUserById(String(msg.target_id));
    if (msg.username) return this.store.findUserByName(String(msg.username).toLowerCase());
    return null;
  }

  async _setCharacter(ws, sess, msg) {
    const character = String(msg.character || "");
    if (!CHARACTER_IDS.includes(character)) {
      return this.send(ws, { t: "error", msg: "Unknown character." });
    }
    await this.store.setCharacter(sess.userId, character);
    this.send(ws, { t: "character_set", character });
  }

  async _setCountry(ws, sess, msg) {
    const country = String(msg.country || "").toUpperCase().slice(0, 2);
    if (country !== "" && !/^[A-Z]{2}$/.test(country)) {
      return this.send(ws, { t: "error", msg: "Country must be a 2-letter code." });
    }
    await this.store.setCountry(sess.userId, country);
    this.send(ws, { t: "country_set", country });
  }

  async _setWatchPrivacy(ws, sess, msg) {
    const privacy = String(msg.privacy || "");
    if (!["everyone", "friends", "nobody"].includes(privacy)) {
      return this.send(ws, { t: "error", msg: "Invalid privacy setting." });
    }
    await this.store.setWatchPrivacy(sess.userId, privacy);
    this.send(ws, { t: "privacy_set", privacy });
  }

  async _playersList(ws, sess, msg) {
    const limit = Math.min(100, Math.max(1, parseInt(msg.limit || "50", 10) || 50));
    const offset = Math.max(0, parseInt(msg.offset || "0", 10) || 0);
    const sort = ["rating", "wins", "win_rate", "points", "recent", "name"].includes(msg.sort) ? msg.sort : "rating";
    const { rows } = await this.store.listPlayers({
      search: String(msg.search || "").slice(0, 32),
      country: String(msg.country || "").toUpperCase().slice(0, 2),
      sort, limit: 500, offset: 0,
    });
    let annotated = rows.map((r) => ({ ...r, presence: this._presence(r.id) }));
    if (msg.online_only) annotated = annotated.filter((r) => r.presence.status !== "offline");
    if (msg.in_match_only) annotated = annotated.filter((r) => r.presence.status === "in_match");
    this.send(ws, {
      t: "players_list", rows: annotated.slice(offset, offset + limit),
      total: annotated.length, offset, limit,
    });
  }

  async _playerProfile(ws, sess, msg) {
    const targetId = String(msg.user_id || msg.id || "");
    const prof = await this.store.getProfile(targetId);
    if (!prof) return this.send(ws, { t: "error", msg: "Player not found." });
    const presence = this._presence(targetId);
    const isFriend = targetId !== sess.userId && (await this.store.areFriends(sess.userId, targetId));
    const blocked = targetId !== sess.userId && (await this.store.isBlockedBetween(sess.userId, targetId));
    const watchable = presence.status === "in_match" && (await this._canWatch(sess.userId, presence.match_id));
    this.send(ws, {
      t: "player_profile",
      profile: { ...prof, presence, is_friend: isFriend, blocked, watchable },
    });
  }

  // Brick 10: admin live-channel (token-authenticated spectating).
  _adminLive(ws) {
    const out = this._liveMatches().map((m) => ({
      match_id: m.id, mode: m.mode, arena_id: m.arenaId,
      started_at: new Date(Date.now() - m.time * 1000).toISOString(),
      duration_s: Math.round(m.time),
      viewers: m.spectatorCount(),
      players: [...m.players.values()].sort((a, b) => a.slot - b.slot).map((p) => ({
        id: p.id, name: p.name, character: p.character, country: p.country, score: p.score,
      })),
    }));
    this.send(ws, { t: "admin_live", matches: out });
  }

  _adminWatch(ws, sess, msg) {
    const match = this._findLiveMatch(String(msg.match_id || ""));
    if (!match) return this.send(ws, { t: "error", msg: "That match is no longer live." });
    if (sess.admin_watch) {
      sess.admin_watch.removeSpectator(ws);
      this.spectatorByUser.delete(sess.admin_uid);
    }
    if (!sess.admin_uid) sess.admin_uid = "admin-" + crypto.randomBytes(6).toString("hex");
    sess.admin_watch = match;
    match.addSpectator(ws, sess.admin_uid);
    this.spectatorByUser.set(sess.admin_uid, match);
    this.send(ws, this._matchStartPayload(match, sess.admin_uid, true));
    match._sendSnapshot();
  }

  // Brick 10.3: real admin match controls. Kick forfeits the player
  // inside the match (same path as a disconnect grace expiry), tells
  // their client, and closes the socket; a resume into the SAME
  // match is refused while it is still live.
  _adminKick(ws, sess, msg) {
    const match = sess.admin_watch || this._findLiveMatch(String(msg.match_id || ""));
    const uid = String(msg.user_id || "");
    if (!match || match.ended || !match.players.has(uid)) {
      return this.send(ws, { t: "error", msg: "Player is not in the watched match." });
    }
    const p = match.players.get(uid);
    if (!p || p.gone) return this.send(ws, { t: "error", msg: "Player is already out." });
    this.kickedFrom.set(uid, match.id);
    match.forfeit(uid);
    this.sendToUser(uid, { t: "kicked", msg: "You were kicked from the match by an admin." });
    const conn = this._connForUser(uid);
    if (conn && conn !== ws) { try { conn.close(); } catch (_e) { /* ignore */ } }
    this.send(ws, { t: "admin_action", action: "kick", user_id: uid, ok: true });
  }

  _adminEndMatch(ws, sess, msg) {
    const match = sess.admin_watch || this._findLiveMatch(String(msg.match_id || ""));
    if (!match || match.ended) return this.send(ws, { t: "error", msg: "That match is not live." });
    match._end(null); // draw end; standings ranked by current score
    this.send(ws, { t: "admin_action", action: "end_match", ok: true });
  }

  async _liveMatchesHandler(ws, sess) {
    const out = [];
    for (const m of this._liveMatches()) {
      const watchable = await this._canWatch(sess.userId, m.id);
      out.push({
        match_id: m.id, mode: m.mode, arena_id: m.arenaId,
        started_at: new Date(Date.now() - m.time * 1000).toISOString(),
        duration_s: Math.round(m.time),
        viewers: m.spectatorCount(),
        watchable,
        players: [...m.players.values()].sort((a, b) => a.slot - b.slot).map((p) => ({
          id: p.id, name: p.name, character: p.character, country: p.country, score: p.score,
        })),
      });
    }
    this.send(ws, { t: "live_matches", matches: out });
  }

  async _watch(ws, sess, msg) {
    const matchId = String(msg.match_id || "");
    const match = this._findLiveMatch(matchId);
    if (!match) return this.send(ws, { t: "error", msg: "That match is no longer live." });
    if (match.players.has(sess.userId)) {
      return this.send(ws, { t: "error", msg: "You are playing in this match." });
    }
    if (match.spectators.size >= 12) {
      return this.send(ws, { t: "error", msg: "Spectator limit reached for this match." });
    }
    if (!(await this._canWatch(sess.userId, matchId))) {
      return this.send(ws, { t: "error", msg: "This match is private (watch settings)." });
    }
    this._unwatch(sess.userId);
    match.addSpectator(ws, sess.userId);
    this.spectatorByUser.set(sess.userId, match);
    this.send(ws, this._matchStartPayload(match, sess.userId, true));
    match._sendSnapshot();
  }

  async _friendRequest(ws, sess, msg) {
    const target = await this._resolveUser(msg);
    if (!target) return this.send(ws, { t: "error", msg: "Player not found." });
    const res = await this.store.friendRequest(sess.userId, target.id);
    if (!res.ok) return this.send(ws, { t: "error", msg: res.msg || "Could not send request." });
    if (res.state === "pending") {
      this._notify(target.id, "friend_request", { from_id: sess.userId, from_name: sess.name });
    } else if (res.state === "accepted") {
      this._notify(target.id, "friend_accepted", { from_id: sess.userId, from_name: sess.name });
    }
    this.send(ws, { t: "friend_ok", state: res.state, target_id: target.id });
  }

  async _friendRespond(ws, sess, msg) {
    const requesterId = String(msg.requester_id || "");
    const ok = await this.store.friendRespond(requesterId, sess.userId, !!msg.accept);
    if (!ok) return this.send(ws, { t: "error", msg: "No such pending request." });
    if (msg.accept) this._notify(requesterId, "friend_accepted", { from_id: sess.userId, from_name: sess.name });
    this.send(ws, { t: "friend_ok", state: msg.accept ? "accepted" : "declined", target_id: requesterId });
  }

  async _friendSimple(ws, sess, msg, op) {
    const target = await this._resolveUser(msg);
    if (!target) return this.send(ws, { t: "error", msg: "Player not found." });
    if (op === "cancel") await this.store.friendCancel(sess.userId, target.id);
    else if (op === "remove") await this.store.friendRemove(sess.userId, target.id);
    else if (op === "block") await this.store.friendBlock(sess.userId, target.id);
    else if (op === "unblock") await this.store.friendUnblock(sess.userId, target.id);
    this.send(ws, { t: "friend_ok", state: op + "d", target_id: target.id });
  }

  async _friendsList(ws, sess) {
    const rows = await this.store.listFriendships(sess.userId);
    const out = { friends: [], incoming: [], outgoing: [], blocked: [] };
    for (const r of rows) {
      const u = await this.store.findUserById(r.other_id);
      const item = {
        id: r.other_id, username: u ? u.username : "?",
        character: u ? u.character || "rex" : "rex", country: u ? u.country || "" : "",
        status: r.status, presence: this._presence(r.other_id),
      };
      if (r.status === "accepted") out.friends.push(item);
      else if (r.status === "blocked") { if (r.direction === "out") out.blocked.push(item); }
      else if (r.direction === "in") out.incoming.push(item);
      else out.outgoing.push(item);
    }
    this.send(ws, { t: "friends_list", friends: out.friends, incoming: out.incoming, outgoing: out.outgoing, blocked: out.blocked });
  }

  async _inviteRoom(ws, sess, msg) {
    const room = this.roomByUser.get(sess.userId);
    if (!room) return this.send(ws, { t: "error", msg: "Create or join a room first." });
    const target = await this._resolveUser(msg);
    if (!target) return this.send(ws, { t: "error", msg: "Player not found." });
    if (target.id === sess.userId) return this.send(ws, { t: "error", msg: "Cannot invite yourself." });
    if (await this.store.isBlockedBetween(sess.userId, target.id)) {
      return this.send(ws, { t: "error", msg: "Blocked." });
    }
    if (!this._connForUser(target.id)) return this.send(ws, { t: "error", msg: "Player is offline." });
    const invite = {
      id: crypto.randomBytes(6).toString("hex"),
      from_id: sess.userId, from_name: sess.name, target_id: target.id,
      room_code: room.code, expires_at: Date.now() + 60000,
    };
    this.invites.set(invite.id, invite);
    this._notify(target.id, "invite", { invite_id: invite.id, room_code: room.code, from_name: sess.name });
    this.send(ws, { t: "invite_sent", invite_id: invite.id });
  }

  async _inviteRespond(ws, sess, msg) {
    const invite = this.invites.get(String(msg.invite_id || ""));
    if (invite) this.invites.delete(invite.id);
    if (!invite || invite.target_id !== sess.userId || invite.expires_at < Date.now()) {
      return this.send(ws, { t: "error", msg: "Invite expired." });
    }
    if (!msg.accept) {
      this.sendToUser(invite.from_id, { t: "invite_declined", invite_id: invite.id });
      return this.send(ws, { t: "invite_declined", invite_id: invite.id });
    }
    const conn = this._connForUser(sess.userId);
    const tSess = conn ? this.conns.get(conn) : null;
    if (!conn || !tSess) return this.send(ws, { t: "error", msg: "Connection lost." });
    this._joinRoom(conn, tSess, invite.room_code);
  }

  async _notifications(ws, sess) {
    const arr = this.notifications.get(sess.userId) || [];
    this.send(ws, { t: "notifications", items: arr.filter((n) => !n.read) });
  }

  async _notificationsRead(ws, sess) {
    const arr = this.notifications.get(sess.userId) || [];
    for (const n of arr) n.read = true;
    this.send(ws, { t: "notifications_read" });
  }

  async _matchHistory(ws, sess, msg) {
    const userId = String(msg.user_id || sess.userId);
    const limit = Math.min(50, Math.max(1, parseInt(msg.limit || "20", 10) || 20));
    const offset = Math.max(0, parseInt(msg.offset || "0", 10) || 0);
    const { rows, total } = await this.store.matchHistory(userId, limit, offset);
    const nameCache = new Map();
    for (const row of rows) {
      row.participants_named = [];
      for (const pid of row.participants || []) {
        if (!nameCache.has(pid)) {
          const u = await this.store.findUserById(pid);
          nameCache.set(pid, u ? u.username : "?");
        }
        row.participants_named.push({ id: pid, name: nameCache.get(pid) });
      }
    }
    this.send(ws, { t: "match_history", rows, total, user_id: userId });
  }

  async _matchReplay(ws, sess, msg) {
    const matchId = String(msg.match_id || "");
    const replay = await this.store.getMatchReplay(matchId);
    if (!replay) return this.send(ws, { t: "error", msg: "Replay not available for this match." });
    const pids = (replay.players || []).map((p) => p.id);
    let allowed = pids.includes(sess.userId);
    if (!allowed) {
      allowed = true;
      for (const pid of pids) {
        const u = await this.store.findUserById(pid);
        if (!u || (u.watch_privacy || "everyone") !== "everyone") { allowed = false; break; }
      }
    }
    if (!allowed) return this.send(ws, { t: "error", msg: "This replay is private." });
    this.send(ws, { t: "match_replay", match_id: matchId, replay });
  }

  // ------------------------------------------------------- tournaments
  async _sendTournament(ws, tid) {
    const t = await this.store.getTournament(tid);
    if (!t) return this.send(ws, { t: "error", msg: "Tournament not found." });
    // Annotate match player names for display.
    const cache = new Map();
    for (const m of t.matches) {
      for (const k of ["player_a", "player_b", "winner_id"]) {
        const pid = m[k];
        if (pid && !cache.has(pid)) {
          const u = await this.store.findUserById(pid);
          cache.set(pid, u ? u.username : "?");
        }
      }
      m.player_a_name = m.player_a ? cache.get(m.player_a) : null;
      m.player_b_name = m.player_b ? cache.get(m.player_b) : null;
      m.winner_name = m.winner_id ? cache.get(m.winner_id) : null;
    }
    this.send(ws, { t: "tournament", tournament: t });
  }

  async _tournamentCreate(ws, sess, msg) {
    const name = String(msg.name || "").trim().slice(0, 40);
    if (name.length < 3) return this.send(ws, { t: "error", msg: "Tournament name needs 3+ characters." });
    const mode = msg.mode === "lms" ? "lms" : "dm";
    const maxPlayers = Math.min(32, Math.max(2, parseInt(msg.max_players || "8", 10) || 8));
    const rec = {
      id: crypto.randomBytes(8).toString("hex"), name, mode, max_players: maxPlayers,
      status: "open", created_by: sess.userId, created_at: new Date().toISOString(),
    };
    await this.store.createTournament(rec);
    await this.store.addTournamentEntry(rec.id, sess.userId, 1);
    this._sendTournament(ws, rec.id);
  }

  async _tournamentJoin(ws, sess, msg) {
    const t = await this.store.getTournament(String(msg.id || ""));
    if (!t) return this.send(ws, { t: "error", msg: "Tournament not found." });
    if (t.status !== "open") return this.send(ws, { t: "error", msg: "Registration is closed." });
    if (t.entries.some((e) => e.player_id === sess.userId)) return this._sendTournament(ws, t.id);
    if (t.entries.length >= t.max_players) return this.send(ws, { t: "error", msg: "Tournament is full." });
    await this.store.addTournamentEntry(t.id, sess.userId, t.entries.length + 1);
    this._sendTournament(ws, t.id);
  }

  async _tournamentLeave(ws, sess, msg) {
    const t = await this.store.getTournament(String(msg.id || ""));
    if (!t) return this.send(ws, { t: "error", msg: "Tournament not found." });
    if (t.status !== "open") return this.send(ws, { t: "error", msg: "Tournament already started." });
    await this.store.removeTournamentEntry(t.id, sess.userId);
    this._sendTournament(ws, t.id);
  }

  async _tRefresh(tid) {
    let matches = await this.store.listTournamentMatches(tid);
    for (let guard = 0; guard < 64; guard += 1) {
      let changed = false;
      const byId = new Map(matches.map((m) => [m.id, m]));
      for (const m of matches) {
        if (m.winner_id && m.next_match_id) {
          const nxt = byId.get(m.next_match_id);
          if (nxt && !nxt[m.next_slot]) {
            await this.store.updateTournamentMatch(nxt.id, { [m.next_slot]: m.winner_id });
            nxt[m.next_slot] = m.winner_id;
            changed = true;
          }
        }
      }
      for (const m of matches) {
        if (!m.winner_id && m.player_a && m.player_b && m.status !== "ready") {
          await this.store.updateTournamentMatch(m.id, { status: "ready" });
          m.status = "ready";
          changed = true;
        }
      }
      if (!changed) break;
      matches = await this.store.listTournamentMatches(tid);
    }
    const final = matches.find((m) => !m.next_match_id);
    if (final && final.winner_id) await this.store.setTournamentStatus(tid, "finished");
  }

  async _tournamentStart(ws, sess, msg) {
    const t = await this.store.getTournament(String(msg.id || ""));
    if (!t) return this.send(ws, { t: "error", msg: "Tournament not found." });
    if (t.created_by !== sess.userId) return this.send(ws, { t: "error", msg: "Only the organizer can start it." });
    if (t.status !== "open") return this.send(ws, { t: "error", msg: "Tournament already started." });
    const entries = (await this.store.listTournamentEntries(t.id)).sort((a, b) => a.seed - b.seed);
    if (entries.length < 2) return this.send(ws, { t: "error", msg: "Need at least 2 players." });
    const n = entries.length;
    let size = 1; while (size < n) size *= 2;
    const rounds = Math.round(Math.log2(size));
    const rows = [];
    const byRound = [];
    for (let r = 1; r <= rounds; r += 1) {
      byRound[r] = [];
      const count = size / (2 ** r);
      for (let sl = 0; sl < count; sl += 1) {
        const m = {
          id: crypto.randomBytes(6).toString("hex"), tournament_id: t.id,
          round: r, slot: sl, player_a: null, player_b: null,
          winner_id: null, match_id: null, status: "pending",
          next_match_id: null, next_slot: null,
        };
        rows.push(m); byRound[r].push(m);
      }
    }
    for (let r = 1; r < rounds; r += 1) {
      for (const m of byRound[r]) {
        const nxt = byRound[r + 1][Math.floor(m.slot / 2)];
        m.next_match_id = nxt.id;
        m.next_slot = m.slot % 2 === 0 ? "player_a" : "player_b";
      }
    }
    for (let i = 0; i < size / 2; i += 1) {
      const m = byRound[1][i];
      m.player_a = entries[i] ? entries[i].player_id : null;
      const opp = entries[size - 1 - i];
      m.player_b = opp ? opp.player_id : null;
      if (m.player_a && !m.player_b) { m.winner_id = m.player_a; m.status = "done"; }
      else if (m.player_a && m.player_b) m.status = "ready";
    }
    await this.store.createTournamentMatches(rows);
    await this.store.setTournamentStatus(t.id, "running");
    await this._tRefresh(t.id);
    for (const e of entries) this._notify(e.player_id, "tournament_started", { tournament_id: t.id, name: t.name });
    this._sendTournament(ws, t.id);
  }

  async _tRecordMatch(tmId, winnerId, matchId) {
    const tm = await this.store.getTournamentMatch(tmId);
    if (!tm || tm.winner_id) return;
    await this.store.updateTournamentMatch(tmId, {
      winner_id: winnerId || null, match_id: matchId || null, status: "done",
    });
    await this._tRefresh(tm.tournament_id);
    const t = await this.store.getTournament(tm.tournament_id);
    if (t) {
      for (const e of t.entries) {
        this._notify(e.player_id, "tournament_result", {
          tournament_id: tm.tournament_id, tournament_match_id: tm.id, winner_id: winnerId,
        });
      }
    }
  }

  async _tournamentJoinRoom(ws, sess, msg) {
    const tm = await this.store.getTournamentMatch(String(msg.match_id || ""));
    if (!tm) return this.send(ws, { t: "error", msg: "Tournament match not found." });
    if (tm.player_a !== sess.userId && tm.player_b !== sess.userId) {
      return this.send(ws, { t: "error", msg: "You are not in this tournament match." });
    }
    if (tm.winner_id) return this.send(ws, { t: "error", msg: "This match is already decided." });
    let room = null;
    for (const r of this.rooms.values()) {
      if (r.state === "lobby" && r.config && r.config.tournament_match_id === tm.id) { room = r; break; }
    }
    if (!room) return this.send(ws, { t: "error", msg: "No room yet — create it from the tournament screen." });
    const conn = this._connForUser(sess.userId);
    const tSess = conn ? this.conns.get(conn) : null;
    if (!conn || !tSess) return this.send(ws, { t: "error", msg: "Connection lost." });
    this._joinRoom(conn, tSess, room.code);
  }

  async _tournamentList(ws, sess, msg) {
    const list = await this.store.listTournaments();
    this.send(ws, { t: "tournament_list", tournaments: list });
  }

  // ------------------------------------------------------------- seasons
  async _seasonList(ws, sess) {
    const seasons = await this.store.listSeasons();
    this.send(ws, { t: "season_list", seasons });
  }

  async _seasonRanking(ws, sess, msg) {
    const seasons = await this.store.listSeasons();
    let sid = String(msg.season_id || "");
    if (!sid) {
      const active = seasons.find((x) => x.status === "active") || seasons[0];
      sid = active ? active.id : "";
    }
    if (!sid) return this.send(ws, { t: "season_ranking", rows: [], total: 0, season: null, seasons });
    const limit = Math.min(100, Math.max(1, parseInt(msg.limit || "50", 10) || 50));
    const offset = Math.max(0, parseInt(msg.offset || "0", 10) || 0);
    const { rows, total, season } = await this.store.seasonRanking(sid, limit, offset);
    this.send(ws, { t: "season_ranking", rows, total, season, seasons });
  }

  async _seasonCreate(ws, sess, msg) {
    if (!this._isAdmin(sess)) {
      return this.send(ws, { t: "error", msg: "Season management requires a server admin (BOOMZONE_ADMINS)." });
    }
    const name = String(msg.name || "").trim().slice(0, 40);
    if (name.length < 2) return this.send(ws, { t: "error", msg: "Season name needs 2+ characters." });
    const rec = {
      id: crypto.randomBytes(8).toString("hex"), name, status: "active",
      started_at: new Date().toISOString(), ended_at: null, created_by: sess.userId,
    };
    await this.store.createSeason(rec);
    this.send(ws, { t: "season_created", season: rec });
  }

  async _seasonEnd(ws, sess, msg) {
    if (!this._isAdmin(sess)) {
      return this.send(ws, { t: "error", msg: "Season management requires a server admin (BOOMZONE_ADMINS)." });
    }
    const ok = await this.store.endSeason(String(msg.season_id || ""));
    if (!ok) return this.send(ws, { t: "error", msg: "Active season not found." });
    this.send(ws, { t: "season_ended", season_id: String(msg.season_id || "") });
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
      profile: {
        username: result.user.username, stats: result.user.stats,
        character: result.user.character || "rex", country: result.user.country || "",
        watch_privacy: result.user.watch_privacy || "everyone",
      },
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
      profile: {
        username: user.username, stats: user.stats,
        character: user.character || "rex", country: user.country || "",
        watch_privacy: user.watch_privacy || "everyone",
      },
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
    if (this.kickedFrom.get(sess.userId) === match.id) {
      this.send(ws, { t: "error", msg: "You were kicked from this match by an admin." });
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
    // Brick 11: vs-System queue starts immediately (you + system bots).
    if (config && parseInt(config.vs_bots || "0", 10) > 0) {
      this._leaveRoomInternal(sess, false);
      const room = this._newRoom(mode, sess.userId, config);
      room.players = [{ userId: sess.userId, name: sess.name }];
      this.roomByUser.set(sess.userId, room);
      this._beginMatch(room);
      return;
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
    const needPlayers = (room.config && parseInt(room.config.vs_bots || "0", 10) > 0) ? 1 : 2;
    if (room.players.length < needPlayers) {
      this.sendToUser(sess.userId, { t: "error", msg: "Need at least 2 players to start." });
      return;
    }
    this._beginMatch(room);
  }

  _beginMatch(room) {
    this._beginMatchAsync(room).catch((e) => console.error("[rooms] beginMatch failed", e));
  }

  async _beginMatchAsync(room) {
    const wantBots = Math.max(0, Math.min(2, parseInt((room.config || {}).vs_bots || "0", 10) || 0));
    if (room.state === "playing" || room.players.length < (wantBots > 0 ? 1 : 2)) return;
    room.state = "playing";
    if (room.timer) { clearTimeout(room.timer); room.timer = null; }
    const def = this.arenas.get(room.arenaId) || this.arenas.get(ARENA_IDS[0]);
    const seed = crypto.randomInt(0, 0x7fffffff);
    const players = [];
    for (const p of room.players) {
      const conn = this._connForUser(p.userId);
      if (!conn) continue;
      let character = "rex", country = "", rating = 1000;
      try {
        const u = await this.store.findUserById(p.userId);
        if (u) {
          character = u.character || "rex";
          country = u.country || "";
          rating = (u.stats && u.stats.rating) || 1000;
        }
      } catch (_e) { /* fall back to defaults */ }
      players.push({ userId: p.userId, name: p.name, conn, character, country, rating, team: 0 });
    }
    if (wantBots > 0) {
      room.config = room.config || {};
      room.config.teams = 1;
      for (let i = 0; i < wantBots; i++) {
        const bdef = BOT_DEFS[i % BOT_DEFS.length];
        players.push({
          userId: "bot-" + crypto.randomBytes(4).toString("hex"),
          name: bdef.name, conn: null, character: bdef.character,
          country: "", rating: 1000, bot: true, team: 1,
        });
      }
    }
    if (players.length < 2) { room.state = "lobby"; return; }
    const match = new Match({
      id: crypto.randomBytes(8).toString("hex"),
      mode: room.mode, arenaDef: def, config: room.config, seed, players,
      onEnd: (result) => this._persistResult(room, result),
    });
    room.match = match;
    for (const p of players) {
      if (p.bot) continue;
      this.matchByUser.set(p.userId, match);
      this.roomByUser.delete(p.userId);
      this.send(p.conn, this._matchStartPayload(match, p.userId));
    }
    // Small start countdown on the client via the payload timestamp;
    // gameplay is live immediately (bombs/movement rules apply).
    match.start();
  }

  _matchStartPayload(match, userId, spectator = false) {
    return {
      t: "match_start",
      match: {
        id: match.id, mode: match.mode, arena_id: match.arenaId, seed: match.seed,
        your_id: userId, spectator: !!spectator, config: match.config,
        players: match.playerList(),
        layout: match.layoutForClient(),
      },
    };
  }

  _connForUser(userId) {
    // Newest session wins: if the same account somehow has two
    // sockets (re-login before the old close lands), match traffic
    // must go to the current one, not a dying/zombie connection.
    let found = null;
    for (const [ws, sess] of this.conns.entries()) {
      if (sess.userId === userId) found = ws;
    }
    return found;
  }

  _routeToMatch(userId, fn) {
    const match = this.matchByUser.get(userId);
    if (match && !match.ended) fn(match);
  }

  async _persistResult(room, result) {
    const humanStandings = result.standings.filter((s) => !String(s.id).startsWith("bot-"));
    const participants = humanStandings.map((s) => ({
      player_id: s.id, elims: s.elims, deaths: s.deaths,
      place: s.place, points_gained: s.points_gained,
      rating_delta: s.rating_delta || 0, xp_gained: s.xp_gained || 0,
    }));
    const winRow = result.standings.find((s) => s.winner);
    const recWinner = winRow && !String(winRow.id).startsWith("bot-") ? winRow.id : null;
    const record = {
      id: result.id || crypto.randomBytes(8).toString("hex"),
      replay: result.replay || null,
      mode: result.mode, arena_id: result.arena_id, winner_id: recWinner,
      duration_s: result.duration_s, config: room.config,
      started_at: new Date(Date.now() - result.duration_s * 1000).toISOString(),
      ended_at: new Date().toISOString(),
    };
    try {
      await this.store.recordMatch(record, participants);
    } catch (e) {
      console.error("[store] recordMatch failed:", e.message);
    }
    const tmid = room && room.config && room.config.tournament_match_id;
    if (tmid) {
      try { await this._tRecordMatch(tmid, recWinner, result.id); }
      catch (e) { console.error("[tournament] record failed:", e.message); }
    }
    if (room && room.match) {
      for (const [conn, uid] of [...room.match.spectators.entries()]) {
        room.match.removeSpectator(conn);
        this.spectatorByUser.delete(uid);
      }
    }
    for (const s of result.standings) this.matchByUser.delete(s.id);
    for (const [uid, mid] of [...this.kickedFrom.entries()]) {
      if (mid === result.id) this.kickedFrom.delete(uid);
    }
    if (room) {
      this.rooms.delete(room.code);
      room.state = "ended";
    }
  }
}

module.exports = { Hub };
