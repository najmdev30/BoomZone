"use strict";
// Password hashing (scrypt, per-user salt) and session tokens.
// Passwords are never stored in plain text; session tokens are
// stored only as SHA-256 hashes so a database leak does not leak
// usable sessions. The raw token exists only in client memory and
// in the client's local save file.
const crypto = require("crypto");

function hashPassword(password) {
  const salt = crypto.randomBytes(32).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function issueToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

const USERNAME_RE = /^[A-Za-z0-9_]{3,20}$/;

function validateCredentials(username, password) {
  if (typeof username !== "string" || !USERNAME_RE.test(username)) {
    return "Username must be 3-20 characters: letters, digits, underscore.";
  }
  if (typeof password !== "string" || password.length < 6 || password.length > 64) {
    return "Password must be 6-64 characters.";
  }
  return null;
}

module.exports = { hashPassword, verifyPassword, issueToken, hashToken, validateCredentials };
