'use strict';

const crypto = require('crypto');

const COOKIE_NAME = 'awlad_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RATE_WINDOW_MS = 10 * 60 * 1000; // 10 min
const MAX_ATTEMPTS_PER_WINDOW = 8;

/**
 * Constant-time string comparison via SHA-256 digests (avoids length-leak timing side channels).
 */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

class AuthSessionService {
  constructor() {
    this.ephemeralSecret = crypto.randomBytes(32).toString('hex');
    this.attempts = new Map(); // ip -> { count, resetAt }
  }

  get password() {
    return String(process.env.AMBASSADOR_PASSWORD || '');
  }

  get secret() {
    // Prefer explicit SESSION_SECRET; fall back to a deterministic HMAC key derived from password
    // (stable across Vercel serverless cold starts!), or ephemeral random secret if unconfigured.
    if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
      return process.env.SESSION_SECRET;
    }
    if (this.password) {
      return crypto
        .createHash('sha256')
        .update(`awlad-session:${this.password}:${process.env.SUPABASE_URL || ''}`)
        .digest('hex');
    }
    return this.ephemeralSecret;
  }

  isEnabled() {
    return Boolean(this.password.trim());
  }

  _sign(payloadB64) {
    return crypto
      .createHmac('sha256', this.secret)
      .update(payloadB64)
      .digest('base64url');
  }

  createToken() {
    const payload = {
      sub: 'ambassador',
      iat: Date.now(),
      exp: Date.now() + SESSION_TTL_MS,
      nonce: crypto.randomBytes(8).toString('hex'),
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this._sign(payloadB64);
    return `${payloadB64}.${sig}`;
  }

  verifyToken(token) {
    if (!token || typeof token !== 'string') return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const payloadB64 = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = this._sign(payloadB64);
    if (!safeEqual(sig, expected)) return false;
    try {
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
      if (payload.sub !== 'ambassador') return false;
      if (!payload.exp || Date.now() > payload.exp) return false;
      return true;
    } catch {
      return false;
    }
  }

  isAuthenticated(req) {
    if (!this.isEnabled()) return true;
    const cookies = parseCookies(req.headers.cookie);
    return this.verifyToken(cookies[COOKIE_NAME]);
  }

  getClientIp(req) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return fwd || req.socket?.remoteAddress || 'unknown';
  }

  checkRateLimit(ip) {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec || now > rec.resetAt) {
      return { allowed: true, remaining: MAX_ATTEMPTS_PER_WINDOW };
    }
    if (rec.count >= MAX_ATTEMPTS_PER_WINDOW) {
      return { allowed: false, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
    }
    return { allowed: true, remaining: MAX_ATTEMPTS_PER_WINDOW - rec.count };
  }

  recordFailure(ip) {
    const now = Date.now();
    const rec = this.attempts.get(ip);
    if (!rec || now > rec.resetAt) {
      this.attempts.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    } else {
      rec.count += 1;
    }
    // Keep map bounded
    if (this.attempts.size > 500) {
      for (const [k, v] of this.attempts) {
        if (now > v.resetAt) this.attempts.delete(k);
      }
    }
  }

  clearFailures(ip) {
    this.attempts.delete(ip);
  }

  verifyPassword(input) {
    if (!this.isEnabled()) return true;
    return safeEqual(String(input || ''), this.password);
  }

  buildSessionCookie(req, token) {
    const isHttps = Boolean(
      process.env.VERCEL ||
      String(req.headers['x-forwarded-proto'] || '').includes('https')
    );
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps ? '; Secure' : ''}`;
  }

  buildClearCookie(req) {
    const isHttps = Boolean(
      process.env.VERCEL ||
      String(req.headers['x-forwarded-proto'] || '').includes('https')
    );
    return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? '; Secure' : ''}`;
  }

  /**
   * Same-origin CSRF protection for state-changing requests when Origin header is present.
   */
  isSameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // non-browser / curl / server-to-server
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
      return Boolean(host && originHost === host);
    } catch {
      return false;
    }
  }
}

module.exports = { AuthSessionService, COOKIE_NAME, parseCookies, safeEqual };
