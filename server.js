"use strict";
// Boom Arena authoritative game server (Prompt 05).
//
// One Node process serves:
//   - WebSocket game protocol on the same port (any path; use /ws)
//   - GET /health      -> { status, players, rooms, uptime_s, store }
//   - GET /leaderboard -> public top-50 JSON (no secrets, ever)
//
// Configuration via environment (see .env.example):
//   PORT           Listen port (hosts like Faable/Railway/Fly pass it).
//   DATABASE_URL   Postgres connection string (Neon). When unset, a
//                  local JSON store is used (development/tests only).
//   STORE_PATH     JSON store file path (default ./data/store.json).
//   QUICK_GRACE_MS How long quick-match waits for a fuller lobby.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const WebSocket = require("ws");

const { createStore } = require("./store");
const { Hub } = require("./rooms");
const authCrypto = require("./auth");
const { createDeviceStore } = require("./device_store");

const PORT = parseInt(process.env.PORT || "8080", 10);
const HOST = process.env.HOST || "0.0.0.0";
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function main() {
  const store = await createStore();

  const arenasRaw = JSON.parse(fs.readFileSync(path.join(__dirname, "arenas.json"), "utf8"));
  const arenas = new Map();
  for (const def of arenasRaw.arenas) arenas.set(def.id, def);

  // ---- auth service -------------------------------------------------
  const authService = {
    async authenticate(kind, username, password) {
      const problem = authCrypto.validateCredentials(username, password);
      if (problem) return { ok: false, msg: problem };
      const lower = username.toLowerCase();
      if (kind === "register") {
        const existing = await store.findUserByName(lower);
        if (existing) return { ok: false, msg: "Username already taken." };
        const { salt, hash } = authCrypto.hashPassword(password);
        const user = await store.createUser({
          id: crypto.randomUUID(), username, username_lower: lower,
          pass_hash: hash, pass_salt: salt, created_at: new Date().toISOString(),
        });
        const token = authCrypto.issueToken();
        const expires = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
        await store.setSession(authCrypto.hashToken(token), user.id, expires);
        return { ok: true, token, user };
      }
      const user = await store.findUserByName(lower);
      if (!user || !authCrypto.verifyPassword(password, user.pass_salt, user.pass_hash)) {
        return { ok: false, msg: "Invalid username or password." };
      }
      const token = authCrypto.issueToken();
      const expires = new Date(Date.now() + TOKEN_TTL_MS).toISOString();
      await store.setSession(authCrypto.hashToken(token), user.id, expires);
      return { ok: true, token, user };
    },
    async userForToken(token) {
      if (!token || typeof token !== "string" || token.length < 16) return null;
      const userId = await store.getSessionPlayerId(authCrypto.hashToken(token));
      if (!userId) return null;
      return store.findUserById(userId);
    },
  };

  const hub = new Hub({ store, arenas, auth: authService });

  // Default competitive season (Prompt 09): created once on a fresh DB.
  try {
    const existingSeasons = await store.listSeasons();
    if (!existingSeasons.length) {
      await store.createSeason({
        id: crypto.randomBytes(8).toString("hex"), name: "Season 1", status: "active",
        started_at: new Date().toISOString(), ended_at: null, created_by: "system",
      });
      console.log("[seasons] Season 1 created (default active season)");
    }
  } catch (e) {
    console.error("[seasons] bootstrap failed:", e.message);
  }

  // ---- HTTP ----------------------------------------------------------
  const startedAt = Date.now();
  // ---- Brick 7: device registry / admin API ----------------------
  const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "boomzone-admin-change-me";
  const deviceStore = createDeviceStore();
  function jsonRes(res, code, obj) {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(obj));
  }
  function readJsonBody(req) {
    return new Promise((resolve) => {
      let data = "";
      req.on("data", (c) => { data += c; if (data.length > 65536) req.destroy(); });
      req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch (_e) { resolve({}); } });
    });
  }
  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          status: "ok", store: store.kind,
          players: hub.userCount(), rooms: hub.roomCount(),
          uptime_s: Math.floor((Date.now() - startedAt) / 1000),
        }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/leaderboard") {
        const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        const { rows, total } = await store.leaderboard(limit, offset);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ rows, total }));
        return;
      }
      // ---- Brick 7: device ping + admin REST -------------------------
      if (req.method === "POST" && url.pathname === "/api/device/ping") {
        const body = await readJsonBody(req);
        const fwd = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
        const clientIp = (fwd || (req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
        const dev = deviceStore.ping(body, clientIp);
        if (!dev) { jsonRes(res, 400, { error: "bad device" }); return; }
        jsonRes(res, 200, { status: dev.status, support_email: deviceStore.getSupportEmail() });
        return;
      }
      if (url.pathname.startsWith("/api/admin/")) {
        if (req.headers["x-admin-token"] !== ADMIN_TOKEN) { jsonRes(res, 401, { error: "unauthorized" }); return; }
        if (req.method === "GET" && url.pathname === "/api/admin/devices") { jsonRes(res, 200, { devices: deviceStore.listDevices() }); return; }
        if (req.method === "GET" && url.pathname === "/api/admin/stats") { jsonRes(res, 200, deviceStore.getStats()); return; }
        if (req.method === "GET" && url.pathname === "/api/admin/settings") { jsonRes(res, 200, { support_email: deviceStore.getSupportEmail() }); return; }
        if (req.method === "POST" && url.pathname === "/api/admin/settings") {
          const b = await readJsonBody(req);
          const ok = deviceStore.setSupportEmail(b.support_email);
          jsonRes(res, ok ? 200 : 400, ok ? { support_email: deviceStore.getSupportEmail() } : { error: "bad email" });
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/admin/device/status") {
          const b = await readJsonBody(req);
          const ok = deviceStore.setStatus(b.device_id, b.status);
          jsonRes(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not found" });
          return;
        }
        jsonRes(res, 404, { error: "unknown admin route" });
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Boom Arena server. WebSocket endpoint: ws://<host>:<port>/ws — see README.md");
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal" }));
    }
  });

  // ---- WebSocket -----------------------------------------------------
  const wss = new WebSocket.Server({ server: httpServer, maxPayload: 32768 });
  const authAttempts = new Map(); // ws -> [timestamps]
  const msgCounts = new Map(); // ws -> {windowStart, count}
  // Brick 11: serialize message handling per socket. Auth handlers
  // are async (DB lookup), so a fast follow-up message (e.g. resume
  // right after auth_token) could otherwise be processed BEFORE the
  // session userId is set and get wrongly rejected.
  const msgChains = new Map(); // ws -> Promise

  wss.on("connection", (ws) => {
    hub.onConnect(ws);
    // Brick 12: disable Nagle so snapshots/voice flush immediately
    // instead of waiting for delayed-ACK windows (felt as chop).
    try { if (ws._socket) ws._socket.setNoDelay(true); } catch (_e) { /* ignore */ }
    ws.isAlive = true;
    ws.on("pong", () => { ws.isAlive = true; });
    hub.send(ws, { t: "welcome", version: "1.0", modes: ["dm", "lms"] });

    ws.on("message", async (raw, isBinary) => {
      // Simple per-connection rate limiting (abuse/scrape brake).
      const now = Date.now();
      const mc = msgCounts.get(ws) || { windowStart: now, count: 0 };
      if (now - mc.windowStart > 1000) { mc.windowStart = now; mc.count = 0; }
      mc.count += 1;
      msgCounts.set(ws, mc);
      if (mc.count > 120) return; // drop excess silently
      // Brick 5: binary frames are voice packets — relay only.
      if (isBinary) { hub.relayVoice(ws, raw); return; }

      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_e) { return; }

      if (msg.t === "register" || msg.t === "login") {
        const attempts = (authAttempts.get(ws) || []).filter((t) => now - t < 60000);
        if (attempts.length >= 5) {
          hub.send(ws, { t: "auth_err", msg: "Too many attempts — wait a minute and retry." });
          return;
        }
        attempts.push(now);
        authAttempts.set(ws, attempts);
      }
      const prev = msgChains.get(ws) || Promise.resolve();
      const next = prev.then(async () => {
        try {
          await hub.handle(ws, msg);
        } catch (e) {
          console.error("[ws] handler error:", e.message);
          hub.send(ws, { t: "error", msg: "Server error processing message." });
        }
      });
      msgChains.set(ws, next.catch(() => {}));
      await next.catch(() => {});
    });

    ws.on("close", () => {
      authAttempts.delete(ws);
      msgCounts.delete(ws);
      msgChains.delete(ws);
      hub.onDisconnect(ws);
    });
    ws.on("error", () => { /* close handler cleans up */ });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (_e) { /* ignore */ }
    }
  }, 25000);
  heartbeat.unref();

  httpServer.listen(PORT, HOST, () => {
    console.log(`[boom-arena] listening on http://${HOST}:${PORT} (ws path: /ws), store=${store.kind}`);
  });

  const shutdown = async () => {
    console.log("[boom-arena] shutting down…");
    clearInterval(heartbeat);
    for (const ws of wss.clients) { try { ws.close(); } catch (_e) { /* ignore */ } }
    httpServer.close(async () => {
      try { await store.close(); } catch (_e) { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((e) => {
  console.error("[boom-arena] fatal startup error:", e);
  process.exit(1);
});
