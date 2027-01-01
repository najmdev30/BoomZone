"use strict";
// Brick 7/9: device install registry + activity stats + kill-switch.
//
// Every game install generates a random device_id on first run and
// pings this store (open / match / login / heartbeat). The store
// tracks first/last seen, per-device counters and per-day aggregates
// (opens, matches, active devices, new installs) for the admin app,
// and answers each ping with the device status ("active"/"disabled")
// so a disabled device shows a black screen and exits by itself.
//
// Brick 9 adds developer telemetry per install: device model, OS
// version, public IP + approximate country/region/city (GeoIP via
// ip-api.com, cached per IP, fail-open), session/usage duration
// (client-reported session seconds accumulated server-side), last
// known connectivity, and an optional user-typed phone number
// (Android does not expose the device's own number to apps).
//
// Persisted as one JSON file (./data/devices.json) — deliberately
// backend-agnostic so it works with both the JSON store and the
// Postgres store. Writes are debounced and atomic (tmp + rename).
const fs = require("fs");
const path = require("path");

const DEFAULT_SUPPORT = "deep_arts1@proton.me";
const DEVICE_RE = /^[A-Za-z0-9-]{8,80}$/;
const PHONE_RE = /^[+\d][\d\s-]{6,19}$/;

function todayStr(d) {
  return (d || new Date()).toISOString().slice(0, 10);
}
function daysAgoStr(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

// ------------------------------------------------------------ GeoIP
const geoCache = new Map();

function isPublicIp(ip) {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip || "")) return false;
  const p = ip.split(".").map(Number);
  if (p[0] === 10 || p[0] === 127 || p[0] === 0) return false;
  if (p[0] === 192 && p[1] === 168) return false;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
  if (p[0] === 169 && p[1] === 254) return false;
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return false;
  return true;
}

function lookupGeo(ip) {
  if (geoCache.has(ip)) return geoCache.get(ip);
  const p = (async () => {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      const r = await fetch(
        "http://ip-api.com/json/" + encodeURIComponent(ip) + "?fields=status,country,regionName,city",
        { signal: ctl.signal }
      );
      clearTimeout(timer);
      const j = await r.json();
      if (j && j.status === "success") {
        return { country: j.country || "", region: j.regionName || "", city: j.city || "" };
      }
    } catch (_e) { /* offline / lookup failed — fail open */ }
    return { country: "Unknown", region: "", city: "" };
  })();
  geoCache.set(ip, p);
  return p;
}

// ------------------------------------------------------------ store
function createDeviceStore(filePath) {
  const file = filePath || path.join(__dirname, "data", "devices.json");
  let data = { devices: {}, days: {}, settings: { support_email: DEFAULT_SUPPORT } };
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_e) { /* fresh install */ }
  if (!data.devices) data.devices = {};
  if (!data.days) data.days = {};
  if (!data.settings) data.settings = {};
  if (!data.settings.support_email) data.settings.support_email = DEFAULT_SUPPORT;

  let saveTimer = null;
  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = file + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(data));
        fs.renameSync(tmp, file);
      } catch (e) {
        console.error("[devices] save failed:", e.message);
      }
    }, 300);
    if (saveTimer.unref) saveTimer.unref();
  }

  function dayRec(date) {
    if (!data.days[date]) data.days[date] = { opens: 0, matches: 0, active: 0, new_devices: 0 };
    return data.days[date];
  }

  // Registers/updates a device from a ping body (+ client IP stamped
  // by the HTTP layer). Returns the device record, or null when the
  // device_id is malformed.
  function ping(body, ip) {
    const id = body && body.device_id;
    if (typeof id !== "string" || !DEVICE_RE.test(id)) return null;
    const now = new Date();
    const today = todayStr(now);
    const ts = now.toISOString();
    let dev = data.devices[id];
    if (!dev) {
      dev = {
        device_id: id, platform: "", version: "", username: "",
        model: "", os_version: "", ip: "", geo: null, phone: "",
        first_seen: ts, last_seen: ts, last_day: "",
        opens: 0, matches: 0, logins: 0,
        total_usage_s: 0, last_session_s: 0, net_ok: true,
        status: "active", _sess: 0, _geo_ip: "", sessions: [], _sid: "",
      };
      data.devices[id] = dev;
      dayRec(today).new_devices += 1;
    }
    dev.last_seen = ts;
    if (typeof body.platform === "string" && body.platform) dev.platform = body.platform.slice(0, 40);
    if (typeof body.version === "string" && body.version) dev.version = body.version.slice(0, 20);
    if (typeof body.username === "string" && body.username) dev.username = body.username.slice(0, 40);
    if (typeof body.model === "string" && body.model) dev.model = body.model.slice(0, 80);
    if (typeof body.os_version === "string" && body.os_version) dev.os_version = body.os_version.slice(0, 40);
    if (typeof body.phone === "string" && PHONE_RE.test(body.phone.trim())) dev.phone = body.phone.trim();
    dev.net_ok = body.net_ok !== false;
    // Brick 10.3: ONE record per physical device holds EVERY open /
    // login session that ever ran on it (game and admin apps share
    // the device_id, so their sessions land in the same record).
    // A client "open" carries a per-launch session_id; later pings
    // (heartbeat/match/login) extend that entry's duration. Logins
    // are recorded as their own entries. History is capped at 100
    // entries so devices.json stays small.
    if (!Array.isArray(dev.sessions)) dev.sessions = [];
    const sessId = (typeof body.session_id === "string" && /^[A-Za-z0-9-]{4,48}$/.test(body.session_id)) ? body.session_id : "";
    const appTag = body.app === "admin" ? "admin" : "game";
    const pushSession = (kind) => {
      const entry = {
        sid: sessId, app: appTag, kind,
        started_at: ts, last_at: ts,
        duration_s: 0, username: dev.username || "",
      };
      dev.sessions.push(entry);
      while (dev.sessions.length > 100) dev.sessions.shift();
      return entry;
    };
    const currentOpen = () => {
      for (let i = dev.sessions.length - 1; i >= 0; i--) {
        if (dev.sessions[i].kind === "open") return dev.sessions[i];
      }
      return null;
    };
    if (body.event === "open") {
      if (!sessId || dev._sid !== sessId) pushSession("open");
      dev._sid = sessId;
    } else if (body.event === "login") {
      pushSession("login");
    }
    // Session usage: client reports seconds since launch; a new
    // "open" resets the baseline, later pings add the delta.
    if (typeof body.session_s === "number" && body.session_s >= 0) {
      const s = Math.floor(body.session_s);
      let delta = 0;
      if (body.event === "open") dev._sess = s;
      else if (s > (dev._sess || 0)) {
        delta = s - dev._sess;
        dev.total_usage_s = (dev.total_usage_s || 0) + delta;
      }
      dev._sess = s;
      dev.last_session_s = s;
      const cur = currentOpen();
      if (cur) {
        cur.last_at = ts;
        if (delta > 0) cur.duration_s = (cur.duration_s || 0) + delta;
        if (body.event === "login") cur.duration_s = Math.max(cur.duration_s || 0, s);
        if (dev.username) cur.username = dev.username;
      }
    }
    if (ip) {
      dev.ip = ip;
      if (isPublicIp(ip) && dev._geo_ip !== ip) {
        dev._geo_ip = ip;
        dev.geo = { country: "Loading...", region: "", city: "" };
        lookupGeo(ip).then((g) => { dev.geo = g; saveSoon(); });
      } else if (!isPublicIp(ip) && !dev.geo) {
        dev.geo = { country: "Local network", region: "", city: "" };
      }
    }
    if (dev.last_day !== today) {
      dev.last_day = today;
      dayRec(today).active += 1;
    }
    if (body.event === "open") { dev.opens += 1; dayRec(today).opens += 1; }
    else if (body.event === "match") { dev.matches += 1; dayRec(today).matches += 1; }
    else if (body.event === "login") { dev.logins += 1; }
    saveSoon();
    return dev;
  }

  function listDevices() {
    const now = Date.now();
    return Object.values(data.devices)
      .sort((a, b) => (a.last_seen < b.last_seen ? 1 : -1))
      .map((d) => {
        const pub = Object.assign({}, d);
        delete pub._sess;
        delete pub._geo_ip;
        delete pub._sid;
        if (!Array.isArray(pub.sessions)) pub.sessions = [];
        pub.online = (now - new Date(d.last_seen).getTime()) < 90000;
        return pub;
      });
  }

  function setStatus(id, status) {
    const dev = data.devices[id];
    if (!dev) return false;
    if (status !== "active" && status !== "disabled") return false;
    dev.status = status;
    saveSoon();
    return true;
  }

  function getSupportEmail() {
    return data.settings.support_email || DEFAULT_SUPPORT;
  }

  function setSupportEmail(email) {
    if (typeof email !== "string" || email.length > 120 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return false;
    data.settings.support_email = email;
    saveSoon();
    return true;
  }

  function getStats() {
    const all = Object.values(data.devices);
    const today = todayStr();
    const weekAgo = daysAgoStr(6);
    const monthAgo = daysAgoStr(29);
    const last30 = [];
    for (let i = 29; i >= 0; i--) {
      const date = daysAgoStr(i);
      const r = data.days[date] || { opens: 0, matches: 0, active: 0, new_devices: 0 };
      last30.push({ date, opens: r.opens, matches: r.matches, active: r.active, new_devices: r.new_devices });
    }
    return {
      installs: all.length,
      disabled: all.filter((d) => d.status === "disabled").length,
      active_today: all.filter((d) => d.last_day === today).length,
      active_week: all.filter((d) => (d.last_day || "") >= weekAgo).length,
      active_month: all.filter((d) => (d.last_day || "") >= monthAgo).length,
      usage_total_s: all.reduce((a, d) => a + (d.total_usage_s || 0), 0),
      phones: all.filter((d) => d.phone).length,
      today: data.days[today] || { opens: 0, matches: 0, active: 0, new_devices: 0 },
      last30,
    };
  }

  return { ping, listDevices, setStatus, getSupportEmail, setSupportEmail, getStats };
}

module.exports = { createDeviceStore, DEFAULT_SUPPORT };
