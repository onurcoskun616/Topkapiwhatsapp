// Operatör girişi: e-posta + şifre (scrypt) ve imzalı oturum anahtarı (token).
// Ek bağımlılık yok; yalnızca Node'un crypto modülü kullanılır.

import crypto from "crypto";
import { pool } from "./db.js";

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 gün

function secret() {
  const s = process.env.AUTH_SECRET;
  if (!s || s.length < 32) throw new Error("AUTH_SECRET tanımlı değil ya da 32 karakterden kısa.");
  return s;
}

// ---------- Şifre ----------
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith("scrypt$")) return false;
  const [, saltB64, hashB64] = stored.split("$");
  const expected = Buffer.from(hashB64, "base64");
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, "base64"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// ---------- Token ----------
const b64url = (buf) => Buffer.from(buf).toString("base64url");

export function signToken(operator) {
  const payload = { sub: operator.id, role: operator.role, exp: Date.now() + TOKEN_TTL_MS };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac("sha256", secret()).update(body).digest());
  return `${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const expected = b64url(crypto.createHmac("sha256", secret()).update(body).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------- Kaba kuvvet koruması (IP başına 15 dk'da 10 deneme) ----------
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const rec = attempts.get(ip) || { n: 0, since: now };
  if (now - rec.since > 15 * 60 * 1000) { rec.n = 0; rec.since = now; }
  rec.n++;
  attempts.set(ip, rec);
  return rec.n > 10;
}

// POST /api/auth/login  { email, password }
export async function loginHandler(req, res) {
  if (tooManyAttempts(req.ip)) return res.status(429).json({ error: "Çok fazla deneme. 15 dakika sonra tekrar deneyin." });
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!email || !password) return res.status(400).json({ error: "E-posta ve şifre zorunlu." });

  const { rows } = await pool.query(
    `SELECT id, name, email, role, campus, password_hash, active FROM operators WHERE lower(email) = $1`, [email]
  );
  const op = rows[0];
  if (!op || !op.active || !verifyPassword(password, op.password_hash)) {
    return res.status(401).json({ error: "E-posta veya şifre hatalı." });
  }
  await pool.query(`UPDATE operators SET last_login_at = now() WHERE id = $1`, [op.id]);
  res.json({
    token: signToken(op),
    operator: { id: op.id, name: op.name, email: op.email, role: op.role, campus: op.campus },
  });
}

// /api altındaki her istek için oturum kontrolü.
// Token "Authorization: Bearer ..." başlığından alınır. <img src> ve Excel indirme
// bağlantıları başlık gönderemediği için yalnızca o iki uçta ?token= de kabul edilir.
const QUERY_TOKEN_PATHS = [/^\/api\/media-proxy\//, /^\/api\/export\//];

export async function requireAuth(req, res, next) {
  const header = req.get("Authorization") || "";
  let token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token && QUERY_TOKEN_PATHS.some((p) => p.test(req.originalUrl))) token = req.query.token;

  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: "Oturum gerekli." });

  const { rows } = await pool.query(`SELECT id, name, email, role, campus, active FROM operators WHERE id = $1`, [payload.sub]);
  if (!rows[0] || !rows[0].active) return res.status(401).json({ error: "Oturum geçersiz." });
  req.operator = rows[0];
  next();
}
